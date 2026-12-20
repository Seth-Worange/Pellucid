-- Apply after 004. New signups are restricted as soon as this commits.
-- Also enable public.pellucid_before_user_created in Supabase Auth Hooks
-- for a useful client error. See docs/beta-access.md for bootstrap.
begin;
do $$begin
  if to_regprocedure('pellucid_private.admin_unmetered(uuid,jsonb)') is not null then
    raise exception 'Text budgets already installed. Do not reapply 005.';
  end if;
  if to_regprocedure('pellucid_private.require_admin_device(uuid)') is null then
    raise exception 'Install 004_admin_insights.sql first.';
  end if;
end$$;
alter table pellucid_private.policy add column if not exists beta_limit smallint
  not null default 30 check (beta_limit between 20 and 50);
create table if not exists pellucid_private.beta_invites (
  email text primary key check (email=lower(trim(email)) and length(email)<=254 and
    email ~ '^[a-z0-9_+%.-]{1,64}@[a-z0-9-]+([.][a-z0-9-]+)+$'
    and email not like '.%' and email not like '%.@%' and email not like '%..%'),
  expires_at timestamptz not null default (clock_timestamp()+interval '168 hours')
);
alter table pellucid_private.beta_invites enable row level security;
revoke all on pellucid_private.beta_invites from public,anon,authenticated;

-- The Auth hook is a read-only preflight. Never consume a seat here. Email
-- delivery, a duplicate identity or a later database write can still fail.
grant usage on schema public,pellucid_private to supabase_auth_admin;
grant select(email,expires_at) on pellucid_private.beta_invites to supabase_auth_admin;
drop policy if exists beta_preflight on pellucid_private.beta_invites;
create policy beta_preflight on pellucid_private.beta_invites for select to supabase_auth_admin
  using (expires_at>statement_timestamp());
create or replace function public.pellucid_before_user_created(event jsonb)
returns jsonb language sql stable security invoker set search_path='' as $$
  select case when exists (
    select 1 from pellucid_private.beta_invites
    where email=lower(trim(event#>>'{user,email}')) and expires_at>statement_timestamp()
  ) then '{}'::jsonb else
    '{"error":{"http_code":403,"message":"beta_invite_required"}}'::jsonb end
$$;
revoke all on function public.pellucid_before_user_created(jsonb) from public,anon,authenticated;
grant execute on function public.pellucid_before_user_created(jsonb) to supabase_auth_admin;

-- The trigger is authoritative even if the hook is disabled or registration
-- started before this migration. Keep a reservation until actual confirmation.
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
  if not found or (select count(*) from auth.users
    where id<>new.id and email_confirmed_at is not null and deleted_at is null)>=capacity then
    raise exception 'beta_invite_required' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function pellucid_private.enforce_beta_invite() from public,anon,authenticated;
drop trigger if exists pellucid_beta_access on auth.users;
-- AFTER also prevents INSERT ... ON CONFLICT DO NOTHING from consuming an invite.
create trigger pellucid_beta_access after insert or update of email_confirmed_at,deleted_at
  on auth.users for each row execute function pellucid_private.enforce_beta_invite();

-- Keep the established public session check, device binding, revision clock
-- and audit log. Existing commands still use the 004 implementation.
do $$begin
  if to_regprocedure('pellucid_private.account_admin(uuid,jsonb)') is null then
    alter function pellucid_private.pellucid_admin(uuid,jsonb) rename to account_admin;
  end if;
end$$;
revoke all on function pellucid_private.account_admin(uuid,jsonb) from public,anon,authenticated;
create or replace function pellucid_private.pellucid_admin(device_id uuid,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  action text := args->>'action';
  address text;
  cfg pellucid_private.policy%rowtype;
  deadline timestamptz;
  result jsonb;
begin
  if action is null or action not in ('invites','invite','revokeInvite') then
    return pellucid_private.account_admin(device_id,args);
  end if;
  perform pellucid_private.require_admin_device(device_id);
  if jsonb_typeof(args) is distinct from 'object' or octet_length(args::text)>2048 then
    raise exception 'invalid command' using errcode='PT400'; end if;
  if action='invites' then
    if args - 'action' <> '{}' then raise exception 'invalid request' using errcode='PT400'; end if;
    select jsonb_build_object('revision',p.revision,'capacity',p.beta_limit,
      'members',(select count(*) from auth.users where email_confirmed_at is not null and deleted_at is null),
      'pending',coalesce((select jsonb_agg(jsonb_build_object('email',email,'expires',expires_at)
        order by expires_at,email) from pellucid_private.beta_invites
        where expires_at>statement_timestamp()),'[]'))
      into strict result from pellucid_private.policy p where p.id;
    return result;
  end if;
  address := lower(trim(args->>'email'));
  if args - array['action','revision','email'] <> '{}' or jsonb_typeof(args->'email') is distinct from 'string' then
    raise exception 'invalid email' using errcode='PT400'; end if;
  select * into strict cfg from pellucid_private.policy where id for update;
  perform pellucid_private.require_admin_device(device_id);
  if args->'revision' is distinct from to_jsonb(cfg.revision) then
    raise exception 'stale revision' using errcode='PT409'; end if;
  delete from pellucid_private.beta_invites where expires_at<=clock_timestamp();
  if action='invite' then
    if exists(select from auth.users where email_confirmed_at is not null and deleted_at is null
        and lower(trim(email))=address)
      or exists(select from pellucid_private.beta_invites where email=address) then
      raise exception 'email already enrolled' using errcode='PT422'; end if;
    if (select count(*) from auth.users where email_confirmed_at is not null and deleted_at is null)
        + (select count(*) from pellucid_private.beta_invites)>=cfg.beta_limit then
      raise exception 'no beta seats' using errcode='PT409'; end if;
    begin
      insert into pellucid_private.beta_invites(email) values(address) returning expires_at into deadline;
    exception when check_violation then
      raise exception 'invalid email' using errcode='PT400';
    end;
  else
    delete from pellucid_private.beta_invites where email=address returning expires_at into deadline;
    if not found then raise exception 'invitation changed' using errcode='PT409'; end if;
  end if;
  update pellucid_private.policy set revision=cfg.revision+1 where id;
  insert into pellucid_private.admin_log(revision,actor,before_value,after_value)
    values(cfg.revision+1,auth.uid(),
      jsonb_build_object('invitation',address,'expires',case when action='revokeInvite' then deadline end),
      jsonb_build_object('invitation',address,'expires',case when action='invite' then deadline end));
  return jsonb_build_object('revision',cfg.revision+1);
end $$;
revoke all on function pellucid_private.pellucid_admin(uuid,jsonb) from public,anon,authenticated;
commit;
