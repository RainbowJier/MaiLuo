/**
 * AI 执行生命周期有限状态机（纯函数，无框架依赖，可在 node:test 中直接单测）。
 *
 * 状态集合：
 *   idle | queued | running | validating | repairing | canceling | completed | failed | canceled
 *
 * 所有状态迁移均返回新状态对象（不修改入参）；非法或过期事件（如已完成后迟到的 TOOL_START）
 * 会安全忽略并返回原状态引用。
 */

export const RUN_STATES = Object.freeze({
  IDLE: 'idle',
  QUEUED: 'queued',
  RUNNING: 'running',
  VALIDATING: 'validating',
  REPAIRING: 'repairing',
  CANCELING: 'canceling',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELED: 'canceled',
});

export const VALID_RUN_STATES = Object.freeze(Object.values(RUN_STATES));

export const ACTIVE_RUN_STATES = Object.freeze([
  RUN_STATES.QUEUED,
  RUN_STATES.RUNNING,
  RUN_STATES.VALIDATING,
  RUN_STATES.REPAIRING,
  RUN_STATES.CANCELING,
]);

export const TERMINAL_RUN_STATES = Object.freeze([
  RUN_STATES.COMPLETED,
  RUN_STATES.FAILED,
  RUN_STATES.CANCELED,
]);

const ACTIVE_SET = new Set(ACTIVE_RUN_STATES);
const VALID_SET = new Set(VALID_RUN_STATES);
const TERMINAL_SET = new Set(TERMINAL_RUN_STATES);

function normalizeErrors(event) {
  const out = [];
  if (Array.isArray(event?.errors)) {
    for (const item of event.errors) {
      const msg = String(item ?? '').trim();
      if (msg) out.push(msg);
    }
  }
  if (event?.error != null) {
    const msg = String(event.error).trim();
    if (msg && !out.includes(msg)) out.push(msg);
  }
  return out;
}

const USAGE_KEY_MAP = Object.freeze({
  input_tokens: 'inputTokens',
  output_tokens: 'outputTokens',
  cache_read_input_tokens: 'cacheReadTokens',
  cache_read_tokens: 'cacheReadTokens',
  cache_creation_input_tokens: 'cacheCreationTokens',
  cache_creation_tokens: 'cacheCreationTokens',
  context_tokens: 'contextTokens',
  total_cost_usd: 'costUsd',
  cost_usd: 'costUsd',
});

const USAGE_NUMERIC_KEYS = new Set([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'contextTokens',
  'costUsd',
]);

const PRESERVE_POSITIVE_USAGE_KEYS = [
  'contextTokens',
  'inputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
];

/**
 * 归一化 camelCase 与 snake_case token 用量字段；不伪造未提供的字段。
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const mapped = USAGE_KEY_MAP[k];
    const target = mapped || k;
    if (mapped && Object.hasOwn(raw, mapped) && raw[mapped] !== undefined) continue;
    if (USAGE_NUMERIC_KEYS.has(target)) {
      const n = Number(v);
      if (Number.isFinite(n)) out[target] = n;
    } else if (target === 'model') {
      out.model = typeof v === 'string' ? v.trim() : String(v ?? '').trim();
    } else {
      out[target] = v;
    }
  }
  return out;
}

function mergeUsage(prev, next) {
  const p = normalizeUsage(prev);
  const n = normalizeUsage(next);
  if (!n) return p ?? null;
  if (!p) return n;
  const merged = { ...p, ...n };
  for (const key of PRESERVE_POSITIVE_USAGE_KEYS) {
    const prevVal = Number(p[key]);
    const nextVal = Number(n[key]);
    if (
      Number.isFinite(prevVal) &&
      prevVal > 0 &&
      (!Object.hasOwn(n, key) || !Number.isFinite(nextVal) || nextVal <= 0)
    ) {
      merged[key] = prevVal;
    }
  }
  if (typeof p.model === 'string' && p.model && (!Object.hasOwn(n, 'model') || !n.model)) {
    merged.model = p.model;
  }
  return merged;
}

function addActiveTool(tools, event, now) {
  const name = String(event.name ?? event.tool ?? 'tool').trim() || 'tool';
  const id = String(event.id ?? event.toolId ?? `${name}_${tools.length + 1}`);
  const entry = {
    id,
    name,
    input: event.input ?? null,
    startedAt: event.startedAt ?? now,
  };
  const idx = tools.findIndex(t => t.id === id);
  if (idx >= 0) {
    const copy = tools.slice();
    copy[idx] = entry;
    return copy;
  }
  return [...tools, entry];
}

function removeActiveTool(tools, event) {
  if (!tools.length) return tools;
  const id = event.id ?? event.toolId;
  if (id != null) {
    const targetId = String(id);
    const next = tools.filter(t => t.id !== targetId);
    return next.length === tools.length ? tools : next;
  }
  const name = event.name ?? event.tool;
  if (name != null) {
    const targetName = String(name);
    const idx = tools.findIndex(t => t.name === targetName);
    if (idx >= 0) return [...tools.slice(0, idx), ...tools.slice(idx + 1)];
  }
  return tools;
}

/**
 * 创建规范化的初始运行状态。
 */
export function createRunState(init = {}) {
  const src = init && typeof init === 'object' ? init : {};
  const status = VALID_SET.has(src.status) ? src.status : RUN_STATES.IDLE;
  return {
    status,
    requestId: src.requestId ?? null,
    sessionId: src.sessionId ?? null,
    stage: src.stage ?? null,
    guideKey: src.guideKey ?? null,
    activeTools: Array.isArray(src.activeTools) ? src.activeTools.map(t => ({ ...t })) : [],
    thinking: typeof src.thinking === 'string' ? src.thinking : '',
    text: typeof src.text === 'string' ? src.text : '',
    repairAttempt: Number.isInteger(src.repairAttempt) && src.repairAttempt >= 0 ? src.repairAttempt : 0,
    repairErrors: Array.isArray(src.repairErrors) ? src.repairErrors.map(String) : [],
    usage: src.usage && typeof src.usage === 'object' ? normalizeUsage(src.usage) : null,
    startedAt: src.startedAt ?? null,
    finishedAt: src.finishedAt ?? null,
    error: typeof src.error === 'string' ? src.error : '',
    result: src.result ?? null,
  };
}

/**
 * 判断某运行状态是否处于活跃执行阶段（排队、运行、校验、修复或取消中）。
 */
export function isRunActive(state) {
  return !!state && ACTIVE_SET.has(state.status);
}

/**
 * 纯状态转移函数。
 * 支持事件：
 *   SUBMIT | START | TOOL_START | TOOL_END | THINKING | TEXT_DELTA | USAGE |
 *   VALIDATING | REPAIRING | COMPLETE | FAIL | CANCEL_REQUEST | CANCELED | RESET
 */
export function transitionRun(state, event) {
  const cur = state && VALID_SET.has(state.status) ? state : createRunState(state);
  if (!event || typeof event.type !== 'string') return cur;

  const { type } = event;
  const now = event.at ?? Date.now();

  if (type === 'RESET') {
    return createRunState(event.init);
  }

  // 终态仅允许 RESET（上方已处理）或开启新一轮 SUBMIT，拒绝任何迟到流式/控制事件。
  if (TERMINAL_SET.has(cur.status)) {
    if (type !== 'SUBMIT') return cur;
    return createRunState({
      status: RUN_STATES.QUEUED,
      requestId: event.requestId ?? null,
      sessionId: event.sessionId ?? cur.sessionId ?? null,
      stage: event.stage ?? null,
      guideKey: event.guideKey ?? null,
      startedAt: event.startedAt ?? now,
    });
  }

  switch (cur.status) {
    case RUN_STATES.IDLE: {
      if (type === 'SUBMIT') {
        return createRunState({
          status: RUN_STATES.QUEUED,
          requestId: event.requestId ?? null,
          sessionId: event.sessionId ?? cur.sessionId ?? null,
          stage: event.stage ?? null,
          guideKey: event.guideKey ?? null,
          startedAt: event.startedAt ?? now,
        });
      }
      if (type === 'START') {
        return createRunState({
          status: RUN_STATES.RUNNING,
          requestId: event.requestId ?? cur.requestId ?? null,
          sessionId: event.sessionId ?? cur.sessionId ?? null,
          stage: event.stage ?? cur.stage ?? null,
          guideKey: event.guideKey ?? cur.guideKey ?? null,
          startedAt: event.startedAt ?? now,
        });
      }
      return cur;
    }

    case RUN_STATES.QUEUED: {
      if (type === 'START') {
        return {
          ...cur,
          status: RUN_STATES.RUNNING,
          requestId: event.requestId ?? cur.requestId,
          sessionId: event.sessionId ?? cur.sessionId,
          stage: event.stage ?? cur.stage,
          guideKey: event.guideKey ?? cur.guideKey,
          startedAt: cur.startedAt ?? event.startedAt ?? now,
        };
      }
      if (type === 'CANCEL_REQUEST') {
        return { ...cur, status: RUN_STATES.CANCELING };
      }
      if (type === 'CANCELED') {
        return { ...cur, status: RUN_STATES.CANCELED, activeTools: [], finishedAt: now, error: '' };
      }
      if (type === 'FAIL') {
        return {
          ...cur,
          status: RUN_STATES.FAILED,
          activeTools: [],
          finishedAt: now,
          error: String(event.error ?? event.message ?? '执行失败'),
        };
      }
      return cur;
    }

    case RUN_STATES.RUNNING:
    case RUN_STATES.REPAIRING: {
      if (type === 'TOOL_START') {
        return { ...cur, activeTools: addActiveTool(cur.activeTools, event, now) };
      }
      if (type === 'TOOL_END') {
        const nextTools = removeActiveTool(cur.activeTools, event);
        return nextTools === cur.activeTools ? cur : { ...cur, activeTools: nextTools };
      }
      if (type === 'THINKING') {
        const nextThinking = event.delta != null
          ? cur.thinking + String(event.delta)
          : event.append
            ? cur.thinking + String(event.text ?? '')
            : String(event.text ?? cur.thinking);
        return { ...cur, thinking: nextThinking };
      }
      if (type === 'TEXT_DELTA') {
        const chunk = String(event.delta ?? event.text ?? '');
        return chunk ? { ...cur, text: cur.text + chunk } : cur;
      }
      if (type === 'USAGE') {
        return { ...cur, usage: mergeUsage(cur.usage, event.usage) };
      }
      if (type === 'VALIDATING') {
        return { ...cur, status: RUN_STATES.VALIDATING, activeTools: [] };
      }
      if (type === 'REPAIRING') {
        const addedErrors = normalizeErrors(event);
        const attempt = Number.isInteger(event.attempt) && event.attempt > 0
          ? event.attempt
          : cur.repairAttempt + 1;
        return {
          ...cur,
          status: RUN_STATES.REPAIRING,
          activeTools: [],
          repairAttempt: attempt,
          repairErrors: addedErrors.length ? [...cur.repairErrors, ...addedErrors] : cur.repairErrors,
        };
      }
      if (type === 'COMPLETE') {
        return {
          ...cur,
          status: RUN_STATES.COMPLETED,
          activeTools: [],
          finishedAt: now,
          error: '',
          result: event.result !== undefined ? event.result : cur.result,
          usage: event.usage ? mergeUsage(cur.usage, event.usage) : cur.usage,
        };
      }
      if (type === 'FAIL') {
        const addedErrors = normalizeErrors(event);
        return {
          ...cur,
          status: RUN_STATES.FAILED,
          activeTools: [],
          finishedAt: now,
          error: String(event.error ?? event.message ?? '执行失败'),
          repairErrors: addedErrors.length && cur.status === RUN_STATES.REPAIRING
            ? [...cur.repairErrors, ...addedErrors]
            : cur.repairErrors,
        };
      }
      if (type === 'CANCEL_REQUEST') {
        return { ...cur, status: RUN_STATES.CANCELING };
      }
      if (type === 'CANCELED') {
        return { ...cur, status: RUN_STATES.CANCELED, activeTools: [], finishedAt: now, error: '' };
      }
      return cur;
    }

    case RUN_STATES.VALIDATING: {
      if (type === 'USAGE') {
        return { ...cur, usage: mergeUsage(cur.usage, event.usage) };
      }
      if (type === 'REPAIRING') {
        const addedErrors = normalizeErrors(event);
        const attempt = Number.isInteger(event.attempt) && event.attempt > 0
          ? event.attempt
          : cur.repairAttempt + 1;
        return {
          ...cur,
          status: RUN_STATES.REPAIRING,
          activeTools: [],
          repairAttempt: attempt,
          repairErrors: addedErrors.length ? [...cur.repairErrors, ...addedErrors] : cur.repairErrors,
        };
      }
      if (type === 'COMPLETE') {
        return {
          ...cur,
          status: RUN_STATES.COMPLETED,
          activeTools: [],
          finishedAt: now,
          error: '',
          result: event.result !== undefined ? event.result : cur.result,
          usage: event.usage ? mergeUsage(cur.usage, event.usage) : cur.usage,
        };
      }
      if (type === 'FAIL') {
        const addedErrors = normalizeErrors(event);
        return {
          ...cur,
          status: RUN_STATES.FAILED,
          activeTools: [],
          finishedAt: now,
          error: String(event.error ?? event.message ?? '契约校验失败'),
          repairErrors: addedErrors.length ? [...cur.repairErrors, ...addedErrors] : cur.repairErrors,
        };
      }
      if (type === 'CANCEL_REQUEST') {
        return { ...cur, status: RUN_STATES.CANCELING };
      }
      if (type === 'CANCELED') {
        return { ...cur, status: RUN_STATES.CANCELED, activeTools: [], finishedAt: now, error: '' };
      }
      return cur;
    }

    case RUN_STATES.CANCELING: {
      if (type === 'USAGE') {
        return { ...cur, usage: mergeUsage(cur.usage, event.usage) };
      }
      if (type === 'COMPLETE') {
        return {
          ...cur,
          status: RUN_STATES.COMPLETED,
          activeTools: [],
          finishedAt: now,
          error: '',
          result: event.result !== undefined ? event.result : cur.result,
          usage: event.usage ? mergeUsage(cur.usage, event.usage) : cur.usage,
        };
      }
      if (type === 'CANCELED') {
        return { ...cur, status: RUN_STATES.CANCELED, activeTools: [], finishedAt: now, error: '' };
      }
      if (type === 'FAIL') {
        return {
          ...cur,
          status: RUN_STATES.FAILED,
          activeTools: [],
          finishedAt: now,
          error: String(event.error ?? event.message ?? '取消执行失败'),
        };
      }
      return cur;
    }

    default:
      return cur;
  }
}
