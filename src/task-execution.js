import { analyzeTaskPlan, normalizeTasksData } from './tasks.js';

/**
 * 将任务契约和实现结果转换为可驱动 UI / 调度器的执行快照。
 * 结果状态只接受 done、partial、failed。没有结果的任务根据依赖关系得到
 * ready、blocked 或 queued 状态。
 */
export function buildTaskExecutionPlan(rawTasks, rawResults = [], { activeTaskId = '' } = {}) {
  const data = normalizeTasksData(rawTasks) || { summary: '', tasks: [] };
  const plan = analyzeTaskPlan(data);
  const results = Array.isArray(rawResults) ? rawResults : [];
  const resultById = new Map();
  for (const result of results) {
    const id = String(result?.taskId || '').trim();
    if (!id || resultById.has(id)) continue;
    const status = ['done', 'partial', 'failed', 'canceled'].includes(result?.status) ? result.status : null;
    if (status) resultById.set(id, { ...result, taskId: id, status });
  }

  const statusById = Object.create(null);
  const readyTaskIds = [];
  for (const task of data.tasks) {
    const saved = resultById.get(task.id);
    if (saved) statusById[task.id] = saved.status;
  }
  for (const wave of plan.waves) {
    for (const task of wave) {
      if (statusById[task.id]) continue;
      const deps = task.deps || [];
      if (deps.some(dep => ['failed', 'partial', 'canceled', 'blocked'].includes(statusById[dep]))) {
        statusById[task.id] = 'blocked';
      } else if (deps.every(dep => statusById[dep] === 'done')) {
        statusById[task.id] = 'ready';
        readyTaskIds.push(task.id);
      } else {
        statusById[task.id] = 'queued';
      }
    }
  }

  if (activeTaskId && statusById[activeTaskId] === 'ready') statusById[activeTaskId] = 'running';

  const waves = plan.waves.map(wave => wave.map(task => ({
    ...task,
    status: statusById[task.id] || 'queued',
  })));
  const counts = { total: data.tasks.length, done: 0, partial: 0, failed: 0, running: 0, ready: 0, queued: 0, blocked: 0, canceled: 0 };
  for (const status of Object.values(statusById)) {
    if (Object.hasOwn(counts, status)) counts[status] += 1;
  }

  return {
    ...plan,
    data,
    results: [...resultById.values()],
    statusById,
    readyTaskIds: readyTaskIds.filter(id => statusById[id] === 'ready'),
    waves,
    counts,
    progressPercent: counts.total ? Math.round((counts.done / counts.total) * 100) : 0,
    hasBlockingFailure: counts.failed + counts.partial + counts.canceled + counts.blocked > 0,
  };
}

/** 返回当前依赖已经满足的任务，按原任务顺序排列。 */
export function readyTaskIds(rawTasks, rawResults = []) {
  return buildTaskExecutionPlan(rawTasks, rawResults).readyTaskIds;
}
