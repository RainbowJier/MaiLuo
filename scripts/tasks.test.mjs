import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTasksData,
  nextTaskId,
  addTaskItem,
  updateTaskItem,
  removeTaskItem,
  analyzeTaskPlan,
  tasksToMarkdown,
} from '../src/tasks.js';
import { buildTaskExecutionPlan, readyTaskIds } from '../src/task-execution.js';

const SAMPLE = {
  summary: '先完成建表迁移，再并行开发后端与前端，最后联调',
  tasks: [
    { id: 'T1', title: '建表迁移', desc: '新增 Flyway 脚本', files: ['backend/sql/V2__dept.sql'], deps: [], apiIds: [], accept: ['SQL 可重复验证'] },
    { id: 'T2', title: '后端部门接口', desc: 'CRUD 与树形查询', files: ['backend/src/DeptService.java', 'backend/src/DeptController.java'], deps: ['T1'], apiIds: ['deptTree'], accept: ['支持查询与新增'] },
    { id: 'T3', title: '前端部门页面', desc: '树形列表与弹窗', files: ['frontend/src/views/Dept.vue'], deps: ['T1'], apiIds: [], accept: ['可新增编辑部门'] },
    { id: 'T4', title: '联调与测试', desc: '端到端验证', files: ['backend/src/DeptService.java', 'tests/dept.spec.ts'], deps: ['T2', 'T3'], apiIds: ['deptTree'], accept: ['全部用例通过'] },
  ],
};

test('analyzeTaskPlan computes topological parallel waves and critical path without false file conflicts', () => {
  const plan = analyzeTaskPlan(SAMPLE);
  assert.equal(plan.stats.total, 4);
  assert.equal(plan.stats.waves, 3);
  assert.equal(plan.stats.maxParallel, 2);
  assert.equal(plan.stats.criticalLen, 3);
  assert.deepEqual(plan.waves.map(w => w.map(t => t.id)), [['T1'], ['T2', 'T3'], ['T4']]);
  // T2 与 T4 虽共用 DeptService.java，但存在 T2 -> T4 依赖顺序，不算并行冲突
  assert.equal(plan.stats.conflictCount, 0);
  assert.equal(plan.stats.issueCount, 0);
  assert.equal(plan.criticalPath[0], 'T1');
  assert.equal(plan.criticalPath[2], 'T4');
});

test('analyzeTaskPlan flags true parallel file conflicts with normalized Windows/POSIX paths', () => {
  const plan = analyzeTaskPlan({
    summary: '并行冲突示例',
    tasks: [
      { id: 'T1', title: 'A', files: ['./backend\\src/OrderService.java'], deps: [], accept: [] },
      { id: 'T2', title: 'B', files: ['backend/src/orderservice.java'], deps: [], accept: [] },
    ],
  });
  assert.equal(plan.stats.conflictCount, 1);
  assert.deepEqual(plan.fileConflicts[0].taskIds, ['T1', 'T2']);
  assert.ok(plan.conflictFilesByTask.T1.includes('backend/src/orderservice.java'));
  assert.ok(plan.conflictFilesByTask.T2.includes('backend/src/orderservice.java'));
});

test('analyzeTaskPlan detects missing, self, and cyclic dependencies without throwing', () => {
  const plan = analyzeTaskPlan({
    summary: '异常依赖',
    tasks: [
      { id: 'T1', title: 'A', deps: ['T2', 'T1'], files: [], accept: [] },
      { id: 'T2', title: 'B', deps: ['T1', 'T99'], files: [], accept: [] },
    ],
  });
  const kinds = new Set(plan.depIssues.map(i => i.kind));
  assert.ok(kinds.has('self'));
  assert.ok(kinds.has('missing'));
  assert.ok(kinds.has('cycle'));
  assert.equal(plan.waves.flat().length, 2, 'cyclic nodes remain visible in fallback wave');
});

test('task CRUD helpers preserve immutability, assign unique ids, and clean dangling deps', () => {
  assert.equal(nextTaskId(SAMPLE.tasks), 'T5');
  const added = addTaskItem(SAMPLE, { title: '补充日志', deps: ['T1', 'T999'], files: ['log.js'] });
  assert.equal(SAMPLE.tasks.length, 4);
  assert.equal(added.tasks.length, 5);
  assert.equal(added.tasks[4].id, 'T5');
  assert.deepEqual(added.tasks[4].deps, ['T1']);

  const updated = updateTaskItem(added, 'T2', { title: '后端重构', deps: ['T1', 'T2', 'MISSING'] });
  const t2 = updated.tasks.find(t => t.id === 'T2');
  assert.equal(t2.title, '后端重构');
  assert.deepEqual(t2.deps, ['T1']);

  const removed = removeTaskItem(updated, 'T2');
  assert.equal(removed.tasks.some(t => t.id === 'T2'), false);
  assert.deepEqual(removed.tasks.find(t => t.id === 'T4').deps, ['T3']);
});

test('tasksToMarkdown exports batch headings, critical path, conflict warnings, and acceptance checklists', () => {
  const conflictData = {
    summary: '测试导出',
    tasks: [
      { id: 'T1', title: '改 A', desc: '说明 A', files: ['src/shared.js'], deps: [], apiIds: ['a'], accept: ['通过单测'] },
      { id: 'T2', title: '改 B', desc: '说明 B', files: ['src/shared.js'], deps: [], apiIds: [], accept: ['页面正常'] },
    ],
  };
  const md = tasksToMarkdown(conflictData, { requirementName: '部门管理', confirmed: true });
  assert.match(md, /# 部门管理 · 任务执行蓝图/);
  assert.match(md, /\*\*状态\*\*：已确认/);
  assert.match(md, /⚠️ 风险与冲突检查/);
  assert.match(md, /第 1 批 （可并行）|第 1 批（可并行）/);
  assert.match(md, /- \[ \] 通过单测/);
  assert.equal(normalizeTasksData(null), null);
});

test('buildTaskExecutionPlan turns task dependencies and results into ready, blocked, and progress states', () => {
  const data = {
    tasks: [
      { id: 'T1', title: '迁移', deps: [], files: [], accept: [] },
      { id: 'T2', title: '服务', deps: ['T1'], files: [], accept: [] },
      { id: 'T3', title: '页面', deps: ['T1'], files: [], accept: [] },
      { id: 'T4', title: '联调', deps: ['T2', 'T3'], files: [], accept: [] },
    ],
  };
  const initial = buildTaskExecutionPlan(data);
  assert.deepEqual(initial.readyTaskIds, ['T1']);
  assert.equal(initial.statusById.T2, 'queued');
  assert.equal(initial.progressPercent, 0);

  const afterT1 = buildTaskExecutionPlan(data, [{ taskId: 'T1', status: 'done' }], { activeTaskId: 'T2' });
  assert.equal(afterT1.statusById.T2, 'running');
  assert.equal(afterT1.statusById.T3, 'ready');
  assert.deepEqual(afterT1.readyTaskIds, ['T3']);
  assert.equal(afterT1.progressPercent, 25);

  const failed = buildTaskExecutionPlan(data, [
    { taskId: 'T1', status: 'done' },
    { taskId: 'T2', status: 'failed' },
  ]);
  assert.equal(failed.statusById.T4, 'blocked', 'T4 is blocked by the failed dependency branch');
  assert.equal(failed.hasBlockingFailure, true);
  assert.deepEqual(readyTaskIds(data, [{ taskId: 'T1', status: 'done' }]), ['T2', 'T3']);
});

test('execution statuses are independent of input order and propagate blocked states transitively', () => {
  const data = { tasks: [
    { id: 'D', title: 'D', deps: ['C'] },
    { id: 'C', title: 'C', deps: ['B'] },
    { id: 'B', title: 'B', deps: ['A'] },
    { id: 'A', title: 'A', deps: [] },
  ] };
  const failed = buildTaskExecutionPlan(data, [{ taskId: 'A', status: 'partial' }]);
  assert.equal(failed.statusById.B, 'blocked');
  assert.equal(failed.statusById.C, 'blocked');
  assert.equal(failed.statusById.D, 'blocked');
  const resumed = buildTaskExecutionPlan(data, [
    { taskId: 'B', status: 'done' }, { taskId: 'A', status: 'done' },
  ]);
  assert.equal(resumed.statusById.C, 'ready');
  assert.equal(resumed.statusById.D, 'queued');
});
