import { reactive, computed } from 'vue';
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
import { diffDbDesign, diffCount, makeField, makeTable, nextId, tableOf, DB_EDIT_KEYS, DB_DIALECTS, DIALECT_LABEL } from './db-design.js';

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
  sessions: [],             // 需求工作流列表：{ id, isRequirement, name, notes, projectRoot, claudeId, stage, stages, status, runningStage, claudeError }
  activeId: null,
  sessionSeq: 0,
  analyzing: false,
  dataRev: 0,               // 每次阶段产物更新 +1：驱动图重建
  currentFn: 'all',         // apiFlow 阶段的当前接口页签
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
  dbChanges: {},         // [sessionId] -> { summary, count } 变更摘要（FR-22），关闭或下次生成时替换
  dbManual: {},          // [sessionId] -> true 表设计被手动修改过（FR-20）
  toast: '',
  toastAction: null,      // 当前提示条上的操作（如删除后的「撤销」），随提示一起清除
  toastDuration: 2600,    // 最近一次提示条的停留毫秒数（供 ToastStack 遵守撤销/长提示时长）
  toastSeq: 0,            // 单调序号：连续相同文案也能触发入栈
});

export const activeSession = () => S.sessions.find(s => s.id === S.activeId) || null;
export const currentStage = () => activeSession()?.stage || 'discuss';
export const currentBizFlow = () => activeSession()?.stages?.bizFlow?.data || null;
export const currentApiFlow = () => activeSession()?.stages?.apiFlow?.data || null;
export const currentFunctions = () => currentApiFlow()?.functions || [];
export const currentTasks = () => activeSession()?.stages?.tasks?.data || null;
export const currentImplement = () => activeSession()?.stages?.implement?.data || null;
export const currentDbDesign = () => activeSession()?.stages?.dbDesign?.data || null;
export const dbDialectOf = () => DB_DIALECTS.some(d => d.value === S.dbDialect) ? S.dbDialect : (currentDbDesign()?.dialect || 'mysql');
export const setTerminalState = (state) => { Object.assign(S.terminal, state); };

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

/* ---------------- 初始化 ---------------- */
let unwireEvents = null;
let beforeUnloadWired = false;

export async function initApp() {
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
  S.sessions = canonical.sessions;
  S.activeId = canonical.activeId;
  S.sessionSeq = Math.max(0, ...S.sessions.map(s => Number(s.id) || 0));
  syncDbSessionUi(activeSession());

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

function wireEvents() {
  unwireEvents?.();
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
      // 讨论请求只有草稿一种：起草、续写、改写。落地规则见 applyDraftReply。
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
      const p = s.profile || createEmptyProfile();
      for (const k of ['goal', 'background', 'scope', 'constraints']) {
        if (typeof event.data[k] === 'string') p[k] = event.data[k].trim();
      }
      const strings = values => values.map(x => String(x ?? '').trim()).filter(Boolean);
      if (Array.isArray(event.data.acceptance)) p.acceptance = strings(event.data.acceptance);
      if (Array.isArray(event.data.openQuestions)) s.openQuestions = strings(event.data.openQuestions);
      s.profile = p;
      endRequest(op);
      if (active) showToast('✓ AI 已把讨论要点提炼进需求画像');
      return;
    }

    if (s.stages?.[stage]) {
      const prevData = s.stages[stage].data;
      s.stages[stage] = { data: event.data, confirmed: false, updatedAt: new Date().toISOString() };
      const idx = WORKFLOW_STAGES.indexOf(stage);
      for (let i = idx + 1; i < WORKFLOW_STAGES.length; i++) {
        if (s.stages[WORKFLOW_STAGES[i]]) s.stages[WORKFLOW_STAGES[i]].confirmed = false;
      }
      S.dataRev += 1;
      endRequest(op);
      if (stage === 'dbDesign') onDbDesignArrived(s, prevData, event.data);
      if (active) {
        if (stage === 'apiFlow') S.currentFn = 'all';
        showToast(`✓ ${STAGE_LABELS[stage] || stage}已生成`);
      }
    }
  });
}

let toastT = null;
export function showToast(msg, ms = 2600, action = null) {
  const duration = Math.max(1200, Number(ms) || 2600);
  S.toast = msg;
  S.toastAction = action;
  S.toastDuration = duration;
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
    isRequirement: true,
    name: s.name,
    notes: s.notes || '',
    projectRoot: s.projectRoot || S.config.root,
    frontend: s.frontend || S.config.frontend || '',
    backend: s.backend || S.config.backend || '',
    claudeId: s.claudeId || null,
    stage: s.stage || 'discuss',
    stages: s.stages,
    profile: s.profile || createEmptyProfile(),
    guide: s.guide || createEmptyGuide(),
    draft: s.draft || createEmptyDraft(GUIDE_KEYS),
    guideStep: Number.isInteger(s.guideStep) ? s.guideStep : 0,
    openQuestions: Array.isArray(s.openQuestions) ? s.openQuestions : [],
    claudeError: s.claudeError || '',
    status: s.status === 'running' ? 'idle' : (s.status || 'idle')
  }));
  const payload = plain({ sessions, activeId: S.activeId });
  if (sync && typeof api.saveSessionsSync === 'function') {
    try { api.saveSessionsSync(payload); } catch { /* ignore */ }
    return Promise.resolve();
  }
  return api.saveSessions(payload).catch(() => {});
}

/* ---------------- 项目配置 ---------------- */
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
  S.config = next;
  await api.saveConfig(plain(S.config));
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
  const data = s?.stages?.dbDesign?.data || null;
  if (!data) { S.dbSelected = null; S.dbDialect = 'mysql'; return; }
  S.dbDialect = data.dialect === 'postgresql' ? 'postgresql' : 'mysql';
  const ids = (data.tables || []).map(t => t.id);
  if (!ids.includes(S.dbSelected)) S.dbSelected = ids[0] || null;
}

export function ensureSessionUuid(s) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.claudeId || '')) {
    s.claudeId = crypto.randomUUID();
  }
  return s.claudeId;
}

export function createRequirement(name = '', notes = '') {
  if (!S.config.root) { S.configOpen = true; return null; }
  abortSessionRequest(activeSession());
  S.sessionSeq += 1;
  const title = normalizeReqName(name) || `需求 ${S.sessionSeq}`;
  const s = {
    id: S.sessionSeq,
    isRequirement: true,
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
  S.sessions.splice(idx, 1);
  delete S.dbChanges[id];
  delete S.dbManual[id];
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
      void api.terminalStop();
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
  syncDbSessionUi(s);
  persistSessions(true);
}

/* ---------------- 阶段流转与确认 ---------------- */
/** v1.2：表设计结果到达 → 方言同步、选中表校正、变更摘要（重新生成 / 调整时对比上一版） */
function onDbDesignArrived(s, prevData, data) {
  const diff = prevData ? diffDbDesign(prevData, data) : null;
  S.dbChanges[s.id] = diff && diffCount(diff) ? { summary: diff, count: diffCount(diff) } : null;
  S.dbManual[s.id] = false;
  S.dbEditing = false;
  S.dbDialect = data?.dialect === 'postgresql' ? 'postgresql' : 'mysql';
  const ids = (data?.tables || []).map(t => t.id);
  if (!ids.includes(S.dbSelected)) S.dbSelected = ids[0] || null;
}

export function setStage(stage) {
  const s = activeSession();
  if (!s || !ENABLED_STAGES.includes(stage)) return;
  /* v1.2 门禁：需求讨论（全部引导步骤）完成前，不能进入数据库表设计 Tab（FR-4a） */
  if (stage === 'dbDesign' && !isDiscussionComplete(s)) {
    showToast(`请先完成需求讨论（${GUIDE_STEPS.length} 个步骤都有答案）`);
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
    : '已回到需求讨论，可继续补充或修改');
}

export async function confirmAndAdvance(stage) {
  const s = activeSession();
  if (!s || !s.stages?.[stage]?.data) return;
  s.stages[stage].confirmed = true;
  const nextMap = { dbDesign: 'bizFlow', bizFlow: 'apiFlow', apiFlow: 'tasks', tasks: 'implement' };
  const nextStage = nextMap[stage];
  if (!nextStage || !ENABLED_STAGES.includes(nextStage)) {
    persistSessions();
    showToast(`✓ ${STAGE_LABELS[stage] || stage}已确认${nextStage ? `；${STAGE_LABELS[nextStage]}暂未开放` : ''}`);
    return;
  }
  s.stage = nextStage;
  S.currentFn = 'all';
  persistSessions();
  if (!s.stages[nextStage]?.data) {
    await runStage(nextStage);
  }
}

/* ---------------- 执行阶段提示词与侧信道提取 ---------------- */

/** 把引导访谈答案 + 画像 + 自由备注合成为附加给各阶段提示词的「需求上下文」 */
export function composeRequirementNotes(s) {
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

export async function runStage(targetStage = currentStage(), extra = {}) {
  const s = activeSession();
  if (!s) return false;
  if (targetStage === 'discuss') { backToDiscussion(); return false; }
  if (targetStage !== 'digest' && !ENABLED_STAGES.includes(targetStage)) {
    showToast('该阶段暂未开放'); return false;
  }
  /* v1.2 门禁：讨论未完成时禁止生成表设计（含调整），双保险：即使 Tab 被绕过也拦住（FR-4a） */
  if (targetStage === 'dbDesign' && !isDiscussionComplete(s)) {
    showToast('请先完成需求讨论，再生成数据库表设计');
    return false;
  }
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
    if (!ready) { failRequest(op, S.terminal.error || '原生 Claude Code 终端未能启动'); return false; }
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
        tasks: s.stages.tasks?.data || null,
        // v1.2：目标方言；调整模式附带当前契约与指令（FR-21）
        dbDialect: S.dbDialect,
        ...(extra.dbAdjust ? { dbDesign: s.stages.dbDesign?.data || null, dbAdjust: String(extra.dbAdjust) } : {}),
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

export function resetWorkflow() {
  const s = activeSession();
  if (!s) return;
  abortSessionRequest(s);
  s.stage = 'discuss';
  s.stages = createEmptyStages();
  // 讨论内容也属于当前需求：一并清空，否则只开放 discuss 时按钮看起来毫无反应。
  s.guide = createEmptyGuide();
  s.draft = createEmptyDraft(GUIDE_KEYS);
  // 清空后不能再撤销清空前的删除：那条条目已经不属于这份草稿了。
  removedDraftEntry = null;
  s.guideStep = 0;
  s.profile = createEmptyProfile();
  s.openQuestions = [];
  s.notes = '';
  // 换一个新的 Claude 会话：旧 transcript 仍在磁盘上，继续 --resume 会把清掉的讨论带回来。
  purgeSessionLayouts(s.claudeId);
  delete S.dbChanges[s.id];
  delete S.dbManual[s.id];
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

/* ---------------- 引导式需求访谈：MaiLuo 组织话术发给 agent ---------------- */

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
      if (ownsRequest(op)) failRequest(op, S.terminal.error || '原生 Claude Code 终端未能启动');
      return false;
    }
    if (!canSendRequest(op)) { if (ownsRequest(op)) abortSessionRequest(s); return false; }
    if (S.terminal.error) { failRequest(op, S.terminal.error); return false; }
    S.terminalFocusNonce += 1;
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

/** FR-19 / FR-20：在现有契约上做手动修改；确认态自动退回待确认，并标记「已手动修改」 */
function mutateDbDesign(s, fn, message) {
  const slot = s?.stages?.dbDesign;
  if (!slot?.data) return false;
  fn(slot.data);
  S.dbManual[s.id] = true;
  if (slot.confirmed) {
    slot.confirmed = false;
    showToast('表设计已被手动修改，需重新确认', 2800);
  } else if (message) {
    showToast(message, 2000);
  }
  S.dataRev += 1;
  persistSessions();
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

/** FR-22：关闭变更摘要卡片 */
export function dismissDbChanges(sessionId = S.activeId) {
  if (sessionId != null) delete S.dbChanges[sessionId];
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
