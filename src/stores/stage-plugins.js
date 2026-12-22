/**
 * 工作流阶段插件注册表（纯 JS，无框架依赖，可在 node:test 中直接单测）。
 *
 * 统一描述各阶段的元数据、依赖关系、只读属性、进入门禁 `canEnter(session, helpers)`
 * 与徽标摘要 `badge(session)`，避免在 store 与 UI 组件中散落硬编码分支。
 */

import { ENABLED_STAGES, GUIDE_STEPS, STAGE_LABELS, isDiscussionComplete } from '../session-key.js';

function checkDiscuss(session, helpers) {
  const checker = typeof helpers?.isDiscussionComplete === 'function'
    ? helpers.isDiscussionComplete
    : isDiscussionComplete;
  return !!checker(session);
}

function checkStageDep(session, depKey, helpers) {
  if (depKey === 'discuss') {
    if (!checkDiscuss(session, helpers)) {
      return {
        ok: false,
        reason: '请先完成需求讨论并确认需求文档',
      };
    }
    return { ok: true, reason: '' };
  }
  if (depKey === 'codeDesign' && typeof helpers?.isCodeDesignConfirmed === 'function') {
    return helpers.isCodeDesignConfirmed(session)
      ? { ok: true, reason: '' }
      : { ok: false, reason: '请先确认前置阶段「功能代码设计」' };
  }
  const slot = session?.stages?.[depKey];
  if (!slot?.data) {
    return {
      ok: false,
      reason: `请先完成前置阶段「${STAGE_LABELS[depKey] || depKey}」`,
    };
  }
  if ((helpers?.requireConfirmed || depKey === 'codeDesign') && !slot.confirmed) {
    return {
      ok: false,
      reason: `请先确认前置阶段「${STAGE_LABELS[depKey] || depKey}」`,
    };
  }
  return { ok: true, reason: '' };
}

function makeCanEnter(dependsOn) {
  return function canEnter(session, helpers = {}) {
    if (!session || typeof session !== 'object') {
      return { ok: false, reason: '请先选择或新建一个需求' };
    }
    for (const dep of dependsOn) {
      const check = checkStageDep(session, dep, helpers);
      if (!check.ok) return check;
    }
    return { ok: true, reason: '' };
  };
}

function coveredGuideCount(session) {
  const guide = session?.guide && typeof session.guide === 'object' ? session.guide : {};
  return GUIDE_STEPS.filter(step => String(guide[step.key] || '').trim().length > 0).length;
}

function stageBadge(slot, count, unit) {
  const confirmed = !!(slot?.data && slot?.confirmed);
  if (!slot?.data || !count) {
    return { text: '', tone: 'idle', count: 0, confirmed: false };
  }
  return {
    text: `${count} ${unit}`,
    tone: confirmed ? 'done' : 'pending',
    count,
    confirmed,
  };
}

const RAW_PLUGINS = [
  {
    key: 'discuss',
    label: STAGE_LABELS.discuss,
    order: 1,
    dependsOn: Object.freeze([]),
    readOnly: true,
    canEnter: makeCanEnter([]),
    badge(session) {
      const d = session?.discussion;
      if (d) {
        const count = d.decisions.filter(item => item.status === 'open').length;
        const confirmed = isDiscussionComplete(session);
        const text = confirmed ? '已确认' : count ? `${count} 项待定` : d.edit != null ? '编辑中' : d.document ? '草稿' : '待起草';
        return { text, count, confirmed, tone: confirmed ? 'done' : d.document ? 'progress' : 'idle' };
      }
      const total = GUIDE_STEPS.length;
      const count = coveredGuideCount(session);
      const tone = count >= total ? 'done' : count > 0 ? 'progress' : 'idle';
      return { text: `${count}/${total}`, tone, count, total, confirmed: count >= total };
    },
  },
  {
    key: 'dbDesign',
    label: STAGE_LABELS.dbDesign,
    order: 2,
    dependsOn: Object.freeze(['discuss']),
    readOnly: true,
    canEnter: makeCanEnter(['discuss']),
    badge(session) {
      const slot = session?.stages?.dbDesign;
      const count = Array.isArray(slot?.data?.tables) ? slot.data.tables.length : 0;
      return stageBadge(slot, count, '表');
    },
  },
  {
    key: 'codeDesign',
    label: STAGE_LABELS.codeDesign,
    order: 3,
    dependsOn: Object.freeze(['discuss', 'dbDesign']),
    readOnly: true,
    canEnter: makeCanEnter(['discuss', 'dbDesign']),
    badge(session) {
      const slot = session?.stages?.codeDesign;
      const hasDocument = !!String(slot?.data?.document || '').trim();
      return stageBadge(slot, hasDocument ? 1 : 0, '份设计');
    },
  },
  {
    key: 'bizFlow',
    label: STAGE_LABELS.bizFlow,
    order: 4,
    dependsOn: Object.freeze(['discuss', 'dbDesign']),
    readOnly: true,
    canEnter: makeCanEnter(['discuss', 'dbDesign']),
    badge(session) {
      const slot = session?.stages?.bizFlow;
      const count = Array.isArray(slot?.data?.nodes) ? slot.data.nodes.length : 0;
      return stageBadge(slot, count, '节点');
    },
  },
  {
    key: 'apiFlow',
    label: STAGE_LABELS.apiFlow,
    order: 5,
    dependsOn: Object.freeze(['discuss', 'dbDesign', 'bizFlow']),
    readOnly: true,
    canEnter: makeCanEnter(['discuss', 'dbDesign', 'bizFlow']),
    badge(session) {
      const slot = session?.stages?.apiFlow;
      const count = Array.isArray(slot?.data?.functions) ? slot.data.functions.length : 0;
      return stageBadge(slot, count, '接口');
    },
  },
  {
    key: 'tasks',
    label: STAGE_LABELS.tasks,
    order: 6,
    dependsOn: Object.freeze(['discuss', 'dbDesign', 'codeDesign']),
    readOnly: true,
    canEnter: makeCanEnter(['discuss', 'dbDesign', 'codeDesign']),
    badge(session) {
      const slot = session?.stages?.tasks;
      const count = Array.isArray(slot?.data?.tasks) ? slot.data.tasks.length : 0;
      return stageBadge(slot, count, '任务');
    },
  },
  {
    key: 'implement',
    label: STAGE_LABELS.implement,
    order: 7,
    dependsOn: Object.freeze(['discuss', 'dbDesign', 'codeDesign', 'tasks']),
    readOnly: false,
    canEnter: makeCanEnter(['discuss', 'dbDesign', 'codeDesign', 'tasks']),
    badge(session) {
      const slot = session?.stages?.implement;
      const results = Array.isArray(slot?.data?.results) ? slot.data.results : [];
      if (!slot?.data || !results.length) {
        return { text: '', tone: 'idle', count: 0, total: 0, confirmed: false };
      }
      const done = results.filter(r => r?.status === 'done').length;
      const allDone = done === results.length;
      return {
        text: `${done}/${results.length}`,
        tone: allDone ? 'done' : 'pending',
        count: done,
        total: results.length,
        confirmed: !!slot.confirmed || allDone,
      };
    },
  },
].map(plugin => Object.freeze(plugin));

/** 按 `order` 排序的全部阶段插件只读列表。 */
export const STAGE_PLUGINS = Object.freeze(RAW_PLUGINS);

const PLUGIN_BY_KEY = new Map(STAGE_PLUGINS.map(p => [p.key, p]));

/** 按阶段键查询插件定义，未注册返回 null。 */
export function getStagePlugin(key) {
  return PLUGIN_BY_KEY.get(String(key || '')) || null;
}

/** 按 `order` 顺序返回开放的阶段插件列表（默认取 `ENABLED_STAGES`）。 */
export function listEnabledPlugins(enabledKeys = ENABLED_STAGES) {
  const allow = new Set(Array.isArray(enabledKeys) ? enabledKeys : []);
  return STAGE_PLUGINS.filter(p => allow.has(p.key));
}
