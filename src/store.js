import { reactive, computed, watch } from 'vue';
import {
  emptyDiscussion, discussionNotes, buildDiscussionPrompt, parseDiscussionReply,
  applyDiscussionReply, commitDiscussion, editDocument, mergeAffects, resolveDecisionConflict,
} from './discussion.js';
import { createFlowFromMarkdown, readBusinessFlow } from './discussion-flow.js';
import { extractCodeDesign } from './code-design.js';
import { checkRequirements } from './requirement-check.js';
import {
  WORKFLOW_STAGES,
  ENABLED_STAGES,
  STAGE_LABELS,
  GUIDE_STEPS,
  GUIDE_KEYS,
  createEmptyStages,
  createEmptyProfile,
  createEmptyGuide,
  isDiscussionComplete,
  canonicalizeSessions,
} from './session-key.js';
import {
  createEmptyDraft, createEmptyStep, draftText, entryText, openSlots, isOpen, logStep,
  entriesFromText, sameText, parseDraftReply, buildDraftPrompt, pendingCount, isDraftFinalized,
  MAX_ENTRY_CHARS, MAX_DRAFT_ENTRIES, DRAFT_LOG_LIMIT,
} from './draft.js';
import {
  diffDbDesign, diffCount, makeField, makeTable, nextId, tableOf,
  lintDbDesign, buildDdl, buildMigrationDdl,
  resolveOpenQuestionItems, normalizeOpenQuestionDrafts,
  DB_EDIT_KEYS, DB_DIALECTS, DIALECT_LABEL,
} from './db-design.js';
import {
  analyzeTaskPlan, normalizeTasksData, addTaskItem, updateTaskItem, removeTaskItem,
} from './tasks.js';
import {
  createRunState,
  transitionRun,
  isRunActive,
  TERMINAL_RUN_STATES,
  normalizeUsage,
} from './stores/run-fsm.js';
import { createUndoStack } from './stores/undo-stack.js';
import { hashArtifact, createLineage, computeStageStaleness } from '../shared/artifact-dag.mjs';

const api = window.api;

/** 响应式 Proxy 不能过 IPC（structured clone 会抛 "An object could not be cloned"），统一转纯对象 */
const plain = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

export const S = reactive({
  ready: false,
  claudeOk: false,
  claudeVersion: '',
  config: { root: '', frontend: '', backend: '' },
  configOpen: false,
  createOpen: false,        // 新建需求命名弹窗（侧栏 + 按钮与空状态主按钮共用）
  requirementGroups: [],
  sessions: [],             // 需求工作流列表：{ id, isRequirement, name, notes, projectRoot, claudeId, stage, stages, status, runningStage, claudeError }
  activeId: null,
  sessionSeq: 0,
  analyzing: false,
  dataRev: 0,               // 每次阶段产物更新 +1：驱动图重建
  currentFn: 'all',         // apiFlow 阶段的当前接口页签
  scheduleOpen: false,
  serverOpen: false,
  sidebarOpen: true,        // 左栏需求列表（抽屉式，可收起）
  terminalOpen: false,      // 底部终端抽屉是否展开（默认折叠，由用户手动打开）
  terminalHeight: 300,      // 终端抽屉高度（px）
  terminalFocusNonce: 0,
  terminal: { alive: false, error: '' },
  contextUsage: null,       // 当前终端会话的上下文用量（token）：{ contextTokens, inputTokens, cacheReadTokens, cacheCreationTokens, outputTokens, model, sessionId }
  layouts: {},              // "<claudeId>|bizFlow" 或 "<claudeId>|apiFlow|<fn>" -> { nodeName: {x,y} }
  layoutDirty: false,
  layoutHasSaved: false,
  // v1.2 数据库表设计（Tab 2）
  dbSelected: null,      // 当前选中的表 id
  dbFilter: '',          // 表清单搜索词
  dbSort: 'name',        // name | fields | relations
  dbOnlyRelated: false,  // ER 图「只看关联」
  dbEditing: false,      // 表详情编辑模式（FR-19）
  dbDialect: 'mysql',    // 目标方言（FR-9），生成结果到达时按 AI 识别结果同步
  dbChanges: {},         // [sessionId] -> { summary, count, baseline } 变更摘要（FR-22），随会话持久化
  dbManual: {},          // [sessionId] -> true 表设计被手动修改过（FR-20）
  dbSchemaByRoot: {},    // [projectRoot] -> workspaceIndex.existingSchema（内存缓存，用于识别相对于现有库表的字段增改）
  toast: '',
  toastAction: null,      // 当前提示条上的操作（如删除后的「撤销」），随提示一起清除
  toastDuration: 2600,    // 最近一次提示条的停留毫秒数（供 ToastStack 遵守撤销/长提示时长）
  toastSeq: 0,            // 单调序号：连续相同文案也能触发入栈
  toastEvent: null,       // 显式类型与原地更新事件：{ op, id, text, type, duration, action }
  // v2 架构状态（多需求/多阶段流式运行态、表设计撤销栈计数、工作区索引缓存）
  runs: {},               // "${sessionId}:${stage}" (兼容旧 [sessionId]) -> runFsmState
  dbUndoRev: 0,           // 撤销/重做栈变更计数（驱动 canUndoDb / canRedoDb 响应式更新）
  workspaceIndex: null,   // 缓存的 workspaceIndex 结果
});

export const activeSession = () => S.sessions.find(s => s.id === S.activeId) || null;
export const currentStage = () => activeSession()?.stage || 'discuss';
export const currentBizFlow = () => activeSession()?.stages?.bizFlow?.data || null;
export const currentApiFlow = () => activeSession()?.stages?.apiFlow?.data || null;
export const currentFunctions = () => currentApiFlow()?.functions || [];
export const currentCodeDesign = () => activeSession()?.stages?.codeDesign?.data || null;
// Legacy plans remain readable and resumable until a design is created.
export function isCodeDesignConfirmed(s = activeSession()) {
  const slot = s?.stages?.codeDesign;
  if (slot?.edit != null) return false;
  if (!slot?.data) return !!s?.stages?.tasks?.data && !s.stages.tasks.lineage?.upstream?.codeDesign;
  return !!(slot.confirmed && slot.data.document?.trim() && stageStaleness('codeDesign', s).status === 'fresh');
}
export const currentTasks = () => activeSession()?.stages?.tasks?.data || null;
export const currentImplement = () => activeSession()?.stages?.implement?.data || null;
export const currentDbDesign = () => activeSession()?.stages?.dbDesign?.data || null;
export const isDbDesignConfirmed = (session = activeSession()) =>
  !!(session?.stages?.dbDesign?.data && session?.stages?.dbDesign?.confirmed);
export const isTasksConfirmed = (session = activeSession()) =>
  !!(session?.stages?.tasks?.data && session?.stages?.tasks?.confirmed);
export const dbDialectOf = () => DB_DIALECTS.some(d => d.value === S.dbDialect) ? S.dbDialect : (currentDbDesign()?.dialect || 'mysql');
export const setTerminalState = (state) => { Object.assign(S.terminal, state); };

const DB_HISTORY_LIMIT = 10;
const DOWNSTREAM_STAGES = new Set(['codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
const dbUndoStack = createUndoStack({ limit: 40 });

function clearDbUndoStack() {
  dbUndoStack.clear();
  S.dbUndoRev += 1;
}

function runSlotKey(sessionId, stage) {
  const st = String(stage || '').trim();
  return st ? `${sessionId}:${st}` : String(sessionId);
}

function runsForSession(sessionId) {
  if (sessionId == null) return [];
  const sidStr = String(sessionId);
  const out = [];
  for (const [key, run] of Object.entries(S.runs)) {
    if (!run || typeof run !== 'object') continue;
    if (
      key === sidStr ||
      key.startsWith(`${sidStr}:`) ||
      (run.sessionId != null && String(run.sessionId) === sidStr)
    ) {
      out.push({ key, run });
    }
  }
  return out;
}

export const activeRun = () => {
  const s = activeSession();
  if (!s) return null;
  const stage = s.stage || 'discuss';
  const entries = runsForSession(s.id);
  if (!entries.length) return null;
  const activeForStage = entries.find(({ run }) => isRunActive(run) && run.stage === stage);
  if (activeForStage) return activeForStage.run;
  const activeAny = entries
    .filter(({ run }) => isRunActive(run))
    .sort((a, b) => (Number(b.run.startedAt) || 0) - (Number(a.run.startedAt) || 0));
  if (activeAny.length) return activeAny[0].run;
  const recentForStage = entries
    .filter(({ run }) => run.stage === stage)
    .sort((a, b) => (Number(b.run.finishedAt || b.run.startedAt) || 0) - (Number(a.run.finishedAt || a.run.startedAt) || 0));
  if (recentForStage.length) return recentForStage[0].run;
  return S.runs[s.id] || null;
};
export const backgroundRunningCount = computed(() =>
  Object.values(S.runs).filter(r => isRunActive(r)).length
);
export const currentDbLint = computed(() => {
  const d = currentDbDesign();
  return d ? lintDbDesign(d, { dialect: dbDialectOf() }) : [];
});
export const currentDbHistory = computed(() =>
  activeSession()?.stages?.dbDesign?.history || []
);
export const canUndoDb = computed(() => {
  void S.dbUndoRev;
  return dbUndoStack.canUndo();
});
export const canRedoDb = computed(() => {
  void S.dbUndoRev;
  return dbUndoStack.canRedo();
});

function discussVersionOf(s) {
  if (s?.discussion?.version) return s.discussion.version;
  const d = s?.draft;
  if (!d || typeof d !== 'object') return 0;
  return GUIDE_KEYS.reduce((sum, k) => sum + (Number(d[k]?.version) || 0), 0);
}

/** 只比较进入下游的需求内容。历史需求首次载入时沿用旧指纹，避免把迁移本身视为业务变化。 */
function discussContentHash(s) {
  if (!s || typeof s !== 'object') return hashArtifact(null);
  if (s.discussion?.version) {
    return s.discussion.headHash || hashArtifact(discussionNotes(s.discussion));
  }
  return hashArtifact(plain({
    guide: s.guide || createEmptyGuide(),
    notes: String(s.notes || '').trim(),
    profile: s.profile || createEmptyProfile(),
    openQuestions: Array.isArray(s.openQuestions) ? s.openQuestions : [],
  }));
}

function currentUpstreamHeads(s) {
  if (!s) return {};
  const heads = {
    discuss: { version: discussVersionOf(s), hash: discussContentHash(s) },
  };
  for (const st of ['dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']) {
    const slot = s.stages?.[st];
    if (slot?.data) {
      heads[st] = {
        version: (Array.isArray(slot.history) ? slot.history.length : 0) + 1,
        hash: hashArtifact(plain(slot.data)),
      };
    }
  }
  return heads;
}

/** 计算阶段相对于上游最新产物的过时状态；无 lineage 的旧版会话一律视为 fresh，不误报。 */
export function stageStaleness(stage, s = activeSession()) {
  if (!s || !stage || !s.stages?.[stage]) return { status: 'missing', reasons: [] };
  const slot = s.stages[stage];
  if (!slot.data) return { status: 'missing', reasons: [] };
  if (!slot.lineage || !slot.lineage.upstream) return { status: 'fresh', reasons: [] };
  try {
    return computeStageStaleness(stage, slot, currentUpstreamHeads(s));
  } catch {
    return { status: 'fresh', reasons: [] };
  }
}

// Only completed runs with an unchanged blueprint can be reviewed against revised upstream text.
export function canReconfirmImplementation(s = activeSession()) {
  const slot = s?.stages?.implement;
  const queue = slot?.data?.queue;
  if (!queue?.workspace?.head || !queue.runId || queue.runId !== slot.data.executionId || slot.data.pending || slot.data.error
      || implementing(s) || implementationBlockReason(s) || stageStaleness('implement', s).status !== 'stale') return false;
  const plan = s.stages.tasks.data;
  if (slot.lineage?.upstream?.tasks?.hash !== hashArtifact(plain(plan))) return false;
  const done = new Set(queue.tasks?.filter(t => t.status === 'done').map(t => t.taskId));
  return done.size === plan.tasks.length && done.size === queue.tasks?.length && plan.tasks.every(t => done.has(t.id));
}

export function reconfirmImplementation() {
  const s = activeSession();
  if (!canReconfirmImplementation(s)) return false;
  const slot = s.stages.implement;
  const previous = slot.lineage;
  if (!markStageFresh('implement', s)) return false;
  // Keep the original run inputs and signature intact for audit and recovery.
  slot.reviewedAgainst = { runId: slot.data.queue.runId, original: slot.reviewedAgainst?.original || previous, at: new Date().toISOString() };
  slot.confirmed = true;
  persistSessions();
  return true;
}

/** 忽略上游变更，将阶段血缘对齐到当前上游哈希并落盘。 */
export function markStageFresh(stage, s = activeSession()) {
  if (!s || !stage || !s.stages?.[stage]?.data) return false;
  try {
    s.stages[stage].lineage = createLineage(stage, currentUpstreamHeads(s));
    persistSessions();
    return true;
  } catch {
    return false;
  }
}

export const stats = computed(() => {
  const fns = currentFunctions();
  if (S.currentFn === 'all') {
    return {
      fn: fns.length,
      logic: fns.reduce((a, f) => a + (f.logic?.length || 0), 0),
      cls: new Set(fns.flatMap(f => (f.logic || []).map(l => (l.where || '').split('.')[0]).filter(Boolean))).size
    };
  }
  const f = fns.find(x => x.id === S.currentFn);
  if (!f) return { fn: 0, logic: 0, cls: 0 };
  return {
    fn: 1,
    logic: f.logic?.length || 0,
    cls: new Set((f.logic || []).map(l => (l.where || '').split('.')[0]).filter(Boolean)).size
  };
});

function parseEventTimestamp(event) {
  const direct = event?.at ?? event?.ts;
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  if (typeof direct === 'string' && direct.trim()) {
    const parsed = Date.parse(direct);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (event?.createdAt != null) {
    if (typeof event.createdAt === 'number' && Number.isFinite(event.createdAt)) return event.createdAt;
    const parsed = Date.parse(String(event.createdAt));
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

/* ---------------- 初始化 ---------------- */
let unwireEvents = null;
let unwireRunEvents = null;
let beforeUnloadWired = false;

function hydrateDaemonRun(item) {
  if (!item || typeof item !== 'object' || item.meta?.taskQueue) return;
  const status = String(item.status || '').trim();
  if (!isRunActive({ status })) return;
  const sessionKey = resolveRunSessionKey(item);
  if (sessionKey == null) return;
  const runId = item.runId ?? item.id ?? null;
  const stage = item.stage ?? null;
  const slotKey = runSlotKey(sessionKey, stage);
  const existing = S.runs[slotKey];
  if (existing && runId && existing.requestId === runId && existing.status !== 'idle') return;
  let usage = item.usage && typeof item.usage === 'object' ? normalizeUsage(item.usage) : null;
  if (!usage) {
    const rawUsage = {};
    if (Number(item.inputTokens) > 0) rawUsage.inputTokens = Number(item.inputTokens);
    if (Number(item.outputTokens) > 0) rawUsage.outputTokens = Number(item.outputTokens);
    if (Number(item.cacheReadTokens) > 0) rawUsage.cacheReadTokens = Number(item.cacheReadTokens);
    if (Number(item.cacheCreationTokens) > 0) rawUsage.cacheCreationTokens = Number(item.cacheCreationTokens);
    if (Number(item.costUsd) > 0) rawUsage.costUsd = Number(item.costUsd);
    if (typeof item.model === 'string' && item.model.trim()) rawUsage.model = item.model.trim();
    if (Object.keys(rawUsage).length) usage = normalizeUsage(rawUsage);
  }
  const startedAt = parseEventTimestamp({ at: item.startedAt, createdAt: item.createdAt });
  S.runs[slotKey] = createRunState({
    status,
    requestId: runId,
    sessionId: sessionKey,
    stage,
    guideKey: item.guideKey ?? null,
    repairAttempt: Number(item.repairAttempts) || 0,
    usage,
    startedAt,
    error: typeof item.error === 'string' ? item.error : '',
  });
}

function hydrateActiveDaemonRuns() {
  if (typeof api?.runList !== 'function') return;
  try {
    Promise.resolve(api.runList({ activeOnly: true }))
      .then(res => {
        const items = Array.isArray(res) ? res : (Array.isArray(res?.runs) ? res.runs : []);
        for (const item of items) hydrateDaemonRun(item);
      })
      .catch(() => {});
  } catch { /* ignore daemon unavailable */ }
}

export async function initApp() {
  S.dbManual = {};
  const settled = await Promise.allSettled([
    api.getConfig(), api.loadSessions(), api.loadLayouts(), api.claudeCheck()
  ]);
  const val = (i, fallback) => (settled[i]?.status === 'fulfilled' && settled[i].value != null ? settled[i].value : fallback);
  const cfg = val(0, {});
  const ses = val(1, { sessions: [], activeId: null });
  const layouts = val(2, {});
  const ck = val(3, { ok: false, version: '' });
  S.claudeOk = !!ck.ok;
  S.claudeVersion = ck.version || '';
  S.config = { ...S.config, ...cfg };
  S.layouts = layouts || {};

  const groups = new Map();
  for (const group of Array.isArray(ses?.requirementGroups) ? ses.requirementGroups : []) {
    if (typeof group?.id !== 'string' || !group.id || !normalizeReqName(group.name)) continue;
    groups.set(group.id, { id: group.id, name: normalizeReqName(group.name), collapsed: group.collapsed === true });
  }
  S.requirementGroups = [...groups.values()];
  if (ses?.sessions?.length) {
    S.sessions = ses.sessions;
    S.sessionSeq = Math.max(0, ...S.sessions.map(s => Number(s.id) || 0));
    S.activeId = ses.activeId ?? S.sessions[0]?.id ?? null;
  }
  wireEvents();

  const canonical = canonicalizeSessions(S.sessions, {
    root: S.config.root,
    activeId: S.activeId
  });
  for (const s of canonical.sessions) {
    if (s.stages?.dbDesign?.manual) S.dbManual[s.id] = true;
    if (s.stages?.dbDesign?.changes) S.dbChanges[s.id] = plain(s.stages.dbDesign.changes);
  }
  for (const session of canonical.sessions) {
    if (!groups.has(session.groupId)) delete session.groupId;
  }
  S.sessions = canonical.sessions;
  S.activeId = canonical.activeId;
  S.sessionSeq = Math.max(0, ...S.sessions.map(s => Number(s.id) || 0));
  syncDbSessionUi(activeSession());
  hydrateActiveDaemonRuns();
  for (const session of S.sessions) void recoverImplementation(session);

  // 关闭窗口或刷新前同步排入主进程保存队列，避免最后 300ms 防抖期内的修改丢失
  if (!beforeUnloadWired && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    beforeUnloadWired = true;
    window.addEventListener('beforeunload', () => {
      if (persistT) { clearTimeout(persistT); persistT = null; saveSessionsSnapshot(true); }
    });
  }

  S.terminalOpen = false;
  if (S.sessions.length) persistSessions();
  S.ready = true;
}

// 请求令牌只活在本次 renderer 生命周期中，不落盘、不在重启后恢复。
const pendingRequests = new Map();
const ownsRequest = op => !!op && pendingRequests.get(op.requestId) === op &&
  S.sessions.includes(op.session) && op.session.claudeId === op.sessionId &&
  op.session.runningRequestId === op.requestId;
const canSendRequest = op => ownsRequest(op) && S.activeId === op.session.id &&
  S.config.root === op.root && (!op.session.projectRoot || op.session.projectRoot === op.root);

/** 现在能不能向 MaiLuo 发请求。返回空串表示可以；否则是原因，界面拿它作置灰按钮的提示，和 beginRequest 的拦截同一口径。 */
export function requestBlockReason(s = activeSession()) {
  if (!s) return '没有选中的需求';
  if (s.status === 'running') return 'MaiLuo 正在处理其他请求，可等待或停止';
  if (!S.config.root) return '请先配置项目根路径';
  if (s.projectRoot && s.projectRoot !== S.config.root) return '当前需求属于另一个项目根路径，请先切换回原项目';
  return '';
}

/** 复用终端时，仅清理当前 renderer 已失去跟踪的请求；不打断仍受跟踪的请求或手动对话。 */
export async function recoverTerminalRequest(sessionId, busy) {
  if (!busy?.requestId || activeSession()?.claudeId !== sessionId) return;
  const op = pendingRequests.get(busy.requestId);
  if (ownsRequest(op) && op.sessionId === sessionId) return;
  const result = await api.terminalCancel({ sessionId, requestId: busy.requestId });
  // 请求可能恰好在取消前完成或被替换；宿主按精确 ID 拒绝，不应误伤后续请求。
  if (result?.ok && activeSession()?.claudeId === sessionId)
    showToast('窗口重新连接，已取消上次未完成的请求；草稿已保留，请重新提交', 6000);
}

function beginRequest(s, stage, guideKey = null) {
  if (s.status === 'running') { showToast('当前需求已有任务正在执行中，可等待回复或取消'); return null; }
  if (!S.config.root) { S.configOpen = true; return null; }
  if (s.projectRoot && s.projectRoot !== S.config.root) {
    showToast('当前需求属于另一个项目根路径，请先切换回原项目'); return null;
  }
  const op = {
    session: s, sessionId: ensureSessionUuid(s), requestId: crypto.randomUUID(),
    root: S.config.root, stage, guideKey, sent: false
  };
  pendingRequests.set(op.requestId, op);
  s.status = 'running'; s.runningStage = stage;
  s.runningRequestId = op.requestId; s.runningGuideKey = guideKey;
  s.claudeError = '';
  s.draftFailure = null;
  S.analyzing = true;
  persistSessions();
  return op;
}

/** reported：失败原因已经由别处（草稿的出错条）呈现，不再写进 claudeError，避免同一个错误出现两次。 */
function endRequest(op, { error = '', canceled = false, reported = false } = {}) {
  if (!ownsRequest(op)) return;
  const s = op.session;
  pendingRequests.delete(op.requestId);
  op.ok = !error && !canceled;
  s.runningRequestId = null; s.runningGuideKey = null; s.runningStage = null; s.runningDraft = null;
  s.status = error && !canceled ? 'error' : s.stages?.[op.stage]?.data ? 'done' : 'idle';
  s.claudeError = canceled || reported ? '' : error;
  if (S.activeId === s.id) S.analyzing = false;
  persistSessions();
}

function failRequest(op, message) {
  if (!ownsRequest(op)) return;
  // 草稿请求的失败落在出错条上，可以从那里按原样重试。
  const fill = op.fill;
  if (fill?.kind.startsWith('draft-')) {
    op.session.draftFailure = { key: op.guideKey, mode: fill.mode, entryId: fill.entryId, reason: fill.reason || '', message };
  }
  endRequest(op, { error: message, reported: !!fill?.kind.startsWith('draft-') });
  if (S.activeId === op.session.id) showToast(message, 6000);
}

function abortSessionRequest(s) {
  if (!s?.runningRequestId) return;
  const op = pendingRequests.get(s.runningRequestId);
  const payload = { sessionId: s.claudeId, requestId: s.runningRequestId };
  if (op) endRequest(op, { canceled: true });
  else {
    s.status = 'idle'; s.runningStage = null; s.runningRequestId = null; s.runningGuideKey = null;
    s.runningDraft = null;
    if (S.activeId === s.id) S.analyzing = false;
  }
  // 先作废令牌，再发取消 IPC。等待就绪时还没有发送，不应打断终端中的其他输入。
  if (op?.sent) void (async () => {
    try { await api.terminalCancel(payload); }
    catch { if (S.activeId === s.id) showToast('已停止等待；终端中断失败，可在底部终端按 Esc', 6000); }
  })();
  persistSessions();
}

function invalidateDownstreamConfirmed(s, stage) {
  const idx = WORKFLOW_STAGES.indexOf(stage);
  if (idx < 0 || !s?.stages) return;
  for (let i = idx + 1; i < WORKFLOW_STAGES.length; i++) {
    if (s.stages[WORKFLOW_STAGES[i]]) s.stages[WORKFLOW_STAGES[i]].confirmed = false;
  }
}

function applyDigestResult(s, data) {
  if (!s || !data || typeof data !== 'object') return false;
  const p = s.profile || createEmptyProfile();
  for (const k of ['goal', 'background', 'scope', 'constraints']) {
    if (typeof data[k] === 'string') p[k] = data[k].trim();
  }
  const strings = values => values.map(x => String(x ?? '').trim()).filter(Boolean);
  if (Array.isArray(data.acceptance)) p.acceptance = strings(data.acceptance);
  if (Array.isArray(data.openQuestions)) s.openQuestions = strings(data.openQuestions);
  s.profile = p;
  return true;
}

/** 统一阶段结果落地逻辑，供 legacy terminal:event 与 v2 run:completed 共享 */
function applyStageResult(s, stage, data, { source = 'ai' } = {}) {
  if (!s || !stage || !data || typeof data !== 'object') return false;
  if (stage === 'digest') {
    if (!applyDigestResult(s, data)) return false;
    persistSessions();
    return true;
  }
  if (!s.stages?.[stage]) return false;
  const prevSlot = s.stages[stage];
  const prevData = prevSlot.data;
  const nowIso = new Date().toISOString();
  const nextSlot = { data, confirmed: false, updatedAt: nowIso };
  if (stage === 'dbDesign' || stage === 'codeDesign') {
    const prevHistory = Array.isArray(prevSlot.history) ? prevSlot.history.slice() : [];
    const prevManual = !!(prevSlot.manual || (stage === 'dbDesign' && S.dbManual[s.id]));
    if (prevData) {
      const nextVer = prevHistory.length
        ? Math.max(...prevHistory.map(h => Number(h.version) || 0)) + 1
        : 1;
      prevHistory.unshift({
        version: nextVer,
        at: prevSlot.updatedAt || nowIso,
        source: prevManual ? 'manual' : (prevSlot.source || 'ai'),
        data: plain(prevData),
        lineage: prevSlot.lineage ? plain(prevSlot.lineage) : null,
      });
    }
    nextSlot.history = prevHistory.slice(0, DB_HISTORY_LIMIT);
    nextSlot.lineage = createLineage(stage, currentUpstreamHeads(s));
    nextSlot.manual = source === 'manual';
    nextSlot.source = source;
    if (stage === 'dbDesign') {
      const prunedDrafts = normalizeOpenQuestionDrafts(prevSlot.openQuestionDrafts, resolveOpenQuestionItems(data));
      if (Object.keys(prunedDrafts).length) nextSlot.openQuestionDrafts = prunedDrafts;
    }
  } else {
    try {
      nextSlot.lineage = createLineage(stage, currentUpstreamHeads(s));
    } catch { /* 非 DAG 阶段跳过 */ }
  }
  s.stages[stage] = nextSlot;
  invalidateDownstreamConfirmed(s, stage);
  S.dataRev += 1;
  if (stage === 'dbDesign') onDbDesignArrived(s, prevData, data);
  persistSessions();
  return true;
}

function formatRunErrorItems(errors) {
  if (!Array.isArray(errors)) return undefined;
  return errors.map(e => {
    if (typeof e === 'string') return e;
    if (e && typeof e === 'object') {
      const msg = String(e.message ?? e.error ?? '').trim();
      const loc = e.path && e.path !== '$' ? `${e.path}: ` : '';
      return msg ? `${loc}${msg}` : JSON.stringify(e);
    }
    return String(e ?? '');
  }).filter(Boolean);
}

function resolveRunSession(event) {
  if (!event || typeof event !== 'object') return null;
  const candidates = [event.sessionId, event.requirementId, event.providerSessionId]
    .filter(v => v != null && v !== '')
    .map(String);
  for (const cand of candidates) {
    const match = S.sessions.find(x =>
      (x.daemonRequirementId && String(x.daemonRequirementId) === cand) ||
      String(x.id) === cand ||
      (x.claudeId && String(x.claudeId) === cand)
    );
    if (match) return match;
  }
  return null;
}

function resolveRunSessionKey(event) {
  const matched = resolveRunSession(event);
  if (matched) return matched.id;
  const reqId = event?.runId ?? event?.requestId;
  if (reqId != null && reqId !== '') {
    for (const r of Object.values(S.runs)) {
      if (r && (r.requestId === reqId || r.runId === reqId) && r.sessionId != null) {
        return r.sessionId;
      }
    }
  }
  const fallback = [event?.sessionId, event?.requirementId, event?.providerSessionId]
    .find(v => v != null && v !== '');
  return fallback ?? null;
}

function findRunSlotKey(sessionKey, stage, requestId) {
  if (requestId != null && requestId !== '') {
    for (const [k, r] of Object.entries(S.runs)) {
      if (r && (r.requestId === requestId || r.runId === requestId)) return k;
    }
  }
  if (stage) return runSlotKey(sessionKey, stage);
  const existingForSession = runsForSession(sessionKey).find(({ run }) => isRunActive(run));
  if (existingForSession) return existingForSession.key;
  return runSlotKey(sessionKey, null);
}

function adaptRunEvent(event, sessionKey) {
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') return null;
  const reqId = event.runId ?? event.requestId ?? null;
  const at = parseEventTimestamp(event);
  const usage = event.usage && typeof event.usage === 'object' ? normalizeUsage(event.usage) : undefined;
  const base = {
    requestId: reqId,
    sessionId: sessionKey,
    stage: event.stage ?? null,
    guideKey: event.guideKey ?? null,
    at,
  };
  switch (event.type) {
    case 'run:queued':
      return { ...base, type: 'SUBMIT' };
    case 'run:started':
      return { ...base, type: 'START' };
    case 'agent:tool_start':
      return {
        ...base,
        type: 'TOOL_START',
        id: event.toolUseId ?? event.id ?? event.toolId,
        name: event.toolName ?? event.name ?? event.tool ?? 'tool',
        input: event.input ?? null,
      };
    case 'agent:tool_end':
      return {
        ...base,
        type: 'TOOL_END',
        id: event.toolUseId ?? event.id ?? event.toolId,
        name: event.toolName ?? event.name ?? event.tool,
      };
    case 'agent:thinking':
      return {
        ...base,
        type: 'THINKING',
        ...(event.partial ? { delta: event.text ?? event.delta ?? '' } : { text: event.text ?? event.delta ?? '' }),
      };
    case 'agent:text_delta':
      return { ...base, type: 'TEXT_DELTA', delta: event.delta ?? event.text ?? '' };
    case 'agent:usage':
      return { ...base, type: 'USAGE', usage };
    case 'contract:validating':
      return { ...base, type: 'VALIDATING' };
    case 'contract:repairing':
      return {
        ...base,
        type: 'REPAIRING',
        attempt: event.attempt,
        errors: formatRunErrorItems(event.errors),
        error: event.error,
      };
    case 'run:completed':
      return {
        ...base,
        type: 'COMPLETE',
        result: event.data !== undefined ? event.data : event.result,
        usage,
      };
    case 'run:failed':
      return {
        ...base,
        type: 'FAIL',
        error: event.error ?? event.message,
        errors: formatRunErrorItems(event.errors),
      };
    case 'run:canceling':
      return { ...base, type: 'CANCEL_REQUEST' };
    case 'run:canceled':
      return { ...base, type: 'CANCELED' };
    default:
      // 直接发送 run-fsm 大写事件（如 SUBMIT / START / TOOL_START 等）时原样透传。
      return {
        ...base,
        ...event,
        ...(usage ? { usage } : {}),
        requestId: reqId ?? event.requestId ?? null,
        sessionId: sessionKey,
        at,
      };
  }
}

const TERMINAL_RUN_STATE_SET = new Set(TERMINAL_RUN_STATES);

function handleRunEvent(event) {
  if (event?.stage === 'implement' || event?.type === 'plan:progress' || event?.type === 'plan:activity') {
    const owner = S.sessions.find(s => s.stages?.implement?.data?.executionId === event.runId && !!event.runId);
    if (owner) return receiveQueueEvent(owner, event);
    if (event.taskQueue || event.queue || event.data?.queue) return;
  }
  const sessionKey = resolveRunSessionKey(event);
  if (sessionKey == null) return;
  const fsmEv = adaptRunEvent(event, sessionKey);
  if (!fsmEv) return;
  const slotKey = findRunSlotKey(sessionKey, fsmEv.stage, fsmEv.requestId);
  let cur = S.runs[slotKey] || createRunState({ sessionId: sessionKey, stage: fsmEv.stage });
  if (!fsmEv.stage && cur.stage) fsmEv.stage = cur.stage;
  const isNewLaunch = fsmEv.type === 'SUBMIT' || fsmEv.type === 'START';
  const hasMismatch = !!(cur.requestId && fsmEv.requestId && cur.requestId !== fsmEv.requestId);
  if (hasMismatch && !isNewLaunch) return;
  if (TERMINAL_RUN_STATE_SET.has(cur.status) && fsmEv.type === 'START') {
    cur = transitionRun(cur, { type: 'RESET', init: { sessionId: sessionKey, stage: fsmEv.stage } });
  } else if (cur.status === 'idle' && !['SUBMIT', 'START', 'RESET'].includes(fsmEv.type)) {
    cur = transitionRun(cur, {
      type: 'START',
      requestId: fsmEv.requestId,
      sessionId: sessionKey,
      stage: fsmEv.stage,
      guideKey: fsmEv.guideKey,
      at: fsmEv.at,
    });
  }
  const wasTerminal = TERMINAL_RUN_STATE_SET.has(cur.status);
  const next = transitionRun(cur, fsmEv);
  const stored = fsmEv.requestId && !next.requestId ? { ...next, requestId: fsmEv.requestId } : next;
  S.runs[slotKey] = stored;

  if (wasTerminal) return;
  const session = resolveRunSession(event) || S.sessions.find(x => String(x.id) === String(sessionKey)) || null;
  if (!session) return;
  const active = session.id === S.activeId;

  if (fsmEv.type === 'COMPLETE' && stored.status === 'completed') {
    const stage = stored.stage || event.stage;
    const resultData = event.data !== undefined ? event.data : event.result;
    if (stage && resultData && typeof resultData === 'object') {
      if (stage === 'digest') {
        applyStageResult(session, 'digest', resultData);
        session.claudeError = '';
        if (active) showToast('✓ AI 已把讨论要点提炼进需求画像');
      } else if (session.stages?.[stage]) {
        applyStageResult(session, stage, resultData, { source: 'ai' });
        session.claudeError = '';
        if (!session.runningRequestId) session.status = 'done';
        if (active) {
          if (stage === 'apiFlow') S.currentFn = 'all';
          showToast(`✓ ${STAGE_LABELS[stage] || stage}已生成`);
        }
      }
    }
  } else if (fsmEv.type === 'FAIL' && stored.status === 'failed') {
    const errMsg = stored.error || String(event.error ?? event.message ?? '执行失败');
    session.claudeError = errMsg;
    if (!session.runningRequestId) session.status = 'error';
    if (active) showToast(errMsg, 6000);
  }
}

function wireEvents() {
  unwireEvents?.();
  unwireRunEvents?.();
  unwireRunEvents = typeof api?.onRunEvent === 'function' ? api.onRunEvent(handleRunEvent) : null;
  unwireEvents = api.onTerminalEvent(event => {
    if (!event) return;
    // 用量只跟随终端正在跑的会话，与请求跟踪无关（usage 事件不带 requestId，手动对话也会发）；
    // 切换需求后迟到的旧事件不覆盖新会话的用量。
    if (event.type === 'usage') {
      if (event.sessionId && activeSession()?.claudeId === event.sessionId) S.contextUsage = event.usage || null;
      return;
    }
    const s = S.sessions.find(x => x.claudeId && x.claudeId === event.sessionId);
    const op = pendingRequests.get(event.requestId);
    if (!s || !ownsRequest(op) || op.session !== s) return;
    const active = s.id === S.activeId;
    if (event.type === 'hint') { if (active) showToast(event.text, 9000); return; }
    if (event.type !== (op.stage === 'discuss' ? 'discussion' : 'analysis')) return;
    if (event.type === 'analysis' && event.stage !== op.stage) return;
    if (event.canceled) { endRequest(op, { canceled: true }); return; }
    if (!event.ok) { failRequest(op, event.error || '本次请求执行失败，请重试'); return; }

    if (event.type === 'discussion') {
      if (op.fill?.kind === 'conversation') {
        const d = s.discussion;
        if (d.version !== op.fill.version || d.edit != null) {
          failRequest(op, '需求已修改，未覆盖当前文档。请按新内容重试。');
          return;
        }
        const reply = parseDiscussionReply(event.text);
        if (!reply) { failRequest(op, '未收到完整的需求文档，已保留本次输入。'); return; }
        if (!applyDiscussionReply(d, reply, op.fill.input)) {
          failRequest(op, '回复与已有决定冲突，已保留原文档。请重试或重新讨论该决定。');
          return;
        }
        endRequest(op);
        return;
      }
      // 兼容旧版草稿请求。
      const outcome = applyDraftReply(s, op, String(event.text || '').trim());
      if (!outcome) { endRequest(op, { reported: true }); if (active) showToast(s.draftFailure.message, 6000); return; }
      endRequest(op);
      if (active) showToast(outcome.toast);
      return;
    }

    const stage = op.stage;
    if (!event.data) { failRequest(op, '未收到有效的阶段结果，请重试'); return; }
    // digest 只写需求画像，不改变阶段或下游确认状态。空数组是明确清空，不是忽略。
    if (stage === 'digest') {
      applyStageResult(s, 'digest', event.data);
      endRequest(op);
      if (active) showToast('✓ AI 已把讨论要点提炼进需求画像');
      return;
    }

    if (s.stages?.[stage]) {
      applyStageResult(s, stage, event.data, { source: 'ai' });
      endRequest(op);
      if (active) {
        if (stage === 'apiFlow') S.currentFn = 'all';
        showToast(`✓ ${STAGE_LABELS[stage] || stage}已生成`);
      }
    }
  });
}

let toastT = null;
let toastIdSeq = 0;
export function showToast(msg, ms = 2600, action = null, type = '') {
  const duration = Math.max(1200, Number(ms) || 2600);
  S.toast = msg;
  S.toastAction = action;
  S.toastDuration = duration;
  S.toastEvent = { op: 'push', id: `t-${++toastIdSeq}`, text: msg, duration, action, type };
  S.toastSeq += 1;
  clearTimeout(toastT);
  toastT = setTimeout(() => { S.toast = ''; S.toastAction = null; }, duration);
  return S.toastEvent.id;
}

/** 推入一条持久进行中的进度 Toast，返回句柄 ID，结束后用 resolveToast 原地态变为成功或失败。 */
export function beginToast(text) {
  const id = `t-${++toastIdSeq}`;
  S.toast = text;
  S.toastAction = null;
  S.toastDuration = 0;
  S.toastEvent = { op: 'push', id, text, type: 'loading', duration: 0, action: null };
  S.toastSeq += 1;
  return id;
}

export function resolveToast(id, text, type = 'success', ms = 2800, action = null) {
  const duration = Math.max(1200, Number(ms) || 2800);
  S.toast = text;
  S.toastAction = action;
  S.toastDuration = duration;
  S.toastEvent = { op: 'update', id, text, type, duration, action };
  S.toastSeq += 1;
  clearTimeout(toastT);
  toastT = setTimeout(() => { S.toast = ''; S.toastAction = null; }, duration);
}

let persistT = null;
export function persistSessions(immediate = false) {
  clearTimeout(persistT);
  persistT = null;
  if (immediate) return saveSessionsSnapshot();
  persistT = setTimeout(() => { persistT = null; void saveSessionsSnapshot(); }, 300);
}

function saveSessionsSnapshot(sync = false) {
  const sessions = S.sessions.map(s => ({
    id: s.id,
    isRequirement: !s.freeChat,
    freeChat: s.freeChat || undefined,
    groupId: s.freeChat ? undefined : s.groupId,
    name: s.name,
    notes: s.notes || '',
    projectRoot: s.projectRoot || S.config.root,
    frontend: s.frontend || S.config.frontend || '',
    backend: s.backend || S.config.backend || '',
    claudeId: s.claudeId || null,
    historyId: s.historyId || s.claudeId || undefined,
    restoreEpoch: s.restoreEpoch || undefined,
    daemonRequirementId: s.daemonRequirementId || undefined,
    stage: s.stage || 'discuss',
    stages: s.stages,
    profile: s.profile || createEmptyProfile(),
    guide: s.guide || createEmptyGuide(),
    draft: s.draft || createEmptyDraft(GUIDE_KEYS),
    discussion: s.discussion,
    guideStep: Number.isInteger(s.guideStep) ? s.guideStep : 0,
    openQuestions: Array.isArray(s.openQuestions) ? s.openQuestions : [],
    claudeError: s.claudeError || '',
    status: s.status === 'running' ? 'idle' : (s.status || 'idle')
  }));
  const payload = plain({ sessions, activeId: S.activeId, requirementGroups: S.requirementGroups });
  if (sync && typeof api.saveSessionsSync === 'function') {
    try { api.saveSessionsSync(payload); } catch { /* ignore */ }
    return Promise.resolve();
  }
  return api.saveSessions(payload).catch(() => false);
}

/* ---------------- 项目配置 ---------------- */
export function rollbackBlocked(s = activeSession()) {
  return !s || S.analyzing || preflightBusy || s.status === 'running' ||
    !!s.stages.implement?.data?.pending || Object.values(S.runs).some(isRunActive);
}

export async function requirementHistory(action, options = {}, s = activeSession()) {
  if (!s || s !== activeSession()) throw new Error('需求已切换，请重新打开。');
  if (!api.requirementHistory) throw new Error('请重启桌面端以加载完整历史功能。');
  if (action !== 'list' && rollbackBlocked(s)) throw new Error('请等待当前任务结束。');
  ensureSessionUuid(s);
  s.historyId ||= s.claudeId;
  if (!await persistSessions(true)) throw new Error('保存需求失败，已停止操作。');
  if (s !== activeSession()) throw new Error('需求已切换，请重新打开。');
  if (action === 'restore' && rollbackBlocked(s)) throw new Error('请等待当前任务结束。');
  let result;
  try {
    result = await api.requirementHistory({ ...options, action, sessionId:s.id, claudeId:s.claudeId });
  } finally {
    // Replay unrelated edits that may have arrived while the main process held its write lock.
    if (action === 'restore') persistSessions();
  }
  if (result?.error) throw new Error(result.error);
  if (action === 'restore' && result?.session) {
    const index = S.sessions.indexOf(s);
    if (index < 0 || result.session.id !== s.id) throw new Error('需求已变化，请重新打开应用。');
    const [restored] = canonicalizeSessions([result.session], { root: S.config.root }).sessions;
    if (!restored) throw new Error('无法装载已恢复的需求。');
    for (const {key} of runsForSession(s.id)) delete S.runs[key];
    S.sessions[index] = restored;
    delete S.dbChanges[s.id];
    if (S.activeId === s.id) {
      clearDbUndoStack();
      syncDbSessionUi(restored);
      S.currentFn = 'all';
      S.contextUsage = null;
      S.dataRev++;
    }
    removedDraftEntry = null;
    await persistSessions(true);
    showToast(result.commit ? `文档与代码已恢复 · ${result.commit.slice(0,8)}` : '需求已恢复，项目代码无需变动', 4500);
  }
  return result;
}

let savingHistory = Promise.resolve();
export function recordRequirementVersion(reason, s = activeSession()) {
  if (!api.requirementHistory || !s || s !== activeSession() || rollbackBlocked(s)) return;
  savingHistory = savingHistory.then(async () => {
    if (s !== activeSession() || rollbackBlocked(s)) return;
    try { await requirementHistory('create', {reason}, s); }
    catch (error) { showToast(`未保存完整历史 · ${error.message}`, 3800); }
  });
  return savingHistory;
}

export async function saveConfigFlow(cfg) {
  const next = {
    ...S.config,
    root: String(cfg?.root ?? S.config.root ?? '').trim(),
    frontend: String(cfg?.frontend ?? S.config.frontend ?? '').trim(),
    backend: String(cfg?.backend ?? S.config.backend ?? '').trim(),
  };
  if (next.root && (!next.frontend || !next.backend)) {
    try {
      const det = await api.detectProjects(next.root);
      if (!next.frontend && det?.frontend) next.frontend = det.frontend;
      if (!next.backend && det?.backend) next.backend = det.backend;
    } catch { /* 探测失败不影响保存 */ }
  }
  await api.saveConfig(plain(next));
  S.config = next;
  S.configOpen = false;
  showToast('配置已保存');
}

/* ---------------- 需求工作流 CRUD ---------------- */
const normalizeReqName = name => String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);

/** 清理已删除或已重置会话关联的布局条目，避免 layouts.json 长期积累孤儿键。 */
function purgeSessionLayouts(claudeId) {
  if (!claudeId) return;
  const prefix = `${claudeId}|`;
  let removed = false;
  for (const key of Object.keys(S.layouts)) {
    if (key.startsWith(prefix)) { delete S.layouts[key]; removed = true; }
  }
  if (removed) api.saveLayouts(plain(S.layouts)).catch(() => {});
}

/** 切换 / 删除 / 重置会话时同步库表设计面板的瞬态 UI，避免上一个需求的编辑态、筛选、选中表或方言串台。 */
function syncDbSessionUi(s) {
  S.dbEditing = false;
  S.dbFilter = '';
  S.dbOnlyRelated = false;
  const slot = s?.stages?.dbDesign || null;
  const data = slot?.data || null;
  if (s && slot?.manual) S.dbManual[s.id] = true;
  else if (s) delete S.dbManual[s.id];
  if (s && slot?.changes && !Object.prototype.hasOwnProperty.call(S.dbChanges, s.id)) {
    S.dbChanges[s.id] = plain(slot.changes);
  }
  if (!data) { S.dbSelected = null; S.dbDialect = 'mysql'; return; }
  S.dbDialect = data.dialect === 'postgresql' ? 'postgresql' : 'mysql';
  const ids = (data.tables || []).map(t => t.id);
  if (!ids.includes(S.dbSelected)) S.dbSelected = ids[0] || null;
}

export function ensureSessionUuid(s) {
  const before = s.claudeId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.claudeId || '')) {
    s.claudeId = crypto.randomUUID();
  }
  if (before !== s.claudeId) persistSessions();
  return s.claudeId;
}

export function saveRequirementGroup(name, id = '') {
  const title = normalizeReqName(name);
  if (!title) return '请输入分组名称';
  if (S.requirementGroups.some(g => g.id !== id && g.name === title)) return '已存在同名分组';
  if (id) {
    const group = S.requirementGroups.find(g => g.id === id);
    if (!group) return '分组已不存在';
    group.name = title;
  } else {
    S.requirementGroups.unshift({ id: crypto.randomUUID(), name: title, collapsed: false });
  }
  persistSessions();
  return '';
}

export function removeRequirementGroup(id) {
  S.requirementGroups = S.requirementGroups.filter(g => g.id !== id);
  for (const session of S.sessions) {
    if (session.groupId === id) delete session.groupId;
  }
  persistSessions();
}

export function moveRequirement(id, groupId) {
  const session = S.sessions.find(s => s.id === id && !s.freeChat);
  const group = S.requirementGroups.find(g => g.id === groupId);
  if (!session || (groupId && !group)) return;
  session.groupId = group?.id;
  if (group) group.collapsed = false;
  persistSessions();
}

export function createRequirement(name = '', notes = '', groupId = '') {
  const group = S.requirementGroups.find(g => g.id === groupId);
  if (group) group.collapsed = false;
  return createSession(name, notes, false, group?.id);
}

export function createFreeChat() {
  return createSession('', '', true);
}

function createSession(name, notes, freeChat, groupId) {
  if (!S.config.root) { S.configOpen = true; return null; }
  abortSessionRequest(activeSession());
  S.sessionSeq += 1;
  const title = normalizeReqName(name) || `${freeChat ? '自由会话' : '需求'} ${S.sessionSeq}`;
  const s = {
    id: S.sessionSeq,
    isRequirement: !freeChat,
    freeChat,
    groupId,
    name: title,
    notes: String(notes || ''),
    projectRoot: S.config.root,
    frontend: S.config.frontend || '',
    backend: S.config.backend || '',
    claudeId: crypto.randomUUID(),
    claudeError: '',
    stage: 'discuss',
    stages: createEmptyStages(),
    profile: createEmptyProfile(),
    guide: createEmptyGuide(),
    draft: createEmptyDraft(GUIDE_KEYS),
    discussion: emptyDiscussion(),
    guideStep: 0,
    openQuestions: [],
    status: 'idle',
    runningStage: null,
    runningRequestId: null,
    runningGuideKey: null,
    runningDraft: null,
    draftFailure: null,
  };
  S.sessions.unshift(s);
  S.activeId = s.id;
  S.currentFn = 'all';
  S.contextUsage = null;
  S.analyzing = false;
  clearDbUndoStack();
  syncDbSessionUi(s);
  S.terminalFocusNonce += 1;
  persistSessions();
  return s;
}

export function renameRequirement(id, name) {
  const s = S.sessions.find(x => x.id === id);
  const trimmed = normalizeReqName(name);
  if (!s || !trimmed) return;
  s.name = trimmed;
  persistSessions();
}

export function deleteRequirement(id) {
  const idx = S.sessions.findIndex(x => x.id === id);
  if (idx < 0) return;
  const target = S.sessions[idx];
  const wasActive = S.activeId === id;
  abortSessionRequest(target);
  for (const { key, run } of runsForSession(id)) {
    if (isRunActive(run)) void cancelRun(run.requestId).then(() => {}, () => {});
    else delete S.runs[key];
  }
  if (target.claudeId) void api.terminalStop(target.claudeId);
  S.sessions.splice(idx, 1);
  delete S.dbChanges[id];
  delete S.dbManual[id];
  if (wasActive) clearDbUndoStack();
  purgeSessionLayouts(target.claudeId);
  if (removedDraftEntry?.sessionId === id) removedDraftEntry = null;
  if (wasActive) {
    const next = S.sessions[idx] || S.sessions[idx - 1] || null;
    S.activeId = next ? next.id : null;
    S.currentFn = 'all';
    S.contextUsage = null;
    S.analyzing = next?.status === 'running';
    syncDbSessionUi(next);
    if (!next) {
      S.terminalOpen = false;
      setTerminalState({ alive: false, error: '' });
      if (!target.claudeId) void api.terminalStop();
    }
  }
  persistSessions();
}

export function switchSession(id) {
  if (id === S.activeId) return;
  const s = S.sessions.find(x => x.id === id);
  if (!s) return;
  abortSessionRequest(activeSession());
  S.activeId = id;
  S.currentFn = 'all';
  S.contextUsage = null;
  S.analyzing = s.status === 'running';
  S.layoutDirty = false;
  S.layoutHasSaved = !!S.layouts[layoutKey()];
  clearDbUndoStack();
  syncDbSessionUi(s);
  persistSessions(true);
}

/* ---------------- 阶段流转与确认 ---------------- */
const schemaIndexPending = new Map();
const schemaRetryTimers = new Map();

function setDbChanges(s, value) {
  if (!s) return;
  if (value) {
    S.dbChanges[s.id] = value;
    if (s.stages?.dbDesign?.data) s.stages.dbDesign.changes = plain(value);
  } else if (value === null) {
    S.dbChanges[s.id] = null;
    if (s.stages?.dbDesign) delete s.stages.dbDesign.changes;
  } else {
    delete S.dbChanges[s.id];
    if (s.stages?.dbDesign) delete s.stages.dbDesign.changes;
  }
}

/** 加载工作区现有库表基线（仅内存缓存，用于识别相对于现有库表新增/变更的字段） */
export async function ensureDbSchemaBaseline(s = activeSession()) {
  const root = String(s?.projectRoot || S.config.root || '').trim();
  if (!root || typeof api?.workspaceIndex !== 'function') return null;
  if (Object.prototype.hasOwnProperty.call(S.dbSchemaByRoot, root)) {
    return S.dbSchemaByRoot[root];
  }
  if (schemaIndexPending.has(root)) return schemaIndexPending.get(root);
  const task = (async () => {
    try {
      const res = await api.workspaceIndex(root);
      if (res && res.ok !== false && res.existingSchema && Array.isArray(res.existingSchema.tables)) {
        S.dbSchemaByRoot[root] = res.existingSchema;
        S.workspaceIndex = res;
        return res.existingSchema;
      }
      if (res?.ok === false && /未就绪/.test(String(res.error || '')) && !schemaRetryTimers.has(root)) {
        const timer = setTimeout(() => {
          schemaRetryTimers.delete(root);
          void ensureDbSchemaBaseline({ projectRoot: root });
        }, 1200);
        schemaRetryTimers.set(root, timer);
      }
      return null;
    } catch {
      return null;
    } finally {
      schemaIndexPending.delete(root);
    }
  })();
  schemaIndexPending.set(root, task);
  return task;
}

/** v1.2：表设计结果到达 → 方言同步、选中表校正、变更摘要（重新生成 / 调整时对比上一版）；瞬态 UI 只跟随当前激活需求 */
function onDbDesignArrived(s, prevData, data) {
  const diff = prevData ? diffDbDesign(prevData, data) : null;
  setDbChanges(s, diff && diffCount(diff)
    ? { summary: diff, count: diffCount(diff), baseline: plain(prevData) }
    : null);
  const root = String(s?.projectRoot || S.config.root || '').trim();
  if (root) {
    delete S.dbSchemaByRoot[root];
    void ensureDbSchemaBaseline(s);
  }
  S.dbManual[s.id] = false;
  if (s?.stages?.dbDesign) s.stages.dbDesign.manual = false;
  if (S.activeId === s.id) {
    S.dbEditing = false;
    S.dbDialect = data?.dialect === 'postgresql' ? 'postgresql' : 'mysql';
    const ids = (data?.tables || []).map(t => t.id);
    if (!ids.includes(S.dbSelected)) S.dbSelected = ids[0] || null;
  }
  clearDbUndoStack();
}

export function setStage(stage) {
  const s = activeSession();
  if (!s || !ENABLED_STAGES.includes(stage)) return;
  if (implementing(s) && stage !== 'implement') { showToast('请等待执行结束或取消队列'); return; }
  if (stage === 'dbDesign' && !isDiscussionComplete(s)) {
    showToast('请先完成需求讨论并确认需求文档');
    return;
  }
  if (['codeDesign', 'tasks', 'implement'].includes(stage) && (!isDiscussionComplete(s) || !isDbDesignConfirmed(s))) {
    showToast('请先确认数据库表设计');
    return;
  }
  if (['tasks', 'implement'].includes(stage) && !isCodeDesignConfirmed(s)) {
    showToast('请先确认功能代码设计'); return;
  }
  if (stage === 'implement' && !isTasksConfirmed(s)) {
    showToast('请先确认任务拆分');
    return;
  }
  s.stage = stage;
  S.currentFn = 'all';
  S.layoutDirty = false;
  S.layoutHasSaved = !!S.layouts[layoutKey()];
  persistSessions();
}

export function backToDiscussion() {
  const s = activeSession();
  if (!s) return;
  const from = s.stage;
  s.stage = 'discuss';
  S.terminalFocusNonce += 1;
  persistSessions();
  showToast(from === 'dbDesign'
    ? '已返回需求讨论；数据库表设计已保留，可随时回到该 Tab'
    : from === 'tasks'
    ? '已返回需求讨论；表设计与任务清单已保留，可随时切回'
    : '已回到需求讨论，可继续补充或修改');
}

export async function confirmAndAdvance(stage) {
  const s = activeSession();
  if (!s || !s.stages?.[stage]?.data) return;
  if (implementing(s)) return;
  if (stage === 'codeDesign' || stage === 'tasks') {
    const why = designBlockReason(s, stage, true);
    if (why) { showToast(why); return; }
  }
  if (stage === 'codeDesign' && (s.stages.codeDesign.edit != null || !s.stages.codeDesign.data.document?.trim() || stageStaleness(stage, s).status === 'stale')) {
    showToast('请先保存并核对功能代码设计'); return;
  }
  if (stage === 'tasks') {
    if (stageStaleness('tasks', s).status === 'stale') { showToast('请先核对上游变更，再确认任务'); return; }
    const { stats } = analyzeTaskPlan(s.stages.tasks.data);
    if (!isDbDesignConfirmed(s) || !stats.total || stats.issueCount || stats.conflictCount) {
      showToast('请先确认表设计并修复任务冲突'); return;
    }
  }
  s.stages[stage].confirmed = true;
  const nextMap = { dbDesign: 'codeDesign', codeDesign: 'tasks', bizFlow: 'apiFlow', apiFlow: 'tasks', tasks: 'implement' };
  const nextStage = nextMap[stage];
  if (!nextStage || !ENABLED_STAGES.includes(nextStage)) {
    persistSessions();
    showToast(`✓ ${STAGE_LABELS[stage] || stage}已确认${nextStage ? `；${STAGE_LABELS[nextStage]}暂未开放` : ''}`);
    return;
  }
  s.stage = nextStage;
  S.currentFn = 'all';
  persistSessions();
  recordRequirementVersion(`${STAGE_LABELS[stage]}已确认`, s);
  showToast(`✓ ${STAGE_LABELS[stage] || stage}已确认，已进入${STAGE_LABELS[nextStage] || nextStage}`);
}

/* ---------------- 执行阶段提示词与侧信道提取 ---------------- */

/** 把引导访谈答案 + 画像 + 自由备注合成为附加给各阶段提示词的「需求上下文」 */
export function composeRequirementNotes(s) {
  if (s.discussion?.version) return discussionNotes(s.discussion);
  const parts = [];
  const labels = { goal: '需求目标', flow: '主流程场景', exceptions: '异常与边界', nonfunc: '非功能约束' };
  const g = s.guide || {};
  const p = s.profile || {};
  for (const k of ['goal', 'flow', 'exceptions', 'nonfunc']) {
    const v = String(g[k] || '').trim() || (k === 'goal' ? String(p[k] || '').trim() : '');
    if (v) parts.push(`【${labels[k]}】${v}`);
  }
  if (String(p.background || '').trim()) parts.push(`【需求背景】${String(p.background).trim()}`);
  if (p.scope) parts.push(`【范围与排除项】${p.scope}`);
  if (p.constraints) parts.push(`【约束】${p.constraints}`);
  const acc = (p.acceptance || []).filter(Boolean);
  if (acc.length) parts.push(`【验收标准】\n${acc.map(x => `- ${x}`).join('\n')}`);
  const oq = (s.openQuestions || []).filter(Boolean);
  if (oq.length) parts.push(`【未决问题】\n${oq.map(x => `- ${x}`).join('\n')}`);
  const notes = String(s.notes || '').trim();
  if (notes) parts.push(`【补充说明】\n${notes}`);
  return parts.join('\n');
}

async function waitForTerminal(op, timeout = 15000) {
  for (let i = 0; i < timeout / 100; i++) {
    if (!canSendRequest(op)) return false;
    if (S.terminal.error) return false;
    if (S.terminal.alive) break;
    await new Promise(r => setTimeout(r, 100));
  }
  if (!canSendRequest(op) || !S.terminal.alive) return false;
  await new Promise(r => setTimeout(r, 300));
  return canSendRequest(op) && S.terminal.alive && !S.terminal.error;
}

/**
 * 提炼画像的解锁条件：四步草稿都定稿。是否定稿只看 isDraftFinalized，这里只负责把原因说成人话；
 * 界面上的提示、按钮和 runStage 的门禁都调这一个函数，不会各说各的。
 */
export function digestBlockReason(session = activeSession()) {
  const draft = session?.draft;
  if (!draft) return '还没有草稿';
  if (isDraftFinalized(draft)) return '';
  const empty = GUIDE_STEPS.filter(step => !draft[step.key]?.entries?.length).map(step => `「${step.title}」`);
  if (empty.length) return `${empty.join('')}还没有草稿`;
  return `还有 ${pendingCount(draft)} 条等你确认`;
}

function designBlockReason(s, stage, allowExisting = false) {
  if (stage !== 'codeDesign' && stage !== 'tasks') return '';
  if (!isDiscussionComplete(s) || !isDbDesignConfirmed(s)) return '请先确认需求文档和数据库表设计';
  if (stageStaleness('dbDesign', s).status === 'stale') return '请先核对数据库表设计的上游变更';
  if (stage === 'tasks' && (!isCodeDesignConfirmed(s) || (!allowExisting && !s.stages.codeDesign?.data))) {
    return '请先确认功能代码设计，再拆分任务';
  }
  return '';
}

export function updateCodeDesignDraft(value) {
  const s = activeSession();
  const slot = s?.stages?.codeDesign;
  if (!slot || s.status === 'running' || implementing(s)) return;
  if (value == null || value === (slot.data?.document || '')) delete slot.edit;
  else slot.edit = String(value);
  persistSessions();
}

export function saveCodeDesign(document) {
  const s = activeSession();
  const text = String(document ?? '').trim();
  if (!s || s.status === 'running' || implementing(s) || !text) return false;
  const why = designBlockReason(s, 'codeDesign');
  if (why) { showToast(why); return false; }
  if (currentCodeDesign()?.document === text && stageStaleness('codeDesign', s).status !== 'stale') {
    updateCodeDesignDraft(null);
    return true;
  }
  return applyStageResult(s, 'codeDesign', { document: text }, { source: 'manual' });
}

export function importLegacyCodeDesign() {
  const s = activeSession();
  const d = s?.discussion;
  if (!d || d.edit != null || d.retry || s.status === 'running' || implementing(s)) return false;
  if (s.stages.codeDesign?.edit != null) { showToast('请先保存或放弃功能代码设计草稿'); return false; }
  const extracted = extractCodeDesign(d.document);
  if (!extracted.hasContent) return false;
  const parts = extracted.sections.filter(section => section.hasContent);
  const body = extracted.requirements;
  if (!body.trim()) { showToast('请先补充业务需求，保留至少一段需求正文'); return false; }
  const existing = currentCodeDesign()?.document || '';
  const additions = parts.map(section => section.markdown.trim()).filter(text => !existing.includes(text));
  const document = [existing, ...additions].filter(Boolean).join('\n\n');
  if (!saveDiscussionDocument(body)) return false;
  if (additions.length) applyStageResult(s, 'codeDesign', { document }, { source: 'manual' });
  s.stage = 'discuss';
  persistSessions();
  showToast('设计章节已移到功能代码设计，原文保留在需求历史中。请核对并确认需求。', 5000);
  return true;
}

export async function runStage(targetStage = currentStage(), extra = {}) {
  const s = activeSession();
  if (!s) return false;
  if (targetStage === 'discuss') { backToDiscussion(); return false; }
  if (targetStage !== 'digest' && !ENABLED_STAGES.includes(targetStage)) {
    showToast('该阶段暂未开放'); return false;
  }
  // 生成与调整表设计共用文档确认条件。
  if (targetStage === 'dbDesign' && !isDiscussionComplete(s)) {
    showToast('请先完成需求讨论，再生成数据库表设计');
    return false;
  }
  const designReason = designBlockReason(s, targetStage);
  if (designReason) { showToast(designReason); return false; }
  if (targetStage === 'codeDesign' && s.stages.codeDesign?.edit != null) { showToast('请先保存设计草稿'); return false; }
  if (targetStage === 'implement') return startImplementation(extra);
  if (implementing(s)) return false;
  // 提炼画像同理：四步草稿全部定稿后才放行，界面上的按钮和提示用的是同一个判断。
  if (targetStage === 'digest') {
    const why = digestBlockReason(s);
    if (why) { showToast(`四步草稿全部定稿后才能提炼画像：${why}`, 6000); return false; }
  }
  const op = beginRequest(s, targetStage);
  if (!op) return false;
  s.stage = WORKFLOW_STAGES.includes(targetStage) ? targetStage : s.stage;
  s.frontend = S.config.frontend || s.frontend || '';
  s.backend = S.config.backend || s.backend || '';
  try {
    const ready = await waitForTerminal(op);
    if (!ownsRequest(op)) return !!op.ok;
    if (!canSendRequest(op)) { abortSessionRequest(s); return false; }
    if (!ready) { failRequest(op, S.terminal.error || '原生 pi 终端未能启动'); return false; }
    op.sent = true;
    const result = await api.terminalAnalyze(plain({
      stage: targetStage, sessionId: op.sessionId, requestId: op.requestId,
      context: {
        requirementName: s.name,
        notes: composeRequirementNotes(s),
        frontendRel: s.frontend || S.config.frontend || '',
        backendRel: s.backend || S.config.backend || '',
        bizFlow: s.stages.bizFlow?.data || null,
        apiFlow: s.stages.apiFlow?.data || null,
        ...(['tasks','codeDesign'].includes(targetStage) && s.stages.codeDesign?.data ? { codeDesign: s.stages.codeDesign.data } : {}),
        tasks: s.stages.tasks?.data || null,
        // v1.2：目标方言；下游阶段（bizFlow / apiFlow / tasks / implement）始终附带当前库表设计；调整模式附带契约与指令（FR-21）
        dbDialect: S.dbDialect,
        ...(DOWNSTREAM_STAGES.has(targetStage) ? { dbDesign: s.stages.dbDesign?.data || null } : {}),
        ...(extra.dbAdjust ? { dbDesign: s.stages.dbDesign?.data || null, dbAdjust: String(extra.dbAdjust) } : {}),
        ...(extra.tasksAdjust ? { tasks: s.stages.tasks?.data || null, tasksAdjust: String(extra.tasksAdjust) } : {}),
      }
    }));
    if (!ownsRequest(op)) return !!op.ok;
    if (!canSendRequest(op)) { abortSessionRequest(s); return false; }
    if (!result?.ok) { failRequest(op, result?.error || `无法启动${STAGE_LABELS[targetStage] || '阶段'}执行`); return false; }
    return true;
  } catch (e) { failRequest(op, e?.message || '无法发送阶段指令'); return false; }
}

/** 取消讨论或阶段任务；先作废请求，所有等待和迟到回调都会停止。 */
export function cancelAnalysis() { abortSessionRequest(activeSession()); }

/* ---------------- v2：守护进程后台阶段运行（多需求 / 多阶段并行，互不串台） ---------------- */

export const implementationRun = (s = activeSession()) => s && S.runs[runSlotKey(s.id, 'implement')];
export const implementing = (s = activeSession()) => isRunActive(implementationRun(s));

export function implementationBlockReason(s = activeSession()) {
  if (!isTasksConfirmed(s)) return '请先确认任务拆分';
  if (!isCodeDesignConfirmed(s)) return '请先确认功能代码设计';
  if (!isDiscussionComplete(s) || !isDbDesignConfirmed(s)) return '请先确认需求文档和表设计';
  if (stageStaleness('tasks', s).status === 'stale' || stageStaleness('dbDesign', s).status === 'stale') return '请先核对上游变更';
  const { stats } = analyzeTaskPlan(s.stages.tasks.data);
  if (!stats.total || stats.issueCount || stats.conflictCount) return '请先修复任务依赖或文件冲突';
  return requestBlockReason(s);
}

export async function cancelImplementationTask(taskId) {
  const run = implementationRun();
  if (!isRunActive(run) || !run.requestId || !taskId) return;
  try {
    const reply = await api.runCancel({ runId: run.requestId, taskId });
    if (!reply?.ok) showToast(reply?.error || '取消任务失败');
  } catch (err) { showToast(err.message); }
}

// Persist the parent id before IPC. Progress can arrive before runStart resolves.
// A reset, newer plan or replay must never overwrite a later run.
function receiveQueueEvent(s, event) {
  const slot = s?.stages?.implement;
  const data = slot?.data;
  if (!data?.executionId || data.executionId !== event.runId || !data.pending) return;
  const key = runSlotKey(s.id, 'implement');
  const run = S.runs[key];
  if (!run || run.requestId !== event.runId || (event.seq && event.seq <= (data.lastSeq || 0))) return;
  if (event.type === 'plan:activity') {
    const task = data.queue?.tasks?.find(t => t.taskId === event.taskId);
    if (!task || task.runId !== event.childId || task.status !== 'running') return;
    task.activity = event.activity;
    if (event.seq) data.lastSeq = event.seq;
    persistSessions();
    return;
  }
  if (event.seq) data.lastSeq = event.seq;
  if (event.type === 'plan:progress') {
    data.queue = event.queue;
    data.results = event.queue.tasks.filter(t => t.result).map(t => ({ ...t.result, taskId: t.taskId }));
    persistSessions();
    return;
  }
  const ev = adaptRunEvent(event, s.id);
  if (!ev) return;
  if (ev.type === 'COMPLETE' && run.status === 'queued') run.status = 'running';
  const next = transitionRun(run, ev);
  S.runs[key] = next;
  if (!TERMINAL_RUN_STATE_SET.has(next.status)) return;
  data.pending = false;
  if (next.status === 'completed' && next.result?.queue) {
    Object.assign(data, next.result);
    slot.confirmed = data.queue.tasks.every(t => t.status === 'done');
  } else if (event.code === 'DAEMON_RESTARTED') {
    data.error = '后台服务已重启，上次执行中断。请检查工作目录后继续未完成任务。';
    for (const task of data.queue?.tasks || []) {
      if (task.status === 'running') {
        task.status = 'canceled';
        task.error = '上次执行中断，等待重试';
      }
    }
    if (data.queue) data.queue.active = 0;
  } else {
    data.error = next.status === 'canceled' ? '队列已取消，已汇总的改动仍保留在独立工作目录。' : next.error || '队列运行失败';
  }
  slot.updatedAt = new Date().toISOString();
  if (s.id === S.activeId) showToast(data.error || data.summary);
  persistSessions(true);
  if (slot.confirmed) recordRequirementVersion('功能实现完成', s);
}

async function recoverImplementation(s) {
  const data = s.stages.implement?.data;
  if (!data?.pending || !data.executionId || typeof api.runEvents !== 'function') return;
  const key = runSlotKey(s.id, 'implement');
  const id = data.executionId;
  S.runs[key] = createRunState({ status: 'running', requestId: id, sessionId: s.id, stage: 'implement' });
  try {
    const reply = await api.runEvents({ runId: id, sinceSeq: data.lastSeq || 0 });
    for (const e of Array.isArray(reply) ? reply : reply?.events || []) {
      receiveQueueEvent(s, { ...e.payload, ...e, runId: id });
    }
    if (!data.pending) return;
    const runs = await api.runList({ stage: 'implement', activeOnly: true });
    if ((Array.isArray(runs) ? runs : runs?.runs || []).some(r => (r.id || r.runId) === id && isRunActive(r))) return;
    const tail = await api.runEvents({ runId: id, sinceSeq: data.lastSeq || 0 });
    for (const e of Array.isArray(tail) ? tail : tail?.events || []) receiveQueueEvent(s, { ...e.payload, ...e, runId: id });
    if (data.pending) throw new Error('后台运行已中断，请检查工作目录。');
  } catch (error) {
    receiveQueueEvent(s, { type: 'run:failed', runId: id, error: error.message });
  }
}

export const implementationPreflight = reactive({ open: false, result: null, canAppend: false });
let preflightResolve = null;
let preflightBusy = false;
export function resolveImplementationPreflight(choice) {
  const resolve = preflightResolve;
  preflightResolve = null;
  implementationPreflight.open = false;
  if (resolve) resolve(choice);
}

export async function startImplementation(options = {}) {
  if (preflightBusy) return false;
  preflightBusy = true;
  let switched = false;
  const stopWatch = watch(() => S.activeId, () => { switched = true; }, { flush: 'sync' });
  try { return await startImplementationChecked(options, () => !switched); }
  finally { stopWatch(); preflightBusy = false; }
}

async function startImplementationChecked({ retryTaskId = '', resume = false, recovery = null } = {}, stillSelected) {
  const s = activeSession();
  if (!s || implementing(s)) return false;
  const reason = implementationBlockReason(s);
  if (reason) { showToast(reason); return false; }
  const old = s.stages.implement;
  const previous = resume || retryTaskId ? old.data?.queue : null;
  const blueprint = s.stages.tasks;
  if ((resume || retryTaskId) && (!previous || stageStaleness('implement', s).status === 'stale')) {
    showToast('任务已变更，请重新运行');
    return false;
  }
  if (previous && !/^[a-f\d]{40,64}$/i.test(previous.workspace?.head || '')) {
    showToast('历史队列缺少有效基准，无法继续执行'); return false;
  }
  const next = plain(blueprint.data);
  if (recovery) {
    if (!api.supportsTaskRecovery) { showToast('请先重启桌面端和后台服务以加载任务恢复功能',5000); return false; }
    const task = next.tasks.find(t=>t.id===retryTaskId);
    if (!task || !previous) return false;
    const extraFiles = [...new Set(recovery.extraFiles)].filter(f=>!task.files.includes(f));
    recovery = {...recovery,extraFiles};
    task.files.push(...extraFiles);
    if (analyzeTaskPlan(next).stats.conflictCount) { showToast('新增文件与并行任务冲突'); return false; }
  }
  if (typeof api.runPreflight !== 'function') { showToast('请重启桌面端以加载执行预检'); return false; }
  const input = plain({ cwd: s.projectRoot || S.config.root, plan: next,
    frontendRel: s.frontend || S.config.frontend || '', backendRel: s.backend || S.config.backend || '',
    baseRef: previous?.workspace?.head || 'HEAD' });
  // Both checks and approvals may outlive the session or the plan they describe.
  const inputs = () => JSON.stringify({
    tasks: s.stages.tasks, db: s.stages.dbDesign, codeDesign: s.stages.codeDesign, discussion: s.discussion, guide: s.guide,
    name: s.name, root: s.projectRoot || S.config.root, frontend: s.frontend || S.config.frontend,
    backend: s.backend || S.config.backend,
  });
  const current = () => stillSelected() && !requestBlockReason(s) && activeSession() === s && S.sessions.includes(s);
  const snapshot = inputs();
  const priorExecution = JSON.stringify(old);
  const unchanged = () => current() && !implementing(s) && snapshot === inputs()
    && priorExecution === JSON.stringify(s.stages.implement);
  let result;
  try { result = await api.runPreflight(input); }
  catch (error) { showToast(error.message || '预检失败'); return false; }
  if (!unchanged()) { showToast('需求或任务已变化，请重新预检'); return false; }
  if (result?.ok && !/^[a-f\d]{40,64}$/i.test(result.base || '')) { showToast('预检未返回有效 Git 基准'); return false; }
  if (!result?.ok || result.warnings?.length || result.suggestions?.length) {
    implementationPreflight.result = result;
    implementationPreflight.canAppend = !previous;
    implementationPreflight.open = true;
    const choice = await new Promise(resolve => { preflightResolve = resolve; });
    if (!choice || !result?.ok || !unchanged()) return false;
    let latest;
    try { latest = await api.runPreflight(input); } catch { showToast('预检复核失败'); return false; }
    if (!unchanged() || JSON.stringify(latest) !== JSON.stringify(result)) { showToast('预检结果已变化，请重新执行'); return false; }
    if (Array.isArray(choice) && !previous) {
      for (const [index, item] of (result.suggestions || []).entries()) {
        if (!choice.includes(index)) continue;
        const task = next.tasks.find(t => t.id === item.taskId);
        if (task && !task.files.includes(item.file)) task.files.push(item.file);
      }
      const analysis = analyzeTaskPlan(next);
      if (analysis.stats.conflictCount || analysis.stats.issueCount) { showToast('追加文件与其他任务冲突，请调整依赖后重试'); return false; }
    }
  }
  if (!unchanged()) return false;
  if (JSON.stringify(next) !== JSON.stringify(blueprint.data)) {
    const history = blueprint.history || [];
    s.stages.tasks = {...blueprint,data:next,manual:true,updatedAt:new Date().toISOString(),
      history:[{version:history.length+1,at:blueprint.updatedAt,source:'scope-extension',data:blueprint.data,lineage:blueprint.lineage},...history]};
  }
  const id = crypto.randomUUID();
  const payload = plain({
    taskQueue: true, stage: 'implement', runId: id, cwd: s.projectRoot || S.config.root, preflightBase: result.base,
    requirementId: s.daemonRequirementId || String(s.id), requirementName: s.name,
    frontendRel: s.frontend || S.config.frontend || '', backendRel: s.backend || S.config.backend || '',
    notes: composeRequirementNotes(s),
    stages: { tasks: { data: s.stages.tasks.data }, dbDesign: { data: s.stages.dbDesign.data },
      ...(s.stages.codeDesign?.data ? { codeDesign: { data: s.stages.codeDesign.data } } : {}) },
    ...(previous ? { resumeRunId: previous.runId, retryTaskId } : {}),
    ...(recovery ? {recovery} : {}),
  });
  const taskSnapshot = JSON.stringify(s.stages.tasks);
  const executionSnapshot = inputs();
  const key = runSlotKey(s.id, 'implement');
  S.runs[key] = createRunState({ status: 'queued', requestId: id, stage: 'implement', sessionId: s.id, startedAt: Date.now() });
  s.stages.implement = {
    data: { executionId: id, pending: true, results: [], queue: previous, nextSteps: [] },
    confirmed: false, updatedAt: new Date().toISOString(), lineage: createLineage('implement', currentUpstreamHeads(s)),
  };
  await persistSessions(true);
  if (s.stages.implement.data?.executionId !== id || !S.sessions.includes(s)) return false;
  if (!current() || executionSnapshot !== inputs()) {
    s.stages.implement = old;
    // Preserve edits made while the session write was pending.
    if (JSON.stringify(s.stages.tasks) === taskSnapshot) s.stages.tasks = blueprint;
    delete S.runs[key];
    persistSessions(true);
    return false;
  }
  try {
    const reply = await api.runStart(payload);
    if (reply?.ok && reply.runId === id) return true;
    throw new Error(reply?.error || '后台未接受计划请求');
  } catch (err) {
    if (s.stages.implement.data?.executionId === id && !s.stages.implement.data.lastSeq) {
      s.stages.implement = old;
      if (JSON.stringify(s.stages.tasks) === taskSnapshot) s.stages.tasks = blueprint;
      delete S.runs[key];
      persistSessions(true);
      showToast(err.message, 5000);
    }
    return false;
  }
}

/**
 * 经 daemon `run:start` 启动一个后台阶段运行。
 * 运行态按 `${sessionId}:${stage}` 独立跟踪，同一需求的不同阶段可并行，互不覆盖。
 */
export async function startDaemonStageRun(targetStage = currentStage(), extra = {}) {
  const s = activeSession();
  if (!s || !targetStage) return null;
  if (targetStage === 'implement') return await startImplementation(extra) ? implementationRun(s) : null;
  if (implementing(s)) return null;
  if (typeof api?.runStart !== 'function') {
    showToast('当前环境不支持后台运行', 2600);
    return null;
  }
  const current = s.discussion?.version ? discussionNotes(s.discussion) : '';
  if (targetStage === 'dbDesign' && !isDiscussionComplete(s)) {
    showToast('请先确认需求文档');
    return null;
  }
  const designReason = designBlockReason(s, targetStage);
  if (designReason) { showToast(designReason); return null; }
  if (targetStage === 'codeDesign' && s.stages.codeDesign?.edit != null) return null;
  const draft = current
    ? { requirement: { entries: [{ origin: 'me', confirmed: true, parts: [{ text: current }] }] } }
    : s.draft;
  const stagesPayload = {};
  for (const st of ['discuss', 'dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks']) {
    const slot = s.stages?.[st];
    if (st === 'discuss') stagesPayload.discuss = { data: plain(draft || null) };
    else if (slot?.data) stagesPayload[st] = { data: plain(slot.data) };
  }
  const requirementId = s.daemonRequirementId || String(s.id);
  const payload = {
    requirementId,
    stage: targetStage,
    cwd: s.projectRoot || S.config.root,
    requirementName: s.name,
    notes: current ? '' : composeRequirementNotes(s),
    draft: plain(draft),
    ...(current ? { steps: [{ key: 'requirement', title: '需求文档' }] } : {}),
    profile: current ? null : plain(s.profile),
    stages: stagesPayload,
    dbDialect: S.dbDialect,
    ...(extra?.dbAdjust ? { dbAdjust: String(extra.dbAdjust) } : {}),
    ...(extra?.tasksAdjust ? { tasksAdjust: String(extra.tasksAdjust) } : {}),
  };
  const slotKey = runSlotKey(s.id, targetStage);
  const cur = S.runs[slotKey];
  if (cur && isRunActive(cur)) {
    showToast('该阶段已有任务在运行中，可等待或取消', 2400);
    return null;
  }
  S.runs[slotKey] = createRunState({
    status: 'queued',
    sessionId: s.id,
    stage: targetStage,
    startedAt: Date.now(),
  });
  try {
    const r = await api.runStart(plain(payload));
    if (!r?.ok) {
      delete S.runs[slotKey];
      showToast(r?.error || `无法启动${STAGE_LABELS[targetStage] || '阶段'}后台任务`, 3200);
      return null;
    }
    const runId = r.runId ?? r.id ?? r.activeRunId ?? null;
    if (runId) {
      S.runs[slotKey] = transitionRun(S.runs[slotKey], {
        type: 'SUBMIT',
        requestId: runId,
        sessionId: s.id,
        stage: targetStage,
      });
      s.daemonRequirementId ||= requirementId;
    }
    return r;
  } catch (e) {
    delete S.runs[slotKey];
    showToast(e?.message || '后台任务启动失败', 3200);
    return null;
  }
}

export function resetWorkflow() {
  const s = activeSession();
  if (!s) return;
  abortSessionRequest(s);
  for (const { key, run } of runsForSession(s.id)) {
    if (isRunActive(run)) void cancelRun(run.requestId).then(() => {}, () => {});
    else delete S.runs[key];
  }
  s.stage = 'discuss';
  s.stages = createEmptyStages();
  // 讨论内容也属于当前需求：一并清空，否则只开放 discuss 时按钮看起来毫无反应。
  s.guide = createEmptyGuide();
  s.draft = createEmptyDraft(GUIDE_KEYS);
  s.discussion = emptyDiscussion();
  // 清空后不能再撤销清空前的删除：那条条目已经不属于这份草稿了。
  removedDraftEntry = null;
  s.guideStep = 0;
  s.profile = createEmptyProfile();
  s.openQuestions = [];
  s.notes = '';
  // 换一个新的 pi 会话：旧会话文件仍在磁盘上，继续打开会把清掉的讨论带回来。
  s.historyId ||= s.claudeId;
  purgeSessionLayouts(s.claudeId);
  setDbChanges(s, undefined);
  delete S.dbManual[s.id];
  clearDbUndoStack();
  s.claudeId = crypto.randomUUID();
  s.status = 'idle';
  s.runningStage = null;
  s.runningRequestId = null;
  s.runningGuideKey = null;
  s.runningDraft = null;
  s.draftFailure = null;
  s.claudeError = '';
  S.currentFn = 'all';
  S.contextUsage = null;
  S.analyzing = false;
  syncDbSessionUi(s);
  persistSessions();
  showToast('已清空当前需求内容，可重新开始讨论');
}

/* ---------------- 需求讨论：对话、决策和文档共享一次请求的归属校验 ---------------- */

export function updateDiscussionInput(text) {
  const d = activeSession()?.discussion;
  if (!d) return;
  d.input = String(text ?? '');
  persistSessions();
}

export function updateDiscussionEdit(text) {
  const s = activeSession();
  if (!s || s.status === 'running') return;
  s.discussion.edit = text == null ? null : String(text);
  persistSessions();
}

export function saveDiscussionDocument(markdown) {
  const s = activeSession();
  const document = String(markdown ?? '').trim();
  if (!s || s.status === 'running' || !document) return false;
  const d = s.discussion;
  const prevConflicts = d.decisions.filter(item => item.conflict).length;
  editDocument(d, document);
  const nextConflicts = d.decisions.filter(item => item.conflict).length;
  // 明确保存当前文档意味着放弃未完成的那一轮；已确认规则被改写时会保留决策并生成冲突记录。
  d.retry = '';
  s.claudeError = '';
  d.edit = null;
  persistSessions();
  if (nextConflicts > prevConflicts) {
    showToast(`检测到 ${nextConflicts} 项正文冲突，请在左侧选择处理方式`, 4200);
  }
  return true;
}

export function restoreDiscussionVersion(version) {
  const s = activeSession();
  const d = s?.discussion;
  const previous = d?.history.find(item => item.version === version);
  if (!previous || s.status === 'running' || d.edit != null) return false;
  commitDiscussion(d, previous.document, plain(previous.decisions), `恢复 v${version}`);
  d.retry = '';
  s.claudeError = '';
  persistSessions();
  return true;
}

function submitDiscussion(input, retry) {
  const s = activeSession();
  const d = s?.discussion;
  if (!d || !input || d.edit != null || requestBlockReason(s)) return false;
  const prompt = buildDiscussionPrompt(s, input);
  if (!retry) {
    d.messages.push({ role: 'user', text: input });
    if (d.input.trim() === input) d.input = '';
  }
  // 重连、切换或取消后可重新发送，不把临时请求 ID 写入会话。
  d.retry = input;
  return quickAsk(prompt, { fill: { kind: 'conversation', version: d.version, input } });
}

export async function sendDiscussion(text) {
  return submitDiscussion(String(text ?? '').trim(), false);
}

export async function retryDiscussion() {
  return submitDiscussion(activeSession()?.discussion?.retry, true);
}

export async function resolveDecision(key, answer, status = 'confirmed', meta = {}) {
  const s = activeSession();
  const d = s?.discussion;
  const item = d?.decisions.find(row => row.key === key);
  if (!item || s.status === 'running' || d.edit != null || !['open', 'deferred', 'excluded', 'confirmed'].includes(status)) return false;
  const value = String(answer ?? '').trim();
  if (status === 'confirmed' && (!value || requestBlockReason(s))) return false;
  if (status === 'open' && d.decisions.some(row => row.status === 'open')) {
    showToast('请先回答或暂缓当前问题');
    return false;
  }
  const now = new Date().toISOString();
  const pickedOpt = status === 'confirmed' ? item.options?.find(opt => opt.label === value) : null;
  const source = meta.source || (
    status === 'confirmed' ? (pickedOpt ? '选择选项' : '自填方案')
      : status === 'deferred' ? '暂缓'
        : status === 'excluded' ? '排除'
          : '重新讨论'
  );
  const affects = status === 'confirmed'
    ? mergeAffects(item.affects, pickedOpt?.affects, meta.affects)
    : mergeAffects(item.affects, meta.affects);
  const next = {
    ...item,
    status,
    answer: status === 'confirmed' ? value : '',
    // 保留 anchor，使已确认决定继续与文档及核心流程节点保持联动追踪。
    anchor: item.anchor || '',
    affects,
    source,
    decidedAt: status === 'open' ? '' : now,
    syncStatus: '',
    conflict: null,
  };
  const items = d.decisions.map(row => row.key === key ? next : row);
  commitDiscussion(d, d.document, items, '业务决定');
  // 未完成的另一轮输入保留到重试或用户明确保存文档为止。
  s.claudeError = '';
  persistSessions();
  if (status === 'confirmed') return sendDiscussion(`${item.question} → ${value}`);
  return true;
}

export function resolveDiscussionConflict(key, mode, options = {}) {
  const s = activeSession();
  const d = s?.discussion;
  if (!s || !d || s.status === 'running' || d.edit != null) return false;
  const changed = resolveDecisionConflict(d, key, mode, options);
  if (!changed) return false;
  s.claudeError = '';
  persistSessions();
  const updated = d.decisions.find(row => row.key === key);
  const tip = mode === 'restore-document'
    ? '已恢复原规则内容，冲突已解除'
    : mode === 'keep-edit'
      ? '已保留修改，核心流程和表设计已标记待更新'
      : (updated?.status === 'excluded' ? '正文已移除该规则，决定已标为排除' : '已按当前正文更新决定');
  showToast(tip, 3200);
  return true;
}

export function syncDiscussionFlow() {
  const s = activeSession();
  const d = s?.discussion;
  if (!s || !d || s.status === 'running' || d.edit != null) return false;
  if (!readBusinessFlow(d.document).length) {
    showToast('当前文档中没有可同步的核心流程步骤', 2600);
    return false;
  }
  d.flow = createFlowFromMarkdown(d.document, d.flow, d.decisions);
  persistSessions();
  showToast('已同步文档核心流程（保留已有节点位置）', 2400);
  return true;
}

export function confirmDiscussion(check = {}) {
  const s = activeSession();
  const d = s?.discussion;
  if (!d || s.status === 'running' || d.edit != null || d.retry || !d.document.trim() || d.decisions.some(item => item.status === 'open' || item.conflict)) return false;
  if (extractCodeDesign(d.document).hasContent) { showToast('请先将设计章节移入功能代码设计'); return false; }
  const ignored = check.document === d.document && Array.isArray(check.ignored) ? new Set(check.ignored) : new Set();
  if (checkRequirements(d.document).some(item => !ignored.has(item.id))) return false;
  d.confirmed = true;
  setStage('dbDesign');
  recordRequirementVersion('需求文档已确认', s);
  return true;
}

/** 向当前终端提交讨论，并跟踪该请求自己的完成/失败/取消事件。 */
export async function quickAsk(text, { guideKey = null, fill = null } = {}) {
  const s = activeSession();
  if (!s) return false;
  const op = beginRequest(s, 'discuss', guideKey);
  if (!op) return false;
  op.fill = fill;
  // 正在进行的草稿请求（起草 / 续写 / 改写）：只用于界面显示呼吸灯和「停止等待」。
  const draft = fill?.kind.startsWith('draft-') ? fill : null;
  s.runningDraft = draft ? { key: guideKey, mode: draft.mode, entryId: draft.entryId } : null;
  try {
    if (!S.terminal.alive && !await waitForTerminal(op)) {
      if (ownsRequest(op)) failRequest(op, S.terminal.error || '原生 pi 终端未能启动');
      return false;
    }
    if (!canSendRequest(op)) { if (ownsRequest(op)) abortSessionRequest(s); return false; }
    if (S.terminal.error) { failRequest(op, S.terminal.error); return false; }
    if (fill?.kind !== 'conversation') S.terminalFocusNonce += 1;
    op.sent = true;
    const result = await api.terminalInject({ sessionId: op.sessionId, requestId: op.requestId, text });
    // 模型结果可能先于 IPC 应答到达；已完成的请求不应再次前进或修改新任务。
    if (!ownsRequest(op)) return !!op.ok;
    if (!canSendRequest(op)) { abortSessionRequest(s); return false; }
    if (!result?.ok) { failRequest(op, result?.error || '发送失败'); return false; }
    return true;
  } catch (e) {
    failRequest(op, e?.message || '发送失败');
    return false;
  }
}

/* ---------------- 需求草稿：MaiLuo 起草、用户定稿 ---------------- */

const DRAFT_STEP_DEFS = GUIDE_STEPS.map(({ key, title, question }) => ({ key, title, question }));
const DRAFT_MODE_TEXT = { seed: '起草', continue: '续写', rewrite: '改写' };

function draftStepOf(s, key) {
  s.draft ||= createEmptyDraft(GUIDE_KEYS);
  return s.draft[key] ||= createEmptyStep();
}

const entryAt = (step, entryId) => step.entries.find(entry => entry.id === entryId) || null;

/** 给新条目分配一步内不重复的 id。刚删除、还能撤销的那一条的 id 也先占住，撤销回来才不会撞 id。 */
function assignEntryIds(step, fresh) {
  const used = new Set([...step.entries, ...fresh].map(entry => entry.id).filter(Boolean));
  const pending = removedDraftEntry;
  const cur = activeSession();
  if (pending && cur && pending.sessionId === cur.id && pending.claudeId === cur.claudeId) used.add(pending.entry.id);
  for (const entry of fresh) {
    if (entry.id) continue;
    let n = used.size + 1;
    while (used.has(`e${n}`)) n += 1;
    entry.id = `e${n}`;
    used.add(entry.id);
  }
}

/** 草稿一变，guide 的镜像文本和修订记录跟着变；门禁、步骤条、提炼与表设计的上下文只读 guide。 */
function commitDraft(s, key, text) {
  const step = draftStepOf(s, key);
  s.guide[key] = draftText(step);
  logStep(step, text);
  persistSessions();
  return step;
}

/**
 * 向 MaiLuo 发起草稿请求：seed（步骤为空时起草）、continue（续写）、rewrite（改写用户指出的一条）。
 * 结果异步到达，由 wireEvents 落地；同一需求同时只有一个请求。
 */
export async function draftStep(key, mode, { entryId = null, reason = '' } = {}) {
  const s = activeSession();
  if (!s || !GUIDE_STEPS.some(step => step.key === key) || !DRAFT_MODE_TEXT[mode]) return false;
  const step = draftStepOf(s, key);
  const entry = mode === 'rewrite' ? entryAt(step, entryId) : null;
  const why = String(reason || '').trim().slice(0, 200);
  if (mode === 'rewrite' && (!entry || !why)) return false;
  if (mode === 'seed' && step.entries.length) return false;
  if (mode === 'continue' && step.entries.length >= MAX_DRAFT_ENTRIES) {
    showToast(`一步最多 ${MAX_DRAFT_ENTRIES} 条，先删除或合并几条再续写`);
    return false;
  }
  const prompt = buildDraftPrompt({
    steps: DRAFT_STEP_DEFS, draft: s.draft, key, mode, name: s.name, notes: s.notes,
    entry, entryNo: step.entries.indexOf(entry) + 1, reason: why,
  });
  return quickAsk(prompt, { guideKey: key, fill: { kind: `draft-${mode}`, mode, entryId, reason: why } });
}

/**
 * AI 回复落地：起草填进空步骤；续写只追加这一步还没有的；改写先存为建议，等用户认可或还原。
 * 失败时把原因记进 draftFailure（出错条据此重试），返回 null。
 */
function applyDraftReply(s, op, text) {
  const { guideKey: key, fill } = op;
  const step = draftStepOf(s, key);
  const fail = message => {
    s.draftFailure = { key, mode: fill.mode, entryId: fill.entryId, reason: fill.reason || '', message };
    return null;
  };
  const parsed = parseDraftReply(text);
  const unparsable = `模型没有返回可解析的草稿。当前仍是 v${step.version}，内容没有变化。`;
  if (!parsed) return fail(unparsable);

  if (fill.mode === 'rewrite') {
    const entry = entryAt(step, fill.entryId);
    // 改写期间这一条被删了：建议没有落点，原文不受影响。
    if (!entry) return { toast: '这一条已经删除，改写没有应用' };
    if (!parsed.entries.length) return fail(`模型没有返回改写后的条目。第 ${step.entries.indexOf(entry) + 1} 条没有变化。`);
    step.proposals[entry.id] = { parts: parsed.entries[0].parts, reason: fill.reason, at: new Date().toISOString() };
    persistSessions();
    return { toast: `MaiLuo 改写了第 ${step.entries.indexOf(entry) + 1} 条，请认可或还原` };
  }

  // 起草等待期间这一步已经有了内容（用户自己写了）：不覆盖，按续写的规则追加。
  const seeding = fill.mode === 'seed' && !step.entries.length;
  // 空回复不是「起草了 0 条」：草稿不动，出错条给重试。
  if (seeding && !parsed.entries.length) return fail(`模型这次没有起草出内容。当前仍是 v${step.version}，内容没有变化。`);
  const fresh = parsed.entries.map(entry => ({ ...entry, confirmed: false }));
  if (seeding) {
    assignEntryIds(step, fresh);
    step.entries = fresh;
    commitDraft(s, key, `MaiLuo 起草了 ${fresh.length} 条${parsed.summary ? `：${parsed.summary}` : ''}`);
    return { toast: `MaiLuo 起草了 ${fresh.length} 条，带方框的由你定` };
  }

  // 续写：和这一步已有条目近乎原样相同的不要，同一次回复里重复的也只留一条；总数不超过上限。
  const seen = step.entries.map(entry => entryText(entry));
  const added = [];
  for (const entry of fresh) {
    const line = entryText(entry);
    if (!line || seen.some(x => sameText(x, line))) continue;
    seen.push(line);
    added.push(entry);
  }
  const room = Math.max(0, MAX_DRAFT_ENTRIES - step.entries.length);
  const kept = added.slice(0, room);
  if (!kept.length) {
    return { toast: added.length ? `一步最多 ${MAX_DRAFT_ENTRIES} 条，这次新增的没有加入` : '这一步 MaiLuo 没有要补充的' };
  }
  assignEntryIds(step, kept);
  const from = step.entries.length + 1;
  const to = from + kept.length - 1;
  step.entries.push(...kept);
  commitDraft(s, key, `MaiLuo 新增了第 ${from}${to > from ? `–${to}` : ''} 条，待你认可`);
  const dropped = parsed.entries.length - kept.length;
  return { toast: `MaiLuo 新增了 ${kept.length} 条，标「AI 新增」的请你认可${dropped > 0 ? `（${dropped} 条重复或超出的没有加入）` : ''}` };
}

/** 出错条上的「重试」：按上一次失败的请求原样再发一次。草稿已经变了就先说清楚，不留下一条点不动的提示。 */
export function retryDraft() {
  const s = activeSession();
  const failure = s?.draftFailure;
  if (!s || !failure) return false;
  const step = draftStepOf(s, failure.key);
  const stale = failure.mode === 'seed' && step.entries.length ? '这一步已经有草稿了'
    : failure.mode === 'rewrite' && !entryAt(step, failure.entryId) ? '要改写的那一条已经删除了'
      : failure.mode === 'continue' && step.entries.length >= MAX_DRAFT_ENTRIES ? `一步最多 ${MAX_DRAFT_ENTRIES} 条` : '';
  if (stale) {
    s.draftFailure = null;
    showToast(`${stale}，这次重试不再适用`);
    return false;
  }
  return draftStep(failure.key, failure.mode, { entryId: failure.entryId, reason: failure.reason });
}

/** 出错条上的「取消」：去掉提示，草稿保持原样。 */
export function dismissDraftError() {
  const s = activeSession();
  if (s) s.draftFailure = null;
}

/** 选中一步：记住当前步骤，刷新后回到这里。 */
export function selectDraftStep(key) {
  const s = activeSession();
  const index = GUIDE_STEPS.findIndex(step => step.key === key);
  if (!s || index < 0) return false;
  s.guideStep = index;
  persistSessions();
  return true;
}

/** 确认一个槽位：answer 是所选的选项或自己填的内容。这一条没有空槽之后，整条算已确认。 */
export function confirmDraftSlot(key, entryId, slotIndex, answer) {
  const s = activeSession();
  if (!s) return false;
  const step = draftStepOf(s, key);
  const entry = entryAt(step, entryId);
  const slot = entry?.parts[slotIndex]?.slot;
  const value = String(answer ?? '').trim();
  if (!slot || !isOpen(slot) || !value) return false;
  slot.answer = value.slice(0, 200);
  if (!openSlots(entry).length) entry.confirmed = true;
  const no = step.entries.indexOf(entry) + 1;
  commitDraft(s, key, `你确认了第 ${no} 条：${slot.question}`);
  showToast(`已更新第 ${no} 条`);
  return true;
}

/**
 * 自己写或补充：一段文字一行一条，插到 afterId 那一条之后（不传就加在末尾）。
 * 空步骤里写第一条也走这里。
 */
export function addDraftEntries(key, text, afterId = null) {
  const s = activeSession();
  const step = s ? draftStepOf(s, key) : null;
  const room = step ? Math.max(0, MAX_DRAFT_ENTRIES - step.entries.length) : 0;
  // 超出上限的行不收，提示里说明。
  const fresh = entriesFromText(text, 'me').slice(0, room);
  if (!s || !fresh.length) {
    if (s && room === 0 && entriesFromText(text, 'me').length) showToast(`一步最多 ${MAX_DRAFT_ENTRIES} 条，先删除或合并几条再写`);
    return 0;
  }
  assignEntryIds(step, fresh);
  const at = afterId ? step.entries.findIndex(entry => entry.id === afterId) : step.entries.length - 1;
  const index = at < 0 ? step.entries.length : at + 1;
  step.entries.splice(index, 0, ...fresh);
  const first = index + 1;
  const last = first + fresh.length - 1;
  const range = last > first ? `${first}–${last}` : `${first}`;
  commitDraft(s, key, step.entries.length === fresh.length ? `你写下了第 ${range} 条` : `你补充了第 ${range} 条`);
  return fresh.length;
}

/** 改一条自己写的、没有方框的条目；带方框的条目请用「不对」让 MaiLuo 改写。 */
export function editDraftEntry(key, entryId, text) {
  const s = activeSession();
  if (!s) return false;
  const step = draftStepOf(s, key);
  const entry = entryAt(step, entryId);
  const value = String(text ?? '').replace(/\s*\n+\s*/g, ' ').trim();
  if (!entry || !value || entry.parts.some(part => part.slot)) return false;
  entry.parts = [{ text: value.slice(0, MAX_ENTRY_CHARS) }];
  entry.origin = 'me';
  entry.confirmed = true;
  delete step.proposals[entryId];
  const no = step.entries.indexOf(entry) + 1;
  commitDraft(s, key, `你修改了第 ${no} 条`);
  return true;
}

/** 最近一次删除的条目，只保留一条，供提示条上的「撤销」恢复。 */
let removedDraftEntry = null;

/** 删除一条；连同它的改写建议一起移除。提示条上提供撤销。 */
export function removeDraftEntry(key, entryId) {
  const s = activeSession();
  if (!s) return false;
  const step = draftStepOf(s, key);
  const index = step.entries.findIndex(entry => entry.id === entryId);
  if (index < 0) return false;
  const [entry] = step.entries.splice(index, 1);
  delete step.proposals[entryId];
  // 提示条可能同时存在几条：撤销要恢复的是它自己那一次删的条目，并绑定 claudeId 防止重置后复活。
  const snap = { sessionId: s.id, claudeId: s.claudeId, key, index, entry };
  removedDraftEntry = snap;
  commitDraft(s, key, `你删除了第 ${index + 1} 条`);
  showToast(`已删除第 ${index + 1} 条`, 6000, { label: '撤销', run: () => undoRemoveDraftEntry(snap) });
  return true;
}

/** 撤销一次删除：条目回到原来的位置。snap 由那条提示条带进来。 */
export function undoRemoveDraftEntry(snap = removedDraftEntry) {
  const s = activeSession();
  if (!snap || !s || snap.sessionId !== s.id || snap.claudeId !== s.claudeId) return false;
  const step = draftStepOf(s, snap.key);
  // 已经恢复过，或同 id 的条目又出现了：不重复插入。
  if (step.entries.some(entry => entry.id === snap.entry.id)) return false;
  if (removedDraftEntry === snap) removedDraftEntry = null;
  step.entries.splice(Math.min(snap.index, step.entries.length), 0, snap.entry);
  commitDraft(s, snap.key, '你撤销了删除');
  return true;
}

/** 「没问题」：认可一条 MaiLuo 新增的、没有方框的条目。 */
export function confirmDraftEntry(key, entryId) {
  const s = activeSession();
  if (!s) return false;
  const step = draftStepOf(s, key);
  const entry = entryAt(step, entryId);
  if (!entry || entry.confirmed || openSlots(entry).length) return false;
  entry.confirmed = true;
  const no = step.entries.indexOf(entry) + 1;
  commitDraft(s, key, `你认可了第 ${no} 条`);
  showToast(`第 ${no} 条已确认`);
  return true;
}

/** 「认可」：用 MaiLuo 的改写替换原条目；问句相同的槽位沿用原来确认过的答案。 */
export function acceptDraftRewrite(key, entryId) {
  const s = activeSession();
  if (!s) return false;
  const step = draftStepOf(s, key);
  const entry = entryAt(step, entryId);
  const proposal = step.proposals[entryId];
  if (!entry || !proposal) return false;
  const kept = entry.parts.filter(part => part.slot && !isOpen(part.slot)).map(part => part.slot);
  for (const part of proposal.parts) {
    const before = part.slot && kept.find(slot => slot.question === part.slot.question);
    if (before) part.slot.answer = before.answer;
  }
  // 文字换成了 MaiLuo 写的，来源跟着变；点「认可」本身就是确认。
  entry.parts = proposal.parts;
  entry.origin = 'ai';
  entry.confirmed = !openSlots(entry).length;
  delete step.proposals[entryId];
  const no = step.entries.indexOf(entry) + 1;
  commitDraft(s, key, `你指出问题，改写了第 ${no} 条`);
  showToast(`第 ${no} 条已更新`);
  return true;
}

/** 「还原」：不用这次改写，并把它记成一条否决，之后的请求都带给 MaiLuo。 */
export function rejectDraftRewrite(key, entryId) {
  const s = activeSession();
  if (!s) return false;
  const step = draftStepOf(s, key);
  const proposal = step.proposals[entryId];
  if (!proposal) return false;
  delete step.proposals[entryId];
  step.objections = [{
    entryId, reason: proposal.reason, proposalText: entryText({ parts: proposal.parts }), at: proposal.at,
  }, ...step.objections].slice(0, DRAFT_LOG_LIMIT);
  persistSessions();
  return true;
}

/* ---------------- 数据库表设计（v1.2，FR-15 ~ FR-26） ---------------- */

/** FR-19 / FR-20：在现有契约上做手动修改；确认态自动退回待确认，并标记「已手动修改」（支持命令式撤销/重做） */
function mutateDbDesign(s, fn, message, opts = {}) {
  const slot = s?.stages?.dbDesign;
  if (!slot?.data) return false;
  const before = plain(slot.data);
  const prevConfirmed = !!slot.confirmed;
  const prevManual = !!(slot.manual || S.dbManual[s.id]);
  const prevUpdatedAt = slot.updatedAt || null;
  const trackChanges = opts.trackChanges !== false;
  const hasPrevChanges = Object.prototype.hasOwnProperty.call(S.dbChanges, s.id);
  const prevChanges = hasPrevChanges ? (S.dbChanges[s.id] ? plain(S.dbChanges[s.id]) : null) : undefined;
  const baseline = trackChanges ? (prevChanges?.baseline ? plain(prevChanges.baseline) : before) : null;
  fn(slot.data);
  const after = plain(slot.data);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (!changed) return false;
  const nextChanges = trackChanges
    ? (() => {
      const d = diffDbDesign(baseline, after);
      const count = diffCount(d);
      return count ? { summary: d, count, baseline } : null;
    })()
    : prevChanges;
  S.dbManual[s.id] = true;
  slot.manual = true;
  if (trackChanges) setDbChanges(s, nextChanges);
  const sessionId = s.id;
  const claudeId = s.claudeId;
  const applySnap = (snap, manualFlag, restoreConfirmed, restoreUpdatedAt, changesSnap) => {
    const cur = S.sessions.find(x => x.id === sessionId && x.claudeId === claudeId);
    const curSlot = cur?.stages?.dbDesign;
    if (!cur || !curSlot) return false;
    curSlot.data = plain(snap);
    curSlot.confirmed = restoreConfirmed;
    curSlot.manual = manualFlag;
    curSlot.updatedAt = restoreUpdatedAt;
    S.dbManual[cur.id] = manualFlag;
    if (trackChanges) {
      setDbChanges(cur, changesSnap === undefined ? undefined : (changesSnap ? plain(changesSnap) : null));
    }
    const ids = (curSlot.data?.tables || []).map(t => t.id);
    if (S.activeId === cur.id && !ids.includes(S.dbSelected)) {
      S.dbSelected = ids[0] || null;
    }
    S.dataRev += 1;
    persistSessions();
    return true;
  };
  const prevHistory = Array.isArray(slot.history) ? slot.history.slice() : [];
  dbUndoStack.push({
    label: message || '修改表设计',
    do: () => applySnap(after, true, false, slot.updatedAt || new Date().toISOString(), nextChanges),
    undo: () => applySnap(before, prevManual, prevConfirmed, prevUpdatedAt, prevChanges),
  });
  slot.history = prevHistory;
  slot.updatedAt = new Date().toISOString();
  invalidateDownstreamConfirmed(s, 'dbDesign');
  S.dbUndoRev += 1;
  if (prevConfirmed) {
    slot.confirmed = false;
    showToast('表设计已被手动修改，需重新确认', 2800);
  } else if (message) {
    showToast(message, 2000);
  }
  S.dataRev += 1;
  persistSessions();
  return true;
}

/** 撤销最近一次表设计手动修改 */
export function undoDbEdit() {
  const entry = dbUndoStack.undo();
  S.dbUndoRev += 1;
  if (!entry) return false;
  showToast(`已撤销：${entry.label}`, 2200);
  return true;
}

/** 重做最近一次被撤销的表设计手动修改 */
export function redoDbEdit() {
  const entry = dbUndoStack.redo();
  S.dbUndoRev += 1;
  if (!entry) return false;
  showToast(`已重做：${entry.label}`, 2200);
  return true;
}

/** 非破坏性回滚表设计到指定历史版本：当前版本先压入 history[0]，再恢复目标快照；下游阶段确认态一并失效 */
export function rollbackDbDesign(historyIndex) {
  const s = activeSession();
  const slot = s?.stages?.dbDesign;
  const history = Array.isArray(slot?.history) ? slot.history : [];
  const idx = Number(historyIndex);
  if (!s || !slot?.data || !Number.isInteger(idx) || idx < 0 || idx >= history.length) return false;
  const target = history[idx];
  if (!target?.data) return false;

  const prevData = plain(slot.data);
  const restoredData = plain(target.data);
  const prevManual = !!(slot.manual || S.dbManual[s.id]);
  const nextVer = history.length ? Math.max(...history.map(h => Number(h.version) || 0)) + 1 : 1;
  const currentSnap = {
    version: nextVer,
    at: slot.updatedAt || new Date().toISOString(),
    source: prevManual ? 'manual' : (slot.source || 'ai'),
    data: prevData,
    lineage: slot.lineage ? plain(slot.lineage) : null,
  };
  slot.history = [currentSnap, ...history].slice(0, DB_HISTORY_LIMIT);
  slot.data = restoredData;
  slot.confirmed = false;
  slot.updatedAt = new Date().toISOString();
  slot.manual = target.source === 'manual';
  slot.source = 'rollback';
  slot.lineage = target.lineage ? plain(target.lineage) : null;
  const prunedDrafts = normalizeOpenQuestionDrafts(slot.openQuestionDrafts, resolveOpenQuestionItems(restoredData));
  if (Object.keys(prunedDrafts).length) slot.openQuestionDrafts = prunedDrafts;
  else delete slot.openQuestionDrafts;

  const diff = diffDbDesign(prevData, restoredData);
  setDbChanges(s, diff && diffCount(diff)
    ? { summary: diff, count: diffCount(diff), baseline: prevData }
    : null);
  S.dbManual[s.id] = slot.manual;
  S.dbEditing = false;
  S.dbDialect = restoredData.dialect === 'postgresql' ? 'postgresql' : 'mysql';
  const ids = (restoredData.tables || []).map(t => t.id);
  if (!ids.includes(S.dbSelected)) S.dbSelected = ids[0] || null;
  clearDbUndoStack();
  invalidateDownstreamConfirmed(s, 'dbDesign');
  S.dataRev += 1;
  persistSessions();
  showToast(`✓ 已回滚至历史版本 v${target.version}`, 2600);
  return true;
}

/** 修改表注释 / 用途 */
export function updateDbTable(id, patch) {
  const s = activeSession();
  return mutateDbDesign(s, c => {
    const t = tableOf(c, id);
    if (t) for (const k of ['comment', 'purpose']) if (patch[k] != null) t[k] = String(patch[k]).trim();
  }, patch?.comment != null ? '表注释已更新' : '');
}

/** 修改字段属性（comment / type / nullable / default）或重命名字段（同步关联与索引） */
export function updateDbField(tableId, fieldName, patch) {
  const s = activeSession();
  return mutateDbDesign(s, c => {
    const t = tableOf(c, tableId);
    const f = t?.fields.find(x => x.name === fieldName);
    if (!f) return;
    for (const k of DB_EDIT_KEYS) if (patch[k] !== undefined) f[k] = k === 'nullable' ? !!patch[k] : String(patch[k]).trim();
    if (patch.unique !== undefined) f.unique = !!patch.unique;
    const newName = String(patch.name || '').trim();
    if (newName && newName !== fieldName && !t.fields.some(x => x.name === newName)) {
      f.name = newName;
      t.indexes.forEach(ix => { ix.columns = ix.columns.map(col => (col === fieldName ? newName : col)); });
      c.relations.forEach(r => { if (r.from.table === tableId) r.from.columns = r.from.columns.map(col => (col === fieldName ? newName : col)); if (r.to.table === tableId) r.to.columns = r.to.columns.map(col => (col === fieldName ? newName : col)); });
    }
  }, '字段已更新');
}

/** 新增字段（默认可空；若给定名称已存在则自动加序号去重，防止重名字段导致表格 key 冲突） */
export function addDbField(tableId, partial = {}) {
  const s = activeSession();
  return mutateDbDesign(s, c => {
    const t = tableOf(c, tableId);
    if (!t) return;
    const used = new Set(t.fields.map(x => x.name));
    const base = String(partial.name || '').trim();
    const name = !base ? nextId('field_', used) : used.has(base) ? nextId(`${base}_`, used) : base;
    const f = makeField({ ...partial, name });
    t.fields.push(f);
  }, '已新增字段');
}

/** 删除字段：同步清理索引列；直接关联失去全部引用字段时一并移除 */
export function removeDbField(tableId, fieldName) {
  const s = activeSession();
  return mutateDbDesign(s, c => {
    const t = tableOf(c, tableId);
    if (!t) return;
    t.fields = t.fields.filter(f => f.name !== fieldName);
    t.indexes = t.indexes.map(ix => ({ ...ix, columns: ix.columns.filter(col => col !== fieldName) })).filter(ix => ix.columns.length);
    const before = c.relations.length;
    c.relations = c.relations.filter(r => {
      if (r.from.table === tableId) r.from.columns = r.from.columns.filter(col => col !== fieldName);
      if (r.to.table === tableId) r.to.columns = r.to.columns.filter(col => col !== fieldName);
      // 直接关联任一侧失去全部引用字段即失效（子表侧 / 父表侧都适用）
      return !(r.kind === 'direct' && ((r.from.table === tableId && !r.from.columns.length) || (r.to.table === tableId && !r.to.columns.length)));
    });
    if (c.relations.length < before) showToast('已同步移除引用该字段的关联', 2200);
  }, '字段已删除');
}

/** 调整字段顺序：delta = -1 上移 / +1 下移（边界时无变化，同步 DDL 与 ER 展示，支持撤销/重做） */
export function moveDbField(tableId, fieldName, delta) {
  const s = activeSession();
  const step = delta < 0 ? -1 : delta > 0 ? 1 : 0;
  if (!step) return false;
  let moved = false;
  const ok = mutateDbDesign(s, c => {
    const t = tableOf(c, tableId);
    if (!t || !Array.isArray(t.fields)) return;
    const from = t.fields.findIndex(x => x.name === fieldName);
    const to = from + step;
    if (from < 0 || to < 0 || to >= t.fields.length) return;
    const [item] = t.fields.splice(from, 1);
    t.fields.splice(to, 0, item);
    moved = true;
  }, step < 0 ? '字段已上移' : '字段已下移', { trackChanges: false });
  return ok && moved;
}

/** 将字段直接移动到指定下标（供 ER 画布拖拽排序使用，单次原子提交与撤销，不产生虚假字段变更） */
export function moveDbFieldTo(tableId, fieldName, targetIndex) {
  const s = activeSession();
  if (!Number.isFinite(targetIndex)) return false;
  let moved = false;
  const ok = mutateDbDesign(s, c => {
    const t = tableOf(c, tableId);
    if (!t || !Array.isArray(t.fields) || t.fields.length < 2) return;
    const from = t.fields.findIndex(x => x.name === fieldName);
    if (from < 0) return;
    const to = Math.max(0, Math.min(t.fields.length - 1, Math.round(targetIndex)));
    if (to === from) return;
    const [item] = t.fields.splice(from, 1);
    t.fields.splice(to, 0, item);
    moved = true;
  }, '字段顺序已调整', { trackChanges: false });
  return ok && moved;
}

/** 新增表（含默认主键），并选中它 */
export function addDbTable(partial = {}) {
  const s = activeSession();
  if (!s?.stages?.dbDesign?.data) return null;
  let created = null;
  mutateDbDesign(s, c => {
    created = makeTable(partial, c.tables.map(t => t.id));
    c.tables.push(created);
  }, '已新增表');
  if (created) S.dbSelected = created.id;
  return created;
}

/** 删除表及其全部关联 */
export function removeDbTable(id) {
  const s = activeSession();
  return mutateDbDesign(s, c => {
    c.tables = c.tables.filter(t => t.id !== id);
    c.relations = c.relations.filter(r => r.from.table !== id && r.to.table !== id);
    if (S.dbSelected === id) S.dbSelected = c.tables[0]?.id || null;
  }, '表已删除');
}

/** FR-9：切换目标方言（DDL 即时重新生成；下次生成 / 调整时写入提示词） */
export function setDbDialect(dialect) {
  if (!DB_DIALECTS.some(d => d.value === dialect)) return;
  S.dbDialect = dialect;
  showToast(`DDL 已切换为 ${DIALECT_LABEL[dialect]}，下次生成 / 调整将按该方言`, 2400);
}

/** 读取当前会话的待决问题选择草稿（纯 UI 草稿，不影响确认态与撤销栈） */
export function dbOpenQuestionDraftsOf(s = activeSession()) {
  const drafts = s?.stages?.dbDesign?.openQuestionDrafts;
  return (drafts && typeof drafts === 'object' && !Array.isArray(drafts)) ? drafts : {};
}

/** 持久化待决问题选择草稿；不改变表结构确认态、manual 标记与撤销栈 */
export function saveDbOpenQuestionDrafts(drafts, s = activeSession()) {
  const slot = s?.stages?.dbDesign;
  if (!s || !slot) return false;
  const items = slot.data ? resolveOpenQuestionItems(slot.data) : [];
  const cleaned = items.length ? normalizeOpenQuestionDrafts(drafts, items) : {};
  if (Object.keys(cleaned).length) {
    slot.openQuestionDrafts = plain(cleaned);
  } else {
    delete slot.openQuestionDrafts;
  }
  persistSessions();
  return true;
}

/** FR-22：关闭变更摘要卡片 */
export function dismissDbChanges(sessionId = S.activeId) {
  if (sessionId == null) return;
  const s = S.sessions.find(x => x.id === sessionId) || null;
  if (s) setDbChanges(s, undefined);
  else delete S.dbChanges[sessionId];
  persistSessions();
}

/** FR-21：按自然语言指令调整表设计：AI 在现有契约基础上返回完整契约 */
export async function adjustDbDesign(instruction) {
  const s = activeSession();
  const text = String(instruction || '').trim();
  if (!s) return false;
  if (!text) { showToast('请输入调整指令', 2200); return false; }
  if (!s.stages?.dbDesign?.data) { showToast('请先生成表设计', 2200); return false; }
  return runStage('dbDesign', { dbAdjust: text });
}

/* ---------------- v1.4：拆分任务（tasks）本地编辑与自然语言调整 ---------------- */
function mutateTasks(updater) {
  const s = activeSession();
  if (!s?.stages?.tasks?.data) return false;
  const next = updater(s.stages.tasks.data);
  if (!next) return false;
  s.stages.tasks.data = next;
  s.stages.tasks.confirmed = false;
  s.stages.tasks.manual = true;
  s.stages.tasks.updatedAt = new Date().toISOString();
  invalidateDownstreamConfirmed(s, 'tasks');
  S.dataRev += 1;
  persistSessions();
  return true;
}

export async function adjustTasks(instruction) {
  const s = activeSession();
  const text = String(instruction || '').trim();
  if (!s) return false;
  if (!text) { showToast('请输入调整指令', 2200); return false; }
  if (!s.stages?.tasks?.data) { showToast('请先拆分任务', 2200); return false; }
  return runStage('tasks', { tasksAdjust: text });
}

export function addTask(partial = {}) {
  const s = activeSession();
  if (!s || !isCodeDesignConfirmed(s)) return false;
  if (!s.stages.tasks.data) {
    s.stages.tasks.data = { summary: '', tasks: [] };
  }
  return mutateTasks(data => addTaskItem(data, partial));
}

export function updateTask(taskId, patch = {}) {
  return mutateTasks(data => updateTaskItem(data, taskId, patch));
}

export function removeTask(taskId) {
  return mutateTasks(data => {
    const next = removeTaskItem(data, taskId);
    if (!next || !next.tasks.length) {
      showToast('至少保留一项任务；如需重来请点击重新拆分', 2600);
      return null;
    }
    return next;
  });
}

export function updateTasksSummary(summary) {
  return mutateTasks(data => {
    const base = normalizeTasksData(data);
    return base ? { ...base, summary: String(summary ?? '').trim() } : null;
  });
}

/** FR-25：导出文本文件：优先走主进程保存对话框，不可用时回退为浏览器下载 */
export async function saveTextFile({ name, content, filters = [{ name: 'Text', extensions: ['txt'] }] }) {
  if (typeof api.saveExport === 'function') {
    try {
      const r = await api.saveExport(plain({ name, content, filters }));
      if (r && r.ok === false && r.error) showToast(`导出失败：${r.error}`, 3000);
      return !!r?.ok;
    } catch (e) {
      showToast(e?.message || '导出失败', 3000);
      return false;
    }
  }
  if (typeof document !== 'undefined') {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
    return true;
  }
  return false;
}

/* ---------------- 布局 ---------------- */
/** ER 布局静默持久化（拖动 / 缩放节点时自动保存，不弹 toast；FR-28）。拒绝写回已删除或已重置会话的旧键。 */
export function saveLayoutQuiet(map, key = layoutKey(), { sync = false } = {}) {
  const prefix = String(key || '').split('|')[0];
  if (!prefix || prefix === 'none' || !S.sessions.some(s => (s.claudeId || String(s.id)) === prefix)) return false;
  S.layouts[key] = plain(map);
  S.layoutDirty = false;
  const payload = plain(S.layouts);
  if (sync && typeof api.saveLayoutsSync === 'function') {
    try { api.saveLayoutsSync(payload); } catch { /* ignore */ }
    return true;
  }
  api.saveLayouts(payload).catch(() => {});
  return true;
}
/** 复制文本到剪贴板（非安全上下文回退 execCommand） */
export async function copyText(text, message = '已复制到剪贴板') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    showToast(message, 2200);
    return true;
  } catch (e) { showToast('复制失败，请手动选择文本', 3000); return false; }
}
export function layoutKey() {
  const s = activeSession();
  const st = s?.stage || 'discuss';
  const id = s?.claudeId || s?.id || 'none';
  return st === 'apiFlow' ? `${id}|apiFlow|${S.currentFn}` : `${id}|${st}`;
}
export function loadLayout() { return S.layouts[layoutKey()] || null; }
export function saveLayout(map) {
  S.layouts[layoutKey()] = map;
  api.saveLayouts(plain(S.layouts)).catch(() => {});
  S.layoutDirty = false;
  S.layoutHasSaved = true;
  showToast('布局已保存');
}
export function clearLayout() {
  delete S.layouts[layoutKey()];
  api.saveLayouts(plain(S.layouts)).catch(() => {});
  S.layoutDirty = false;
  S.layoutHasSaved = false;
  showToast('已恢复默认布局');
}

/* ---------------- 接口页签 ---------------- */
export function selectFn(id) {
  S.currentFn = id;
  S.layoutDirty = false;
  S.layoutHasSaved = !!S.layouts[layoutKey()];
}
export const graphSubtitle = computed(() => {
  if (currentStage() === 'bizFlow') return currentBizFlow()?.title || '业务流程';
  if (S.currentFn === 'all') return '全部接口';
  const f = currentFunctions().find(x => x.id === S.currentFn);
  return f ? `${f.name} · ${f.method.toUpperCase()} ${f.url}` : '';
});

/* ---------------- v2 工具操作（后台任务取消 / 外部终端 / 诊断导出 / 仓库导出） ---------------- */

const WINDOWS_RESERVED_SLUGS = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/**
 * 仓库目录 slug 净化：跨平台路径穿越、Windows 保留设备名、前后非法字符与超长输入全部收敛，
 * 无可用字符时回退 fallback（如 req-<id>），避免在磁盘上创建出难以打开或误删除的目录。
 */
export function sanitizeRepoSlug(slug, fallback = 'req') {
  const raw = String(slug ?? '').trim();
  if (!raw) return fallback;
  let cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .replace(/[.\s-]+$/, '')
    .slice(0, 128)
    .replace(/[.\s-]+$/, '');
  if (!cleaned || WINDOWS_RESERVED_SLUGS.has(cleaned.toUpperCase())) cleaned = fallback;
  return cleaned;
}

/** 取消正在运行的后台流式任务；取消失败或宿主已终局时收敛状态，绝不把 CANCELING 卡死 */
export async function cancelRun(runId) {
  let targetKey = null;
  let targetRun = null;
  if (runId != null && runId !== '') {
    for (const [k, r] of Object.entries(S.runs)) {
      if (r && (r.requestId === runId || r.runId === runId)) {
        targetKey = k;
        targetRun = r;
        break;
      }
    }
  } else {
    const s = activeSession();
    if (s) {
      for (const { key, run } of runsForSession(s.id)) {
        if (isRunActive(run)) {
          targetKey = key;
          targetRun = run;
          break;
        }
      }
    }
  }
  const effectiveId = (runId != null && runId !== '') ? runId : (targetRun?.requestId ?? targetRun?.runId);
  if (!effectiveId) return false;
  if (targetRun && !isRunActive(targetRun)) return false;
  if (typeof api?.runCancel !== 'function') return false;
  const prevRun = targetRun;
  if (targetKey != null && targetRun) {
    S.runs[targetKey] = transitionRun(targetRun, { type: 'CANCEL_REQUEST' });
  }
  try {
    const r = await api.runCancel(plain({ runId: effectiveId }));
    if ((r && r.ok === false) || r === undefined) {
      reconcileCancel(targetKey, effectiveId, prevRun, r);
      if (r && r.ok === false && r.error) showToast(`取消任务失败：${r.error}`, 3000);
      return !!r?.ok;
    }
    return !!r?.ok;
  } catch (e) {
    reconcileCancel(targetKey, effectiveId, prevRun, null);
    showToast(e?.message || '取消任务失败', 3000);
    return false;
  }
}

/** 取消未确认时收敛运行状态：宿主已终局的直接收敛到对应终态，瞬时故障则回滚到 CANCELING 之前 */
function reconcileCancel(targetKey, effectiveId, prevRun, reply) {
  const cur = targetKey != null ? S.runs[targetKey] : null;
  const code = reply?.code || null;
  if (
    cur &&
    cur.requestId === effectiveId &&
    cur.status === 'canceling' &&
    (code === 'ALREADY_FINISHED' || code === 'NOT_FOUND')
  ) {
    const type = reply?.status === 'completed' ? 'COMPLETE' : reply?.status === 'failed' ? 'FAIL' : 'CANCELED';
    S.runs[targetKey] = transitionRun(cur, {
      type,
      at: Date.now(),
      ...(type === 'COMPLETE' ? { result: reply?.result } : {}),
    });
    return;
  }
  if (cur && cur.requestId === effectiveId && cur.status === 'canceling' && prevRun) {
    S.runs[targetKey] = prevRun;
  }
}

/** 在系统外部终端打开当前 pi 会话 */
export async function openExternalTerminal() {
  const s = activeSession();
  const root = s?.projectRoot || S.config.root || '';
  if (!root) {
    showToast('请先配置项目根路径', 2400);
    return false;
  }
  if (typeof api?.openExternalTerminal !== 'function') {
    showToast('当前环境不支持打开外部终端', 2600);
    return false;
  }
  try {
    const payload = { root, ...(s ? { sessionId: ensureSessionUuid(s) } : {}) };
    const r = await api.openExternalTerminal(plain(payload));
    if (r?.ok) {
      showToast('已在外部终端打开 pi 会话', 2400);
      return true;
    }
    showToast(r?.error || '打开外部终端失败', 3200);
    return false;
  } catch (e) {
    showToast(e?.message || '打开外部终端失败', 3200);
    return false;
  }
}

/** 导出脱敏后的运行诊断日志 */
export async function exportDiagnostics() {
  if (typeof api?.exportDiagnostics !== 'function') {
    showToast('当前环境不支持导出诊断日志', 2600);
    return false;
  }
  try {
    const r = await api.exportDiagnostics();
    if (r?.canceled) return false;
    if (r?.ok) {
      showToast('✓ 已导出脱敏诊断日志', 2600);
      return true;
    }
    showToast(r?.error ? `导出诊断日志失败：${r.error}` : '导出诊断日志失败', 3200);
    return false;
  } catch (e) {
    showToast(e?.message || '导出诊断日志失败', 3200);
    return false;
  }
}

/** 显式导出当前需求规范与库表产物到仓库 .mailuo/reqs/<slug>/（严格 opt-in） */
export async function exportRepoSpec(slug = '') {
  const s = activeSession();
  if (!s) {
    showToast('没有选中的需求', 2400);
    return false;
  }
  const repoRoot = s.projectRoot || S.config.root || '';
  if (!repoRoot) {
    showToast('请先配置项目根路径', 2400);
    return false;
  }
  if (typeof api?.repoExport !== 'function') {
    showToast('当前环境不支持导出仓库规范', 2600);
    return false;
  }
  const fallbackSlug = `req-${s.id}`;
  const cleanSlug = sanitizeRepoSlug(slug, fallbackSlug);
  if (extractCodeDesign(s.discussion?.document).hasContent) {
    showToast('请先在需求讨论中移出设计章节，再导出到仓库'); return false;
  }
  const design = s.stages?.dbDesign?.data || null;
  const dialect = dbDialectOf();
  const prevSnap = s.stages?.dbDesign?.history?.[0]?.data || null;
  const payload = {
    repoRoot,
    slug: cleanSlug,
    requirement: {
      id: s.id,
      name: s.name,
      notes: s.discussion?.version ? '' : s.notes || '',
      stage: s.stage,
      status: s.status,
      profile: s.discussion?.version ? null : s.profile || null,
      openQuestions: s.discussion?.version
        ? s.discussion.decisions.filter(item => ['open', 'deferred'].includes(item.status)).map(item => item.question)
        : s.openQuestions || [],
    },
    draftText: composeRequirementNotes(s),
    dbDesign: design,
    codeDesign: s.stages.codeDesign?.data || null,
    ddl: design ? buildDdl(design, dialect, null, { title: s.name }) : null,
    migrationDdl: design ? buildMigrationDdl(prevSnap, design, dialect, { title: s.name }) : null,
  };
  try {
    const r = await api.repoExport(plain(payload));
    if (r?.ok === false) {
      showToast(r.error ? `导出失败：${r.error}` : '导出仓库规范失败', 3200);
      return false;
    }
    showToast(`✓ 已导出规范到 .mailuo/reqs/${cleanSlug}`, 2800);
    return true;
  } catch (e) {
    showToast(e?.message || '导出仓库规范失败', 3200);
    return false;
  }
}
