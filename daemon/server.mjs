import { timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRepoSync } from './repo-sync.mjs';

/**
 * MaiLuo 本地后台守护进程 HTTP / JSON-RPC 2.0 / SSE 服务（纯 Node 内置模块，零依赖）。
 *
 * 传输支持：
 * - Windows Named Pipe (`\\.\pipe\mailuo-...`)
 * - POSIX Unix Domain Socket (`/path/to/daemon.sock`)
 * - 本机 TCP (`{ host: '127.0.0.1', port }` 或 `'http://127.0.0.1:0'`)
 *
 * 安全边界：
 * - 设置 `token` 时强制校验 `x-mailuo-token`（SSE 同时允许 `?token=`），使用恒定时间比对；
 * - 严格校验 `Origin` 头，仅放行空 Origin、`file://`、`http://127.0.0.1:*`、`http://localhost:*`，
 *   其余来源一律 403 拒绝，阻断浏览器跨站访问本机服务。
 */

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 15000;
const MEMORY_BUFFER_LIMIT = 500;
const MAX_MEMORY_RUN_BUFFERS = 200;
const ALLOWED_HTTP_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i;
const WINDOWS_PIPE_RE = /^\\\\[.?]\\pipe\\/i;
const UNTRUSTED_RPC_RUN_KEYS = Object.freeze(['env', 'provider', 'validate', 'lint', '_trustedInternal']);

export function sanitizeRpcRunParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
  const cleaned = { ...params };
  for (const key of UNTRUSTED_RPC_RUN_KEYS) {
    delete cleaned[key];
  }
  if (cleaned.spec && typeof cleaned.spec === 'object' && !Array.isArray(cleaned.spec)) {
    const safeSpec = { ...cleaned.spec };
    delete safeSpec.env;
    cleaned.spec = safeSpec;
  }
  return cleaned;
}

const TERMINAL_EVENT_TYPES = new Set([
  'run.completed',
  'run.succeeded',
  'run.done',
  'run.failed',
  'run.error',
  'run.canceled',
  'run.cancelled',
  'run:completed',
  'run:succeeded',
  'run:done',
  'run:failed',
  'run:error',
  'run:canceled',
  'run:cancelled',
  'completed',
  'succeeded',
  'done',
  'failed',
  'error',
  'canceled',
  'cancelled',
  'end',
]);

const TERMINAL_RUN_STATUSES = new Set([
  'completed',
  'succeeded',
  'done',
  'failed',
  'error',
  'canceled',
  'cancelled',
]);

export function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (typeof origin !== 'string') return false;
  if (origin === 'file://' || origin.startsWith('file://')) return true;
  return ALLOWED_HTTP_ORIGIN_RE.test(origin);
}

export function isTerminalRunEvent(evt) {
  if (!evt || typeof evt !== 'object') return false;
  if (evt.terminal === true || evt.payload?.terminal === true) return true;
  return TERMINAL_EVENT_TYPES.has(String(evt.type || '').toLowerCase());
}

function safeTokenEquals(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseListenTarget(endpoint) {
  if (!endpoint) {
    return { kind: 'tcp', host: '127.0.0.1', port: 0 };
  }
  if (typeof endpoint === 'object') {
    if (typeof endpoint.socketPath === 'string' && endpoint.socketPath) {
      const kind = WINDOWS_PIPE_RE.test(endpoint.socketPath) ? 'pipe' : 'unix';
      return { kind, path: endpoint.socketPath };
    }
    return {
      kind: 'tcp',
      host: String(endpoint.host || '127.0.0.1'),
      port: Number.isFinite(Number(endpoint.port)) ? Number(endpoint.port) : 0,
    };
  }
  const str = String(endpoint).trim();
  if (WINDOWS_PIPE_RE.test(str)) {
    return { kind: 'pipe', path: str };
  }
  if (str.startsWith('unix://')) {
    return { kind: 'unix', path: str.slice('unix://'.length) };
  }
  if (str.startsWith('http://') || str.startsWith('https://') || str.startsWith('tcp://')) {
    const normalized = str.startsWith('tcp://') ? `http://${str.slice(6)}` : str;
    const u = new URL(normalized);
    return {
      kind: 'tcp',
      host: u.hostname || '127.0.0.1',
      port: u.port ? Number(u.port) : 0,
    };
  }
  // Treat other filesystem-like strings as POSIX Unix socket paths
  return { kind: 'unix', path: str };
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  const data = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(data);
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let overflow = false;

    req.on('data', (chunk) => {
      if (settled || overflow) return;
      total += chunk.length;
      if (total > maxBytes) {
        // 不立刻 destroy：让调用方先把 413 响应写回（connection: close）再断开
        overflow = true;
        chunks.length = 0;
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    // 客户端半途断开且未触发 error 事件时也要收敛 Promise，避免挂起并泄漏已缓冲数据
    req.on('close', () => {
      if (settled) return;
      settled = true;
      const err = new Error('Client disconnected before sending the full body');
      err.statusCode = 400;
      reject(err);
    });
  });
}

function formatSseFrame(evt) {
  const lines = [];
  if (evt.seq !== undefined && evt.seq !== null) {
    lines.push(`id: ${evt.seq}`);
  }
  if (evt.type) {
    lines.push(`event: ${String(evt.type).replace(/[\r\n]+/g, ' ')}`);
  }
  const serialized = JSON.stringify({
    runId: evt.runId,
    seq: evt.seq,
    type: evt.type,
    payload: evt.payload ?? {},
    createdAt: evt.createdAt,
  });
  for (const part of serialized.split('\n')) {
    lines.push(`data: ${part}`);
  }
  return `${lines.join('\n')}\n\n`;
}

function makeRpcError(code, message, data) {
  const err = new Error(message);
  err.rpcCode = code;
  if (data !== undefined) err.rpcData = data;
  return err;
}

function writeLockFileAtomic(lockFile, payload) {
  const resolved = path.resolve(lockFile);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const writeOpts = process.platform === 'win32'
    ? { encoding: 'utf8' }
    : { encoding: 'utf8', mode: 0o600 };

  writeFileSync(tmp, content, writeOpts);
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
  }
  try {
    renameSync(tmp, resolved);
  } catch {
    writeFileSync(resolved, content, writeOpts);
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
  if (process.platform !== 'win32') {
    try { chmodSync(resolved, 0o600); } catch { /* best effort */ }
  }
}

/**
 * 探测 Unix socket 是否仍被存活进程监听。
 * 连接成功 = 有 daemon 在监听（不可抢占）；连接失败/超时 = 陈旧 socket 文件，可安全 unlink。
 */
function probeUnixSocket(socketPath, timeoutMs = 500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(alive);
    };
    const socket = net.connect({ path: socketPath });
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.on('connect', () => finish(true));
    socket.on('error', () => finish(false));
  });
}

/**
 * 带一次重试的存活探测：单次超时可能是 backlog 饱和但仍在监听的 daemon，
 * 冷却后放宽超时重试一次再判陈旧，避免误删活跃 daemon 的 socket 文件。
 */
async function probeUnixSocketAlive(socketPath) {
  if (await probeUnixSocket(socketPath)) return true;
  await new Promise(resolve => {
    const t = setTimeout(resolve, 200);
    t.unref?.();
  });
  return await probeUnixSocket(socketPath, 1500);
}

/**
 * 创建 MaiLuo 本地守护进程服务。
 */
export function createDaemonServer({
  store = null,
  runner = null,
  indexer = null,
  repoSync = null,
  endpoint = { host: '127.0.0.1', port: 0 },
  token = null,
  idleTimeoutMs = 0,
  onIdle = null,
  lockFile = null,
  version = '0.1.0',
} = {}) {
  const effectiveRepoSync = repoSync || createRepoSync();
  const target = parseListenTarget(endpoint);
  const requiredToken = token ? String(token) : null;

  /** @type {Map<string, Set<{ res: http.ServerResponse, lastSentSeq: number, heartbeat: any, closed: boolean }>>} */
  const sseSubscribers = new Map();
  /** @type {Map<string, Array<{ runId: string, seq: number, type: string, payload: any, createdAt: string }>>} */
  const memoryEventBuffers = new Map();
  /** @type {Set<string>} */
  const completedBufferRunIds = new Set();

  let started = false;
  let closed = false;
  let resolvedEndpoint = null;
  let resolvedAddress = null;
  let idleTimer = null;
  let runnerListenerCleanup = null;

  function activeSseCount() {
    let total = 0;
    for (const set of sseSubscribers.values()) total += set.size;
    return total;
  }

  function getActiveRunCount() {
    if (runner) {
      if (typeof runner.getActiveRunCount === 'function') {
        return Number(runner.getActiveRunCount()) || 0;
      }
      if (typeof runner.listActiveRuns === 'function') {
        const list = runner.listActiveRuns();
        return Array.isArray(list) ? list.length : 0;
      }
      if (runner.activeRuns instanceof Map || runner.activeRuns instanceof Set) {
        return runner.activeRuns.size;
      }
    }
    if (store && typeof store.listRuns === 'function') {
      try {
        return store.listRuns({ status: 'running' }).length;
      } catch {
        return 0;
      }
    }
    return 0;
  }

  function resetIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const ms = Number(idleTimeoutMs) || 0;
    if (ms <= 0 || closed || !started) return;
    idleTimer = setTimeout(() => {
      if (closed) return;
      if (activeSseCount() > 0 || getActiveRunCount() > 0) {
        resetIdleTimer();
        return;
      }
      if (typeof onIdle === 'function') {
        Promise.resolve(onIdle()).catch(() => {});
      } else {
        close().catch(() => {});
      }
    }, ms);
    idleTimer.unref?.();
  }

  function isBufferedRunCompleted(runId, buf) {
    if (completedBufferRunIds.has(runId)) return true;
    if (Array.isArray(buf) && buf.some(isTerminalRunEvent)) {
      completedBufferRunIds.add(runId);
      return true;
    }
    const runRecord = (runner && typeof runner.getRun === 'function' ? runner.getRun(runId) : null) ||
      (store && typeof store.getRun === 'function' ? store.getRun(runId) : null);
    if (runRecord && TERMINAL_RUN_STATUSES.has(String(runRecord.status || '').toLowerCase())) {
      completedBufferRunIds.add(runId);
      return true;
    }
    return false;
  }

  function evictMemoryEventBuffers(protectedRunId = null) {
    if (memoryEventBuffers.size <= MAX_MEMORY_RUN_BUFFERS) return;
    for (const [id, buf] of memoryEventBuffers.entries()) {
      if (memoryEventBuffers.size <= MAX_MEMORY_RUN_BUFFERS) break;
      if (id === protectedRunId) continue;
      if (sseSubscribers.has(id)) continue;
      if (!isBufferedRunCompleted(id, buf)) continue;
      memoryEventBuffers.delete(id);
      completedBufferRunIds.delete(id);
    }
  }

  function recordInMemory(evt) {
    let buf = memoryEventBuffers.get(evt.runId);
    if (!buf) {
      buf = [];
      memoryEventBuffers.set(evt.runId, buf);
    }
    if (!buf.some(item => item.seq === evt.seq)) {
      buf.push(evt);
      if (buf.length > MEMORY_BUFFER_LIMIT) {
        buf.splice(0, buf.length - MEMORY_BUFFER_LIMIT);
      }
    }
    if (isTerminalRunEvent(evt)) {
      completedBufferRunIds.add(evt.runId);
    }
    evictMemoryEventBuffers(evt.runId);
  }

  function normalizeIncomingEvent(runId, evt = {}) {
    let payload;
    if (evt.payload !== undefined) {
      payload = evt.payload;
    } else {
      const extra = {};
      for (const [k, v] of Object.entries(evt)) {
        if (
          k === 'runId' || k === 'seq' || k === 'type' ||
          k === 'ts' || k === 'createdAt' || k === 'persisted' || k === 'payload'
        ) {
          continue;
        }
        extra[k] = v;
      }
      payload = extra;
    }
    const createdAt = evt.createdAt
      ? String(evt.createdAt)
      : (typeof evt.ts === 'number' ? new Date(evt.ts).toISOString() : (evt.ts ? String(evt.ts) : new Date().toISOString()));
    return {
      runId: String(runId),
      seq: Number.isInteger(evt.seq) && evt.seq > 0 ? evt.seq : undefined,
      type: String(evt.type || 'event'),
      payload,
      createdAt,
      terminal: evt.terminal === true,
    };
  }

  function getBufferedEvents(runId, sinceSeq = 0) {
    const floor = Math.max(0, Number(sinceSeq) || 0);
    const bySeq = new Map();
    if (store && typeof store.getRunEvents === 'function') {
      for (const evt of store.getRunEvents(runId, floor)) {
        bySeq.set(evt.seq, evt);
      }
    }
    if (runner && typeof runner.getRunEvents === 'function') {
      for (const raw of runner.getRunEvents(runId, floor) || []) {
        const norm = normalizeIncomingEvent(runId, raw);
        if (norm.seq && norm.seq > floor && !bySeq.has(norm.seq)) {
          bySeq.set(norm.seq, norm);
        }
      }
    }
    const mem = memoryEventBuffers.get(runId);
    if (mem) {
      for (const evt of mem) {
        if (evt.seq > floor && !bySeq.has(evt.seq)) {
          bySeq.set(evt.seq, evt);
        }
      }
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  function removeSubscriber(runId, sub) {
    if (sub.closed) return;
    sub.closed = true;
    clearInterval(sub.heartbeat);
    const set = sseSubscribers.get(runId);
    if (set) {
      set.delete(sub);
      if (set.size === 0) sseSubscribers.delete(runId);
    }
  }

  function emitToSubscribers(evt) {
    const set = sseSubscribers.get(evt.runId);
    if (!set || set.size === 0) return;
    const frame = formatSseFrame(evt);
    const terminal = isTerminalRunEvent(evt);
    for (const sub of [...set]) {
      if (sub.closed || sub.res.writableEnded) {
        removeSubscriber(evt.runId, sub);
        continue;
      }
      if (evt.seq <= sub.lastSentSeq) continue;
      sub.lastSentSeq = evt.seq;
      try {
        sub.res.write(frame);
      } catch {
        removeSubscriber(evt.runId, sub);
        continue;
      }
      if (terminal) {
        removeSubscriber(evt.runId, sub);
        try { sub.res.end(); } catch { /* ignore */ }
      }
    }
  }

  /**
   * 写入（可选持久化）并向所有订阅该 runId 的 SSE 客户端广播事件。
   */
  function publishRunEvent(runId, evt = {}, { persist = true } = {}) {
    if (!runId) throw new Error('publishRunEvent requires runId');
    resetIdleTimer();
    const id = String(runId);
    const norm = normalizeIncomingEvent(id, evt);
    let saved;

    if (persist && store && typeof store.appendRunEvent === 'function') {
      saved = store.appendRunEvent(id, norm);
    } else {
      const mem = memoryEventBuffers.get(id) || [];
      const lastSeq = mem.length ? mem[mem.length - 1].seq : 0;
      const seq = norm.seq ?? lastSeq + 1;
      saved = {
        runId: id,
        seq,
        type: norm.type,
        payload: norm.payload,
        createdAt: norm.createdAt,
      };
    }

    if (norm.terminal) {
      saved = { ...saved, terminal: true };
    }

    recordInMemory(saved);
    emitToSubscribers(saved);
    return saved;
  }

  // Optional runner event subscription
  if (runner && typeof runner.on === 'function') {
    const onRunnerEvent = (evt) => {
      if (!evt || !evt.runId) return;
      const canPersist = evt.persisted !== true &&
        Boolean(store && typeof store.getRun === 'function' && store.getRun(evt.runId));
      publishRunEvent(evt.runId, evt, { persist: canPersist });
    };
    runner.on('event', onRunnerEvent);
    runnerListenerCleanup = () => {
      runner.off?.('event', onRunnerEvent);
      runner.removeListener?.('event', onRunnerEvent);
    };
  }

  function requireStore() {
    if (!store) throw makeRpcError(-32603, 'Storage backend is not configured');
    return store;
  }

  function requireRunner() {
    if (!runner) throw makeRpcError(-32601, 'Runner backend is not configured');
    return runner;
  }

  function requireIndexer() {
    if (!indexer) throw makeRpcError(-32601, 'Indexer backend is not configured');
    return indexer;
  }

  function extractId(params, altKey = null) {
    if (typeof params === 'string') return params;
    if (params && typeof params === 'object') {
      if (altKey && params[altKey] != null) return params[altKey];
      if (params.id != null) return params.id;
    }
    return null;
  }

  function extractPatch(params, idKeys = ['id']) {
    if (!params || typeof params !== 'object') return {};
    if (params.patch && typeof params.patch === 'object') return params.patch;
    const out = {};
    for (const [k, v] of Object.entries(params)) {
      if (!idKeys.includes(k)) out[k] = v;
    }
    return out;
  }

  async function dispatchRpc(method, params = {}) {
    const p = params && typeof params === 'object' ? params : {};

    switch (method) {
      // workspace.*
      case 'workspace.upsert':
        return requireStore().upsertWorkspace(p);
      case 'workspace.list':
        return requireStore().listWorkspaces();
      case 'workspace.get': {
        const id = extractId(params);
        if (!id) throw makeRpcError(-32602, 'workspace.get requires id');
        return requireStore().getWorkspace(id);
      }
      case 'workspace.delete': {
        const id = extractId(params);
        if (!id) throw makeRpcError(-32602, 'workspace.delete requires id');
        return { deleted: requireStore().deleteWorkspace(id) };
      }

      // requirement.*
      case 'requirement.create':
        return requireStore().createRequirement(p);
      case 'requirement.list':
        return requireStore().listRequirements(p.workspaceId ?? null);
      case 'requirement.get': {
        const id = extractId(params);
        if (!id) throw makeRpcError(-32602, 'requirement.get requires id');
        return requireStore().getRequirement(id);
      }
      case 'requirement.update': {
        const id = extractId(params);
        if (!id) throw makeRpcError(-32602, 'requirement.update requires id');
        return requireStore().updateRequirement(id, extractPatch(p, ['id']));
      }
      case 'requirement.delete': {
        const id = extractId(params);
        if (!id) throw makeRpcError(-32602, 'requirement.delete requires id');
        return { deleted: requireStore().deleteRequirement(id) };
      }

      // revision.*
      case 'revision.commit':
        return requireStore().commitRevision(p);
      case 'revision.getHead': {
        if (!p.requirementId || !p.stage) {
          throw makeRpcError(-32602, 'revision.getHead requires requirementId and stage');
        }
        return requireStore().getStageHead(p.requirementId, p.stage);
      }
      case 'revision.list': {
        if (!p.requirementId) {
          throw makeRpcError(-32602, 'revision.list requires requirementId');
        }
        return requireStore().listRevisions(p.requirementId, p.stage ?? null, p.limit);
      }
      case 'revision.confirm': {
        const revId = p.revId ?? p.id;
        if (!revId) throw makeRpcError(-32602, 'revision.confirm requires revId');
        const confirmed = p.confirmed === undefined ? true : Boolean(p.confirmed);
        return requireStore().confirmRevision(revId, confirmed);
      }
      case 'revision.rollback': {
        if (!p.requirementId || !p.stage || !p.targetRevId) {
          throw makeRpcError(-32602, 'revision.rollback requires requirementId, stage, and targetRevId');
        }
        return requireStore().rollbackStage(p.requirementId, p.stage, p.targetRevId);
      }

      // run.*
      case 'run.save':
        return requireStore().saveRun(p);
      case 'run.get': {
        const runId = extractId(params, 'runId');
        if (!runId) throw makeRpcError(-32602, 'run.get requires runId');
        return requireStore().getRun(runId);
      }
      case 'run.update': {
        const runId = extractId(params, 'runId');
        if (!runId) throw makeRpcError(-32602, 'run.update requires runId');
        return requireStore().updateRun(runId, extractPatch(p, ['id', 'runId']));
      }
      case 'run.list':
        return requireStore().listRuns(p);
      case 'run.events': {
        const runId = extractId(params, 'runId');
        if (!runId) throw makeRpcError(-32602, 'run.events requires runId');
        return getBufferedEvents(runId, p.sinceSeq ?? 0);
      }
      case 'run.appendEvent': {
        const runId = extractId(params, 'runId');
        if (!runId) throw makeRpcError(-32602, 'run.appendEvent requires runId');
        const evt = p.event && typeof p.event === 'object' ? p.event : p;
        return publishRunEvent(runId, evt, { persist: p.persist !== false });
      }
      case 'run.plan.recover':
      case 'run.plan':
      case 'run.start': {
        const r = requireRunner();
        const fn = r.startRun || r.start;
        if (typeof fn !== 'function') throw makeRpcError(-32601, 'runner.startRun is not implemented');
        const job = sanitizeRpcRunParams(p);
        if (method === 'run.plan.recover' && !job.recovery) throw makeRpcError(-32602, '缺少恢复参数');
        if (method === 'run.plan' || method === 'run.plan.recover') {
          job.stage = 'implement';
          job.taskQueue = true;
        }
        return await fn.call(r, job);
      }
      case 'run.cancel': {
        const r = requireRunner();
        const fn = r.cancelRun || r.cancel;
        if (typeof fn !== 'function') throw makeRpcError(-32601, 'runner.cancelRun is not implemented');
        const runId = extractId(params, 'runId');
        if (!runId) throw makeRpcError(-32602, 'run.cancel requires runId');
        return await fn.call(r, runId, p);
      }

      // layout.*
      case 'layout.get': {
        if (!p.requirementId || !p.viewKey) {
          throw makeRpcError(-32602, 'layout.get requires requirementId and viewKey');
        }
        return requireStore().getLayout(p.requirementId, p.viewKey);
      }
      case 'layout.save': {
        if (!p.requirementId || !p.viewKey) {
          throw makeRpcError(-32602, 'layout.save requires requirementId and viewKey');
        }
        return requireStore().saveLayout(p.requirementId, p.viewKey, p.nodes ?? {}, p.viewport ?? {});
      }
      case 'layout.delete': {
        if (!p.requirementId) {
          throw makeRpcError(-32602, 'layout.delete requires requirementId');
        }
        return { deleted: requireStore().deleteLayout(p.requirementId, p.viewKey ?? null) };
      }

      // repo.*
      case 'repo.export':
        return await effectiveRepoSync.exportRequirementToRepo(p);
      case 'repo.detectChanges':
        return await effectiveRepoSync.detectExternalChanges(p);

      // index.*
      case 'index.workspace':
      case 'index.build':
      case 'index.refresh':
      case 'index.schema':
      case 'index.routes':
      case 'index.query':
      case 'index.status': {
        const idx = requireIndexer();
        const action = method.split('.')[1];
        const rootArg = typeof params === 'string' ? params : (p.rootPath ?? p.root);
        if (action === 'schema' && typeof idx.parseExistingSchema === 'function') {
          if (!rootArg) throw makeRpcError(-32602, `${method} requires rootPath`);
          return await idx.parseExistingSchema(rootArg);
        }
        if (action === 'routes' && typeof idx.scanApiRoutes === 'function') {
          if (!rootArg) throw makeRpcError(-32602, `${method} requires rootPath`);
          return await idx.scanApiRoutes(rootArg);
        }
        if ((action === 'workspace' || action === 'build' || action === 'refresh') &&
            typeof idx.build !== 'function' &&
            typeof idx.refresh !== 'function' &&
            typeof idx.indexWorkspace === 'function') {
          if (!rootArg) throw makeRpcError(-32602, `${method} requires rootPath`);
          return await idx.indexWorkspace(rootArg);
        }
        const fnMap = {
          workspace: idx.indexWorkspace || idx.build || idx.buildIndex,
          build: idx.build || idx.buildIndex || idx.indexWorkspace,
          refresh: idx.refresh || idx.build || idx.indexWorkspace,
          query: idx.query || idx.search,
          status: idx.status || idx.getStatus,
        };
        const fn = fnMap[action];
        if (typeof fn !== 'function') {
          throw makeRpcError(-32601, `Indexer method not implemented: ${method}`);
        }
        return await fn.call(idx, p);
      }

      // store.*
      case 'store.migrateLegacy': {
        if (!p.userDataDir) throw makeRpcError(-32602, 'store.migrateLegacy requires userDataDir');
        return requireStore().migrateFromLegacyJson(p.userDataDir);
      }

      default:
        throw makeRpcError(-32601, `Method not found: ${method}`);
    }
  }

  function handleSse(req, res, runId, url, corsHeaders) {
    const rawSince = url.searchParams.get('sinceSeq') ?? req.headers['last-event-id'] ?? '0';
    const sinceSeq = Math.max(0, Number.parseInt(String(rawSince), 10) || 0);

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...corsHeaders,
    });
    res.flushHeaders?.();

    const backlog = getBufferedEvents(runId, sinceSeq);
    let lastSentSeq = sinceSeq;
    let sawTerminal = false;

    for (const evt of backlog) {
      if (evt.seq <= lastSentSeq) continue;
      lastSentSeq = evt.seq;
      res.write(formatSseFrame(evt));
      if (isTerminalRunEvent(evt)) {
        sawTerminal = true;
        break;
      }
    }

    const runRecord = (store && typeof store.getRun === 'function' ? store.getRun(runId) : null) ||
      (runner && typeof runner.getRun === 'function' ? runner.getRun(runId) : null);
    const alreadyFinished = Boolean(
      runRecord && TERMINAL_RUN_STATUSES.has(String(runRecord.status || '').toLowerCase()),
    );

    if (sawTerminal || alreadyFinished) {
      res.end();
      return;
    }

    const sub = {
      res,
      lastSentSeq,
      closed: false,
      heartbeat: setInterval(() => {
        if (sub.closed || res.writableEnded) {
          removeSubscriber(runId, sub);
          return;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          removeSubscriber(runId, sub);
        }
      }, HEARTBEAT_INTERVAL_MS),
    };
    sub.heartbeat.unref?.();

    let set = sseSubscribers.get(runId);
    if (!set) {
      set = new Set();
      sseSubscribers.set(runId, set);
    }
    set.add(sub);

    const onDisconnect = () => {
      removeSubscriber(runId, sub);
      evictMemoryEventBuffers();
      resetIdleTimer();
    };
    req.on('close', onDisconnect);
    res.on('close', onDisconnect);
  }

  const server = http.createServer(async (req, res) => {
    let corsHeaders = {};
    try {
      resetIdleTimer();

      // 1. Origin guard (block cross-origin browser requests)
      const origin = req.headers.origin;
      if (!isAllowedOrigin(origin)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
      }

      corsHeaders = origin
        ? {
            'access-control-allow-origin': origin,
            vary: 'Origin',
            'access-control-allow-methods': 'GET, POST, OPTIONS',
            'access-control-allow-headers': 'Content-Type, X-MaiLuo-Token, Last-Event-ID',
          }
        : {};

      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      let url;
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        sendJson(res, 400, { error: 'Bad Request' }, corsHeaders);
        return;
      }

      const pathname = url.pathname;
      const sseMatch = req.method === 'GET' ? pathname.match(/^\/runs\/([^/]+)\/events$/) : null;

      // 2. Token authentication
      if (requiredToken) {
        const headerToken = req.headers['x-mailuo-token'];
        const queryToken = sseMatch ? url.searchParams.get('token') : null;
        const provided = typeof headerToken === 'string' && headerToken.length > 0
          ? headerToken
          : queryToken;
        if (!safeTokenEquals(requiredToken, provided)) {
          sendJson(res, 401, { error: 'Unauthorized' }, corsHeaders);
          return;
        }
      }

      // 3. Route dispatch
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version,
          taskRecovery: true,
          activeRuns: getActiveRunCount(),
        }, corsHeaders);
        return;
      }

      if (sseMatch) {
        let runId;
        try {
          runId = decodeURIComponent(sseMatch[1]);
        } catch {
          sendJson(res, 400, { error: 'Invalid runId encoding' }, corsHeaders);
          return;
        }
        handleSse(req, res, runId, url, corsHeaders);
        return;
      }

      if (req.method === 'POST' && pathname === '/rpc') {
        let rawBody;
        try {
          rawBody = await readRequestBody(req);
        } catch (err) {
          const status = err?.statusCode === 413 ? 413 : 400;
          sendJson(res, status, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: err?.message || 'Failed to read request body' },
          }, { ...corsHeaders, ...(status === 413 ? { connection: 'close' } : {}) });
          // 413 后客户端可能仍在发送剩余分片，写回响应后主动断开连接
          if (status === 413) {
            res.once('finish', () => { try { req.destroy(); } catch { /* ignore */ } });
          }
          return;
        }

        let rpcReq;
        try {
          rpcReq = JSON.parse(rawBody);
        } catch {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }, corsHeaders);
          return;
        }

        if (!rpcReq || typeof rpcReq !== 'object' || Array.isArray(rpcReq) || typeof rpcReq.method !== 'string') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcReq?.id ?? null,
            error: { code: -32600, message: 'Invalid Request' },
          }, corsHeaders);
          return;
        }

        const id = rpcReq.id ?? null;
        try {
          const result = await dispatchRpc(rpcReq.method, rpcReq.params);
          sendJson(res, 200, { jsonrpc: '2.0', id, result }, corsHeaders);
        } catch (err) {
          const code = Number.isInteger(err?.rpcCode) ? err.rpcCode : -32603;
          const errorObj = {
            code,
            message: err?.message || 'Internal error',
          };
          if (err?.rpcData !== undefined) errorObj.data = err.rpcData;
          sendJson(res, 200, { jsonrpc: '2.0', id, error: errorObj }, corsHeaders);
        }
        return;
      }

      sendJson(res, 404, { error: 'Not Found' }, corsHeaders);
    } catch {
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 500, { error: 'Internal Server Error' }, corsHeaders);
      } else if (!res.writableEnded) {
        try { res.end(); } catch { /* ignore */ }
      }
    }
  });

  async function start() {
    if (started) {
      return {
        endpoint: resolvedEndpoint,
        address: resolvedAddress,
        pid: process.pid,
        version,
        lockFile: lockFile ? path.resolve(lockFile) : null,
      };
    }

    if (target.kind === 'unix') {
      mkdirSync(path.dirname(path.resolve(target.path)), { recursive: true });
      if (existsSync(target.path)) {
        // 先探测：socket 上仍有存活的 daemon 监听时拒绝启动，避免 unlink 抢占对方的端点
        const alive = await probeUnixSocketAlive(target.path);
        if (alive) {
          throw new Error(`Unix socket ${target.path} is already in use by a live daemon`);
        }
        try { unlinkSync(target.path); } catch { /* ignore stale socket error */ }
      }
    }

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);

      if (target.kind === 'pipe' || target.kind === 'unix') {
        server.listen(target.path);
      } else {
        server.listen(target.port, target.host);
      }
    });

    started = true;
    closed = false;
    resolvedAddress = server.address();

    if (target.kind === 'pipe' || target.kind === 'unix') {
      resolvedEndpoint = target.path;
      if (target.kind === 'unix' && process.platform !== 'win32') {
        try { chmodSync(target.path, 0o600); } catch { /* best effort */ }
      }
    } else if (resolvedAddress && typeof resolvedAddress === 'object') {
      const host = resolvedAddress.address === '::' || resolvedAddress.address === '0.0.0.0'
        ? '127.0.0.1'
        : resolvedAddress.address;
      resolvedEndpoint = `http://${host}:${resolvedAddress.port}`;
    } else {
      resolvedEndpoint = String(resolvedAddress);
    }

    if (lockFile) {
      writeLockFileAtomic(lockFile, {
        pid: process.pid,
        endpoint: resolvedEndpoint,
        token: requiredToken,
        version,
        startedAt: new Date().toISOString(),
      });
    }

    resetIdleTimer();

    return {
      endpoint: resolvedEndpoint,
      address: resolvedAddress,
      pid: process.pid,
      version,
      lockFile: lockFile ? path.resolve(lockFile) : null,
    };
  }

  async function close() {
    if (closed) return;
    closed = true;

    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }

    if (runnerListenerCleanup) {
      try { runnerListenerCleanup(); } catch { /* ignore */ }
      runnerListenerCleanup = null;
    }

    // Close all active SSE streams cleanly
    for (const [runId, set] of [...sseSubscribers.entries()]) {
      for (const sub of [...set]) {
        removeSubscriber(runId, sub);
        try { sub.res.end(); } catch { /* ignore */ }
      }
    }
    sseSubscribers.clear();
    memoryEventBuffers.clear();
    completedBufferRunIds.clear();

    if (started) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      started = false;
    }

    if (lockFile) {
      try {
        const resolvedLock = path.resolve(lockFile);
        if (existsSync(resolvedLock)) {
          const parsed = JSON.parse(readFileSync(resolvedLock, 'utf8'));
          const pidMatches = parsed && Number(parsed.pid) === process.pid;
          // lockfile 可能已被别的 daemon 覆盖：pid 与 token 都对得上才允许删除
          const tokenMatches = !requiredToken ||
            parsed.token === undefined ||
            String(parsed.token) === requiredToken;
          if (pidMatches && tokenMatches) {
            unlinkSync(resolvedLock);
          }
        }
      } catch { /* ignore */ }
    }
    if (target.kind === 'unix') {
      try { unlinkSync(target.path); } catch { /* ignore */ }
    }
  }

  return {
    server,
    start,
    listen: start,
    close,
    publishRunEvent,
    getActiveRunCount,
    getEndpoint: () => resolvedEndpoint,
    getAddress: () => resolvedAddress,
  };
}
