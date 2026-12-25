import { defineConfig } from 'wxt';

const icons = Object.fromEntries([16, 32, 48, 128].map(size => [size, `assets/pellucid-${size}.png`]));

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  publicDir: '../../shared/brand/public',
  manifestVersion: 3,
  manifest: {
    name: 'Pellucid',
    description: '在原网页阅读、标注和提炼知识，并保存到本机。',
    minimum_chrome_version: '116',
    icons,
    action: { default_title: '打开 Pellucid', default_icon: icons },
    permissions: ['sidePanel', 'contextMenus', 'scripting', 'storage', 'activeTab'],
    host_permissions: ['http://127.0.0.1/*'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    sandbox: { pages: ['assets/reading-lab.html'] },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'; frame-src 'self'",
      sandbox: "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; font-src data:; img-src data:; worker-src blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'",
    },
    web_accessible_resources: [
      {
        resources: ['sidepanel.html', 'assets/*', 'chunks/*'],
        matches: ['http://*/*', 'https://*/*'],
      },
    ],
  },
});
