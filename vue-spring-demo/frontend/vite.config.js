import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    // 开发期把 /api 转发到后端，避免跨域；部署时由 Nginx 等网关做同样的转发。
    // /h2-console 一并转发，前端开发者不用记后端端口（控制台仅本机可访问）
    proxy: {
      '/api': {
        target: 'http://localhost:8081',
        changeOrigin: true,
      },
      '/h2-console': {
        target: 'http://localhost:8081',
        changeOrigin: true,
      },
    },
  },
});
