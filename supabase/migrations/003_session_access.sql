-- Install once after 002_admin.sql. Does not grant roles or change user data.
begin;
-- Resolve all Auth columns before replacing either public entry point.
do $$
begin
  perform s.not_after,u.email_confirmed_at,u.banned_until,u.deleted_at
    from auth.sessions s join auth.users u on u.id=s.user_id limit 0;
  if to_regprocedure('pellucid_private.account_sync(text,uuid,jsonb)') is null then
    alter function public.pellucid_sync(text,uuid,jsonb) rename to account_sync;
    alter function public.account_sync(text,uuid,jsonb) set schema pellucid_private;
    alter function public.pellucid_admin(uuid,jsonb) set schema pellucid_private;
  end if;
end $$;
revoke all on function pellucid_private.account_sync(text,uuid,jsonb),
  pellucid_private.pellucid_admin(uuid,jsonb) from public,anon,authenticated;

create or replace function pellucid_private.require_session() returns void
language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists (
    select from auth.sessions s join auth.users u on s.user_id=u.id
    where s.id=(auth.jwt()->>'session_id')::uuid and u.id=auth.uid()
      and u.email_confirmed_at is not null and u.deleted_at is null
      and (s.not_after is null or s.not_after>statement_timestamp())
      and (u.banned_until is null or u.banned_until<=statement_timestamp())
  ) then raise exception 'session expired' using errcode='PT401'; end if;
end $$;
revoke all on function pellucid_private.require_session() from public,anon,authenticated;

create or replace function public.pellucid_sync(op text,device_id uuid,args jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  perform pellucid_private.require_session();
  if device_id is null or op is null or op not in
    ('register','devices','revoke','identity','access','changes','read','push')
    or jsonb_typeof(args) is distinct from 'object' then
    raise exception 'invalid request' using errcode='PT400';
  end if;
  if op='register' then
    if (args ? 'label' and (jsonb_typeof(args->'label')<>'string'
        or length(args->>'label') not between 1 and 80
        or args->>'label' ~ U&'[[:cntrl:]\2028-\202E\2066-\2069]')) then
      raise exception 'invalid device name' using errcode='PT400';
    end if;
    if exists(select from pellucid_private.devices d where d.owner=auth.uid()
      and d.session_id=(auth.jwt()->>'session_id')::uuid and d.device<>device_id) then
      raise exception 'device changed' using errcode='PT401';
    end if;
  elsif op='push' then
    if jsonb_typeof(args->'patch') is distinct from 'object' or jsonb_typeof(args->'remove') is distinct from 'array'
      or exists(select from jsonb_each(args->'patch') t where jsonb_typeof(t.value)<>'string'
        or length(t.key) not between 1 and 256 or t.key in ('__proto__','prototype','constructor'))
      or exists(select from jsonb_array_elements(args->'remove') t where jsonb_typeof(t.value)<>'string'
        or length(t.value#>>'{}') not between 1 and 256)
    then raise exception 'invalid document parts' using errcode='PT400'; end if;
  end if;
  return pellucid_private.account_sync(op,device_id,args);
end $$;
revoke all on function public.pellucid_sync(text,uuid,jsonb) from public,anon;
grant execute on function public.pellucid_sync(text,uuid,jsonb) to authenticated;

create or replace function public.pellucid_admin(device_id uuid,args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  perform pellucid_private.require_session();
  if args->>'action' in ('policy','member') then
    -- Recheck authority after waiting for any other in-flight policy change.
    if not exists(select from auth.users u where u.id=auth.uid()
      and u.raw_app_meta_data @> '{"pellucid_admin":true}') then
      raise exception 'admin required' using errcode='42501';
    end if;
    perform 1 from pellucid_private.policy where id for update;
    perform pellucid_private.require_session();
  end if;
  return pellucid_private.pellucid_admin(device_id,args);
end $$;
revoke all on function public.pellucid_admin(uuid,jsonb) from public,anon;
grant execute on function public.pellucid_admin(uuid,jsonb) to authenticated;
commit;
