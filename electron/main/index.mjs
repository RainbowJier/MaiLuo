import { app, BrowserWindow, ipcMain, dialog, screen } from 'electron';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { readJson, writeJson, flushWrites } from './persist.mjs';
import { detectProjects } from './project.mjs';
import { createTerminalHost, resolveClaudeExecutable } from './terminal-host.mjs';
import nodePty from 'node-pty';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win = null;
let evalWatcher = null;

/* 调试日志：开发期落到 .verify/renderer.log；打包后落到 userData/logs，避免写入只读 asar */
const LOG_FILE = app.isPackaged
  ? path.join(app.getPath('userData'), 'logs', 'renderer.log')
  : path.join(app.getAppPath(), '.verify', 'renderer.log');
try { mkdirSync(path.dirname(LOG_FILE), { recursive: true }); writeFileSync(LOG_FILE, ''); } catch {}
function debugLog(line) {
  try { appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`); } catch {}
}

/* 品牌改名后 userData 目录随之变化（%APPDATA%\<appName>），首次启动时迁移旧配置 */
function migrateOldUserData() {
  try {
    const oldDir = path.join(app.getPath('appData'), 'spring-chain-view');
    const newDir = app.getPath('userData');
    if (path.resolve(oldDir) === path.resolve(newDir) || !existsSync(oldDir)) return;
    mkdirSync(newDir, { recursive: true });
    for (const f of ['config.json', 'sessions.json', 'layouts.json']) {
      const src = path.join(oldDir, f);
      const dst = path.join(newDir, f);
      if (existsSync(src) && !existsSync(dst)) copyFileSync(src, dst);
    }
    debugLog(`userData migrated: ${oldDir} -> ${newDir}`);
  } catch (e) {
    debugLog(`userData migrate failed: ${e.message}`);
  }
}
migrateOldUserData();

/** 开发期求值钩子：仅在显式设置 MAILUO_DEV_EVAL=1 且未打包时启用，避免 preview/日常开发无意执行本地脚本。 */
function setupDevEvalHarness() {
  if (app.isPackaged || process.env.MAILUO_DEV_EVAL !== '1' || evalWatcher) return;
  const dir = path.join(app.getAppPath(), '.verify');
  const inFile = path.join(dir, 'eval.js');
  const outFile = path.join(dir, 'eval.out');
  let timer = null;
  try {
    mkdirSync(dir, { recursive: true });
    evalWatcher = watch(dir, (_evt, fn) => {
      if (!win || win.isDestroyed()) return;
      if (fn === 'capture') {
        win.webContents.capturePage()
          .then((img) => { try { writeFileSync(path.join(dir, 'page.png'), img.toPNG()); } catch {} })
          .catch((e) => debugLog(`capture failed: ${e.message}`));
        return;
      }
      if (fn !== 'eval.js') return;
      // fs.watch 会对一次写入触发多次事件，防抖后只执行一次
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!win || win.isDestroyed()) return;
        let code;
        try { code = readFileSync(inFile, 'utf8'); } catch { return; }
        win.webContents.executeJavaScript(code, true).then(
          (v) => { try { writeFileSync(outFile, JSON.stringify({ ok: true, value: v ?? null }, null, 2)); } catch {} },
          (e) => { try { writeFileSync(outFile, JSON.stringify({ ok: false, error: String(e?.stack || e) }, null, 2)); } catch {} }
        );
      }, 120);
    });
  } catch (e) {
    debugLog(`eval harness unavailable: ${e.message}`);
  }
}

function createWindow() {
  // 按主屏可用区域收口，避免高 DPI 缩放下窗口超出屏幕导致面板被裁
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.max(980, Math.min(1500, wa.width - 40));
  const height = Math.max(640, Math.min(950, wa.height - 60));

  win = new BrowserWindow({
    width,
    height,
    minWidth: 980,
    minHeight: 640,
    // 标题与窗口按钮由页面一起绘制，参与同一张主题动画快照。
    // 无边框窗口仍保留系统拖拽、缩放和窗口操作。
    frame: false,
    title: 'MaiLuo',
    backgroundColor: '#FAF9F5',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false   // ESM preload 需要；渲染层仍受 contextIsolation 隔离
    }
  });
  const wc = win.webContents;
  const sendWindowState = () => {
    if (win && !win.isDestroyed() && !wc.isDestroyed()) wc.send('window:state', { maximized: win.isMaximized() });
  };
  win.on('maximize', sendWindowState);
  win.on('unmaximize', sendWindowState);
  win.on('closed', () => { win = null; });
  wc.on('console-message', (_e, level, message, line, sourceId) =>
    debugLog(`console(${level}) ${message} @ ${sourceId}:${line}`));
  wc.on('preload-error', (_e, p, err) => debugLog(`preload-error ${p}: ${err?.stack || err}`));
  wc.on('did-fail-load', (_e, code, desc, url) => debugLog(`did-fail-load ${code} ${desc} ${url}`));
  wc.on('render-process-gone', (_e, d) => debugLog(`render-process-gone ${JSON.stringify(d)}`));
  wc.on('did-finish-load', () => debugLog(`did-finish-load ${wc.getURL()}`));
  // 禁止打开外部新窗口；仅允许当前开发源或内置本地入口页的导航
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));

  // electron-vite v2 在 dev 模式注入 ELECTRON_RENDERER_URL
  const devUrl = process.env.ELECTRON_RENDERER_URL || process.env.EVITE_DEV_SERVER_URL;
  const rendererFile = path.join(__dirname, '../renderer/index.html');
  const trustedOrigin = devUrl ? new URL(devUrl).origin : null;
  const trustedFileUrl = pathToFileURL(rendererFile).href;
  const isTrustedNavigation = (targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.username || parsed.password) return false;
      if (trustedOrigin) return parsed.origin === trustedOrigin;
      if (parsed.protocol !== 'file:') return false;
      parsed.hash = '';
      parsed.search = '';
      return process.platform === 'win32'
        ? parsed.href.toLowerCase() === trustedFileUrl.toLowerCase()
        : parsed.href === trustedFileUrl;
    } catch {
      return false;
    }
  };
  const guardNavigation = (event, targetUrl) => {
    if (!isTrustedNavigation(targetUrl)) {
      debugLog(`blocked navigation to ${targetUrl}`);
      event.preventDefault();
    }
  };
  wc.on('will-navigate', guardNavigation);
  wc.on('will-redirect', guardNavigation);

  // 开发者工具快捷键（自定义标题栏没有系统菜单，默认 F12 / Ctrl+Shift+I 不生效）
  wc.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
      wc.toggleDevTools();
    }
  });

  if (devUrl) {
    debugLog(`loadURL ${devUrl}`);
    win.loadURL(devUrl);
  } else {
    debugLog('loadFile ../renderer/index.html');
    win.loadFile(rendererFile);
  }
  win.setMenu(null);
  setupDevEvalHarness();
}

/** 统一校验 IPC 来源：仅接受当前主窗口主 Frame 的调用，避免子 Frame 或失效窗口越权触发主进程操作。 */
function isTrustedEvent(event) {
  return !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
}
function handleTrusted(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedEvent(event)) throw new Error(`不受信任的 IPC 请求: ${channel}`);
    return handler(event, ...args);
  });
}

/* 原生终端：PTY 里跑本机 claude TUI，会话 jsonl 用于分析结果提取。 */
const terminalHost = createTerminalHost({
  notify: (event) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('terminal:event', event);
  },
  spawnPty: (file, args, options) => nodePty.spawn(file, args, options),
  debug: (line) => debugLog(line)
});
const tickTimer = setInterval(() => terminalHost.tick(), 1000);
tickTimer.unref();
for (const action of ['start', 'write', 'resize', 'stop', 'analyze', 'cancel', 'inject']) {
  handleTrusted(`terminal:${action}`, async (_event, data) => {
    try { return terminalHost[action](data || {}); }
    catch (e) { return { ok: false, error: e.message }; }
  });
}
let workspaceClosing = false;
app.on('will-quit', (event) => {
  if (workspaceClosing) return;
  event.preventDefault();
  workspaceClosing = true;
  clearInterval(tickTimer);
  try { evalWatcher?.close(); } catch {}
  evalWatcher = null;
  terminalHost.dispose();
  // 所有窗口关闭并完成 beforeunload 同步入队写入后，等待在途原子落盘完成再退出
  flushWrites(2000).finally(() => app.quit());
});

/* ---------------- IPC ---------------- */

handleTrusted('dialog:selectFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

handleTrusted('project:detect', async (_e, root) => detectProjects(root));

handleTrusted('config:get', async () => {
  const c = await readJson('config.json', {});
  return { root: '', frontend: '', backend: '', ...c };
});
handleTrusted('config:save', async (_e, cfg) => { await writeJson('config.json', cfg); return true; });

handleTrusted('sessions:load', async () => readJson('sessions.json', { sessions: [], activeId: null }));
handleTrusted('sessions:save', async (_e, data) => { await writeJson('sessions.json', data); return true; });
ipcMain.on('sessions:save-sync', (event, data) => {
  if (!isTrustedEvent(event)) { event.returnValue = false; return; }
  // beforeunload 同步排入主进程写入队列后立即返回，磁盘写入由 will-quit 等待落盘。
  writeJson('sessions.json', data).catch(() => {});
  event.returnValue = true;
});

handleTrusted('layouts:load', async () => readJson('layouts.json', {}));
handleTrusted('layouts:save', async (_e, data) => { await writeJson('layouts.json', data); return true; });
ipcMain.on('layouts:save-sync', (event, data) => {
  if (!isTrustedEvent(event)) { event.returnValue = false; return; }
  writeJson('layouts.json', data).catch(() => {});
  event.returnValue = true;
});

/* 库表设计导出（v1.2 FR-25）：系统保存对话框 + 异步写文件；取消返回 { ok: false, canceled: true } */
handleTrusted('dbd:export', async (_e, payload = {}) => {
  const name = path.basename(String(payload.name || 'export'));
  if (typeof payload.content !== 'string' || !name) return { ok: false, error: '参数无效' };
  const r = await dialog.showSaveDialog(win, {
    defaultPath: name,
    filters: [...(Array.isArray(payload.filters) ? payload.filters : []), { name: '所有文件', extensions: ['*'] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  try {
    await writeFile(r.filePath, payload.content, 'utf8');
    return { ok: true, path: r.filePath };
  } catch (e) {
    return { ok: false, error: e?.message || '写入文件失败' };
  }
});

handleTrusted('claude:check', async () => {
  // 与终端走同一个解析器（原生 claude.exe，不经 shell）：状态栏显示「已检测到」时，
  // 终端就一定能启动；只认 PATH 里的 .cmd 垫片会让两边结论不一致。
  try {
    const exe = resolveClaudeExecutable();
    const stdout = await new Promise((resolve, reject) =>
      execFile(exe, ['--version'], { windowsHide: true, timeout: 20000 }, (err, out) => err ? reject(err) : resolve(String(out))));
    return { ok: true, version: stdout.trim() };
  } catch {
    return { ok: false };
  }
});

/* 窗口控制 */
handleTrusted('window:minimize', () => { win.minimize(); return true; });
handleTrusted('window:maximize', () => { win.isMaximized() ? win.unmaximize() : win.maximize(); return true; });
handleTrusted('window:close', () => { win.close(); return true; });
handleTrusted('window:isMaximized', () => win.isMaximized());
handleTrusted('window:toggleDevTools', () => { win.webContents.toggleDevTools(); return true; });

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
