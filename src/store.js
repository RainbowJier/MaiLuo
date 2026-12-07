import { reactive, computed } from 'vue';
import {
  WORKFLOW_STAGES,
  ENABLED_STAGES,
  STAGE_LABELS,
  GUIDE_STEPS,
  MAX_FOLLOW_UPS,
  MAX_AUTO_FILLS,
  upsertAutoFillRecords,
  createEmptyStages,
  createEmptyProfile,
  createEmptyGuide,
  isDiscussionComplete,
  canonicalizeSessions,
  normalizeQuestionDrafts,
} from './session-key.js';
import {
  rewriteDraftAnswer, parseNumberedAnswers, mergeAutoFillRecords, locateDraftAnswer, questionKey,
  serializeDraftAnswer, replaceDraftFreeText, removeDraftAnswer, parseFeedback, pendingFeedbackItems,
} from './feedback.js';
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
  wbNode: null,             // 讨论工作台选中的节点 { sessionId, key, question }；sessionId 为需求 id，question 为 questionKey，null 表示基础回答
  questionFocus: null,      // 请求让某个问答节点直接进入编辑（如脚本定位），仅用于本次界面导航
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
export async function initApp() {
  const [cfg, ses, layouts, ck] = await Promise.all([
    api.getConfig(), api.loadSessions(), api.loadLayouts(), api.claudeCheck()
  ]);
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
  S.analyzing = true;
  persistSessions();
  return op;
}

function endRequest(op, { error = '', canceled = false } = {}) {
  if (!ownsRequest(op)) return;
  const s = op.session;
  pendingRequests.delete(op.requestId);
  op.ok = !error && !canceled;
  s.runningRequestId = null; s.runningGuideKey = null; s.runningStage = null; s.runningQuestionKey = null;
  s.runningAutoFill = null;
  s.status = error && !canceled ? 'error' : s.stages?.[op.stage]?.data ? 'done' : 'idle';
  s.claudeError = canceled ? '' : error;
  if (S.activeId === s.id) S.analyzing = false;
  persistSessions();
}

function failRequest(op, message) {
  if (!ownsRequest(op)) return;
  endRequest(op, { error: message });
  if (S.activeId === op.session.id) showToast(message, 6000);
}

function abortSessionRequest(s) {
  if (!s?.runningRequestId) return;
  const op = pendingRequests.get(s.runningRequestId);
  const payload = { sessionId: s.claudeId, requestId: s.runningRequestId };
  if (op) endRequest(op, { canceled: true });
  else {
    s.status = 'idle'; s.runningStage = null; s.runningRequestId = null; s.runningGuideKey = null;
    s.runningAutoFill = null;
    if (S.activeId === s.id) S.analyzing = false;
  }
  // 先作废令牌，再发取消 IPC。等待就绪时还没有发送，不应打断终端中的其他输入。
  if (op?.sent) void (async () => {
    try { await api.terminalCancel(payload); }
    catch { if (S.activeId === s.id) showToast('已停止等待；终端中断失败，可在底部终端按 Esc', 6000); }
  })();
  persistSessions();
}

/** 把一条「问题 + 回答」写进草稿：已有同题问答块则原地覆盖（顺带清掉旧版本重复追加的块），否则追加。 */
function upsertDraftAnswer(draft, question, answer) {
  const cur = String(draft || '').trim();
  const replaced = rewriteDraftAnswer(cur, question, answer);
  if (replaced) return { text: replaced.text, replaced: true, changed: replaced.text !== cur };
  const block = `问题：${question}\n回答：${serializeDraftAnswer(answer)}`;
  return { text: cur ? `${cur}\n\n${block}` : block, replaced: false, changed: true };
}

/** 编辑与候选按会话和步骤隔离，初始化只迁移一次旧的自动填充记录。 */
const questionRevisions = new WeakMap();
function questionRevision(s, key, question, advance = false) {
  let revisions = questionRevisions.get(s);
  if (!revisions) { revisions = new Map(); questionRevisions.set(s, revisions); }
  const id = `${key}|${questionKey(question)}`;
  const version = (revisions.get(id) || 0) + (advance ? 1 : 0);
  if (advance) revisions.set(id, version);
  return version;
}

function questionEntries(s, key) {
  s.questionDrafts ||= normalizeQuestionDrafts(null, s.guide, s.replies);
  return s.questionDrafts[key] ||= {};
}

export function questionDraft(key, question) {
  const s = activeSession();
  const id = questionKey(question);
  const entry = s?.questionDrafts?.[key]?.[id];
  const recorded = locateDraftAnswer(s?.guide?.[key], question)?.answer || '';
  if (entry) return { ...entry, value: entry.value ?? recorded };
  const legacy = !s?.questionDrafts && mergeAutoFillRecords(s?.replies?.[key]).find(f => questionKey(f.question) === id);
  return { question, value: legacy?.text || recorded, editing: false };
}

export function editQuestionAnswer(key, question, value) {
  const s = activeSession();
  if (!s || !GUIDE_STEPS.some(step => step.key === key) || !questionKey(question)) return;
  const entries = questionEntries(s, key);
  const id = questionKey(question);
  entries[id] = { ...entries[id], question: String(question).trim(), value: String(value ?? questionDraft(key, question).value), editing: true };
  persistSessions();
}

export function discardQuestionDraft(key, question) {
  const s = activeSession();
  if (!s) return;
  questionRevision(s, key, question, true);
  // 保留空标记，不会在重开抽屉时把旧 AI 记录再次灌入。
  questionEntries(s, key)[questionKey(question)] = { question: String(question).trim(), editing: false };
  persistSessions();
}

export function useQuestionCandidate(key, question) {
  const candidate = questionDraft(key, question).candidate;
  if (candidate !== undefined) editQuestionAnswer(key, question, candidate);
}

function receiveQuestionCandidate(op, question, text) {
  const s = op.session;
  const entries = questionEntries(s, op.guideKey);
  const id = questionKey(question);
  if (questionRevision(s, op.guideKey, question) !== op.questionRevisions?.[id]) return;
  const entry = entries[id] || { question, editing: true };
  const current = entry.value ?? locateDraftAnswer(s.guide?.[op.guideKey], question)?.answer ?? '';
  // 只在输入未变化时自动填入；否则独立展示建议供用户选择。
  const baseline = op.questionValues?.[id] ?? '';
  entries[id] = { ...entry, question, candidate: text, editing: true,
    value: current === baseline ? text : current };
}

function wireEvents() {
  api.onTerminalEvent(event => {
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
      const text = String(event.text || '').trim();
      if (!text) { failRequest(op, '本轮讨论未收到文字回复，请重试'); return; }
      const fill = op.fill;
      let filledCount = 0;
      if (op.guideKey) {
        s.replies ||= {};
        const now = new Date().toISOString();
        const reply = s.replies[op.guideKey];
        if (!fill) {
          // 主反馈可以更新，尚未确认的逐题编辑与候选不能随之丢失。
          questionEntries(s, op.guideKey);
          s.replies[op.guideKey] = {
            text, answer: op.answer || '', updatedAt: now, followUps: [], autoFills: [], ignored: [],
          };
        } else if (fill.kind === 'batch') {
          const answers = reply ? parseNumberedAnswers(text, fill.questions) : [];
          if (!answers.length) { failRequest(op, 'AI 没有返回可用的填充内容，请重试'); return; }
          if (reply) reply.autoFills = upsertAutoFillRecords(reply.autoFills, answers, now);
          for (const answer of answers) receiveQuestionCandidate(op, answer.question, answer.text);
          filledCount = answers.length;
        } else if (fill.kind === 'question') {
          receiveQuestionCandidate(op, fill.question, text);
        } else if (fill.kind === 'draft') {
          // AI 代填直接写入草稿的问答块，已有同题块则覆盖回答。
          // 回答压成单行：问答块以行定界，多行回答覆盖时会残留旧行。
          const step = GUIDE_STEPS.find(x => x.key === op.guideKey);
          const q = String(step?.question || op.guideKey).trim();
          const oneLine = text.replace(/\s*\n+\s*/g, ' ').trim();
          s.guide[op.guideKey] = upsertDraftAnswer(s.guide[op.guideKey], q, oneLine).text;
        } else if (reply) {
          const records = Array.isArray(reply.followUps) ? reply.followUps : [];
          reply.followUps = [...records, { question: fill.question, text, updatedAt: now }].slice(-MAX_FOLLOW_UPS);
          receiveQuestionCandidate(op, fill.question, text);
        }
      }
      endRequest(op);
      if (active) {
        const message = fill?.kind === 'batch' ? `✓ AI 已生成 ${filledCount} 条建议，逐条采用或保留原答案`
          : fill ? '✓ AI 建议已生成，请确认采用或保留原答案'
            : '✓ AI 回复已到达，可查看理解与追问';
        showToast(message);
      }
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
  S.toast = msg;
  S.toastAction = action;
  clearTimeout(toastT);
  toastT = setTimeout(() => { S.toast = ''; S.toastAction = null; }, ms);
}

let persistT = null;
export function persistSessions(immediate = false) {
  clearTimeout(persistT);
  if (immediate) return saveSessionsSnapshot();
  persistT = setTimeout(saveSessionsSnapshot, 300);
}

function saveSessionsSnapshot() {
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
    guideTextDrafts: s.guideTextDrafts || {},
    replies: s.replies || {},
    questionDrafts: s.questionDrafts || normalizeQuestionDrafts(null, s.guide, s.replies),
    guideStep: Number.isInteger(s.guideStep) ? s.guideStep : 0,
    openQuestions: Array.isArray(s.openQuestions) ? s.openQuestions : [],
    claudeError: s.claudeError || '',
    status: s.status === 'running' ? 'idle' : (s.status || 'idle')
  }));
  return api.saveSessions(plain({ sessions, activeId: S.activeId })).catch(() => {});
}

/* ---------------- 项目配置 ---------------- */
export async function saveConfigFlow(cfg) {
  S.config = { ...S.config, ...cfg };
  await api.saveConfig(plain(S.config));
  const det = await api.detectProjects(S.config.root);
  if (!S.config.frontend && det.frontend) S.config.frontend = det.frontend;
  if (!S.config.backend && det.backend) S.config.backend = det.backend;
  await api.saveConfig(plain(S.config));
  S.configOpen = false;
  showToast('配置已保存');
}

/* ---------------- 需求工作流 CRUD ---------------- */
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
  const title = String(name || '').trim() || `需求 ${S.sessionSeq}`;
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
    replies: {},
    questionDrafts: {},
    guideStep: 0,
    openQuestions: [],
    status: 'idle',
    runningStage: null,
    runningRequestId: null,
    runningGuideKey: null,
    runningAutoFill: null,
  };
  S.sessions.unshift(s);
  S.activeId = s.id;
  S.currentFn = 'all';
  S.wbNode = null;
  S.contextUsage = null;
  S.analyzing = false;
  S.terminalFocusNonce += 1;
  persistSessions();
  return s;
}

export function renameRequirement(id, name) {
  const s = S.sessions.find(x => x.id === id);
  const trimmed = String(name || '').trim();
  if (!s || !trimmed) return;
  s.name = trimmed;
  persistSessions();
}

export function deleteRequirement(id) {
  const idx = S.sessions.findIndex(x => x.id === id);
  if (idx < 0) return;
  const wasActive = S.activeId === id;
  abortSessionRequest(S.sessions[idx]);
  S.sessions.splice(idx, 1);
  if (wasActive) {
    const next = S.sessions[idx] || S.sessions[idx - 1] || null;
    S.activeId = next ? next.id : null;
    S.currentFn = 'all';
    S.wbNode = null;
    S.contextUsage = null;
    S.analyzing = next?.status === 'running';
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
  S.wbNode = null;
  S.contextUsage = null;
  S.analyzing = s.status === 'running';
  S.layoutDirty = false;
  S.layoutHasSaved = !!S.layouts[layoutKey()];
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

export async function runStage(targetStage = currentStage(), extra = {}) {
  const s = activeSession();
  if (!s) return;
  if (targetStage === 'discuss') { backToDiscussion(); return; }
  if (targetStage !== 'digest' && !ENABLED_STAGES.includes(targetStage)) {
    showToast('该阶段暂未开放'); return;
  }
  /* v1.2 门禁：讨论未完成时禁止生成表设计（含调整），双保险：即使 Tab 被绕过也拦住（FR-4a） */
  if (targetStage === 'dbDesign' && !isDiscussionComplete(s)) {
    showToast('请先完成需求讨论，再生成数据库表设计');
    return;
  }
  const op = beginRequest(s, targetStage);
  if (!op) return;
  s.stage = WORKFLOW_STAGES.includes(targetStage) ? targetStage : s.stage;
  s.frontend = S.config.frontend || s.frontend || '';
  s.backend = S.config.backend || s.backend || '';
  try {
    const ready = await waitForTerminal(op);
    if (!ownsRequest(op)) return;
    if (!canSendRequest(op)) { abortSessionRequest(s); return; }
    if (!ready) { failRequest(op, S.terminal.error || '原生 Claude Code 终端未能启动'); return; }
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
    if (!ownsRequest(op)) return;
    if (!canSendRequest(op)) { abortSessionRequest(s); return; }
    if (!result?.ok) failRequest(op, result?.error || `无法启动${STAGE_LABELS[targetStage] || '阶段'}执行`);
  } catch (e) { failRequest(op, e?.message || '无法发送阶段指令'); }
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
  s.guideTextDrafts = {};
  s.replies = {};
  s.questionDrafts = {};
  s.guideStep = 0;
  s.profile = createEmptyProfile();
  s.openQuestions = [];
  s.notes = '';
  // 换一个新的 Claude 会话：旧 transcript 仍在磁盘上，继续 --resume 会把清掉的讨论带回来。
  s.claudeId = crypto.randomUUID();
  s.status = 'idle';
  s.runningStage = null;
  s.runningRequestId = null;
  s.runningGuideKey = null;
  s.runningAutoFill = null;
  s.claudeError = '';
  S.currentFn = 'all';
  S.wbNode = null;
  S.contextUsage = null;
  S.analyzing = false;
  persistSessions();
  showToast('已清空当前需求内容，可重新开始讨论');
}

/* ---------------- 引导式需求访谈：MaiLuo 组织话术发给 agent ---------------- */

/** 向当前终端提交讨论，并跟踪该请求自己的完成/失败/取消事件。 */
export async function quickAsk(text, { guideKey = null, answer = '', fill = null } = {}) {
  const s = activeSession();
  if (!s) return false;
  const op = beginRequest(s, 'discuss', guideKey);
  if (!op) return false;
  op.answer = answer;
  op.fill = fill;
  s.runningQuestionKey = fill?.question ? questionKey(fill.question) : null;
  // 批量自动填充没有单题令牌：记下正在起草的题目，供工作台显示呼吸灯和进度文案。
  s.runningAutoFill = fill?.kind === 'batch' ? fill.questions.map(question => questionKey(question)) : null;
  if (guideKey && fill) {
    questionEntries(s, guideKey);
    const questions = fill.questions || (fill.question ? [fill.question] : []);
    op.questionValues = Object.fromEntries(questions.map(q => [questionKey(q), questionDraft(guideKey, q).value]));
    op.questionRevisions = Object.fromEntries(questions.map(q => [questionKey(q), questionRevision(s, guideKey, q)]));
  }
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

/** 有答案时提交；只发送，不自动跳步——跳步交给用户点「下一步」。 */
export async function submitGuideStep(key) {
  const s = activeSession();
  if (!s) return false;
  const step = GUIDE_STEPS.find(x => x.key === key);
  if (!step) return false;
  const answer = String(s.guide?.[key] || '').trim();
  if (!answer) return false;
  // 「AI 自动填充」里还没追加进草稿的建议回答一并带给 AI：
  // 用户漏点「追加」也不会让填充内容在「问 AI」时丢失。
  questionEntries(s, key);
  const pendingFills = Object.values(s.questionDrafts[key] || {})
    .filter(entry => entry.editing || entry.candidate !== undefined)
    .map(entry => ({ question: entry.question, text: entry.value ?? entry.candidate ?? '' }))
    .filter(entry => entry.text.trim() && locateDraftAnswer(answer, entry.question)?.answer !== entry.text.trim());
  const fillsBlock = pendingFills.length
    ? `\n\n【AI 自动填充的建议回答】（尚未写入我的草稿，请一并参考）\n${pendingFills.map(f => `问题：${f.question}\n回答：${f.text}`).join('\n')}`
    : '';
  const prompt = `【需求讨论 · ${step.title}】
引导问题：${step.question}
我的回答：${answer}${fillsBlock}

请严格按下面四行格式回复（不要 Markdown 标题、加粗、代码块、文件路径，不要空行，总长不超过 200 字）：
理解：一句话复述我的需求，不超过 40 字
缺口：我没想到的关键点，最多 3 条，用「；」分隔，每条不超过 25 字；没有写「无」
追问：必须由我确认、且尚未回答的问题，最多 2 个，用「；」分隔，每个不超过 30 字；不要重复「我的回答」里以「问题：/回答：」写出的问答，也不要与缺口重复；没有写「无」
候选：按追问顺序给快捷回答，每个追问 2~3 个选项，选项间用「/」，组间用「；」，每个不超过 12 字；没有追问写「无」
不要重复提问：凡是在「我的回答」或补充的建议回答里出现过的问题，都不要再问；宁可少问，也不要换个说法再问一遍。
不要分析代码实现，不要给方案，不要复述我的原话。`;
  return quickAsk(prompt, { guideKey: key, answer });
}

/** 针对某一条缺口/追问继续问 AI；不覆盖主回复，最多 MAX_FOLLOW_UPS 轮。 */
export async function askFollowUp(key, question) {
  const s = activeSession();
  if (!s) return false;
  const step = GUIDE_STEPS.find(x => x.key === key);
  const reply = s.replies?.[key];
  const item = String(question || '').trim();
  if (!step || !reply || !item) return false;
  const used = Array.isArray(reply.followUps) ? reply.followUps.length : 0;
  if (used >= MAX_FOLLOW_UPS) { showToast(`每一步最多自动填充 ${MAX_FOLLOW_UPS} 次`); return false; }
  const answer = String(s.guide?.[key] || reply.answer || '').trim();
  const prompt = `【需求讨论 · ${step.title} · 追问】
我在这一步的回答：${answer || '（未填写）'}
你之前指出的这一点：${item}

请只围绕这一点回答，最多两行、每行不超过 40 字；不要 Markdown 标题、加粗、代码块或文件路径，不要展开其它问题。`;
  return quickAsk(prompt, { guideKey: key, answer, fill: { kind: 'single', question: item } });
}

/** 按待确认项的顺序生成编号答案，只填入抽屉输入框，不写入回答草稿。 */
export async function askAutoFillAll(key, questions) {
  const s = activeSession();
  if (!s) return false;
  const step = GUIDE_STEPS.find(x => x.key === key);
  const reply = s.replies?.[key];
  const items = [...new Set((Array.isArray(questions) ? questions : [])
    .map(question => String(question || '').trim())
    .filter(Boolean))].slice(0, MAX_AUTO_FILLS);
  if (!step || !reply || !items.length) return false;
  const answer = String(s.guide?.[key] || reply.answer || '').trim();
  const list = items.map((question, i) => `${i + 1}. ${question}`).join('\n');
  const format = items.map((_, i) => `${i + 1}. 答案`).join('\n');
  const prompt = `【需求讨论 · ${step.title} · 一键 AI 自动填充】
我在这一步的回答：${answer || '（未填写）'}

请按下面的问题顺序逐条给出简短、具体的建议答案。只输出编号列表，编号不可变，不要 Markdown 标题、解释或文件路径；无法判断时写「待补充」。
${list}

输出格式：
${format}`;
  return quickAsk(prompt, { guideKey: key, answer, fill: { kind: 'batch', questions: items } });
}

/** 草稿为空或没有待确认项时，让 AI 结合讨论上下文直接给出这一步的回答内容并写入草稿。 */
export async function askGuideDraft(key) {
  const s = activeSession();
  if (!s) return false;
  const step = GUIDE_STEPS.find(x => x.key === key);
  if (!step) return false;
  const answer = String(s.guide?.[key] || '').trim();
  const context = composeRequirementNotes(s);
  const prompt = `【需求讨论 · ${step.title} · AI 代填】
引导问题：${step.question}
我的草稿：${answer || '（空，请直接起草）'}${context ? `\n${context}` : ''}

请只输出这一步的回答内容：一段话写完（不要换行）、简短具体；不要 Markdown 标题、加粗、代码块或文件路径，不要复述引导问题，总长不超过 120 字；无法判断处写「待确认」。`;
  return quickAsk(prompt, { guideKey: key, answer, fill: { kind: 'draft' } });
}

/** 历史问题也可反复问答；新答案只进入候选，确认前不改草稿。 */
export async function askQuestionAgain(key, question) {
  const s = activeSession();
  const step = GUIDE_STEPS.find(x => x.key === key);
  const item = String(question || '').trim();
  if (!s || !step || !questionKey(item)) return false;
  const answer = String(s.guide?.[key] || '').trim();
  const current = questionDraft(key, item).value;
  const prompt = `【需求讨论 · ${step.title} · 重新问答】
当前需求上下文：${composeRequirementNotes(s)}
问题：${item}
已确认答案：${locateDraftAnswer(answer, item)?.answer || '（尚未确认）'}
当前编辑：${current || '（空）'}

请围绕这个问题重新给出具体、简短的建议答案，可修订原答案。只输出答案正文，不要标题、代码块或文件路径；不确定处明确写待确认。`;
  return quickAsk(prompt, { guideKey: key, answer, fill: { kind: 'question', question: item } });
}

export function saveQuestionEdit(key, question, value, owner, claudeId) {
  if (activeSession() !== owner || owner?.claudeId !== claudeId) return false;
  const candidate = questionDraft(key, question).candidate;
  if (!String(value || '').trim()) {
    discardQuestionDraft(key, question);
    if (candidate !== undefined) questionEntries(owner, key)[questionKey(question)].candidate = candidate;
    persistSessions();
    return false;
  }
  const saved = appendQuestionAnswerToGuide(key, question, value, { silent: true, owner, claudeId });
  if (saved && candidate !== undefined) questionEntries(owner, key)[questionKey(question)].candidate = candidate;
  persistSessions();
  return saved;
}

export function cancelQuestionEdit(key, question, owner, claudeId) {
  if (activeSession() !== owner || owner?.claudeId !== claudeId) return;
  const candidate = questionDraft(key, question).candidate;
  discardQuestionDraft(key, question);
  if (candidate !== undefined) questionEntries(owner, key)[questionKey(question)].candidate = candidate;
  persistSessions();
}

/** 基础回答只修改自由文本，不重复编辑结构化问答；所有自动保存绑定编辑时的会话。 */
export function saveGuideText(key, value, owner, claudeId) {
  const s = activeSession();
  if (!s || s !== owner || s.claudeId !== claudeId || !GUIDE_STEPS.some(step => step.key === key)) return false;
  const text = String(value || '').trim();
  if (!text) return false;
  s.guide[key] = replaceDraftFreeText(s.guide[key], text);
  persistSessions();
  return true;
}

export function focusQuestion(key, question) {
  const s = activeSession();
  const index = GUIDE_STEPS.findIndex(step => step.key === key);
  if (!s || index < 0 || !questionKey(question)) return;
  s.guideStep = index;
  S.wbNode = { sessionId: s.id, key, question: questionKey(question) };
  S.questionFocus = { sessionId: s.claudeId, key, question: questionKey(question), nonce: crypto.randomUUID() };
  persistSessions();
}

/** 只放弃 AI 建议，不清掉用户另外写下的手工编辑。 */
export function keepQuestionAnswer(key, question) {
  const s = activeSession();
  if (!s) return;
  const entry = questionEntries(s, key)[questionKey(question)];
  questionRevision(s, key, question, true);
  if (entry) {
    if (entry.value === entry.candidate) delete entry.value;
    delete entry.candidate;
    entry.editing = entry.value !== undefined;
  }
  persistSessions();
}

/** 把「AI 问题 + 用户现场写的回答」写入该步回答草稿。 */
export function appendQuestionAnswerToGuide(key, question, answer, { silent = false, owner = activeSession(), claudeId = owner?.claudeId } = {}) {
  const s = activeSession();
  if (!s || s !== owner || s.claudeId !== claudeId) return false;
  const step = GUIDE_STEPS.find(x => x.key === key);
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (!s || !step || !q || !a) return false;
  const res = upsertDraftAnswer(s.guide?.[key], q, a);
  if (!res.changed) {
    if (silent) discardQuestionDraft(key, q);
    else showToast('这条问答已经在回答草稿里');
    return silent;
  }
  s.guide[key] = res.text;
  discardQuestionDraft(key, q);
  persistSessions();
  if (!silent) showToast(res.replaced ? `已覆盖「${step.title}」里这条问答的回答` : `问答已追加到「${step.title}」的回答草稿`);
  return true;
}

/** 一键把多条「问题 + 回答」写入草稿：已有的覆盖，没有的追加，返回写入条数。 */
export function appendQuestionAnswersToGuide(key, entries) {
  const s = activeSession();
  const step = GUIDE_STEPS.find(x => x.key === key);
  if (!s || !step || !Array.isArray(entries)) return 0;
  let text = s.guide?.[key];
  let count = 0;
  for (const entry of entries) {
    const q = String(entry?.question || '').trim();
    const a = String(entry?.answer || '').trim();
    if (!q || !a) continue;
    const res = upsertDraftAnswer(text, q, a);
    if (!res.changed) continue;
    text = res.text;
    count += 1;
  }
  if (!count) return 0;
  s.guide[key] = text;
  for (const entry of entries) {
    const question = String(entry?.question || '').trim();
    if (question && locateDraftAnswer(text, question)?.answer === String(entry?.answer || '').trim()) discardQuestionDraft(key, question);
  }
  persistSessions();
  showToast(`已写入 ${count} 条问答到「${step.title}」的回答草稿`);
  return count;
}

export function ignoreFeedbackItem(key, text) {
  const reply = activeSession()?.replies?.[key];
  const item = String(text || '').trim();
  if (!reply || !item) return false;
  reply.ignored = Array.isArray(reply.ignored) ? reply.ignored : [];
  if (!reply.ignored.includes(item)) reply.ignored.push(item);
  persistSessions();
  return true;
}

export function restoreIgnoredFeedback(key) {
  const reply = activeSession()?.replies?.[key];
  if (!reply) return;
  reply.ignored = [];
  persistSessions();
}

/** 最近一次删除的问答节点，只保留一条，供提示条上的「撤销」恢复。 */
let removedQuestion = null;

/**
 * 删除一条问答节点：已确认的从该步回答里移除问答块；AI 新提出或仍在追问里的记为忽略；
 * 未确认的草稿与建议一并丢弃。提示条上提供撤销。
 */
export function removeQuestionNode(key, question, { owner = activeSession(), claudeId = owner?.claudeId } = {}) {
  const s = activeSession();
  const step = GUIDE_STEPS.find(x => x.key === key);
  const q = String(question || '').trim();
  const id = questionKey(q);
  if (!s || !step || !id || s !== owner || s.claudeId !== claudeId) return false;
  const entries = questionEntries(s, key);
  const reply = s.replies?.[key] || null;
  const pending = reply ? pendingFeedbackItems(parseFeedback(reply.text || '')) : [];
  const feedbackItem = pending.find(item => questionKey(item) === id) || '';
  const ignored = Array.isArray(reply?.ignored) ? reply.ignored : [];
  const located = locateDraftAnswer(s.guide?.[key], q);
  const entry = entries[id];
  if (!located && !entry && (!feedbackItem || ignored.includes(feedbackItem))) return false;
  const beforeText = String(s.guide?.[key] || '');
  const afterText = located ? removeDraftAnswer(beforeText, q).text : beforeText;
  removedQuestion = {
    sessionId: s.id, key, question: q, answer: located?.answer || '',
    entry: entry ? { ...entry } : null, feedbackItem,
    wasIgnored: !!feedbackItem && ignored.includes(feedbackItem),
    // 记住删除前后的原文：撤销时原样恢复，问答块回到原来的位置。
    beforeText, afterText,
  };
  if (located) s.guide[key] = afterText;
  delete entries[id];
  // 作废这条问题还在路上的 AI 结果，避免删除后又被迟到的建议填回来。
  questionRevision(s, key, q, true);
  if (feedbackItem && !removedQuestion.wasIgnored) {
    reply.ignored = [...ignored, feedbackItem];
  }
  persistSessions();
  showToast('已删除这条问答', 6000, { label: '撤销', run: () => undoRemoveQuestionNode() });
  return true;
}

/** 撤销最近一次删除：问答块、未确认的草稿与「忽略」标记一起恢复，并回到该节点。 */
export function undoRemoveQuestionNode() {
  const snap = removedQuestion;
  const s = activeSession();
  if (!snap || !s || snap.sessionId !== s.id) return false;
  const id = questionKey(snap.question);
  const current = String(s.guide?.[snap.key] || '');
  if (snap.answer && !locateDraftAnswer(current, snap.question)) {
    // 这一步的回答在删除后没再变过：整体还原；变过（比如改了基础回答）则只把问答块补回去。
    s.guide[snap.key] = current === snap.afterText ? snap.beforeText
      : upsertDraftAnswer(current, snap.question, snap.answer).text;
  }
  if (snap.entry) questionEntries(s, snap.key)[id] = { ...snap.entry };
  const reply = s.replies?.[snap.key];
  if (reply && !snap.wasIgnored && Array.isArray(reply.ignored)) {
    reply.ignored = reply.ignored.filter(item => item !== snap.feedbackItem);
  }
  removedQuestion = null;
  selectWorkbenchNode(snap.key, snap.question);
  persistSessions();
  return true;
}

/** 工作台选中一个节点：question 为问答条目的原文（内部归一化为 questionKey），null 表示基础回答。 */
export function selectWorkbenchNode(key, question = null) {
  const s = activeSession();
  const index = GUIDE_STEPS.findIndex(step => step.key === key);
  if (!s || index < 0 || (question !== null && !questionKey(question))) return false;
  s.guideStep = index;
  S.wbNode = { sessionId: s.id, key, question: question === null ? null : questionKey(question) };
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

/** 新增字段（默认可空） */
export function addDbField(tableId, partial = {}) {
  const s = activeSession();
  return mutateDbDesign(s, c => {
    const t = tableOf(c, tableId);
    if (!t) return;
    const f = makeField({ ...partial, name: partial.name || nextId('field_', t.fields.map(x => x.name)) });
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
  if (!s) return;
  if (!text) { showToast('请输入调整指令', 2200); return; }
  if (!s.stages?.dbDesign?.data) { showToast('请先生成表设计', 2200); return; }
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
/** ER 布局静默持久化（拖动 / 缩放节点时自动保存，不弹 toast；FR-28） */
export function saveLayoutQuiet(map, key = layoutKey()) {
  S.layouts[key] = plain(map);
  S.layoutDirty = false;
  api.saveLayouts(plain(S.layouts)).catch(() => {});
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
