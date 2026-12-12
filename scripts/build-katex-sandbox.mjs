import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '..');
const katexDist = join(repoRoot, 'apps/desktop/node_modules/katex/dist');
const outPath = join(repoRoot, 'shared/brand/public/assets/katex-sandbox.json');

const js = readFileSync(join(katexDist, 'katex.min.js'), 'utf8');
let css = readFileSync(join(katexDist, 'katex.min.css'), 'utf8');

// Modern Chromium (Electron & Chrome 116+) only needs WOFF2.
// Strip legacy .woff and .ttf fallbacks, then inline every .woff2 as base64 data URI
// so fonts work 100% offline inside opaque-origin sandbox="allow-scripts" iframes (`font-src data:`).
css = css.replace(/src:([^;}]+)([;}])/g, (_match, srcList, end) => {
  const woff2 = /url\((fonts\/[^)]+\.woff2)\)\s*format\(["']?woff2["']?\)/i.exec(srcList);
  if (!woff2) return `src:${srcList}${end}`;
  const fontFile = join(katexDist, woff2[1]);
  const b64 = readFileSync(fontFile).toString('base64');
  return `src:url(data:font/woff2;base64,${b64}) format("woff2")${end}`;
});

mkdirSync(dirname(outPath), { recursive: true });
const payload = JSON.stringify({ js, css });
writeFileSync(outPath, payload, 'utf8');
console.log(`Built ${outPath} (${(payload.length / 1024).toFixed(1)} KB; js=${(js.length / 1024).toFixed(1)} KB, css=${(css.length / 1024).toFixed(1)} KB)`);
