-- Install after 003_session_access.sql. The console uses an Auth session but
-- has its own device binding, separate from the synchronization device list.
begin;
do $$begin
  if to_regprocedure('pellucid_private.account_admin(uuid,jsonb)') is not null
    or to_regprocedure('pellucid_private.admin_unmetered(uuid,jsonb)') is not null then
    raise exception 'Admin access already upgraded. Do not reapply 004.';
  end if;
end$$;
create table if not exists pellucid_private.admin_console_sessions (
  session_id uuid primary key references auth.sessions(id) on delete cascade,
  owner uuid not null references auth.users(id) on delete cascade,
  device uuid not null,
  expires_at timestamptz not null default (now()+interval '1 hour')
);
alter table pellucid_private.admin_console_sessions enable row level security;
revoke all on pellucid_private.admin_console_sessions from public,anon,authenticated;
alter table pellucid_private.admin_log add column if not exists device_event boolean not null default false;

create or replace function public.pellucid_admin_console(device_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  meta jsonb;
begin
  perform pellucid_private.require_session();
  if device_id is null then raise exception 'invalid device' using errcode='PT400'; end if;
  select u.raw_app_meta_data into meta from auth.users u where u.id=uid for update;
  perform pellucid_private.require_session();
  if not coalesce(meta @> '{"pellucid_admin":true}',false) then
    raise exception 'admin required' using errcode='42501'; end if;
  if exists(select from pellucid_private.devices d where d.owner=uid and d.session_id=sid) then
    raise exception 'session already bound' using errcode='PT401'; end if;
  insert into pellucid_private.admin_console_sessions(session_id,owner,device)
    values(sid,uid,device_id) on conflict(session_id) do nothing;
  if exists(select from pellucid_private.admin_console_sessions c where c.owner=uid and c.session_id=sid
    and c.expires_at<=statement_timestamp()) then raise exception 'console session expired' using errcode='PT401'; end if;
  if not exists(select from pellucid_private.admin_console_sessions c
    where c.session_id=sid and c.owner=uid and c.device=device_id) then
    raise exception 'device changed' using errcode='PT401'; end if;
  return jsonb_build_object('id',uid);
end $$;
revoke all on function public.pellucid_admin_console(uuid) from public,anon;
grant execute on function public.pellucid_admin_console(uuid) to authenticated;

-- Retain the public 003 session and request-validation gate. Private account
-- registration is serialized with console binding and administrator revocation.
do $$begin
  if to_regprocedure('pellucid_private.account_sync_device(text,uuid,jsonb)') is null then
    alter function pellucid_private.account_sync(text,uuid,jsonb) rename to account_sync_device;
  end if;
end$$;
revoke all on function pellucid_private.account_sync_device(text,uuid,jsonb) from public,anon,authenticated;
create or replace function pellucid_private.account_sync(op text,device_id uuid,args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if op='register' then
    perform 1 from auth.users where id=auth.uid() for update;
    perform pellucid_private.require_session();
  end if;
  if exists(select from pellucid_private.admin_console_sessions c where c.owner=auth.uid()
    and c.session_id=(auth.jwt()->>'session_id')::uuid) then
    raise exception 'console session' using errcode='PT401'; end if;
  return pellucid_private.account_sync_device(op,device_id,args);
end $$;
revoke all on function pellucid_private.account_sync(text,uuid,jsonb) from public,anon,authenticated;

create or replace function pellucid_private.require_admin_device(device_id uuid) returns void
language plpgsql stable security invoker set search_path='' as $$
declare
  uid uuid := auth.uid();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
begin
  perform pellucid_private.require_session();
  if exists(select from pellucid_private.admin_console_sessions c where c.owner=uid and c.session_id=sid
    and c.expires_at<=statement_timestamp()) then raise exception 'console session expired' using errcode='PT401'; end if;
  if device_id is null or not exists(select from auth.users u where u.id=uid
    and u.raw_app_meta_data @> '{"pellucid_admin":true}') or not (
    exists(select from pellucid_private.devices d where d.owner=uid and d.session_id=sid
      and d.device=device_id and not d.revoked)
    or exists(select from pellucid_private.admin_console_sessions c where c.owner=uid
      and c.session_id=sid and c.device=device_id)
  ) then raise exception 'admin required' using errcode='42501'; end if;
end $$;
revoke all on function pellucid_private.require_admin_device(uuid) from public,anon,authenticated;

-- This view counts only current synchronization authorizations. In particular,
-- expired or deleted Auth sessions and browser console sessions cannot inflate it.
create or replace view pellucid_private.valid_devices as
  select distinct on (d.owner,d.device) d.owner,d.device,d.label,d.seen
  from pellucid_private.devices d join auth.sessions s on s.id=d.session_id and s.user_id=d.owner
    join auth.users u on u.id=d.owner
  where not d.revoked and u.email_confirmed_at is not null and u.deleted_at is null
    and (s.not_after is null or s.not_after>statement_timestamp())
    and (u.banned_until is null or u.banned_until<=statement_timestamp())
  order by d.owner,d.device,d.seen desc;
revoke all on pellucid_private.valid_devices from public,anon,authenticated;

create or replace function pellucid_private.pellucid_admin(device_id uuid,args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  action text := args->>'action';
  cfg pellucid_private.policy%rowtype;
  target_id uuid;
  target_device uuid;
  meta jsonb;
  value jsonb := args->'value';
  old_value jsonb;
  result jsonb;
  term text;
  filter_by text;
  skip_count int;
  until_day text;
  before_revision bigint;
  include_devices boolean := false;
  today date := (now() at time zone 'UTC')::date;
begin
  perform pellucid_private.require_admin_device(device_id);
  if jsonb_typeof(args) is distinct from 'object' or octet_length(args::text)>2048 then
    raise exception 'invalid command'; end if;

  if action in ('overview','list') then
    term := lower(trim(coalesce(args->>'search','')));
    filter_by := coalesce(args->>'filter','all');
    skip_count := coalesce((args->>'page')::int,0)*12;
    if length(term)>120 or skip_count<0 or filter_by not in ('all','free','plus','pro','paused') then
      raise exception 'invalid filter'; end if;
    if action='overview' and args - 'action' <> '{}' then raise exception 'invalid overview'; end if;
    with activity as (
      select owner,max(seen) as seen,count(*) as devices
      from pellucid_private.valid_devices group by owner
    ), members as materialized (
      select u.id,coalesce(u.email,'') as email,u.created_at as joined,
        a.seen,coalesce(a.devices,0) as devices,
        pellucid_private.plan(u.raw_app_meta_data) as plan,
        u.raw_app_meta_data->>'pellucid_until' as until,
        coalesce(u.raw_app_meta_data @> '{"pellucid_paused":true}',false) as paused,
        coalesce(u.raw_app_meta_data @> '{"pellucid_admin":true}',false) as admin
      from auth.users u left join activity a on a.owner=u.id
      where u.email_confirmed_at is not null and u.deleted_at is null
    ), matched as (
      select * from members where (filter_by='all' or plan=filter_by or (filter_by='paused' and paused))
        and (term='' or strpos(lower(email),term)>0)
    ), totals as (
      select count(*) as total,
        count(*) filter(where seen>=now()-interval '7 days') as active,
        count(*) filter(where paused) as paused,
        count(*) filter(where plan='free') as free,
        count(*) filter(where plan='plus') as plus,
        count(*) filter(where plan='pro') as pro,
        coalesce(sum(devices),0) as devices
      from members
    ), joined_days as (
      select (joined at time zone 'UTC')::date as day,count(*) as joined
      from members where joined >= ((today-13)::timestamp at time zone 'UTC')
        and joined < ((today+1)::timestamp at time zone 'UTC') group by 1
    ), days as (
      select today-i as day from generate_series(0,13) i
    )
    select case when action='overview' then jsonb_build_object(
      'revision',p.revision,'rules',p.rules,
      'total',t.total,'active',t.active,'paused',t.paused,
      'plans',jsonb_build_object('free',t.free,'plus',t.plus,'pro',t.pro),
      'devices',t.devices,
      'ownersWithData',(select count(*) from members m join pellucid_private.clocks c on c.owner=m.id where c.revision>0),
      'days',(select jsonb_agg(jsonb_build_object('day',to_char(d.day,'YYYY-MM-DD'),
        'joined',coalesce(j.joined,0)) order by d.day) from days d left join joined_days j using(day))
    ) else jsonb_build_object(
      'revision',p.revision,'rules',p.rules,
      'total',t.total,'active',t.active,'paused',t.paused,
      'matched',(select count(*) from matched),
      'users',coalesce((select jsonb_agg(to_jsonb(m) order by m.joined desc nulls last,m.id) from (
        select * from matched order by joined desc nulls last,id limit 12 offset skip_count) m),'[]')
    ) end into strict result from pellucid_private.policy p cross join totals t where p.id;
    return result;
  elsif action='devices' then
    if args - array['action','id'] <> '{}' or jsonb_typeof(args->'id') is distinct from 'string' then
      raise exception 'invalid device request'; end if;
    target_id := (args->>'id')::uuid;
    if not exists(select from auth.users u where u.id=target_id and u.email_confirmed_at is not null and u.deleted_at is null) then
      raise exception 'unknown account' using errcode='PT404'; end if;
    select jsonb_build_object('revision',p.revision,'devices',coalesce((
      select jsonb_agg(jsonb_build_object('id',d.device,'label',d.label,'seen',d.seen) order by d.seen desc,d.device)
      from pellucid_private.valid_devices d where d.owner=target_id),'[]'))
      into strict result from pellucid_private.policy p where p.id;
    return result;
  elsif action='audit' then
    if args - array['action','includeDevices','beforeRevision'] <> '{}'
      or (args ? 'includeDevices' and jsonb_typeof(args->'includeDevices') is distinct from 'boolean')
      or (args ? 'beforeRevision' and (jsonb_typeof(args->'beforeRevision') is distinct from 'number'
        or args->>'beforeRevision' !~ '^[0-9]{1,19}$')) then raise exception 'invalid audit filter'; end if;
    include_devices := coalesce((args->>'includeDevices')::boolean,false);
    before_revision := (args->>'beforeRevision')::bigint;
    select jsonb_build_object('entries',coalesce(jsonb_agg(to_jsonb(r) order by r.revision desc),'[]')) into result from (
      select l.revision,l.at_time as at,a.email as actor,t.email as target,l.target is null as policy,
        l.before_value as before,l.after_value as after
      from pellucid_private.admin_log l
      left join auth.users a on a.id=l.actor left join auth.users t on t.id=l.target
      where (include_devices or not l.device_event) and (before_revision is null or l.revision<before_revision)
      order by l.revision desc limit 50) r;
    return result;
  end if;

  select * into strict cfg from pellucid_private.policy where id for update;
  perform pellucid_private.require_admin_device(device_id);
  if args->'revision' is distinct from to_jsonb(cfg.revision) then
    raise exception 'stale revision' using errcode='PT409'; end if;
  if action='revoke' then
    if args - array['action','id','device','revision'] <> '{}'
      or jsonb_typeof(args->'id') is distinct from 'string' or jsonb_typeof(args->'device') is distinct from 'string' then
      raise exception 'invalid device request'; end if;
    target_id := (args->>'id')::uuid;
    target_device := (args->>'device')::uuid;
    select coalesce(u.raw_app_meta_data,'{}') into meta from auth.users u
      where u.id=target_id and u.email_confirmed_at is not null and u.deleted_at is null for update;
    if not found then raise exception 'account changed' using errcode='PT409'; end if;
    if target_id=uid or meta @> '{"pellucid_admin":true}' then
      raise exception 'protected account' using errcode='42501'; end if;
    perform pellucid_private.require_admin_device(device_id);
    if not exists(select from pellucid_private.valid_devices d where d.owner=target_id and d.device=target_device) then
      raise exception 'device changed' using errcode='PT409'; end if;
    update pellucid_private.devices d set revoked=true where d.owner=target_id and d.device=target_device and not d.revoked;
    if not found then raise exception 'device changed' using errcode='PT409'; end if;
    old_value := jsonb_build_object('device',target_device,'revoked',false);
    value := jsonb_build_object('device',target_device,'revoked',true);
  elsif action='policy' then
    if jsonb_typeof(value) is distinct from 'object' then raise exception 'invalid value'; end if;
    if value - array['free','plus','pro','files'] <> '{}' or jsonb_typeof(value->'files') is distinct from 'boolean'
      or exists(select from unnest(array['free','plus','pro']) k
        where jsonb_typeof(value->k) is distinct from 'number' or (value->>k) !~ '^[1-9][0-9]{0,2}$'
          or (value->>k)::int>800)
      or (value->>'free')::int>(value->>'plus')::int or (value->>'plus')::int>(value->>'pro')::int
      then raise exception 'invalid limits'; end if;
    old_value := cfg.rules;
    cfg.rules := value;
  elsif action='member' then
    if jsonb_typeof(value) is distinct from 'object' then raise exception 'invalid value'; end if;
    target_id := (args->>'id')::uuid;
    select coalesce(u.raw_app_meta_data,'{}') into strict meta from auth.users u
      where u.id=target_id and u.email_confirmed_at is not null and u.deleted_at is null for update;
    if target_id=uid or meta @> '{"pellucid_admin":true}' then
      raise exception 'protected account' using errcode='42501'; end if;
    perform pellucid_private.require_admin_device(device_id);
    until_day := value->>'until';
    if value - array['plan','until','paused'] <> '{}' or not (value ? 'until')
      or coalesce(value->>'plan','') not in ('free','plus','pro')
      or jsonb_typeof(value->'paused') is distinct from 'boolean'
      or (until_day is not null and (until_day !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        or until_day::date < today or value->>'plan'='free'))
      then raise exception 'invalid account settings'; end if;
    old_value := jsonb_build_object('plan',pellucid_private.plan(meta),'until',meta->>'pellucid_until',
      'paused',meta @> '{"pellucid_paused":true}');
    update auth.users set raw_app_meta_data=(meta-'pellucid_until') ||
      jsonb_strip_nulls(jsonb_build_object('pellucid_plan',value->>'plan',
        'pellucid_until',until_day,'pellucid_paused',value->'paused')) where id=target_id;
  else raise exception 'invalid operation'; end if;
  update pellucid_private.policy set revision=cfg.revision+1,rules=cfg.rules where id;
  insert into pellucid_private.admin_log(revision,actor,target,before_value,after_value,device_event)
    values(cfg.revision+1,uid,target_id,old_value,value,action='revoke');
  return jsonb_build_object('revision',cfg.revision+1);
end $$;
revoke all on function pellucid_private.pellucid_admin(uuid,jsonb) from public,anon,authenticated;
commit;
