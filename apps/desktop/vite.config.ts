import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: fileURLToPath(new URL('../../shared/brand/public', import.meta.url)),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Electron serves local fonts under font-src 'self'.
    assetsInlineLimit: (filePath) => /\.(woff2?|ttf)$/i.test(filePath) ? false : undefined,
  },
});
