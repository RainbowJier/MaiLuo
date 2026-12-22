import { createImplementationQueue } from './implementation-queue.mjs';
import { existsSync } from 'node:fs';
import { extractStageJson, normalizeStageContract } from '../electron/main/analyzer.mjs';
import { createLineage, hashArtifact } from '../shared/artifact-dag.mjs';
import { compileStageContext } from '../shared/context-compiler.mjs';
import { STAGE_REGISTRY, validateStageContract } from '../shared/contracts.mjs';
import { lintDbDesign } from '../src/db-design.js';
import { createUlid } from './sqlite-store.mjs';
import { createTaskRunnerPool } from './task-runner.mjs';

/**
 * Side-effect-free stage runner module (safe to import from Electron main / bundler).
 * Integrates TaskRunnerPool with storage, ContextCompiler, schema validation,
 * domain linting, hard toolPolicy upper bounds, and automatic revision commits.
 */

const UPSTREAM_STAGES = ['discuss', 'digest', 'dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks'];
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled']);
const DEFAULT_READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'];
const POLICY_MODE_RANK = Object.freeze({
  none: 0,
  'read-only': 1,
  'scoped-write': 2,
});
const DISALLOWED_READ_ONLY_TOOLS_LOWER = new Set([
  'edit',
  'write',
  'notebookedit',
  'bash',
  'multiedit',
  'killshell',
  'shell',
  'exec',
]);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function clonePolicy(policy) {
  if (!isPlainObject(policy)) return undefined;
  const out = { mode: policy.mode };
  if (Array.isArray(policy.allowedTools)) {
    out.allowedTools = [...policy.allowedTools];
  }
  if (Array.isArray(policy.disallowedTools)) {
    out.disallowedTools = [...policy.disallowedTools];
  }
  return out;
}

function normalizeStringToolList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/**
 * Enforce a hard toolPolicy upper bound for registered stages in STAGE_REGISTRY.
 * - Never allows `toolPolicy: null` or omitted policy to bypass stage restrictions.
 * - Never allows escalating a `readOnly` stage (`none` / `read-only`) to `scoped-write`,
 *   escalating `none` to `read-only`, or adding write/exec/unregistered tools.
 * - Allows strictly narrowing a stage policy (e.g. `read-only` -> `none`, or subset of allowedTools).
 */
export function enforceToolPolicy(stage, requestedPolicy) {
  const stageEntry = Object.hasOwn(STAGE_REGISTRY, stage) ? STAGE_REGISTRY[stage] : null;
  if (!stageEntry) {
    return requestedPolicy;
  }

  const baseline = stageEntry.toolPolicy;
  const baseMode = baseline?.mode || 'none';
  const baseRank = POLICY_MODE_RANK[baseMode] ?? 0;

  if (requestedPolicy === undefined || requestedPolicy === null) {
    return clonePolicy(baseline);
  }

  let reqObj;
  if (typeof requestedPolicy === 'string') {
    reqObj = { mode: requestedPolicy.trim() };
  } else if (isPlainObject(requestedPolicy)) {
    reqObj = requestedPolicy;
  } else {
    return clonePolicy(baseline);
  }

  const reqMode = typeof (reqObj.mode ?? reqObj.type) === 'string'
    ? String(reqObj.mode ?? reqObj.type).trim()
    : '';
  if (!Object.hasOwn(POLICY_MODE_RANK, reqMode)) {
    return clonePolicy(baseline);
  }

  const reqRank = POLICY_MODE_RANK[reqMode];
  if (reqRank > baseRank || (stageEntry.readOnly && reqMode === 'scoped-write')) {
    return clonePolicy(baseline);
  }

  if (reqMode === 'none') {
    return { mode: 'none' };
  }

  if (reqMode === 'read-only') {
    const baseAllowed = Array.isArray(baseline?.allowedTools) && baseline.allowedTools.length > 0
      ? [...baseline.allowedTools]
      : [...DEFAULT_READ_ONLY_TOOLS];
    const baseAllowedSet = new Set(baseAllowed);

    let effectiveAllowed = baseAllowed;
    if (reqObj.allowedTools !== undefined) {
      const parsedAllowed = normalizeStringToolList(reqObj.allowedTools);
      if (!parsedAllowed) {
        return clonePolicy(baseline);
      }
      for (const tool of parsedAllowed) {
        if (DISALLOWED_READ_ONLY_TOOLS_LOWER.has(tool.toLowerCase())) {
          return clonePolicy(baseline);
        }
        if (stageEntry.readOnly && !baseAllowedSet.has(tool)) {
          return clonePolicy(baseline);
        }
      }
      effectiveAllowed = parsedAllowed.length > 0 ? parsedAllowed : baseAllowed;
    }

    let extraDisallowed = [];
    if (reqObj.disallowedTools !== undefined) {
      const parsedDisallowed = normalizeStringToolList(reqObj.disallowedTools);
      if (!parsedDisallowed) {
        return clonePolicy(baseline);
      }
      extraDisallowed = parsedDisallowed;
    }

    const mergedDisallowed = [
      ...new Set([
        ...(Array.isArray(baseline?.disallowedTools) ? baseline.disallowedTools : []),
        ...extraDisallowed,
      ]),
    ];

    return {
      mode: 'read-only',
      allowedTools: effectiveAllowed,
      ...(mergedDisallowed.length > 0 ? { disallowedTools: mergedDisallowed } : {}),
    };
  }

  // reqMode === 'scoped-write' (only reachable when !stageEntry.readOnly and baseMode === 'scoped-write')
  const out = { mode: 'scoped-write' };
  if (reqObj.allowedTools !== undefined) {
    const parsedAllowed = normalizeStringToolList(reqObj.allowedTools);
    if (!parsedAllowed) return clonePolicy(baseline);
    if (parsedAllowed.length > 0) out.allowedTools = parsedAllowed;
  } else if (Array.isArray(baseline?.allowedTools) && baseline.allowedTools.length > 0) {
    out.allowedTools = [...baseline.allowedTools];
  }
  if (reqObj.disallowedTools !== undefined) {
    const parsedDisallowed = normalizeStringToolList(reqObj.disallowedTools);
    if (!parsedDisallowed) return clonePolicy(baseline);
    if (parsedDisallowed.length > 0) out.disallowedTools = parsedDisallowed;
  } else if (Array.isArray(baseline?.disallowedTools) && baseline.disallowedTools.length > 0) {
    out.disallowedTools = [...baseline.disallowedTools];
  }
  return out;
}

function prepareForSchemaValidation(stage, parsed) {
  if (!isPlainObject(parsed)) return parsed;
  if (stage === 'dbDesign' && typeof parsed.dialect === 'string') {
    const lower = parsed.dialect.trim().toLowerCase();
    if (lower === 'mysql' || lower === 'postgresql') {
      return { ...parsed, dialect: lower };
    }
  }
  if (stage === 'apiFlow' && Array.isArray(parsed.functions)) {
    const functions = parsed.functions.map((fn) => {
      if (!isPlainObject(fn) || typeof fn.method !== 'string') return fn;
      const lower = fn.method.trim().toLowerCase();
      if (lower === 'get' || lower === 'post' || lower === 'put' || lower === 'delete') {
        return { ...fn, method: lower };
      }
      return fn;
    });
    return { ...parsed, functions };
  }
  return parsed;
}

export function createStageValidator(stage) {
  return (candidateOutput, rawText) => {
    let firstErrors = null;

    if (candidateOutput !== undefined && isPlainObject(candidateOutput)) {
      const prepared = prepareForSchemaValidation(stage, candidateOutput);
      const schemaRes = validateStageContract(stage, prepared);
      if (schemaRes.success) {
        const normalized = normalizeStageContract(stage, schemaRes.data) ?? schemaRes.data;
        return { ok: true, data: normalized };
      }
      firstErrors = schemaRes.errors;
    }

    // Fallback to stage-aware JSON extraction when candidateOutput is missing, non-object,
    // or failed schema validation (e.g. trailing illustrative JSON snippet after a valid fenced contract).
    if (typeof rawText === 'string' && rawText.trim().length > 0) {
      const extracted = extractStageJson(stage, rawText);
      if (isPlainObject(extracted)) {
        const prepared = prepareForSchemaValidation(stage, extracted);
        const schemaRes = validateStageContract(stage, prepared);
        if (schemaRes.success) {
          const normalized = normalizeStageContract(stage, schemaRes.data) ?? schemaRes.data;
          return { ok: true, data: normalized };
        }
        firstErrors = schemaRes.errors;
      }
    }

    if (firstErrors) {
      return { ok: false, errors: firstErrors };
    }

    return {
      ok: false,
      errors: [{ path: '$', message: `Output for stage "${stage}" does not contain a valid JSON contract` }],
    };
  };
}

export function createStageLinter(stage) {
  if (stage !== 'dbDesign') return null;
  return (data) => lintDbDesign(data).map((d) => ({
    ...d,
    path: d.path || (d.tableId ? (d.field ? `${d.tableId}.${d.field}` : String(d.tableId)) : '$'),
  }));
}

export function extractUsageStats(usage, { costUsd, model } = {}) {
  const patch = {};
  if (isPlainObject(usage)) {
    const input = usage.input_tokens ?? usage.inputTokens;
    const output = usage.output_tokens ?? usage.outputTokens;
    const cacheRead = usage.cache_read_input_tokens ?? usage.cacheReadTokens;
    const cacheCreation = usage.cache_creation_input_tokens ?? usage.cacheCreationTokens;
    const usageCost = usage.total_cost_usd ?? usage.costUsd;

    if (typeof input === 'number' && Number.isFinite(input)) patch.inputTokens = input;
    if (typeof output === 'number' && Number.isFinite(output)) patch.outputTokens = output;
    if (typeof cacheRead === 'number' && Number.isFinite(cacheRead)) patch.cacheReadTokens = cacheRead;
    if (typeof cacheCreation === 'number' && Number.isFinite(cacheCreation)) patch.cacheCreationTokens = cacheCreation;
    if (typeof usageCost === 'number' && Number.isFinite(usageCost)) patch.costUsd = usageCost;
    if (typeof usage.model === 'string' && usage.model.trim()) patch.model = usage.model.trim();
  }
  if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
    patch.costUsd = costUsd;
  }
  if (typeof model === 'string' && model.trim()) {
    patch.model = model.trim();
  }
  return patch;
}

export function buildEventPayload(evt) {
  if (!isPlainObject(evt)) return {};
  const payload = {};
  for (const [k, v] of Object.entries(evt)) {
    if (
      k === 'runId' || k === 'seq' || k === 'type' ||
      k === 'ts' || k === 'createdAt' || k === 'persisted' || k === 'payload'
    ) {
      continue;
    }
    payload[k] = v;
  }
  return payload;
}

/**
 * 构建与 SQLite / ContextCompiler / Schema 校验 / Linter / 自动修订提交集成的阶段任务调度器。
 */
export function createStageRunner({
  store = null,
  provider = null,
  providers = {},
  worktreeManager = null,
  indexer = null,
  maxConcurrency = 3,
  conflictPolicy = 'reject',
} = {}) {
  const runContexts = new Map();
  const implementation = createImplementationQueue({ worktreeManager, maxConcurrency, store });
  function cancelRun(runId, options) {
    if (options?.taskId) return implementation.cancelTask(runId, options.taskId);
    return pool.cancel(runId, options);
  }

  function ensureRunSaved(runId, snapshotOrEvt = {}) {
    if (!store || typeof store.saveRun !== 'function') return;
    const ctx = runContexts.get(runId);
    if (ctx?.savedInStore) return;
    if (typeof store.getRun === 'function' && store.getRun(runId)) {
      if (ctx) ctx.savedInStore = true;
      return;
    }
    const model = String(ctx?.model || snapshotOrEvt?.model || snapshotOrEvt?.usage?.model || '');
    const costUsd = typeof snapshotOrEvt?.costUsd === 'number' && Number.isFinite(snapshotOrEvt.costUsd)
      ? snapshotOrEvt.costUsd
      : 0;
    store.saveRun({
      id: runId,
      workspaceId: ctx?.dbWorkspaceId ?? null,
      requirementId: ctx?.dbRequirementId ?? null,
      stage: ctx?.stage ?? snapshotOrEvt?.stage ?? '',
      action: ctx?.action ?? 'generate',
      status: snapshotOrEvt?.status || 'queued',
      provider: snapshotOrEvt?.providerId || provider?.id || 'pi-cli',
      model,
      costUsd,
      sessionId: snapshotOrEvt?.providerSessionId || null,
      meta: ctx?.meta || {},
    });
    if (ctx) ctx.savedInStore = true;
  }

  function syncRunSnapshot(snap) {
    if (!store || !snap?.runId || typeof store.updateRun !== 'function') return;
    ensureRunSaved(snap.runId, snap);
    const ctx = runContexts.get(snap.runId);
    if (ctx && typeof snap.model === 'string' && snap.model.trim()) {
      ctx.model = snap.model.trim();
    }
    const usagePatch = extractUsageStats(snap.usage, {
      costUsd: snap.costUsd,
      model: snap.model || ctx?.model,
    });
    const mergedMeta = {
      ...(ctx?.meta || {}),
      ...(snap.worktree ? { worktree: snap.worktree } : {}),
      ...(Array.isArray(snap.diagnostics) && snap.diagnostics.length
        ? { diagnosticsCount: snap.diagnostics.length }
        : {}),
    };
    store.updateRun(snap.runId, {
      status: snap.status,
      provider: snap.providerId || undefined,
      sessionId: snap.providerSessionId ?? undefined,
      ...usagePatch,
      repairAttempts: Number(snap.repairAttempts) || 0,
      error: snap.error || '',
      finishedAt: snap.finishedAt ? new Date(snap.finishedAt).toISOString() : undefined,
      meta: mergedMeta,
    });
  }

  function commitCompletedRevision(evt, ctx) {
    if (!store || !ctx || ctx.committed) return null;
    if (typeof store.commitRevision !== 'function') return null;

    const targetReqId = ctx.dbRequirementId || (store.isMemoryFallback === true ? ctx.requirementId : null);
    if (!targetReqId) return null;

    if (store.isMemoryFallback !== true) {
      if (typeof store.getRequirement !== 'function' || !store.getRequirement(targetReqId)) {
        return null;
      }
    }

    ctx.committed = true;

    const stageLabel = STAGE_REGISTRY[ctx.stage]?.label || ctx.stage;
    const summary = String(
      ctx.summary ||
      evt?.data?.summary ||
      evt?.data?.title ||
      `${stageLabel} generated`
    );

    const rev = store.commitRevision({
      requirementId: targetReqId,
      stage: ctx.stage,
      source: ctx.source || 'ai',
      summary,
      payload: evt.data ?? null,
      lineage: ctx.lineage || {},
      runId: evt.runId,
      confirmed: false,
    });

    // digest 产出的画像同步写回 requirements.profile / openQuestions，
    // 否则下游阶段从 reqRecord.profile 读不到已提交的画像。
    if (ctx.stage === 'digest' && rev && isPlainObject(evt.data)) {
      try {
        if (typeof store.updateRequirement === 'function') {
          const openQuestions = Array.isArray(evt.data.openQuestions)
            ? evt.data.openQuestions.map(x => String(x ?? '').trim()).filter(Boolean)
            : null;
          const profile = {
            goal: String(evt.data.goal || ''),
            background: String(evt.data.background || ''),
            scope: String(evt.data.scope || ''),
            constraints: String(evt.data.constraints || ''),
            acceptance: Array.isArray(evt.data.acceptance)
              ? evt.data.acceptance.map(x => String(x ?? '').trim()).filter(Boolean)
              : [],
          };
          store.updateRequirement(targetReqId, {
            ...(openQuestions !== null ? { openQuestions } : {}),
            profile,
          });
        }
      } catch (err) {
        // 画像写回失败不阻断修订提交本身
        void err;
      }
    }
    return rev;
  }

  // 高频 partial token 增量（agent:text_delta / agent:thinking partial:true）不逐行落库：
  // 先在内存缓冲并立即认领 persisted，等批次满 / 非增量事件 / run 终态 / dispose 时合并为单事务写入。
  const DELTA_BATCH_LIMIT = 200;
  const canBatchDeltas = Boolean(store && typeof store.appendRunEvents === 'function');
  const pendingDeltaBatches = new Map(); // runId -> [{ seq, type, payload, createdAt }]

  function isPartialDeltaEvent(evt) {
    return evt.partial === true &&
      (evt.type === 'agent:text_delta' || evt.type === 'agent:thinking');
  }

  function flushDeltaBatch(runId) {
    const batch = pendingDeltaBatches.get(runId);
    if (!batch || batch.length === 0) return;
    pendingDeltaBatches.delete(runId);
    try {
      store.appendRunEvents(runId, batch);
    } catch {
      // 批量落库失败不中断事件流；内存 ring buffer 与 SSE 广播仍然可用
    }
  }

  const pool = createTaskRunnerPool({
    provider,
    providers,
    worktreeManager,
    maxConcurrency,
    conflictPolicy,
    onEvent: (evt) => {
      if (!evt || !evt.runId) return;
      const ctx = runContexts.get(evt.runId);
      if (ctx) {
        const incomingModel = (typeof evt.model === 'string' && evt.model.trim())
          ? evt.model.trim()
          : (typeof evt.usage?.model === 'string' && evt.usage.model.trim() ? evt.usage.model.trim() : '');
        if (incomingModel) ctx.model = incomingModel;
      }
      ensureRunSaved(evt.runId, evt);

      if (evt.type === 'run:completed') {
        const rev = commitCompletedRevision(evt, ctx);
        if (rev) {
          evt.revision = { id: rev.id, version: rev.version, stage: rev.stage };
          evt.revisionId = rev.id;
        }
        if (store && typeof store.updateRun === 'function') {
          store.updateRun(evt.runId, {
            status: 'completed',
            ...extractUsageStats(evt.usage, { costUsd: evt.costUsd, model: evt.model || ctx?.model }),
            repairAttempts: Number(evt.repairAttempts) || 0,
            sessionId: evt.providerSessionId ?? undefined,
            error: '',
            finishedAt: new Date(typeof evt.ts === 'number' ? evt.ts : Date.now()).toISOString(),
          });
        }
      } else if (evt.type === 'run:failed' || evt.type === 'run:canceled') {
        if (store && typeof store.updateRun === 'function') {
          store.updateRun(evt.runId, {
            status: evt.type === 'run:failed' ? 'failed' : 'canceled',
            ...extractUsageStats(evt.usage, { costUsd: evt.costUsd, model: evt.model || ctx?.model }),
            repairAttempts: Number(evt.repairAttempts) || 0,
            sessionId: evt.providerSessionId ?? undefined,
            error: String(evt.error || evt.reason || ''),
            finishedAt: new Date(typeof evt.ts === 'number' ? evt.ts : Date.now()).toISOString(),
          });
        }
      }

      const payload = evt.payload !== undefined ? evt.payload : buildEventPayload(evt);
      evt.payload = payload;

      if (canBatchDeltas && isPartialDeltaEvent(evt)) {
        // 立即认领 persisted，让 server 只做广播；行数据延迟到批量事务写入
        evt.persisted = true;
        let batch = pendingDeltaBatches.get(evt.runId);
        if (!batch) {
          batch = [];
          pendingDeltaBatches.set(evt.runId, batch);
        }
        batch.push({
          seq: evt.seq,
          type: evt.type,
          payload,
          createdAt: typeof evt.ts === 'number' ? new Date(evt.ts).toISOString() : new Date().toISOString(),
        });
        if (batch.length >= DELTA_BATCH_LIMIT) {
          flushDeltaBatch(evt.runId);
        }
        return;
      }

      // 非增量事件先冲刷同 run 的缓冲，保证 seq 顺序与落库完整性
      flushDeltaBatch(evt.runId);
      if (store && typeof store.appendRunEvent === 'function') {
        store.appendRunEvent(evt.runId, {
          seq: evt.seq,
          type: evt.type,
          payload,
          createdAt: typeof evt.ts === 'number' ? new Date(evt.ts).toISOString() : new Date().toISOString(),
        });
        evt.persisted = true;
      }
    },
    onRunUpdate: (snap) => {
      if (!snap?.runId) return;
      syncRunSnapshot(snap);
      if (TERMINAL_STATUSES.has(snap.status)) {
        flushDeltaBatch(snap.runId);
        runContexts.delete(snap.runId);
      }
    },
  });

  async function startStageRun(params = {}) {
    if (!isPlainObject(params)) {
      return { ok: false, code: 'INVALID_JOB', error: 'Run parameters object is required' };
    }
    const requirementId = params.requirementId !== undefined && params.requirementId !== null
      ? String(params.requirementId).trim()
      : '';
    const stage = typeof params.stage === 'string' ? params.stage.trim() : '';
    if (!requirementId || !stage) {
      return { ok: false, code: 'INVALID_JOB', error: 'requirementId and stage are required' };
    }

    const logicalRequirementId = params.logicalRequirementId !== undefined &&
      params.logicalRequirementId !== null &&
      String(params.logicalRequirementId).trim()
      ? String(params.logicalRequirementId).trim()
      : requirementId;

    const stageEntry = Object.hasOwn(STAGE_REGISTRY, stage) ? STAGE_REGISTRY[stage] : null;
    let reqRecord = store && typeof store.getRequirement === 'function'
      ? (store.getRequirement(requirementId) ||
          (logicalRequirementId !== requirementId ? store.getRequirement(logicalRequirementId) : null))
      : null;
    let wsRecord = store && typeof store.getWorkspace === 'function'
      ? (params.workspaceId
          ? store.getWorkspace(params.workspaceId)
          : (reqRecord?.workspaceId ? store.getWorkspace(reqRecord.workspaceId) : null))
      : null;

    const initialCwd = String(params.cwd || wsRecord?.rootPath || params.repoRoot || '').trim();

    if (!reqRecord && store && (store.isMemoryFallback === true || typeof store.ensureRequirement === 'function')) {
      if (typeof store.ensureRequirement === 'function') {
        reqRecord = store.ensureRequirement({
          id: requirementId,
          workspaceId: params.workspaceId ? String(params.workspaceId) : (wsRecord?.id ?? null),
          cwd: initialCwd,
          name: params.requirementName || params.slug || requirementId,
        });
        if (!wsRecord && reqRecord?.workspaceId && typeof store.getWorkspace === 'function') {
          wsRecord = store.getWorkspace(reqRecord.workspaceId);
        }
      }
    }

    const cwd = String(params.cwd || wsRecord?.rootPath || params.repoRoot || '').trim();
    const dbDialect = params.dbDialect || wsRecord?.dialect || 'mysql';

    let existingSchema = params.existingSchema ?? null;
    let codebaseCommit = params.codebaseCommit ?? null;

    if (stage === 'dbDesign' && existingSchema == null && cwd && existsSync(cwd) && indexer) {
      try {
        if (typeof indexer.indexWorkspace === 'function') {
          const indexed = await indexer.indexWorkspace(cwd);
          existingSchema = indexed?.existingSchema ?? null;
          if (!codebaseCommit && indexed?.gitHead) {
            codebaseCommit = indexed.gitHead;
          }
        } else if (typeof indexer.parseExistingSchema === 'function') {
          existingSchema = await indexer.parseExistingSchema(cwd);
        }
      } catch {
        // Best-effort workspace indexing must not block a stage run
      }
    }

    const upstreamHeads = {};
    const compiledStages = isPlainObject(params.stages) ? { ...params.stages } : {};
    const headReqId = reqRecord?.id ?? (store?.isMemoryFallback === true ? requirementId : null);

    for (const up of UPSTREAM_STAGES) {
      const head = headReqId && store && typeof store.getStageHead === 'function'
        ? store.getStageHead(headReqId, up)
        : null;
      if (head && (compiledStages[up] === undefined || up !== 'codeDesign')) {
        upstreamHeads[up] = {
          revisionId: head.id,
          version: head.version,
          hash: hashArtifact(head.payload),
          data: head.payload,
        };
        if (compiledStages[up] === undefined && head.payload != null) {
          compiledStages[up] = { data: head.payload, version: head.version, revisionId: head.id };
        }
      } else if (compiledStages[up] != null) {
        const rawData = isPlainObject(compiledStages[up]) && Object.hasOwn(compiledStages[up], 'data')
          ? compiledStages[up].data
          : compiledStages[up];
        if (rawData != null) {
          upstreamHeads[up] = { data: rawData };
        }
      }
    }

    const discussData = upstreamHeads.discuss?.data;
    const rawDraft = params.draft !== undefined
      ? params.draft
      : (isPlainObject(discussData) ? (discussData.draft ?? discussData) : null);
    const draft = isPlainObject(rawDraft) && Array.isArray(rawDraft.entries)
      ? { goal: { entries: rawDraft.entries } }
      : rawDraft;
    const discussExtraNotes = isPlainObject(discussData)
      ? String(discussData.summary || discussData.text || '').trim()
      : '';
    const requirementDocument = stage === 'codeDesign' && typeof discussData?.document === 'string'
      ? `【已确认的需求文档】\n${discussData.document.trim()}` : '';
    const effectiveNotes = [params.notes ?? reqRecord?.notes ?? '', discussExtraNotes, requirementDocument]
      .map(v => String(v || '').trim())
      .filter(Boolean)
      .join('\n\n');
    const digestData = upstreamHeads.digest?.data;
    const profile = params.profile !== undefined
      ? params.profile
      : ((isPlainObject(reqRecord?.profile) && Object.keys(reqRecord.profile).length > 0)
          ? reqRecord.profile
          : (isPlainObject(discussData?.profile) ? discussData.profile : null)
            || (isPlainObject(digestData) && Object.keys(digestData).length > 0 ? digestData : null));

    let lineage = {};
    if (stageEntry) {
      lineage = createLineage(stage, upstreamHeads, {
        codebaseCommit,
        schemaBaselineHash: existingSchema ? hashArtifact(existingSchema) : null,
      });
    }
    if (isPlainObject(params.lineage)) {
      lineage = { ...lineage, ...params.lineage };
    }

    let systemPrompt = params.systemPrompt;
    let userPrompt = params.userPrompt;
    if (stageEntry && !userPrompt) {
      const compiled = compileStageContext({
        stage,
        requirementName: params.requirementName || reqRecord?.name || '',
        notes: effectiveNotes,
        draft,
        steps: params.steps ?? null,
        profile,
        stages: compiledStages,
        existingSchema,
        dbDialect,
        dbAdjust: params.dbAdjust || '',
        tasksAdjust: params.tasksAdjust || '',
        frontendRel: params.frontendRel ?? wsRecord?.frontendPath ?? '',
        backendRel: params.backendRel ?? wsRecord?.backendPath ?? '',
        entryRel: params.entryRel || '',
        maxChars: params.maxChars || 48000,
      });
      userPrompt = compiled.userPrompt;
      if (systemPrompt === undefined) {
        systemPrompt = compiled.systemPrompt;
      }
    }

    const isTrusted = params._trustedInternal === true;
    const toolPolicy = enforceToolPolicy(stage, params.toolPolicy);
    const timeoutMs = params.timeoutMs !== undefined ? params.timeoutMs : (stageEntry?.timeoutMs ?? 0);
    const maxTurns = params.maxTurns !== undefined ? params.maxTurns : stageEntry?.maxTurns;
    const jsonSchema = params.jsonSchema !== undefined
      ? params.jsonSchema
      : (stageEntry?.hasContract ? stageEntry.jsonSchema : undefined);
    const validate = (isTrusted && params.validate !== undefined)
      ? params.validate
      : (stageEntry?.hasContract ? createStageValidator(stage) : null);
    const lint = (isTrusted && params.lint !== undefined)
      ? params.lint
      : createStageLinter(stage);
    const env = isTrusted ? params.env : undefined;
    const runProvider = isTrusted ? params.provider : undefined;

    const runId = params.runId ? String(params.runId) : createUlid();
    if (runContexts.has(runId) || pool.getRun(runId) || store?.getRun?.(runId)) {
      return { ok: false, code: 'DUPLICATE_RUN_ID', error: '运行编号已存在' };
    }
    // Queue workers build their own prompts; pass the resolved design head as well.
    const queueParams = compiledStages.codeDesign === undefined ? params : {
      ...params,
      stages: {
        ...params.stages,
        codeDesign: isPlainObject(compiledStages.codeDesign) && Object.hasOwn(compiledStages.codeDesign, 'data')
          ? compiledStages.codeDesign : { data: compiledStages.codeDesign },
      },
    };
    const executePlan = stage === 'implement' && params.taskQueue === true
      ? implementation.prepare({ runId, requirementId, cwd, params: queueParams, validate,
          previousRun: params.resumeRunId ? pool.getRun(params.resumeRunId) : null })
      : null;
    const meta = {
      ...(executePlan ? { taskQueue: true } : {}),
      ...(isPlainObject(params.meta) ? params.meta : {}),
      logicalRequirementId,
      ...(params.workspaceId ? { logicalWorkspaceId: String(params.workspaceId) } : {}),
    };

    const dbRequirementId = reqRecord?.id ?? (store?.isMemoryFallback === true ? requirementId : null);

    runContexts.set(runId, {
      workspaceId: params.workspaceId ? String(params.workspaceId) : (wsRecord?.id ?? null),
      dbWorkspaceId: wsRecord?.id ?? null,
      requirementId,
      logicalRequirementId,
      dbRequirementId,
      stage,
      action: String(params.action || (params.dbAdjust || params.tasksAdjust ? 'adjust' : 'generate')),
      source: String(params.source || 'ai'),
      summary: params.summary ? String(params.summary) : '',
      model: params.model ? String(params.model) : '',
      lineage,
      committed: false,
      savedInStore: false,
      meta,
    });

    const submitRes = pool.submit({
      executePlan,
      runId,
      requirementId,
      stage,
      cwd: cwd || undefined,
      userPrompt: userPrompt ?? '',
      systemPrompt,
      model: params.model,
      maxTurns,
      timeoutMs,
      toolPolicy,
      jsonSchema,
      session: params.session,
      env,
      allowedFiles: params.allowedFiles,
      repoRoot: params.repoRoot || wsRecord?.rootPath,
      slug: params.slug || reqRecord?.slug,
      baseRef: params.baseRef,
      maxRepairs: params.maxRepairs,
      conflictPolicy: params.conflictPolicy,
      provider: runProvider,
      providerId: params.providerId,
      validate,
      lint,
      meta,
    });

    if (!submitRes.ok) {
      runContexts.delete(runId);
      return submitRes;
    }

    ensureRunSaved(runId, submitRes.run);

    const out = {
      ok: true,
      id: runId,
      runId,
      requirementId,
      stage,
      status: submitRes.run.status,
      run: submitRes.run,
    };
    Object.defineProperty(out, 'done', { value: submitRes.done, enumerable: false });
    return out;
  }

  function submit(params = {}) {
    if (!isPlainObject(params)) return startStageRun(params);
    return startStageRun({
      ...params,
      _trustedInternal: params._trustedInternal ?? true,
    });
  }

  async function dispose() {
    for (const runId of [...pendingDeltaBatches.keys()]) {
      flushDeltaBatch(runId);
    }
    await pool.dispose();
    await implementation.dispose();
  }

  return {
    pool,
    startStageRun,
    startRun: startStageRun,
    submit,
    cancel: cancelRun,
    cancelRun,
    getRun: pool.getRun,
    listRuns: pool.listRuns,
    getActiveRunCount: pool.getActiveRunCount,
    getRunEvents: pool.getRunEvents,
    subscribe: pool.subscribe,
    on: pool.on,
    off: pool.off,
    removeListener: pool.removeListener,
    dispose,
  };
}
