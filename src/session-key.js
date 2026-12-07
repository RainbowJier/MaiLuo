import { questionKey, mergeAutoFillRecords, locateDraftAnswer } from './feedback.js';

/** 需求工作流会话模型与载入归一（纯函数，与 Vue 无关，可单测）。 */

export const WORKFLOW_STAGES = ['discuss', 'dbDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement'];

/**
 * 当前开放的流水线阶段（UI 可进入/可执行）。
 * v1.0 只聚焦「需求讨论」；v1.2 开放第二个 Tab「数据库表设计」（dbDesign）。
 * 引擎与数据模型仍保留全部阶段，收口在这里即可整体放开。
 */
export const ENABLED_STAGES = ['discuss', 'dbDesign'];

export const STAGE_LABELS = {
  discuss:   '需求讨论',
  dbDesign:  '数据库表设计',
  digest:    '提炼画像',
  bizFlow:   '业务流程',
  apiFlow:   '接口流程图',
  tasks:     '拆分任务',
  implement: '功能实现',
};

export function createEmptyStages() {
  return {
    dbDesign:  { data: null, confirmed: false, updatedAt: null },
    bizFlow:   { data: null, confirmed: false, updatedAt: null },
    apiFlow:   { data: null, confirmed: false, updatedAt: null },
    tasks:     { data: null, confirmed: false, updatedAt: null },
    implement: { data: null, confirmed: false, updatedAt: null },
  };
}

/** 需求画像：讨论阶段的结构化沉淀，自动附加到后续各阶段提示词 */
export function createEmptyProfile() {
  return { goal: '', background: '', scope: '', constraints: '', acceptance: [] };
}

export function normalizeProfile(raw) {
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    goal: String(p.goal || ''),
    background: String(p.background || ''),
    scope: String(p.scope || ''),
    constraints: String(p.constraints || ''),
    acceptance: Array.isArray(p.acceptance) ? p.acceptance.map(x => String(x ?? '')).filter(x => x.trim()) : [],
  };
}

/** 引导式访谈步骤：MaiLuo 一步一步向用户提问，把答案整理后发给 agent 讨论 */
export const GUIDE_STEPS = [
  { key: 'goal',       title: '需求目标',   question: '这个需求要解决什么问题？希望达成什么效果？',
    placeholder: '例如：支持用户下单时叠加使用优惠券，并在库存不足时给出替代建议' },
  { key: 'flow',       title: '主流程场景', question: '正常情况下，业务从头到尾怎么走？按步骤描述。',
    placeholder: '例如：选商品 → 领券 → 提交订单（自动选最优券组合）→ 扣库存 → 支付 → 生成订单' },
  { key: 'exceptions', title: '异常与边界', question: '哪些情况会失败或需要特殊处理？',
    placeholder: '例如：库存不足、优惠券过期/不可叠加、并发下单超卖、支付超时回补库存' },
  { key: 'nonfunc',    title: '非功能约束', question: '有性能、安全、兼容性、合规等方面的要求吗？',
    placeholder: '例如：下单接口 P95 < 300ms；优惠计算需审计日志；兼容现有 Vue2 页面' },
];

export function createEmptyGuide() {
  const g = {};
  for (const s of GUIDE_STEPS) g[s.key] = '';
  return g;
}

/**
 * 需求讨论是否已完成：全部引导步骤都有非空草稿答案。
 * v1.2 起是「数据库表设计」的前置门禁（见 REQUIREMENTS.md FR-4a）；纯函数，供 store 与 UI 共用。
 */
export function isDiscussionComplete(session) {
  const g = session?.guide && typeof session.guide === 'object' ? session.guide : null;
  if (!g) return false;
  return GUIDE_STEPS.every(st => String(g[st.key] || '').trim().length > 0);
}

export function normalizeGuide(raw) {
  const g = createEmptyGuide();
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const k of Object.keys(g)) g[k] = String(src[k] || '');
  return g;
}

/** 每一步最多允许的追问轮数：追问只补充细节，不把一步变成无限对话。 */
export const MAX_FOLLOW_UPS = 2;

/** 一键 AI 自动填充一次最多处理的待确认项，同时也是持久化上限。 */
export const MAX_AUTO_FILLS = 10;

function normalizeFillRecords(rows, limit) {
  return (Array.isArray(rows) ? rows : [])
    .filter(f => f && typeof f === 'object' && typeof f.text === 'string' && f.text.trim())
    .slice(-limit)
    .map(f => ({
      question: String(f.question || '').trim(),
      text: f.text.trim(),
      updatedAt: typeof f.updatedAt === 'string' ? f.updatedAt : null,
    }));
}

/** 批量填充时原位替换同题的首条记录，新题追加；由调用方一次写回。 */
export function upsertAutoFillRecords(records, answers, updatedAt) {
  const next = Array.isArray(records) ? [...records] : [];
  const indexes = new Map();
  next.forEach(({ question }, index) => {
    if (!indexes.has(question)) indexes.set(question, index);
  });
  for (const { question, text } of answers) {
    const index = indexes.get(question) ?? next.length;
    next[index] = { question, text, updatedAt };
    indexes.set(question, index);
  }
  return next.slice(-MAX_AUTO_FILLS);
}

export function normalizeReplies(raw) {
  const replies = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return replies;
  for (const { key } of GUIDE_STEPS) {
    const reply = raw[key];
    if (!reply || typeof reply !== 'object' || typeof reply.text !== 'string' || !reply.text.trim()) continue;
    const ignored = [...new Set((Array.isArray(reply.ignored) ? reply.ignored : [])
      .map(x => String(x ?? '').trim()).filter(Boolean))];
    replies[key] = {
      text: reply.text.trim(), answer: String(reply.answer || ''),
      updatedAt: typeof reply.updatedAt === 'string' ? reply.updatedAt : null,
      followUps: normalizeFillRecords(reply.followUps, MAX_FOLLOW_UPS),
      autoFills: normalizeFillRecords(reply.autoFills, MAX_AUTO_FILLS),
      ignored,
    };
  }
  return replies;
}

/** 逐题编辑与候选独立于主 AI 回复保存；旧填充记录只在首次迁移时导入。 */
export function normalizeQuestionDrafts(raw, guide = {}, replies = {}) {
  const result = {};
  const hasStored = raw && typeof raw === 'object' && !Array.isArray(raw);
  for (const { key } of GUIDE_STEPS) {
    const rows = hasStored && raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key])
      ? Object.values(raw[key]) : [];
    const entries = {};
    for (const row of rows) {
      if (!row || typeof row !== 'object' || typeof row.question !== 'string') continue;
      const id = questionKey(row.question);
      if (!id) continue;
      const entry = { question: row.question.trim(), editing: !!row.editing };
      if (typeof row.value === 'string') entry.value = row.value;
      if (typeof row.candidate === 'string') entry.candidate = row.candidate;
      entries[id] = entry;
    }
    if (!hasStored) {
      for (const fill of mergeAutoFillRecords(replies[key])) {
        if (locateDraftAnswer(guide[key], fill.question)?.answer === fill.text) continue;
        entries[questionKey(fill.question)] = { question: fill.question, value: fill.text, candidate: fill.text, editing: true };
      }
    }
    if (Object.keys(entries).length) result[key] = entries;
  }
  return result;
}

const LEGACY_GUIDE_KEYS = ['goal', 'background', 'roles', 'flow', 'exceptions', 'data', 'nonfunc'];

function appendNote(notes, label, text) {
  const entry = `【历史${label}】\n${text}`;
  if (!text.trim() || notes.includes(entry)) return notes;
  return notes ? `${notes}\n\n${entry}` : entry;
}

function migrateRemovedGuideSteps(raw) {
  const source = raw.guide && typeof raw.guide === 'object' && !Array.isArray(raw.guide) ? raw.guide : {};
  const removedStepsExist = Object.hasOwn(source, 'background') || Object.hasOwn(source, 'roles');
  // v1.2 起删除「数据与接口」步骤：已有内容迁移到需求备注，不随归一化丢失。
  const dataStepExists = Object.hasOwn(source, 'data');
  const guide = normalizeGuide(source);
  const profile = normalizeProfile(raw.profile);
  let notes = String(raw.notes || '');
  let guideStep = normalizeGuideStep(raw.guideStep);

  if (removedStepsExist) {
    const background = String(source.background || '').trim();
    const backgroundNote = `访谈补充：${background}`;
    if (background && !profile.background.trim()) profile.background = background;
    else if (background && !profile.background.includes(backgroundNote))
      profile.background = `${profile.background.trim()}\n\n${backgroundNote}`;

    const roles = String(source.roles || '').trim();
    notes = appendNote(notes, '角色与职责回答', roles);

    for (const [key, label] of [['background', '业务背景'], ['roles', '角色与职责']]) {
      const reply = raw.replies?.[key];
      if (typeof reply?.text === 'string') notes = appendNote(notes, `${label}的 AI 回复`, reply.text.trim());
      for (const fill of [...(reply?.followUps || []), ...(reply?.autoFills || [])]) {
        if (fill?.question && fill?.text)
          notes = appendNote(notes, `${label}补充问答`, `问题：${fill.question}\n回答：${fill.text}`);
      }
    }

    const legacyIndex = Math.max(0, Math.min(LEGACY_GUIDE_KEYS.length - 1, Number(raw.guideStep) || 0));
    const nextKey = LEGACY_GUIDE_KEYS.slice(legacyIndex).find(key => GUIDE_STEPS.some(step => step.key === key));
    guideStep = Math.max(0, GUIDE_STEPS.findIndex(step => step.key === (nextKey || GUIDE_STEPS.at(-1).key)));
  }

  if (dataStepExists) {
    const data = String(source.data || '').trim();
    notes = appendNote(notes, '数据与接口回答', data);
    const reply = raw.replies?.data;
    if (typeof reply?.text === 'string') notes = appendNote(notes, '数据与接口的 AI 回复', reply.text.trim());
    for (const fill of [...(reply?.followUps || []), ...(reply?.autoFills || [])]) {
      if (fill?.question && fill?.text)
        notes = appendNote(notes, '数据与接口补充问答', `问题：${fill.question}\n回答：${fill.text}`);
    }
    // 原索引 3（数据与接口）与 4（非功能约束）都收敛到最后一步；normalizeGuideStep 负责夹取。
  }

  return { guide, profile, notes, guideStep };
}

export function normalizeGuideStep(raw) {
  const n = Number(raw);
  return Number.isInteger(n) ? Math.max(0, Math.min(GUIDE_STEPS.length - 1, n)) : 0;
}

function normalizeStageSlot(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const data = s.data && typeof s.data === 'object' ? s.data : null;
  return {
    data,
    confirmed: !!(data && s.confirmed),
    updatedAt: s.updatedAt || null,
  };
}

export function normalizeStages(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    dbDesign:  normalizeStageSlot(src.dbDesign),
    bizFlow:   normalizeStageSlot(src.bizFlow),
    apiFlow:   normalizeStageSlot(src.apiFlow),
    tasks:     normalizeStageSlot(src.tasks),
    implement: normalizeStageSlot(src.implement),
  };
}

function mergeTwo(a, b) {
  const score = s => WORKFLOW_STAGES.reduce(
    (n, k) => n + (s.stages?.[k]?.data ? 2 : 0) + (s.stages?.[k]?.confirmed ? 1 : 0),
    0
  );
  const primary = score(b) > score(a) ? b : a;
  return {
    ...primary,
    id: a.id,
    name: primary.name || a.name,
    projectRoot: a.projectRoot || primary.projectRoot,
    claudeId: primary.claudeId || a.claudeId || null,
    status: primary.status === 'running' ? 'idle' : (primary.status || 'idle'),
  };
}

/**
 * 载入时归一：丢弃旧版仅绑定 Vue 组件的历史会话，按 claudeId（或 id）去重，
 * 确保阶段结构完整且不把上次残留的 running 状态带进新会话。
 */
export function canonicalizeSessions(list, { root = '', activeId = null } = {}) {
  const slots = new Map();
  const order = [];
  const remap = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue;
    const isReq = !!(raw.isRequirement || raw.stages || WORKFLOW_STAGES.includes(raw.stage));
    if (!isReq) continue;
    const projectRoot = raw.projectRoot || root || '';
    // 未开放的阶段一律收敛回需求讨论（历史数据保留在 stages 槽位里，不删）
    const stage = ENABLED_STAGES.includes(raw.stage) ? raw.stage : 'discuss';
    const stages = normalizeStages(raw.stages);
    const key = raw.claudeId ? `cid:${raw.claudeId}` : `id:${raw.id}`;
    const migratedDiscussion = migrateRemovedGuideSteps(raw);
    const session = {
      id: raw.id,
      isRequirement: true,
      name: String(raw.name || '未命名需求').trim() || '未命名需求',
      notes: migratedDiscussion.notes,
      projectRoot,
      frontend: String(raw.frontend || ''),
      backend: String(raw.backend || ''),
      claudeId: raw.claudeId || null,
      claudeError: String(raw.claudeError || ''),
      stage,
      stages,
      profile: migratedDiscussion.profile,
      guide: migratedDiscussion.guide,
      guideTextDrafts: Object.fromEntries(GUIDE_STEPS.filter(step => typeof raw.guideTextDrafts?.[step.key] === 'string')
        .map(step => [step.key, raw.guideTextDrafts[step.key]])),
      replies: normalizeReplies(raw.replies),
      questionDrafts: normalizeQuestionDrafts(raw.questionDrafts, migratedDiscussion.guide, normalizeReplies(raw.replies)),
      guideStep: migratedDiscussion.guideStep,
      openQuestions: (Array.isArray(raw.openQuestions) ? raw.openQuestions : []).map(String).filter(Boolean),
      status: raw.status === 'running' ? 'idle' : (raw.status || 'idle'),
      runningStage: null,
    };
    const seen = slots.get(key);
    if (!seen) {
      slots.set(key, { index: order.length, session });
      order.push(session);
      remap.set(session.id, session.id);
    } else {
      const merged = mergeTwo(seen.session, session);
      seen.session = merged;
      order[seen.index] = merged;
      remap.set(session.id, merged.id);
    }
  }
  const valid = new Set(order.map(s => s.id));
  const target = activeId != null ? remap.get(activeId) ?? activeId : null;
  return {
    sessions: order,
    activeId: target != null && valid.has(target) ? target : order[0]?.id ?? null,
  };
}
