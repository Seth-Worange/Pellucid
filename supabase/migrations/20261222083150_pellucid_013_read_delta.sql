-- Stateless, optional pull protocol. A complete field inventory at one revision
-- makes removals unambiguous without storing a second copy or a change log.
begin;
create or replace function pellucid_private.read_delta(device_id uuid, requests jsonb,
  include_chats boolean, include_web boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  req jsonb;
  doc jsonb;
  rev bigint;
  item jsonb;
  items jsonb[] := '{}';
  bytes integer := 2;
  hide_chat boolean;
  hide_web boolean;
begin
  if uid is null then raise insufficient_privilege; end if;
  perform public.pellucid_sync('identity',device_id,'{}');
  if jsonb_typeof(requests) is distinct from 'array' or include_chats is null or include_web is null then
    raise exception 'invalid requests' using errcode='PT400';
  end if;
  if jsonb_array_length(requests) not between 1 and 64 or octet_length(requests::text)>131072
    or exists(select from jsonb_array_elements(requests) t(r) group by r->>'key'
      having count(*)>1 or (r->>'key') is null or ((r->>'key')<>'collections' and
      (r->>'key') !~ '^(page:)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')) then
    raise exception 'invalid requests' using errcode='PT400';
  end if;
  for req in select jsonb_array_elements(requests) loop
    if jsonb_typeof(req->'have') is distinct from 'object' then
      raise exception 'invalid inventory' using errcode='PT400';
    end if;
    select d.body,d.revision into doc,rev from pellucid_private.documents d
      where d.owner=uid and d.key=req->>'key';
    if not found then raise exception 'missing document' using errcode='PT404'; end if;
    -- Shared attachments need the complete reference graph on the client.
    hide_chat := not include_chats and doc ? 'meta'
      and not exists(select from jsonb_object_keys(doc) n where n like 'image:%');
    hide_web := false;
    if not include_web and doc ? 'meta' and
       not exists(select from jsonb_object_keys(doc) n where n like 'image:%') then
      begin
        hide_web := (doc->>'meta')::jsonb->>'kind'='web';
      exception when invalid_text_representation then hide_web := false;
      end;
    end if;
    with fields as materialized (
      select k,v,case
        when hide_chat and (k='organizer' or k ~ '^(chat_sessions|turns|insights|knowledge_cards|reading_materials):') then 'hidden'
        when hide_web and k like 'version:%' then 'hidden'
        when (req->'have') ? k and jsonb_typeof(v)='string'
          and req->'have'->>k=encode(sha256(convert_to(v#>>'{}','UTF8')),'hex') then 'same'
        else 'data' end as mode
      from jsonb_each(doc) f(k,v)
    )
    select jsonb_build_object('key',req->>'key','rev',rev,'total',count(*),
      'body',coalesce(jsonb_object_agg(k,v) filter(where mode='data'),'{}'::jsonb),
      'same',coalesce(jsonb_agg(k) filter(where mode='same'),'[]'::jsonb),
      'hidden',coalesce(jsonb_agg(k) filter(where mode='hidden'),'[]'::jsonb)) into item from fields;
    bytes := bytes + octet_length(item::text) + 2;
    exit when bytes>2097152;
    items := array_append(items,item);
  end loop;
  return pellucid_private.meter_sync(to_jsonb(items));
end $$;
-- Resolve the private implementation at creation time. Callers need neither
-- schema usage nor any table privileges. Only the invoker RPC is exposed.
revoke all on function pellucid_private.read_delta(uuid,jsonb,boolean,boolean) from public,anon;
grant execute on function pellucid_private.read_delta(uuid,jsonb,boolean,boolean) to authenticated;
create or replace function public.pellucid_read_delta(device_id uuid, requests jsonb,
  include_chats boolean, include_web boolean)
returns jsonb language sql security invoker set search_path=''
return pellucid_private.read_delta(device_id,requests,include_chats,include_web);
revoke all on function public.pellucid_read_delta(uuid,jsonb,boolean,boolean) from public,anon;
grant execute on function public.pellucid_read_delta(uuid,jsonb,boolean,boolean) to authenticated;
commit;
