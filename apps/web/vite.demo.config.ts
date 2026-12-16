import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 大依赖拆独立 chunk
const manualChunks = (id: string): string | undefined => {
  if (!id.includes('node_modules')) return undefined;
  if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react';
  if (id.includes('node_modules/@tiptap/') || id.includes('node_modules/prosemirror-')) return 'tiptap';
  return undefined;
};

// 演示站起在 5175
export default defineConfig({
  root: fileURLToPath(new URL('./demo', import.meta.url)),
  // 使用相对路径，便于部署到 GitHub Pages 项目站点（/repo/）或自定义域名
  base: './',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5175,
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] },
  },
  build: {
    outDir: fileURLToPath(new URL('../../dist/demo', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: { output: { manualChunks } },
  },
});