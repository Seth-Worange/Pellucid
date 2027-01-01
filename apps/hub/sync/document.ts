import { alignNewNodes, decodeTree, legacyFields, replaceTree, treeFields } from '../collection-tree.ts';
import { membershipLimit, validPath } from '../../../shared/collections.ts';
import { mapNoteLinks } from '../../../shared/note-links.ts';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { HIGHLIGHT_COLORS, MAX_ARCHIVE_CHARS, MAX_NOTE_CHARS, sourceUrl, WEB_LIVE_ARCHIVE } from '../../../shared/protocol.ts';
import { hash, type Store } from '../store.ts';
import { transaction } from '../library.ts';
import { anchor, chatSelectionSchema, drawing } from '../annotation-schema.ts';

export const chunkSize = 4 * 1024 * 1024;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const manifest = z.strictObject({ hash: digest, size:z.number().int().positive().max(2**31-1), chunks:z.array(digest).min(1).max(512) })
  .refine(m => m.chunks.length === Math.ceil(m.size/chunkSize));

// The wire format is a set of independently mergeable parts. Only literal
// columns listed here can leave this machine. Indexes, exports, CLI settings,
// secrets, local paths and pending AI edits never come from a remote client.
export type Parts = Record<string, string>;
// Placeholders contain no failed payload, which may include excluded data.
export const invalidDocument = JSON.stringify({invalid:''});
export const unsupportedDocument = JSON.stringify({unsupported:''});
const id = z.uuid();
const text = z.string();
const documentLimit = 32 * 1024 * 1024;
const reply = text.max(256_000);
const timestamp = text.max(64);
const shortTitle = text.max(400).nullable();
const webUrl = text.max(8192).refine(value => {
  try { sourceUrl(value); return true; } catch { return false; }
});
const wireAnchor = anchor.extend({ pageUrl: webUrl.max(2048).optional() });
const wireSelection = chatSelectionSchema(wireAnchor);
// Preserve the serialized form for fingerprints, while checking all the fields
// that callers subsequently deserialize from the database.
function serialized(schema: z.ZodType) {
  return text.max(documentLimit).refine(raw => {
    try {
      const value = JSON.parse(raw);
      const parsed = schema.safeParse(value);
      return parsed.success && isDeepStrictEqual(value, parsed.data);
    } catch { return false; }
  });
}
const citation = z.object({ id: text.max(64), sourceId: id.optional(), versionId: id,
  kind: z.enum(['selection', 'document', 'annotation', 'insight', 'web']), text: text.max(MAX_ARCHIVE_CHARS),
  anchor: wireAnchor.optional(), url: webUrl.optional(), title: text.max(400).optional() });
const citations = z.array(citation).max(1000);
const revision = z.object({ question: text.max(4000), answer: reply, thinking: reply.optional(), durationMs: z.int().nonnegative().optional(),
  citations, createdAt: timestamp.optional(), selection: wireSelection.nullable().optional() });
const provenance = z.object({ turnIds: z.array(id).max(100), questions: z.array(text.max(4000)).max(100).optional(),
  revisionKeys: z.array(digest).max(100).optional(), citations });
const evidence = z.object({ turnId: id, question: text.max(4000).optional(), answer: reply.optional(), citations });
const material = z.object({ id: digest, kind: z.enum(['excerpt', 'annotation', 'answer', 'image', 'thought']),
  text: reply, comment: reply.optional(), citation: citation.optional(), references: citations.optional(),
  automatic: z.boolean().optional(), answerVersion: z.object({ turnId: id, createdAt: timestamp.optional() }).optional() });
const children = {
  annotations: z.object({ id, versionId: id, anchor: serialized(wireAnchor), color: z.enum(HIGHLIGHT_COLORS), comment: text.max(8000) }),
  chat_sessions: z.object({ id, title: shortTitle, auto_title: shortTitle, created_at: timestamp.nullable() }),
  turns: z.object({ id, question: text.max(4000), answer: reply, thinking: reply.nullable(), duration_ms: z.int().nonnegative().optional(), citations: serialized(citations), selection: serialized(wireSelection.nullable()).nullable(),
    revisions: serialized(z.array(revision).max(20)).nullable(), active_revision: z.number().int().min(0).max(19).nullable(), created_at: timestamp.nullable(), session_id: id.nullable() }),
  insights: z.object({ id, turnId: id, text: reply, answer_snapshot: serialized(revision.pick({ question: true, citations: true, createdAt: true }).nullable()).nullable() }),
  knowledge_cards: z.object({ id, text: reply, provenance: serialized(provenance), evidence: serialized(z.array(evidence).max(100)).nullable() }),
  reading_materials: z.object({ id: digest, snapshot: serialized(material) }),
};
const meta = z.object({
  kind: z.enum(['markdown','web','pdf']), url: text.max(8192), versionId: id,
});
const titles = z.object({ title: text.min(1).max(400), note_title_override: shortTitle, pdf_title_manual: z.union([z.literal(0), z.literal(1)]).nullable() });
const chat = z.object({ chat_project_title: shortTitle, chat_project_auto_title: shortTitle, original_chat_title: shortTitle, original_chat_auto_title: shortTitle });
const organizer = z.object({ purpose: text.max(1000), excluded: serialized(z.array(digest).max(1000)),
  owned_sections: serialized(z.array(text.max(MAX_NOTE_CHARS)).max(1000)), note_citations: serialized(citations) });
const collection = text.refine(validPath);
const progress = z.object({ page: z.number().int().positive().max(1000000), digest, changed: z.number().int().nonnegative() });
const tables = Object.entries(children);
const blankChat = JSON.stringify({chat_project_title:null,chat_project_auto_title:null,original_chat_title:null,original_chat_auto_title:null});
export const conversationField = (name:string) => name==='chat' || name==='organizer' ||
  /^(?:chat_sessions|turns|insights|knowledge_cards|reading_materials):/.test(name);

// Both sides of a three-way merge must see the same subset. Never interpret
// an excluded conversation as a request to erase it on this device or another.
export function projectedParts(parts:Parts, chats:boolean, web:boolean,keep = new Set<string>()):Parts {
  if (!parts.meta) return parts;
  const info=JSON.parse(parts.meta);
  const linksOnly=!web && info.kind==='web';
  if (chats && !linksOnly) return parts;
  const view:Parts=Object.create(null);
  const hidden:Parts=Object.create(null);
  const versions=new Set<string>(['version:'+info.versionId]);
  for (const [name,value] of Object.entries(parts)) {
    if (name.startsWith('annotations:')) {
      const annotation=JSON.parse(value);
      const version='version:'+annotation.versionId;
      if (!chats && JSON.parse(annotation.anchor).chat) {
        keep.add(version);
        keep.add(name);
        hidden[name]=value;
        continue;
      }
      versions.add(version);
    }
    if (!chats && conversationField(name) && name!=='chat') {
      keep.add(name);
      hidden[name]=value;
      continue;
    }
    view[name]=!chats && name==='chat' ? blankChat : value;
  }
  for (const key of Object.keys(view)) {
    if (!key.startsWith('version:')) continue;
    if (!versions.has(key)) {
      hidden[key]=view[key];
      keep.add(key);
      delete view[key];
    } else if (linksOnly) {
      hidden[key]=view[key];
      if (view[key]!==WEB_LIVE_ARCHIVE) keep.add(key);
      view[key]=WEB_LIVE_ARCHIVE;
    }
  }
  for (const name of keep) {
    if (name.startsWith('version:') && Object.hasOwn(parts,name)) hidden[name]=parts[name];
  }
  for (const name of assetNames(hidden)) if (parts['image:'+name]) keep.add('image:'+name);
  const references=assetNames(view);
  for (const key of Object.keys(view)) {
    if (key.startsWith('image:') && !references.has(key.slice(6))) delete view[key];
  }
  return view;
}

function syncOptions(store:Store) {
  const row=store.db.prepare('SELECT account,include_chats,include_web FROM sync_state').get()!;
  return {chats:!row.account || !!row.include_chats, web:!row.account || !!row.include_web};
}
const wireRows = new Map(tables.map(([name,schema]) => [name, serialized(schema)]));
const wireDrawing = serialized(drawing);
const wireProgress = serialized(progress);
const archiveText = text.max(MAX_ARCHIVE_CHARS);
// PDF extraction can leave NULs in an otherwise valid UTF-8 archive. PostgreSQL
// jsonb cannot represent them. Keep offsets stable and fingerprint the same
// projection on every sync, without touching the source or its local archive.
const syncArchive = (body:string) => body.replaceAll('\0','\uFFFD');
const scope = (table: string) => table === 'insights' ? 'turnId IN (SELECT id FROM turns WHERE source_id=?)' : 'source_id=?';

const assetName = /^[a-f0-9]{64}\.(?:png|jpg|webp)$/;
const fixedParts = {
  meta: serialized(meta.refine(info => info.kind === 'web' ? webUrl.safeParse(info.url).success
    : info.url === 'document' || info.kind === 'markdown' && info.url === 'note')),
  memberships: serialized(z.array(collection).min(1).max(membershipLimit-1).refine(items=>new Set(items).size===items.length)),
  title: serialized(titles), chat: serialized(chat), collection: text.refine(value => value === '' || collection.safeParse(value).success),
  pinned: z.enum(['0', '1']), trash: timestamp.min(1), note: text.max(MAX_NOTE_CHARS),
  organizer: serialized(organizer), pdf: serialized(manifest),
};

function validateSize(parts: Parts) {
  let size = 0;
  const entries = Object.entries(parts);
  if (entries.length > 50_000) throw Error('too many document parts');
  for (const [name, value] of entries) {
    if (name.length > 128 || typeof value !== 'string' || (size += Buffer.byteLength(name) + Buffer.byteLength(value)) > documentLimit) {
      throw Error('invalid document size');
    }
  }
}

export function validateFileParts(parts: Parts) {
  validateSize(parts);
  if (Object.hasOwn(parts, 'pdf')) fixedParts.pdf.parse(parts.pdf);
  validateAssetReferences(parts);
}

function validateAssetReferences(parts: Parts) {
  const references = assetNames(parts);
  for (const [name, value] of Object.entries(parts)) {
    if (name.startsWith('image:') && (value !== '1' || !assetName.test(name.slice(6)) || !references.has(name.slice(6)))) throw Error('invalid image reference');
  }
}

export function validateParts(key: string, parts: Parts) {
  validateSize(parts);
  if (key === 'collections') {
    decodeTree(parts);
    return;
  }
  if (key.startsWith('page:')) {
    id.parse(key.slice(5));
    for (const [name, value] of Object.entries(parts)) {
      if (name !== 'position') throw Error('invalid reading position');
      wireProgress.parse(value);
    }
    return;
  }
  id.parse(key);
  if (!Object.keys(parts).length) return;
  for (const field of ['meta', 'title', 'chat', 'collection', 'pinned']) {
    if (!Object.hasOwn(parts, field)) throw Error('incomplete document');
  }
  for (const [name, value] of Object.entries(parts)) {
    if (Object.hasOwn(fixedParts, name)) fixedParts[name as keyof typeof fixedParts].parse(value);
    else if (name.startsWith('version:')) {
      id.parse(name.slice(8));
      archiveText.parse(value);
    } else if (name.startsWith('drawing:')) {
      if (!wireDrawing.safeParse(value).success || name !== 'drawing:' + JSON.parse(value).id) throw Error('invalid drawing');
    } else if (!name.startsWith('image:')) {
      const [table] = name.split(':');
      const rowSchema = wireRows.get(table);
      if (!rowSchema) throw Error('unknown document part');
      if (!rowSchema.safeParse(value).success) throw Error('invalid row');
      const row = JSON.parse(value);
      if (name !== table + ':' + row.id) throw Error('invalid row identity');
      if (table === 'reading_materials' && JSON.parse(row.snapshot).id !== row.id) throw Error('invalid material identity');
    }
  }
  if (parts.memberships && (!parts.collection || JSON.parse(parts.memberships).includes(parts.collection)))
    throw Error('invalid collection membership');
  const info = meta.parse(JSON.parse(parts.meta));
  if (!Object.hasOwn(parts, 'version:' + info.versionId)) throw Error('missing archive');
  if (info.kind !== 'pdf' && (Object.hasOwn(parts, 'pdf') || Object.keys(parts).some(name => name.startsWith('drawing:')))) throw Error('invalid PDF data');
  validateAssetReferences(parts);
}

export function snapshot(store: Store, key: string): Parts {
  const { db } = store;
  const parts: Parts = Object.create(null);
  if (key === 'collections') {
    return treeFields(store.library.nodes());
  }
  if (key.startsWith('page:')) {
    const row = db.prepare('SELECT page,digest,changed FROM reading_progress WHERE source_id=?').get(id.parse(key.slice(5)));
    return row ? { position: JSON.stringify(row) } : {};
  }
  const source = db.prepare('SELECT * FROM sources WHERE id=?').get(id.parse(key));
  if (!source) return parts;
  const url = String(source.url);
  parts.meta = JSON.stringify(meta.parse({ ...source, url: source.kind === 'web' ? sourceUrl(url)
    : url.startsWith('local://note/') ? 'note' : 'document' }));
  parts.title = JSON.stringify(titles.parse(source));
  const {chats,web}=syncOptions(store);
  parts.chat = chats ? JSON.stringify(chat.parse(source)) : blankChat;
  parts.collection = String(source.collection);
  if (source.extra_collections !== '[]') parts.memberships = String(source.extra_collections);
  parts.pinned = String(source.pinned);
  if (source.deleted_at) parts.trash = String(source.deleted_at);
  const note = db.prepare('SELECT body FROM notes WHERE source_id=?').get(key);
  if (note) {
    parts.note=String(note.body);
    // Notes may predate the first sync of independently captured web pages.
    // Project only internal link targets onto the shared ids on the wire.
    if (url.startsWith('local://note/') && parts.note.includes('#pellucid-source-')) {
      const ids=new Map(db.prepare('SELECT local_id,remote_id FROM sync_web_routes').all()
        .map(row=>[String(row.local_id),String(row.remote_id)]));
      if (ids.size) parts.note=mapNoteLinks(parts.note,id=>ids.get(id) ?? id);
    }
  }
  const settings = chats && db.prepare('SELECT * FROM reading_organizers WHERE source_id=?').get(key);
  if (settings) parts.organizer = JSON.stringify(organizer.parse(settings));
  for (const [table, schema] of tables) {
    if (!chats && table!=='annotations') continue;
    const columns = Object.keys(schema.shape).join(',');
    for (const row of db.prepare('SELECT ' + columns + ' FROM ' + table + ' WHERE ' + scope(table) + ' ORDER BY rowid').iterate(key)) {
      if (!chats && JSON.parse(String(row.anchor)).chat) continue;
      // Keep fingerprints of pre-timing replies stable across upgrades.
      if (table === 'turns' && row.duration_ms === null) delete row.duration_ms;
      parts[table + ':' + row.id] = JSON.stringify(schema.parse(row));
    }
  }
  // Only include revisions needed to reproduce the current text and its highlights.
  const versions = db.prepare(`SELECT versionId FROM annotations WHERE source_id=?
    ${chats ? '' : "AND json_extract(anchor,'$.chat') IS NULL"} UNION SELECT versionId FROM sources WHERE id=?`).all(key,key);
  for (const row of versions) {
    const version = String(row.versionId);
    parts['version:' + version] = url.startsWith('local://note/') ? '' :
      source.kind==='web' && !web ? WEB_LIVE_ARCHIVE : syncArchive(store.archive(key, version));
  }
  const drawings = db.prepare('SELECT drawings FROM pdf_drawings WHERE source_id=?').get(key);
  for (const item of JSON.parse(String(drawings?.drawings ?? '[]'))) parts['drawing:' + id.parse(item.id)] = JSON.stringify(item);
  const pdf = db.prepare('SELECT descriptor FROM sync_pdfs WHERE source_id=?').get(key);
  if (pdf) parts.pdf = String(pdf.descriptor);
  const known = db.prepare('SELECT 1 FROM sync_files WHERE hash=?');
  for (const name of assetNames(parts)) {
    if (known.get(name.slice(0,64))) parts['image:'+name]='1';
  }
  return parts;
}

export function assetNames(parts: Parts) {
  const names = new Set<string>();
  for (const [key, item] of Object.entries(parts)) {
    if (key.startsWith('image:') || ['meta', 'title', 'chat', 'collection', 'memberships', 'pinned', 'trash', 'pdf'].includes(key)) continue;
    for (const match of item.matchAll(/[a-f0-9]{64}\.(?:png|jpg|webp)/g)) names.add(match[0]);
  }
  return names;
}

export function fingerprints(parts: Parts) {
  return Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, hash(value)]));
}

export function delta(parts: Parts, base: Parts) {
  const hashes = fingerprints(parts);
  return {
    hashes,
    patch: Object.fromEntries(Object.entries(parts).filter(([k]) => hashes[k] !== base[k])),
    remove: Object.keys(base).filter(k => !Object.hasOwn(parts,k)),
  };
}

// Different models may summarize the same conversation independently. Keep the
// first published summary. A manual title can fill a slot only if we can prove
// it was empty, since a null on the other side can also be an explicit reset.
export function mergeChatTitles(local:string, remote:string, base?:string, prefer?:'local'|'cloud') {
  const left:Record<string,string|null>=JSON.parse(local), right:typeof left=JSON.parse(remote);
  const prior={...left};
  let manual=false;
  for (const name of Object.keys(left)) {
    if (left[name]===right[name]) continue;
    if (!name.endsWith('auto_title')) {
      if (name!=='title' && name!=='chat_project_title' && name!=='original_chat_title') return null;
      if (!prefer && left[name]!==null && right[name]!==null) return null;
      manual=true;
    }
    prior[name]=null;
    left[name]=prefer==='local' ? left[name] ?? right[name] : right[name] ?? left[name];
  }
  if (manual && base && hash(JSON.stringify(prior))!==base) {
    // Both devices may have independently generated the same summary.
    for (const name of Object.keys(prior)) if (name.endsWith('auto_title')) prior[name]=null;
    if (hash(JSON.stringify(prior))!==base) return null;
  }
  return JSON.stringify(left);
}

// A null result means both sides changed the same content, or an edit raced
// a deletion. Neither version is discarded. Reading position is advisory.
export function merge(key: string, local: Parts, remote: Parts, base: Parts, prefer?: 'local' | 'cloud'): Parts | null {
  // Legacy bases contain hashes of "1", but the old keys carry complete
  // paths. Upgrade both sides before comparing; never mix path and ID fields.
  if (key==='collections') {
    if (Object.keys(base).some(k=>k.startsWith('collection:'))) base=fingerprints(legacyFields(base));
    if (Object.keys(remote).some(k=>k.startsWith('collection:'))) remote=legacyFields(remote);
    local=alignNewNodes(local,remote,base);
  }
  const left = fingerprints(local), right = fingerprints(remote);
  const changed = (side: Parts) => Object.keys({ ...side, ...base }).some(k => side[k] !== base[k]);
  if (!changed(left)) return remote;
  if (!changed(right)) return local;
  if (key.startsWith('page:')) {
    if (!local.position || !remote.position) return remote;
    return JSON.parse(local.position).changed > JSON.parse(remote.position).changed ? local : remote;
  }
  if (key !== 'collections' && (!!local.meta !== !!remote.meta || (!prefer && !!local.trash !== !!remote.trash))) return null;
  const result = { ...local };
  // Treat the primary path and additional paths as a single edit. A rename
  // racing a reassignment must never leave dangling or duplicate paths.
  const changedLocations = (side:Parts) => side.collection!==base.collection || side.memberships!==base.memberships;
  const locationConflict = changedLocations(left) && changedLocations(right) &&
    (left.collection!==right.collection || left.memberships!==right.memberships);
  if (locationConflict) {
    if (!prefer) return null;
    if (prefer==='cloud') {
      result.collection=remote.collection;
      if (remote.memberships) result.memberships=remote.memberships;
      else delete result.memberships;
    }
  }
  // Resolve trash membership independently. Moving a document to the trash
  // should retain a new note or annotation created on another device.
  const decideTrash = prefer && !!local.trash !== !!remote.trash;
  if (decideTrash) {
    const chosen = prefer === 'cloud' ? remote : local;
    if (chosen.trash) result.trash = chosen.trash;
    else delete result.trash;
  }
  for (const k of Object.keys({ ...base, ...left, ...right })) {
    if (locationConflict && (k==='collection' || k==='memberships')) continue;
    if (decideTrash && k === 'trash') continue;
    if (right[k] === base[k] || right[k] === left[k]) continue;
    if (left[k] !== base[k]) {
      if (!prefer && (k==='chat' || k.startsWith('chat_sessions:')) && local[k] && remote[k]) {
        const titles=mergeChatTitles(local[k],remote[k],base[k]);
        if (!titles) return null;
        result[k]=titles;
        continue;
      }
      if (!prefer) return null;
      if (prefer === 'local') continue;
    }
    if (Object.hasOwn(right,k)) result[k] = remote[k]!;
    else delete result[k];
  }
  // Independent field edits can still form a cycle, an orphan or a sibling
  // collision. A user choosing a side must be able to resolve that conflict.
  if (key==='collections') {
    try { decodeTree(result); }
    catch { return prefer ? (prefer==='local' ? local : remote) : null; }
  }
  return result;
}

// A tombstone must never silently erase private edits outside this device's
// projection. Only inspect hidden data when an actual purge is received.
export function hasPrivateContent(store:Store,key:string) {
  const {chats,web}=syncOptions(store);
  const {db}=store;
  if (db.prepare('SELECT 1 FROM reading_organizers WHERE source_id=? AND proposal IS NOT NULL').get(key)) return true;
  if (!web && db.prepare(`SELECT 1 FROM sources s JOIN versions v ON v.source_id=s.id AND v.id=s.versionId
    WHERE s.id=? AND s.kind='web' AND v.hash NOT LIKE 'link:%' AND v.hash<>?`).get(key,hash(WEB_LIVE_ARCHIVE))) return true;
  if (chats) return false;
  if (db.prepare(`SELECT 1 FROM sources WHERE id=? AND coalesce(chat_project_title,chat_project_auto_title,original_chat_title,original_chat_auto_title) IS NOT NULL`).get(key)) return true;
  return ['turns','chat_sessions','knowledge_cards','reading_materials','reading_organizers'].some(table=>
    db.prepare('SELECT 1 FROM '+table+' WHERE source_id=? LIMIT 1').get(key)) ||
    !!db.prepare("SELECT 1 FROM annotations WHERE source_id=? AND json_extract(anchor,'$.chat') IS NOT NULL LIMIT 1").get(key);
}

// created_at follows the active answer. The first retained revision is the
// earliest available timestamp for positioning a turn on another device.
function conversationStamp(row: Record<string, string | number | null>) {
  const first = row.revisions ? JSON.parse(String(row.revisions))[0]?.createdAt : undefined;
  return String(first ?? row.created_at);
}

function applyDocument(store: Store, key: string, parts: Parts) {
  const { db } = store;
  const current = db.prepare('SELECT * FROM sources WHERE id=?').get(id.parse(key));
  const info = meta.parse(JSON.parse(parts.meta));
  const title = titles.parse(JSON.parse(parts.title));
  const {chats}=syncOptions(store);
  const project = !chats && current ? chat.parse(current) : chat.parse(JSON.parse(parts.chat));
  const url = info.kind === 'web' ? sourceUrl(info.url)
    : info.url === 'note' && info.kind === 'markdown' ? 'local://note/' + key : 'local://cloud/' + key;
  if (current && (current.kind !== info.kind || String(current.url).startsWith('local://note/') !== url.startsWith('local://note/'))) throw Error('source mismatch');
  if (current && String(current.url).startsWith('file:') && current.versionId !== info.versionId) throw Error('linked file changed');
  const before = current ? snapshot(store, key) : {};
  const previousAssets = assetNames(before);
  if (!current) db.prepare('INSERT INTO sources(id,kind,url,title) VALUES(?,?,?,?)').run(key, info.kind, url, title.title);
  const deferred = db.prepare('SELECT position FROM sync_deferred_pages WHERE source_id=?').get(key);
  if (deferred && info.kind === 'pdf') {
    const p = progress.parse(JSON.parse(String(deferred.position)));
    db.prepare('INSERT OR IGNORE INTO reading_progress VALUES(?,?,?,?)').run(key,p.page,p.digest,p.changed);
    db.prepare('DELETE FROM sync_deferred_pages WHERE source_id=?').run(key);
  }
  // A cloud reference to an asset which already lives on this machine does not
  // confer permission to upload it. Keep references introduced by the cloud
  // separate from attachments already belonging to this local document.
  const remoteReference = db.prepare('INSERT OR IGNORE INTO sync_remote_asset_refs(source_id,name) VALUES(?,?)');
  for (const name of assetNames(parts)) {
    if (!previousAssets.has(name)) remoteReference.run(key, name);
    if (parts['image:'+name]) db.prepare("INSERT OR IGNORE INTO sync_files VALUES(?,'remote')").run(name.slice(0,64));
  }
  if (parts.collection) collection.parse(parts.collection);
  for (const [name, value] of Object.entries(parts)) {
    if (!name.startsWith('version:')) continue;
    const version = id.parse(name.slice(8));
    // A remote annotation can refer back to a revision no longer in the
    // current snapshot. Never insert a second hash under its existing ID.
    if (current && value.includes('\uFFFD')) {
      if (before[name]===value) continue;
      if (!Object.hasOwn(before,name) && db.prepare('SELECT 1 FROM versions WHERE source_id=? AND id=?').get(key,version)
        && syncArchive(store.archive(key,version))===value) continue;
    }
    if (store.upsertVersion(key, archiveText.parse(value), version,info.kind==='web') !== version) throw Error('version mismatch');
  }
  if (!Object.hasOwn(parts, 'version:' + info.versionId)) throw Error('missing archive');
  db.prepare(`UPDATE sources SET url=?,title=?,versionId=?,collection=?,extra_collections=?,pinned=?,deleted_at=?,note_title_override=?,pdf_title_manual=?,
    chat_project_title=?,chat_project_auto_title=?,original_chat_title=?,original_chat_auto_title=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(info.kind === 'web' ? url : current?.url ?? url, title.title, info.versionId, parts.collection, parts.memberships ?? '[]', Number(z.enum(['0','1']).parse(parts.pinned)),
      parts.trash || null, title.note_title_override, title.pdf_title_manual, project.chat_project_title, project.chat_project_auto_title,
      project.original_chat_title, project.original_chat_auto_title, key);
  if (parts.pdf && info.kind === 'pdf') {
    manifest.parse(JSON.parse(parts.pdf));
    const linked = db.prepare('SELECT descriptor FROM sync_pdfs WHERE source_id=? AND stamp IS NOT NULL').get(key);
    if (linked && linked.descriptor !== parts.pdf) throw Error('linked PDF differs');
    db.prepare(`INSERT INTO sync_pdfs(source_id,descriptor) VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET descriptor=excluded.descriptor
      WHERE descriptor<>excluded.descriptor`).run(key,parts.pdf);
  }

  // Keep revisions monotonically local so stale editor windows fail their CAS.
  const previous = store.noteVersion(key);
  if (parts.note !== undefined && (before.note !== parts.note || !previous.revision)) {
    db.prepare(`INSERT INTO notes(source_id,body,revision) VALUES(?,?,1) ON CONFLICT(source_id)
      DO UPDATE SET body=excluded.body,revision=revision+1`).run(key,text.max(MAX_NOTE_CHARS).parse(parts.note));
    db.prepare('UPDATE reading_organizers SET last_apply=NULL,proposal=NULL WHERE source_id=?').run(key);
  } else if (parts.note === undefined && previous.revision) throw Error('missing note');
  if (parts.organizer) {
    const data = organizer.parse(JSON.parse(parts.organizer));
    db.prepare(`INSERT INTO reading_organizers(source_id,purpose,excluded,owned_sections,note_citations) VALUES(?,?,?,?,?)
      ON CONFLICT(source_id) DO UPDATE SET purpose=excluded.purpose,excluded=excluded.excluded,
      owned_sections=excluded.owned_sections,note_citations=excluded.note_citations`)
      .run(key,data.purpose,data.excluded,data.owned_sections,data.note_citations);
  }

  // Rebuild only affected child groups, with foreign keys checked. A failure
  // rolls back the entire remote edit rather than applying a partial document.
  const names = Object.keys({ ...before, ...parts }).filter(k => before[k] !== parts[k]);
  const affected = new Set(names.map(k => k.split(':')[0]));
  // Keep existing rowids on title/reply edits and chronological appends.
  // A deletion or backfill still rebuilds the group and its FK dependents.
  const incremental = new Map<string, string[]>();
  for (const [table, child] of [['chat_sessions', 'turns'], ['turns', 'insights']]) {
    if (!affected.has(table)) continue;
    const changed = names.filter(k => k.startsWith(table + ':'));
    const rebuildParent = table === 'turns' && affected.has('chat_sessions') && !incremental.has('chat_sessions');
    if (!current || rebuildParent || changed.some(k => !Object.hasOwn(parts, k))) {
      affected.add(child);
      continue;
    }
    const added = changed.filter(k => !Object.hasOwn(before, k));
    const last = added.length && db.prepare(`SELECT max(coalesce(created_at,'null')) AS stamp
      FROM ${table} WHERE source_id=?`).get(key)?.stamp;
    if (last && added.some(k => conversationStamp(JSON.parse(parts[k])).localeCompare(String(last)) <= 0)) {
      affected.add(child);
      continue;
    }
    incremental.set(table, changed);
  }
  for (const [table] of tables.slice().reverse()) {
    if (incremental.has(table)) continue;
    if (affected.has(table)) db.prepare('DELETE FROM ' + table + ' WHERE ' + scope(table)
      + (!chats && table==='annotations' ? " AND json_extract(anchor,'$.chat') IS NULL" : '')).run(key);
  }
  for (const [table, schema] of tables) {
    if (!affected.has(table)) continue;
    const columns = Object.keys(schema.shape);
    const fields = table === 'insights' ? columns : ['source_id', ...columns];
    const insert = db.prepare('INSERT INTO ' + table + '(' + fields.join(',') + ') VALUES(' + fields.map(() => '?').join(',') + ')');
    const keys = incremental.get(table) ?? Object.keys(parts).filter(k => k.startsWith(table + ':'));
    const mutable = columns.filter(c => c !== 'id');
    const update = incremental.has(table) && db.prepare('UPDATE ' + table + ' SET ' +
      mutable.map(c => c + '=?').join(',') + ' WHERE source_id=? AND id=?');
    const ordered = keys.length > 1 && (table === 'turns' || table === 'chat_sessions');
    const rows = keys.map(k => {
      const v=parts[k];
      const row = schema.parse(JSON.parse(v));
      if (k !== table + ':' + row.id) throw Error('invalid row identity');
      const values = {source_id: key, ...row} as Record<string, string | number | null>;
      return {values, stamp: ordered ? conversationStamp(values) : ''};
    });
    if (ordered) rows.sort((a,b) => a.stamp.localeCompare(b.stamp));
    for (const {values: row} of rows) {
      if (table === 'annotations') anchor.parse(JSON.parse(String(row.anchor)));
      if (table === 'annotations' && !Object.hasOwn(parts, 'version:' + row.versionId)) throw Error('unrelated version');
      if (table === 'turns' && row.session_id && !Object.hasOwn(parts,'chat_sessions:' + row.session_id)) throw Error('unrelated session');
      if (table === 'insights' && !Object.hasOwn(parts,'turns:' + row.turnId)) throw Error('unrelated turn');
      if (update && Object.hasOwn(before, table + ':' + row.id)) {
        update.run(...mutable.map(c => row[c] ?? null), key, row.id);
      } else insert.run(...fields.map(c => row[c] ?? null));
    }
  }
  if (affected.has('drawing')) {
    const drawings = Object.entries(parts).filter(([k]) => k.startsWith('drawing:')).map(([k,v]) => {
      const item = drawing.parse(JSON.parse(v));
      if (k !== 'drawing:' + id.parse(item.id)) throw Error('invalid drawing');
      return item;
    });
    db.prepare('INSERT INTO pdf_drawings VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET drawings=excluded.drawings').run(key,JSON.stringify(drawings));
  }
}

export function applyRemote(store: Store, key: string, parts: Parts, finish: () => void) {
  validateParts(key, parts);
  if (store.library.isZotero(key)) throw Error('local attachment');
  const { db } = store;
  if (key!=='collections' && !key.startsWith('page:') && !Object.keys(parts).length) {
    store.purgeSyncedSource(key,()=>{
      db.prepare("DELETE FROM sync_outbox WHERE key='page:'||?").run(key);
      db.prepare("DELETE FROM sync_conflicts WHERE key='page:'||?").run(key);
      finish();
    });
    return;
  }
  transaction(db, () => {
    db.exec('UPDATE journal_mode_flag SET active=0');
    if (key === 'collections') {
      replaceTree(db,decodeTree(parts));
    } else if (key.startsWith('page:')) {
      const sourceId = id.parse(key.slice(5));
      db.prepare('DELETE FROM sync_deferred_pages WHERE source_id=?').run(sourceId);
      if (parts.position) {
        const p = progress.parse(JSON.parse(parts.position));
        if (db.prepare("SELECT 1 FROM sources WHERE id=? AND kind='pdf'").get(sourceId)) {
          db.prepare('INSERT OR REPLACE INTO reading_progress VALUES(?,?,?,?)').run(sourceId,p.page,p.digest,p.changed);
        } else {
          // The parent may have a more recent revision in the same feed.
          db.prepare('INSERT INTO sync_deferred_pages VALUES(?,?)').run(sourceId,parts.position);
        }
      } else db.prepare('DELETE FROM reading_progress WHERE source_id=?').run(sourceId);
    } else applyDocument(store, key, parts);
    db.exec('UPDATE journal_mode_flag SET active=1');
    finish();
  });
}
