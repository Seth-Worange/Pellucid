import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifestVersion: 3,
  manifest: {
    name: 'Pellucid',
    description: '在原网页阅读、标注和提炼知识，并保存到本机。',
    minimum_chrome_version: '116',
    action: { default_title: '打开 Pellucid' },
    permissions: ['sidePanel', 'scripting', 'storage', 'activeTab'],
    host_permissions: ['http://127.0.0.1/*'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    web_accessible_resources: [
      { resources: ['sidepanel.html'], matches: ['http://*/*', 'https://*/*'] },
    ],
  },
});
