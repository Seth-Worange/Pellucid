-- Apply after 001_sync.sql. This migration deliberately grants nobody the admin role.
begin;
do $$begin
  if to_regprocedure('pellucid_private.account_sync(text,uuid,jsonb)') is not null then
    raise exception 'Session checks already installed. Do not reapply 002.';
  end if;
end$$;
create table if not exists pellucid_private.policy (
  id boolean primary key default true check(id),
  revision bigint not null default 0,
  rules jsonb not null default '{"free":800,"plus":800,"pro":800,"files":true}'
);
insert into pellucid_private.policy(id) values(true) on conflict do nothing;
create table if not exists pellucid_private.admin_log (
  revision bigint primary key, at_time timestamptz not null default now(),
  actor uuid not null, target uuid, before_value jsonb not null, after_value jsonb not null
);
alter table pellucid_private.policy enable row level security;
alter table pellucid_private.admin_log enable row level security;
revoke all on pellucid_private.policy,pellucid_private.admin_log from public,anon,authenticated;

-- Expiry is inclusive through the indicated UTC date. Unrecognised plans fail closed.
create or replace function pellucid_private.plan(meta jsonb) returns text
language sql stable set search_path='' as $$
  select case when meta->>'pellucid_plan' in ('plus','pro')
    and (meta->>'pellucid_until' is null or
      (meta->>'pellucid_until' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       and meta->>'pellucid_until'>=to_char(now() at time zone 'UTC','YYYY-MM-DD')))
    then meta->>'pellucid_plan' else 'free' end
$$;
revoke all on function pellucid_private.plan(jsonb) from public,anon,authenticated;

-- Keep the original sync implementation private so there is only one public gate.
do $$
begin
  if to_regprocedure('pellucid_private.pellucid_sync(text,uuid,jsonb)') is null then
    alter function public.pellucid_sync(text,uuid,jsonb) set schema pellucid_private;
  end if;
end $$;
revoke all on function pellucid_private.pellucid_sync(text,uuid,jsonb) from public,anon,authenticated;

create or replace function public.pellucid_sync(op text, device_id uuid, args jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  meta jsonb;
  rules jsonb;
begin
  select coalesce(u.raw_app_meta_data,'{}') into strict meta from auth.users u where u.id=uid;
  if op='access' then
    perform pellucid_private.pellucid_sync('identity',device_id,'{}');
    select p.rules into strict rules from pellucid_private.policy p where id;
    return jsonb_build_object('id',uid,
      'files',rules->'files'='true'::jsonb and not (meta @> '{"pellucid_paused":true}'),
      'limit',(rules->>pellucid_private.plan(meta))::int * 1000000);
  end if;
  if op not in ('register','devices','revoke') and meta @> '{"pellucid_paused":true}' then
    raise exception 'sync paused' using errcode='PT423';
  end if;
  return pellucid_private.pellucid_sync(op,device_id,args);
end $$;
revoke all on function public.pellucid_sync(text,uuid,jsonb) from public,anon;
grant execute on function public.pellucid_sync(text,uuid,jsonb) to authenticated;

create or replace function public.pellucid_admin(device_id uuid, args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  action text := args->>'action';
  cfg pellucid_private.policy%rowtype;
  target_id uuid;
  meta jsonb;
  value jsonb := args->'value';
  old_value jsonb;
  result jsonb;
  term text;
  filter_by text;
  skip_count int;
  until_day text;
begin
  -- Recheck current admin status, session and device on each operation. A valid
  -- but stale JWT, a Pro plan, and editable user metadata are never sufficient.
  if uid is null or sid is null or not exists (
    select 1 from auth.users u join auth.sessions s on s.user_id=u.id
      join pellucid_private.devices d on d.owner=u.id and d.session_id=s.id
    where u.id=uid and s.id=sid and d.device=device_id and not d.revoked
      and u.email_confirmed_at is not null and u.raw_app_meta_data @> '{"pellucid_admin":true}'
  ) then raise exception 'admin required' using errcode='42501'; end if;
  if jsonb_typeof(args) is distinct from 'object' or octet_length(args::text)>2048 then
    raise exception 'invalid command'; end if;

  if action='list' then
    term := lower(trim(coalesce(args->>'search','')));
    filter_by := coalesce(args->>'filter','all');
    skip_count := coalesce((args->>'page')::int,0)*12;
    if length(term)>120 or skip_count<0 or filter_by not in ('all','free','plus','pro','paused') then
      raise exception 'invalid filter'; end if;
    -- Snapshot and revision come from the same statement. No document or
    -- credential columns appear in the result, including nested metadata.
    with activity as (
      select owner,max(seen) as seen,count(distinct device) as devices
      from pellucid_private.devices where not revoked group by owner
    ), members as materialized (
      select u.id,coalesce(u.email,'') as email,u.created_at as joined,
        greatest(u.last_sign_in_at,a.seen) as seen,coalesce(a.devices,0) as devices,
        pellucid_private.plan(u.raw_app_meta_data) as plan,
        u.raw_app_meta_data->>'pellucid_until' as until,
        coalesce(u.raw_app_meta_data @> '{"pellucid_paused":true}',false) as paused,
        coalesce(u.raw_app_meta_data @> '{"pellucid_admin":true}',false) as admin
      from auth.users u left join activity a on a.owner=u.id where u.email_confirmed_at is not null
    ), matched as (
      select * from members where (filter_by='all' or plan=filter_by or (filter_by='paused' and paused))
        and (term='' or strpos(lower(email),term)>0)
    )
    select jsonb_build_object(
      'revision',p.revision,'rules',p.rules,
      'total',(select count(*) from members),
      'active',(select count(*) from members where seen>=now()-interval '7 days'),
      'paused',(select count(*) from members where paused),
      'matched',(select count(*) from matched),
      'users',coalesce((select jsonb_agg(to_jsonb(m)) from (
        select * from matched order by joined desc nulls last,id limit 12 offset skip_count) m),'[]')
    ) into strict result from pellucid_private.policy p where p.id;
    return result;
  elsif action='audit' then
    select jsonb_build_object('entries',coalesce(jsonb_agg(to_jsonb(r)),'[]')) into result from (
      select l.revision,l.at_time as at,a.email as actor,t.email as target,l.target is null as policy,
        l.before_value as before,l.after_value as after
      from pellucid_private.admin_log l
      left join auth.users a on a.id=l.actor left join auth.users t on t.id=l.target
      order by l.revision desc limit 50) r;
    return result;
  end if;

  select * into strict cfg from pellucid_private.policy where id for update;
  if args->'revision' is distinct from to_jsonb(cfg.revision) then
    raise exception 'stale revision' using errcode='PT409'; end if;
  if jsonb_typeof(value) is distinct from 'object' then raise exception 'invalid value'; end if;
  if action='policy' then
    if value - array['free','plus','pro','files'] <> '{}' or jsonb_typeof(value->'files') is distinct from 'boolean'
      or exists(select from unnest(array['free','plus','pro']) k
        where jsonb_typeof(value->k) is distinct from 'number' or (value->>k) !~ '^[1-9][0-9]{0,2}$'
          or (value->>k)::int>800)
      or (value->>'free')::int>(value->>'plus')::int or (value->>'plus')::int>(value->>'pro')::int
      then raise exception 'invalid limits'; end if;
    old_value := cfg.rules;
    cfg.rules := value;
  elsif action='member' then
    target_id := (args->>'id')::uuid;
    select coalesce(u.raw_app_meta_data,'{}') into strict meta from auth.users u
      where u.id=target_id and u.email_confirmed_at is not null for update;
    if target_id=uid or meta @> '{"pellucid_admin":true}' then
      raise exception 'protected account' using errcode='42501'; end if;
    until_day := value->>'until';
    if value - array['plan','until','paused'] <> '{}' or not (value ? 'until')
      or coalesce(value->>'plan','') not in ('free','plus','pro')
      or jsonb_typeof(value->'paused') is distinct from 'boolean'
      or (until_day is not null and (until_day !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        or until_day::date < (now() at time zone 'UTC')::date or value->>'plan'='free'))
      then raise exception 'invalid account settings'; end if;
    old_value := jsonb_build_object('plan',pellucid_private.plan(meta),'until',meta->>'pellucid_until',
      'paused',meta @> '{"pellucid_paused":true}');
    update auth.users set raw_app_meta_data=(meta-'pellucid_until') ||
      jsonb_strip_nulls(jsonb_build_object('pellucid_plan',value->>'plan',
        'pellucid_until',until_day,'pellucid_paused',value->'paused')) where id=target_id;
  else raise exception 'invalid operation'; end if;
  update pellucid_private.policy set revision=cfg.revision+1,rules=cfg.rules where id;
  insert into pellucid_private.admin_log(revision,actor,target,before_value,after_value)
    values(cfg.revision+1,uid,target_id,old_value,value);
  return jsonb_build_object('revision',cfg.revision+1);
end $$;
revoke all on function public.pellucid_admin(uuid,jsonb) from public,anon;
grant execute on function public.pellucid_admin(uuid,jsonb) to authenticated;
commit;
