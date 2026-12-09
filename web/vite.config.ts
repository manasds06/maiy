import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const core = `http://127.0.0.1:${process.env.PA_PORT ?? 4317}`;

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5173, proxy: { '/api': { target: core, changeOrigin: true } } },
  build: { target: 'es2022', sourcemap: false },
});
