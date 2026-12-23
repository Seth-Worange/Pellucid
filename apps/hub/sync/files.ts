import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, rename, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { hash, HttpError, type Store } from '../store.ts';
import { transaction } from '../library.ts';
import { assetNames, chunkSize, manifest, validateFileParts, type Parts } from './document.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const maxAssetBytes = 5 * 1024 * 1024;
type FileRequest = (key: string, method: string, bytes?: Buffer) => Promise<Response>;

// Conservative per-library test limits. These do not measure account-wide use.
// Reserve before I/O and keep uncertain attempts charged across restarts.
export const fileLimits = { uploaded:800_000_000, writes:10_000, reads:50_000 } as const;

export function fileBudget(store:Store, send:FileRequest) {
  const {db}=store;
  const blocked=db.prepare('SELECT blocked FROM sync_file_budget WHERE singleton=1');
  const reserve=db.prepare(`UPDATE sync_file_budget SET uploaded=uploaded+?, writes=writes+?, reads=reads+?
    WHERE singleton=1 AND blocked=0 AND uploaded<=? AND writes<=? AND reads<=?`);
  function stop(reason:1|2|3):never {
    transaction(db,()=>{
      db.prepare('UPDATE sync_file_budget SET blocked=? WHERE blocked=0').run(reason);
      db.exec('UPDATE sync_state SET files=0');
    });
    if (reason===3) throw new HttpError(503,'文件服务暂不可用，文件同步已暂停');
    throw new HttpError(429,'文件同步已暂停，请检查用量限制');
  }
  return {
    blocked:()=>Number(blocked.get()?.blocked ?? 1),
    async request(key:string,method:string,bytes?:Buffer) {
      const writing=method==='PUT';
      const batch=method==='POST' ? z.array(digest).min(2).max(4).parse(JSON.parse(bytes!.toString())) : null;
      if ((!batch && !writing && method!=='HEAD' && method!=='GET') || (writing && !bytes?.length)) throw Error('Invalid file request');
      const size=writing ? bytes!.length : 0, writes=Number(writing), reads=batch?.length ?? 1-writes;
      if (!reserve.run(size,writes,reads,fileLimits.uploaded-size,fileLimits.writes-writes,fileLimits.reads-reads).changes) stop(1);
      const response=await send(key,method,bytes);
      if ([402,429,503,507].includes(response.status)) {
        void response.body?.cancel().catch(()=>{});
        stop(response.status===503 ? 3 : 2);
      }
      return response;
    },
  };
}

export function syncFiles(store: Store, dir: string, request: FileRequest) {
  const db = store.db;
  const downloads = new Map<string,Promise<void>>();
  const known=db.prepare('SELECT 1 FROM sync_files WHERE hash=?');
  let legacyChecks=false;
  async function upload(id:string, bytes: Buffer, stillLocal: () => boolean, recheck=false, key=hash(bytes), present?:boolean) {
    if (!recheck && known.get(key)) return key;
    if (store.library.isZotero(id) || !stillLocal()) throw Error('local attachment changed');
    if (present===undefined) {
      const head=await request(key,'HEAD');
      void head.body?.cancel().catch(()=>{});
      if (!head.ok && head.status!==404) throw Error('file check failed');
      present=head.ok;
    }
    if (!present) {
      if (store.library.isZotero(id) || !stillLocal()) throw Error('local attachment changed');
      const put=await request(key,'PUT',bytes);
      void put.body?.cancel().catch(()=>{});
      if (!put.ok) throw Error('upload failed');
    }
    db.prepare("INSERT OR IGNORE INTO sync_files VALUES(?,'uploaded')").run(key);
    return key;
  }
  async function sendWindow(id:string, pending:Map<string,Buffer>, stillLocal:()=>boolean) {
    const keys=[...pending.keys()];
    let present:boolean[]|undefined;
    if (keys.length>1 && !legacyChecks) {
      if (!stillLocal()) throw Error('local attachment changed');
      const response=await request(keys[0],'POST',Buffer.from(JSON.stringify(keys)));
      if (!response.ok) void response.body?.cancel().catch(()=>{});
      if (response.status===405) legacyChecks=true;
      else {
        if (!response.ok) throw Error('batch check failed');
        present=z.array(z.boolean()).length(keys.length).parse(await response.json());
      }
    }
    // Drain both writes before returning on failure. Successful chunks are
    // checkpointed independently, never the descriptor of a partial file.
    for (let i=0;i<keys.length;i+=2) {
      const results=await Promise.allSettled(keys.slice(i,i+2).map((key,j)=>
        upload(id,pending.get(key)!,stillLocal,false,key,present?.[i+j])));
      for (const result of results) if (result.status==='rejected') throw result.reason;
    }
  }
  async function download(key: string, limit: number) {
    const response = await request(digest.parse(key),'GET');
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(()=>{});
      throw Error('download failed');
    }
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const chunk of response.body) {
      n += chunk.length;
      if (n > limit) throw Error('file size mismatch');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (!n || hash(bytes) !== key) throw Error('file checksum mismatch');
    return bytes;
  }

  async function openRegular(path: string, maximum: number) {
    const before = await lstat(path);
    if (!before.isFile() || !before.size || before.size > maximum) throw Error('unsupported file');
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile() || before.dev !== info.dev || before.ino !== info.ino ||
        before.size !== info.size || before.mtimeMs !== info.mtimeMs || before.ctimeMs !== info.ctimeMs) throw Error('file changed before read');
      return { file, info };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async function readLocalAsset(name: string) {
    const { file, info } = await openRegular(join(dir, 'assets', name), maxAssetBytes);
    try {
      const bytes = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== bytes.length || hash(bytes) !== name.slice(0,64)) throw Error('asset checksum mismatch');
      return bytes;
    } finally { await file.close(); }
  }

  async function preparePdf(id: string, url: string) {
    const local = /^local:\/\/pdf\/([a-f0-9]{64}\.pdf)$/.exec(url);
    const path = local ? join(dir,'pdfs',local[1]) : url.startsWith('file://') ? fileURLToPath(url) : null;
    if (!path) return;
    const info = await lstat(path);
    if (!info.isFile() || !info.size || info.size >= 2**31) throw Error('unsupported file');
    const stamp = [info.size,info.mtimeMs,info.ctimeMs].join('/');
    if (db.prepare('SELECT stamp FROM sync_pdfs WHERE source_id=?').get(id)?.stamp === stamp) return;
    const opened = await openRegular(path, 2**31-1);
    const file = opened.file;
    const chunks: string[] = [];
    const sha = createHash('sha256');
    const linked = db.prepare("SELECT 1 FROM sources WHERE id=? AND url=? AND is_zotero=0 AND kind='pdf'");
    const stillLocal = () => !!linked.get(id,url);
    try {
      if ([opened.info.size, opened.info.mtimeMs, opened.info.ctimeMs].join('/') !== stamp) throw Error('file changed before upload');
      const pending=new Map<string,Buffer>();
      for (let pos=0;pos<info.size;pos+=chunkSize) {
        const data = Buffer.alloc(Math.min(chunkSize, info.size-pos));
        const { bytesRead } = await file.read(data,0,data.length,pos);
        if (bytesRead !== data.length || (!pos && data.toString('ascii',0,5) !== '%PDF-')) throw Error('invalid PDF');
        sha.update(data);
        const key=hash(data);
        chunks.push(key);
        if (!known.get(key)) pending.set(key,data);
        if (pending.size===4 || pos+data.length===info.size) {
          await sendWindow(id,pending,stillLocal);
          pending.clear();
        }
      }
      const end = await file.stat();
      if ([end.size,end.mtimeMs,end.ctimeMs].join('/') !== stamp) throw Error('file changed during upload');
    } finally { await file.close(); }
    const descriptor = JSON.stringify(manifest.parse({ hash:sha.digest('hex'), chunks, size:info.size }));
    db.prepare('INSERT OR REPLACE INTO sync_pdfs(source_id,descriptor,stamp) SELECT id,?,? FROM sources WHERE id=? AND url=?')
      .run(descriptor,stamp,id,url);
  }

  async function fetchPdf(raw: string) {
    const pdf = manifest.parse(JSON.parse(raw));
    const path = join(dir,'pdfs',pdf.hash+'.pdf');
    if (existsSync(path)) {
      const cached = await lstat(path);
      if (!cached.isFile() || cached.size !== pdf.size) throw Error('invalid cached PDF');
      return;
    }
    const temporary = path + '.' + randomUUID() + '.tmp';
    const sha = createHash('sha256');
    try {
      const file = await open(temporary,'wx',0o600);
      try {
        for (let start=0;start<pdf.chunks.length;start+=2) {
          const results=await Promise.allSettled(pdf.chunks.slice(start,start+2).map((key,i)=>
            download(key,Math.min(chunkSize,pdf.size-(start+i)*chunkSize))));
          for (const [offset,result] of results.entries()) {
            if (result.status==='rejected') throw result.reason;
            const index=start+offset, bytes=result.value;
            const expected=Math.min(chunkSize,pdf.size-index*chunkSize);
            if (bytes.length !== expected || (!index && bytes.toString('ascii',0,5) !== '%PDF-')) throw Error('invalid PDF');
            sha.update(bytes);
            await file.writeFile(bytes);
          }
        }
      } finally { await file.close(); }
      if (sha.digest('hex') !== pdf.hash) throw Error('PDF checksum mismatch');
      await rename(temporary,path);
      // A remote manifest alone is never authority to upload a matching
      // private local file. Remember only bytes downloaded and verified here.
      transaction(db,()=>{
        const remember=db.prepare("INSERT OR IGNORE INTO sync_files VALUES(?,'downloaded')");
        for (const key of pdf.chunks) remember.run(key);
      });
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async function receive(parts: Parts) {
    validateFileParts(parts);
    for (const name of assetNames(parts)) {
      if (!parts['image:'+name] || store.hasAsset(name)) continue;
      const data = await download(name.slice(0,64),maxAssetBytes);
      const temp = join(dir,'assets',randomUUID()+'.tmp');
      try {
        await writeFile(temp,data,{flag:'wx',mode:0o600});
        await rename(temp,join(dir,'assets',name));
        db.prepare("UPDATE sync_files SET descriptor='downloaded' WHERE hash=? AND descriptor='remote'").run(name.slice(0,64));
      } finally { await unlink(temp).catch(() => {}); }
    }
  }

  return {
    async recheck(id:string, parts:Parts) {
      const query=db.prepare('SELECT url FROM sources WHERE id=? AND is_zotero=0');
      const url=query.get(id)?.url;
      if (typeof url!=='string') throw Error('source changed');
      const stillLocal=()=>query.get(id)?.url===url;
      const verified=db.prepare("SELECT 1 FROM sync_files WHERE hash=? AND descriptor IN ('downloaded','uploaded')");
      if (parts.pdf) {
        const pdf=manifest.parse(JSON.parse(parts.pdf));
        const path=url.startsWith('file://') ? fileURLToPath(url) :
          url==='local://pdf/'+pdf.hash+'.pdf' || url==='local://cloud/'+id ? join(dir,'pdfs',pdf.hash+'.pdf') : null;
        if (!path) throw Error('missing original');
        const {file,info}=await openRegular(path,pdf.size);
        try {
          if (info.size!==pdf.size) throw Error('original changed');
          const checked=new Set<string>();
          for (const [i,key] of pdf.chunks.entries()) {
            if (checked.has(key)) continue;
            if (url.startsWith('local://cloud/') && !verified.get(key)) throw Error('unverified cloud reference');
            const bytes=Buffer.alloc(Math.min(chunkSize,pdf.size-i*chunkSize));
            const result=await file.read(bytes,0,bytes.length,i*chunkSize);
            if (result.bytesRead!==bytes.length || hash(bytes)!==key) throw Error('chunk changed');
            await upload(id,bytes,stillLocal,true);
            checked.add(key);
          }
        } finally { await file.close(); }
      }
      const remote=db.prepare('SELECT 1 FROM sync_remote_asset_refs WHERE source_id=? AND name=?');
      for (const name of assetNames(parts)) {
        if (!parts['image:'+name]) continue;
        const permitted=()=>stillLocal() && (!remote.get(id,name) || !!verified.get(name.slice(0,64)));
        if (permitted()) await upload(id,await readLocalAsset(name),permitted,true);
      }
    },
    async prepare(key: string, parts: Parts) {
      if (key === 'collections' || key.startsWith('page:')) return;
      const row = db.prepare('SELECT kind,url FROM sources WHERE id=? AND is_zotero=0').get(key);
      if (!row) return;
      await receive(parts);
      if (row.kind === 'pdf') {
        await preparePdf(key,String(row.url));
        const pdf=db.prepare('SELECT descriptor FROM sync_pdfs WHERE source_id=?').get(key);
        if (pdf) parts.pdf=String(pdf.descriptor);
      }
      const cloudReference = db.prepare('SELECT 1 FROM sync_remote_asset_refs WHERE source_id=? AND name=?');
      const localSource = db.prepare('SELECT 1 FROM sources WHERE id=? AND is_zotero=0');
      for (const name of assetNames(parts)) {
        const stillLocal = () => !cloudReference.get(key,name) && !!localSource.get(key);
        if (!parts['image:'+name] && stillLocal() && store.hasAsset(name)) {
          const bytes = await readLocalAsset(name);
          if (!stillLocal()) continue;
          await upload(key,bytes,stillLocal);
          parts['image:'+name]='1';
        }
      }
    },
    receive,
    async ensurePdf(id: string) {
      if (!store.source(id).url.startsWith('local://cloud/')) return;
      const row = db.prepare('SELECT descriptor FROM sync_pdfs WHERE source_id=?').get(id);
      if (!row) throw new HttpError(409,'原设备未同步 PDF 文件');
      const raw = String(row.descriptor);
      if (!downloads.has(raw)) downloads.set(raw,fetchPdf(raw).finally(() => downloads.delete(raw)));
      await downloads.get(raw);
    },
  };
}
