import { decodeTree } from '../collection-tree.ts';
import { HttpError, type Store } from '../store.ts';
import type { ConflictChange, ConflictField, ConflictPreview } from '../../../shared/cloud-sync.ts';
import { WEB_LIVE_ARCHIVE } from '../../../shared/protocol.ts';
import { invalidDocument, merge, projectedParts, snapshot, validateParts, type Parts } from './document.ts';
import { joinWeb } from './web.ts';

// Only show user-facing values from validated documents. File manifests,
// private fields, row identifiers and serialized model payloads stay in the Hub.
function display(name: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return;
  if (name === 'note' || name === 'pinned' || name === 'trash') return raw;
  if (name.startsWith('version:')) return raw === WEB_LIVE_ARCHIVE ? '' : raw;
  const item = JSON.parse(raw);
  switch (name.split(':')[0]) {
    case 'title': return [item.title, item.note_title_override].filter(Boolean).join('\n');
    case 'chat': return [item.chat_project_title ?? item.chat_project_auto_title, item.original_chat_title ?? item.original_chat_auto_title].filter(Boolean).join('\n');
    case 'chat_sessions': return item.title ?? item.auto_title ?? '';
    case 'turns': return item.question + '\n' + item.answer;
    case 'annotations': return [JSON.parse(item.anchor).exact, item.comment].filter(Boolean).join('\n');
    case 'knowledge_cards': case 'insights': return item.text;
    case 'reading_materials': return JSON.parse(item.snapshot).text;
    case 'organizer': return item.purpose;
    case 'position': return String(item.page);
    case 'meta': return item.kind === 'web' ? item.url : item.kind;
    case 'image': return '1';
    case 'pdf': return String(item.size);
    default: return '';
  }
}

function locations(parts: Parts) {
  return [parts.collection, ...JSON.parse(parts.memberships ?? '[]')].filter(Boolean).join(' · ');
}

export function previewChanges(key: string, left: Parts, right: Parts, base: Parts, duplicate?: string) {
  // A choice resolves contested fields only. Derive the preview from the same
  // two outcomes, so a one-sided chat addition doesn't look like a lost edit.
  const outcome = (prefer: 'local'|'cloud') => {
    const original = prefer === 'local' ? left : right;
    if (!left.meta || !right.meta) return original;
    if (!duplicate) return merge(key, left, right, base, prefer) ?? original;
    // A saved URL may have changed since review was requested.
    try { return joinWeb(left, right, base, duplicate, key, prefer).result; }
    catch { return original; }
  };
  const a = outcome('local'), b = outcome('cloud');
  const changes: ConflictChange[] = [];
  let total = 0;
  function add(field: ConflictField, local?: string, cloud?: string) {
    total++;
    if (changes.length < 24) changes.push({field, local, cloud});
  }
  if (key === 'collections') {
    const one = new Set(decodeTree(a).map(n=>n.path));
    const two = new Set(decodeTree(b).map(n=>n.path));
    add('collection', [...one].filter(p=>!two.has(p)).join('\n'), [...two].filter(p=>!one.has(p)).join('\n'));
  } else {
    const names = new Set(['trash','title','note','collection',...Object.keys(a),...Object.keys(b)]);
    // Two captures of the same URL usually have distinct version IDs.
    // Compare their active texts side by side rather than showing two deletions.
    if (a.meta && b.meta && a.meta !== b.meta) {
      const one = JSON.parse(a.meta), two = JSON.parse(b.meta);
      if (one.kind === two.kind && one.url === two.url && one.versionId !== two.versionId) {
        const x = 'version:' + one.versionId, y = 'version:' + two.versionId;
        names.delete('meta');
        names.delete(x);
        names.delete(y);
        if (a[x] !== b[y]) add('version',display(x,a[x]),display(y,b[y]));
      }
    }
    for (const name of names) {
      if (name === 'memberships') continue;
      if (name === 'collection') {
        if (a.meta && b.meta && locations(a) !== locations(b)) add('collection', locations(a), locations(b));
        continue;
      }
      if (a[name] === b[name]) continue;
      const field = name.split(':')[0];
      if (total >= 24) { total++; continue; }
      add(field === 'chat_sessions' ? 'chat' : field as ConflictField, display(name,a[name]),display(name,b[name]));
    }
  }
  return { changes, total };
}

export function conflictPreview(store: Store, key: string, chats: boolean, web: boolean): ConflictPreview {
  const { db } = store;
  const row = db.prepare('SELECT remote, related FROM sync_conflicts WHERE key=?').get(key);
  if (!row) throw new HttpError(404,'冲突已处理');
  const id = String(row.related ?? key);
  const duplicate = row.related ? key.slice(4) : undefined;
  const current = snapshot(store,id);
  const document = key !== 'collections' && !key.startsWith('page:');
  const missing = document && !current.meta && (!!duplicate || !db.prepare('SELECT 1 FROM sync_outbox WHERE key=?').get(key));
  function side(parts: Parts, absent = false) {
    const purged = document && !absent && !Object.keys(parts).length;
    return { text:'', deleted:!!parts.trash || purged, purged, missing:absent };
  }
  let remote: Parts;
  try {
    const raw = JSON.parse(String(row.remote));
    validateParts(duplicate ?? key,raw);
    remote = projectedParts(raw,chats,web);
  } catch {
    return {local:side(current,missing), cloud:{text:'',deleted:false,invalid:true},
      issue:row.remote === invalidDocument ? 'incomplete' : 'unsupported'};
  }
  const base = duplicate ? db.prepare('SELECT hashes FROM sync_web_copies WHERE remote_id=?').get(duplicate) :
    db.prepare('SELECT hashes FROM sync_base WHERE key=?').get(id);
  const {changes,total} = previewChanges(id,current,remote,JSON.parse(String(base?.hashes ?? '{}')),duplicate);
  // A small plain-text fallback is also usable by older clients.
  const excerpt = (s: 'local'|'cloud') => changes.map(c=>c[s]?.slice(0,500)).filter(Boolean).join('\n\n');
  return { local:{...side(current,missing),text:excerpt('local')},
    cloud:{...side(remote),text:excerpt('cloud')}, changes, total };
}
