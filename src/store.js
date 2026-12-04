import { reactive, computed } from 'vue';
import { seq } from './chain.js';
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
  canonicalizeSessions,
} from './session-key.js';
import { rewriteDraftAnswer, parseNumberedAnswers, mergeAutoFillRecords, locateDraftAnswer } from './feedback.js';

const api = window.api;

/** 响应式 Proxy 不能过 IPC（structured clone 会抛 "An object could not be cloned"），统一转纯对象 */
const plain = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

export const S = reactive({
  ready: false,
  claudeOk: false,
  claudeVersion: '',
  config: { root: '', frontend: '', backend: '' },
  configOpen: false,
  sessions: [],             // 需求工作流列表：{ id, isRequirement, name, notes, projectRoot, claudeId, stage, stages, status, runningStage, claudeError }
  activeId: null,
  sessionSeq: 0,
  analyzing: false,
  dataRev: 0,               // 每次阶段产物更新 +1：驱动图重建
  currentFn: 'all',         // apiFlow 阶段的当前接口页签
  feedbackKey: null,        // 右侧 AI 回复抽屉当前展示的引导步骤 key（null = 关闭）
  sidebarOpen: true,        // 左栏需求列表（抽屉式，可收起）
  terminalOpen: false,      // 底部终端抽屉是否展开（默认折叠，由用户手动打开）
  terminalHeight: 300,      // 终端抽屉高度（px）
  terminalFocusNonce: 0,
  terminal: { alive: false, error: '' },
  contextUsage: null,       // 当前终端会话的上下文用量（token）：{ contextTokens, inputTokens, cacheReadTokens, cacheCreationTokens, outputTokens, model, sessionId }
  layouts: {},              // "<claudeId>|bizFlow" 或 "<claudeId>|apiFlow|<fn>" -> { nodeName: {x,y} }
  layoutDirty: false,
  layoutHasSaved: false,
  toast: ''
});

export const activeSession = () => S.sessions.find(s => s.id === S.activeId) || null;
export const currentStage = () => activeSession()?.stage || 'discuss';
export const currentBizFlow = () => activeSession()?.stages?.bizFlow?.data || null;
export const currentApiFlow = () => activeSession()?.stages?.apiFlow?.data || null;
export const currentFunctions = () => currentApiFlow()?.functions || [];
export const currentTasks = () => activeSession()?.stages?.tasks?.data || null;
export const currentImplement = () => activeSession()?.stages?.implement?.data || null;
export const setTerminalState = (state) => { Object.assign(S.terminal, state); };

/** 终端切到另一个会话时，用量条跟随重置（新会话的回填值由 terminal:usage 事件带过来）。 */
export function setContextUsage(usage) { S.contextUsage = usage || null; }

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
    root: S.config.root, stage, guideKey, accepted: false, sent: false
  };
  pendingRequests.set(op.requestId, op);
  s.status = 'running'; s.runningStage = stage;
  s.runningRequestId = op.requestId; s.runningGuideKey = guideKey;
  s.claudeError = '';
  S.analyzing = true;
  persistSessions();
  return op;
}

function acceptRequest(op) {
  if (!ownsRequest(op) || op.accepted) return;
  op.accepted = true;
}

function endRequest(op, { error = '', canceled = false } = {}) {
  if (!ownsRequest(op)) return;
  const s = op.session;
  pendingRequests.delete(op.requestId);
  op.finished = true; op.canceled = canceled; op.ok = !error && !canceled;
  s.runningRequestId = null; s.runningGuideKey = null; s.runningStage = null;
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
  api.onTerminalEvent(event => {
    if (!event) return;
    const s = S.sessions.find(x => x.claudeId && x.claudeId === event.sessionId);
    const op = pendingRequests.get(event.requestId);
    if (!s || !ownsRequest(op) || op.session !== s) return;
    const active = s.id === S.activeId;
    if (event.type === 'usage') {
      // 用量只跟随终端正在跑的会话，与请求跟踪无关；切换需求后迟到的旧事件不覆盖新会话的用量。
      if (activeSession()?.claudeId === event.sessionId) S.contextUsage = event.usage || null;
      return;
    }
    if (event.type === 'hint') { if (active) showToast(event.text, 9000); return; }
    if (event.type !== (op.stage === 'discuss' ? 'discussion' : 'analysis')) return;
    if (event.type === 'analysis' && event.stage !== op.stage) return;
    if (event.canceled) { endRequest(op, { canceled: true }); return; }
    if (!event.ok) { failRequest(op, event.error || '本次请求执行失败，请重试'); return; }

    if (event.type === 'discussion') {
      const text = String(event.text || '').trim();
      if (!text) { failRequest(op, '本轮讨论未收到文字回复，请重试'); return; }
      acceptRequest(op);
      const fill = op.fill;
      if (op.guideKey) {
        s.replies ||= {};
        const now = new Date().toISOString();
        const reply = s.replies[op.guideKey];
        if (!fill) {
          // 重新提交主回复时，上一轮的填充记录和忽略项一并清空。
          s.replies[op.guideKey] = {
            text, answer: op.answer || '', updatedAt: now, followUps: [], autoFills: [], ignored: [],
          };
          if (active) S.feedbackKey = op.guideKey;
        } else if (fill.kind === 'batch') {
          const answers = reply ? parseNumberedAnswers(text, fill.questions) : [];
          if (!answers.length) { failRequest(op, 'AI 没有返回可用的填充内容，请重试'); return; }
          reply.autoFills = upsertAutoFillRecords(reply.autoFills, answers, now);
        } else if (fill.kind === 'draft') {
          // AI 代填草稿：与批量填充落稿格式一致（「问题：引导问题\n回答：内容」问答块），
          // 已有同题块则覆盖回答。问答块进了草稿，「问 AI」即可直接使用这些内容。
          // 回答压成单行：问答块以行定界，多行回答覆盖时会残留旧行。
          const step = GUIDE_STEPS.find(x => x.key === op.guideKey);
          const q = String(step?.question || op.guideKey).trim();
          const oneLine = String(text || '').replace(/\s*\n+\s*/g, ' ').trim();
          const cur = String(s.guide[op.guideKey] || '').trim();
          const replaced = rewriteDraftAnswer(cur, q, oneLine);
          s.guide[op.guideKey] = replaced
            ? replaced.text
            : (cur ? `${cur}\n\n问题：${q}\n回答：${oneLine}` : `问题：${q}\n回答：${oneLine}`);
          persistSessions();
        } else if (reply) {
          const records = Array.isArray(reply.followUps) ? reply.followUps : [];
          reply.followUps = [...records, { question: fill.question, text, updatedAt: now }].slice(-MAX_FOLLOW_UPS);
        }
      }
      endRequest(op);
      if (active) showToast(fill ? '✓ AI 已自动填充到输入框' : '✓ AI 回复已回填到对应问题');
      return;
    }

    const stage = op.stage;
    if (!event.data) { failRequest(op, '未收到有效的阶段结果，请重试'); return; }
    acceptRequest(op);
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
      s.stages[stage] = { data: event.data, confirmed: false, updatedAt: new Date().toISOString() };
      const idx = WORKFLOW_STAGES.indexOf(stage);
      for (let i = idx + 1; i < WORKFLOW_STAGES.length; i++) {
        if (s.stages[WORKFLOW_STAGES[i]]) s.stages[WORKFLOW_STAGES[i]].confirmed = false;
      }
      S.dataRev += 1;
      endRequest(op);
      if (active) {
        if (stage === 'apiFlow') S.currentFn = 'all';
        showToast(`✓ ${STAGE_LABELS[stage] || stage}已生成`);
      }
    }
  });
}

let toastT = null;
export function showToast(msg, ms = 2600) {
  S.toast = msg;
  clearTimeout(toastT);
  toastT = setTimeout(() => { S.toast = ''; }, ms);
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
    replies: s.replies || {},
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
function ensureSessionUuid(s) {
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
    guideStep: 0,
    openQuestions: [],
    status: 'idle',
    runningStage: null,
    runningRequestId: null,
    runningGuideKey: null,
  };
  S.sessions.unshift(s);
  S.activeId = s.id;
  S.currentFn = 'all';
  S.feedbackKey = null;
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
    S.feedbackKey = null;
    S.analyzing = next?.status === 'running';
    if (!next) void api.terminalStop();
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
  S.feedbackKey = null;
  S.analyzing = s.status === 'running';
  S.layoutDirty = false;
  S.layoutHasSaved = !!S.layouts[layoutKey()];
  persistSessions(true);
}

/* ---------------- 阶段流转与确认 ---------------- */
export function setStage(stage) {
  const s = activeSession();
  if (!s || !ENABLED_STAGES.includes(stage)) return;
  s.stage = stage;
  S.currentFn = 'all';
  S.layoutDirty = false;
  S.layoutHasSaved = !!S.layouts[layoutKey()];
  persistSessions();
}

export function backToDiscussion() {
  const s = activeSession();
  if (!s) return;
  s.stage = 'discuss';
  S.terminalFocusNonce += 1;
  persistSessions();
  showToast('已回到需求讨论，可继续补充或修改');
}

export async function confirmAndAdvance(stage) {
  const s = activeSession();
  if (!s || !s.stages?.[stage]?.data) return;
  s.stages[stage].confirmed = true;
  const nextMap = { bizFlow: 'apiFlow', apiFlow: 'tasks', tasks: 'implement' };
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
  const labels = { goal: '需求目标', flow: '主流程场景', exceptions: '异常与边界', data: '数据与接口', nonfunc: '非功能约束' };
  const g = s.guide || {};
  const p = s.profile || {};
  for (const k of ['goal', 'flow', 'exceptions', 'data', 'nonfunc']) {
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

export async function runStage(targetStage = currentStage()) {
  const s = activeSession();
  if (!s) return;
  if (targetStage === 'discuss') { backToDiscussion(); return; }
  if (targetStage !== 'digest' && !ENABLED_STAGES.includes(targetStage)) {
    showToast('该阶段暂未开放'); return;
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
      }
    }));
    if (!ownsRequest(op)) return;
    if (!canSendRequest(op)) { abortSessionRequest(s); return; }
    if (!result?.ok) failRequest(op, result?.error || `无法启动${STAGE_LABELS[targetStage] || '阶段'}执行`);
    else acceptRequest(op);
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
  s.replies = {};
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
  s.claudeError = '';
  S.currentFn = 'all';
  S.feedbackKey = null;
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
    acceptRequest(op);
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
  const reply = s.replies?.[key];
  const pendingFills = reply
    ? mergeAutoFillRecords(reply).filter(f => locateDraftAnswer(answer, f.question)?.answer !== f.text)
    : [];
  const fillsBlock = pendingFills.length
    ? `\n\n【AI 自动填充的建议回答】（尚未写入我的草稿，请一并参考）\n${pendingFills.map(f => `问题：${f.question}\n回答：${f.text}`).join('\n')}`
    : '';
  const prompt = `【需求讨论 · ${step.title}】
引导问题：${step.question}
我的回答：${answer}${fillsBlock}

请严格按下面三行格式回复（不要 Markdown 标题、加粗、代码块、文件路径，不要空行，总长不超过 150 字）：
理解：一句话复述我的需求，不超过 40 字
缺口：我没想到的关键点，最多 3 条，用「；」分隔，每条不超过 25 字；没有写「无」
追问：必须由我确认的问题，最多 2 个，用「；」分隔，每个不超过 30 字；没有写「无」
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
  if (S.analyzing) return false;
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
  if (S.analyzing) { showToast('正在等待当前 AI 请求完成'); return false; }
  const answer = String(s.guide?.[key] || '').trim();
  const context = composeRequirementNotes(s);
  const prompt = `【需求讨论 · ${step.title} · AI 代填】
引导问题：${step.question}
我的草稿：${answer || '（空，请直接起草）'}${context ? `\n${context}` : ''}

请只输出这一步的回答内容：一段话写完（不要换行）、简短具体；不要 Markdown 标题、加粗、代码块或文件路径，不要复述引导问题，总长不超过 120 字；无法判断处写「待确认」。`;
  return quickAsk(prompt, { guideKey: key, answer, fill: { kind: 'draft' } });
}

/** 把「AI 问题 + 用户现场写的回答」成段追加进该步回答草稿。 */
export function appendQuestionAnswerToGuide(key, question, answer) {
  const s = activeSession();
  const step = GUIDE_STEPS.find(x => x.key === key);
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (!s || !step || !q || !a) return false;
  const cur = String(s.guide?.[key] || '').trim();
  const replaced = rewriteDraftAnswer(cur, q, a);
  if (replaced) {
    if (replaced.previous === a) { showToast('这条问答已经在回答草稿里'); return false; }
    s.guide[key] = replaced.text;
    persistSessions();
    showToast(`已覆盖「${step.title}」里这条问答的回答`);
    return true;
  }
  const block = `问题：${q}\n回答：${a}`;
  s.guide[key] = cur ? `${cur}\n\n${block}` : block;
  persistSessions();
  showToast(`问答已追加到「${step.title}」的回答草稿`);
  return true;
}

/** 一键把多条「问题 + 回答」写入草稿：已有的覆盖，没有的追加，返回写入条数。 */
export function appendQuestionAnswersToGuide(key, entries) {
  const s = activeSession();
  const step = GUIDE_STEPS.find(x => x.key === key);
  if (!s || !step || !Array.isArray(entries)) return 0;
  let text = String(s.guide?.[key] || '').trim();
  let count = 0;
  for (const entry of entries) {
    const q = String(entry?.question || '').trim();
    const a = String(entry?.answer || '').trim();
    if (!q || !a) continue;
    const replaced = rewriteDraftAnswer(text, q, a);
    if (replaced) {
      if (replaced.previous === a) continue;
      text = replaced.text;
      count += 1;
    } else {
      const block = `问题：${q}\n回答：${a}`;
      text = text ? `${text}\n\n${block}` : block;
      count += 1;
    }
  }
  if (!count) return 0;
  s.guide[key] = text;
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

function advanceGuideStep(s, fromKey) {
  if (!s?.guide) return;
  const idx = GUIDE_STEPS.findIndex(x => x.key === fromKey);
  if (idx < 0) return;
  // 提交最后一步后停留在本步；画像提炼由独立按钮触发。
  const order = [...GUIDE_STEPS.keys()].slice(idx + 1);
  s.guideStep = order.find(i => !String(s.guide[GUIDE_STEPS[i].key] || '').trim()) ?? GUIDE_STEPS.length - 1;
  persistSessions();
}

export function nextGuideStep(fromKey) { advanceGuideStep(activeSession(), fromKey); }

export function gotoGuideStep(i) {
  const s = activeSession();
  if (!s) return;
  s.guideStep = Math.max(0, Math.min(GUIDE_STEPS.length - 1, i));
  persistSessions();
}

export function openFeedback(key) {
  if (!activeSession()?.replies?.[key]) return false;
  if (!GUIDE_STEPS.some(x => x.key === key)) return false;
  // 开合切换：同一条再点一次就收回
  if (S.feedbackKey === key) {
    S.feedbackKey = null;
    return false;
  }
  S.feedbackKey = key;
  return true;
}

export function closeFeedback() { S.feedbackKey = null; }

/* ---------------- 布局 ---------------- */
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
export { seq };
