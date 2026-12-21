-- Apply after 008. A receipt contains no identity data: the Worker knows the
-- random ticket before the request, so a lost response cannot orphan a purge.
begin;
create table if not exists pellucid_private.deletion_receipts (
  receipt bytea primary key, created_at timestamptz not null default now()
);
alter table pellucid_private.deletion_receipts enable row level security;
revoke all on pellucid_private.deletion_receipts from public, anon, authenticated;

-- Keep elevated operations out of the exposed API schema. The SQL-standard
-- RETURN bodies bind their dependencies at definition time, so neither API
-- role needs USAGE on the private schema or access to its tables.
create or replace function pellucid_private.deletion_committed(account_id uuid, ticket uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select from pellucid_private.deletion_receipts
    where receipt=sha256(uuid_send(account_id)||uuid_send(ticket)))
$$;
revoke all on function pellucid_private.deletion_committed(uuid,uuid) from public,authenticated;
grant execute on function pellucid_private.deletion_committed(uuid,uuid) to anon;
create or replace function public.pellucid_deletion_committed(account_id uuid, ticket uuid)
returns boolean language sql stable security invoker set search_path=''
return pellucid_private.deletion_committed(account_id,ticket);
revoke all on function public.pellucid_deletion_committed(uuid,uuid) from public,authenticated;
-- Capability check only. Neither parameter on its own reveals account status.
grant execute on function public.pellucid_deletion_committed(uuid,uuid) to anon;

-- Return active sessions only, with an opaque handle so a stale device row
-- can never sign out a new login on the same machine.
create or replace function pellucid_private.my_devices()
returns jsonb language sql stable security invoker set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',d.device,'label',d.label,'seen',d.seen,
    'ref',encode(sha256(uuid_send(d.session_id)),'hex')) order by d.seen desc),'[]')
  from pellucid_private.devices d join auth.sessions s on s.id=d.session_id and s.user_id=d.owner
  where d.owner=auth.uid() and not d.revoked and (s.not_after is null or s.not_after>statement_timestamp())
$$;
revoke all on function pellucid_private.my_devices() from public,anon,authenticated;
do $$begin
  if to_regprocedure('public.pellucid_note_lease(uuid,jsonb)') is null then raise exception 'Install 008 first'; end if;
  if to_regprocedure('pellucid_private.account_device_legacy(text,uuid,jsonb)') is null then
    alter function pellucid_private.account_sync_device(text,uuid,jsonb) rename to account_device_legacy;
  end if;
end$$;
create or replace function pellucid_private.account_sync_device(op text,device_id uuid,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  result:=pellucid_private.account_device_legacy(op,device_id,args);
  -- Paused devices don't send 'changes'. Keep their last-seen time useful
  -- without writing a row for every manual refresh.
  if op='devices' then
    update pellucid_private.devices set seen=now()
      where owner=auth.uid() and device=device_id and session_id=(auth.jwt()->>'session_id')::uuid
        and not revoked and seen<now()-interval '5 minutes';
  end if;
  if op in ('register','devices','revoke') then return pellucid_private.my_devices(); end if;
  return result;
end $$;
revoke all on function pellucid_private.account_sync_device(text,uuid,jsonb) from public,anon,authenticated;

create or replace function pellucid_private.sign_out(device_id uuid, target uuid, handle text, all_others boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid:=auth.uid();
  current_sid uuid:=(auth.jwt()->>'session_id')::uuid;
  victim uuid;
begin
  perform pellucid_private.require_session();
  perform 1 from auth.users where id=uid for update;
  perform pellucid_private.require_session();
  perform pellucid_private.sync_unmetered('access',device_id,'{}');
  if all_others and target is null and handle is null then
    update pellucid_private.devices set revoked=true where owner=uid and session_id<>current_sid and not revoked;
    delete from pellucid_private.note_leases where owner=uid and sid<>current_sid;
    delete from auth.sessions where user_id=uid and id<>current_sid;
  elsif all_others is false and target is not null and target<>device_id and handle is not null then
    select d.session_id into victim from pellucid_private.devices d
      where d.owner=uid and d.device=target and not d.revoked and d.session_id<>current_sid
        and encode(sha256(uuid_send(d.session_id)),'hex')=handle;
    if not found then raise exception 'session changed' using errcode='PT409'; end if;
    update pellucid_private.devices set revoked=true where owner=uid and session_id=victim;
    delete from pellucid_private.note_leases l where l.owner=uid and l.sid=victim;
    delete from auth.sessions where user_id=uid and id=victim;
  else raise exception 'invalid sign out' using errcode='PT400'; end if;
  return pellucid_private.my_devices();
end $$;
revoke all on function pellucid_private.sign_out(uuid,uuid,text,boolean) from public,anon;
grant execute on function pellucid_private.sign_out(uuid,uuid,text,boolean) to authenticated;
create or replace function public.pellucid_sign_out(device_id uuid, target uuid, handle text, all_others boolean)
returns jsonb language sql security invoker set search_path=''
return pellucid_private.sign_out(device_id,target,handle,all_others);
revoke all on function public.pellucid_sign_out(uuid,uuid,text,boolean) from public,anon;
grant execute on function public.pellucid_sign_out(uuid,uuid,text,boolean) to authenticated;

create or replace function pellucid_private.delete_account(device_id uuid, confirmation text, ticket uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid:=auth.uid();
  address text;
  administrator boolean;
begin
  perform pellucid_private.require_session();
  -- Same lock order as membership changes. Two administrators cannot both
  -- observe a second administrator and leave the project without one.
  perform 1 from pellucid_private.policy where id for update;
  select u.email, u.raw_app_meta_data @> '{"pellucid_admin":true}' into strict address,administrator
    from auth.users u where u.id=uid for update;
  perform pellucid_private.require_session();
  perform pellucid_private.sync_unmetered('access',device_id,'{}');
  if ticket is null or address is null or confirmation is distinct from 'DELETE '||address then
    raise exception 'confirmation mismatch' using errcode='PT400'; end if;
  if not exists(select from auth.sessions s where s.user_id=uid and s.id=(auth.jwt()->>'session_id')::uuid
    and s.created_at between clock_timestamp()-interval '15 minutes' and clock_timestamp()) then
    raise exception 'recent sign in required' using errcode='PT403'; end if;
  if administrator and not exists(select from auth.users u where u.id<>uid
    and u.raw_app_meta_data @> '{"pellucid_admin":true}' and u.email_confirmed_at is not null
    and u.deleted_at is null and (u.banned_until is null or u.banned_until<=now())) then
    raise exception 'last administrator' using errcode='PT409'; end if;
  delete from auth.sessions where user_id=uid;
  delete from pellucid_private.beta_invites where email=lower(address);
  update pellucid_private.admin_log set before_value=before_value||'{"invitation":"[deleted]"}',
    after_value=after_value||'{"invitation":"[deleted]"}'
    where before_value->>'invitation'=lower(address) or after_value->>'invitation'=lower(address);
  -- Foreign keys remove identities, documents, devices and leases. The
  -- document budget trigger releases exactly the removed text storage.
  delete from auth.users where id=uid;
  if not found then raise exception 'session expired' using errcode='PT401'; end if;
  insert into pellucid_private.deletion_receipts(receipt) values(sha256(uuid_send(uid)||uuid_send(ticket)));
  return jsonb_build_object('deleted',uid);
end $$;
revoke all on function pellucid_private.delete_account(uuid,text,uuid) from public,anon;
grant execute on function pellucid_private.delete_account(uuid,text,uuid) to authenticated;
create or replace function public.pellucid_delete_account(device_id uuid, confirmation text, ticket uuid)
returns jsonb language sql security invoker set search_path=''
return pellucid_private.delete_account(device_id,confirmation,ticket);
revoke all on function public.pellucid_delete_account(uuid,text,uuid) from public,anon;
grant execute on function public.pellucid_delete_account(uuid,text,uuid) to authenticated;
commit;
