-- The original owner is outside the beta pool. This is a seat exemption,
-- not a role grant. Later role or plan changes never create additional seats.
begin;
alter table pellucid_private.policy add column beta_owner uuid references auth.users(id) on delete set null;
with owners as (
  select array_agg(id) as ids from auth.users where deleted_at is null and email_confirmed_at is not null
    and raw_app_meta_data @> '{"pellucid_admin":true}'
)
update pellucid_private.policy p set beta_owner=owners.ids[1],revision=p.revision+1
  from owners where p.id and cardinality(owners.ids)=1;

create function pellucid_private.beta_members(exclude_id uuid default null)
returns bigint language sql stable security invoker set search_path='' as $$
  select count(*) from auth.users u cross join pellucid_private.policy p
    where p.id and u.deleted_at is null and u.email_confirmed_at is not null
      and u.id is distinct from p.beta_owner and u.id is distinct from exclude_id
$$;
revoke all on function pellucid_private.beta_members(uuid) from public,anon,authenticated;

create or replace function pellucid_private.enforce_beta_invite()
returns trigger language plpgsql security definer set search_path='' as $$
declare
  address text := lower(trim(new.email));
  capacity int;
begin
  if tg_op='UPDATE' and (new.email_confirmed_at is null or new.deleted_at is not null
     or (old.email_confirmed_at is not null and old.deleted_at is null)) then
    return new;
  end if;
  -- Serialize activation with other signups and administrator changes. Check
  -- expiry after waiting for the lock, including on a later OTP verification.
  select beta_limit into strict capacity from pellucid_private.policy where id for update;
  if new.email_confirmed_at is not null then
    delete from pellucid_private.beta_invites where email=address and expires_at>clock_timestamp();
  else
    perform 1 from pellucid_private.beta_invites where email=address and expires_at>clock_timestamp();
  end if;
  -- AFTER triggers see the newly confirmed account. Do not count it twice.
  if not found or pellucid_private.beta_members(new.id)>=capacity then
    raise exception 'beta_invite_required' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function pellucid_private.enforce_beta_invite() from public,anon,authenticated;

-- Count and reserve both invitation types under the same policy lock.
create or replace function pellucid_private.pellucid_admin(device_id uuid,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  action text := args->>'action';
  cfg pellucid_private.policy%rowtype;
  entry pellucid_private.beta_codes%rowtype;
  secret text;
  label text;
  result jsonb;
begin
  if action is null or action not in ('invites','invite','revokeInvite','createCode','revokeCode') then
    return pellucid_private.admin_before_codes(device_id,args);
  end if;
  perform pellucid_private.require_admin_device(device_id);
  if jsonb_typeof(args) is distinct from 'object' or octet_length(args::text)>2048 then
    raise exception 'invalid command' using errcode='PT400'; end if;
  if action='invites' then
    if args-'action' not in ('{}'::jsonb,'{"codes":true}'::jsonb) then
      raise exception 'invalid request' using errcode='PT400'; end if;
    select jsonb_build_object('revision',p.revision,'capacity',p.beta_limit,
      'members',pellucid_private.beta_members(),
      'pending',coalesce((select jsonb_agg(jsonb_build_object('email',email,'expires',expires_at)
        order by expires_at,email) from pellucid_private.beta_invites where expires_at>statement_timestamp()),'[]'))
      || case when args ? 'codes' then jsonb_build_object('codes',coalesce((
        select jsonb_agg(jsonb_build_object('id',id,'expires',expires_at) order by expires_at)
        from pellucid_private.beta_codes where expires_at>statement_timestamp()),'[]')) else '{}'::jsonb end
      into strict result from pellucid_private.policy p where p.id;
    return result;
  end if;
  select * into strict cfg from pellucid_private.policy where id for update;
  perform pellucid_private.require_admin_device(device_id);
  if args->'revision' is distinct from to_jsonb(cfg.revision) then
    raise exception 'stale revision' using errcode='PT409'; end if;
  delete from pellucid_private.beta_codes where expires_at<=clock_timestamp();
  delete from pellucid_private.beta_invites where expires_at<=clock_timestamp();
  if action in ('invite','createCode') and pellucid_private.beta_members()
    + (select count(*) from pellucid_private.beta_invites)
    + (select count(*) from pellucid_private.beta_codes)>=cfg.beta_limit then
    raise exception 'no beta seats' using errcode='PT409'; end if;
  if action in ('invite','revokeInvite') then
    if args - array['action','revision','email'] <> '{}' or jsonb_typeof(args->'email') is distinct from 'string' then
      raise exception 'invalid email' using errcode='PT400'; end if;
    label := lower(trim(args->>'email'));
    if action='invite' then
      if exists(select from auth.users where email_confirmed_at is not null and deleted_at is null
          and lower(trim(email))=label) or exists(select from pellucid_private.beta_invites where email=label) then
        raise exception 'email already enrolled' using errcode='PT422'; end if;
      begin
        insert into pellucid_private.beta_invites(email) values(label) returning expires_at into entry.expires_at;
      exception when check_violation then
        raise exception 'invalid email' using errcode='PT400';
      end;
    else
      delete from pellucid_private.beta_invites where email=label returning expires_at into entry.expires_at;
      if not found then raise exception 'invitation changed' using errcode='PT409'; end if;
    end if;
  else
    if action='createCode' then
      if args - array['action','revision'] <> '{}' then raise exception 'invalid command' using errcode='PT400'; end if;
      secret := replace(gen_random_uuid()::text,'-','');
      insert into pellucid_private.beta_codes(digest) values(sha256(convert_to(secret,'UTF8'))) returning * into entry;
    else
      if args - array['action','revision','id'] <> '{}' then raise exception 'invalid command' using errcode='PT400'; end if;
      delete from pellucid_private.beta_codes where id=(args->>'id')::uuid returning * into entry;
      if not found then raise exception 'invitation changed' using errcode='PT409'; end if;
    end if;
    label := 'code #'||left(entry.id::text,8);
  end if;
  update pellucid_private.policy set revision=cfg.revision+1 where id;
  insert into pellucid_private.admin_log(revision,actor,before_value,after_value)
    values(cfg.revision+1,auth.uid(),
      jsonb_build_object('invitation',label,'expires',case when action in ('revokeInvite','revokeCode') then entry.expires_at end),
      jsonb_build_object('invitation',label,'expires',case when action in ('invite','createCode') then entry.expires_at end));
  result := jsonb_build_object('revision',cfg.revision+1);
  if action='createCode' then
    return result || jsonb_build_object('code',secret,'id',entry.id,'expires',entry.expires_at);
  end if;
  return result;
end $$;
revoke all on function pellucid_private.pellucid_admin(uuid,jsonb) from public,anon,authenticated;
commit;
