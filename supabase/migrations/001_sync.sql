-- One revision clock per account. The clock is locked until commit, so readers
-- never advance a cursor past a slower transaction. Only RPCs are exposed.
begin;
do $$begin
  if to_regprocedure('pellucid_private.pellucid_sync(text,uuid,jsonb)') is not null then
    raise exception 'Sync already upgraded. Do not reapply the baseline.';
  end if;
end$$;
create schema if not exists pellucid_private;
revoke all on schema pellucid_private from public, anon, authenticated;
create table if not exists pellucid_private.clocks (
  owner uuid primary key references auth.users(id) on delete cascade, revision bigint not null default 0
);
create table if not exists pellucid_private.devices (
  owner uuid references auth.users(id) on delete cascade, device uuid, session_id uuid not null,
  label text not null, seen timestamptz not null default now(), revoked boolean not null default false,
  primary key(owner, session_id)
);
create table if not exists pellucid_private.documents (
  owner uuid references auth.users(id) on delete cascade, key text, revision bigint not null,
  body jsonb not null, primary key(owner, key), unique(owner, revision)
);
alter table pellucid_private.clocks enable row level security;
alter table pellucid_private.devices enable row level security;
alter table pellucid_private.documents enable row level security;

-- Roles never receive table privileges. Identity comes exclusively from the
-- signed user JWT. Revoking the current session also prevents re-registration.
create or replace function public.pellucid_sync(op text, device_id uuid, args jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  k text := args->>'key';
  next_rev bigint;
  prior pellucid_private.documents%rowtype;
  result jsonb;
begin
  if uid is null or sid is null or device_id is null then raise exception 'login required'; end if;
  if op = 'register' then
    insert into pellucid_private.clocks(owner) values(uid) on conflict do nothing;
    if exists(select 1 from pellucid_private.devices where owner=uid and session_id=sid and revoked)
      then raise exception 'device revoked'; end if;
    update pellucid_private.devices set revoked=true where owner=uid and device=device_id and session_id<>sid;
    insert into pellucid_private.devices as d(owner, device, session_id, label)
      values(uid, device_id, sid, left(coalesce(args->>'label','Pellucid'),80))
      on conflict(owner,session_id) do update set seen=now(),label=excluded.label where not d.revoked;
  end if;
  if not exists(select 1 from pellucid_private.devices where owner=uid and device=device_id and session_id=sid and not revoked)
    then raise exception 'device revoked'; end if;
  if op='identity' then return to_jsonb(uid); end if;
  if op in ('register','devices','revoke') then
    if op='revoke' then
      update pellucid_private.devices set revoked=true where owner=uid and device=(args->>'target')::uuid and device<>device_id;
    end if;
    select jsonb_agg(jsonb_build_object('id',device,'label',label,'seen',seen) order by seen desc)
      into result from pellucid_private.devices where owner=uid and not revoked;
    return result;
  end if;
  if op='changes' then
    update pellucid_private.devices set seen=now() where owner=uid and device=device_id and seen < now()-interval '5 minutes';
    select coalesce(jsonb_agg(to_jsonb(page) order by page.rev),'[]') into result
      from (select key,revision as rev from pellucid_private.documents
        where owner=uid and revision>(args->>'cursor')::bigint order by revision limit 64) page;
    return result;
  end if;
  if k is null or (k <> 'collections' and k !~ '^(page:)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
    then raise exception 'bad key'; end if;
  if op='push' then
    perform 1 from pellucid_private.clocks where owner=uid for update;
  end if;
  select * into prior from pellucid_private.documents where owner=uid and key=k;
  if op='read' then return jsonb_build_object('rev',prior.revision,'body',prior.body); end if;
  if op is distinct from 'push' or jsonb_typeof(args->'patch') is distinct from 'object'
    or jsonb_typeof(args->'remove') is distinct from 'array' then raise exception 'bad patch'; end if;
  if (args->>'base')::bigint is distinct from coalesce(prior.revision,0) then
    return jsonb_build_object('conflict',true,'rev',prior.revision,'body',prior.body);
  end if;
  result := (coalesce(prior.body,'{}') - array(select jsonb_array_elements_text(args->'remove'))) || (args->'patch');
  if octet_length(result::text) > 33554432 then raise exception 'document too large'; end if;
  update pellucid_private.clocks set revision=revision+1 where owner=uid returning revision into next_rev;
  insert into pellucid_private.documents(owner,key,revision,body) values(uid,k,next_rev,result)
    on conflict(owner,key) do update set revision=excluded.revision,body=excluded.body;
  return jsonb_build_object('rev',next_rev);
end $$;
revoke all on function public.pellucid_sync(text,uuid,jsonb) from public, anon;
grant execute on function public.pellucid_sync(text,uuid,jsonb) to authenticated;
commit;
