-- An optional companion to 'changes'. Return an ordered prefix, never a
-- partial document. If the first document alone exceeds the response budget,
-- return [] so the client can use the existing single-document 'read'.
begin;
do $$begin
  if to_regprocedure('pellucid_private.pellucid_read_many(uuid,jsonb)') is not null then
    raise exception 'Batch reads already metered. Do not reapply 006.';
  end if;
end$$;
create or replace function public.pellucid_read_many(device_id uuid, keys jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  k text;
  item jsonb;
  items jsonb[] := '{}';
  bytes integer := 2; -- surrounding brackets
begin
  -- Use the same session, account pause, console and device gates as 'read'.
  perform public.pellucid_sync('identity',device_id,'{}');
  if jsonb_typeof(keys) is distinct from 'array' then
    raise exception 'invalid keys' using errcode='PT400';
  end if;
  if jsonb_array_length(keys) not between 1 and 64 or octet_length(keys::text)>4096 then
    raise exception 'invalid keys' using errcode='PT400';
  end if;
  if exists(select from jsonb_array_elements_text(keys) t(k) group by t.k
    having t.k is null or count(*)>1 or (t.k<>'collections' and
      t.k !~ '^(page:)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')) then
    raise exception 'invalid keys' using errcode='PT400';
  end if;

  -- Fetch one indexed row at a time. Aggregating all requested bodies before
  -- applying the byte limit could materialize 64 * 32 MiB in one backend.
  for k in select jsonb_array_elements_text(keys) loop
    select jsonb_build_object('key',d.key,'rev',d.revision,'body',d.body) into item
      from pellucid_private.documents d where d.owner=uid and d.key=k;
    if not found then raise exception 'missing document' using errcode='PT404'; end if;
    bytes := bytes + octet_length(item::text) + case when cardinality(items)>0 then 2 else 0 end;
    exit when bytes>2097152;
    items := array_append(items,item);
  end loop;
  return to_jsonb(items);
end $$;
revoke all on function public.pellucid_read_many(uuid,jsonb) from public,anon;
grant execute on function public.pellucid_read_many(uuid,jsonb) to authenticated;
commit;
