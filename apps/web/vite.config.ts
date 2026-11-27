import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 和 vite.demo.config.ts 同一分包策略
const manualChunks = (id: string): string | undefined => {
  if (!id.includes('node_modules')) return undefined;
  if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react';
  if (id.includes('node_modules/@tiptap/') || id.includes('node_modules/prosemirror-')) return 'tiptap';
  return undefined;
};

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/v1': 'http://127.0.0.1:3000', '/protected/v1': 'http://127.0.0.1:3002' },
  },
  preview: { host: '127.0.0.1', port: 5173, strictPort: true },
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
    rollupOptions: { output: { manualChunks } },
  },
});