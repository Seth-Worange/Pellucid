import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Electron serves local fonts under font-src 'self'.
    assetsInlineLimit: (filePath) => /\.(woff2?|ttf)$/i.test(filePath) ? false : undefined,
  },
});
