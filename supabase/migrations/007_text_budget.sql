-- Apply after 005 and 006. All quantities below are conservative application
-- budgets in bytes, not a substitute for the provider's account-wide meter.
begin;
lock table pellucid_private.documents in share row exclusive mode;
create table if not exists pellucid_private.text_budget (
  id boolean primary key check(id),
  used bigint not null default 0 check(used>=0),
  storage_limit bigint not null default 180000000 check(storage_limit between 1 and 180000000),
  owner_limit bigint not null default 6000000 check(owner_limit between 1 and 6000000),
  day date not null default (now() at time zone 'UTC')::date,
  daily bigint not null default 0 check(daily>=0),
  daily_limit bigint not null default 90000000 check(daily_limit between 1 and 90000000),
  sampled_at timestamptz, physical bigint
);
create table if not exists pellucid_private.text_owners (
  owner uuid primary key references auth.users(id) on delete cascade,
  used bigint not null check(used>=0)
);
alter table pellucid_private.text_budget enable row level security;
alter table pellucid_private.text_owners enable row level security;
revoke all on pellucid_private.text_budget,pellucid_private.text_owners from public,anon,authenticated;

-- Include space for keys, row/index overhead and tombstones. Account for
-- pre-existing records even when already over budget. Never delete a document.
insert into pellucid_private.text_budget(id) values(true) on conflict do nothing;
delete from pellucid_private.text_owners;
insert into pellucid_private.text_owners(owner,used)
  select owner,sum(768+octet_length(body::text)) from pellucid_private.documents group by owner;
update pellucid_private.text_budget set used=(select coalesce(sum(used),0) from pellucid_private.text_owners)
  where id;

create or replace function pellucid_private.charge_document() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  uid uuid := case when tg_op='DELETE' then old.owner else new.owner end;
  difference bigint := 0;
  current_bytes bigint;
  budget pellucid_private.text_budget%rowtype;
begin
  if tg_op='UPDATE' and new.owner<>old.owner then raise exception 'immutable document owner'; end if;
  if tg_op<>'INSERT' then difference := -768-octet_length(old.body::text); end if;
  if tg_op<>'DELETE' then difference := difference+768+octet_length(new.body::text); end if;
  if difference=0 then return null; end if;
  select * into strict budget from pellucid_private.text_budget where id for update;
  if difference>0 then
    if 768+octet_length(new.body::text)>6000000 then
      raise exception 'document too large' using errcode='PT413';
    end if;
    -- Sample physical size sparingly, so other tables and dead tuples also
    -- impose a brake on growth. Shrinking updates remain possible.
    if budget.sampled_at is null or budget.sampled_at<clock_timestamp()-interval '1 minute'
      or difference>=1000000 then
      budget.physical := pg_database_size(current_database());
      budget.sampled_at := clock_timestamp();
    end if;
    budget.physical := budget.physical+difference;
    insert into pellucid_private.text_owners(owner,used) values(uid,0) on conflict do nothing;
    select used into strict current_bytes from pellucid_private.text_owners where owner=uid;
    if current_bytes+difference>budget.owner_limit or budget.used+difference>budget.storage_limit
       or budget.physical is null or budget.physical>380000000 then
      raise exception 'pellucid_text_quota' using errcode='PT507';
    end if;
  end if;
  -- An account deletion can cascade to text_owners before its last document.
  update pellucid_private.text_owners set used=used+difference where owner=uid;
  update pellucid_private.text_budget set used=used+difference,
    sampled_at=budget.sampled_at,physical=budget.physical where id;
  return null;
end $$;
revoke all on function pellucid_private.charge_document() from public,anon,authenticated;
drop trigger if exists pellucid_document_budget on pellucid_private.documents;
-- AFTER (not BEFORE) is essential: a successful upsert must be counted once.
create trigger pellucid_document_budget after insert or update or delete on pellucid_private.documents
  for each row execute function pellucid_private.charge_document();

-- Bound the successful JSON payloads of sync calls (including conflict bodies).
-- Allow room for response overhead. Never move a daily counter backwards.
create or replace function pellucid_private.meter_sync(result jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
  today date := (clock_timestamp() at time zone 'UTC')::date;
  charge bigint := 1024+coalesce(octet_length(result::text),4);
begin
  update pellucid_private.text_budget set day=today,
    daily=(case when day=today then daily else 0 end)+charge
    where id and day<=today and (case when day=today then daily else 0 end)+charge<=daily_limit;
  if not found then raise exception 'pellucid_transfer_quota' using errcode='PT429'; end if;
  return result;
end $$;
revoke all on function pellucid_private.meter_sync(jsonb) from public,anon,authenticated;

do $$begin
  if to_regprocedure('pellucid_private.sync_unmetered(text,uuid,jsonb)') is null then
    alter function pellucid_private.account_sync(text,uuid,jsonb) rename to sync_unmetered;
    alter function public.pellucid_read_many(uuid,jsonb) set schema pellucid_private;
    alter function pellucid_private.pellucid_admin(uuid,jsonb) rename to admin_unmetered;
  end if;
end$$;
revoke all on function pellucid_private.sync_unmetered(text,uuid,jsonb),
  pellucid_private.pellucid_read_many(uuid,jsonb),pellucid_private.admin_unmetered(uuid,jsonb)
  from public,anon,authenticated;

create or replace function pellucid_private.account_sync(op text,device_id uuid,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  result := pellucid_private.sync_unmetered(op,device_id,args);
  if op in ('changes','read','push') then return pellucid_private.meter_sync(result); end if;
  return result;
end $$;
revoke all on function pellucid_private.account_sync(text,uuid,jsonb) from public,anon,authenticated;

create or replace function public.pellucid_read_many(device_id uuid,keys jsonb)
returns jsonb language sql security definer set search_path='' as $$
  select pellucid_private.meter_sync(pellucid_private.pellucid_read_many(device_id,keys))
$$;
create or replace function public.pellucid_text_usage(device_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform public.pellucid_sync('identity',device_id,'{}');
  select jsonb_build_object('used',coalesce(o.used,0),'limit',b.owner_limit)
    into strict result from pellucid_private.text_budget b
      left join pellucid_private.text_owners o on o.owner=auth.uid() where b.id;
  return pellucid_private.meter_sync(result);
end $$;
revoke all on function public.pellucid_read_many(uuid,jsonb),public.pellucid_text_usage(uuid) from public,anon;
grant execute on function public.pellucid_read_many(uuid,jsonb),public.pellucid_text_usage(uuid) to authenticated;

create or replace function pellucid_private.pellucid_admin(device_id uuid,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  result := pellucid_private.admin_unmetered(device_id,args);
  if args->>'action'='overview' then
    select result || jsonb_build_object('textBudget',jsonb_build_object(
      'used',used,'limit',storage_limit,'ownerLimit',owner_limit,
      'daily',case when day=(now() at time zone 'UTC')::date then daily else 0 end,
      'dailyLimit',daily_limit)) into strict result from pellucid_private.text_budget where id;
  end if;
  return result;
end $$;
revoke all on function pellucid_private.pellucid_admin(uuid,jsonb) from public,anon,authenticated;
commit;
