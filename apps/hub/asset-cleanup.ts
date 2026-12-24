import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './library.ts';

export const ASSET_NAME = /^[a-f0-9]{64}\.(png|jpg|webp)$/;
export const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const retention = 7 * 24 * 60 * 60 * 1000;
const staging = 5 * 60 * 1000;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
type Visit = (name: string) => void;
type Candidate = { name:string; identity:string; bytes:number; since:number };
type Request = { action:'inspect'|'maintain'|'clean'; protected:string[]; stamp?:string };

const owners: Record<string,string[]> = {
  annotations: ['anchor','comment'],
  notes: ['body'],
  reading_materials: ['snapshot'],
  reading_organizers: ['proposal','last_apply','owned_sections','note_citations'],
  turns: ['selection','citations','question','answer','revisions','thinking'],
  insights: ['text','answer_snapshot'],
  knowledge_cards: ['text','provenance','evidence'],
  pdf_drawings: ['drawings'],
  notion_exports: ['local_body','pending_note'],
};
// Pending changes and withheld parts can be the only remaining reference.
// The file transfer ledger alone doesn't mean any document still uses a file.
const synced = {
  sync_conflicts: ['remote','omitted'], sync_base: ['hashes'], sync_web_copies: ['hashes'],
  sync_omitted: ['names'], sync_chat_previous: ['hashes'],
};

export function scanAssets(text:string, visit:Visit) {
  // Long answers, OCR and sync hashes almost never contain an asset.
  if (!/\.(?:png|jpg|webp)/i.test(text)) return;
  for (const match of text.matchAll(/[a-f0-9]{64}\.(?:png|jpg|webp)/gi)) visit(match[0].toLowerCase());
}

export function openAssetCleanup(db:DatabaseSync, dir:string, scanArchive:(hash:string,visit:Visit)=>boolean) {
  db.exec('CREATE TABLE IF NOT EXISTS asset_orphans(name TEXT PRIMARY KEY, identity TEXT NOT NULL, since INTEGER NOT NULL)');
  const forget = db.prepare('DELETE FROM asset_orphans WHERE name=?');
  const mark = db.prepare('INSERT OR REPLACE INTO asset_orphans VALUES(?,?,?)');

  // Reusing an image and removing it again between sweeps must restart its grace
  // period. Only inspect new values on write, never traverse the library here.
  db.function('asset_names', {varargs:true}, (...values) => {
    const names = new Set<string>();
    for (const value of values) if (typeof value==='string') scanAssets(value,name=>names.add(name));
    return JSON.stringify([...names]);
  });
  for (const [table,columns] of Object.entries({...owners,...synced})) {
    for (const op of ['INSERT','UPDATE']) {
      const event=op==='UPDATE' ? 'UPDATE OF '+columns.join(',') : op;
      db.exec(`CREATE TEMP TRIGGER asset_reuse_${table}_${op} AFTER ${event} ON ${table}
        WHEN EXISTS (SELECT 1 FROM asset_orphans) BEGIN
        DELETE FROM asset_orphans WHERE name IN (SELECT value FROM json_each(asset_names(${columns.map(c=>'NEW.'+c).join(',')})));
      END`);
    }
  }

  function scanStoredAssets(visit:Visit, sourceId?:string, tables=owners, remaining?:Set<string>) {
    for (const [table,columns] of Object.entries(tables)) {
      const from = table==='insights' ? 'insights JOIN turns ON turns.id=insights.turnId' : table;
      const sql = 'SELECT '+columns.map(c=>table+'.'+c).join(',')+' FROM '+from;
      const rows = sourceId===undefined ? db.prepare(sql).iterate() : db.prepare(sql+' WHERE source_id=?').iterate(sourceId);
      for (const row of rows) {
        for (const value of Object.values(row)) if (typeof value==='string') scanAssets(value,visit);
        if (remaining?.size===0) return;
      }
    }
  }

  function excludeReferences(candidates:Set<string>) {
    const preserve = (name:string) => candidates.delete(name);
    scanStoredAssets(preserve,undefined,owners,candidates);
    if (candidates.size) scanStoredAssets(preserve,undefined,synced,candidates);
    if (!candidates.size) return true;
    for (const row of db.prepare('SELECT DISTINCT hash FROM versions').iterate()) {
      if (!scanArchive(String(row.hash),preserve)) return false;
      if (!candidates.size) break;
    }
    return true;
  }

  function fileInfo(name:string) {
    if (!ASSET_NAME.test(name) || !lstatSync(dir).isDirectory()) return;
    const s=lstatSync(join(dir,name),{bigint:true});
    if (!s.isFile() || s.nlink!==1n || s.size<=0n || s.size>MAX_ASSET_BYTES) return;
    return {name,bytes:Number(s.size),identity:[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')};
  }

  function remove(name:string, expected?:string) {
    if (!expected && db.prepare("SELECT 1 FROM asset_orphans WHERE name=? AND identity='' AND since>?").get(name,Date.now()-staging)) return false;
    const info=fileInfo(name);
    if (!info || (expected && info.identity!==expected)) return false;
    const path=join(dir,name);
    if (digest(readFileSync(path))!==name.slice(0,64) || fileInfo(name)?.identity!==info.identity) return false;
    unlinkSync(path);
    forget.run(name);
    return true;
  }

  function sweep(input:Request, now=Date.now()) {
    return transaction(db,()=>{
      if (!lstatSync(dir).isDirectory()) throw Error('Invalid attachment directory');
      const names=new Set(readdirSync(dir).filter(name=>ASSET_NAME.test(name)));
      for (const name of input.protected) names.delete(name);
      if (names.size && !excludeReferences(names)) throw Error('Incomplete attachment scan',{cause:'attachmentIncomplete'});
      const previous=new Map(db.prepare('SELECT * FROM asset_orphans').all().map(row=>[String(row.name),row]));
      const unused:Candidate[]=[];
      for (const name of [...names].sort()) {
        const info=fileInfo(name);
        if (!info) continue;
        const old=previous.get(name);
        previous.delete(name);
        let since=Number(old?.since);
        // Unattached uploads can still be in flight. Once attached, the
        // reference trigger clears this marker, even if deleted immediately.
        if (old?.identity==='' && since<=now && now-since<staging) continue;
        if (old?.identity!==info.identity || !Number.isSafeInteger(since) || since>now) {
          since=now;
          mark.run(name,info.identity,since);
        }
        unused.push({...info,since});
      }
      for (const name of previous.keys()) forget.run(name);
      const stamp=digest(JSON.stringify(unused));
      const changed=input.action==='clean' && input.stamp!==stamp;
      let removed=0, failed=0;
      for (const item of unused) {
        if (changed || input.action==='inspect' || (input.action==='maintain' && now-item.since<retention)) continue;
        try {
          if (remove(item.name,item.identity)) { removed++; continue; }
        } catch { /* A locked file is retried on the next pass. */ }
        failed++;
      }
      return {stamp,count:unused.length,bytes:unused.reduce((n,item)=>n+item.bytes,0),removed,failed,changed};
    });
  }

  return {sweep,scanStoredAssets,excludeReferences,remove,
    stage(name:string) {
      mark.run(name,'',Date.now());
    },
    reuseArchive(markdown:string) { scanAssets(markdown,name=>forget.run(name)); },
  };
}
