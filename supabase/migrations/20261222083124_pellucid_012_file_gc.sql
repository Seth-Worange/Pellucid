begin;

-- No bucket enumeration or historical backfill. The Worker can claim only
-- references removed by a committed, whole-document purge.
create table if not exists pellucid_private.file_gc_config (
  id boolean primary key check(id),
  verifier text not null check(verifier ~ '^[a-f0-9]{64}$')
);
create table if not exists pellucid_private.file_gc (
  owner uuid not null references auth.users(id) on delete cascade,
  digest text not null check(digest ~ '^[a-f0-9]{64}$'),
  due timestamptz not null,
  state text not null default 'pending' check(state in ('pending','deleting','missing')),
  ticket uuid not null default gen_random_uuid(),
  primary key(owner,digest)
);
create index if not exists file_gc_due on pellucid_private.file_gc(due) where state <> 'missing';
alter table pellucid_private.file_gc enable row level security;
alter table pellucid_private.file_gc_config enable row level security;
revoke all on pellucid_private.file_gc,pellucid_private.file_gc_config from public,anon,authenticated;

create or replace function pellucid_private.file_refs(doc jsonb)
returns setof text language plpgsql immutable set search_path='' as $$
declare parts jsonb;
begin
  return query select substr(k,7,64) from jsonb_object_keys(doc) k
    where k ~ '^image:[a-f0-9]{64}\.(png|jpg|webp)$' and doc->>k='1';
  if octet_length(doc->>'pdf') between 1 and 65536 then
    begin
      parts:=(doc->>'pdf')::jsonb->'chunks';
    exception when data_exception then return;
    end;
    if jsonb_typeof(parts)='array' then
      return query select h from jsonb_array_elements_text(parts) h where h ~ '^[a-f0-9]{64}$' limit 512;
    end if;
  end if;
end $$;

create or replace function pellucid_private.track_file_purge()
returns trigger language plpgsql security definer set search_path='' as $$
declare room int; refs text[];
begin
  if new.key='collections' or new.key like 'page:%' then return new; end if;
  -- The normal sync RPC holds this owner's clock through commit. Reused
  -- attachments cancel pending work, including when the new item is trashed.
  if new.body <> '{}'::jsonb then
    if exists(select 1 from pellucid_private.file_gc where owner=new.owner) then
      refs:=array(select pellucid_private.file_refs(new.body));
      if exists(select 1 from pellucid_private.file_gc g
          where g.owner=new.owner and g.state<>'pending' and g.digest=any(refs)) then
        raise sqlstate 'PT409' using message='pellucid_file_recheck';
      end if;
      delete from pellucid_private.file_gc where owner=new.owner and state='pending' and digest=any(refs);
    end if;
  elsif tg_op='UPDATE' and old.body ? 'meta' and exists(select 1 from pellucid_private.file_gc_config) then
    -- Bound queue and guard storage per account. Under pressure keep bytes
    -- rather than refusing a user deletion or dropping a safety guard.
    refs:=array(select distinct h from pellucid_private.file_refs(old.body) h);
    if cardinality(refs)=0 then return new; end if;
    -- Reset the full grace period on the last removal even if the queue is full.
    update pellucid_private.file_gc set due=clock_timestamp()+interval '24 hours'
      where owner=new.owner and digest=any(refs) and state='pending';
    select greatest(0,1536-count(*)) into room from pellucid_private.file_gc where owner=new.owner;
    insert into pellucid_private.file_gc(owner,digest,due)
      select new.owner,h,clock_timestamp()+interval '24 hours' from unnest(refs) h
        where not exists(select 1 from pellucid_private.file_gc where owner=new.owner and digest=h)
        limit room on conflict do nothing;
  end if;
  return new;
end $$;
drop trigger if exists pellucid_file_purge on pellucid_private.documents;
create trigger pellucid_file_purge after insert or update of body on pellucid_private.documents
  for each row execute function pellucid_private.track_file_purge();
revoke all on function pellucid_private.file_refs(jsonb),pellucid_private.track_file_purge() from public,anon,authenticated;

-- Dedicated capability, separate from the operator token and user sessions.
-- Pending -> deleting is a durable fence. Neither a timeout nor a failed
-- Worker response permits a stale client to republish a deleted reference.
create or replace function pellucid_private.file_gc_request(proof text, action text, args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare uid uuid; job record; work jsonb:='[]'; corpus text;
begin
  if proof is null or proof !~ '^[a-f0-9]{64}$' or not exists(
    select 1 from pellucid_private.file_gc_config where verifier=encode(sha256(convert_to(proof,'UTF8')),'hex')
  ) then raise insufficient_privilege; end if;
  if action='claim' then
    select owner into uid from pellucid_private.file_gc
      where state<>'missing' and due<=statement_timestamp() order by due limit 1;
    if uid is null then return work; end if;
    perform 1 from pellucid_private.clocks where owner=uid for update skip locked;
    if not found then return work; end if;
    -- Read the latest committed documents after acquiring the push lock.
    -- Search even unrecognized/legacy parts and the trash, once per batch.
    select coalesce(string_agg(body::text,' '),'') into corpus from pellucid_private.documents where owner=uid;
    for job in select * from pellucid_private.file_gc where owner=uid and state<>'missing'
        and due<=statement_timestamp() order by due limit 16 for update loop
      if strpos(corpus,job.digest)>0 then
        if job.state='pending' then
          delete from pellucid_private.file_gc where owner=uid and digest=job.digest;
        end if;
        continue;
      end if;
      update pellucid_private.file_gc set state='deleting',due=statement_timestamp()+interval '15 minutes'
        where owner=uid and digest=job.digest;
      work:=work||jsonb_build_object('owner',uid,'key',job.digest,'ticket',job.ticket);
    end loop;
    return work;
  elsif action='finish' then
    update pellucid_private.file_gc set state='missing' where owner=(args->>'owner')::uuid
      and digest=args->>'key' and ticket=(args->>'ticket')::uuid and state='deleting';
    return to_jsonb(found);
  elsif action='restored' then
    delete from pellucid_private.file_gc where owner=(args->>'owner')::uuid and digest=args->>'key'
      and ticket=(args->>'ticket')::uuid and state='missing';
    return to_jsonb(not exists(select 1 from pellucid_private.file_gc where owner=(args->>'owner')::uuid
      and digest=args->>'key' and state<>'pending'));
  end if;
  raise invalid_parameter_value;
end $$;
revoke all on function pellucid_private.file_gc_request(text,text,jsonb) from public,authenticated;
grant execute on function pellucid_private.file_gc_request(text,text,jsonb) to anon;
create or replace function public.pellucid_file_gc(proof text, action text, args jsonb)
returns jsonb language sql security invoker set search_path=''
return pellucid_private.file_gc_request(proof,action,args);
revoke all on function public.pellucid_file_gc(text,text,jsonb) from public,authenticated;
grant execute on function public.pellucid_file_gc(text,text,jsonb) to anon;
commit;
