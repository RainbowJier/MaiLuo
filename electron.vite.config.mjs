import { defineConfig } from 'electron-vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'node:path';

/**
 * 生产包注入严格 CSP：渲染层只加载自身资源、不允许内联脚本，也不能被嵌入/换基址。
 * 只在 build 阶段注入——开发模式下 Vite 的 HMR 客户端与样式热替换需要更宽松的策略，
 * 而 dev 只在本机跑、且不会改端口以外的东西，安全边界由主进程的 IPC/导航校验负责。
 * style-src 保留 'unsafe-inline'：Vue SFC 与 xterm 会在运行时写内联样式。
 */
function cspPlugin() {
  const meta = '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob:; font-src \'self\' data:; connect-src \'self\'; object-src \'none\'; base-uri \'self\'; form-action \'none\';">';
  return {
    name: 'mailuo-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(/<head[^>]*>/i, (match) => `${match}\n  ${meta}`);
    },
  };
}

export default defineConfig({
  main: {
    build: {
      outDir: 'out/main',
      lib: { entry: resolve(__dirname, 'electron/main/index.mjs') },
      // node-pty 是原生模块，必须保持外置（从 node_modules 加载预编译产物）
      rollupOptions: { external: ['node-pty'], output: { entryFileNames: 'index.mjs', format: 'es' } }
    }
  },
  preload: {
    build: {
      outDir: 'out/preload',
      lib: { entry: resolve(__dirname, 'electron/preload/index.mjs') },
      rollupOptions: { output: { entryFileNames: 'index.cjs', format: 'cjs' } }
    }
  },
  renderer: {
    root: 'src',
    server: {
      // Windows + Node 18+ 默认把 localhost 优先绑定到 IPv6 (::1)，而部分系统/代理环境下
      // Electron 会只连 IPv4 127.0.0.1 导致 ERR_CONNECTION_REFUSED；显式绑定 IPv4 回环。
      host: '127.0.0.1',
      strictPort: true
    },
    build: {
      // 绝对路径：相对 outDir 会以 root(src) 为基准解析到项目外
      outDir: resolve(__dirname, 'out/renderer'),
      emptyOutDir: true,
      rollupOptions: { input: { index: resolve(__dirname, 'src/index.html') } }
    },
    plugins: [vue(), cspPlugin()]
  }
});
