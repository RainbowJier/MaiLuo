import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileDraftSummary } from '../shared/context-compiler.mjs';
import { createPiCliProvider } from './agent-provider.mjs';
import { createRepoSync } from './repo-sync.mjs';
import { createDaemonServer } from './server.mjs';
import { createSqliteStore } from './sqlite-store.mjs';
import {
  buildEventPayload,
  createStageLinter,
  createStageRunner,
  createStageValidator,
  enforceToolPolicy,
  extractUsageStats,
} from './stage-runner.mjs';
import { indexWorkspace, parseExistingSchema, scanApiRoutes } from './workspace-indexer.mjs';
import { createWorktreeManager } from './worktree.mjs';

export {
  buildEventPayload,
  createStageLinter,
  createStageRunner,
  createStageValidator,
  enforceToolPolicy,
  extractUsageStats,
};

/**
 * MaiLuo Daemon 独立启动入口：
 *   node daemon/index.mjs --data-dir=... --lock-file=...
 *
 * 自动打开 SQLite WAL 数据库，必要时无损迁移 v1.2 JSON 数据，启动本地 HTTP/JSON-RPC/SSE 服务，
 * 写入 daemon.lock，并响应 SIGINT/SIGTERM 优雅关闭。
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function readPackageVersion() {
  try {
    const pkgPath = path.resolve(__dirname, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg && typeof pkg.version === 'string') return pkg.version;
  } catch { /* fallback */ }
  return '0.1.0';
}

export function defaultDataDir() {
  if (process.env.MAILUO_DATA_DIR) {
    return path.resolve(process.env.MAILUO_DATA_DIR);
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'MaiLuo');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'MaiLuo');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'MaiLuo');
}

export function defaultEndpoint(dataDir) {
  const resolved = path.resolve(dataDir);
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\mailuo-${hash}`;
  }
  return path.join(resolved, 'daemon.sock');
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dataDir: null,
    dbPath: null,
    lockFile: null,
    endpoint: null,
    host: null,
    port: null,
    token: undefined,
    noToken: false,
    idleTimeoutMs: 0,
    migrateLegacy: true,
    version: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;

    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const hasInline = eq !== -1;
    const nextVal = () => {
      if (hasInline) return arg.slice(eq + 1);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        i += 1;
        return argv[i];
      }
      return '';
    };

    switch (key) {
      case 'data-dir':
        opts.dataDir = nextVal();
        break;
      case 'db-path':
        opts.dbPath = nextVal();
        break;
      case 'lock-file':
        opts.lockFile = nextVal();
        break;
      case 'endpoint':
        opts.endpoint = nextVal();
        break;
      case 'host':
        opts.host = nextVal();
        break;
      case 'port':
        opts.port = Number(nextVal());
        break;
      case 'token':
        opts.token = nextVal();
        break;
      case 'no-token':
        opts.noToken = true;
        break;
      case 'idle-timeout':
      case 'idle-timeout-ms':
        opts.idleTimeoutMs = Number(nextVal()) || 0;
        break;
      case 'no-migrate-legacy':
        opts.migrateLegacy = false;
        break;
      case 'migrate-legacy':
        opts.migrateLegacy = nextVal() !== 'false';
        break;
      case 'version':
        opts.version = nextVal();
        break;
      default:
        break;
    }
  }

  return opts;
}

/**
 * 启动 SQLite 存储 + Daemon HTTP 服务，返回运行句柄与 shutdown() 方法。
 */
export async function startDaemon(options = {}) {
  const dataDir = path.resolve(options.dataDir || defaultDataDir());
  mkdirSync(dataDir, { recursive: true });

  const dbPath = path.resolve(options.dbPath || path.join(dataDir, 'mailuo.db'));
  const lockFile = options.lockFile === false
    ? null
    : path.resolve(options.lockFile || path.join(dataDir, 'daemon.lock'));

  let endpoint = options.endpoint;
  if (!endpoint) {
    if (options.port !== null && options.port !== undefined && Number.isFinite(Number(options.port))) {
      endpoint = { host: options.host || '127.0.0.1', port: Number(options.port) };
    } else {
      endpoint = defaultEndpoint(dataDir);
    }
  }

  const token = options.noToken
    ? null
    : (options.token !== undefined && options.token !== null && options.token !== ''
        ? String(options.token)
        : (process.env.MAILUO_DAEMON_TOKEN || randomBytes(24).toString('hex')));

  const version = options.version || readPackageVersion();
  const ownsStore = !options.store;
  const store = options.store || await createSqliteStore(dbPath);

  let migration = null;
  if (options.migrateLegacy !== false && typeof store.migrateFromLegacyJson === 'function') {
    migration = store.migrateFromLegacyJson(dataDir);
  }
  // 重启即恢复：把上一进程遗留的 queued/running run 收敛为 failed，
  // 否则僵尸 run 会钉死 SSE 订阅并让空闲退出永不触发。
  let orphanRecovery = null;
  try {
    if (options.recoverOrphans !== false && typeof store.recoverOrphanedRuns === 'function') {
      orphanRecovery = store.recoverOrphanedRuns();
    }
  } catch (err) {
    if (ownsStore) store.close();
    throw err;
  }

  const provider = options.provider || createPiCliProvider();
  const worktreeManager = options.worktreeManager || createWorktreeManager();
  const indexer = options.indexer || { indexWorkspace, parseExistingSchema, scanApiRoutes };
  const baseRepoSync = options.repoSync || createRepoSync();
  const repoSync = {
    ...baseRepoSync,
    async exportRequirementToRepo(params = {}) {
      if (!isPlainObject(params) || !params.requirementId || typeof store.getRequirement !== 'function') {
        return await baseRepoSync.exportRequirementToRepo(params);
      }
      const req = store.getRequirement(params.requirementId);
      if (!req) {
        return await baseRepoSync.exportRequirementToRepo(params);
      }
      const ws = req.workspaceId && typeof store.getWorkspace === 'function'
        ? store.getWorkspace(req.workspaceId)
        : null;
      const dbHead = typeof store.getStageHead === 'function' ? store.getStageHead(req.id, 'dbDesign') : null;
      const discussHead = typeof store.getStageHead === 'function' ? store.getStageHead(req.id, 'discuss') : null;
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
      const enriched = {
        ...params,
        repoRoot: params.repoRoot || ws?.rootPath || '',
        slug: params.slug || req.slug,
        requirement: params.requirement !== undefined ? params.requirement : req,
        dbDesign: params.dbDesign !== undefined ? params.dbDesign : (dbHead?.payload ?? null),
        draftText: params.draftText !== undefined ? params.draftText : fallbackDraftText,
      };
      return await baseRepoSync.exportRequirementToRepo(enriched);
    },
  };
  const ownsRunner = !options.runner;
  const runner = options.runner || createStageRunner({
    store,
    provider,
    providers: options.providers,
    worktreeManager,
    indexer,
    maxConcurrency: options.maxConcurrency,
    conflictPolicy: options.conflictPolicy,
  });

  let daemon = null;
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (daemon) {
        await daemon.close();
      }
    } finally {
      if (ownsRunner && typeof runner?.dispose === 'function') {
        await runner.dispose().catch(() => {});
      }
      if (ownsStore && typeof store.close === 'function') {
        store.close();
      }
    }
  }

  daemon = createDaemonServer({
    store,
    runner,
    indexer,
    repoSync,
    endpoint,
    token,
    idleTimeoutMs: Number(options.idleTimeoutMs) || 0,
    onIdle: async () => {
      try {
        await shutdown();
      } finally {
        if (typeof options.onIdle === 'function') {
          await options.onIdle();
        }
      }
    },
    lockFile,
    version,
  });

  let info;
  try {
    info = await daemon.start();
  } catch (err) {
    if (ownsRunner && typeof runner?.dispose === 'function') {
      await runner.dispose().catch(() => {});
    }
    if (ownsStore && typeof store.close === 'function') {
      store.close();
    }
    throw err;
  }

  return {
    store,
    runner,
    provider,
    worktreeManager,
    indexer,
    repoSync,
    daemon,
    info,
    token,
    dataDir,
    dbPath,
    lockFile: info.lockFile,
    migration,
    orphanRecovery,
    shutdown,
  };
}

function isMainModule() {
  if (process.versions?.electron) return false;
  if (!process.argv[1]) return false;
  try {
    // Windows 上 argv 常见小写盘符（d:\...）而 fileURLToPath 产大写（D:\...），
    // 经 realpathSync 规范后再按平台大小写折叠比较。
    const resolveReal = (p) => {
      try { return realpathSync(p); } catch { return path.resolve(p); }
    };
    const a = resolveReal(process.argv[1]);
    const b = resolveReal(__filename);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.stdout?.on?.('error', () => {});
  process.stderr?.on?.('error', () => {});
  const cliOpts = parseCliArgs(process.argv.slice(2));
  startDaemon({
    ...cliOpts,
    onIdle: () => {
      process.exit(0);
    },
  }).then((runtime) => {
    let exiting = false;
    const handleSignal = (sig) => {
      if (exiting) return;
      exiting = true;
      runtime.shutdown()
        .catch((err) => {
          process.stderr.write(`[mailuo-daemon] shutdown error (${sig}): ${err?.message || err}\n`);
        })
        .finally(() => {
          process.exit(0);
        });
    };

    process.on('SIGINT', () => handleSignal('SIGINT'));
    process.on('SIGTERM', () => handleSignal('SIGTERM'));
    if (process.platform === 'win32') {
      process.on('SIGBREAK', () => handleSignal('SIGBREAK'));
    }

    process.stdout.write(`${JSON.stringify({
      event: 'ready',
      pid: process.pid,
      endpoint: runtime.info.endpoint,
      lockFile: runtime.lockFile,
      version: runtime.info.version,
      migrated: Boolean(runtime.migration?.migrated),
    })}\n`);
  }).catch((err) => {
    process.stderr.write(`[mailuo-daemon] failed to start: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
