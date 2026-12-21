import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sanitizeChildEnv } from './child-env.mjs';
import { createPiCliProvider } from '../../daemon/agent-provider.mjs';
import { createDaemonClient } from '../../daemon/client.mjs';
import { createRepoSync } from '../../daemon/repo-sync.mjs';
import { createUlid } from '../../daemon/sqlite-store.mjs';
import { createStageRunner } from '../../daemon/stage-runner.mjs';
import { indexWorkspace, parseExistingSchema, scanApiRoutes } from '../../daemon/workspace-indexer.mjs';
import { createWorktreeManager } from '../../daemon/worktree.mjs';
import { compileDraftSummary } from '../../shared/context-compiler.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIN_DAEMON_NODE_MAJOR = 22;
const DEFAULT_LOCK_WAIT_MS = 5000;
const HEALTH_TIMEOUT_MS = 1500;
const SQLITE_PROBE_SCRIPT = "import('node:sqlite').then(()=>process.stdout.write(process.versions.node),()=>process.exit(1))";
const TRANSIENT_SOCKET_CODES = new Set(['ECONNREFUSED', 'ENOENT', 'EPIPE', 'ECONNRESET']);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function parseNodeMajorVersion(versionText) {
  const m = String(versionText || '').trim().match(/^v?(\d+)/);
  return m ? Number(m[1]) : 0;
}

function readPackageVersion(repoRoot) {
  const candidates = [];
  if (repoRoot) candidates.push(path.join(repoRoot, 'package.json'));
  candidates.push(path.resolve(__dirname, '..', '..', 'package.json'));
  candidates.push(path.resolve(__dirname, '..', 'package.json'));
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const pkg = JSON.parse(readFileSync(p, 'utf8'));
      if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch { /* try next */ }
  }
  return '0.1.0';
}

export function resolveDaemonEntryPath({ repoRoot = '', daemonEntryPath = '' } = {}) {
  const candidates = [];
  if (daemonEntryPath) candidates.push(path.resolve(daemonEntryPath));
  if (repoRoot) {
    const resolvedRoot = path.resolve(repoRoot);
    if (resolvedRoot.toLowerCase().endsWith('.asar')) {
      candidates.push(path.join(`${resolvedRoot}.unpacked`, 'daemon', 'index.mjs'));
      candidates.push(path.join(path.dirname(resolvedRoot), 'daemon', 'index.mjs'));
    }
    candidates.push(path.join(resolvedRoot, 'daemon', 'index.mjs'));
  }
  candidates.push(path.resolve(__dirname, '..', '..', 'daemon', 'index.mjs'));
  candidates.push(path.resolve(__dirname, '..', 'daemon', 'index.mjs'));
  candidates.push(path.resolve(process.cwd(), 'daemon', 'index.mjs'));

  for (const candidate of candidates) {
    try {
      if (
        candidate &&
        !candidate.toLowerCase().includes('.asar\\') &&
        !candidate.toLowerCase().includes('.asar/') &&
        existsSync(candidate)
      ) {
        return candidate;
      }
    } catch { /* ignore */ }
  }
  return null;
}

async function probeHostNode(candidate, env) {
  if (!candidate || typeof candidate !== 'string') return null;
  try {
    const { stdout } = await execFileAsync(candidate, ['-e', SQLITE_PROBE_SCRIPT], {
      env,
      windowsHide: true,
      timeout: 4000,
    });
    const version = String(stdout || '').trim();
    const major = parseNodeMajorVersion(version);
    if (major >= MIN_DAEMON_NODE_MAJOR) {
      return { executable: candidate, version, major };
    }
  } catch {
    return null;
  }
  return null;
}

export async function resolveHostNodeExecutable({ nodePath = '', env = process.env } = {}) {
  if (nodePath === false) return null;
  const cleanEnv = sanitizeChildEnv(env);
  const candidates = [];
  if (nodePath) candidates.push(nodePath);
  if (cleanEnv.MAILUO_NODE_PATH) candidates.push(cleanEnv.MAILUO_NODE_PATH);
  candidates.push('node');

  if (process.platform === 'win32') {
    if (cleanEnv.ProgramFiles) candidates.push(path.join(cleanEnv.ProgramFiles, 'nodejs', 'node.exe'));
    if (cleanEnv['ProgramFiles(x86)']) candidates.push(path.join(cleanEnv['ProgramFiles(x86)'], 'nodejs', 'node.exe'));
    if (cleanEnv.LOCALAPPDATA) candidates.push(path.join(cleanEnv.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
  } else {
    candidates.push('/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node');
  }

  const seen = new Set();
  for (const cand of candidates) {
    const key = String(cand || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const hit = await probeHostNode(key, cleanEnv);
    if (hit) return hit;
  }
  return null;
}

function readLockFile(lockFilePath) {
  if (!lockFilePath || !existsSync(lockFilePath)) return null;
  try {
    const raw = readFileSync(lockFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.endpoint) {
      return parsed;
    }
  } catch { /* invalid or partial lockfile */ }
  return null;
}

async function pingClientHealth(targetClient, timeoutMs = HEALTH_TIMEOUT_MS) {
  let timer = null;
  try {
    const health = await Promise.race([
      Promise.resolve().then(() => targetClient.health({ timeoutMs })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Daemon health check timed out')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return { ok: Boolean(health?.ok), health };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), health: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function parseDaemonStdoutLines(buffer) {
  let remaining = String(buffer || '');
  let readyInfo = null;
  let nl = remaining.indexOf('\n');
  while (nl !== -1) {
    const line = remaining.slice(0, nl).trim();
    remaining = remaining.slice(nl + 1);
    if (line) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.event === 'ready') {
          readyInfo = parsed;
        }
      } catch { /* ignore non-json */ }
    }
    nl = remaining.indexOf('\n');
  }
  if (remaining.length > 65536) {
    remaining = remaining.slice(-4096);
  }
  return { remaining, readyInfo };
}

function killSpawnedChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch { /* ignore */ }
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        detached: true,
      });
      killer.unref?.();
    } catch { /* ignore */ }
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch { /* ignore */ }
  }
}

async function checkDaemonHealth(endpoint, token, timeoutMs = HEALTH_TIMEOUT_MS) {
  const client = createDaemonClient({ endpoint, token: token || null });
  const res = await pingClientHealth(client, timeoutMs);
  return { ...res, client: res.ok ? client : null };
}

function normalizeForwardedEvent(rawEvt, fallbackMeta = null) {
  if (!isPlainObject(rawEvt)) return rawEvt;
  const payload = isPlainObject(rawEvt.payload) ? rawEvt.payload : null;
  const merged = payload ? { ...payload, ...rawEvt } : { ...rawEvt };
  if (fallbackMeta) {
    if (merged.requirementId === undefined && fallbackMeta.requirementId != null) {
      merged.requirementId = fallbackMeta.requirementId;
    }
    if (merged.stage === undefined && fallbackMeta.stage != null) {
      merged.stage = fallbackMeta.stage;
    }
  }
  return merged;
}

/**
 * 内存降级存储适配器（仅当宿主机 Node >= 22 不可用或 Daemon 启动失败时使用，不依赖 node:sqlite）。
 */
function createMemoryStoreFallback() {
  const workspaces = new Map();
  const requirements = new Map();
  const runs = new Map();
  const runEvents = new Map();
  const revisions = new Map();      // revId -> rev
  const stageHeads = new Map();     // `${reqId}\0${stage}` -> revId
  const revVersions = new Map();    // `${reqId}\0${stage}` -> latest version

  function normalizeWsPath(p) {
    const resolved = path.resolve(String(p));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  function ensureWorkspace({ id = null, cwd = '' } = {}) {
    const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
    if (id !== undefined && id !== null && String(id).trim()) {
      const wsId = String(id).trim();
      const existing = workspaces.get(wsId);
      if (existing) {
        if (!existing.rootPath && cleanCwd) {
          existing.rootPath = cleanCwd;
          existing.updatedAt = new Date().toISOString();
        }
        return existing;
      }
      const now = new Date().toISOString();
      const rec = {
        id: wsId,
        rootPath: cleanCwd,
        name: cleanCwd ? (path.basename(cleanCwd) || wsId) : wsId,
        dialect: 'mysql',
        frontendPath: '',
        backendPath: '',
        createdAt: now,
        updatedAt: now,
      };
      workspaces.set(wsId, rec);
      return rec;
    }
    if (!cleanCwd) return null;
    const norm = normalizeWsPath(cleanCwd);
    for (const ws of workspaces.values()) {
      if (ws.rootPath && normalizeWsPath(ws.rootPath) === norm) {
        return ws;
      }
    }
    const now = new Date().toISOString();
    const wsId = createUlid();
    const rec = {
      id: wsId,
      rootPath: cleanCwd,
      name: path.basename(cleanCwd) || wsId,
      dialect: 'mysql',
      frontendPath: '',
      backendPath: '',
      createdAt: now,
      updatedAt: now,
    };
    workspaces.set(wsId, rec);
    return rec;
  }

  function ensureRequirement({
    id,
    workspaceId = null,
    cwd = '',
    name = '',
    slug = '',
    notes = '',
    stage = 'discuss',
  } = {}) {
    if (id === undefined || id === null || !String(id).trim()) return null;
    const reqId = String(id).trim();
    const ws = ensureWorkspace({ id: workspaceId, cwd });
    const existing = requirements.get(reqId);
    if (existing) {
      let touched = false;
      if (!existing.workspaceId && ws?.id) {
        existing.workspaceId = ws.id;
        touched = true;
      }
      if ((!existing.name || existing.name === reqId) && name && String(name).trim()) {
        existing.name = String(name).trim();
        touched = true;
      }
      if ((!existing.slug || existing.slug === reqId) && slug && String(slug).trim()) {
        existing.slug = String(slug).trim();
        touched = true;
      }
      if (!existing.notes && notes && String(notes).trim()) {
        existing.notes = String(notes).trim();
        touched = true;
      }
      if (touched) existing.updatedAt = new Date().toISOString();
      return existing;
    }
    const now = new Date().toISOString();
    const rec = {
      id: reqId,
      workspaceId: ws?.id ?? null,
      slug: (slug && String(slug).trim()) || reqId,
      name: (name && String(name).trim()) || reqId,
      notes: notes ? String(notes) : '',
      stage: String(stage || 'discuss'),
      status: 'active',
      profile: {},
      openQuestions: [],
      createdAt: now,
      updatedAt: now,
    };
    requirements.set(reqId, rec);
    return rec;
  }

  return {
    isMemoryFallback: true,
    ensureWorkspace,
    ensureRequirement,
    getWorkspace: id => workspaces.get(String(id)) || null,
    getRequirement: id => requirements.get(String(id)) || null,
    saveRun(run = {}) {
      const id = run.id ? String(run.id) : createUlid();
      const now = new Date().toISOString();
      const rec = {
        id,
        workspaceId: run.workspaceId ?? null,
        requirementId: run.requirementId ?? null,
        stage: String(run.stage || ''),
        action: String(run.action || ''),
        status: String(run.status || 'queued'),
        provider: String(run.provider || 'pi-cli'),
        model: String(run.model || ''),
        sessionId: run.sessionId ?? null,
        inputTokens: Number(run.inputTokens) || 0,
        outputTokens: Number(run.outputTokens) || 0,
        cacheReadTokens: Number(run.cacheReadTokens) || 0,
        cacheCreationTokens: Number(run.cacheCreationTokens) || 0,
        costUsd: Number(run.costUsd) || 0,
        repairAttempts: Number(run.repairAttempts) || 0,
        error: String(run.error || ''),
        meta: isPlainObject(run.meta) ? run.meta : {},
        startedAt: run.startedAt || now,
        finishedAt: run.finishedAt ?? null,
        updatedAt: now,
      };
      runs.set(id, rec);
      return rec;
    },
    getRun: runId => runs.get(String(runId)) || null,
    updateRun(runId, patch = {}) {
      const cur = runs.get(String(runId));
      if (!cur) return null;
      const next = {
        ...cur,
        ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
        updatedAt: new Date().toISOString(),
      };
      runs.set(String(runId), next);
      return next;
    },
    listRuns(filter = {}) {
      const out = [];
      const targetReqId = filter.requirementId ? String(filter.requirementId) : null;
      for (const r of runs.values()) {
        if (filter.workspaceId && r.workspaceId !== String(filter.workspaceId)) continue;
        if (targetReqId && r.requirementId !== targetReqId && r.meta?.logicalRequirementId !== targetReqId) continue;
        if (filter.stage && r.stage !== String(filter.stage)) continue;
        if (filter.status) {
          if (Array.isArray(filter.status) && !filter.status.includes(r.status)) continue;
          if (typeof filter.status === 'string' && r.status !== filter.status) continue;
        }
        out.push(r);
      }
      const ordered = out.reverse();
      const limit = Number(filter.limit);
      return Number.isFinite(limit) && limit > 0 ? ordered.slice(0, Math.floor(limit)) : ordered;
    },
    appendRunEvent(runId, evt = {}) {
      const id = String(runId);
      const list = runEvents.get(id) || [];
      const seq = Number.isInteger(evt.seq) && evt.seq > 0
        ? evt.seq
        : (list.length ? list[list.length - 1].seq + 1 : 1);
      const saved = {
        runId: id,
        seq,
        type: String(evt.type || 'event'),
        payload: evt.payload !== undefined ? evt.payload : {},
        createdAt: evt.createdAt || new Date().toISOString(),
      };
      list.push(saved);
      if (list.length > 500) list.splice(0, list.length - 500);
      runEvents.set(id, list);
      return saved;
    },
    getRunEvents(runId, sinceSeq = 0) {
      const floor = Math.max(0, Number(sinceSeq) || 0);
      return (runEvents.get(String(runId)) || []).filter(e => e.seq > floor);
    },
    commitRevision({ requirementId, stage, source = 'ai', summary = '', payload = null, lineage = {}, runId = null, confirmed = false } = {}) {
      const reqId = String(requirementId);
      const stageKey = String(stage);
      ensureRequirement({ id: reqId, stage: stageKey });
      const key = `${reqId}\0${stageKey}`;
      const nextVer = (revVersions.get(key) || 0) + 1;
      revVersions.set(key, nextVer);
      const parentRevId = stageHeads.get(key) || null;
      const rev = {
        id: createUlid(),
        requirementId: reqId,
        stage: stageKey,
        version: nextVer,
        parentRevId,
        source: String(source || 'ai'),
        summary: String(summary || ''),
        payload,
        lineage: isPlainObject(lineage) ? lineage : {},
        confirmed: Boolean(confirmed),
        runId: runId ? String(runId) : null,
        createdAt: new Date().toISOString(),
      };
      revisions.set(rev.id, rev);
      stageHeads.set(key, rev.id);
      return rev;
    },
    getStageHead(requirementId, stage) {
      const revId = stageHeads.get(`${requirementId}\0${stage}`);
      return revId ? (revisions.get(revId) || null) : null;
    },
    listRevisions(requirementId, stage = null, limit = 50) {
      if (!requirementId) return [];
      const reqId = String(requirementId);
      const cap = Math.max(1, Math.min(1000, Number(limit) || 50));
      return [...revisions.values()]
        .filter(r => r.requirementId === reqId && (!stage || r.stage === stage))
        .sort((a, b) => b.version - a.version)
        .slice(0, cap);
    },
    confirmRevision(revId, confirmed = true) {
      const rev = revisions.get(String(revId));
      if (!rev) return null;
      rev.confirmed = Boolean(confirmed);
      return rev;
    },
    rollbackStage(requirementId, stage, targetRevId) {
      const target = revisions.get(String(targetRevId));
      if (!target || target.requirementId !== String(requirementId) || target.stage !== String(stage)) {
        throw new Error(`Target revision not found: ${targetRevId}`);
      }
      return this.commitRevision({
        requirementId,
        stage,
        source: 'rollback',
        summary: `Rollback to v${target.version}`,
        payload: target.payload,
        lineage: {
          ...target.lineage,
          rollbackTargetRevId: target.id,
          rollbackTargetVersion: target.version,
        },
      });
    },
  };
}

/**
 * 创建 Electron 主进程与 MaiLuo Daemon 的桥接层。
 * - 优先复用 userDataDir/daemon.lock 中的存活且版本匹配的 Daemon；
 * - 否则用宿主机 Node (>= 22) 以 detached 模式拉起 daemon/index.mjs；
 * - 若宿主机缺少 Node 22+ 或 Daemon 启动失败，自动降级为进程内引擎，保证应用可用。
 */
export function createDaemonBridge({
  userDataDir = '',
  repoRoot = '',
  emitRunEvent = null,
  logger = null,
  nodePath = '',
  daemonEntryPath = '',
  lockWaitTimeoutMs = DEFAULT_LOCK_WAIT_MS,
  port = undefined,
  inProcessProvider = null,
  worktreeManager = null,
  indexer = null,
  repoSync = null,
} = {}) {
  const effectiveRepoSync = repoSync || createRepoSync();
  const effectiveIndexer = indexer || { indexWorkspace, parseExistingSchema, scanApiRoutes };
  const expectedVersion = readPackageVersion(repoRoot);
  const lockFilePath = userDataDir ? path.join(path.resolve(userDataDir), 'daemon.lock') : '';

  let mode = null; // 'daemon' | 'in-process'
  let client = null;
  let endpoint = null;
  let daemonPid = null;
  let daemonVersion = expectedVersion;
  let hostNodeInfo = null;
  let fallbackReason = null;
  let initPromise = null;
  let disposed = false;

  // In-process fallback instances
  let memoryStore = null;
  let inProcessRunner = null;
  let inProcessUnsubscribe = null;

  // Active SSE subscriptions in daemon mode: runId -> { controller, promise }
  const sseSubscriptions = new Map();

  function logInfo(msg, meta) { logger?.info?.(msg, meta); }
  function logWarn(msg, meta) { logger?.warn?.(msg, meta); }

  function forwardEvent(rawEvt, fallbackMeta = null) {
    if (disposed || typeof emitRunEvent !== 'function') return;
    try {
      emitRunEvent(normalizeForwardedEvent(rawEvt, fallbackMeta));
    } catch { /* listener error must not break bridge */ }
  }

  function subscribeRunSse(runId, fallbackMeta = null) {
    if (disposed || mode !== 'daemon' || !client || !runId) return;
    const id = String(runId);
    if (sseSubscriptions.has(id)) return;

    const controller = new AbortController();
    const promise = client.subscribeRunEvents(id, {
      sinceSeq: 0,
      signal: controller.signal,
      onEvent: (evt) => forwardEvent(evt, fallbackMeta),
    }).catch((err) => {
      if (!controller.signal.aborted && !disposed) {
        logWarn('daemon sse stream ended with error', { runId: id, error: err?.message || String(err) });
      }
    }).finally(() => {
      const cur = sseSubscriptions.get(id);
      if (cur && cur.controller === controller) {
        sseSubscriptions.delete(id);
      }
    });

    sseSubscriptions.set(id, { controller, promise });
  }

  function closeAllSseSubscriptions() {
    for (const [runId, entry] of sseSubscriptions.entries()) {
      try { entry.controller.abort(); } catch { /* ignore */ }
      sseSubscriptions.delete(runId);
    }
  }

  async function reconnectActiveRuns() {
    if (!client) return;
    try {
      const active = await client.call('run.list', { status: ['queued', 'running'] });
      if (Array.isArray(active)) {
        for (const run of active) {
          const id = run?.id || run?.runId;
          if (id) {
            subscribeRunSse(id, { requirementId: run.requirementId, stage: run.stage });
          }
        }
      }
    } catch (err) {
      logWarn('reconnect active runs failed', { error: err?.message || String(err) });
    }
  }

  async function tryReuseExistingDaemon() {
    if (disposed || !lockFilePath) return false;
    const lock = readLockFile(lockFilePath);
    if (!lock) return false;

    const probe = await checkDaemonHealth(lock.endpoint, lock.token || null);
    if (disposed) return false;
    if (!probe.ok || !probe.health) {
      try { unlinkSync(lockFilePath); } catch { /* ignore stale lock */ }
      return false;
    }

    const liveVersion = probe.health.version || lock.version || '';
    // Development builds may share a version while the detached daemon still speaks the old protocol.
    const outdatedQueue = expectedVersion === '1.4.1' && liveVersion === expectedVersion
      && probe.health.taskRecovery !== true && probe.health.activeRuns === 0
      && probe.health.pid === lock.pid && Number.isInteger(lock.pid) && lock.pid > 1 && lock.pid !== process.pid;
    if (outdatedQueue || (expectedVersion && liveVersion && liveVersion !== expectedVersion)) {
      const activeRuns = Number(probe.health.activeRuns) || 0;
      logWarn('daemon version mismatch', { expected: expectedVersion, actual: liveVersion, activeRuns });
      if (activeRuns === 0 && (probe.health.pid || lock.pid)) {
        try { process.kill(Number(probe.health.pid || lock.pid), 'SIGTERM'); } catch { /* ignore */ }
        for (let i = 0; i < 10; i += 1) {
          await sleep(100);
          if (disposed) return false;
          if (!existsSync(lockFilePath)) break;
        }
        try { if (existsSync(lockFilePath)) unlinkSync(lockFilePath); } catch { /* ignore */ }
        return false;
      }
      // Active runs exist on the shared endpoint; reuse until they complete rather than colliding on pipe/socket.
    }

    if (disposed) return false;
    mode = 'daemon';
    client = probe.client;
    endpoint = lock.endpoint;
    daemonPid = probe.health.pid || lock.pid || null;
    daemonVersion = liveVersion || expectedVersion;
    fallbackReason = null;
    logInfo('reused existing mailuo daemon', { pid: daemonPid, endpoint, version: daemonVersion });
    await reconnectActiveRuns();
    return !disposed;
  }

  async function spawnDetachedDaemon(nodeInfo, daemonEntry) {
    const cleanEnv = sanitizeChildEnv(process.env);
    const args = [daemonEntry];
    if (userDataDir) args.push('--data-dir', path.resolve(userDataDir));
    if (lockFilePath) args.push('--lock-file', lockFilePath);
    if (port !== undefined && port !== null && Number.isFinite(Number(port))) {
      args.push('--port', String(Number(port)));
    }

    const child = spawn(nodeInfo.executable, args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: cleanEnv,
      cwd: path.dirname(path.dirname(daemonEntry)),
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let readyInfo = null;
    let exitedEarly = null;
    let started = false;

    const onStdout = (chunk) => {
      const parsed = parseDaemonStdoutLines(stdoutBuf + String(chunk));
      stdoutBuf = parsed.remaining;
      if (parsed.readyInfo) readyInfo = parsed.readyInfo;
    };
    const onStderr = (chunk) => {
      if (stderrBuf.length < 8192) stderrBuf += String(chunk);
    };
    const onExit = (code, sig) => {
      exitedEarly = new Error(`Daemon exited early (${code ?? sig})${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`);
    };
    const onError = (err) => {
      exitedEarly = err;
    };

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
    child.once('error', onError);

    const deadline = Date.now() + Math.max(500, Number(lockWaitTimeoutMs) || DEFAULT_LOCK_WAIT_MS);
    try {
      while (Date.now() < deadline) {
        if (exitedEarly) throw exitedEarly;
        if (disposed) throw new Error('Daemon bridge disposed while starting');

        const lock = lockFilePath ? readLockFile(lockFilePath) : null;
        const targetEndpoint = lock?.endpoint || readyInfo?.endpoint;
        if (targetEndpoint) {
          const probe = await checkDaemonHealth(targetEndpoint, lock?.token || null, 800);
          if (disposed) throw new Error('Daemon bridge disposed while starting');
          if (probe.ok && probe.health) {
            mode = 'daemon';
            client = probe.client;
            endpoint = targetEndpoint;
            daemonPid = probe.health.pid || lock?.pid || readyInfo?.pid || child.pid;
            daemonVersion = probe.health.version || lock?.version || readyInfo?.version || expectedVersion;
            fallbackReason = null;
            started = true;
            logInfo('spawned detached mailuo daemon', { pid: daemonPid, endpoint, node: nodeInfo.version });
            return true;
          }
        }
        await sleep(60);
      }
      throw new Error(`Timed out waiting for daemon lock/ready after ${lockWaitTimeoutMs}ms${stderrBuf ? ` (${stderrBuf.trim()})` : ''}`);
    } finally {
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      if (!started) {
        killSpawnedChild(child);
      }
      child.unref?.();
    }
  }

  function startInProcessFallback(reason) {
    if (disposed) return;
    mode = 'in-process';
    client = null;
    endpoint = null;
    daemonPid = process.pid;
    daemonVersion = expectedVersion;
    fallbackReason = reason || 'Host Node >= 22 unavailable';

    if (!memoryStore) {
      memoryStore = createMemoryStoreFallback();
    }
    if (!inProcessRunner) {
      const provider = inProcessProvider || createPiCliProvider();
      const wt = worktreeManager || createWorktreeManager();
      inProcessRunner = createStageRunner({
        store: memoryStore,
        provider,
        worktreeManager: wt,
        indexer: effectiveIndexer,
      });
      if (typeof inProcessRunner.on === 'function') {
        const listener = (evt) => forwardEvent(evt);
        inProcessRunner.on('event', listener);
        inProcessUnsubscribe = () => inProcessRunner.off?.('event', listener);
      }
    }

    logWarn('daemon-bridge running in in-process fallback mode', { reason: fallbackReason });
  }

  async function initInternal() {
    if (disposed) return { mode: 'disposed', ready: false };

    if (await tryReuseExistingDaemon()) {
      if (disposed) return { mode: 'disposed', ready: false };
      return { mode, ready: true, pid: daemonPid, endpoint, version: daemonVersion };
    }
    if (disposed) return { mode: 'disposed', ready: false };

    const daemonEntry = resolveDaemonEntryPath({ repoRoot, daemonEntryPath });
    if (!daemonEntry) {
      if (disposed) return { mode: 'disposed', ready: false };
      startInProcessFallback('daemon/index.mjs not found on disk');
      return { mode, ready: true, pid: daemonPid, endpoint, version: daemonVersion };
    }

    hostNodeInfo = await resolveHostNodeExecutable({ nodePath });
    if (disposed) return { mode: 'disposed', ready: false };
    if (!hostNodeInfo) {
      startInProcessFallback('Host Node.js >= 22 with node:sqlite not found');
      return { mode, ready: true, pid: daemonPid, endpoint, version: daemonVersion };
    }

    try {
      await spawnDetachedDaemon(hostNodeInfo, daemonEntry);
      if (disposed) return { mode: 'disposed', ready: false };
      return { mode, ready: true, pid: daemonPid, endpoint, version: daemonVersion };
    } catch (err) {
      if (disposed) return { mode: 'disposed', ready: false };
      startInProcessFallback(err?.message || String(err));
      return { mode, ready: true, pid: daemonPid, endpoint, version: daemonVersion };
    }
  }

  async function ensureReady() {
    if (disposed) {
      throw new Error('Daemon bridge has been disposed');
    }
    if (!initPromise) {
      initPromise = initInternal().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    await initPromise;
    if (disposed) {
      throw new Error('Daemon bridge has been disposed');
    }
  }

  async function dispatch(rpcMethod, rpcParams, inProcessFn) {
    await ensureReady();
    if (mode !== 'daemon' || !client) {
      return await inProcessFn();
    }
    const failedClient = client;
    const failedInit = initPromise;
    try {
      return await failedClient.call(rpcMethod, rpcParams);
    } catch (err) {
      const code = err?.code || '';
      if (!TRANSIENT_SOCKET_CODES.has(code)) {
        throw err;
      }
      logWarn('daemon connection lost, reinitializing', { method: rpcMethod, error: err?.message });
      if (client === failedClient) {
        closeAllSseSubscriptions();
        mode = null;
        client = null;
        endpoint = null;
        if (initPromise === failedInit) {
          initPromise = null;
        }
      }
      await ensureReady();
      if (mode === 'daemon' && client) {
        return await client.call(rpcMethod, rpcParams);
      }
      if (mode === 'in-process') {
        return await inProcessFn();
      }
      throw err;
    }
  }

  async function exportInProcess(payload = {}) {
    const p = isPlainObject(payload) ? payload : {};
    let enriched = { ...p };
    if (p.requirementId && memoryStore) {
      const req = memoryStore.getRequirement(p.requirementId);
      if (req) {
        const ws = req.workspaceId ? memoryStore.getWorkspace(req.workspaceId) : null;
        const dbHead = memoryStore.getStageHead(req.id, 'dbDesign');
        const discussHead = memoryStore.getStageHead(req.id, 'discuss');
        let fallbackDraftText = req.notes || '';
        if (discussHead?.payload != null) {
          const rawDraft = isPlainObject(discussHead.payload)
            ? (discussHead.payload.draft ?? discussHead.payload)
            : null;
          const normalizedDraft = isPlainObject(rawDraft) && Array.isArray(rawDraft.entries)
            ? { goal: { entries: rawDraft.entries } }
            : rawDraft;
          const compiledText = normalizedDraft ? compileDraftSummary(normalizedDraft).text : '';
          fallbackDraftText = compiledText
            || (isPlainObject(discussHead.payload)
              ? String(discussHead.payload.summary || discussHead.payload.text || JSON.stringify(discussHead.payload))
              : String(discussHead.payload));
        }
        enriched = {
          ...p,
          repoRoot: p.repoRoot || ws?.rootPath || '',
          slug: p.slug || req.slug,
          requirement: p.requirement !== undefined ? p.requirement : req,
          dbDesign: p.dbDesign !== undefined ? p.dbDesign : (dbHead?.payload ?? null),
          draftText: p.draftText !== undefined ? p.draftText : fallbackDraftText,
        };
      }
    }
    return await effectiveRepoSync.exportRequirementToRepo(enriched);
  }

  async function runStart(payload = {}) {
    const p = isPlainObject(payload) ? payload : {};
    // Older daemons must reject the new operation instead of executing a full stage in the source directory.
    const res = await dispatch(p.recovery ? 'run.plan.recover' : p.taskQueue ? 'run.plan' : 'run.start', p, async () => {
      if (p.requirementId && memoryStore) {
        memoryStore.ensureRequirement({
          id: p.requirementId,
          workspaceId: p.workspaceId,
          cwd: p.cwd || p.repoRoot || '',
          name: p.requirementName || '',
          slug: p.slug || '',
          notes: p.notes || '',
          stage: p.stage || 'discuss',
        });
      }
      return await inProcessRunner.startRun(p);
    });
    if (mode === 'daemon' && res?.ok !== false) {
      const runId = res?.runId || res?.id || res?.activeRunId;
      if (runId) {
        subscribeRunSse(runId, { requirementId: p.requirementId, stage: p.stage });
      }
    }
    return res;
  }

  async function runCancel(payload = {}) {
    const runId = typeof payload === 'string' ? payload : (payload?.runId || payload?.id);
    if (!runId) {
      throw new Error('run.cancel requires runId');
    }
    const rpcParams = typeof payload === 'string'
      ? { runId }
      : { ...(isPlainObject(payload) ? payload : {}), runId };
    return await dispatch('run.cancel', rpcParams, () => inProcessRunner.cancelRun(runId, payload));
  }

  async function runList(payload = {}) {
    const p = isPlainObject(payload) ? payload : {};
    return await dispatch('run.list', p, () => memoryStore.listRuns(p));
  }

  async function runEvents(payload = {}) {
    const runId = typeof payload === 'string' ? payload : (payload?.runId || payload?.id);
    if (!runId) {
      throw new Error('run.events requires runId');
    }
    const sinceSeq = Number(payload?.sinceSeq) || 0;
    return await dispatch('run.events', { runId, sinceSeq }, () => memoryStore.getRunEvents(runId, sinceSeq));
  }

  async function revisionsList(payload = {}) {
    const p = isPlainObject(payload) ? payload : {};
    if (!p.requirementId) {
      throw new Error('revision.list requires requirementId');
    }
    return await dispatch('revision.list', p, () => memoryStore.listRevisions(p.requirementId, p.stage ?? null, p.limit));
  }

  async function revisionRollback(payload = {}) {
    const p = isPlainObject(payload) ? payload : {};
    if (!p.requirementId || !p.stage || !p.targetRevId) {
      throw new Error('revision.rollback requires requirementId, stage, and targetRevId');
    }
    return await dispatch('revision.rollback', p, () => memoryStore.rollbackStage(p.requirementId, p.stage, p.targetRevId));
  }

  async function workspaceIndex(payload = {}) {
    const rootPath = typeof payload === 'string' ? payload : (payload?.rootPath ?? payload?.root ?? '');
    if (!rootPath || typeof rootPath !== 'string' || !rootPath.trim()) {
      throw new Error('workspaceIndex requires rootPath');
    }
    return await dispatch('index.workspace', { rootPath }, () => effectiveIndexer.indexWorkspace(rootPath));
  }

  async function repoExport(payload = {}) {
    const p = isPlainObject(payload) ? payload : {};
    return await dispatch('repo.export', p, () => exportInProcess(p));
  }

  async function daemonStatus() {
    if (disposed) {
      return { ok: false, ready: false, mode: 'disposed', error: 'Daemon bridge disposed' };
    }
    try {
      await ensureReady();
    } catch (err) {
      if (disposed) {
        return { ok: false, ready: false, mode: 'disposed', error: 'Daemon bridge disposed' };
      }
      throw err;
    }
    if (disposed) {
      return { ok: false, ready: false, mode: 'disposed', error: 'Daemon bridge disposed' };
    }
    if (mode === 'daemon' && client) {
      const probe = await pingClientHealth(client, HEALTH_TIMEOUT_MS);
      if (probe.ok && probe.health) {
        return {
          ok: true,
          ready: true,
          mode: 'daemon',
          pid: probe.health.pid || daemonPid,
          endpoint,
          version: probe.health.version || daemonVersion,
          activeRuns: Number(probe.health.activeRuns) || 0,
          hostNode: hostNodeInfo ? hostNodeInfo.version : null,
          fallbackReason: null,
        };
      }
      return {
        ok: false,
        ready: false,
        mode: 'daemon',
        endpoint,
        error: probe.error || 'Daemon health check failed',
      };
    }

    return {
      ok: true,
      ready: true,
      mode: mode || 'in-process',
      pid: daemonPid || process.pid,
      endpoint: null,
      version: daemonVersion,
      activeRuns: inProcessRunner ? inProcessRunner.getActiveRunCount() : 0,
      hostNode: hostNodeInfo ? hostNodeInfo.version : null,
      fallbackReason,
    };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    closeAllSseSubscriptions();
    if (inProcessUnsubscribe) {
      try { inProcessUnsubscribe(); } catch { /* ignore */ }
      inProcessUnsubscribe = null;
    }
    if (inProcessRunner && typeof inProcessRunner.dispose === 'function') {
      try {
        await inProcessRunner.dispose();
      } catch { /* ignore */ }
    }
    // When mode === 'daemon', intentionally keep the detached daemon alive so background runs survive UI restarts.
  }

  return {
    init: ensureReady,
    ensureReady,
    getMode: () => mode,
    getClient: () => client,
    runStart,
    runCancel,
    runList,
    runEvents,
    revisionsList,
    revisionRollback,
    workspaceIndex,
    repoExport,
    daemonStatus,
    dispose,
  };
}
