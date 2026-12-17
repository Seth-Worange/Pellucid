import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, statfs, writeFile } from 'node:fs/promises';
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
      const kind = category || (Object.hasOwn(folders, name) ? folders[name] : name.startsWith(database) ? 'database' : 'other');
      if (item.isDirectory()) await walk(name, kind);
      else if (item.isFile()) {
        const info = await lstat(join(root, name)).catch(err => {
          if (strict || err.code !== 'ENOENT') throw err;
        });
        if (!info?.isFile()) continue;
        bytes[kind] += info.size;
        files.push(name);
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

export async function readLocation(config, fallback) {
  const saved = await readFile(config, 'utf8').catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (saved === null) return fallback;
  const path = JSON.parse(saved).path;
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('资料目录配置无效');
  for (const file of required) {
    const info = await lstat(join(path, file)).catch(() => null);
    if (!info?.isFile() || !info.size) throw Error('资料目录不可用，请检查存储设备后重试\n' + path);
  }
  return path;
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest('hex');
}

// Run only after our Hub has exited. Never overwrite an existing folder, even an empty one.
export async function copyLibrary(source, parent, config) {
  const root = await realpath(source);
  const target = join(await realpath(parent), 'Pellucid Data');
  const rel = relative(root, target);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw Error('请选择当前资料目录之外的位置');
  const { files, total } = await inventory(root, true);
  if (!required.every(file => files.includes(file))) throw Error('资料库不完整');
  const disk = await statfs(parent);
  if (disk.bsize * disk.bavail < total) throw Error('目标磁盘剩余空间不足');
  await mkdir(target, { mode: 0o700 }).catch(err => {
    if (err.code === 'EEXIST') throw Error('已存在 Pellucid Data 文件夹，请更换位置');
    throw err;
  });
  for (const file of files) {
    const src = join(root, file), dest = join(target, file);
    await mkdir(join(dest, '..'), { recursive: true, mode: 0o700 });
    await copyFile(src, dest, constants.COPYFILE_EXCL);
    if (await digest(src) !== await digest(dest)) throw Error('文件校验未通过');
  }
  // A crash before the atomic switch leaves the original in use.
  const temporary = config + '.' + randomUUID();
  await writeFile(temporary, JSON.stringify({ path: target }), { flag: 'wx', mode: 0o600, flush: true });
  await readLocation(temporary, root);
  await rename(temporary, config);
  return target;
}
