import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalizeSessions, GUIDE_KEYS, isDiscussionComplete } from '../src/session-key.js';

/**
 * MaiLuo Daemon SQLite 存储层（基于 Node 22+/24 内置 node:sqlite，零外部依赖）。
 *
 * 设计要点：
 * - 动态加载 `node:sqlite`，避免在旧版 Node 或打包静态分析阶段提前报错；
 * - 启用 WAL 模式与外键约束（PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;）；
 * - 7 张核心表：workspaces / requirements / runs / artifact_revisions /
 *   requirement_stage_heads / run_events / canvas_layouts；
 * - artifact_revisions 不可变追加，回滚通过新增 source='rollback' 版本实现，永不破坏历史；
 * - 支持从 v1.2 遗留的 config.json / sessions.json / layouts.json 事务性无损迁移并备份至 backup-v1/。
 */

const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TERMINAL_RUN_STATUSES = new Set([
  'completed', 'succeeded', 'done', 'failed', 'error', 'canceled', 'cancelled',
]);
const STAGE_SLOTS = ['dbDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement'];

let ulidLastTime = -1;
const ulidLastRand = new Uint8Array(16);

function randomBase32Digits() {
  const bytes = randomBytes(10);
  const digits = new Uint8Array(16);
  for (let chunk = 0; chunk < 2; chunk += 1) {
    const b0 = bytes[chunk * 5];
    const b1 = bytes[chunk * 5 + 1];
    const b2 = bytes[chunk * 5 + 2];
    const b3 = bytes[chunk * 5 + 3];
    const b4 = bytes[chunk * 5 + 4];
    const o = chunk * 8;
    digits[o] = (b0 >>> 3) & 31;
    digits[o + 1] = ((b0 << 2) | (b1 >>> 6)) & 31;
    digits[o + 2] = (b1 >>> 1) & 31;
    digits[o + 3] = ((b1 << 4) | (b2 >>> 4)) & 31;
    digits[o + 4] = ((b2 << 1) | (b3 >>> 7)) & 31;
    digits[o + 5] = (b3 >>> 2) & 31;
    digits[o + 6] = ((b3 << 3) | (b4 >>> 5)) & 31;
    digits[o + 7] = b4 & 31;
  }
  return digits;
}

function incrementDigits(digits) {
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    if (digits[i] < 31) {
      digits[i] += 1;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

/**
 * 零依赖单调 ULID 生成器（48-bit 毫秒时间戳 + 80-bit 加密随机，Crockford Base32 26 字符）。
 * 同一毫秒内单调递增，保证按字典序严格可排。
 */
export function createUlid(now) {
  const explicit = now !== undefined && now !== null;
  let ts = explicit ? Math.floor(Number(now)) : Date.now();
  if (!Number.isFinite(ts) || ts < 0) ts = Date.now();

  let rand;
  if (!explicit && ts <= ulidLastTime) {
    ts = ulidLastTime;
    if (!incrementDigits(ulidLastRand)) {
      ts += 1;
      ulidLastTime = ts;
      const fresh = randomBase32Digits();
      ulidLastRand.set(fresh);
    }
    rand = ulidLastRand;
  } else if (explicit && ts === ulidLastTime) {
    if (!incrementDigits(ulidLastRand)) {
      ts += 1;
      ulidLastTime = ts;
      const fresh = randomBase32Digits();
      ulidLastRand.set(fresh);
    }
    rand = ulidLastRand;
  } else {
    rand = randomBase32Digits();
    if (!explicit || ts > ulidLastTime) {
      ulidLastTime = ts;
      ulidLastRand.set(rand);
    }
  }

  let t = ts;
  const chars = new Array(26);
  for (let i = 9; i >= 0; i -= 1) {
    chars[i] = CROCKFORD_BASE32[t % 32];
    t = Math.floor(t / 32);
  }
  for (let i = 0; i < 16; i += 1) {
    chars[10 + i] = CROCKFORD_BASE32[rand[i]];
  }
  return chars.join('');
}

function nowIso() {
  return new Date().toISOString();
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.length) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toJsonString(value, fallback = '{}') {
  if (value === undefined) return fallback;
  return JSON.stringify(value);
}

function makeSlug(name, fallbackId) {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii.length >= 2) return ascii;
  const suffix = String(fallbackId || createUlid()).toLowerCase().slice(-8);
  return `req-${suffix}`;
}

function hydrateWorkspace(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    frontendPath: row.frontend_path,
    backendPath: row.backend_path,
    dialect: row.dialect,
    settings: safeJsonParse(row.settings_json, {}),
    activeRequirementId: row.active_requirement_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateRequirement(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    name: row.name,
    notes: row.notes,
    stage: row.stage,
    status: row.status,
    claudeSessionId: row.claude_session_id ?? null,
    profile: safeJsonParse(row.profile_json, {}),
    guideStep: Number(row.guide_step) || 0,
    openQuestions: safeJsonParse(row.open_questions_json, []),
    metadata: safeJsonParse(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateRevision(row) {
  if (!row) return null;
  return {
    id: row.id,
    requirementId: row.requirement_id,
    stage: row.stage,
    version: Number(row.version),
    parentRevId: row.parent_rev_id ?? null,
    source: row.source,
    summary: row.summary,
    payload: safeJsonParse(row.payload_json, null),
    lineage: safeJsonParse(row.lineage_json, {}),
    confirmed: Boolean(row.confirmed),
    runId: row.run_id ?? null,
    createdAt: row.created_at,
  };
}

function hydrateRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? null,
    requirementId: row.requirement_id ?? null,
    stage: row.stage,
    action: row.action,
    status: row.status,
    provider: row.provider,
    model: row.model,
    sessionId: row.session_id ?? null,
    inputTokens: Number(row.input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    cacheReadTokens: Number(row.cache_read_tokens) || 0,
    cacheCreationTokens: Number(row.cache_creation_tokens) || 0,
    costUsd: Number(row.cost_usd) || 0,
    repairAttempts: Number(row.repair_attempts) || 0,
    error: row.error,
    meta: safeJsonParse(row.meta_json, {}),
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
    updatedAt: row.updated_at,
  };
}

function hydrateRunEvent(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    seq: Number(row.seq),
    type: row.type,
    payload: safeJsonParse(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

function hydrateLayout(row) {
  if (!row) return null;
  return {
    requirementId: row.requirement_id,
    viewKey: row.view_key,
    nodes: safeJsonParse(row.nodes_json, {}),
    viewport: safeJsonParse(row.viewport_json, {}),
    updatedAt: row.updated_at,
  };
}

function hasDiscussContent(session) {
  const draft = session?.draft;
  if (draft && typeof draft === 'object') {
    for (const key of GUIDE_KEYS) {
      const step = draft[key];
      if (!step) continue;
      if ((step.entries && step.entries.length > 0) ||
          (step.version && step.version > 0) ||
          (step.proposals && Object.keys(step.proposals).length > 0) ||
          (step.objections && step.objections.length > 0) ||
          (step.log && step.log.length > 0)) {
        return true;
      }
    }
  }
  const guide = session?.guide;
  if (guide && typeof guide === 'object') {
    for (const key of GUIDE_KEYS) {
      if (String(guide[key] || '').trim()) return true;
    }
  }
  const profile = session?.profile;
  if (profile && typeof profile === 'object') {
    if (profile.goal || profile.background || profile.scope || profile.constraints ||
        (Array.isArray(profile.acceptance) && profile.acceptance.length > 0)) {
      return true;
    }
  }
  return false;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  root_path TEXT NOT NULL UNIQUE,
  frontend_path TEXT NOT NULL DEFAULT '',
  backend_path TEXT NOT NULL DEFAULT '',
  dialect TEXT NOT NULL DEFAULT 'mysql',
  settings_json TEXT NOT NULL DEFAULT '{}',
  active_requirement_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'discuss',
  status TEXT NOT NULL DEFAULT 'idle',
  claude_session_id TEXT,
  profile_json TEXT NOT NULL DEFAULT '{}',
  guide_step INTEGER NOT NULL DEFAULT 0,
  open_questions_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requirements_workspace
  ON requirements(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  requirement_id TEXT REFERENCES requirements(id) ON DELETE CASCADE,
  stage TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  provider TEXT NOT NULL DEFAULT 'pi-cli',
  model TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  repair_attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_requirement
  ON runs(requirement_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status
  ON runs(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS artifact_revisions (
  id TEXT PRIMARY KEY,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  version INTEGER NOT NULL,
  parent_rev_id TEXT REFERENCES artifact_revisions(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'ai',
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  lineage_json TEXT NOT NULL DEFAULT '{}',
  confirmed INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (requirement_id, stage, version)
);
CREATE INDEX IF NOT EXISTS idx_revisions_req_stage
  ON artifact_revisions(requirement_id, stage, version DESC);
CREATE INDEX IF NOT EXISTS idx_revisions_run
  ON artifact_revisions(run_id);

CREATE TABLE IF NOT EXISTS requirement_stage_heads (
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  head_rev_id TEXT NOT NULL REFERENCES artifact_revisions(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (requirement_id, stage)
);

CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS canvas_layouts (
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  view_key TEXT NOT NULL,
  nodes_json TEXT NOT NULL DEFAULT '{}',
  viewport_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (requirement_id, view_key)
);

CREATE TABLE IF NOT EXISTS store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/**
 * 创建并初始化 SQLite WAL 存储实例。
 * @param {string} dbPath 数据库文件路径，或 ':memory:'
 */
export async function createSqliteStore(dbPath) {
  if (!dbPath || typeof dbPath !== 'string') {
    throw new Error('createSqliteStore requires a valid dbPath');
  }
  const { DatabaseSync } = await import('node:sqlite');
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;'); // 每个流式事件一提交，FULL 会在 Windows 上逐次 fsync 卡顿
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);

  let closed = false;
  let txDepth = 0;

  function withTransaction(fn) {
    if (txDepth === 0) {
      db.exec('BEGIN IMMEDIATE');
      txDepth += 1;
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      } finally {
        txDepth -= 1;
      }
    }
    const savepoint = `sp_${txDepth}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    txDepth += 1;
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (err) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`); } catch { /* ignore */ }
      try { db.exec(`RELEASE SAVEPOINT ${savepoint}`); } catch { /* ignore */ }
      throw err;
    } finally {
      txDepth -= 1;
    }
  }

  // Prepared statements
  const stmts = {
    getWorkspaceById: db.prepare('SELECT * FROM workspaces WHERE id = ?'),
    getWorkspaceByRoot: db.prepare('SELECT * FROM workspaces WHERE root_path = ?'),
    listWorkspaces: db.prepare('SELECT * FROM workspaces ORDER BY updated_at DESC, id DESC'),
    insertWorkspace: db.prepare(`
      INSERT INTO workspaces (
        id, name, root_path, frontend_path, backend_path, dialect,
        settings_json, active_requirement_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateWorkspace: db.prepare(`
      UPDATE workspaces SET
        name = ?, root_path = ?, frontend_path = ?, backend_path = ?, dialect = ?,
        settings_json = ?, active_requirement_id = ?, updated_at = ?
      WHERE id = ?
    `),
    deleteWorkspace: db.prepare('DELETE FROM workspaces WHERE id = ?'),
    clearActiveReq: db.prepare('UPDATE workspaces SET active_requirement_id = NULL WHERE active_requirement_id = ?'),

    insertRequirement: db.prepare(`
      INSERT INTO requirements (
        id, workspace_id, slug, name, notes, stage, status, claude_session_id,
        profile_json, guide_step, open_questions_json, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getRequirementById: db.prepare('SELECT * FROM requirements WHERE id = ?'),
    listRequirementsByWs: db.prepare('SELECT * FROM requirements WHERE workspace_id = ? ORDER BY updated_at DESC, id DESC'),
    listAllRequirements: db.prepare('SELECT * FROM requirements ORDER BY updated_at DESC, id DESC'),
    updateRequirement: db.prepare(`
      UPDATE requirements SET
        slug = ?, name = ?, notes = ?, stage = ?, status = ?, claude_session_id = ?,
        profile_json = ?, guide_step = ?, open_questions_json = ?, metadata_json = ?, updated_at = ?
      WHERE id = ?
    `),
    touchRequirement: db.prepare('UPDATE requirements SET updated_at = ? WHERE id = ?'),
    deleteRequirement: db.prepare('DELETE FROM requirements WHERE id = ?'),

    getLatestRevision: db.prepare(`
      SELECT * FROM artifact_revisions
      WHERE requirement_id = ? AND stage = ?
      ORDER BY version DESC LIMIT 1
    `),
    getRevisionById: db.prepare('SELECT * FROM artifact_revisions WHERE id = ?'),
    insertRevision: db.prepare(`
      INSERT INTO artifact_revisions (
        id, requirement_id, stage, version, parent_rev_id, source,
        summary, payload_json, lineage_json, confirmed, run_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    upsertStageHead: db.prepare(`
      INSERT INTO requirement_stage_heads (requirement_id, stage, head_rev_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(requirement_id, stage) DO UPDATE SET
        head_rev_id = excluded.head_rev_id,
        updated_at = excluded.updated_at
    `),
    getStageHead: db.prepare(`
      SELECT r.*
      FROM requirement_stage_heads h
      JOIN artifact_revisions r ON r.id = h.head_rev_id
      WHERE h.requirement_id = ? AND h.stage = ?
    `),
    listRevisionsByStage: db.prepare(`
      SELECT * FROM artifact_revisions
      WHERE requirement_id = ? AND stage = ?
      ORDER BY version DESC LIMIT ?
    `),
    listRevisionsAll: db.prepare(`
      SELECT * FROM artifact_revisions
      WHERE requirement_id = ?
      ORDER BY created_at DESC, version DESC LIMIT ?
    `),
    confirmRevision: db.prepare('UPDATE artifact_revisions SET confirmed = ? WHERE id = ?'),

    getRunById: db.prepare('SELECT * FROM runs WHERE id = ?'),
    upsertRun: db.prepare(`
      INSERT INTO runs (
        id, workspace_id, requirement_id, stage, action, status, provider, model, session_id,
        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
        cost_usd, repair_attempts, error, meta_json, started_at, finished_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        requirement_id = excluded.requirement_id,
        stage = excluded.stage,
        action = excluded.action,
        status = excluded.status,
        provider = excluded.provider,
        model = excluded.model,
        session_id = excluded.session_id,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        cost_usd = excluded.cost_usd,
        repair_attempts = excluded.repair_attempts,
        error = excluded.error,
        meta_json = excluded.meta_json,
        finished_at = excluded.finished_at,
        updated_at = excluded.updated_at
    `),
    updateRun: db.prepare(`
      UPDATE runs SET
        stage = ?, action = ?, status = ?, provider = ?, model = ?, session_id = ?,
        input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_creation_tokens = ?,
        cost_usd = ?, repair_attempts = ?, error = ?, meta_json = ?, finished_at = ?, updated_at = ?
      WHERE id = ?
    `),

    getMaxRunEventSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_events WHERE run_id = ?'),
    insertRunEvent: db.prepare(`
      INSERT INTO run_events (run_id, seq, type, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `),
    getRunEvents: db.prepare(`
      SELECT * FROM run_events
      WHERE run_id = ? AND seq > ?
      ORDER BY seq ASC
    `),

    getLayout: db.prepare('SELECT * FROM canvas_layouts WHERE requirement_id = ? AND view_key = ?'),
    upsertLayout: db.prepare(`
      INSERT INTO canvas_layouts (requirement_id, view_key, nodes_json, viewport_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(requirement_id, view_key) DO UPDATE SET
        nodes_json = excluded.nodes_json,
        viewport_json = excluded.viewport_json,
        updated_at = excluded.updated_at
    `),
    deleteLayoutOne: db.prepare('DELETE FROM canvas_layouts WHERE requirement_id = ? AND view_key = ?'),
    deleteLayoutAll: db.prepare('DELETE FROM canvas_layouts WHERE requirement_id = ?'),
  };

  /* ---------------- Workspaces ---------------- */

  function upsertWorkspace(input = {}) {
    const rootPath = String(input.rootPath ?? input.root ?? '').trim();
    // 仅在显式提供 rootPath 时才按 root 匹配，避免未知 id + 空 root 覆写空 root 的工作区
    const hasRootInput = input.rootPath !== undefined || input.root !== undefined;
    const existing = (input.id ? stmts.getWorkspaceById.get(input.id) : null) ||
      (hasRootInput ? stmts.getWorkspaceByRoot.get(rootPath) : null);
    const now = nowIso();

    if (existing) {
      const name = input.name !== undefined ? String(input.name) : existing.name;
      const nextRoot = (input.rootPath !== undefined || input.root !== undefined) ? rootPath : existing.root_path;
      const frontendPath = (input.frontendPath !== undefined || input.frontend !== undefined)
        ? String(input.frontendPath ?? input.frontend ?? '')
        : existing.frontend_path;
      const backendPath = (input.backendPath !== undefined || input.backend !== undefined)
        ? String(input.backendPath ?? input.backend ?? '')
        : existing.backend_path;
      const dialect = input.dialect !== undefined ? String(input.dialect) : existing.dialect;
      const settingsJson = input.settings !== undefined ? toJsonString(input.settings, '{}') : existing.settings_json;
      const activeReqId = input.activeRequirementId !== undefined
        ? (input.activeRequirementId ?? null)
        : existing.active_requirement_id;

      stmts.updateWorkspace.run(
        name, nextRoot, frontendPath, backendPath, dialect,
        settingsJson, activeReqId, now, existing.id,
      );
      return hydrateWorkspace(stmts.getWorkspaceById.get(existing.id));
    }

    const id = input.id ? String(input.id) : createUlid();
    const name = String(input.name ?? (rootPath ? path.basename(rootPath) : 'Default Workspace'));
    const frontendPath = String(input.frontendPath ?? input.frontend ?? '');
    const backendPath = String(input.backendPath ?? input.backend ?? '');
    const dialect = String(input.dialect || 'mysql');
    const settingsJson = toJsonString(input.settings ?? {}, '{}');
    const activeReqId = input.activeRequirementId ?? null;

    stmts.insertWorkspace.run(
      id, name, rootPath, frontendPath, backendPath, dialect,
      settingsJson, activeReqId, now, now,
    );
    return hydrateWorkspace(stmts.getWorkspaceById.get(id));
  }

  function listWorkspaces() {
    return stmts.listWorkspaces.all().map(hydrateWorkspace);
  }

  function getWorkspace(id) {
    if (!id) return null;
    return hydrateWorkspace(stmts.getWorkspaceById.get(String(id)));
  }

  function deleteWorkspace(id) {
    if (!id) return false;
    const res = stmts.deleteWorkspace.run(String(id));
    return res.changes > 0;
  }

  /* ---------------- Requirements ---------------- */

  function createRequirement(input = {}) {
    if (!input.workspaceId) throw new Error('createRequirement requires workspaceId');
    const id = input.id ? String(input.id) : createUlid();
    const name = String(input.name || '未命名需求').trim() || '未命名需求';
    const slug = String(input.slug || makeSlug(name, id));
    const notes = String(input.notes || '');
    const stage = String(input.stage || 'discuss');
    const status = String(input.status || 'idle');
    const claudeSessionId = input.claudeSessionId ?? input.claudeId ?? null;
    const profileJson = toJsonString(input.profile ?? {}, '{}');
    const guideStep = Number.isInteger(input.guideStep) ? input.guideStep : (Number(input.guideStep) || 0);
    const openQuestionsJson = toJsonString(Array.isArray(input.openQuestions) ? input.openQuestions : [], '[]');
    const metadataJson = toJsonString(input.metadata ?? {}, '{}');
    const now = nowIso();

    stmts.insertRequirement.run(
      id, String(input.workspaceId), slug, name, notes, stage, status,
      claudeSessionId ? String(claudeSessionId) : null,
      profileJson, guideStep, openQuestionsJson, metadataJson, now, now,
    );
    return hydrateRequirement(stmts.getRequirementById.get(id));
  }

  function listRequirements(workspaceId) {
    const rows = workspaceId
      ? stmts.listRequirementsByWs.all(String(workspaceId))
      : stmts.listAllRequirements.all();
    return rows.map(hydrateRequirement);
  }

  function getRequirement(id) {
    if (!id) return null;
    return hydrateRequirement(stmts.getRequirementById.get(String(id)));
  }

  function updateRequirement(id, patch = {}) {
    if (!id) return null;
    const existing = stmts.getRequirementById.get(String(id));
    if (!existing) return null;

    const slug = patch.slug !== undefined ? String(patch.slug) : existing.slug;
    const name = patch.name !== undefined ? String(patch.name) : existing.name;
    const notes = patch.notes !== undefined ? String(patch.notes) : existing.notes;
    const stage = patch.stage !== undefined ? String(patch.stage) : existing.stage;
    const status = patch.status !== undefined ? String(patch.status) : existing.status;
    const claudeSessionId = (patch.claudeSessionId !== undefined || patch.claudeId !== undefined)
      ? (patch.claudeSessionId ?? patch.claudeId ?? null)
      : existing.claude_session_id;
    const profileJson = patch.profile !== undefined ? toJsonString(patch.profile, '{}') : existing.profile_json;
    const guideStep = patch.guideStep !== undefined ? (Number(patch.guideStep) || 0) : existing.guide_step;
    const openQuestionsJson = patch.openQuestions !== undefined
      ? toJsonString(Array.isArray(patch.openQuestions) ? patch.openQuestions : [], '[]')
      : existing.open_questions_json;
    const metadataJson = patch.metadata !== undefined ? toJsonString(patch.metadata, '{}') : existing.metadata_json;
    const now = nowIso();

    stmts.updateRequirement.run(
      slug, name, notes, stage, status,
      claudeSessionId ? String(claudeSessionId) : null,
      profileJson, guideStep, openQuestionsJson, metadataJson, now, existing.id,
    );
    return hydrateRequirement(stmts.getRequirementById.get(existing.id));
  }

  function deleteRequirement(id) {
    if (!id) return false;
    return withTransaction(() => {
      stmts.clearActiveReq.run(String(id));
      const res = stmts.deleteRequirement.run(String(id));
      return res.changes > 0;
    });
  }

  /* ---------------- Artifact Revisions ---------------- */

  function commitRevision({
    requirementId,
    stage,
    source = 'ai',
    summary = '',
    payload = null,
    lineage = {},
    runId = null,
    confirmed = false,
  } = {}) {
    if (!requirementId) throw new Error('commitRevision requires requirementId');
    if (!stage) throw new Error('commitRevision requires stage');

    return withTransaction(() => {
      const reqId = String(requirementId);
      const stageKey = String(stage);
      const latest = stmts.getLatestRevision.get(reqId, stageKey);
      const head = stmts.getStageHead.get(reqId, stageKey);
      const nextVersion = latest ? Number(latest.version) + 1 : 1;
      const parentRevId = head ? head.id : (latest ? latest.id : null);
      const revId = createUlid();
      const now = nowIso();

      stmts.insertRevision.run(
        revId,
        reqId,
        stageKey,
        nextVersion,
        parentRevId,
        String(source || 'ai'),
        String(summary || ''),
        toJsonString(payload, 'null'),
        toJsonString(lineage ?? {}, '{}'),
        confirmed ? 1 : 0,
        runId ? String(runId) : null,
        now,
      );
      stmts.upsertStageHead.run(reqId, stageKey, revId, now);
      stmts.touchRequirement.run(now, reqId);
      return hydrateRevision(stmts.getRevisionById.get(revId));
    });
  }

  function getStageHead(requirementId, stage) {
    if (!requirementId || !stage) return null;
    return hydrateRevision(stmts.getStageHead.get(String(requirementId), String(stage)));
  }

  function listRevisions(requirementId, stage = null, limit = 50) {
    if (!requirementId) return [];
    const cap = Math.max(1, Math.min(1000, Number(limit) || 50));
    const rows = stage
      ? stmts.listRevisionsByStage.all(String(requirementId), String(stage), cap)
      : stmts.listRevisionsAll.all(String(requirementId), cap);
    return rows.map(hydrateRevision);
  }

  function confirmRevision(revId, confirmed = true) {
    if (!revId) return null;
    const res = stmts.confirmRevision.run(confirmed ? 1 : 0, String(revId));
    if (res.changes === 0) return null;
    return hydrateRevision(stmts.getRevisionById.get(String(revId)));
  }

  function rollbackStage(requirementId, stage, targetRevId) {
    if (!requirementId || !stage || !targetRevId) {
      throw new Error('rollbackStage requires requirementId, stage, and targetRevId');
    }
    return withTransaction(() => {
      const reqId = String(requirementId);
      const stageKey = String(stage);
      const target = stmts.getRevisionById.get(String(targetRevId));
      if (!target) {
        throw new Error(`Target revision not found: ${targetRevId}`);
      }
      if (target.requirement_id !== reqId || target.stage !== stageKey) {
        throw new Error(`Target revision ${targetRevId} does not belong to (${reqId}, ${stageKey})`);
      }
      const currentHead = stmts.getStageHead.get(reqId, stageKey);
      const targetPayload = safeJsonParse(target.payload_json, null);
      const targetLineage = safeJsonParse(target.lineage_json, {});

      return commitRevision({
        requirementId: reqId,
        stage: stageKey,
        source: 'rollback',
        summary: `Rollback to v${target.version}`,
        payload: targetPayload,
        lineage: {
          ...targetLineage,
          rollbackTargetRevId: target.id,
          rollbackTargetVersion: Number(target.version),
          rollbackFromRevId: currentHead ? currentHead.id : null,
        },
        runId: null,
        confirmed: false,
      });
    });
  }

  /* ---------------- Runs & Run Events ---------------- */

  function saveRun(run = {}) {
    const id = run.id ? String(run.id) : createUlid();
    const now = nowIso();
    const status = String(run.status || 'queued');
    const startedAt = run.startedAt ? String(run.startedAt) : now;
    const finishedAt = run.finishedAt !== undefined
      ? (run.finishedAt ? String(run.finishedAt) : null)
      : (TERMINAL_RUN_STATUSES.has(status) ? now : null);

    stmts.upsertRun.run(
      id,
      run.workspaceId ? String(run.workspaceId) : null,
      run.requirementId ? String(run.requirementId) : null,
      String(run.stage || ''),
      String(run.action || ''),
      status,
      String(run.provider || 'pi-cli'),
      String(run.model || ''),
      run.sessionId ? String(run.sessionId) : null,
      Number(run.inputTokens) || 0,
      Number(run.outputTokens) || 0,
      Number(run.cacheReadTokens) || 0,
      Number(run.cacheCreationTokens) || 0,
      Number(run.costUsd) || 0,
      Number(run.repairAttempts) || 0,
      String(run.error || ''),
      toJsonString(run.meta ?? {}, '{}'),
      startedAt,
      finishedAt,
      now,
    );
    return hydrateRun(stmts.getRunById.get(id));
  }

  function getRun(runId) {
    if (!runId) return null;
    return hydrateRun(stmts.getRunById.get(String(runId)));
  }

  function updateRun(runId, patch = {}) {
    if (!runId) return null;
    const existing = stmts.getRunById.get(String(runId));
    if (!existing) return null;

    const now = nowIso();
    const status = patch.status !== undefined ? String(patch.status) : existing.status;
    let finishedAt = existing.finished_at;
    if (patch.finishedAt !== undefined) {
      finishedAt = patch.finishedAt ? String(patch.finishedAt) : null;
    } else if (!finishedAt && TERMINAL_RUN_STATUSES.has(status)) {
      finishedAt = now;
    }

    const costPatch = patch.costUsd !== undefined ? patch.costUsd : patch.cost_usd;

    stmts.updateRun.run(
      patch.stage !== undefined ? String(patch.stage) : existing.stage,
      patch.action !== undefined ? String(patch.action) : existing.action,
      status,
      patch.provider !== undefined ? String(patch.provider) : existing.provider,
      patch.model !== undefined ? String(patch.model) : existing.model,
      patch.sessionId !== undefined ? (patch.sessionId ? String(patch.sessionId) : null) : existing.session_id,
      patch.inputTokens !== undefined ? (Number(patch.inputTokens) || 0) : existing.input_tokens,
      patch.outputTokens !== undefined ? (Number(patch.outputTokens) || 0) : existing.output_tokens,
      patch.cacheReadTokens !== undefined ? (Number(patch.cacheReadTokens) || 0) : existing.cache_read_tokens,
      patch.cacheCreationTokens !== undefined ? (Number(patch.cacheCreationTokens) || 0) : existing.cache_creation_tokens,
      costPatch !== undefined ? (Number(costPatch) || 0) : existing.cost_usd,
      patch.repairAttempts !== undefined ? (Number(patch.repairAttempts) || 0) : existing.repair_attempts,
      patch.error !== undefined ? String(patch.error) : existing.error,
      patch.meta !== undefined ? toJsonString(patch.meta, '{}') : existing.meta_json,
      finishedAt,
      now,
      existing.id,
    );
    return hydrateRun(stmts.getRunById.get(existing.id));
  }

  function listRuns(filter = {}) {
    const clauses = [];
    const params = [];
    if (filter.workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(String(filter.workspaceId));
    }
    if (filter.requirementId) {
      clauses.push("(requirement_id = ? OR json_extract(meta_json, '$.logicalRequirementId') = ?)");
      params.push(String(filter.requirementId), String(filter.requirementId));
    }
    if (filter.stage) {
      clauses.push('stage = ?');
      params.push(String(filter.stage));
    }
    if (filter.status) {
      if (Array.isArray(filter.status) && filter.status.length) {
        clauses.push(`status IN (${filter.status.map(() => '?').join(', ')})`);
        params.push(...filter.status.map(String));
      } else if (typeof filter.status === 'string') {
        clauses.push('status = ?');
        params.push(filter.status);
      }
    }
    const limit = Math.max(1, Math.min(1000, Number(filter.limit) || 100));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM runs ${where} ORDER BY started_at DESC, id DESC LIMIT ?`;
    params.push(limit);
    return db.prepare(sql).all(...params).map(hydrateRun);
  }

  function appendRunEvent(runId, evt = {}) {
    if (!runId) throw new Error('appendRunEvent requires runId');
    return withTransaction(() => {
      const id = String(runId);
      let seq = Number(evt.seq);
      if (!Number.isInteger(seq) || seq < 1) {
        const row = stmts.getMaxRunEventSeq.get(id);
        seq = (Number(row?.max_seq) || 0) + 1;
      }
      const type = String(evt.type || 'event');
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
      const createdAt = evt.createdAt ? String(evt.createdAt) : nowIso();

      stmts.insertRunEvent.run(id, seq, type, toJsonString(payload, '{}'), createdAt);
      return {
        runId: id,
        seq,
        type,
        payload,
        createdAt,
      };
    });
  }

  function getRunEvents(runId, sinceSeq = 0) {
    if (!runId) return [];
    const floor = Math.max(0, Number(sinceSeq) || 0);
    return stmts.getRunEvents.all(String(runId), floor).map(hydrateRunEvent);
  }

  /**
   * 批量追加 run 事件（单事务）。seq 优先取事件自带值（task-runner emit 时已分配），
   * 缺失时在同一批次内按 max(seq)+1 递增补齐，用于高频 partial token 增量的合并落库。
   */
  function appendRunEvents(runId, events = []) {
    if (!runId) throw new Error('appendRunEvents requires runId');
    if (!Array.isArray(events) || events.length === 0) return [];
    return withTransaction(() => {
      const id = String(runId);
      let maxSeq = Number(stmts.getMaxRunEventSeq.get(id)?.max_seq) || 0;
      const results = [];
      for (const evt of events) {
        if (!evt || typeof evt !== 'object') continue;
        let seq = Number(evt.seq);
        if (!Number.isInteger(seq) || seq < 1) {
          seq = maxSeq + 1;
        }
        maxSeq = Math.max(maxSeq, seq);
        const type = String(evt.type || 'event');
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
        const createdAt = evt.createdAt ? String(evt.createdAt) : nowIso();
        stmts.insertRunEvent.run(id, seq, type, toJsonString(payload, '{}'), createdAt);
        results.push({ runId: id, seq, type, payload, createdAt });
      }
      return results;
    });
  }

  /* ---------------- Canvas Layouts ---------------- */

  function getLayout(requirementId, viewKey) {
    if (!requirementId || !viewKey) return null;
    return hydrateLayout(stmts.getLayout.get(String(requirementId), String(viewKey)));
  }

  function saveLayout(requirementId, viewKey, nodes = {}, viewport = {}) {
    if (!requirementId) throw new Error('saveLayout requires requirementId');
    if (!viewKey) throw new Error('saveLayout requires viewKey');
    const reqId = String(requirementId);
    const key = String(viewKey);
    const now = nowIso();
    stmts.upsertLayout.run(
      reqId,
      key,
      toJsonString(nodes ?? {}, '{}'),
      toJsonString(viewport ?? {}, '{}'),
      now,
    );
    return hydrateLayout(stmts.getLayout.get(reqId, key));
  }

  function deleteLayout(requirementId, viewKey = null) {
    if (!requirementId) return false;
    const res = viewKey
      ? stmts.deleteLayoutOne.run(String(requirementId), String(viewKey))
      : stmts.deleteLayoutAll.run(String(requirementId));
    return res.changes > 0;
  }

  /* ---------------- Legacy v1.2 JSON Migration ---------------- */

  function readLegacyJsonFile(filePath, fallback) {
    if (!existsSync(filePath)) return { exists: false, data: fallback, parseError: null };
    try {
      const text = readFileSync(filePath, 'utf8');
      return { exists: true, data: JSON.parse(text), parseError: null };
    } catch (err) {
      return { exists: true, data: fallback, parseError: err?.message || 'JSON parse error' };
    }
  }

  function migrateFromLegacyJson(userDataDir) {
    if (!userDataDir || !existsSync(userDataDir)) {
      return {
        migrated: false,
        alreadyMigrated: false,
        reason: 'missing-dir',
        workspaces: 0,
        requirements: 0,
        revisions: 0,
        layouts: 0,
      };
    }

    const backupDir = path.join(userDataDir, 'backup-v1');
    const sentinelPath = path.join(backupDir, 'migration.json');
    // 双重幂等保险：文件哨兵之外，SQLite 内的迁移标记与数据同事务写入，
    // 崩溃/文件锁失败落在「提交后、哨兵写入前」窗口时不会重复导入。
    if (existsSync(sentinelPath) || getStoreMeta('legacy_json_migrated') === '1') {
      return {
        migrated: false,
        alreadyMigrated: true,
        backupDir,
        workspaces: 0,
        requirements: 0,
        revisions: 0,
        layouts: 0,
      };
    }

    const legacyNames = ['config.json', 'sessions.json', 'layouts.json'];
    const presentFiles = legacyNames.filter(name => existsSync(path.join(userDataDir, name)));
    if (presentFiles.length === 0) {
      return {
        migrated: false,
        alreadyMigrated: false,
        reason: 'no-legacy-files',
        workspaces: 0,
        requirements: 0,
        revisions: 0,
        layouts: 0,
      };
    }

    const cfgRes = readLegacyJsonFile(path.join(userDataDir, 'config.json'), {});
    const sesRes = readLegacyJsonFile(path.join(userDataDir, 'sessions.json'), { sessions: [], activeId: null });
    const layRes = readLegacyJsonFile(path.join(userDataDir, 'layouts.json'), {});

    const cfg = cfgRes.data && typeof cfgRes.data === 'object' ? cfgRes.data : {};
    const rawSessions = sesRes.data && typeof sesRes.data === 'object' ? sesRes.data : {};
    const rawLayouts = layRes.data && typeof layRes.data === 'object' ? layRes.data : {};

    const canonical = canonicalizeSessions(rawSessions.sessions, {
      root: String(cfg.root || ''),
      activeId: rawSessions.activeId ?? null,
    });

    const summary = withTransaction(() => {
      const workspaceByRoot = new Map();
      const reqIdByPrefix = new Map();
      const workspaceIds = [];
      const requirementIds = [];
      let revisionCount = 0;
      let layoutCount = 0;

      const ensureWorkspace = (rootPath, frontend, backend) => {
        const key = String(rootPath || '').trim();
        if (workspaceByRoot.has(key)) return workspaceByRoot.get(key);
        const ws = upsertWorkspace({
          rootPath: key,
          frontendPath: frontend || String(cfg.frontend || ''),
          backendPath: backend || String(cfg.backend || ''),
        });
        workspaceByRoot.set(key, ws);
        workspaceIds.push(ws.id);
        return ws;
      };

      // Create primary workspace from config.json when root is configured or there are no sessions
      if (cfgRes.exists && (String(cfg.root || '').trim() !== '' || canonical.sessions.length === 0)) {
        ensureWorkspace(cfg.root || '', cfg.frontend || '', cfg.backend || '');
      }

      for (const session of canonical.sessions) {
        const ws = ensureWorkspace(
          session.projectRoot || cfg.root || '',
          session.frontend || cfg.frontend || '',
          session.backend || cfg.backend || '',
        );

        const req = createRequirement({
          workspaceId: ws.id,
          name: session.name,
          notes: session.notes,
          stage: session.stage,
          status: session.status,
          claudeSessionId: session.claudeId,
          profile: session.profile,
          guideStep: session.guideStep,
          openQuestions: session.openQuestions,
          metadata: {
            legacyId: session.id,
            frontend: session.frontend,
            backend: session.backend,
            claudeError: session.claudeError,
            migratedFrom: 'v1.2',
          },
        });
        requirementIds.push(req.id);

        if (session.claudeId) {
          reqIdByPrefix.set(String(session.claudeId), req.id);
        }
        if (session.id != null && !reqIdByPrefix.has(String(session.id))) {
          reqIdByPrefix.set(String(session.id), req.id);
        }

        if (canonical.activeId != null && session.id === canonical.activeId) {
          upsertWorkspace({ id: ws.id, activeRequirementId: req.id });
        }

        // Preserve discuss draft + guide + profile as versioned revision
        if (hasDiscussContent(session)) {
          commitRevision({
            requirementId: req.id,
            stage: 'discuss',
            source: 'migration',
            summary: 'Migrated v1.2 requirement draft',
            payload: {
              draft: session.draft,
              guide: session.guide,
              profile: session.profile,
              guideStep: session.guideStep,
              openQuestions: session.openQuestions,
            },
            lineage: { legacySessionId: session.id, migratedFrom: 'sessions.json' },
            confirmed: isDiscussionComplete(session),
          });
          revisionCount += 1;
        }

        // Preserve populated downstream stage artifacts
        for (const stageKey of STAGE_SLOTS) {
          const slot = session.stages?.[stageKey];
          if (!slot || !slot.data) continue;
          commitRevision({
            requirementId: req.id,
            stage: stageKey,
            source: 'migration',
            summary: `Migrated v1.2 ${stageKey} artifact`,
            payload: slot.data,
            lineage: {
              legacySessionId: session.id,
              legacyUpdatedAt: slot.updatedAt || null,
              migratedFrom: 'sessions.json',
            },
            confirmed: Boolean(slot.confirmed),
          });
          revisionCount += 1;
        }
      }

      // Migrate layouts.json entries: "<claudeId|legacyId>|<viewKey>"
      for (const [rawKey, nodeMap] of Object.entries(rawLayouts)) {
        const sep = rawKey.indexOf('|');
        if (sep <= 0 || !nodeMap || typeof nodeMap !== 'object') continue;
        const prefix = rawKey.slice(0, sep);
        const viewKey = rawKey.slice(sep + 1);
        const reqId = reqIdByPrefix.get(prefix);
        if (!reqId || !viewKey) continue;
        saveLayout(reqId, viewKey, nodeMap, {});
        layoutCount += 1;
      }

      // 标记与导入数据同事务提交：即使哨兵文件写入失败也不会重复导入
      setStoreMeta('legacy_json_migrated', '1');

      return {
        workspaces: workspaceIds.length,
        requirements: requirementIds.length,
        revisions: revisionCount,
        layouts: layoutCount,
        workspaceIds,
        requirementIds,
      };
    });

    // Copy legacy originals to backup-v1/ (never delete user originals)
    mkdirSync(backupDir, { recursive: true });
    const copiedFiles = [];
    for (const name of presentFiles) {
      const src = path.join(userDataDir, name);
      const dst = path.join(backupDir, name);
      if (!existsSync(dst)) {
        copyFileSync(src, dst);
      }
      copiedFiles.push(name);
    }

    const warnings = [];
    if (cfgRes.parseError) warnings.push(`config.json: ${cfgRes.parseError}`);
    if (sesRes.parseError) warnings.push(`sessions.json: ${sesRes.parseError}`);
    if (layRes.parseError) warnings.push(`layouts.json: ${layRes.parseError}`);

    const manifest = {
      schemaVersion: 1,
      migratedAt: nowIso(),
      files: copiedFiles,
      counts: {
        workspaces: summary.workspaces,
        requirements: summary.requirements,
        revisions: summary.revisions,
        layouts: summary.layouts,
      },
      warnings,
    };
    // 原子写入哨兵：临时文件 + rename，半截 JSON 不会被下一次启动误判为未迁移
    const sentinelTmp = `${sentinelPath}.${process.pid}.tmp`;
    writeFileSync(sentinelTmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    try {
      renameSync(sentinelTmp, sentinelPath);
    } catch {
      try { unlinkSync(sentinelTmp); } catch { /* ignore */ }
    }

    return {
      migrated: true,
      alreadyMigrated: false,
      backupDir,
      files: copiedFiles,
      warnings,
      ...summary,
    };
  }

  /* ---------------- Store Meta / 僵尸 Run 恢复 ---------------- */

  function getStoreMeta(key) {
    try {
      return db.prepare('SELECT value FROM store_meta WHERE key = ?').get(String(key))?.value ?? null;
    } catch {
      return null;
    }
  }
  function setStoreMeta(key, value) {
    db.prepare(`
      INSERT INTO store_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(String(key), String(value));
  }

  /**
   * Daemon 重启后把上一进程遗留的 queued/running/validating/repairing/canceling
   * run 收敛为 failed（含终止事件），否则僵尸 run 会钉死 SSE 与空闲退出。
   */
  function recoverOrphanedRuns({ reason = 'Daemon restarted before run completed' } = {}) {
    const activeStatuses = ['queued', 'running', 'validating', 'repairing', 'canceling'];
    const placeholders = activeStatuses.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT id FROM runs WHERE status IN (${placeholders})`).all(...activeStatuses);
    const recovered = [];
    for (const row of rows) {
      withTransaction(() => {
        const now = nowIso();
        db.prepare(`
          UPDATE runs SET status = 'failed', error_code = 'DAEMON_RESTARTED',
            error_message = ?, finished_at = ?, updated_at = ? WHERE id = ?
        `).run(reason, now, now, row.id);
        const nextSeq = (db.prepare('SELECT MAX(seq) AS max_seq FROM run_events WHERE run_id = ?').get(row.id)?.max_seq ?? 0) + 1;
        db.prepare(`
          INSERT INTO run_events (run_id, seq, type, payload_json, created_at) VALUES (?, ?, 'run:failed', ?, ?)
        `).run(row.id, nextSeq, JSON.stringify({ error: reason, code: 'DAEMON_RESTARTED' }), now);
      });
      recovered.push(row.id);
    }
    return { recovered, count: recovered.length };
  }

  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }

  return {
    db,
    dbPath,
    // Workspaces
    upsertWorkspace,
    listWorkspaces,
    getWorkspace,
    deleteWorkspace,
    // Requirements
    createRequirement,
    listRequirements,
    getRequirement,
    updateRequirement,
    deleteRequirement,
    // Revisions
    commitRevision,
    getStageHead,
    listRevisions,
    confirmRevision,
    rollbackStage,
    // Runs & events
    saveRun,
    getRun,
    updateRun,
    listRuns,
    appendRunEvent,
    appendRunEvents,
    getRunEvents,
    // Layouts
    getLayout,
    saveLayout,
    deleteLayout,
    // Legacy migration
    migrateFromLegacyJson,
    // Crash recovery
    recoverOrphanedRuns,
    // Lifecycle
    close,
  };
}
