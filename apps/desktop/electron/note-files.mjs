import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join } from 'node:path';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';

export function noteFilename(title, format) {
  const stem = String(title).replace(/[\x00-\x1f\\/:*?"<>|]+/g, '-').slice(0, 72).trim().replace(/[. ]+$/, '');
  return (stem && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem) ? stem : 'Pellucid') + '.' + format;
}

function attachments(markdown) {
  const names = new Set();
  let fence = '';
  for (const line of markdown.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) { fence = marker; continue; }
    if (fence) {
      if (marker?.startsWith(fence) && !line.trim().slice(marker.length)) fence = '';
      continue;
    }
    const prose = line.replace(/(`+).*?\1/g, '');
    for (const m of prose.matchAll(/\]\(\s*(?:\.\/)?assets\/([a-f0-9]{64}\.(?:png|jpg|webp))(?=[\s)])/g)) names.add(m[1]);
  }
  return names;
}

async function copyImages(markdown, dataDir, parent) {
  const files = attachments(markdown);
  if (!files.size) return;
  const source = join(await realpath(dataDir), 'assets');
  const target = join(await realpath(parent), 'assets');
  await mkdir(target, { recursive: true, mode: 0o700 });
  if (!(await lstat(source)).isDirectory() || !(await lstat(target)).isDirectory()) throw Error('Invalid attachment folder');
  async function verified(file, name) {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 5 * 1024 * 1024) throw Error('Invalid attachment');
    const bytes = await readFile(file);
    if (createHash('sha256').update(bytes).digest('hex') !== name.slice(0, 64)) throw Error('Attachment mismatch');
    return bytes;
  }
  for (const name of files) {
    const bytes = await verified(join(source, name), name);
    const file = join(target, name);
    try {
      await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      await verified(file, name);
    }
  }
}

// The path comes exclusively from the native Save dialog. Never change the
// extension after confirmation or overwrite another file in the assets folder.
export async function saveNoteFile(path, dataDir, format, data) {
  if (!['md', 'pdf'].includes(format) || extname(path).toLowerCase() !== '.' + format) throw Error('Invalid file extension');
  if (format === 'md') await copyImages(data, dataDir, dirname(path));
  const tmp = join(dirname(path), '.pellucid-' + randomUUID());
  await writeFile(tmp, data, { flag: 'wx', mode: 0o600 });
  try { await rename(tmp, path); }
  catch (err) { await unlink(tmp).catch(() => {}); throw err; }
}
