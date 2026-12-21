-- Apply after 007. One writer per account and note. A lease is transient:
-- no document revision, device name, or editor content is stored here.
begin;
create table if not exists pellucid_private.note_leases (
  owner uuid not null references auth.users(id) on delete cascade,
  key text not null, sid uuid not null, lease uuid not null,
  expires timestamptz not null, primary key(owner,key)
);
alter table pellucid_private.note_leases enable row level security;
revoke all on pellucid_private.note_leases from public,anon,authenticated;

create or replace function public.pellucid_note_lease(device_id uuid,args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  session_key uuid := (auth.jwt()->>'session_id')::uuid;
  k text := args->>'key';
  action text := args->>'action';
  token uuid := (args->>'lease')::uuid;
  held pellucid_private.note_leases%rowtype;
  revision_now bigint;
begin
  perform pellucid_private.require_session();
  perform pellucid_private.sync_unmetered('identity',device_id,'{}');
  if k is null or k !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    or token is null or action is null or action not in ('start','renew','finish')
  then raise exception 'invalid note lease' using errcode='PT400'; end if;

  -- Use the same serialization point as push, including for missing notes.
  perform 1 from pellucid_private.clocks where owner=uid for update;
  if not found then raise exception 'device revoked' using errcode='PT401'; end if;
  if action='finish' then
    delete from pellucid_private.note_leases
      where owner=uid and key=k and sid=session_key and lease=token;
    return jsonb_build_object('state','released');
  end if;
  delete from pellucid_private.note_leases l where l.owner=uid
    and (l.expires<=clock_timestamp() or not exists (
      select 1 from pellucid_private.devices d join auth.sessions s on s.id=d.session_id
      where d.owner=uid and d.session_id=l.sid and not d.revoked and s.user_id=uid
        and (s.not_after is null or s.not_after>clock_timestamp())));
  select * into held from pellucid_private.note_leases where owner=uid and key=k;
  if found and (held.sid<>session_key or held.lease<>token) then
    return pellucid_private.meter_sync('{"state":"busy"}');
  elsif not found then
    if action='renew' then return pellucid_private.meter_sync('{"state":"lost"}'); end if;
    if (select count(*) from pellucid_private.note_leases where owner=uid)>=16 then
      return pellucid_private.meter_sync('{"state":"limit"}');
    end if;
  end if;
  insert into pellucid_private.note_leases(owner,key,sid,lease,expires)
    values(uid,k,session_key,token,clock_timestamp()+interval '90 seconds')
    on conflict(owner,key) do update set expires=excluded.expires;
  select revision into revision_now from pellucid_private.documents where owner=uid and key=k;
  return pellucid_private.meter_sync(jsonb_build_object('state','editing','rev',coalesce(revision_now,0)));
end $$;
revoke all on function public.pellucid_note_lease(uuid,jsonb) from public,anon;
grant execute on function public.pellucid_note_lease(uuid,jsonb) to authenticated;

-- Enforce the lock even for older clients. Allow unrelated annotations,
-- reading progress and chat to flow while a note is being edited.
create or replace function pellucid_private.account_sync(op text,device_id uuid,args jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  if op='push' and (args->'patch' ?| array['note','title','trash']
                 or args->'remove' ?| array['note','title','trash','meta']) then
    perform pellucid_private.sync_unmetered('identity',device_id,'{}');
    perform 1 from pellucid_private.clocks where owner=auth.uid() for update;
    if exists(select 1 from pellucid_private.note_leases l
      where l.owner=auth.uid() and l.key=args->>'key' and l.expires>clock_timestamp()
      and l.sid<>(auth.jwt()->>'session_id')::uuid) then
      return pellucid_private.meter_sync('{"locked":true}');
    end if;
  end if;
  result := pellucid_private.sync_unmetered(op,device_id,args);
  if op in ('changes','read','push') then return pellucid_private.meter_sync(result); end if;
  return result;
end $$;
revoke all on function pellucid_private.account_sync(text,uuid,jsonb) from public,anon,authenticated;
commit;
