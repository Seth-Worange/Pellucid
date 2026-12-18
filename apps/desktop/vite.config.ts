import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

export default defineConfig({
  define: { 'import.meta.env.PELLUCID_VERSION': JSON.stringify(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version) },
  publicDir: fileURLToPath(new URL('../../shared/brand/public', import.meta.url)),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Electron serves local fonts under font-src 'self'.
    assetsInlineLimit: (filePath) => /\.(woff2?|ttf)$/i.test(filePath) ? false : undefined,
  },
});
