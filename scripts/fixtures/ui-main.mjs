/**
 * Test-only Electron main process for `scripts/ui-regression.mjs`.
 *
 * This file is NEVER loaded by the production app. It launches the real built
 * renderer (`out/renderer/index.html`) with the real built preload
 * (`out/preload/index.cjs`) and answers every preload IPC channel with an
 * in-memory mock. No `pi` CLI, no real user config, no production main.
 *
 * Control channel: the runner appends JSON commands to
 *   <run-dir>/ipc/rpc-in.ndjson
 * and this process appends JSON responses to
 *   <run-dir>/ipc/rpc-out.ndjson
 * The file transport is deliberate: Electron's stdout is unreliable for GUI
 * subsystem processes on Windows, while file IO is deterministic.
 */
import { app, BrowserWindow, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { createScheduleStore } from '../../electron/main/schedule-store.mjs';
import { createServerProfileStore } from '../../electron/main/server-profiles.mjs';
import { createRollbackService } from '../../electron/main/requirement-rollback.mjs';
import { addDays, localDay, validDay } from '../../shared/schedule.mjs';
import { normalizeScheduleImportPlan } from '../../shared/schedule-import.mjs';
import { createServerAiService } from '../../electron/main/server-ai.mjs';
import { createServerAiHistoryStore } from '../../electron/main/server-ai-history.mjs';
import fs from 'node:fs';
import path from 'node:path';

const RUN_DIR = process.env.MAILUO_UI_RUN_DIR;
const PROJECT_ROOT = process.env.MAILUO_UI_PROJECT_ROOT;
const REPO_ROOT = process.env.MAILUO_UI_REPO_ROOT;
if (!RUN_DIR || !PROJECT_ROOT || !REPO_ROOT) {
  console.error('[ui-fixture] missing MAILUO_UI_RUN_DIR / PROJECT_ROOT / REPO_ROOT');
  process.exit(2);
}

const IPC_DIR = path.join(RUN_DIR, 'ipc');
const MOCK_DIR = path.join(RUN_DIR, 'mock-state');
const SHOT_DIR = path.join(RUN_DIR, 'screenshots');
const RPC_IN = path.join(IPC_DIR, 'rpc-in.ndjson');
const RPC_OUT = path.join(IPC_DIR, 'rpc-out.ndjson');
for (const dir of [IPC_DIR, MOCK_DIR, SHOT_DIR, path.join(RUN_DIR, 'userdata')]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(RPC_IN, '');
fs.writeFileSync(RPC_OUT, '');
const LOG_FILE = path.join(RUN_DIR, 'electron.log');
fs.writeFileSync(LOG_FILE, '');

function log(line) {
  try { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`); } catch { /* ignore */ }
}
function rpcOut(obj) {
  try { fs.appendFileSync(RPC_OUT, `${JSON.stringify({ t: Date.now(), ...obj })}\n`); } catch (e) { log(`rpcOut failed ${e.message}`); }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  try { fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); } catch (e) { log(`writeJson ${file} failed: ${e.message}`); }
}

app.setPath('userData', path.join(RUN_DIR, 'userdata'));
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,HardwareMediaKeyHandling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

/* ------------------------------------------------------------------ */
/* Mock state                                                          */
/* ------------------------------------------------------------------ */

const initial = readJson(path.join(RUN_DIR, 'initial.json'), null);
const state = {
  config: initial?.config || { root: PROJECT_ROOT, frontend: '', backend: '' },
  sessions: initial?.sessions || { sessions: [], activeId: null },
  layouts: initial?.layouts || {},
};
let terminal = null;       // { root, sessionId, cols, rows }
let autoDataTimer = null;
let requestSeq = 0;
let callSeq = 0;
const calls = [];
const pending = [];
const emitted = [];
let win = null;

function sanitize(value) {
  try {
    const text = JSON.stringify(value);
    if (text.length <= 6000) return JSON.parse(text);
    return { truncated: true, preview: text.slice(0, 6000) };
  } catch { return String(value); }
}
function record(channel, payload) {
  const entry = { seq: ++callSeq, t: Date.now(), channel, payload: sanitize(payload) };
  calls.push(entry);
  if (calls.length > 4000) calls.shift();
  return entry;
}
function emitTerminal(event) {
  if (!event || typeof event !== 'object') return;
  emitted.push({ t: Date.now(), ...sanitize(event) });
  if (emitted.length > 800) emitted.shift();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('terminal:event', event);
  }
}
function persistMock() {
  writeJson(path.join(MOCK_DIR, 'config.json'), state.config);
  writeJson(path.join(MOCK_DIR, 'sessions.json'), state.sessions);
  writeJson(path.join(MOCK_DIR, 'layouts.json'), state.layouts);
}
persistMock();

function scheduleAutoData(sessionId) {
  clearTimeout(autoDataTimer);
  autoDataTimer = setTimeout(() => {
    if (!terminal || terminal.sessionId !== sessionId) return;
    record('mock:auto-data', { sessionId });
    emitTerminal({ type: 'data', sessionId, chunk: '\x1b[32mMaiLuo UI mock pi ready\x1b[0m\r\n> ' });
  }, 120);
}

/* ------------------------------------------------------------------ */
/* Preload IPC mock (same channel names as production)                  */
/* ------------------------------------------------------------------ */

ipcMain.handle('dialog:selectFolder', async () => PROJECT_ROOT);
ipcMain.handle('project:detect', async () => ({ frontend: 'src', backend: 'server' }));

ipcMain.handle('config:get', async () => state.config);
ipcMain.handle('config:save', async (_e, cfg) => {
  record('config:save', cfg);
  state.config = cfg || {};
  persistMock();
  return true;
});

let resetting = false;
const historyService = createRollbackService({
  storageDir: MOCK_DIR,
  readJson: async (name, fallback) => readJson(path.join(MOCK_DIR,name),fallback),
  writeJson: async (name, data) => {
    writeJson(path.join(MOCK_DIR,name),data);
    if (name === 'sessions.json') state.sessions = data;
  },
  authorize: async root => root === PROJECT_ROOT && fs.existsSync(path.join(root,'.git')),
  assertIdle: async () => {}, confirm: async () => true,
});
ipcMain.handle('requirement:history', async (_e,p) => {
  if (!fs.existsSync(path.join(PROJECT_ROOT,'.git'))) return {nodes:[]};
  try { return await historyService.request(p); }
  catch (error) { return {error:error.message}; }
});

ipcMain.handle('sessions:load', async () => {
  record('sessions:load', { count: state.sessions?.sessions?.length || 0, activeId: state.sessions?.activeId ?? null });
  return state.sessions;
});
ipcMain.handle('sessions:save', async (_e, data) => {
  if (resetting) return true;
  record('sessions:save', { activeId: data?.activeId ?? null, sessions: data?.sessions || [] });
  state.sessions = data || { sessions: [], activeId: null };
  persistMock();
  return true;
});
ipcMain.on('sessions:save-sync', (event, data) => {
  if (!resetting) {
    record('sessions:save', { activeId: data?.activeId ?? null, sessions: data?.sessions || [] });
    state.sessions = data || { sessions: [], activeId: null };
    persistMock();
  }
  event.returnValue = true;
});

const schedule = createScheduleStore(() => state.config.root);
ipcMain.handle('schedule:request', (_event, action) => schedule(action));

/* 模拟多服务器 SSH 与受控 AI 运维服务：不发起真实网络或模型调用 */
const mockServers = new Map();
const mockKnownHosts = new Map();
const mockPendingProfileSaves = new Map();
const mockPendingHistoryProjects = new Map();
const mockProfilePrefix = Buffer.from('MOCKENC:');
const mockEncryption = {
  isAvailable: () => true,
  encrypt: text => Buffer.concat([mockProfilePrefix, Buffer.from(text, 'utf8').map(b => b ^ 0x5a)]),
  decrypt: buf => {
    if (!buf.subarray(0, mockProfilePrefix.length).equals(mockProfilePrefix)) throw new Error('decrypt failed');
    return buf.subarray(mockProfilePrefix.length).map(b => b ^ 0x5a).toString('utf8');
  },
};
const mockServerProfiles = createServerProfileStore(() => state.config.root, mockEncryption);
const sendServerEvent = event => {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('server:event', event);
};
const mockServerHost = {
  getSession(id) {
    const s = mockServers.get(id);
    return s ? { id, host: s.host, port: s.port, username: s.username, phase: s.phase } : null;
  },
  hasUnconfirmedExec() {
    return false;
  },
  async execCommand(id, command, { signal } = {}) {
    await sleep(60);
    if (signal?.aborted) {
      return { ok: false, command, exitCode: null, signal: null, stdout: '', stderr: '', truncated: false, durationMs: 60, aborted: true, timedOut: false, remoteExitConfirmed: false, error: '操作已停止' };
    }
    const s = mockServers.get(id);
    if (!s || s.phase !== 'ready') throw new Error('服务器尚未连接完成或已断开');
    if (command.includes('df -h')) {
      return { ok: true, command, exitCode: 0, signal: null, stdout: 'Filesystem  Size  Used Avail Use% Mounted on\n/dev/vda1   100G   62G   38G  62% /\ntoken=super-secret-demo-token', stderr: '', truncated: false, durationMs: 42, aborted: false, timedOut: false, remoteExitConfirmed: true };
    }
    return { ok: true, command, exitCode: 0, signal: null, stdout: `[mock:${s.host}] ok: ${command}`, stderr: '', truncated: false, durationMs: 35, aborted: false, timedOut: false, remoteExitConfirmed: true };
  },
};
const mockServerAiHistory = createServerAiHistoryStore({
  getProjectRoot: () => state.config.root,
  serverHost: mockServerHost,
  cryptoAdapter: mockEncryption,
});
ipcMain.handle('server:ai-history-load', (_event, payload) => {
  record('server:ai-history-load', payload);
  return mockServerAiHistory.load(payload);
});
ipcMain.handle('server:ai-history-save', async (_event, payload) => {
  const request = record('server:ai-history-save', payload);
  const result = await mockServerAiHistory.save(payload);
  record('mock:server-ai-history-saved', { requestSeq: request.seq, serverId: payload?.serverId, ...result });
  return result;
});
const mockServerAi = createServerAiService({
  serverHost: mockServerHost,
  providerFactory: () => ({
    async *execute(spec) {
      const slow = spec.userPrompt.includes('跨标签延迟规划');
      const multiSession = spec.userPrompt.includes('多会话延迟归属');
      await sleep(multiSession ? 1200 : slow ? 650 : 80);
      if (spec.userPrompt.includes('以下是远端执行结果')) {
        yield {
          type: 'result',
          isError: false,
          text: JSON.stringify({
            summary: '根分区使用率 62%，整体磁盘空间充足。',
            findings: ['/dev/vda1 已用 62G / 100G', '高危清理步骤已按用户选择处理'],
            nextGoals: ['查看 /var/log 目录占用详情'],
          }),
        };
      } else {
        yield {
          type: 'result',
          isError: false,
          text: JSON.stringify({
            summary: '排查磁盘空间并可选清理临时目录',
            scope: '只读检查磁盘使用率，另含 1 项需二次确认的高危清理步骤。',
            steps: [
              { title: '检查文件系统空间', command: 'df -h', reason: '查看各挂载点占用比例' },
              { title: '清理临时缓存', command: 'rm -rf /tmp/demo-cache', reason: '释放临时目录空间' },
            ],
            warnings: ['包含高危命令，执行到该步骤时会再次暂停等待确认。'],
          }),
        };
      }
    },
  }),
  notify: event => {
    record('mock:server-ai-event', event);
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('server:ai-event', event);
  },
});
ipcMain.handle('server:profiles-list', (_event, root) => mockServerProfiles.list(root));
ipcMain.handle('server:profiles-rename', (_event, payload) => mockServerProfiles.rename(payload));
ipcMain.handle('server:profiles-delete', (_event, payload) => mockServerProfiles.remove(payload));
ipcMain.handle('server:connect', async (_event, payload = {}) => {
  const { root, profileId, saveToProject } = payload;
  const historyProject = await mockServerAiHistory.captureProject();
  let name = typeof payload.name === 'string' ? payload.name : undefined;
  let host = payload.host;
  let port = payload.port || 22;
  let username = payload.username;
  let password = payload.password;
  let resolvedProfileId = null;
  if (profileId && (typeof password !== 'string' || !password)) {
    const creds = await mockServerProfiles.resolveCredentials({ root, profileId });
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
  if (saveToProject) {
    const hasNewPassword = typeof payload.password === 'string' && payload.password.length > 0;
    if (hasNewPassword) {
      pendingSave = {
        root,
        profileId: resolvedProfileId,
        name,
        host,
        port,
        username,
        passwordEnc: mockServerProfiles.encryptPassword(password),
      };
    } else if (resolvedProfileId) {
      pendingSave = {
        root,
        profileId: resolvedProfileId,
        name,
        host,
        port,
        username,
        passwordEnc: null,
      };
    } else {
      throw new Error('请填写密码后再保存到项目');
    }
  }
  record('server:connect', { host, port, username, usedProfile: !!resolvedProfileId, saveToProject: !!saveToProject });
  await sleep(60);
  const id = randomUUID();
  const key = `${host}:${port}`;
  const fp = host === '192.0.2.11' ? 'SHA256:DEMOChangedHostKeyFingerprint0002' : 'SHA256:DEMOInitialHostKeyFingerprint0001';
  const previousFingerprint = host === '192.0.2.11' ? 'SHA256:DEMOOldTrustedHostKeyFingerprint0000' : (mockKnownHosts.get(key) || null);
  mockServers.set(id, { id, host, port, username, phase: 'waiting', key, fp });
  if (historyProject) mockPendingHistoryProjects.set(id, historyProject);
  if (pendingSave) mockPendingProfileSaves.set(id, pendingSave);
  return { id, fingerprint: fp, previousFingerprint, changed: previousFingerprint !== null && previousFingerprint !== fp };
});
ipcMain.handle('server:confirm', async (_event, payload = {}) => {
  record('server:confirm', payload);
  const s = mockServers.get(payload.id);
  if (!s) throw new Error('SSH 会话不存在');
  if (!payload.accept) {
    mockPendingProfileSaves.delete(payload.id);
    mockPendingHistoryProjects.delete(payload.id);
    mockServers.delete(payload.id);
    sendServerEvent({ id: payload.id, type: 'closed' });
    return;
  }
  mockKnownHosts.set(s.key, s.fp);
  s.phase = 'ready';
  setTimeout(() => {
    if (!mockServers.has(s.id)) return;
    const historyProject = mockPendingHistoryProjects.get(s.id);
    mockPendingHistoryProjects.delete(s.id);
    if (historyProject) mockServerAiHistory.bindSession(s.id, historyProject);
    const pendingSave = mockPendingProfileSaves.get(s.id);
    if (pendingSave) {
      mockPendingProfileSaves.delete(s.id);
      mockServerAiHistory.withProjectLock(pendingSave.root, () => mockServerProfiles.saveEncrypted(pendingSave))
        .then(({ profile, profiles }) => {
          sendServerEvent({ id: s.id, type: 'profile-saved', profile, profiles });
        })
        .catch(err => {
          sendServerEvent({ id: s.id, type: 'profile-save-error', message: err?.message || '保存失败' });
        });
    }
    sendServerEvent({ id: s.id, type: 'connected' });
    sendServerEvent({ id: s.id, type: 'data', data: `Welcome to ${s.host} (mock SSH)\r\n${s.username}@${s.host}:~$ ` });
  }, 40);
});
ipcMain.handle('server:cancel', (_event, requestId) => { record('server:cancel', requestId); });
ipcMain.handle('server:write', (_event, payload = {}) => {
  record('server:write', payload);
  const s = mockServers.get(payload.id);
  if (s?.phase === 'ready' && payload.data) sendServerEvent({ id: payload.id, type: 'data', data: payload.data });
});
ipcMain.handle('server:resize', (_event, payload = {}) => { record('server:resize', payload); });
ipcMain.handle('server:disconnect', (_event, id) => {
  record('server:disconnect', id);
  mockPendingProfileSaves.delete(id);
  mockPendingHistoryProjects.delete(id);
  mockServerAi.disposeServer(id);
  if (mockServers.delete(id)) sendServerEvent({ id, type: 'closed' });
});
ipcMain.handle('server:ai-plan', async (_event, payload) => {
  record('server:ai-plan', payload);
  const result = await mockServerAi.plan(payload);
  record('mock:server-ai-plan-complete', { requestId: payload?.requestId });
  return result;
});
ipcMain.handle('server:ai-plan-cancel', (_event, requestId) => mockServerAi.cancelPlan(requestId));
ipcMain.handle('server:ai-plan-discard', (_event, planId) => mockServerAi.discardPlan(planId));
ipcMain.handle('server:ai-run', (_event, payload) => { record('server:ai-run', payload); return mockServerAi.run(payload); });
ipcMain.handle('server:ai-confirm-step', (_event, payload) => mockServerAi.confirmStep(payload));
ipcMain.handle('server:ai-stop', (_event, serverId) => mockServerAi.stop(serverId));
ipcMain.handle('schedule:ai-import-cancel', (_event, id) => record('schedule:ai-import-cancel', id));
ipcMain.handle('schedule:ai-import', async (_event, payload = {}) => {
  record('schedule:ai-import', payload);
  await sleep(180);
  const text = String(payload.text || '').trim();
  if (!text) return { error: '请输入或粘贴需要导入的排期内容。' };
  const board = await schedule({ type: 'load', root: payload.root });
  const today = validDay(payload.today) ? payload.today : localDay();
  const activeVersions = board.versions.filter(v => !v.archived);
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const rawVersions = [];
  const rawTasks = [];
  let currentVersion = '';
  for (const line of lines) {
    const verMatch = line.match(/^(?:版本|里程碑|#+\s*)[:：]?\s*([^\s（(：:]+)(?:.*?(?:交付|截止)[日期：:\s]*(\d{4}-\d{2}-\d{2}))?/);
    if (verMatch && !/^[-*\d]/.test(line)) {
      currentVersion = verMatch[1].trim();
      if (verMatch[2]) rawVersions.push({ name: currentVersion, due: verMatch[2] });
      continue;
    }
    const clean = line.replace(/^[-*•\d.)、\s]+/, '').trim();
    if (!clean) continue;
    let versionName = currentVersion;
    const inlineVer = clean.match(/^\[([^\]]+)\]\s*(.+)$/) || clean.match(/^【([^】]+)】\s*(.+)$/);
    let body = clean;
    if (inlineVer) {
      versionName = inlineVer[1].trim();
      body = inlineVer[2].trim();
    } else if (!versionName) {
      const matched = activeVersions.find(v => clean.includes(v.name));
      if (matched) versionName = matched.name;
    }
    const status = /已完成|done/i.test(body) ? 'done' : /延期|late/i.test(body) ? 'late' : /进行中|doing|\d+%/i.test(body) ? 'doing' : 'todo';
    const pctMatch = body.match(/(\d{1,3})\s*%/);
    const progress = status === 'done' ? 100 : pctMatch ? Number(pctMatch[1]) : (status === 'doing' ? 50 : 0);
    const daysMatch = body.match(/(\d+)\s*天/);
    const span = daysMatch ? Math.max(1, Math.min(14, Number(daysMatch[1]))) : 2;
    const offset = rawTasks.length;
    const start = addDays(today, offset);
    const end = addDays(start, span - 1);
    const name = body.replace(/[（(][^）)]*[）)]/g, '').replace(/\d+\s*天/g, '').replace(/\d{1,3}\s*%/g, '').trim() || body.slice(0, 40);
    rawTasks.push({ name, versionName, start, end, status, progress, note: `AI 解析自：${clean}` });
  }
  const plan = normalizeScheduleImportPlan({
    summary: `识别出 ${rawTasks.length} 项排期任务`,
    versions: rawVersions,
    tasks: rawTasks,
    warnings: [],
  }, board, {
    today,
    defaultVersionId: Number.isInteger(payload.defaultVersionId) ? payload.defaultVersionId : 0,
    versionMode: payload.versionMode === 'force' ? 'force' : 'auto',
  });
  return { plan, revision: board.revision };
});
ipcMain.handle('layouts:load', async () => state.layouts);
ipcMain.handle('layouts:save', async (_e, data) => {
  if (resetting) return true;
  record('layouts:save', data);
  state.layouts = data || {};
  persistMock();
  return true;
});
ipcMain.on('layouts:save-sync', (event, data) => {
  if (!resetting) {
    record('layouts:save', data);
    state.layouts = data || {};
    persistMock();
  }
  event.returnValue = true;
});

ipcMain.handle('claude:check', async () => ({ ok: true, version: 'mock-pi 0.0.0' }));

function currentTerminalRequest() {
  return pending.find((request) => !request.done && request.sessionId === terminal?.sessionId);
}
function cancelTerminalRequest(error) {
  const request = currentTerminalRequest();
  if (!request) return;
  request.cancelled = true;
  request.done = true;
  emitTerminal({
    type: request.kind === 'inject' ? 'discussion' : 'analysis',
    stage: request.stage || 'discuss', sessionId: request.sessionId, requestId: request.requestId,
    canceled: true, error,
  });
}
function requestError(payload) {
  if (!terminal) return '终端未启动';
  if (payload.sessionId && payload.sessionId !== terminal.sessionId)
    return '终端会话与当前需求不一致，请重试';
  if (currentTerminalRequest()) return '当前会话已有任务在进行';
  return '';
}

ipcMain.handle('terminal:start', async (_e, payload = {}) => {
  record('terminal:start', payload);
  if (terminal?.root === payload.root && terminal?.sessionId === payload.sessionId) {
    const request = currentTerminalRequest();
    const busy = request ? {
      requestId: request.requestId,
      kind: request.kind === 'inject' ? 'discussion' : 'analysis',
      stage: request.stage || 'discuss',
    } : null;
    return { ok: true, restarted: false, busy };
  }
  cancelTerminalRequest('终端已切换或关闭，本次任务中止');
  terminal = { root: payload.root, sessionId: payload.sessionId, cols: payload.cols, rows: payload.rows };
  scheduleAutoData(payload.sessionId);
  return { ok: true, restarted: true, busy: null };
});
ipcMain.handle('terminal:write', async (_e, { data } = {}) => {
  record('terminal:write', { data: String(data ?? '').slice(0, 500) });
  return { ok: true };
});
ipcMain.handle('terminal:resize', async (_e, { cols, rows } = {}) => {
  record('terminal:resize', { cols, rows });
  if (terminal) { terminal.cols = cols; terminal.rows = rows; }
  return { ok: true };
});
ipcMain.handle('terminal:stop', async () => {
  record('terminal:stop', {});
  clearTimeout(autoDataTimer);
  const sessionId = terminal?.sessionId;
  cancelTerminalRequest('终端已切换或关闭，本次任务中止');
  terminal = null;
  if (sessionId) setTimeout(() => emitTerminal({ type: 'exit', sessionId, exitCode: 0 }), 0);
  return { ok: true };
});
ipcMain.handle('terminal:analyze', async (_e, payload = {}) => {
  const requestIdProvided = Object.prototype.hasOwnProperty.call(payload, 'requestId') && !!payload.requestId;
  const requestId = payload.requestId || `mock-req-${++requestSeq}`;
  record('terminal:analyze', { ...payload, requestId, requestIdProvided });
  const error = requestError(payload);
  if (error) return { ok: false, error };
  pending.push({ kind: 'analyze', requestId, requestIdProvided, sessionId: payload.sessionId, stage: payload.stage, payload, at: Date.now() });
  return { ok: true, requestId };
});
ipcMain.handle('terminal:inject', async (_e, payload = {}) => {
  const requestIdProvided = Object.prototype.hasOwnProperty.call(payload, 'requestId') && !!payload.requestId;
  const requestId = payload.requestId || `mock-req-${++requestSeq}`;
  record('terminal:inject', { ...payload, requestId, requestIdProvided });
  const error = requestError(payload);
  if (error) return { ok: false, error };
  pending.push({ kind: 'inject', requestId, requestIdProvided, sessionId: payload.sessionId, stage: payload.stage || null, payload, at: Date.now() });
  return { ok: true, requestId };
});
ipcMain.handle('terminal:cancel', async (_e, payload = {}) => {
  record('terminal:cancel', payload);
  if (payload.sessionId && payload.sessionId !== terminal?.sessionId)
    return { ok: false, error: '终端会话不一致' };
  const p = pending.find((request) => !request.done && request.sessionId === terminal?.sessionId &&
    (!payload.requestId || request.requestId === payload.requestId));
  if (!p) return { ok: false, error: '该请求已结束或已被替换' };
  p.cancelled = true;
  p.done = true;
  emitTerminal({
    type: p.kind === 'inject' ? 'discussion' : 'analysis',
    stage: p.stage || 'discuss', sessionId: p.sessionId, requestId: p.requestId,
    canceled: true, error: '本次任务已取消',
  });
  return { ok: true };
});

ipcMain.handle('dbd:export', async (_e, payload = {}) => {
  record('dbd:export', payload);
  const p = payload && typeof payload === 'object' ? payload : {};
  const name = path.basename(String(p.name || 'export.sql').trim()) || 'export.sql';
  return { ok: true, filePath: path.join(RUN_DIR, name) };
});

// v2 IPC 通道安全 mock：确保在沙箱回归夹具中渲染层调用新通道不会触发未注册 IPC 错误。
ipcMain.handle('terminal:openExternal', async (_e, payload = {}) => {
  record('terminal:openExternal', payload);
  return { ok: true, terminal: 'mock', sessionId: payload?.sessionId || null };
});
ipcMain.handle('app:exportDiagnostics', async (_e, payload = {}) => {
  record('app:exportDiagnostics', payload);
  return { ok: true, path: path.join(RUN_DIR, 'diagnostics.log'), files: [] };
});
ipcMain.handle('daemon:status', async () => {
  record('daemon:status', {});
  return { ok: false, ready: false, error: 'Daemon 未就绪' };
});
ipcMain.handle('workspace:index', async (_e, root) => {
  record('workspace:index', { root });
  return {
    root: PROJECT_ROOT,
    stacks: ['vue'],
    frontend: 'src',
    backend: 'server',
    modules: [],
    gitHead: null,
    existingSchema: { tables: [], sources: [], sourcesCount: 0 },
    apiRoutes: [],
    indexedAt: new Date().toISOString(),
  };
});
ipcMain.handle('repo:export', async (_e, payload = {}) => {
  record('repo:export', payload);
  const slug = payload?.slug || 'req';
  return {
    dir: path.join(PROJECT_ROOT, '.mailuo', 'reqs', slug),
    slug,
    files: ['spec.json', 'spec.md'],
    hashes: {},
  };
});
ipcMain.handle('revision:list', async (_e, payload = {}) => {
  record('revision:list', payload);
  return [];
});
ipcMain.handle('revision:rollback', async (_e, payload = {}) => {
  record('revision:rollback', payload);
  return { ok: false, error: 'Daemon 未就绪' };
});
let preflightFixture = null;
ipcMain.handle('run:preflight', async (_e, payload = {}) => {
  record('run:preflight', payload);
  return preflightFixture || { ok: true, blockers: [], warnings: [], suggestions: [], base: '0123456789012345678901234567890123456789' };
});
ipcMain.handle('run:start', async (_e, payload = {}) => {
  preflightFixture = null;
  record('run:start', payload);
  if (payload.taskQueue) {
    win.webContents.send('run:event', { stage: 'implement', runId: payload.runId, taskQueue: true, type: 'run:started', seq: 1 });
    return { ok: true, runId: payload.runId };
  }
  return { ok: false, error: 'Daemon 未就绪' };
});
ipcMain.handle('run:cancel', async (_e, payload = {}) => {
  record('run:cancel', payload);
  return { ok: true, runId: payload?.runId || null, status: 'canceled' };
});
ipcMain.handle('run:list', async (_e, payload = {}) => {
  record('run:list', payload);
  return [];
});
ipcMain.handle('task:delivery',(_e,p)=>{
  if (p.action==='diff') return {patch:'@@ -1 +1,2 @@\n id BIGINT,\n+dept_id BIGINT NULL'};
  if (p.action==='describe') return {message:'feat: 新增部门表和用户部门关联'};
  if (p.action==='merge') throw new Error('blocked merge');
  return {summary:'部门管理与权限归属',target:'main',head:'12ab34cdef',branch:'mailuo/plan-test',token:'preview',
    stats:{total:5,done:4,checks:2,passed:1,accepted:1,criteria:5,pending:0},
    issues:['请确认任务蓝图并完成全部任务。','请在验证中心完成剩余人工验收。','请在验证中心运行并通过全部已识别的检查。'],
    files:[{kind:'M',key:'backend/sql/schema.sql'},{kind:'A',key:'backend/src/DeptService.java'}],conflicts:[]};
});
ipcMain.handle('task:verify-cancel',()=>{});
ipcMain.handle('task:verify',async (_e,p)=>{
  if (p.action==='list') return {items:[
    {id:'build',dir:'frontend',label:'前端构建',command:'npm run build'},
    {id:'maven',dir:'backend',label:'后端测试',command:'mvn -B test'},
  ]};
  if (p.action==='analyze') return {analysis:'检查部门筛选条件，补充子部门的查询范围后重新运行测试。'};
  await sleep(450);
  return p.id==='build' ? {status:'passed',code:0,log:'Build complete',ms:2200}
    : {status:'failed',code:1,log:'DepartmentTest.includesChildren: expected 3 users, got 1',ms:4320};
});
ipcMain.handle('task:fix', (_e,p) => ({fix:p.action === 'undo' ? null : mockFix}));
const mockFix = {line:15,before:'  dept_id BIGINT NULL',after:'  dept_id BIGINT DEFAULT NULL',title:'明确未分配部门的默认值'};
ipcMain.handle('task:review-cancel', (_e, id) => record('task:review-cancel', id));
ipcMain.handle('task:review', async (_e, payload) => {
  record('task:review', payload);
  await sleep(550);
  if (payload.fixIndex === 0) return {preview:mockFix,token:'preview'};
  return { at: Date.now(), findings:[{
    side:'new', line:15, kind:'check', title:'确认未分配部门的用户如何处理',
    quote:'用户归属部门', docLine:3, reason:'dept_id 允许为空，当前差异未展示历史用户的归属规则。',
    suggestion:'核对迁移脚本，验证未分配部门的用户仍可登录。', ignored:false,
  }] };
});
ipcMain.handle('task:diff', async (_e, { fileIndex }) => {
  if (fileIndex === 1) return { patch:'@@ -0,0 +1 @@\n+<script>review</script>\n' };
  return { patch: [
    '@@ -12,6 +12,10 @@ CREATE TABLE sys_user (',
    '   id BIGINT PRIMARY KEY,',
    '   username VARCHAR(64) NOT NULL,',
    '-  nickname VARCHAR(64)',
    '+  nickname VARCHAR(64),',
    '+  dept_id BIGINT NULL',
    ' );',
    ' ',
    '+CREATE INDEX idx_user_dept',
    '+  ON sys_user (dept_id);',
    '+',
    ' -- Seed data', '',
  ].join('\n') };
});
ipcMain.handle('run:events', async (_e, payload = {}) => {
  record('run:events', payload);
  return [];
});

// 实际操作隔离测试窗口；关闭只记录请求，避免结束整个回归进程。
ipcMain.handle('window:minimize', () => { record('window:minimize', {}); win.minimize(); return true; });
ipcMain.handle('window:maximize', () => {
  record('window:maximize', {});
  win.isMaximized() ? win.unmaximize() : win.maximize();
  return true;
});
ipcMain.handle('window:close', () => { record('window:close', {}); return true; });
ipcMain.handle('window:isMaximized', () => win.isMaximized());
ipcMain.handle('window:toggleDevTools', () => {
  record('window:toggleDevTools', {});
  win?.webContents?.toggleDevTools();
  return true;
});

/* ------------------------------------------------------------------ */
/* Native interaction helpers                                          */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function elementPoint({ selector, text = '', index = 0 }) {
  const code = `(() => {
    const selector = ${JSON.stringify(selector)};
    const text = ${JSON.stringify(text)};
    const index = ${Number(index) || 0};
    const all = [...document.querySelectorAll(selector)];
    const matches = all.filter((el) => {
      if (text && !((el.innerText || el.textContent || '').includes(text))) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const el = matches[index];
    if (!el) return { found: false, total: all.length, matches: matches.length };
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    const top = document.elementFromPoint(x, y);
    return {
      found: true,
      x, y,
      w: Math.round(r.width), h: Math.round(r.height),
      left: Math.round(r.left), top2: Math.round(r.top),
      tag: el.tagName,
      text: (el.innerText || el.textContent || '').trim().slice(0, 240),
      hit: !!(top && (top === el || el.contains(top) || top.contains(el)))
    };
  })()`;
  return win.webContents.executeJavaScript(code, true);
}

async function mouseClick(point, { button = 'left', dbl = false } = {}) {
  const wc = win.webContents;
  wc.focus();
  wc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
  wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button, clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button, clickCount: 1 });
  if (dbl) {
    await sleep(30);
    wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button, clickCount: 2 });
    wc.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button, clickCount: 2 });
  }
  await sleep(80);
}

/* ------------------------------------------------------------------ */
/* Screenshot capture with recovery                                    */
/* ------------------------------------------------------------------ */
/** 调试用：让接下来 N 次直接截图报「显示表面不可用」，用来演练下面的自恢复阶梯。 */
let simulatedCaptureLoss = Number(process.env.UI_REGRESSION_SIMULATE_CAPTURE_LOSS || 0);
/**
 * 显示表面一旦被系统收掉（窗口长时间不可见、锁屏、显示器休眠），隐藏窗口会一直拿不到画面。
 * 这时把窗口移到屏幕外「显示」着（showInactive，不抢焦点），让 Chromium 一直有表面可用；
 * 之后不再隐藏，否则下一次截图又会掉回同一个状态。
 */
let offscreenMode = false;
function ensureOffscreen() {
  if (offscreenMode || !win || win.isDestroyed()) return;
  win.setPosition(-32000, -32000);
  win.showInactive();
  offscreenMode = true;
  log('moved the window offscreen and showed it so capture keeps a display surface');
}

/**
 * 抓一帧页面。夹具窗口是隐藏的：页面平时不主动出帧，Chromium 偶尔会收掉它的显示表面，
 * 这之后 `capturePage()` 报 "Current display surface not available for capture" 或干脆不返回。
 * 遇到时先让页面真实重绘一帧再拍，还不行就把窗口移到屏幕外显示着再拍（并保持显示）。
 * 不要改用 DevTools 的 `Page.captureScreenshot`：在这台机器上它会把 GPU 进程带崩，
 * 之后窗口尺寸、动画帧、截图全都不可靠。
 * @returns {Promise<{ image: Electron.NativeImage, recoveredBy: string | null }>}
 */
async function captureFrame() {
  const wc = win.webContents;
  const lost = () => new Error('Current display surface not available for capture');
  const usable = (image) => !!image && !image.isEmpty();
  // 报错和空图都要落到下一级；正常情况下 capturePage 只要几十毫秒。
  const shoot = () => wc.capturePage();
  let lastError = null;
  let image = null;
  try {
    if (simulatedCaptureLoss > 0) { simulatedCaptureLoss -= 1; throw lost(); }
    image = await shoot();
  } catch (e) { lastError = e; }
  if (usable(image)) return { image, recoveredBy: offscreenMode ? 'offscreen-mode' : null };
  log(`capturePage has no display surface (${lastError?.message}); trying to recover`);
  const ladders = [
    ['repaint', async () => {
      try { wc.invalidate(); } catch { /* 当前版本没有这个方法时只靠下面的重绘 */ }
      await wc.executeJavaScript(`new Promise((resolve) => {
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:.02;background:#000;z-index:2147483647;pointer-events:none';
        document.body.appendChild(probe);
        requestAnimationFrame(() => requestAnimationFrame(() => { probe.remove(); resolve(true); }));
      })`, true);
      await sleep(220);
      return shoot();
    }],
    ['offscreen-show', async () => {
      ensureOffscreen();
      await sleep(350);
      return shoot();
    }],
  ];
  for (const [name, step] of ladders) {
    try { image = await step(); } catch (e) { lastError = e; }
    if (usable(image)) { log(`capture recovered by ${name}`); return { image, recoveredBy: name }; }
    await sleep(250);
  }
  throw lastError || lost();
}

async function screenshot(name) {
  if (!win || win.isDestroyed()) throw new Error('window gone');
  await sleep(140);
  const { image, recoveredBy } = await captureFrame();
  if (!image || image.isEmpty()) throw new Error('capturePage returned an empty image');
  const size = image.getSize();
  const png = image.toPNG();
  const safe = String(name || 'shot').replace(/[^a-z0-9._-]+/gi, '-');
  const file = path.join(SHOT_DIR, `${safe}.png`);
  fs.writeFileSync(file, png);
  const bitmap = image.getBitmap();
  const colors = new Set();
  const step = Math.max(4, Math.floor(bitmap.length / 4000 / 4) * 4);
  for (let i = 0; i + 3 < bitmap.length; i += step) {
    colors.add(`${bitmap[i]},${bitmap[i + 1]},${bitmap[i + 2]},${bitmap[i + 3]}`);
    if (colors.size > 64) break;
  }
  const stat = fs.statSync(file);
  return {
    file, bytes: stat.size, width: size.width, height: size.height,
    distinctColors: colors.size, nonEmpty: stat.size > 5000 && size.width > 100 && size.height > 100,
    recoveredBy, capturedAt: new Date().toISOString(),
  };
}

function waitForLoad(timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('renderer reload timeout')); } }, timeoutMs);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      setTimeout(resolve, 350);
    };
    win.webContents.once('did-finish-load', finish);
    win.webContents.once('did-fail-load', (_e, code, desc) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`renderer load failed ${code} ${desc}`));
    });
  });
}

/* ------------------------------------------------------------------ */
/* RPC command handling                                                */
/* ------------------------------------------------------------------ */

async function handle(cmd) {
  switch (cmd.cmd) {
    case 'preflight': {
      preflightFixture = cmd.result || null;
      return true;
    }
    case 'eval': {
      const value = await win.webContents.executeJavaScript(String(cmd.code || 'undefined'), true);
      return value === undefined ? null : value;
    }
    case 'click':
    case 'dblclick': {
      const point = await elementPoint(cmd);
      if (!point.found) {
        throw new Error(`element not found selector=${JSON.stringify(cmd.selector)} text=${JSON.stringify(cmd.text || '')} index=${cmd.index || 0} (total=${point.total})`);
      }
      await mouseClick(point, { button: cmd.button || 'left', dbl: cmd.cmd === 'dblclick' });
      return point;
    }
    case 'type': {
      win.webContents.focus();
      await win.webContents.insertText(String(cmd.text ?? ''));
      await sleep(40);
      return true;
    }
    case 'select-all': {
      win.webContents.focus();
      if (typeof win.webContents.selectAll === 'function') win.webContents.selectAll();
      else {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] });
      }
      await sleep(30);
      return true;
    }
    case 'key': {
      win.webContents.focus();
      const keyCode = String(cmd.keyCode || 'Enter');
      const modifiers = Array.isArray(cmd.modifiers) ? cmd.modifiers : [];
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      await sleep(cmd.waitMs != null ? Number(cmd.waitMs) : 70);
      return true;
    }
    case 'drag': {
      const point = await elementPoint(cmd);
      if (!point.found) throw new Error(`drag target not found: ${cmd.selector}`);
      const wc = win.webContents;
      const dx = Number(cmd.dx || 0);
      const dy = Number(cmd.dy || 0);
      const steps = Math.max(2, Number(cmd.steps || 8));
      wc.focus();
      wc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
      wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      for (let i = 1; i <= steps; i++) {
        wc.sendInputEvent({
          type: 'mouseMove',
          x: Math.round(point.x + (dx * i) / steps),
          y: Math.round(point.y + (dy * i) / steps)
        });
        await sleep(16);
      }
      if (cmd.cancel) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      }
      wc.sendInputEvent({ type: 'mouseUp', x: Math.round(point.x + dx), y: Math.round(point.y + dy), button: 'left', clickCount: 1 });
      await sleep(120);
      return true;
    }
    case 'screenshot':
      return screenshot(cmd.name);
    case 'queue-event':
      win.webContents.send('run:event', cmd.event);
      return true;
    case 'event': {
      emitTerminal(cmd.event);
      return true;
    }
    case 'complete': {
      let entry = null;
      if (cmd.requestId) {
        // An explicit requestId must match exactly; silently falling back would
        // hide requestId routing bugs in the renderer.
        entry = pending.find((p) => p.requestId === cmd.requestId && !p.done) || null;
      } else {
        const pool = pending.filter((p) => !p.done && (!cmd.kind || p.kind === cmd.kind));
        entry = pool[pool.length - 1] || null;
      }
      if (!entry) throw new Error(`no pending ${cmd.kind || 'request'} to complete`);
      entry.done = true;
      let event;
      if (cmd.kind === 'discussion' || entry.kind === 'inject') {
        event = {
          type: 'discussion',
          requestId: entry.requestId,
          sessionId: entry.sessionId,
          ok: cmd.ok !== false,
          text: String(cmd.text ?? ''),
        };
        if (cmd.ok === false) event.error = String(cmd.error || '讨论失败');
      } else {
        event = {
          type: 'analysis',
          stage: cmd.stage || entry.stage,
          requestId: entry.requestId,
          sessionId: entry.sessionId,
          ok: cmd.ok !== false,
        };
        if (cmd.ok !== false) event.data = cmd.data === undefined ? null : cmd.data;
        else event.error = String(cmd.error || '分析失败');
      }
      emitTerminal(event);
      return event;
    }
    case 'motion-preference': {
      const value = cmd.value ?? null;
      if (![null, 'reduce', 'no-preference'].includes(value)) throw new Error(`invalid motion preference: ${value}`);
      const debuggerApi = win.webContents.debugger;
      if (!debuggerApi.isAttached()) debuggerApi.attach('1.3');
      await debuggerApi.sendCommand('Emulation.setEmulatedMedia', {
        features: value ? [{ name: 'prefers-reduced-motion', value }] : [],
      });
      return win.webContents.executeJavaScript(`matchMedia('(prefers-reduced-motion: reduce)').matches`);
    }
    case 'resize-window': {
      const width = Number(cmd.width || 1280);
      const height = Number(cmd.height || 860);
      win.setContentSize(Math.max(980, width), Math.max(640, height));
      await sleep(450);
      return win.getContentBounds();
    }
    case 'focus': {
      win.focus();
      win.webContents.focus();
      await sleep(60);
      return true;
    }
    case 'state': {
      return {
        config: state.config,
        sessions: state.sessions,
        layouts: state.layouts,
        terminal,
        pending: pending.map((p) => ({ ...p })),
        calls: calls.slice(-(Number(cmd.callLimit) || 600)),
        emitted: emitted.slice(-(Number(cmd.emittedLimit) || 400)),
        callCount: calls.length,
        emittedCount: emitted.length,
        bounds: win && !win.isDestroyed() ? win.getContentBounds() : null,
        windowVisible: !!win && !win.isDestroyed() && win.isVisible(),
      };
    }
    case 'reload': {
      const loaded = waitForLoad();
      win.webContents.reload();
      await loaded;
      return true;
    }
    case 'server-ai-history-flush':
      return mockServerAiHistory.flush();
    case 'window-state':
      return { maximized: win.isMaximized(), minimized: win.isMinimized(), bounds: win.getBounds() };
    case 'restore-window':
      win.restore();
      win.show();
      win.focus();
      return true;
    case 'theme-titlebar-frames': {
      // 暂停同一个根快照动画取样，直接验证按钮区域的合成像素而非只看最终 CSS 色值。
      const points = [0, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.8, 1];
      const captures = [];
      for (const progress of points) {
        await win.webContents.executeJavaScript(`(() => {
          const animation = document.getAnimations().find(a => a.animationName === 'themeReveal');
          if (!animation) throw new Error('themeReveal animation missing');
          animation.pause();
          animation.currentTime = animation.effect.getTiming().duration * ${progress};
          return true;
        })()`);
        await sleep(50);
        const image = await win.webContents.capturePage();
        const size = image.getSize();
        const viewport = win.getContentBounds();
        const rect = await win.webContents.executeJavaScript(`(() => {
          // v-show keeps inactive panels in the DOM; sample the visible titlebar only.
          const controls = [...document.querySelectorAll('.window-controls')].filter(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === 'visible';
          });
          if (controls.length !== 1) throw new Error('expected one visible window-controls, found ' + controls.length);
          const r = controls[0].getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        })()`);
        const x = Math.round((rect.left + 6) * size.width / viewport.width);
        const y = Math.round((rect.top + 6) * size.height / viewport.height);
        const bitmap = image.getBitmap();
        const offset = (y * size.width + x) * 4;
        const rgb = [bitmap[offset + 2], bitmap[offset + 1], bitmap[offset]];
        const label = String(cmd.label || 'theme').replace(/[^a-z0-9-]/gi, '-');
        const file = path.join(SHOT_DIR, `${label}-titlebar-${Math.round(progress * 100)}.png`);
        fs.writeFileSync(file, image.toPNG());
        captures.push({ progress, rgb, file });
      }
      await win.webContents.executeJavaScript(`(() => {
        document.getAnimations().find(a => a.animationName === 'themeReveal')?.finish();
        return true;
      })()`);
      return captures;
    }
    case 'reset': {
      clearTimeout(autoDataTimer);
      terminal = null;
      requestSeq = 0;
      callSeq = 0;
      calls.length = 0;
      pending.length = 0;
      emitted.length = 0;
      if (cmd.config) state.config = cmd.config;
      if (cmd.sessions) state.sessions = cmd.sessions;
      state.layouts = cmd.layouts || {};
      persistMock();
      // reload 会先触发旧页面的 beforeunload；在 dom-ready 之前忽略旧页面的同步刷盘，避免覆盖新用例预置数据。
      resetting = true;
      const clearReset = () => { resetting = false; };
      win.webContents.once('dom-ready', clearReset);
      try {
        const loaded = waitForLoad();
        win.webContents.reload();
        await loaded;
      } finally {
        win.webContents.removeListener('dom-ready', clearReset);
        resetting = false;
      }
      return true;
    }
    case 'shutdown': {
      setTimeout(() => { try { app.quit(); } catch { /* ignore */ } }, 80);
      return true;
    }
    default:
      throw new Error(`unknown fixture command: ${cmd.cmd}`);
  }
}

/* ------------------------------------------------------------------ */
/* RPC poll loop                                                       */
/* ------------------------------------------------------------------ */

const queue = [];
let processing = false;
let inOffset = 0;

function drainQueue() {
  if (processing) return;
  processing = true;
  (async () => {
    try {
      while (queue.length) {
        const cmd = queue.shift();
        try {
          const value = await handle(cmd);
          rpcOut({ type: 'response', id: cmd.id, ok: true, value });
        } catch (e) {
          log(`command ${cmd.cmd}#${cmd.id} failed: ${e?.stack || e}`);
          rpcOut({ type: 'response', id: cmd.id, ok: false, error: String(e?.message || e) });
        }
      }
    } finally {
      processing = false;
    }
  })();
}

setInterval(() => {
  let size = 0;
  try { size = fs.statSync(RPC_IN).size; } catch { return; }
  if (size <= inOffset) return;
  let text = '';
  let advance = 0;
  try {
    const fd = fs.openSync(RPC_IN, 'r');
    try {
      const buf = Buffer.alloc(size - inOffset);
      const read = fs.readSync(fd, buf, 0, buf.length, inOffset);
      text = buf.subarray(0, read).toString('utf8');
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) return;               // incomplete line: keep offset
      const complete = text.slice(0, lastNl + 1);
      advance = Buffer.byteLength(complete, 'utf8');
      text = complete;
    } finally { fs.closeSync(fd); }
  } catch (e) { log(`rpc-in read failed: ${e.message}`); return; }
  inOffset += advance;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const cmd = JSON.parse(line);
      if (cmd && cmd.id != null) queue.push(cmd);
    } catch (e) { log(`rpc-in parse failed: ${e.message}`); }
  }
  drainQueue();
}, 35);

/* ------------------------------------------------------------------ */
/* Window                                                              */
/* ------------------------------------------------------------------ */

async function createWindow() {
  const preload = path.join(REPO_ROOT, 'out', 'preload', 'index.cjs');
  const indexHtml = path.join(REPO_ROOT, 'out', 'renderer', 'index.html');
  if (!fs.existsSync(preload)) throw new Error(`missing built preload: ${preload}`);
  if (!fs.existsSync(indexHtml)) throw new Error(`missing built renderer: ${indexHtml}`);

  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: 'MaiLuo UI Regression',
    frame: false,
    backgroundColor: '#FAF9F5',
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.setMenu(null);
  const wc = win.webContents;
  const sendWindowState = () => {
    if (!wc.isDestroyed()) wc.send('window:state', { maximized: win.isMaximized() });
  };
  win.on('maximize', sendWindowState);
  win.on('unmaximize', sendWindowState);
  wc.on('console-message', (_e, level, message, line, sourceId) => log(`console(${level}) ${message} @ ${sourceId}:${line}`));
  wc.on('preload-error', (_e, p, err) => log(`preload-error ${p}: ${err?.stack || err}`));
  wc.on('did-fail-load', (_e, code, desc, url) => log(`did-fail-load ${code} ${desc} ${url}`));
  wc.on('render-process-gone', (_e, details) => log(`render-process-gone ${JSON.stringify(details)}`));

  const loaded = waitForLoad(25000);
  await win.loadFile(indexHtml);
  await loaded;
  win.showInactive();
  wc.focus();
  await sleep(250);
  rpcOut({ type: 'ready', bounds: win.getContentBounds(), version: { electron: process.versions.electron, chrome: process.versions.chrome } });
  log('fixture ready');
}

app.whenReady().then(createWindow).catch((e) => {
  log(`createWindow failed: ${e?.stack || e}`);
  rpcOut({ type: 'fatal', error: String(e?.message || e) });
  setTimeout(() => app.quit(), 100);
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { clearTimeout(autoDataTimer); });
