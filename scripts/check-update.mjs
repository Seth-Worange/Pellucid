import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

// Check the actual artifacts after download from the Windows job, before publishing.
const read = path => readFileSync(path, 'utf8');
const { version } = JSON.parse(read('apps/desktop/package.json'));
assert.equal(JSON.parse(read('apps/extension/package.json')).version, version);
const name = 'Pellucid-Setup-' + version + '.exe';
const installer = readFileSync('release/' + name);
const hash = createHash('sha512').update(installer).digest('base64');
const lines = read('release/latest.yml').split(/\r?\n/).map(line => line.trim());
for (const line of ['version: ' + version, '- url: ' + name, 'path: ' + name, 'size: ' + installer.length]) {
  const key = line.slice(0, line.indexOf(':') + 1);
  assert.deepEqual(lines.filter(s => s.startsWith(key)), [line]);
}
assert.deepEqual(lines.filter(s => s.startsWith('sha512:')), Array(2).fill('sha512: ' + hash));
const map = JSON.parse(gunzipSync(readFileSync('release/' + name + '.blockmap')));
assert.equal(map.version, '2');
assert.equal(map.files.length, 1);
const { checksums, sizes, offset } = map.files[0];
assert.equal(offset, 0);
assert.equal(sizes.length, checksums.length);
assert.ok(sizes.every(n => Number.isSafeInteger(n) && n > 0));
assert.equal(sizes.reduce((a,b) => a + b, 0), installer.length);
console.log(name, 'verified');
