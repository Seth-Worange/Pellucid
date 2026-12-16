import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { EXTENSION_PUBLIC_KEY } from '../../../shared/extension-identity.ts';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { build as bundle } from 'esbuild';
import { build, Platform, Arch } from 'electron-builder';

// Keep the updater and its feed out of the portable build. A prepackaged
// Electron app also keeps the Hub outside ASAR and preserves the userData name.
export async function buildInstaller({ outDir, releaseDir, stageDir, electronVersion, version, iconPath, targetArch }) {
  const root = mkdtempSync(resolve(stageDir, '../setup-'));
  const prepackaged = join(root, 'app');
  const output = join(root, 'artifacts');
  const publish = { provider: 'github', owner: 'Seth-Worange', repo: 'Pellucid' };
  const installer = `Pellucid-Setup-${version}${targetArch === 'x64' ? '' : '-' + targetArch}.exe`;
  try {
    const ext = resolve(import.meta.dirname, '../../extension');
    execFileSync(process.execPath, [join(ext, 'node_modules/wxt/bin/wxt.mjs'), 'build'], { cwd: ext, stdio: 'inherit' });
    // Only the installer copy gets a fixed ID. Existing unpacked ZIP installs keep their storage.
    const bundled = join(root, 'ChromeExtension');
    cpSync(join(ext, '.output/chrome-mv3'), bundled, { recursive: true });
    const manifestFile = join(bundled, 'manifest.json');
    const extension = JSON.parse(readFileSync(manifestFile, 'utf8'));
    writeFileSync(manifestFile, JSON.stringify({ ...extension, key: EXTENSION_PUBLIC_KEY }));
    const include = join(root, 'installer.nsh');
    writeFileSync(include, '!define PELLUCID_EXTENSION "' + bundled.replaceAll('$', '$$$$') + '"\n' +
      readFileSync(join(import.meta.dirname, 'installer.nsh'), 'utf8'));

    cpSync(outDir, prepackaged, { recursive: true });
    const resources = join(prepackaged, 'resources');
    writeFileSync(join(resources, 'app-update.yml'), JSON.stringify({ ...publish, updaterCacheDirName: 'pellucid-updater' }));
    await bundle({
      stdin: { contents: 'module.exports = require("electron-updater").autoUpdater', resolveDir: import.meta.dirname },
      outfile: join(resources, 'app/electron/updater-vendor.cjs'),
      platform: 'node', target: 'node24', format: 'cjs', bundle: true, minify: true, external: ['electron'],
    });
    await build({
      projectDir: stageDir, prepackaged, publish: 'never',
      targets: Platform.WINDOWS.createTarget(['nsis'], Arch[targetArch]),
      config: {
        appId: 'app.pellucid.desktop', productName: 'Pellucid', electronVersion,
        directories: { output }, publish: [publish],
        win: { icon: iconPath },
        nsis: {
          artifactName: installer, oneClick: false, perMachine: false,
          installerIcon: iconPath, uninstallerIcon: iconPath,
          installerLanguages: ['en_US', 'zh_CN'], multiLanguageInstaller: true,
          include,
          differentialPackage: true, runAfterFinish: true,
        },
      },
    });
    const manifest = readFileSync(join(output, 'latest.yml'), 'utf8');
    const digest = createHash('sha512').update(readFileSync(join(output, installer))).digest('base64');
    if (!manifest.includes(installer) || !manifest.includes(digest)) throw new Error('安装包与更新清单不一致');
    for (const file of [installer, installer + '.blockmap', 'latest.yml']) {
      cpSync(join(output, file), join(releaseDir, file));
    }
    console.log('已生成 Windows 安装向导及更新清单：', join(releaseDir, installer));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
