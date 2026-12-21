import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { packager } from '@electron/packager';
import { accountDefaults, accountWorker } from '../electron/account-service.mjs';
import { stageAccounts } from './package-accounts.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const desktopDir = resolve(here, '..');
const repoRoot = resolve(desktopDir, '../..');
const desktopPkg = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
const { version } = desktopPkg;
const hubOut = join(desktopDir, 'dist-hub/hub.mjs');
const stageDir = join(desktopDir, 'out/stage');
const releaseDir = join(repoRoot, 'release');
const setupOnly = process.argv.includes('--setup-only');
const packagerDir = setupOnly ? join(desktopDir, 'out/setup-source') : releaseDir;

function readArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find(arg => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : '';
}

const targetPlatform = readArg('platform') || (process.platform === 'darwin' ? 'darwin' : 'win32');
const targetArch = readArg('arch') || (targetPlatform === 'darwin'
  ? (process.platform === 'darwin' ? process.arch : 'arm64')
  : 'x64');

if (!['win32', 'darwin'].includes(targetPlatform)) {
  throw new Error(`Unsupported target platform: ${targetPlatform} (expected win32 or darwin)`);
}
if (!['x64', 'arm64'].includes(targetArch)) {
  throw new Error(`Unsupported target arch: ${targetArch} (expected x64 or arm64)`);
}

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
const bundledAccounts = process.env.PELLUCID_BUNDLE_ACCOUNTS === '1'
  ? await stageAccounts(join(stageDir, 'electron')) : undefined;
cpSync(join(desktopDir, 'dist'), join(stageDir, 'dist'), { recursive: true });
cpSync(join(desktopDir, 'dist-hub'), join(stageDir, 'dist-hub'), { recursive: true });

// Electron loads these files directly. Vite and tsc only check the renderer.
for (const file of readdirSync(join(stageDir, 'electron'))) {
  if (/\.[cm]?js$/.test(file)) {
    execFileSync(process.execPath, ['--check', join(stageDir, 'electron', file)], { stdio: 'inherit' });
  }
}
execFileSync(process.execPath, ['--check', join(stageDir, 'dist-hub/hub.mjs')], { stdio: 'inherit' });

// 3. Package standalone desktop app (reuses cached Electron binary offline when present)
const installedElectronPkg = join(desktopDir, 'node_modules/electron/package.json');
const electronVersion = existsSync(installedElectronPkg)
  ? JSON.parse(readFileSync(installedElectronPkg, 'utf8')).version
  : String(desktopPkg.devDependencies?.electron ?? '45.4.1').replace(/^[^\d]*/, '');
const zipName = `electron-v${electronVersion}-${targetPlatform}-${targetArch}.zip`;
const cacheRoots = [
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'electron', 'Cache') : '',
  join(homedir(), 'Library', 'Caches', 'electron'),
  join(homedir(), '.cache', 'electron'),
].filter(Boolean);

let electronZipDir;
for (const cacheRoot of cacheRoots) {
  if (!existsSync(cacheRoot)) continue;
  if (existsSync(join(cacheRoot, zipName))) {
    electronZipDir = cacheRoot;
    break;
  }
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(join(cacheRoot, entry.name, zipName))) {
      electronZipDir = join(cacheRoot, entry.name);
      break;
    }
  }
  if (electronZipDir) break;
}

if (!process.env.CI) {
  process.env.ELECTRON_MIRROR ||= 'https://npmmirror.com/mirrors/electron/';
}

const iconPath = targetPlatform === 'darwin'
  ? join(repoRoot, 'shared/brand/pellucid.icns')
  : join(repoRoot, 'shared/brand/pellucid.ico');

const appPaths = await packager({
  dir: stageDir,
  out: packagerDir,
  name: 'Pellucid',
  icon: iconPath,
  platform: targetPlatform,
  arch: targetArch,
  overwrite: true,
  asar: false, // keep dist-hub/hub.mjs spawnable directly by ELECTRON_RUN_AS_NODE
  electronVersion,
  ...(targetPlatform === 'darwin' ? {
    appBundleId: 'app.pellucid.desktop',
    appCategoryType: 'public.app-category.productivity',
    darwinDarkModeSupport: true,
  } : {}),
  ...(electronZipDir ? { electronZipDir } : {}),
});

const outDir = appPaths[0];
if (bundledAccounts) {
  const resources = targetPlatform === 'darwin' ? join(outDir, 'Pellucid.app/Contents/Resources') : join(outDir, 'resources');
  const clean = accountDefaults(join(resources, 'app/electron'), {}, {});
  if (clean.PELLUCID_SUPABASE_URL !== bundledAccounts.project ||
      clean.PELLUCID_SUPABASE_PUBLISHABLE_KEY !== bundledAccounts.key ||
      clean.PELLUCID_R2_WORKER_URL !== accountWorker || clean.PELLUCID_OAUTH_PROVIDERS !== 'google,github') {
    throw Error('Packaged app is missing its sign-in configuration');
  }
  console.log('Verified packaged sign-in defaults on a clean profile');
}
const bundleName = `Pellucid-${targetPlatform}-${targetArch}`;
console.log('已打包独立桌面应用：', outDir);

if (targetPlatform === 'win32' && process.platform === 'win32') {
  mkdirSync(releaseDir, { recursive: true });
  if (!setupOnly) {
    execFileSync('tar.exe', ['-a', '-cf', join(releaseDir, `${bundleName}.zip`), '-C', releaseDir, bundleName]);
    console.log('已生成 Windows 压缩包：', join(releaseDir, `${bundleName}.zip`));
  }
  const { buildInstaller } = await import('./installer.mjs');
  await buildInstaller({ outDir, releaseDir, stageDir, electronVersion, version, iconPath, targetArch });
  if (setupOnly) rmSync(packagerDir, { recursive: true, force: true, maxRetries: 3 });
}

if (targetPlatform === 'darwin' && process.platform === 'darwin') {
  const appBundle = join(outDir, 'Pellucid.app');
  try {
    // Ad-hoc sign so Apple Silicon macOS launches cleanly without "damaged" errors
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' });
  } catch (err) {
    console.warn('ad-hoc codesign 跳过：', err instanceof Error ? err.message : String(err));
  }

  const macZip = join(releaseDir, `Pellucid-macos-${targetArch}.zip`);
  rmSync(macZip, { force: true });
  execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appBundle, macZip]);
  console.log('已生成 macOS 压缩包：', macZip);

  // Create drag-to-Applications DMG installer
  const dmgStage = join(desktopDir, 'out', `dmg-${targetArch}`);
  const macDmg = join(releaseDir, `Pellucid-macos-${targetArch}.dmg`);
  rmSync(dmgStage, { recursive: true, force: true });
  rmSync(macDmg, { force: true });
  mkdirSync(dmgStage, { recursive: true });
  execFileSync('ditto', [appBundle, join(dmgStage, 'Pellucid.app')]);
  symlinkSync('/Applications', join(dmgStage, 'Applications'));
  execFileSync('hdiutil', [
    'create',
    '-volname', 'Pellucid',
    '-srcfolder', dmgStage,
    '-ov',
    '-format', 'UDZO',
    macDmg,
  ], { stdio: 'inherit' });
  rmSync(dmgStage, { recursive: true, force: true });
  console.log('已生成 macOS 安装镜像：', macDmg);
} else if (targetPlatform === 'darwin' && process.platform !== 'darwin') {
  console.warn('提示：在非 macOS 系统上构建 darwin 应用无法保留 macOS 符号链接与 ad-hoc 签名，请在 macOS 上运行 pnpm package:mac 或使用 GitHub Actions 工作流生成 .dmg。');
}
