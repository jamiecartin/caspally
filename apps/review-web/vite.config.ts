import { defineConfig } from 'vite';

// React's JSX is compiled by Vite's built-in esbuild; no extra plugin needed.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8787' } },
  build: { outDir: 'dist', sourcemap: true },
});
