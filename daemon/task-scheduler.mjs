import { randomUUID } from 'node:crypto';
import { validateStageContract } from '../shared/contracts.mjs';
import { analyzeTaskPlan } from '../src/tasks.js';

/**
 * In-memory execution coordinator. The injected executor owns isolation and
 * publishing: resolve "done" only after changes are safely visible to dependants.
 * Events and snapshots contain actual executor outcomes, never inferred progress.
 */
export function createTaskScheduler({ plan, execute, previous = [], retryTaskId = '', concurrency = 3, onEvent = () => {}, createId = randomUUID } = {}) {
  const parsed = validateStageContract('tasks', plan);
  if (!parsed.success) throw new Error('无效的任务计划: ' + parsed.errors.map(e => e.message).join('; '));
  if (typeof execute !== 'function') throw new TypeError('execute must be a function');
  const analysis = analyzeTaskPlan(parsed.data);
  if (analysis.depIssues.length || analysis.fileConflicts.length) {
    throw new Error('任务计划存在依赖错误或并行文件冲突');
  }
  const limit = Math.max(1, Math.min(16, Math.floor(Number(concurrency) || 1)));
  const tasks = parsed.data.tasks;
  const states = new Map(tasks.map(task => [task.id, {
    taskId: task.id, status: 'queued', attempt: 0, runId: null,
    result: null, error: '', startedAt: null, finishedAt: null, history: [],
  }]));
  for (const saved of previous) {
    const target = states.get(saved.taskId);
    if (!target) throw new Error('任务计划已变更');
    target.attempt = saved.attempt;
    target.history = structuredClone(saved.history || []);
    if (saved.status === 'done' || (retryTaskId && retryTaskId !== saved.taskId &&
        ['failed', 'partial', 'canceled'].includes(saved.status))) {
      Object.assign(target, structuredClone(saved));
    } else {
      archiveAttempt(target, saved);
    }
  }
  function archiveAttempt(target, saved) {
    if (!saved.runId) return;
    const { runId, attempt, status, startedAt, finishedAt, error, activity } = saved;
    target.history = [...target.history, {
      runId, attempt, status, startedAt, finishedAt,
      error: String(error || '').slice(0, 300), usage: activity?.usage,
      reports: activity?.reports, priced: activity?.priced,
    }].slice(-10);
  }
  // Once a verified patch starts publishing, finish it before acknowledging cancellation.
  const publishing = new Set();
  const controllers = new Map();
  const waiters = new Set();
  let started = false;
  let canceled = false;
  let pumping = false;
  let sequence = 0;

  function snapshot() {
    return {
      started, canceled,
      tasks: tasks.map(t => structuredClone(states.get(t.id))),
      active: controllers.size,
    };
  }
  function emit(type, taskId = null) {
    try { onEvent({ type, sequence: ++sequence, taskId, snapshot: snapshot() }); } catch { /* observer is independent */ }
  }
  function settleWaiters() {
    if (controllers.size) return;
    if (started && !canceled && tasks.some(t => states.get(t.id).status === 'queued' &&
        t.deps.every(id => states.get(id).status === 'done'))) return;
    for (const resolve of waiters) resolve(snapshot());
    waiters.clear();
  }
  function updateBlocked() {
    let changed = true;
    while (changed) {
      changed = false;
      for (const task of tasks) {
        const state = states.get(task.id);
        if (state.status !== 'queued') continue;
        if (task.deps.some(id => ['failed', 'partial', 'canceled', 'blocked'].includes(states.get(id).status))) {
          state.status = 'blocked';
          state.error = '前置任务未完成';
          changed = true;
          emit('task:blocked', task.id);
        }
      }
    }
  }
  function startTask(task) {
    const state = states.get(task.id);
    const controller = new AbortController();
    state.status = 'running';
    state.attempt += 1;
    state.runId = String(createId());
    state.startedAt = Date.now();
    state.finishedAt = null;
    state.error = '';
    state.result = null;
    controllers.set(task.id, controller);
    const runId = state.runId;
    emit('task:started', task.id);
    Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return execute(structuredClone(task), {
        runId, attempt: state.attempt, signal: controller.signal,
        report(activity) {
          if (controller.signal.aborted || controllers.get(task.id) !== controller) return;
          state.activity = activity;
          try {
            onEvent({ type: 'task:activity', sequence: ++sequence, taskId: task.id, runId, activity });
          } catch { /* Observers must not affect the executor. */ }
        },
        beginPublish() {
          controller.signal.throwIfAborted();
          publishing.add(task.id);
        },
      });
    }).then(result => {
      if (controller.signal.aborted) {
        state.status = 'canceled';
        state.error = '已取消';
      } else if (!result || !['done', 'partial', 'failed'].includes(result.status)) {
        state.status = 'failed';
        state.error = '任务执行器返回了无效结果';
      } else {
        state.status = result.status;
        state.result = structuredClone(result);
        state.error = result.status === 'done' ? '' : String(result.error || result.notes || '任务未完成');
      }
    }, error => {
      state.status = controller.signal.aborted ? 'canceled' : 'failed';
      state.error = String(error?.message || error || '任务执行失败');
    }).finally(() => {
      state.finishedAt = Date.now();
      publishing.delete(task.id);
      controllers.delete(task.id);
      emit('task:' + state.status, task.id);
      pump();
    });
  }
  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      updateBlocked();
      if (started && !canceled) {
        for (const task of tasks) {
          if (canceled || controllers.size >= limit) break;
          if (states.get(task.id).status === 'queued' && task.deps.every(id => states.get(id).status === 'done')) startTask(task);
        }
      }
    } finally {
      pumping = false;
      settleWaiters();
    }
  }
  function start() {
    if (started) return false;
    started = true;
    emit('plan:started');
    pump();
    return true;
  }
  function cancel(taskId = null) {
    if (taskId != null) {
      const state = states.get(String(taskId));
      if (!state || publishing.has(state.taskId) || !['queued', 'running'].includes(state.status)) return false;
      if (state.status === 'running') controllers.get(state.taskId).abort();
      else {
        state.status = 'canceled';
        state.error = '已取消';
        state.finishedAt = Date.now();
        emit('task:canceled', state.taskId);
        pump();
      }
      return true;
    }
    if (canceled) return false;
    canceled = true;
    for (const state of states.values()) {
      if (publishing.has(state.taskId)) continue;
      if (state.status === 'running') controllers.get(state.taskId).abort();
      else if (state.status === 'queued') {
        state.status = 'canceled';
        state.error = '已取消';
        state.finishedAt = Date.now();
        emit('task:canceled', state.taskId);
      }
    }
    emit('plan:canceled');
    settleWaiters();
    return true;
  }
  function retry(taskId) {
    const state = states.get(String(taskId));
    if (!state || !['failed', 'partial', 'canceled'].includes(state.status) || controllers.size || canceled) return false;
    archiveAttempt(state, state);
    state.activity = null;
    state.runId = null;
    state.startedAt = null;
    state.status = 'queued';
    state.error = '';
    state.result = null;
    state.finishedAt = null;
    for (const candidate of states.values()) {
      if (candidate.status === 'blocked') {
        candidate.status = 'queued';
        candidate.error = '';
      }
    }
    emit('task:retry', state.taskId);
    pump();
    return true;
  }
  function whenIdle() {
    return new Promise(resolve => { waiters.add(resolve); settleWaiters(); });
  }
  return { start, cancel, retry, snapshot, whenIdle };
}
