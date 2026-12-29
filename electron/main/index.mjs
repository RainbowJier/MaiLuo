import { app, BrowserWindow, ipcMain, dialog, safeStorage, screen } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { chmod, unlink, writeFile } from 'node:fs/promises';
import { recordRequirementDelivery } from './requirement-history.mjs';
import { createRollbackService } from './requirement-rollback.mjs';
import { createScheduleStore } from './schedule-store.mjs';
import { analyzeScheduleImport } from './schedule-import.mjs';
import { MAX_IMPORT_TEXT } from '../../shared/schedule-import.mjs';
import { localDay, validDay } from '../../shared/schedule.mjs';
import { readJson, writeJson, flushWrites } from './persist.mjs';
import { detectProjects } from './project.mjs';
import { BLOCKED_CHILD_ENV_KEYS, sanitizeChildEnv } from './child-env.mjs';
import { createLogger } from './logger.mjs';
import { createServerHost } from './server-host.mjs';
import { createServerProfileStore } from './server-profiles.mjs';
import { createServerAiHistoryStore } from './server-ai-history.mjs';
import { createServerAiService } from './server-ai.mjs';
import { createTerminalHost } from './terminal-host.mjs';
import { buildPiTerminalArgs, findPiSessionFile, resolvePiRuntime } from './agent-runtime.mjs';
import { createDaemonBridge } from './daemon-bridge.mjs';
import { inspectDelivery, deliveryDiff, mergeDelivery, describeDelivery } from './task-delivery.mjs';
import { verificationPlan, runCheck, analyzeFailure } from './task-verify.mjs';
import { proposeFix, changeFix } from './task-fix.mjs';
import { createDeliveryGate } from './delivery-gate.mjs';
import { readTaskDiff } from '../../daemon/task-diff.mjs';
import { reviewInput, reviewTaskFile } from './task-review.mjs';
import { createPiCliProvider } from '../../daemon/agent-provider.mjs';
import { indexWorkspace } from '../../daemon/workspace-indexer.mjs';
import { inspectTaskPreflight } from './task-preflight.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const INVALID_FILENAME_RE = /[\x00-\x1f\x7f<>:"/\\|?*]/;
const ALLOWED_DEV_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const RENDERER_FILE = path.join(__dirname, '../renderer/index.html');
const TRUSTED_FILE_URL = pathToFileURL(RENDERER_FILE).href;

let win = null;
let serverHost;
let serverProfiles;
let serverAiHistory;
let serverAi;
let pendingProfileSaves = new Map();
let connectionProjects = new Map();
const pendingProfileWrites = new Set();
let evalWatcher = null;
let daemonBridge = null;
let activeTrustedOrigin = null;

/** 向渲染层主窗口推送 v2 run:event 事件。 */
function emitRunEvent(event) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('run:event', event);
  }
}

/* 单实例锁：默认仅允许运行一个主实例；显式设置 MAILUO_ALLOW_MULTI_INSTANCE=1 时跳过 */
const allowMultiInstance = process.env.MAILUO_ALLOW_MULTI_INSTANCE === '1';
const gotSingleInstanceLock = allowMultiInstance ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

/* 按天轮转的结构化 JSONL 日志：始终落盘到 userData/logs 且永不清空历史，开发期同时镜像到 .verify/renderer.log */
const logger = gotSingleInstanceLock
  ? createLogger({
      dir: path.join(app.getPath('userData'), 'logs'),
      retentionDays: 7,
      mirrorFile: app.isPackaged ? null : path.join(app.getAppPath(), '.verify', 'renderer.log'),
    })
  : null;

function debugLog(line) {
  logger?.line(line);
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
    logger.info('userData migrated', { from: oldDir, to: newDir });
  } catch (e) {
    logger.warn('userData migrate failed', { error: e?.message || String(e) });
  }
}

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
          .catch((e) => logger.warn('capture failed', { error: e?.message || String(e) }));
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
    logger.warn('eval harness unavailable', { error: e?.message || String(e) });
  }
}

function resolveDevRendererUrl() {
  if (app.isPackaged) return null;
  const raw = process.env.ELECTRON_RENDERER_URL || process.env.EVITE_DEV_SERVER_URL;
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    if (!ALLOWED_DEV_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return { url: parsed.href, origin: parsed.origin };
  } catch {
    return null;
  }
}

function isTrustedNavigation(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  try {
    const parsed = new URL(targetUrl);
    if (parsed.username || parsed.password) return false;
    if (activeTrustedOrigin) return parsed.origin === activeTrustedOrigin;
    if (parsed.protocol !== 'file:') return false;
    parsed.hash = '';
    parsed.search = '';
    return process.platform === 'win32'
      ? parsed.href.toLowerCase() === TRUSTED_FILE_URL.toLowerCase()
      : parsed.href === TRUSTED_FILE_URL;
  } catch {
    return false;
  }
}

function installHistoryCloseGuard(window) {
  const wc = window.webContents;
  let listening = false;
  let pending = null;
  let approved = false;
  let quitting = false;
  const beforeQuit = () => { quitting = true; };
  function reset() {
    clearTimeout(pending?.timer);
    pending = null;
    quitting = false;
    listening = false;
  }
  function resumeClose() {
    // Only the immediate retry may bypass the guard, even if beforeunload vetoes it.
    approved = true;
    const resumeQuit = quitting;
    quitting = false;
    try { if (resumeQuit) app.quit(); else window.close(); }
    finally { approved = false; }
  }
  function cancel(detail) {
    clearTimeout(pending?.timer);
    pending = null;
    if (window.isDestroyed()) { quitting = false; return; }
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning', buttons: ['返回', '仍然关闭'], defaultId: 0, cancelId: 0,
      message: '服务器 AI 历史尚未确认保存',
      detail: `${detail || '请检查会话保存状态，解决错误后重试。'}\n\n仍然关闭可能导致未保存的历史丢失。`,
      noLink: true,
    });
    if (choice === 1 && !window.isDestroyed()) resumeClose();
    else quitting = false;
  }
  function subscription(event, enabled) {
    if (event.sender === wc && isTrustedEvent(event)) listening = enabled === true;
  }
  function response(event, id, result) {
    if (!pending || pending.id !== id || event.sender !== wc || !isTrustedEvent(event)) return;
    if (result?.ok !== true) return cancel(typeof result?.error === 'string' ? result.error.slice(0, 300) : '');
    clearTimeout(pending.timer);
    pending = null;
    resumeClose();
  }
  window.on('close', event => {
    if (approved || (!pending && !listening)) return;
    event.preventDefault();
    if (pending) return;
    const id = randomUUID();
    pending = { id, timer: setTimeout(() => cancel('等待保存超过 30 秒，请检查会话状态后重试。'), 30000) };
    try { wc.send('server:ai-history-before-close', id); }
    catch { cancel('无法联系窗口，请检查应用状态后重试。'); }
  });
  app.on('before-quit', beforeQuit);
  ipcMain.on('server:ai-history-close-listening', subscription);
  ipcMain.on('server:ai-history-close-result', response);
  wc.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) reset();
  });
  wc.on('render-process-gone', reset);
  window.once('closed', () => {
    reset();
    app.off('before-quit', beforeQuit);
    ipcMain.off('server:ai-history-close-listening', subscription);
    ipcMain.off('server:ai-history-close-result', response);
  });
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
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  installHistoryCloseGuard(win);
  const wc = win.webContents;
  const sendWindowState = () => {
    if (win && !win.isDestroyed() && !wc.isDestroyed()) wc.send('window:state', { maximized: win.isMaximized() });
  };
  const contents = win.webContents;
  const pendingSaves = new Map();
  const pendingHistoryProjects = new Map();
  let aiService;
  const profilesStore = createServerProfileStore(
    async () => (await readJson('config.json', {})).root,
    {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: text => safeStorage.encryptString(text),
      decrypt: buf => safeStorage.decryptString(buf),
    },
  );
  const sendServerEvent = event => {
    if (!contents.isDestroyed() && !contents.isCrashed()) contents.send('server:event', event);
  };
  const servers = createServerHost(event => {
    if (event?.type === 'connected' && event.id) {
      const historyProject = pendingHistoryProjects.get(event.id);
      pendingHistoryProjects.delete(event.id);
      if (historyProject) serverAiHistory.bindSession(event.id, historyProject);
      const pendingSave = pendingSaves.get(event.id);
      if (pendingSave) {
        pendingSaves.delete(event.id);
        const profileWrite = serverAiHistory.withProjectLock(pendingSave.root, () => profilesStore.saveEncrypted(pendingSave))
          .then(({ profile, profiles }) => {
            sendServerEvent({ id: event.id, type: 'profile-saved', profile, profiles });
          })
          .catch(err => {
            sendServerEvent({
              id: event.id,
              type: 'profile-save-error',
              message: err?.message || '无法将服务器密码保存到当前项目',
            });
          });
        pendingProfileWrites.add(profileWrite);
        profileWrite.finally(() => pendingProfileWrites.delete(profileWrite));
      }
    }
    if (event?.type === 'closed' && event.id) {
      pendingSaves.delete(event.id);
      pendingHistoryProjects.delete(event.id);
      aiService?.disposeServer(event.id);
    }
    sendServerEvent(event);
  }, {
    read: () => readJson('server-known-hosts.json', {}, { strict: true }),
    write: data => writeJson('server-known-hosts.json', data),
  });
  aiService = createServerAiService({
    serverHost: servers,
    providerFactory: () => createPiCliProvider(),
    getModel: async () => {
      const cfg = await readJson('config.json', {});
      const cleanModel = typeof cfg?.model === 'string' ? cfg.model.trim() : '';
      return cleanModel && MODEL_RE.test(cleanModel) ? cleanModel : '';
    },
    notify: event => {
      if (!contents.isDestroyed() && !contents.isCrashed()) contents.send('server:ai-event', event);
    },
  });
  serverHost = servers;
  serverProfiles = profilesStore;
  serverAiHistory = createServerAiHistoryStore({
    getProjectRoot: async () => (await readJson('config.json', {})).root,
    serverHost: servers,
    cryptoAdapter: {
      isAvailable: () => safeStorage.isEncryptionAvailable() &&
        (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
      encrypt: text => safeStorage.encryptString(text),
      decrypt: buf => safeStorage.decryptString(buf),
    },
  });
  serverAi = aiService;
  pendingProfileSaves = pendingSaves;
  connectionProjects = pendingHistoryProjects;
  const disposeServers = () => {
    pendingSaves.clear();
    pendingHistoryProjects.clear();
    aiService.dispose();
    servers.dispose();
  };
  contents.once('destroyed', disposeServers);
  contents.on('render-process-gone', disposeServers);
  contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) disposeServers();
  });
  win.on('maximize', sendWindowState);
  win.on('unmaximize', sendWindowState);
  win.on('closed', () => { win = null; });
  wc.on('console-message', (_e, level, message, line, sourceId) =>
    debugLog(`console(${level}) ${message} @ ${sourceId}:${line}`));
  wc.on('preload-error', (_e, p, err) => logger.error('preload-error', { preload: p, error: err?.stack || String(err) }));
  wc.on('did-fail-load', (_e, code, desc, url) => logger.error('did-fail-load', { code, desc, url }));
  wc.on('render-process-gone', (_e, d) => logger.error('render-process-gone', d));
  wc.on('did-finish-load', () => logger.info('did-finish-load', { url: wc.getURL() }));
  // 禁止打开外部新窗口；仅允许当前开发源或内置本地入口页的导航
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));

  // electron-vite v2 在非打包 dev 模式注入 ELECTRON_RENDERER_URL（仅限本机回环 http）
  const devTarget = resolveDevRendererUrl();
  activeTrustedOrigin = devTarget ? devTarget.origin : null;
  const guardNavigation = (event, targetUrl) => {
    if (!isTrustedNavigation(targetUrl)) {
      logger.warn('blocked navigation', { targetUrl });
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

  if (devTarget) {
    logger.info('loadURL', { url: devTarget.url });
    win.loadURL(devTarget.url);
  } else {
    logger.info('loadFile', { file: '../renderer/index.html' });
    win.loadFile(RENDERER_FILE);
  }
  win.setMenu(null);
  setupDevEvalHarness();
}

/** 统一校验 IPC 来源：仅接受当前主窗口受信任主 Frame 的调用，避免子 Frame 或失效窗口越权触发主进程操作。 */
function isTrustedEvent(event) {
  return (
    !!win &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame &&
    isTrustedNavigation(event.senderFrame?.url)
  );
}
function handleTrusted(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedEvent(event)) throw new Error(`不受信任的 IPC 请求: ${channel}`);
    return handler(event, ...args);
  });
}

/* 可选延迟加载 node-pty：缺失或未编译原生二进制时仍允许应用正常启动，仅在打开内嵌 PTY 终端时给出明确提示。 */
let cachedNodePty = null;
let nodePtyLoadError = null;
let nodePtyLoading = null;

function formatNodePtyError(err) {
  const detail = err?.message ? `（${err.message}）` : '';
  return `内置 PTY 终端组件 (node-pty) 未就绪，无法启动内嵌终端${detail}。请改用外部系统终端，或在项目目录执行 npm run rebuild:pty。`;
}

async function ensureNodePty() {
  if (cachedNodePty) return cachedNodePty;
  if (nodePtyLoading) return nodePtyLoading;
  nodePtyLoading = import('node-pty')
    .then((mod) => {
      const pty = mod?.default || mod;
      if (typeof pty?.spawn !== 'function') {
        throw new Error('node-pty 导出缺少 spawn 接口');
      }
      cachedNodePty = pty;
      nodePtyLoadError = null;
      return pty;
    })
    .catch((err) => {
      nodePtyLoadError = err;
      logger?.warn('node-pty unavailable', { error: err?.message || String(err) });
      return null;
    })
    .finally(() => {
      nodePtyLoading = null;
    });
  return nodePtyLoading;
}

/* 外部系统终端启动辅助（Windows wt.exe / PowerShell、macOS Terminal.app、Linux x-terminal-emulator） */
function spawnDetached(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', ...options });
    } catch (err) {
      reject(err);
      return;
    }
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ pid: child.pid });
    });
  });
}

function quotePosixShell(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function isAuthorizedRepoRoot(targetRoot) {
  const normalizedTarget = normalizePathForCompare(targetRoot);
  const [cfg, sessData] = await Promise.all([
    readJson('config.json', {}),
    readJson('sessions.json', { sessions: [] }),
  ]);
  const allowed = new Set();
  if (typeof cfg?.root === 'string' && cfg.root.trim()) {
    allowed.add(normalizePathForCompare(cfg.root.trim()));
  }
  const sessions = Array.isArray(sessData?.sessions) ? sessData.sessions : [];
  for (const s of sessions) {
    if (typeof s?.projectRoot === 'string' && s.projectRoot.trim()) {
      allowed.add(normalizePathForCompare(s.projectRoot.trim()));
    }
  }
  return allowed.has(normalizedTarget);
}

async function openExternalTerminal(payload = {}) {
  const { root, sessionId, model } = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const rawRoot = typeof root === 'string' ? root.trim() : '';
  if (
    !rawRoot ||
    CTRL_CHAR_RE.test(rawRoot) ||
    !path.isAbsolute(rawRoot) ||
    !statSync(rawRoot, { throwIfNoEntry: false })?.isDirectory()
  ) {
    return { ok: false, error: `项目根目录无效：${JSON.stringify(root)}` };
  }
  const rawSessionId = sessionId === undefined || sessionId === null
    ? ''
    : (typeof sessionId === 'string' ? sessionId.trim() : null);
  if (rawSessionId === null || (rawSessionId && !UUID_RE.test(rawSessionId))) {
    return { ok: false, error: '会话 ID 无效' };
  }
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && !MODEL_RE.test(cleanModel)) {
    return { ok: false, error: '无效的模型' };
  }

  let piRuntime;
  try {
    piRuntime = resolvePiRuntime();
  } catch (e) {
    return { ok: false, error: e?.message || '未找到 pi 程序' };
  }
  if (typeof piRuntime.command !== 'string' || !piRuntime.command || CTRL_CHAR_RE.test(piRuntime.command)) {
    return { ok: false, error: '无效的 pi 程序路径' };
  }

  const piArgs = [...piRuntime.prefix, ...buildPiTerminalArgs(rawSessionId, cleanModel)];
  const piCommand = [piRuntime.command, ...piArgs];
  let mode = 'bare';
  if (rawSessionId) mode = findPiSessionFile(rawRoot, rawSessionId) ? 'resume' : 'new';
  const cleanEnv = sanitizeChildEnv();

  function launched(terminal) {
    const details = { terminal, mode, sessionId: rawSessionId || null };
    logger.info('external terminal launched', details);
    return { ok: true, ...details };
  }

  try {
    if (process.platform === 'win32') {
      // Windows Terminal (wt.exe) 优先；分号在 wt 命令行中有特殊语义，遇分号或未安装 wt 时回退 PowerShell。
      if (!rawRoot.includes(';') && !piCommand.some(part => part.includes(';'))) {
        try {
          await spawnDetached('wt.exe', ['-d', rawRoot, '--', ...piCommand], {
            cwd: rawRoot,
            env: cleanEnv,
            windowsHide: false,
          });
          return launched('wt.exe');
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            logger.warn('wt.exe launch failed, falling back to powershell', { error: err?.message || String(err) });
          }
        }
      }
      // 通过环境变量传递路径与参数，PowerShell 脚本正文零插值，避免任何脚本/引号注入风险。
      const psEnv = {
        ...cleanEnv,
        MAILUO_EXT_CWD: rawRoot,
        MAILUO_EXT_EXE: piRuntime.command,
        MAILUO_EXT_ARGS: JSON.stringify(piArgs),
      };
      const innerCmd = '$piArgs = @(ConvertFrom-Json $env:MAILUO_EXT_ARGS); & $env:MAILUO_EXT_EXE @piArgs';
      const encodedInner = Buffer.from(innerCmd, 'utf16le').toString('base64');
      const launcherCmd = `Start-Process -FilePath 'powershell.exe' -WorkingDirectory $env:MAILUO_EXT_CWD -ArgumentList '-NoExit','-EncodedCommand','${encodedInner}'`;
      const encodedLauncher = Buffer.from(launcherCmd, 'utf16le').toString('base64');
      await spawnDetached('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedLauncher], {
        cwd: rawRoot,
        env: psEnv,
        windowsHide: true,
      });
      return launched('powershell.exe');
    }

    if (process.platform === 'darwin') {
      // 写入临时 0700 .command 脚本经由 /bin/sh 执行（运行首行自清理），绕过用户登录 shell（如 fish）的转义差异与 TTY 注入风险。
      const scriptPath = path.join(os.tmpdir(), `mailuo-term-${randomUUID()}.command`);
      const scriptContent = [
        '#!/bin/sh',
        'rm -f -- "$0"',
        `unset ${BLOCKED_CHILD_ENV_KEYS.join(' ')}`,
        `cd ${quotePosixShell(rawRoot)} || exit 1`,
        `exec ${piCommand.map(quotePosixShell).join(' ')}`,
        '',
      ].join('\n');
      await writeFile(scriptPath, scriptContent, { encoding: 'utf8', mode: 0o700, flag: 'wx' });
      await chmod(scriptPath, 0o700);
      try {
        await spawnDetached('open', ['-a', 'Terminal', scriptPath], { env: cleanEnv });
      } catch (err) {
        await unlink(scriptPath).catch(() => {});
        throw err;
      }
      return launched('Terminal.app');
    }

    const linuxCandidates = [
      ['x-terminal-emulator', ['-e', ...piCommand]],
      ['gnome-terminal', ['--', ...piCommand]],
      ['konsole', ['-e', ...piCommand]],
      ['xterm', ['-e', ...piCommand]],
    ];
    let lastErr = null;
    for (const [bin, args] of linuxCandidates) {
      try {
        await spawnDetached(bin, args, { cwd: rawRoot, env: cleanEnv });
        return launched(bin);
      } catch (err) {
        lastErr = err;
        if (err?.code !== 'ENOENT') break;
      }
    }
    throw lastErr || new Error('未找到可用的系统终端（x-terminal-emulator）');
  } catch (e) {
    logger.error('external terminal launch failed', { error: e?.message || String(e), sessionId: rawSessionId || null });
    return { ok: false, error: e?.message || '无法启动外部系统终端' };
  }
}

if (gotSingleInstanceLock) {
  logger.info('app starting', { version: app.getVersion(), packaged: app.isPackaged });
  migrateOldUserData();

  app.on('second-instance', () => {
    logger.info('second-instance activated existing window');
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });

  /* 原生终端：PTY 里跑本机 pi TUI，pi 的会话 jsonl 用于分析结果提取。 */
  let history;
  handleTrusted('server:profiles-list', (_event, root) => serverProfiles.list(root));
  handleTrusted('server:profiles-rename', (_event, payload) => serverProfiles.rename(payload));
  handleTrusted('server:profiles-delete', (_event, payload) => serverProfiles.remove(payload));
  handleTrusted('server:connect', async (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const { root, profileId, saveToProject, requestId } = p;
    let name = typeof p.name === 'string' ? p.name : undefined;
    let host = p.host;
    let port = p.port ?? 22;
    let username = p.username;
    let password = p.password;
    let resolvedProfileId = null;
    if (profileId && (typeof password !== 'string' || !password)) {
      const creds = await serverProfiles.resolveCredentials({ root, profileId });
      resolvedProfileId = creds.id;
      if (name === undefined) name = creds.name;
      host = creds.host;
      port = creds.port;
      username = creds.username;
      password = creds.password;
    } else if (profileId) {
      resolvedProfileId = profileId;
    }
    let pendingSave = null;
    // Capture the current project before the SSH handshake; the renderer cannot choose
    // a different project's history by changing its request after connecting.
    const historyProject = await serverAiHistory.captureProject();
    if (saveToProject) {
      const hasNewPassword = typeof p.password === 'string' && p.password.length > 0;
      if (hasNewPassword) {
        const passwordEnc = serverProfiles.encryptPassword(password);
        pendingSave = { root, profileId: resolvedProfileId, name, host, port, username, passwordEnc };
      } else if (resolvedProfileId) {
        pendingSave = { root, profileId: resolvedProfileId, name, host, port, username, passwordEnc: null };
      } else {
        throw new Error('请填写密码后再保存到项目');
      }
    }
    try {
      const result = await serverHost.connect({ host, port, username, password, requestId });
      if (result?.id && historyProject) connectionProjects.set(result.id, historyProject);
      if (pendingSave && result?.id) {
        pendingProfileSaves.set(result.id, pendingSave);
      }
      return result;
    } finally {
      password = undefined;
    }
  });
  for (const action of ['confirm', 'cancel', 'write', 'resize', 'disconnect']) {
    handleTrusted(`server:${action}`, (_event, payload) => serverHost[action](payload));
  }
  handleTrusted('server:ai-history-load', (_event, payload) => serverAiHistory.load(payload));
  handleTrusted('server:ai-history-save', (_event, payload) => serverAiHistory.save(payload));
  handleTrusted('server:ai-plan', (_event, payload) => serverAi.plan(payload));
  handleTrusted('server:ai-plan-cancel', (_event, requestId) => serverAi.cancelPlan(requestId));
  handleTrusted('server:ai-plan-discard', (_event, planId) => serverAi.discardPlan(planId));
  handleTrusted('server:ai-run', (_event, payload) => serverAi.run(payload));
  handleTrusted('server:ai-confirm-step', (_event, payload) => serverAi.confirmStep(payload));
  handleTrusted('server:ai-stop', (_event, serverId) => serverAi.stop(serverId));
  const terminalHost = createTerminalHost({
    notify: (event) => {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send('terminal:event', event);
    },
    spawnPty: (file, args, options) => {
      if (!cachedNodePty) throw new Error(formatNodePtyError(nodePtyLoadError));
      return cachedNodePty.spawn(file, args, options);
    },
    debug: (line) => logger.debug(line)
  });
  for (const action of ['start', 'write', 'resize', 'stop', 'analyze', 'cancel', 'inject']) {
    handleTrusted(`terminal:${action}`, async (_event, data) => {
      try {
        if (history?.locked && ['analyze','inject','write'].includes(action)) return {ok:false,error:'正在回滚需求'};
        if (action === 'start') {
          const pty = await ensureNodePty();
          if (!pty) return { ok: false, error: formatNodePtyError(nodePtyLoadError) };
        }
        return terminalHost[action](data || {});
      } catch (e) {
        return { ok: false, error: e.message };
      }
    });
  }
  handleTrusted('terminal:openExternal', async (_event, payload) => openExternalTerminal(payload || {}));

  const schedule = createScheduleStore(async () => (await readJson('config.json', {})).root);
  let workspaceClosing = false;
  app.on('will-quit', (event) => {
    if (workspaceClosing) return;
    event.preventDefault();
    workspaceClosing = true;
    try { evalWatcher?.close(); } catch {}
    evalWatcher = null;
    serverAi?.dispose();
    serverHost?.dispose();
    terminalHost.dispose();
    const disposeBridge = () => {
      try {
        return Promise.resolve(daemonBridge?.dispose?.());
      } catch (err) {
        return Promise.reject(err);
      }
    };
    let disposeTimer = null;
    const disposeWithTimeout = Promise.race([
      disposeBridge(),
      new Promise((resolve) => {
        disposeTimer = setTimeout(resolve, 1500);
        disposeTimer.unref?.();
      }),
    ]).finally(() => {
      if (disposeTimer) clearTimeout(disposeTimer);
    });
    // 所有窗口关闭并完成 beforeunload 同步入队写入后，等待在途原子落盘与桥接释放完成再退出
    Promise.allSettled([flushWrites(2000), schedule.flush(), serverProfiles?.flush?.(), serverAiHistory?.flush?.(), ...pendingProfileWrites, disposeWithTimeout]).finally(() => app.quit());
  });

  /* ---------------- IPC ---------------- */

  handleTrusted('dialog:selectFolder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });

  handleTrusted('project:detect', async (_e, root) => {
    const detected = await detectProjects(root);
    if (!root || typeof root !== 'string') return detected;
    try {
      const idx = await indexWorkspace(root);
      return {
        ...detected,
        frontend: detected.frontend || idx?.frontend || '',
        backend: detected.backend || idx?.backend || '',
        stacks: Array.isArray(idx?.stacks) ? idx.stacks : [],
        modules: Array.isArray(idx?.modules) ? idx.modules : [],
      };
    } catch (e) {
      logger.warn('project:detect workspace enrichment failed', { error: e?.message || String(e) });
      return detected;
    }
  });

  handleTrusted('config:get', async () => {
    const c = await readJson('config.json', {});
    return { root: '', frontend: '', backend: '', ...c };
  });
  handleTrusted('config:save', async (_e, cfg) => { await writeJson('config.json', cfg); return true; });

  handleTrusted('run:preflight', async (_e, payload = {}) => {
    if (typeof payload.cwd !== 'string' || !path.isAbsolute(payload.cwd) || !(await isAuthorizedRepoRoot(payload.cwd))) {
      return { ok: false, blockers: ['请选择已配置的 Git 项目根目录'], warnings: [], suggestions: [] };
    }
    try { return await inspectTaskPreflight(payload); }
    catch (error) { return { ok: false, blockers: [error.message], warnings: [], suggestions: [] }; }
  });
  handleTrusted('sessions:load', async () => readJson('sessions.json', { sessions: [], activeId: null }));
  handleTrusted('sessions:save', async (_e, data) => {
    if (!history?.maySave(data)) return false;
    await writeJson('sessions.json', data);
    return true;
  });
  ipcMain.on('sessions:save-sync', (event, data) => {
    if (!isTrustedEvent(event)) { event.returnValue = false; return; }
    if (!history?.maySave(data)) { event.returnValue = false; return; }
    // beforeunload 同步排入主进程写入队列后立即返回，磁盘写入由 will-quit 等待落盘。
    writeJson('sessions.json', data).catch(() => {});
    event.returnValue = true;
  });

  handleTrusted('schedule:request', (_event, action) => schedule(action));
  const scheduleImports = new Map();
  handleTrusted('schedule:ai-import-cancel', (e, id) => {
    const job = scheduleImports.get(e.sender.id);
    if (job?.id === id) job.controller.abort();
  });
  handleTrusted('schedule:ai-import', async (e, p) => {
    const sender = e.sender;
    const key = sender.id;
    if (!UUID_RE.test(p?.requestId) || typeof p?.text !== 'string') {
      return { error: '导入参数无效。' };
    }
    const text = p.text.trim();
    if (!text) return { error: '请输入或粘贴需要导入的排期内容。' };
    if (text.length > MAX_IMPORT_TEXT) {
      return { error: `输入内容不能超过 ${MAX_IMPORT_TEXT.toLocaleString()} 字，请精简后再导入。` };
    }
    if (scheduleImports.has(key)) {
      return { error: '上次 AI 排期分析仍在进行，请稍候或先取消。' };
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 90000);
    scheduleImports.set(key, { id: p.requestId, controller });
    sender.once('destroyed', abort);
    sender.once('did-start-navigation', abort);
    try {
      const board = await schedule({ type: 'load', root: p.root });
      controller.signal.throwIfAborted();
      const cfg = await readJson('config.json', {});
      const cleanModel = typeof cfg?.model === 'string' ? cfg.model.trim() : '';
      const model = cleanModel && MODEL_RE.test(cleanModel) ? cleanModel : '';
      const today = validDay(p.today) ? p.today : localDay();
      const plan = await analyzeScheduleImport(createPiCliProvider(), {
        text,
        board,
        today,
        defaultVersionId: Number.isInteger(p.defaultVersionId) ? p.defaultVersionId : 0,
        versionMode: p.versionMode === 'force' ? 'force' : 'auto',
        currentPeriod: p.currentPeriod && validDay(p.currentPeriod.first) && validDay(p.currentPeriod.last)
          ? { first: p.currentPeriod.first, last: p.currentPeriod.last }
          : null,
        model,
      }, controller.signal);
      return { plan, revision: board.revision };
    } catch (err) {
      if (controller.signal.aborted) return { error: 'AI 分析已取消或超时。' };
      const msg = String(err?.message || '');
      if (/^(请输入|输入内容|未从输入|模型未返回|Pi |AI 分析|未找到 pi|项目|请先选择)/.test(msg)) {
        return { error: msg };
      }
      return { error: '无法完成 AI 排期分析，请检查 Pi 配置后重试。' };
    } finally {
      clearTimeout(timer);
      sender.off('destroyed', abort);
      sender.off('did-start-navigation', abort);
      scheduleImports.delete(key);
    }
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
    const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    if (typeof p.content !== 'string') return { ok: false, error: '参数无效' };
    const candidateName = typeof p.name === 'string' ? path.basename(p.name.trim()) : '';
    const safeName = candidateName && !/^\.+$/.test(candidateName) && !INVALID_FILENAME_RE.test(candidateName)
      ? candidateName
      : 'schema.sql';
    const safeFilters = (Array.isArray(p.filters) ? p.filters : [])
      .filter((f) => f && typeof f === 'object' && Array.isArray(f.extensions))
      .map((f) => ({
        name: String(f.name ?? '文件').slice(0, 100),
        extensions: f.extensions.filter((e) => typeof e === 'string' && /^[a-zA-Z0-9]+$/.test(e)),
      }))
      .filter((f) => f.extensions.length > 0);
    const r = await dialog.showSaveDialog(win, {
      defaultPath: safeName,
      filters: [...safeFilters, { name: '所有文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      await writeFile(r.filePath, p.content, 'utf8');
      return { ok: true, path: r.filePath };
    } catch (e) {
      return { ok: false, error: e?.message || '写入文件失败' };
    }
  });

  /* 诊断日志脱敏导出：弹出系统保存对话框并写入近期脱敏日志包 */
  handleTrusted('app:exportDiagnostics', async (_e, options = {}) => {
    const maxFiles = Number.isInteger(options?.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 3;
    const bundle = logger.exportDiagnostics({ maxFiles });
    if (!bundle.ok) return { ok: false, error: bundle.error || '收集诊断日志失败' };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const r = await dialog.showSaveDialog(win, {
      title: '导出 MaiLuo 诊断日志',
      defaultPath: `mailuo-diagnostics-${stamp}.log`,
      filters: [
        { name: '诊断日志', extensions: ['log', 'txt'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      await writeFile(r.filePath, bundle.content, 'utf8');
      logger.info('diagnostics exported', { files: bundle.files });
      return { ok: true, path: r.filePath, files: bundle.files };
    } catch (e) {
      logger.error('diagnostics export failed', { error: e?.message || String(e) });
      return { ok: false, error: e?.message || '写入诊断文件失败' };
    }
  });

  const deliveryGate = createDeliveryGate();
  handleTrusted('requirement:history', async (_e,p) => {
    if (!history || !['create','list','preview','restore'].includes(p?.action)) return {error:'历史服务不可用。'};
    const release = deliveryGate.acquire('merge');
    if (!release) return {error:'验证、修复或合并正在进行，请稍后再试。'};
    try { return await history.request(p); }
    catch (error) { return {error:error.message || '无法操作历史节点。'}; }
    finally { release(); }
  });
  handleTrusted('task:delivery',async ({sender},p)=>{
    if (!UUID_RE.test(p?.runId)) return {error:'计划编号无效。'};
    async function load() {
      const saved = await readJson('sessions.json',{sessions:[]});
      const session = saved.sessions.find(s=>s.id===p.sessionId);
      if (!session?.projectRoot || !(await isAuthorizedRepoRoot(session.projectRoot))) throw new Error('项目不可用');
      return session;
    }
    try {
      const info = await inspectDelivery(await load(),p.runId);
      const v = info.view;
      if (p.action==='inspect') return v;
      if (p.token!==v.token) return {error:'计划或目标已变化，请刷新预检。'};
      if (p.action==='diff') return await deliveryDiff(info,p.index);
      if (p.action==='describe') return {message:await describeDelivery(createPiCliProvider(),v,AbortSignal.timeout(120000))};
      if (p.action!=='merge' || v.issues.length || typeof p.message!=='string' || !p.message.trim())
        return {error:'暂时无法合并，请检查预检结果。'};
      const release = deliveryGate.acquire('merge');
      if (!release) return {error:'验证或修复正在进行，请完成后重新预检。'};
      try {
        const confirm = await dialog.showMessageBox(BrowserWindow.fromWebContents(sender),{
          type:'warning',buttons:['取消','确认合并'],defaultId:0,cancelId:0,
          message:'将 '+v.files.length+' 个文件的变更合并到本地 '+v.target+'？',
          detail:[info.root,v.branch+' → '+v.target+' @ '+v.head.slice(0,10),p.message,'将创建本地合并提交，不推送远端。'].join('\n'),
        });
        if (confirm.response!==1 || sender.isDestroyed()) return {canceled:true};
        const session = await load();
        await history.request({action:'create',sessionId:session.id,claudeId:session.claudeId,reason:'交付合并前'});
        return await mergeDelivery(await load(),p.runId,v.token,p.message, edge =>
          recordRequirementDelivery({...edge,session,storageDir:app.getPath('userData')}));
      } finally { release(); }
    } catch {
      return {error:p.action==='describe' ? '提交说明生成失败，可直接手写。' : '操作未完成，请检查工作目录、Git 版本和分支状态，再刷新预检。'};
    }
  });
  const checks = new Map();
  handleTrusted('task:verify-cancel',(e,id)=>{
    const job = checks.get(e.sender);
    if (job?.id === id) job.controller.abort();
  });
  handleTrusted('task:verify',async ({sender},p)=>{
    if (!UUID_RE.test(p?.runId) || !UUID_RE.test(p.requestId)) return {error:'验证参数无效。'};
    if (checks.has(sender)) return {error:'上次验证尚未结束。'};
    const release = deliveryGate.acquire('mutation');
    if (!release) return {error:'验证、修复或合并正在进行，请稍后重试。'};
    const controller = new AbortController();
    const abort = () => controller.abort();
    checks.set(sender,{id:p.requestId,controller});
    sender.once('destroyed',abort);
    sender.once('did-start-navigation',abort);
    let timer;
    try {
      const saved = await readJson('sessions.json',{sessions:[]});
      const session = saved.sessions.find(s=>s.id===p.sessionId);
      if (!session?.projectRoot || !(await isAuthorizedRepoRoot(session.projectRoot))) return {error:'项目不可用。'};
      const plan = await verificationPlan(session,p.runId);
      controller.signal.throwIfAborted();
      if (p.action === 'list') return {items:plan.map(({cwd,...item})=>item)};
      const check = plan.find(c=>c.id===p.id && c.dir===p.dir && c.command===p.command);
      if (!check) return {error:'检查项已变化，请刷新验证中心。'};
      if (p.action === 'run') return await runCheck(check,controller.signal);
      if (p.action === 'analyze') {
        const result = session.stages.implement.data.queue.verification?.results?.[check.id];
        if (!result?.log || !['failed','timeout'].includes(result.status)) return {error:'没有失败日志。'};
        timer = setTimeout(abort,120000);
        const analysis = await analyzeFailure(createPiCliProvider(),result.log,controller.signal);
        controller.signal.throwIfAborted();
        return {analysis};
      }
      return {error:'未知操作。'};
    } catch {
      if (controller.signal.aborted) return {status:'canceled',error:'操作已取消或超时。'};
      return {error:p.action==='analyze' ? '日志分析失败，请检查 Pi 配置。' : '请检查计划目录、分支版本与项目配置。'};
    } finally {
      clearTimeout(timer);
      sender.off('destroyed',abort);
      sender.off('did-start-navigation',abort);
      checks.delete(sender);
      release();
    }
  });
  const proposals = new WeakMap();
  handleTrusted('task:fix', async (e,p) => {
    const release = deliveryGate.acquire('mutation');
    if (!release) return {error:'验证、修复或合并正在进行，请稍后重试。'};
    try {
      const proposal = proposals.get(e.sender);
      if (!UUID_RE.test(p?.runId) || !['apply','undo'].includes(p.action)
          || (p.action === 'apply' && (!proposal || proposal.token !== p.token ||
            proposal.runId !== p.runId || proposal.sessionId !== p.sessionId || proposal.fileIndex !== p.fileIndex)))
        return {error:'预览已失效，请重新生成。'};
      proposals.delete(e.sender);
      const saved = await readJson('sessions.json',{sessions:[]});
      const session = saved.sessions.find(s => s.id === p.sessionId);
      if (!session?.projectRoot || !(await isAuthorizedRepoRoot(session.projectRoot))) return {error:'项目不可用。'};
      return await changeFix(session,p,proposal);
    } catch {
      return {error:'无法写入，请检查文件是否已修改或计划目录已变更。'};
    } finally {
      release();
    }
  });
  const reviews = new Map();
  handleTrusted('task:review-cancel', (e, id) => {
    const job = reviews.get(e.sender.id);
    if (job?.id === id) job.controller.abort();
  });
  handleTrusted('task:review', async (e, p) => {
    const sender = e.sender;
    const key = sender.id;
    if (!UUID_RE.test(p?.requestId) || !UUID_RE.test(p?.runId) || !Number.isInteger(p?.fileIndex))
      return { error: '审查参数无效。' };
    if (history?.locked) return {error:'正在回滚需求。'};
    if (reviews.has(key)) return { error:'上次审查仍在结束，请稍后重试。' };
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 120000);
    reviews.set(key, {id:p.requestId,controller});
    sender.once('destroyed', abort);
    sender.once('did-start-navigation', abort);
    try {
      const saved = await readJson('sessions.json', {sessions:[]});
      const session = saved.sessions.find(s => s.id === p.sessionId);
      if (!session?.projectRoot || !(await isAuthorizedRepoRoot(session.projectRoot))) return { error:'项目不可用。' };
      proposals.delete(sender);
      if (Number.isInteger(p.fixIndex)) {
        const proposal = await proposeFix(session,p,createPiCliProvider(),controller.signal);
        controller.signal.throwIfAborted();
        const token = randomUUID();
        proposals.set(sender,{...p,...proposal,token});
        return {preview:proposal.preview,token};
      }
      const { patch } = await readTaskDiff(session, p);
      if (!patch) return { error:'没有可审查的文本差异。' };
      let input;
      try { input = reviewInput(session, p, patch); }
      catch (err) { return {error:err.message}; }
      controller.signal.throwIfAborted();
      return await reviewTaskFile(createPiCliProvider(), input, controller.signal);
    } catch (err) {
      if (controller.signal.aborted) return {error:'审查已取消或超时。'};
      return {error: /^(修复条件|模型未返回|审查意见|审查结果)/.test(err.message) ? err.message : '无法完成审查，请检查任务快照和 Pi 配置。'};
    } finally {
      clearTimeout(timer);
      sender.off('destroyed', abort);
      sender.off('did-start-navigation', abort);
      reviews.delete(key);
    }
  });
  handleTrusted('task:diff', async (_e, p) => {
    try {
      const saved = await readJson('sessions.json', { sessions: [] });
      const session = saved.sessions.find(s => s.id === p?.sessionId);
      if (!session?.projectRoot || !UUID_RE.test(p.runId) || !(await isAuthorizedRepoRoot(session.projectRoot))) {
        return { error: '无法访问该任务的项目目录' };
      }
      return await readTaskDiff(session, p);
    } catch (err) {
      if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { large: true };
      return { error: '无法读取该任务快照，请检查 Git 工作目录是否仍存在。' };
    }
  });

  /* Daemon IPC 在桥接初始化前返回待就绪状态。 */
  const DAEMON_BRIDGE_ROUTES = [
    ['run:start', 'runStart'],
    ['run:cancel', 'runCancel'],
    ['run:list', 'runList'],
    ['run:events', 'runEvents'],
    ['revision:list', 'revisionsList'],
    ['revision:rollback', 'revisionRollback'],
    ['workspace:index', 'workspaceIndex'],
    ['repo:export', 'repoExport'],
    ['daemon:status', 'daemonStatus'],
  ];
  for (const [channel, method] of DAEMON_BRIDGE_ROUTES) {
    handleTrusted(channel, async (_event, payload) => {
      if (history?.locked && ['run:start','revision:rollback','repo:export'].includes(channel)) return {ok:false,error:'正在回滚需求'};
      if (channel === 'run:start' && payload?.recovery && !payload.taskQueue)
        return {ok:false,error:'请从任务队列发起恢复。'};
      if (channel === 'run:start' && payload?.taskQueue) {
        if (payload.stage !== 'implement' || typeof payload.cwd !== 'string' ||
            !path.isAbsolute(payload.cwd) || !(await isAuthorizedRepoRoot(payload.cwd))) {
          return { ok: false, error: '请选择已配置的 Git 项目根目录' };
        }
      }
      if (channel === 'repo:export') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return { ok: false, error: '导出参数无效' };
        }
        const rawRepoRoot = typeof payload.repoRoot === 'string' ? payload.repoRoot.trim() : '';
        if (
          !rawRepoRoot ||
          CTRL_CHAR_RE.test(rawRepoRoot) ||
          !path.isAbsolute(rawRepoRoot) ||
          !statSync(rawRepoRoot, { throwIfNoEntry: false })?.isDirectory()
        ) {
          return { ok: false, error: '导出仓库根目录无效' };
        }
        if (!(await isAuthorizedRepoRoot(rawRepoRoot))) {
          logger.warn('blocked repo:export to unauthorized root', { repoRoot: rawRepoRoot });
          return { ok: false, error: '目标目录未在当前工作区或会话配置中授权' };
        }
      }
      const fn = daemonBridge?.[method];
      if (typeof fn !== 'function') {
        if (channel === 'daemon:status') {
          return { ok: false, ready: false, error: 'Daemon 未就绪' };
        }
        return { ok: false, error: 'Daemon 未就绪' };
      }
      try {
        const effectivePayload = channel === 'repo:export'
          ? { ...payload, repoRoot: path.resolve(payload.repoRoot.trim()) }
          : payload;
        return await fn(effectivePayload);
      } catch (e) {
        logger.error(`daemon ipc ${channel} failed`, { error: e?.message || String(e) });
        return { ok: false, error: e?.message || 'Daemon 调用失败' };
      }
    });
  }

  const { checkHealth: checkPi } = createPiCliProvider({ healthTimeoutMs: 20_000 });
  handleTrusted('claude:check', async () => {
    const { ok, version } = await checkPi();
    return ok ? { ok, version } : { ok };
  });

  /* 窗口控制 */
  handleTrusted('window:minimize', () => { win.minimize(); return true; });
  handleTrusted('window:maximize', () => { win.isMaximized() ? win.unmaximize() : win.maximize(); return true; });
  handleTrusted('window:close', () => { win.close(); return true; });
  handleTrusted('window:isMaximized', () => win.isMaximized());
  handleTrusted('window:toggleDevTools', () => { win.webContents.toggleDevTools(); return true; });

  app.whenReady().then(async () => {
    history = createRollbackService({
      storageDir:app.getPath('userData'),readJson,writeJson,authorize:isAuthorizedRepoRoot,
      async assertIdle() {
        if (reviews.size || checks.size || terminalHost.snapshot()?.analyzing) throw new Error('请等待当前分析、验证或审查结束。');
        const reply = await daemonBridge?.runList({status:['queued','running','canceling']});
        const runs = Array.isArray(reply) ? reply : reply?.runs;
        if (!runs) throw new Error('后台尚未就绪，请稍后再试。');
        if (runs.some(r=>['queued','running','canceling'].includes(r.status))) throw new Error('请等待后台任务结束。');
      },
      async confirm(session,preview) {
        if (!preview.files.length) return true;
        const reply = await dialog.showMessageBox(win,{
          type:'warning',buttons:['取消','恢复文档和代码'],defaultId:0,cancelId:0,
          message:`确认回滚「${session.name}」的 ${preview.files.length} 个代码文件？`,
          detail:`将在本地 ${preview.node.branch} 创建恢复提交，保留现有 Git 历史。不会推送远程。`,
        });
        return reply.response === 1;
      },
    });
    try { await history.recover(); }
    catch (error) {
      dialog.showErrorBox('需要核对上次回滚',error.message);
      app.quit(); return;
    }
    const bridge = createDaemonBridge({
      userDataDir: app.getPath('userData'),
      repoRoot: app.getAppPath(),
      emitRunEvent,
      logger,
    });
    daemonBridge = bridge;
    bridge.init().catch((e) => {
      logger.warn('daemon bridge init failed', { error: e?.message || String(e) });
    });
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
