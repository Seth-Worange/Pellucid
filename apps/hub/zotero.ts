import { statSync } from 'node:fs';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { HttpError } from './store.ts';
import type { ZoteroCatalog } from '../../shared/protocol.ts';

export function zoteroRoot(path: string) {
  let root = resolve(path.trim());
  if (basename(root).toLowerCase() === 'storage') root = dirname(root);
  if (!statSync(join(root, 'zotero.sqlite'), { throwIfNoEntry: false })?.isFile()) throw new HttpError(400, '请选择包含 zotero.sqlite 的 Zotero 数据目录或其 storage 文件夹');
  return root;
}

async function stamp(file: string) {
  try {
    const s = await stat(file, { bigint: true });
    return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
  } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw e; }
}

export async function readZotero(directory: string, activity?: ReadonlyMap<string, { annotationCount: number; turnCount: number }>): Promise<ZoteroCatalog> {
  const root = zoteroRoot(directory);
  const file = join(root, 'zotero.sqlite');
  const temp = await mkdtemp(join(tmpdir(), 'pellucid-zotero-'));
  const copy = join(temp, 'library.sqlite');
  let db: DatabaseSync | undefined;
  try {
    // Zotero can hold an exclusive lock. Read a stable DB + WAL copy, so SQLite never opens the user's database.
    const fingerprint = () => Promise.all(['', '-wal', '-journal'].map(suffix => stamp(file + suffix)));
    const before = await fingerprint();
    await copyFile(file, copy);
    if (before[1]) await copyFile(file + '-wal', copy + '-wal');
    const after = await fingerprint();
    if (before[2] || before.some((value,i) => value !== after[i])) throw new HttpError(409, 'Zotero 正在保存更改，请稍后刷新');
    db = new DatabaseSync(copy, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF');
    const collections = db.prepare("SELECT collectionID AS id, parentCollectionID AS parent, collectionName AS name FROM collections JOIN libraries USING(libraryID) WHERE type='user' AND collectionID NOT IN (SELECT collectionID FROM deletedCollections) ORDER BY name COLLATE NOCASE").all() as unknown as ZoteroCatalog['collections'];
    const rows = db.prepare("SELECT i.itemID AS id, coalesce(v.value,'') AS title FROM items i JOIN libraries l USING(libraryID) JOIN itemTypes t USING(itemTypeID) LEFT JOIN itemAttachments a ON a.itemID=i.itemID LEFT JOIN itemData d ON d.itemID=i.itemID AND d.fieldID=(SELECT fieldID FROM fields WHERE fieldName='title') LEFT JOIN itemDataValues v USING(valueID) WHERE l.type='user' AND t.typeName NOT IN ('annotation','note') AND a.parentItemID IS NULL AND i.itemID NOT IN (SELECT itemID FROM deletedItems) ORDER BY title COLLATE NOCASE").all();
    const items = new Map<number,ZoteroCatalog['items'][number]>();
    for (const row of rows) items.set(Number(row.id), { id: Number(row.id), title: String(row.title), collections: [], files: [] });
    for (const row of db.prepare('SELECT itemID,collectionID FROM collectionItems').all()) items.get(Number(row.itemID))?.collections.push(Number(row.collectionID));
    for (const row of db.prepare("SELECT i.key, a.itemID, a.parentItemID, a.path FROM itemAttachments a JOIN items i USING(itemID) WHERE lower(a.path) LIKE '%.pdf' AND a.itemID NOT IN (SELECT itemID FROM deletedItems) ORDER BY a.itemID").all()) {
      const item = items.get(Number(row.parentItemID ?? row.itemID));
      if (!item) continue;
      const path = String(row.path);
      let full: string;
      if (path.startsWith('storage:')) {
        const name = path.slice(8);
        if (!/^[A-Z0-9]{8}$/.test(String(row.key)) || /[\\/:]/.test(name)) continue;
        full = join(root, 'storage', String(row.key), name);
      } else if (isAbsolute(path)) full = path;
      else continue;
      item.files.push({ name: basename(full), path: full, activity: activity?.get(pathToFileURL(full).href) });
    }
    return { collections, items: [...items.values()] };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, '无法读取 Zotero 资料库，请确认目录后刷新');
  } finally {
    db?.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
