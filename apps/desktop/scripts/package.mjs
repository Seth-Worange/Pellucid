import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { packager } from '@electron/packager';

const here = fileURLToPath(new URL('.', import.meta.url));
const desktopDir = resolve(here, '..');
const repoRoot = resolve(desktopDir, '../..');
const { version } = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
const hubOut = join(desktopDir, 'dist-hub/hub.mjs');
const stageDir = join(desktopDir, 'out/stage');
const releaseDir = join(repoRoot, 'release');

// 1. Bundle local Hub into a single self-contained ESM file for Electron's built-in Node 24
await build({
  entryPoints: [join(repoRoot, 'apps/hub/main.ts')],
  outfile: hubOut,
  bundle: true,
  minifyWhitespace: true,
  minifySyntax: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  external: ['node:*'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});

cpSync(join(repoRoot, 'apps/hub/reading-note.md'), join(desktopDir, 'dist-hub/reading-note.md'));

// 2. Stage minimal app payload (no node_modules needed at runtime!)
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });
writeFileSync(join(stageDir, 'package.json'), JSON.stringify({
  name: 'pellucid',
  productName: 'Pellucid',
  version,
  type: 'module',
  main: 'electron/main.mjs',
}, null, 2));
cpSync(join(desktopDir, 'electron'), join(stageDir, 'electron'), { recursive: true });
cpSync(join(desktopDir, 'dist'), join(stageDir, 'dist'), { recursive: true });
cpSync(join(desktopDir, 'dist-hub'), join(stageDir, 'dist-hub'), { recursive: true });

// 3. Package standalone Windows app (reuses cached Electron 45 binary offline when present)
const electronVersion = '45.4.1';
const zipName = `electron-v${electronVersion}-win32-x64.zip`;
let electronZipDir;
if (process.env.LOCALAPPDATA) {
  const cacheRoot = join(process.env.LOCALAPPDATA, 'electron', 'Cache');
  if (existsSync(cacheRoot)) {
    for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(cacheRoot, entry.name, zipName))) {
        electronZipDir = join(cacheRoot, entry.name);
        break;
      }
    }
  }
}
process.env.ELECTRON_MIRROR ||= 'https://npmmirror.com/mirrors/electron/';
const appPaths = await packager({
  dir: stageDir,
  out: releaseDir,
  name: 'Pellucid',
  icon: join(repoRoot, 'shared/brand/pellucid.ico'),
  platform: 'win32',
  arch: 'x64',
  overwrite: true,
  asar: false, // keep dist-hub/hub.mjs spawnable directly by ELECTRON_RUN_AS_NODE
  electronVersion,
  ...(electronZipDir ? { electronZipDir } : {}),
});

console.log('已打包独立桌面应用：', appPaths[0]);
if (process.platform === 'win32') {
  execFileSync('tar.exe', ['-a', '-cf', join(releaseDir, 'Pellucid-win32-x64.zip'), '-C', releaseDir, 'Pellucid-win32-x64']);
}
