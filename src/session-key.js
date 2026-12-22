import { normalizeDraft, draftText } from './draft.js';
import { loadDiscussion } from './discussion.js';

/** 需求工作流会话模型与载入归一（纯函数，与 Vue 无关，可单测）。 */

export const WORKFLOW_STAGES = ['discuss', 'dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement'];

/** 业务流程和接口流程图仍作为历史产物保留。 */
export const ENABLED_STAGES = ['discuss', 'dbDesign', 'codeDesign', 'tasks', 'implement'];

export const STAGE_LABELS = {
  discuss:   '需求讨论',
  dbDesign:  '数据库表设计',
  codeDesign: '功能代码设计',
  digest:    '提炼画像',
  bizFlow:   '业务流程',
  apiFlow:   '接口流程图',
  tasks:     '拆分任务',
  implement: '功能实现',
};

export function createEmptyStages() {
  return {
    dbDesign:  { data: null, confirmed: false, updatedAt: null },
    codeDesign: { data: null, confirmed: false, updatedAt: null },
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

/** 需求讨论的四个步骤：每一步是一份需求草稿（见 draft.js），question 是这一步要回答的问题。 */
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
export const GUIDE_KEYS = GUIDE_STEPS.map(step => step.key);

export function createEmptyGuide() {
  const g = {};
  for (const s of GUIDE_STEPS) g[s.key] = '';
  return g;
}

/** v1.3 使用当前文档的确认状态。未迁移的旧调用仍按原有草稿判断。 */
export function isDiscussionComplete(session) {
  const d = session?.discussion;
  if (d && (d.version || d.document || d.messages?.length || d.edit != null)) {
    return !!d.document.trim() && d.confirmed === true && d.edit == null && !d.retry &&
      !d.decisions.some(item => item.status === 'open' || item.conflict) && session.runningStage !== 'discuss';
  }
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

const MAX_STAGE_HISTORY = 10;

function isPlainObj(v) {
  return !!(v && typeof v === 'object' && !Array.isArray(v));
}

function sanitizeLineage(raw) {
  if (!isPlainObj(raw) || !isPlainObj(raw.upstream)) return null;
  const upstream = {};
  for (const [k, v] of Object.entries(raw.upstream)) {
    if (isPlainObj(v)) upstream[k] = { ...v };
  }
  return { ...raw, upstream };
}

function normalizeStageSlot(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const data = s.data && typeof s.data === 'object' ? s.data : null;
  const slot = {
    data,
    confirmed: !!(data && s.confirmed),
    updatedAt: s.updatedAt || null,
  };
  if (typeof s.edit === 'string') slot.edit = s.edit;
  if (data) {
    if (Array.isArray(s.history)) {
      const history = [];
      for (const item of s.history) {
        if (!isPlainObj(item) || !isPlainObj(item.data)) continue;
        const ver = Number(item.version);
        const entry = {
          version: Number.isFinite(ver) && ver > 0 ? ver : (history.length + 1),
          at: item.at ? String(item.at) : null,
          source: typeof item.source === 'string' && item.source.trim() ? item.source.trim() : 'ai',
          data: item.data,
        };
        const lin = sanitizeLineage(item.lineage);
        if (lin) entry.lineage = lin;
        history.push(entry);
        if (history.length >= MAX_STAGE_HISTORY) break;
      }
      slot.history = history;
    }
    const lineage = sanitizeLineage(s.lineage);
    if (lineage) slot.lineage = lineage;
    if (typeof s.manual === 'boolean') slot.manual = s.manual;
    if (typeof s.source === 'string' && s.source.trim()) slot.source = s.source.trim();
    if (isPlainObj(s.reviewedAgainst)) slot.reviewedAgainst = s.reviewedAgainst;
    if (isPlainObj(s.changes) && isPlainObj(s.changes.summary)) {
      const sum = s.changes.summary;
      const count = Number(s.changes.count);
      const changes = {
        summary: {
          addedTables: Array.isArray(sum.addedTables) ? sum.addedTables.filter(x => typeof x === 'string') : [],
          removedTables: Array.isArray(sum.removedTables) ? sum.removedTables.filter(x => typeof x === 'string') : [],
          modifiedTables: Array.isArray(sum.modifiedTables)
            ? sum.modifiedTables.filter(isPlainObj).map(m => ({
              id: String(m.id || ''),
              addedFields: Array.isArray(m.addedFields) ? m.addedFields.filter(x => typeof x === 'string') : [],
              removedFields: Array.isArray(m.removedFields) ? m.removedFields.filter(x => typeof x === 'string') : [],
              modifiedFields: Array.isArray(m.modifiedFields)
                ? m.modifiedFields.filter(isPlainObj).map(f => ({
                  name: String(f.name || ''),
                  changes: Array.isArray(f.changes) ? f.changes.filter(x => typeof x === 'string') : [],
                })).filter(f => f.name)
                : [],
              ...(m.comment != null ? { comment: String(m.comment) } : {}),
            })).filter(m => m.id)
            : [],
          addedRelations: Array.isArray(sum.addedRelations) ? sum.addedRelations.filter(x => typeof x === 'string') : [],
          removedRelations: Array.isArray(sum.removedRelations) ? sum.removedRelations.filter(x => typeof x === 'string') : [],
        },
        count: Number.isFinite(count) && count >= 0 ? count : 0,
      };
      if (isPlainObj(s.changes.baseline) && Array.isArray(s.changes.baseline.tables)) {
        changes.baseline = s.changes.baseline;
      }
      slot.changes = changes;
    }
    if (isPlainObj(s.openQuestionDrafts)) {
      const drafts = {};
      for (const [q, entry] of Object.entries(s.openQuestionDrafts)) {
        const key = String(q || '').trim();
        if (!key || !isPlainObj(entry)) continue;
        const optionIndex = Number.isInteger(entry.optionIndex) && entry.optionIndex >= 0 ? entry.optionIndex : null;
        const optionLabel = optionIndex !== null && typeof entry.optionLabel === 'string' ? entry.optionLabel : '';
        const custom = optionIndex === null && typeof entry.custom === 'string' ? entry.custom : '';
        if (optionIndex === null && !custom.trim()) continue;
        drafts[key] = { optionIndex, optionLabel, custom };
      }
      if (Object.keys(drafts).length) slot.openQuestionDrafts = drafts;
    }
  }
  return slot;
}

export function normalizeStages(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    dbDesign:  normalizeStageSlot(src.dbDesign),
    codeDesign: normalizeStageSlot(src.codeDesign),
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
  // 重复记录可能分别持有较新的讨论和较完整的下游设计。
  const discussion = b.discussion.version > a.discussion.version ? b.discussion
    : a.discussion.version > b.discussion.version ? a.discussion : primary.discussion;
  const daemonRequirementId = primary.daemonRequirementId || a.daemonRequirementId || b.daemonRequirementId;
  return {
    ...primary,
    discussion,
    id: a.id,
    name: primary.name || a.name,
    projectRoot: a.projectRoot || primary.projectRoot,
    claudeId: primary.claudeId || a.claudeId || null,
    status: primary.status === 'running' ? 'idle' : (primary.status || 'idle'),
    ...(daemonRequirementId ? { daemonRequirementId } : {}),
  };
}

/**
 * 载入时归一：丢弃旧版仅绑定 Vue 组件的历史会话，按 claudeId（或 id）去重，
 * 确保阶段结构完整且不把上次残留的 running 状态带进新会话。
 * 需求讨论以 draft 为准：guide 是草稿的纯文本镜像，每次载入都由草稿回写。
 */
export function canonicalizeSessions(list, { root = '', activeId = null } = {}) {
  const slots = new Map();
  const order = [];
  const remap = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue;
    const isReq = !!(raw.isRequirement || raw.stages || WORKFLOW_STAGES.includes(raw.stage));
    if (!isReq && raw.freeChat !== true) continue;
    const projectRoot = raw.projectRoot || root || '';
    // 未开放的阶段一律收敛回需求讨论（历史数据保留在 stages 槽位里，不删）
    const stage = ENABLED_STAGES.includes(raw.stage) ? raw.stage : 'discuss';
    const stages = normalizeStages(raw.stages);
    const key = raw.claudeId ? `cid:${raw.claudeId}` : `id:${raw.id}`;
    const migratedDiscussion = migrateRemovedGuideSteps(raw);
    const draft = normalizeDraft(raw.draft, { keys: GUIDE_KEYS, legacyGuide: migratedDiscussion.guide });
    const guide = {};
    for (const { key: stepKey } of GUIDE_STEPS) guide[stepKey] = draftText(draft[stepKey]);
    const session = {
      id: raw.id,
      isRequirement: raw.freeChat !== true,
      freeChat: raw.freeChat === true,
      name: String(raw.name || '未命名需求').trim() || '未命名需求',
      notes: migratedDiscussion.notes,
      projectRoot,
      frontend: String(raw.frontend || ''),
      backend: String(raw.backend || ''),
      claudeId: raw.claudeId || null,
      historyId: raw.historyId || raw.claudeId || undefined,
      restoreEpoch: raw.restoreEpoch || undefined,
      claudeError: String(raw.claudeError || ''),
      stage,
      stages,
      profile: migratedDiscussion.profile,
      guide,
      draft,
      guideStep: migratedDiscussion.guideStep,
      openQuestions: (Array.isArray(raw.openQuestions) ? raw.openQuestions : []).map(String).filter(Boolean),
      status: raw.status === 'running' ? 'idle' : (raw.status || 'idle'),
      runningStage: null,
      runningDraft: null,
      draftFailure: null,
    };
    if (!session.freeChat && typeof raw.groupId === 'string' && raw.groupId) session.groupId = raw.groupId;
    session.discussion = loadDiscussion(raw, session, GUIDE_STEPS);
    if (typeof raw.daemonRequirementId === 'string' && raw.daemonRequirementId.trim()) {
      session.daemonRequirementId = raw.daemonRequirementId.trim();
    }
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
