import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const render = row => row.title + '\n' + row.text;

export async function withPdf(openStore, callback, data = JSON.parse(readFileSync(new URL('corpus.json', import.meta.url), 'utf8'))) {
  const dir = mkdtempSync(join(tmpdir(), 'pellucid-eval-'));
  let store;
  try {
    store = openStore(dir);
    const source = store.importPdf({base64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64'), title: 'Evaluation'});
    const pages = data.passages.map(render);
    store.savePdfPages(source.id, {versionId: source.versionId, digest: 'a'.repeat(64), previousDigest: null,
      totalPages: pages.length, startPage: 1, pages});
    return await callback({store, source, data});
  } finally {
    store?.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}
