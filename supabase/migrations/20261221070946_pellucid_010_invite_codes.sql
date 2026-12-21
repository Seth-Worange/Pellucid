-- One seat per email or unused code. Redemption only reserves the email,
-- the existing Auth hook and confirmation trigger still guard registration.
begin;
create table pellucid_private.beta_codes (
  id uuid primary key default gen_random_uuid(),
  digest bytea not null unique,
  expires_at timestamptz not null default (clock_timestamp()+interval '168 hours')
);
alter table pellucid_private.beta_codes enable row level security;
revoke all on pellucid_private.beta_codes from public,anon,authenticated;
alter table pellucid_private.beta_invites add column claimed_digest bytea unique;

alter function pellucid_private.pellucid_admin(uuid,jsonb) rename to admin_before_codes;
revoke all on function pellucid_private.admin_before_codes(uuid,jsonb) from public,anon,authenticated;
create function pellucid_private.pellucid_admin(device_id uuid,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  action text := args->>'action';
  cfg pellucid_private.policy%rowtype;
  entry pellucid_private.beta_codes%rowtype;
  secret text;
  label text;
  result jsonb;
begin
  if action='invites' and args->'codes'='true'::jsonb then
    result := pellucid_private.admin_before_codes(device_id,args-'codes');
    return result || jsonb_build_object('codes',coalesce((
      select jsonb_agg(jsonb_build_object('id',id,'expires',expires_at) order by expires_at)
      from pellucid_private.beta_codes where expires_at>statement_timestamp()),'[]'::jsonb));
  end if;
  if action is null or action not in ('invite','createCode','revokeCode') then
    return pellucid_private.admin_before_codes(device_id,args);
  end if;
  perform pellucid_private.require_admin_device(device_id);
  select * into strict cfg from pellucid_private.policy where id for update;
  perform pellucid_private.require_admin_device(device_id);
  if args->'revision' is distinct from to_jsonb(cfg.revision) then
    raise exception 'stale revision' using errcode='PT409'; end if;
  delete from pellucid_private.beta_codes where expires_at<=clock_timestamp();
  if action<>'revokeCode' and (select count(*) from auth.users where email_confirmed_at is not null and deleted_at is null)
    + (select count(*) from pellucid_private.beta_invites where expires_at>clock_timestamp())
    + (select count(*) from pellucid_private.beta_codes)>=cfg.beta_limit then
    raise exception 'no beta seats' using errcode='PT409'; end if;
  if action='invite' then return pellucid_private.admin_before_codes(device_id,args); end if;
  if action='createCode' then
    if args - array['action','revision'] <> '{}' then raise exception 'invalid command' using errcode='PT400'; end if;
    secret := replace(gen_random_uuid()::text,'-','');
    insert into pellucid_private.beta_codes(digest) values(sha256(convert_to(secret,'UTF8'))) returning * into entry;
  else
    if args - array['action','revision','id'] <> '{}' then raise exception 'invalid command' using errcode='PT400'; end if;
    delete from pellucid_private.beta_codes where id=(args->>'id')::uuid returning * into entry;
    if not found then raise exception 'invitation changed' using errcode='PT409'; end if;
  end if;
  update pellucid_private.policy set revision=cfg.revision+1 where id;
  label := 'code #'||left(entry.id::text,8);
  insert into pellucid_private.admin_log(revision,actor,before_value,after_value)
    values(cfg.revision+1,auth.uid(),
      jsonb_build_object('invitation',label,'expires',case when action='revokeCode' then entry.expires_at end),
      jsonb_build_object('invitation',label,'expires',case when action='createCode' then entry.expires_at end));
  result := jsonb_build_object('revision',cfg.revision+1);
  if action='createCode' then
    return result || jsonb_build_object('code',secret,'id',entry.id,'expires',entry.expires_at);
  end if;
  return result;
end $$;
revoke all on function pellucid_private.pellucid_admin(uuid,jsonb) from public,anon,authenticated;

create function pellucid_private.claim_invite(code text, email_address text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  address text := lower(trim(email_address));
  token bytea;
  deadline timestamptz;
begin
  if code is null or code !~ '^[0-9a-f]{32}$' or address is null or length(address)>254
     or address !~ '^[a-z0-9_+%.-]{1,64}@[a-z0-9-]+([.][a-z0-9-]+)+$'
     or address like '.%' or address like '%.@%' or address like '%..%' then return false; end if;
  token := sha256(convert_to(code,'UTF8'));
  -- A repeat for the same address can resume after an interrupted signup.
  -- Random invalid requests never take the shared policy lock.
  if not exists(select from pellucid_private.beta_codes where digest=token and expires_at>clock_timestamp()) then
    return exists(select from pellucid_private.beta_invites where claimed_digest=token and email=address and expires_at>clock_timestamp());
  end if;
  perform 1 from pellucid_private.policy where id for update;
  select expires_at into deadline from pellucid_private.beta_codes where digest=token and expires_at>clock_timestamp() for update;
  if not found then
    return exists(select from pellucid_private.beta_invites where claimed_digest=token and email=address and expires_at>clock_timestamp());
  end if;
  if exists(select from auth.users where lower(trim(email))=address and deleted_at is null and email_confirmed_at is not null)
     or exists(select from pellucid_private.beta_invites where email=address and expires_at>clock_timestamp()) then return false; end if;
  delete from pellucid_private.beta_invites where email=address;
  insert into pellucid_private.beta_invites(email,expires_at,claimed_digest) values(address,deadline,token);
  delete from pellucid_private.beta_codes where digest=token;
  update pellucid_private.policy set revision=revision+1 where id;
  return true;
end $$;
revoke all on function pellucid_private.claim_invite(text,text) from public,authenticated;
grant execute on function pellucid_private.claim_invite(text,text) to anon;
create function public.pellucid_claim_invite(code text,email_address text)
returns boolean language sql security invoker set search_path=''
return pellucid_private.claim_invite(code,email_address);
revoke all on function public.pellucid_claim_invite(text,text) from public,authenticated;
grant execute on function public.pellucid_claim_invite(text,text) to anon;

-- Only the signed-in device can read its own password status. Use the
-- existing metered text counter without turning on document sync.
create function pellucid_private.account_info(device_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare usage jsonb;
begin
  usage := public.pellucid_text_usage(device_id);
  return jsonb_build_object('textUsage',usage,'passwordSet',
    (select coalesce(length(encrypted_password)>0,false) from auth.users where id=auth.uid()));
end $$;
revoke all on function pellucid_private.account_info(uuid) from public,anon;
grant execute on function pellucid_private.account_info(uuid) to authenticated;
create function public.pellucid_account_info(device_id uuid)
returns jsonb language sql security invoker set search_path=''
return pellucid_private.account_info(device_id);
revoke all on function public.pellucid_account_info(uuid) from public,anon;
grant execute on function public.pellucid_account_info(uuid) to authenticated;
commit;
