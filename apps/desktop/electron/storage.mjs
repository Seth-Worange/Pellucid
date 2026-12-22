import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rmdir, statfs, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';

const folders = { pdfs: 'pdf', archive: 'archive', assets: 'media' };
const database = 'pellucid.sqlite';
const required = [database, 'pairing-token', 'settings-token'];

async function inventory(root, strict) {
  const bytes = { pdf: 0, archive: 0, media: 0, database: 0, other: 0 };
  const files = [];
  async function walk(dir, category) {
    for (const item of await readdir(join(root, dir), { withFileTypes: true })) {
      const name = join(dir, item.name);
      if (item.isSymbolicLink()) {
        if (strict) throw Error('检测到符号链接，请先检查资料目录');
        continue;
      }
      const kind = category || (Object.hasOwn(folders, name) ? folders[name] :
        name===database+'-wal' || name===database+'-shm' ? 'journal' : name.startsWith(database) ? 'database' : 'other');
      if (item.isDirectory()) await walk(name, kind);
      else if (item.isFile()) {
        const info = await lstat(join(root, name)).catch(err => {
          if (strict || err.code !== 'ENOENT') throw err;
        });
        if (!info?.isFile()) continue;
        bytes[kind] = (bytes[kind] ?? 0) + info.size;
        if (strict) files.push(name);
      } else if (strict) throw Error('目录中包含不支持的特殊文件');
    }
  }
  await walk('', null);
  return { bytes, files, total: Object.values(bytes).reduce((a, b) => a + b, 0) };
}

export async function describeStorage(path) {
  const { bytes, total } = await inventory(path, false);
  const disk = await statfs(path).catch(() => null);
  return { path, bytes, total, free: disk ? disk.bavail * disk.bsize : null };
}

// Only Chromium HTTP caches. Cookies, site storage, the library and downloaded
// originals have different lifetimes and never participate in this policy.
export function cacheManager(config, sessions) {
  const choices=[64,128,256,512,1024,2048];
  const initial=256;
  let limit=initial;
  let queue=readFile(config,'utf8').then(raw=>{
    const saved=Number(raw);
    if (choices.includes(saved)) limit=saved;
  }).catch(()=>{});
  async function inspect() {
    const sizes=await Promise.all(sessions.map(s=>s.getCacheSize()));
    if (sizes.some(size=>!Number.isSafeInteger(size) || size<0)) throw Error('Cache unavailable');
    return sizes;
  }
  const sum=sizes=>sizes.reduce((total,size)=>total+size,0);
  async function run(action,value) {
    if (action==='limit') {
      if (!choices.includes(value)) throw Error('Invalid cache limit');
      const temp=config+'.'+randomUUID()+'.tmp';
      try {
        await writeFile(temp,String(value),{flag:'wx',mode:0o600});
        await rename(temp,config);
        limit=value;
      } finally { await unlink(temp).catch(()=>{}); }
    } else if (!['status','clear','check'].includes(action)) throw Error('Unknown cache action');
    let sizes=await inspect();
    if (action==='clear') {
      await Promise.all(sessions.map(s=>s.clearCache()));
      sizes=await inspect();
    } else if (action!=='status' && sum(sizes)>limit*1_000_000) {
      // Electron evicts a whole session. Clear the largest first and stop
      // as soon as the combined footprint is within the selected limit.
      for (const index of sizes.map((_,i)=>i).sort((a,b)=>sizes[b]-sizes[a])) {
        if (sum(sizes)<=limit*1_000_000) break;
        if (sizes[index]) await sessions[index].clearCache();
        sizes=await inspect();
      }
    }
    return {used:sum(sizes),limit,choices};
  }
  return (action,value)=>{
    const result=queue.then(()=>run(action,value));
    queue=result.catch(()=>{});
    return result;
  };
}

export async function readLocation(config, fallback) {
  const saved = await readFile(config, 'utf8').catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (saved === null) return fallback;
  const path = JSON.parse(saved)?.path;
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('资料目录配置无效');
  await checkFiles(path);
  return path;
}

async function checkFiles(path) {
  for (const file of required) {
    const info = await lstat(join(path, file)).catch(() => null);
    if (!info?.isFile() || !info.size) throw Error('资料目录不可用，请检查存储设备后重试\n' + path);
  }
}

function within(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

// Windows upgrades replace the entire application tree, including arbitrary
// subdirectories. Check the physical path as well as the chosen spelling.
export async function insideApplication(path, appRoot) {
  if (!appRoot) return false;
  const [root, actual] = await Promise.all([realpath(appRoot), realpath(path)]);
  return within(appRoot, path) || within(root, actual);
}

export async function migrationTarget(parent, appRoot) {
  if (await insideApplication(parent, appRoot)) {
    throw Error('请在 Pellucid 安装目录之外存放资料库，更新会替换安装目录');
  }
  return join(await realpath(parent), 'Pellucid Data');
}

// A missing external drive and an interrupted upgrade must never silently
// create a blank library or switch the user to an older copy.
export async function existingLibrary(path, appRoot) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('请选择已有资料库');
  const root = await realpath(path);
  if (await insideApplication(path, appRoot)) throw Error('请选择安装目录之外的资料库');
  await checkFiles(root);
  for (const file of required.slice(1)) {
    if (!/^[a-f0-9]{48}$/.test((await readFile(join(root, file), 'utf8')).trim())) throw Error('资料库凭据无效');
  }
  // Only load SQLite when reconnecting, never on the normal startup path.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(root, database), { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sources'").get() ||
        db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw Error('资料库无效');
  } finally { db.close(); }
  return root;
}

async function saveLocation(config, path, previous) {
  const temporary = config + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify({ path, previous }), { flag: 'wx', mode: 0o600, flush: true });
    await readLocation(temporary, path);
    await rename(temporary, config);
  } catch (err) {
    await unlink(temporary).catch(() => {});
    throw err;
  }
}

export async function reconnectLibrary(config, path, appRoot) {
  const root = await existingLibrary(path, appRoot);
  // Preserve the old pointer even when it could not be parsed.
  await copyFile(config, config + '.unavailable-' + randomUUID(), constants.COPYFILE_EXCL);
  await saveLocation(config, root);
  return root;
}

export async function previousLibrary(config, fallback, appRoot) {
  let previous;
  try { previous = JSON.parse(await readFile(config, 'utf8'))?.previous; } catch { /* older or damaged config */ }
  for (const candidate of new Set([previous, fallback])) {
    if (!candidate) continue;
    const root = await existingLibrary(candidate, appRoot).catch(() => null);
    if (root) return root;
  }
  return null;
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest('hex');
}

// Run only after our Hub has exited. Never overwrite an existing folder, even an empty one.
export async function copyLibrary(source, parent, config, appRoot, { removeOriginal = false, onIncomplete } = {}) {
  const root = await realpath(source);
  const target = await migrationTarget(parent, appRoot);
  if (within(root, target)) throw Error('请选择当前资料目录之外的位置');
  const { files, total } = await inventory(root, true);
  if (!required.every(file => files.includes(file))) throw Error('资料库不完整');
  const disk = await statfs(parent);
  if (disk.bsize * disk.bavail < total) throw Error('目标磁盘剩余空间不足');
  await mkdir(target, { mode: 0o700 }).catch(err => {
    if (err.code === 'EEXIST') throw Error('已存在 Pellucid Data 文件夹，请更换位置');
    throw err;
  });
  const verified = [];
  for (const file of files) {
    const src = join(root, file), dest = join(target, file);
    const stamp = removeOriginal ? await lstat(src, { bigint: true }) : null;
    await mkdir(join(dest, '..'), { recursive: true, mode: 0o700 });
    await copyFile(src, dest, constants.COPYFILE_EXCL);
    if (await digest(src) !== await digest(dest)) throw Error('文件校验未通过');
    if (stamp && ownedFile(file)) verified.push({ src, stamp, dest, copy: await lstat(dest, { bigint: true }) });
  }
  if (removeOriginal) await existingLibrary(target, appRoot);
  // A crash before the atomic switch leaves the original in use.
  await saveLocation(config, target, root);
  if (removeOriginal) {
    // Never roll back a committed move or recursively remove a user-selected folder.
    try {
      if (await readLocation(config, '') !== target) throw Error('Location changed');
      for (const { src, stamp, dest, copy } of verified) {
        await unchanged(src, stamp);
        await unchanged(dest, copy);
      }
      for (const { src, stamp } of verified) {
        await unchanged(src, stamp);
        await unlink(src);
      }
      for (const dir of Object.keys(folders)) await rmdir(join(root, dir)).catch(() => {});
      await rmdir(root).catch(() => {});
    } catch { onIncomplete?.(); }
  }
  return target;
}

function ownedFile(file) {
  return required.includes(file) || ['settings.json', database + '-wal', database + '-shm'].includes(file)
    || /^(?:pdfs\/[a-f0-9]{64}\.pdf|archive\/[a-f0-9]{64}\.md|assets\/[a-f0-9]{64}\.(?:png|jpg|webp))$/.test(file.split(sep).join('/'));
}

async function unchanged(file, before) {
  const now = await lstat(file, { bigint: true });
  if (!now.isFile() || await realpath(file) !== file ||
      ['dev', 'ino', 'size', 'ctimeNs', 'mtimeNs'].some(k => now[k] !== before[k])) throw Error('File changed');
}
