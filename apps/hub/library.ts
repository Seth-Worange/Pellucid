import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = run();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Journal keys, never credentials or document contents. A transaction touching
// many rows coalesces to one dirty key. Nothing is queued before opt-in.
const tracked: Record<string, [string, string?]> = {
  sources: ['$.id', 'title,url,collection,pinned,deleted_at,versionId,note_title_override,pdf_title_manual,chat_project_title,chat_project_auto_title,original_chat_title,original_chat_auto_title'],
  notes: ['$.source_id'], annotations: ['$.source_id'], chat_sessions: ['$.source_id'],
  turns: ['$.source_id'], insights: ['(SELECT source_id FROM turns WHERE id=$.turnId)'],
  knowledge_cards: ['$.source_id'], reading_materials: ['$.source_id'],
  reading_organizers: ['$.source_id', 'purpose,excluded,owned_sections,note_citations'],
  pdf_drawings: ['$.source_id'], reading_progress: ["'page:' || $.source_id"],
  collections: ["'collections'"],
};

export function openLibrary(db: DatabaseSync) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS collections (name TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS reading_progress (
        source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
        page INTEGER NOT NULL CHECK(page > 0), digest TEXT NOT NULL, changed INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), device TEXT NOT NULL, account TEXT,
        enabled INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0,
        files INTEGER NOT NULL DEFAULT 0, last_sync INTEGER, include_chats INTEGER NOT NULL DEFAULT 0,
        include_web INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sync_outbox (key TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_base (key TEXT PRIMARY KEY, rev INTEGER NOT NULL, hashes TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_conflicts (key TEXT PRIMARY KEY, rev INTEGER NOT NULL, remote TEXT NOT NULL, omitted TEXT);
      CREATE TABLE IF NOT EXISTS sync_files (hash TEXT PRIMARY KEY, descriptor TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_remote_asset_refs (
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        name TEXT NOT NULL, PRIMARY KEY(source_id,name)
      );
      CREATE TABLE IF NOT EXISTS sync_file_budget (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        uploaded INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0, reads INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO sync_file_budget(singleton) VALUES(1);
      CREATE TABLE IF NOT EXISTS sync_deferred_pages (source_id TEXT PRIMARY KEY, position TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_pdfs (source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
        descriptor TEXT NOT NULL, stamp TEXT);
      CREATE TEMP TRIGGER local_zotero AFTER UPDATE OF is_zotero ON main.sources
      WHEN NEW.is_zotero=1 AND OLD.is_zotero=0 BEGIN
        DELETE FROM sync_outbox WHERE key IN (NEW.id,'page:' || NEW.id);
        DELETE FROM sync_conflicts WHERE key IN (NEW.id,'page:' || NEW.id);
      END;
      CREATE TEMP TRIGGER purge_local_zotero AFTER DELETE ON main.sources WHEN OLD.is_zotero=1 BEGIN
        DELETE FROM sync_outbox WHERE key IN (OLD.id,'page:' || OLD.id);
      END;
      CREATE TRIGGER IF NOT EXISTS collect_insert AFTER INSERT ON sources WHEN NEW.collection <> '' BEGIN
        INSERT INTO collections VALUES(NEW.collection) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS collect_update AFTER UPDATE OF collection ON sources
      WHEN NEW.collection <> '' AND OLD.collection IS NOT NEW.collection BEGIN
        INSERT INTO collections VALUES(NEW.collection) ON CONFLICT DO NOTHING;
      END;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sync_conflicts') WHERE name='omitted'").get()) {
      db.exec('ALTER TABLE sync_conflicts ADD COLUMN omitted TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sync_state') WHERE name='include_chats'").get()) {
      db.exec(`ALTER TABLE sync_state ADD COLUMN include_chats INTEGER NOT NULL DEFAULT 0;
        UPDATE sync_state SET include_chats=1 WHERE account IS NOT NULL`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sync_state') WHERE name='include_web'").get()) {
      db.exec(`ALTER TABLE sync_state ADD COLUMN include_web INTEGER NOT NULL DEFAULT 0;
        UPDATE sync_state SET include_web=1 WHERE account IS NOT NULL`);
    }
    if (!db.prepare('SELECT 1 FROM sync_state').get()) {
      db.prepare('INSERT INTO sync_state(singleton,device) VALUES (1,?)').run(randomUUID());
      db.exec("INSERT OR IGNORE INTO collections SELECT DISTINCT collection FROM sources WHERE collection<>''");
    }
    // TEMP triggers are scoped to this Hub connection. Remote changes are applied
    // on the same synchronous connection with journaling suspended in-transaction.
    const triggers: string[] = [];
    for (const [table, [key, columns]] of Object.entries(tracked)) {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const row = event === 'DELETE' ? 'OLD' : 'NEW';
        const expr = key.replaceAll('$', row);
        const sourceId = table === 'reading_progress' ? row + '.source_id' : expr;
        const eligible = table === 'collections' ? '' : table === 'sources' ? ' AND ' + row + '.is_zotero=0'
          : ' AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id=' + sourceId + ' AND s.is_zotero=1)';
        const changed = event === 'UPDATE' && columns
          ? ' AND (' + columns.split(',').map(c => 'NEW.' + c + ' IS NOT OLD.' + c).join(' OR ') + ')' : '';
        const chatOnly = ['turns','chat_sessions','insights','knowledge_cards','reading_materials','reading_organizers'].includes(table);
        triggers.push(`CREATE TEMP TRIGGER journal_${table}_${event} AFTER ${event} ON main.${table}
          WHEN (SELECT account IS NOT NULL${chatOnly?' AND include_chats':''} FROM sync_state) AND (SELECT active FROM journal_mode_flag)${changed}${eligible}
          BEGIN
            INSERT INTO sync_outbox(key,generation) VALUES(${expr},1)
              ON CONFLICT(key) DO UPDATE SET generation=generation+1;
          END;`);
      }
    }
    db.exec('CREATE TEMP TABLE journal_mode_flag(active INTEGER); INSERT INTO journal_mode_flag VALUES(1);' + triggers.join('\n'));
  });

  const zotero = db.prepare('SELECT 1 FROM sources WHERE id=? AND is_zotero=1');
  return {
    isZotero: (key: string) => !!zotero.get(key.startsWith('page:') ? key.slice(5) : key),
    collections: () => db.prepare('SELECT name FROM collections ORDER BY name').all().map(row => String(row.name)),
    addCollections(names: string[]) {
      transaction(db, () => {
        const add = db.prepare('INSERT INTO collections VALUES(?) ON CONFLICT DO NOTHING');
        for (const name of names) add.run(name);
      });
    },
    changeCollection(name: string, next = '') {
      if (next === name) return;
      transaction(db, () => {
        if (next) db.prepare('INSERT INTO collections VALUES(?) ON CONFLICT DO NOTHING').run(next);
        db.prepare('UPDATE sources SET collection=? WHERE collection=?').run(next, name);
        db.prepare('DELETE FROM collections WHERE name=?').run(name);
      });
    },
    progress(id: string, digest: string) {
      return Number(db.prepare('SELECT page FROM reading_progress WHERE source_id=? AND digest=?').get(id, digest)?.page ?? 0);
    },
    saveProgress(id: string, page: number, digest: string) {
      db.prepare(`INSERT INTO reading_progress(source_id,page,digest,changed) VALUES(?,?,?,?)
        ON CONFLICT(source_id) DO UPDATE SET page=excluded.page,digest=excluded.digest,changed=excluded.changed
        WHERE page<>excluded.page OR digest<>excluded.digest`).run(id, page, digest, Date.now());
    },
  };
}
