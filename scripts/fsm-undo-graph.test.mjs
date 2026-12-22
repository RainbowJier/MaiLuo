import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RUN_STATES,
  VALID_RUN_STATES,
  createRunState,
  transitionRun,
  isRunActive,
  normalizeUsage,
} from '../src/stores/run-fsm.js';
import { createUndoStack } from '../src/stores/undo-stack.js';
import {
  STAGE_PLUGINS,
  getStagePlugin,
  listEnabledPlugins,
} from '../src/stores/stage-plugins.js';
import { ARTIFACT_DAG } from '../shared/artifact-dag.mjs';
import {
  layoutLayeredGraph,
  buildTaskDagGraph,
  routeEdgePath,
} from '../src/graph-layout.js';
import {
  GOLDEN_CASES,
  computeF1,
  scoreDbDesign,
  scoreDraftDedup,
} from '../evals/golden-vue-spring-demo.mjs';
import {
  runEvalSuite,
  formatConsoleReport,
  parseCliArgs,
} from '../evals/runner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ==================== 1. run-fsm.js ==================== */

test('run-fsm: covers happy path lifecycle, active tools, streaming, usage, and isRunActive', () => {
  const s0 = createRunState();
  assert.equal(s0.status, 'idle');
  assert.equal(isRunActive(s0), false);
  assert.equal(VALID_RUN_STATES.length, 9);

  const s1 = transitionRun(s0, { type: 'SUBMIT', requestId: 'req-1', sessionId: 'ses-1', stage: 'dbDesign', at: 1000 });
  assert.equal(s1.status, 'queued');
  assert.equal(s1.startedAt, 1000);
  assert.equal(isRunActive(s1), true);
  // 不可变性：原状态未被修改
  assert.equal(s0.status, 'idle');

  const s2 = transitionRun(s1, { type: 'START', at: 1010 });
  assert.equal(s2.status, 'running');
  assert.equal(isRunActive(s2), true);

  const s3 = transitionRun(s2, { type: 'TOOL_START', id: 't1', name: 'Read', input: { path: 'schema.sql' }, at: 1020 });
  assert.equal(s3.activeTools.length, 1);
  assert.equal(s3.activeTools[0].name, 'Read');

  const s4 = transitionRun(s3, { type: 'THINKING', delta: '分析表结构' });
  const s5 = transitionRun(s4, { type: 'TEXT_DELTA', delta: '{"tables":' });
  const s6 = transitionRun(s5, { type: 'TEXT_DELTA', delta: '[]}' });
  assert.equal(s6.thinking, '分析表结构');
  assert.equal(s6.text, '{"tables":[]}');

  const s7 = transitionRun(s6, { type: 'TOOL_END', id: 't1' });
  assert.equal(s7.activeTools.length, 0);

  const s8 = transitionRun(s7, { type: 'USAGE', usage: { inputTokens: 1200, outputTokens: 340 } });
  assert.deepEqual(s8.usage, { inputTokens: 1200, outputTokens: 340 });

  const s9 = transitionRun(s8, { type: 'VALIDATING' });
  assert.equal(s9.status, 'validating');
  assert.equal(isRunActive(s9), true);

  const s10 = transitionRun(s9, { type: 'COMPLETE', result: { ok: true }, at: 2000 });
  assert.equal(s10.status, 'completed');
  assert.equal(s10.finishedAt, 2000);
  assert.deepEqual(s10.result, { ok: true });
  assert.equal(isRunActive(s10), false);
});

test('run-fsm: tracks repair attempts and errors across validating -> repairing loop', () => {
  let st = createRunState({ status: 'running', startedAt: 100 });
  st = transitionRun(st, { type: 'VALIDATING' });
  st = transitionRun(st, { type: 'REPAIRING', errors: ['缺少主键', '发现物理外键'] });
  assert.equal(st.status, 'repairing');
  assert.equal(st.repairAttempt, 1);
  assert.deepEqual(st.repairErrors, ['缺少主键', '发现物理外键']);
  assert.equal(isRunActive(st), true);

  // 修复期间工具调用与再次校验
  st = transitionRun(st, { type: 'TOOL_START', id: 'fix1', name: 'Read' });
  assert.equal(st.activeTools.length, 1);
  st = transitionRun(st, { type: 'VALIDATING' });
  assert.equal(st.status, 'validating');
  assert.equal(st.activeTools.length, 0);

  st = transitionRun(st, { type: 'REPAIRING', error: '关联列不存在' });
  assert.equal(st.repairAttempt, 2);
  assert.deepEqual(st.repairErrors, ['缺少主键', '发现物理外键', '关联列不存在']);

  st = transitionRun(st, { type: 'COMPLETE', at: 500 });
  assert.equal(st.status, 'completed');
  assert.equal(st.finishedAt, 500);
});

test('run-fsm: ignores invalid transitions safely and handles cancellation & reset', () => {
  const idle = createRunState();
  // idle 下忽略工具与完成事件
  assert.equal(transitionRun(idle, { type: 'TOOL_START', name: 'Bash' }), idle);
  assert.equal(transitionRun(idle, { type: 'COMPLETE' }), idle);
  assert.equal(transitionRun(idle, { type: 'VALIDATING' }), idle);

  // canceling 状态下忽略迟到的 TOOL_START；取消与完成同时到达时收敛到终态，绝不卡死
  let st = transitionRun(idle, { type: 'SUBMIT', requestId: 'r2', at: 10 });
  st = transitionRun(st, { type: 'START', at: 20 });
  st = transitionRun(st, { type: 'TOOL_START', id: 'tool-a', name: 'Grep' });
  st = transitionRun(st, { type: 'CANCEL_REQUEST' });
  assert.equal(st.status, RUN_STATES.CANCELING);
  assert.equal(isRunActive(st), true);
  assert.equal(transitionRun(st, { type: 'TOOL_START', id: 'tool-b', name: 'Read' }), st);
  const raced = transitionRun(st, { type: 'COMPLETE', result: { ok: true }, at: 50 });
  assert.equal(raced.status, RUN_STATES.COMPLETED, 'a cancel/complete race must resolve to a terminal state, never wedge in canceling');
  assert.equal(raced.finishedAt, 50);
  assert.deepEqual(raced.result, { ok: true });
  assert.equal(isRunActive(raced), false);

  const canceled = transitionRun(st, { type: 'CANCELED', at: 99 });
  assert.equal(canceled.status, RUN_STATES.CANCELED);
  assert.equal(canceled.finishedAt, 99);
  assert.equal(canceled.activeTools.length, 0);
  assert.equal(isRunActive(canceled), false);

  // 终态（canceled / completed / failed）安全忽略 TOOL_START / TEXT_DELTA / FAIL / COMPLETE
  assert.equal(transitionRun(canceled, { type: 'TOOL_START', name: 'LateTool' }), canceled);
  assert.equal(transitionRun(canceled, { type: 'TEXT_DELTA', delta: 'late' }), canceled);
  assert.equal(transitionRun(canceled, { type: 'FAIL', error: 'late' }), canceled);

  const completed = transitionRun(
    transitionRun(createRunState(), { type: 'START', at: 1 }),
    { type: 'COMPLETE', at: 2 }
  );
  assert.equal(transitionRun(completed, { type: 'TOOL_START', name: 'LateTool' }), completed);
  assert.equal(transitionRun(completed, { type: 'CANCELED' }), completed);

  // 终态允许 RESET 回到 idle 或 SUBMIT 开启新一轮
  const reset = transitionRun(completed, { type: 'RESET' });
  assert.equal(reset.status, 'idle');
  assert.equal(reset.finishedAt, null);

  const resubmitted = transitionRun(canceled, { type: 'SUBMIT', requestId: 'r3', at: 200 });
  assert.equal(resubmitted.status, 'queued');
  assert.equal(resubmitted.requestId, 'r3');
  assert.equal(resubmitted.finishedAt, null);
});

test('run-fsm: normalizeUsage converts snake_case and partial message_delta preserves prior positive metrics', () => {
  assert.equal(normalizeUsage(null), null);
  assert.deepEqual(normalizeUsage({
    input_tokens: 1500,
    output_tokens: 220,
    cache_read_input_tokens: 9000,
    cache_creation_input_tokens: 500,
    context_tokens: 11000,
    total_cost_usd: 0.042,
    model: ' claude-sonnet-4 ',
  }), {
    inputTokens: 1500,
    outputTokens: 220,
    cacheReadTokens: 9000,
    cacheCreationTokens: 500,
    contextTokens: 11000,
    costUsd: 0.042,
    model: 'claude-sonnet-4',
  });

  // camelCase takes precedence if both snake_case and camelCase are supplied
  assert.deepEqual(normalizeUsage({
    inputTokens: 800,
    input_tokens: 100,
    cache_read_tokens: 300,
    cache_creation_tokens: 50,
    cost_usd: 0.01,
    output_tokens: 'NaN',
  }), {
    inputTokens: 800,
    cacheReadTokens: 300,
    cacheCreationTokens: 50,
    costUsd: 0.01,
  });

  // 1) snake_case partial message_delta ({ output_tokens: 42 }) preserves prior positive metrics
  let st = createRunState({ status: 'running', startedAt: 100 });
  st = transitionRun(st, {
    type: 'USAGE',
    usage: {
      contextTokens: 14500,
      inputTokens: 3000,
      cacheReadTokens: 10000,
      cacheCreationTokens: 1500,
      outputTokens: 12,
      model: 'claude-sonnet-4',
    },
  });
  st = transitionRun(st, { type: 'USAGE', usage: { output_tokens: 42 } });
  assert.deepEqual(st.usage, {
    contextTokens: 14500,
    inputTokens: 3000,
    cacheReadTokens: 10000,
    cacheCreationTokens: 1500,
    outputTokens: 42,
    model: 'claude-sonnet-4',
  });

  // 2) partial delta with explicit zeros and empty model string also preserves prior positive metrics
  st = transitionRun(st, {
    type: 'USAGE',
    usage: { outputTokens: 88, inputTokens: 0, contextTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, model: '' },
  });
  assert.deepEqual(st.usage, {
    contextTokens: 14500,
    inputTokens: 3000,
    cacheReadTokens: 10000,
    cacheCreationTokens: 1500,
    outputTokens: 88,
    model: 'claude-sonnet-4',
  });

  // 3) CANCELING + COMPLETE with partial usage transitions cleanly to COMPLETED and retains metrics
  st = transitionRun(st, { type: 'CANCEL_REQUEST' });
  assert.equal(st.status, RUN_STATES.CANCELING);
  const completed = transitionRun(st, {
    type: 'COMPLETE',
    result: { tables: [{ id: 't_user' }] },
    usage: { output_tokens: 120 },
    at: 900,
  });
  assert.equal(completed.status, RUN_STATES.COMPLETED);
  assert.equal(isRunActive(completed), false);
  assert.equal(completed.finishedAt, 900);
  assert.equal(completed.error, '');
  assert.deepEqual(completed.activeTools, []);
  assert.deepEqual(completed.result, { tables: [{ id: 't_user' }] });
  assert.deepEqual(completed.usage, {
    contextTokens: 14500,
    inputTokens: 3000,
    cacheReadTokens: 10000,
    cacheCreationTokens: 1500,
    outputTokens: 120,
    model: 'claude-sonnet-4',
  });
});

/* ==================== 2. undo-stack.js ==================== */

test('undo-stack: execute, push, undo, redo, peek, history, clear, and limit eviction', () => {
  const stack = createUndoStack({ limit: 3 });
  let value = 0;

  assert.equal(stack.canUndo(), false);
  assert.equal(stack.canRedo(), false);
  assert.equal(stack.peekUndo(), null);
  assert.equal(stack.peekRedo(), null);
  assert.equal(stack.undo(), null);
  assert.equal(stack.redo(), null);

  const addCmd = (n) => ({
    label: `+${n}`,
    do: () => { value += n; return value; },
    undo: () => { value -= n; return value; },
  });

  assert.equal(stack.execute(addCmd(10)), 10);
  assert.equal(value, 10);
  assert.equal(stack.canUndo(), true);
  assert.equal(stack.peekUndo().label, '+10');

  // push 不调用 do()（适用于外部已应用的变更）
  value += 5;
  stack.push({ label: '+5(applied)', do: () => { value += 5; }, undo: () => { value -= 5; } });
  assert.equal(value, 15);
  assert.equal(stack.peekUndo().label, '+5(applied)');

  const u1 = stack.undo();
  assert.equal(u1.label, '+5(applied)');
  assert.equal(value, 10);
  assert.equal(stack.canRedo(), true);
  assert.equal(stack.peekRedo().label, '+5(applied)');

  // redo 恢复
  const r1 = stack.redo();
  assert.equal(r1.label, '+5(applied)');
  assert.equal(value, 15);
  assert.equal(stack.canRedo(), false);

  // undo 后执行新命令会清空 redo 栈
  stack.undo();
  assert.equal(stack.canRedo(), true);
  stack.execute(addCmd(2));
  assert.equal(stack.canRedo(), false);
  assert.equal(value, 12);

  // 超出 limit=3 淘汰最旧记录
  stack.execute(addCmd(3));
  stack.execute(addCmd(4));
  const snap = stack.history();
  assert.equal(snap.limit, 3);
  assert.deepEqual(snap.undo.map(x => x.label), ['+2', '+3', '+4']);
  assert.deepEqual(snap.redo, []);

  // do() 抛错时不入栈；undo() 抛错时不出栈
  assert.throws(() => stack.execute({ label: 'bad', do() { throw new Error('boom'); }, undo() {} }), /boom/);
  assert.deepEqual(stack.history().undo.map(x => x.label), ['+2', '+3', '+4']);

  stack.clear();
  assert.equal(stack.canUndo(), false);
  assert.equal(stack.canRedo(), false);
  assert.deepEqual(stack.history().undo, []);
});

/* ==================== 3. stage-plugins.js ==================== */

test('stage-plugins: registry order, lookup, listEnabledPlugins, canEnter gates, and badges', () => {
  assert.equal(STAGE_PLUGINS.length, 7);
  const orders = STAGE_PLUGINS.map(p => p.order);
  assert.deepEqual(orders, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(getStagePlugin('implement').readOnly, false);
  assert.equal(getStagePlugin('dbDesign').readOnly, true);
  assert.equal(getStagePlugin('nonexistent'), null);

  // 默认按 ENABLED_STAGES 返回 discuss + dbDesign + codeDesign + tasks + implement
  const defaultEnabled = listEnabledPlugins();
  assert.deepEqual(defaultEnabled.map(p => p.key), ['discuss', 'dbDesign', 'codeDesign', 'tasks', 'implement']);

  // 自定义开放列表仍按 order 升序排列
  const customEnabled = listEnabledPlugins(['tasks', 'discuss', 'apiFlow']);
  assert.deepEqual(customEnabled.map(p => p.key), ['discuss', 'apiFlow', 'tasks']);

  // 门禁检查：讨论未完成时不可进入 dbDesign
  const incompleteSession = {
    guide: { goal: '目标', flow: '', exceptions: '', nonfunc: '' },
    stages: {
      dbDesign: { data: null, confirmed: false },
      bizFlow: { data: null, confirmed: false },
      apiFlow: { data: null, confirmed: false },
      tasks: { data: null, confirmed: false },
      implement: { data: null, confirmed: false },
    },
  };
  assert.equal(getStagePlugin('discuss').canEnter(incompleteSession).ok, true);
  assert.equal(getStagePlugin('dbDesign').canEnter(incompleteSession).ok, false);
  assert.equal(getStagePlugin('dbDesign').canEnter(null).ok, false);
  assert.equal(getStagePlugin('discuss').badge(incompleteSession).text, '1/4');
  assert.equal(getStagePlugin('discuss').badge(incompleteSession).tone, 'progress');

  // helpers 可覆盖讨论完成检查
  assert.equal(getStagePlugin('dbDesign').canEnter(incompleteSession, { isDiscussionComplete: () => true }).ok, true);

  // 讨论完成 + 下游阶段产出
  const fullSession = {
    guide: { goal: 'a', flow: 'b', exceptions: 'c', nonfunc: 'd' },
    stages: {
      dbDesign: { data: { tables: [{ id: 't1' }, { id: 't2' }] }, confirmed: true },
      bizFlow: { data: { nodes: [{ id: 'n1' }] }, confirmed: false },
      apiFlow: { data: { functions: [{ id: 'f1' }, { id: 'f2' }, { id: 'f3' }] }, confirmed: false },
      tasks: { data: { tasks: [{ id: 'T1' }] }, confirmed: true },
      implement: { data: { results: [{ taskId: 'T1', status: 'done' }] }, confirmed: true },
    },
  };
  assert.equal(getStagePlugin('dbDesign').canEnter(fullSession).ok, true);
  assert.equal(getStagePlugin('dbDesign').badge(fullSession).text, '2 表');
  assert.equal(getStagePlugin('dbDesign').badge(fullSession).tone, 'done');
  assert.equal(getStagePlugin('apiFlow').canEnter(fullSession).ok, true);
  assert.equal(getStagePlugin('apiFlow').canEnter(fullSession, { requireConfirmed: true }).ok, false);
  assert.equal(getStagePlugin('tasks').badge(fullSession).text, '1 任务');
  assert.equal(getStagePlugin('implement').badge(fullSession).text, '1/1');
});

test('stage-plugins: dependsOn for every stage matches ARTIFACT_DAG in shared/artifact-dag.mjs', () => {
  for (const plugin of STAGE_PLUGINS) {
    assert.ok(Object.hasOwn(ARTIFACT_DAG, plugin.key), `ARTIFACT_DAG must define stage "${plugin.key}"`);
    assert.deepEqual(
      [...plugin.dependsOn],
      [...ARTIFACT_DAG[plugin.key]],
      `dependsOn mismatch for stage "${plugin.key}"`
    );
  }
});

/* ==================== 4. graph-layout.js ==================== */

test('graph-layout: breaks implicit and explicit cycles, assigns topological layers, and routes paths', () => {
  const result = layoutLayeredGraph({
    nodes: [
      { id: 'A', label: '开始' },
      { id: 'B', label: '审核' },
      { id: 'C', label: '驳回处理' },
      { id: 'D', label: '完成' },
    ],
    edges: [
      { from: 'A', to: 'B', kind: 'normal' },
      { from: 'B', to: 'C', kind: 'branch' },
      { from: 'C', to: 'A' }, // 隐式环，未标 kind:'loop'
      { from: 'B', to: 'B' }, // 自环
      { from: 'B', to: 'D', kind: 'normal' },
    ],
  });

  assert.equal(result.nodes.length, 4);
  assert.equal(result.edges.length, 5);
  const byId = Object.fromEntries(result.nodes.map(n => [n.id, n]));
  assert.ok(byId.A.layer < byId.B.layer);
  assert.ok(byId.B.layer < byId.C.layer);
  assert.ok(byId.B.layer < byId.D.layer);
  assert.ok(byId.A.x < byId.B.x && byId.B.x < byId.D.x);

  const implicitLoop = result.edges.find(e => e.from === 'C' && e.to === 'A');
  const selfLoop = result.edges.find(e => e.from === 'B' && e.to === 'B');
  const forward = result.edges.find(e => e.from === 'A' && e.to === 'B');
  assert.equal(implicitLoop.isLoop, true);
  assert.equal(selfLoop.isLoop, true);
  assert.equal(forward.isLoop, false);

  for (const e of result.edges) {
    assert.match(e.path, /^M\s+[-0-9.]+\s+[-0-9.]+\s+C\s+/);
    assert.equal(e.points.length, 4);
    assert.ok(Number.isFinite(e.mid.x) && Number.isFinite(e.mid.y));
  }
});

test('graph-layout: barycenter heuristic untangles edge crossings across layers', () => {
  // 输入顺序 C 在 D 之前，但连线为 A -> D 与 B -> C（初始有交叉）
  const laid = layoutLayeredGraph({
    nodes: [
      { id: 'A' },
      { id: 'B' },
      { id: 'C' },
      { id: 'D' },
    ],
    edges: [
      { from: 'A', to: 'D' },
      { from: 'B', to: 'C' },
    ],
  });
  const byId = Object.fromEntries(laid.nodes.map(n => [n.id, n]));
  // 重心法应使 A 与 D 在同一侧（上方或下方一致），消除交叉
  const orderMatches = (byId.A.y < byId.B.y && byId.D.y < byId.C.y)
    || (byId.A.y > byId.B.y && byId.D.y > byId.C.y);
  assert.ok(orderMatches, `expected untangled ordering: A.y=${byId.A.y}, B.y=${byId.B.y}, D.y=${byId.D.y}, C.y=${byId.C.y}`);
});

test('graph-layout: swimlanes mode groups nodes by actor into disjoint horizontal bands', () => {
  const laid = layoutLayeredGraph({
    nodes: [
      { id: 'n1', actor: '用户' },
      { id: 'n2', actor: '后端服务' },
      { id: 'n3', actor: '用户' },
      { id: 'n4', actor: '数据库' },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n4' },
      { from: 'n2', to: 'n3' },
    ],
    swimlanes: true,
  });

  assert.equal(laid.lanes.length, 3);
  assert.deepEqual(laid.lanes.map(l => l.actor), ['用户', '后端服务', '数据库']);
  const laneMap = Object.fromEntries(laid.lanes.map(l => [l.actor, l]));
  for (const n of laid.nodes) {
    const lane = laneMap[n.actor];
    assert.ok(n.y >= lane.y && n.y + n.h <= lane.y + lane.height, `node ${n.id} must stay within lane ${n.actor}`);
  }
});

test('graph-layout: routeEdgePath handles forward, vertical, loop, and self-loop geometries', () => {
  const n1 = { id: '1', x: 40, y: 100, w: 160, h: 50 };
  const n2 = { id: '2', x: 300, y: 100, w: 160, h: 50 };
  const n3 = { id: '3', x: 40, y: 240, w: 160, h: 50 };

  const fwd = routeEdgePath(n1, n2, false);
  assert.equal(fwd.points[0].x, 200);
  assert.equal(fwd.points[3].x, 300);

  const loop = routeEdgePath(n2, n1, true);
  assert.ok(loop.mid.y > n1.y + n1.h, 'loop edge midpoint should arch below nodes');

  const vert = routeEdgePath(n1, n3, false);
  assert.equal(vert.points[0].y, 150);
  assert.equal(vert.points[3].y, 240);

  const self = routeEdgePath(n1, n1, true);
  assert.ok(self.mid.y < n1.y, 'self-loop midpoint should arch above node');
});

test('graph-layout: buildTaskDagGraph builds task DAG with accurate critical-path highlighting', () => {
  const dag = buildTaskDagGraph({
    summary: '4 个子任务',
    tasks: [
      { id: 'T1', title: '建表与实体', deps: [], files: ['schema.sql', 'AuditLog.java'] },
      { id: 'T2', title: '快捷文档更新', deps: ['T1'], files: ['README.md'] },
      { id: 'T3', title: '审计服务与切面', deps: ['T1'], files: ['AuditService.java'] },
      { id: 'T4', title: '查询接口与联调', deps: ['T3'], files: ['AuditController.java'] },
      { id: 'T5', title: '前端列表页', deps: ['T4', 'T2'], files: ['AuditView.vue'] },
    ],
  }, 960);

  // 最长路径应为 T1 -> T3 -> T4 -> T5（长度 4），而非 T1 -> T2 -> T5（长度 3）
  assert.deepEqual(dag.criticalPath, ['T1', 'T3', 'T4', 'T5']);
  assert.equal(dag.nodes.length, 5);
  assert.equal(dag.edges.length, 5);
  assert.equal(dag.links.length, 5);

  const byId = Object.fromEntries(dag.nodes.map(n => [n.id, n]));
  assert.equal(byId.T1.isCritical, true);
  assert.equal(byId.T2.isCritical, false);
  assert.equal(byId.T3.isCritical, true);
  assert.equal(byId.T4.isCritical, true);
  assert.equal(byId.T5.isCritical, true);

  const critEdges = dag.edges.filter(e => e.isCritical).map(e => `${e.from}->${e.to}`);
  assert.deepEqual(critEdges, ['T1->T3', 'T3->T4', 'T4->T5']);

  // 空输入安全兜底
  const empty = buildTaskDagGraph(null);
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.criticalPath, []);
});

test('graph-layout: skip-layer edge across blocking node preserves non-zero archOffset on returned edge', () => {
  const laid = layoutLayeredGraph({
    nodes: [
      { id: 'A', label: '步骤A' },
      { id: 'B', label: '步骤B' },
      { id: 'C', label: '步骤C' },
    ],
    edges: [
      { from: 'A', to: 'B' },
      { from: 'B', to: 'C' },
      { from: 'A', to: 'C' },
    ],
  });

  const byId = Object.fromEntries(laid.nodes.map(n => [n.id, n]));
  assert.deepEqual([byId.A.layer, byId.B.layer, byId.C.layer], [0, 1, 2]);

  const skipEdge = laid.edges.find(e => e.from === 'A' && e.to === 'C');
  const abEdge = laid.edges.find(e => e.from === 'A' && e.to === 'B');
  const bcEdge = laid.edges.find(e => e.from === 'B' && e.to === 'C');
  assert.equal(abEdge.archOffset, 0);
  assert.equal(bcEdge.archOffset, 0);
  assert.notEqual(skipEdge.archOffset, 0, 'skip-layer edge blocked by intermediate node must preserve non-zero archOffset');
  assert.equal(skipEdge.archOffset, -42);
  assert.ok(skipEdge.points[1].y < skipEdge.points[0].y, 'archOffset must curve control points away from middle layer');

  // Explicit archOffset supplied on input edge is also preserved
  const custom = layoutLayeredGraph({
    nodes: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    edges: [
      { from: 'A', to: 'B' },
      { from: 'B', to: 'C' },
      { from: 'A', to: 'C', archOffset: 56 },
    ],
  });
  const customSkip = custom.edges.find(e => e.from === 'A' && e.to === 'C');
  assert.equal(customSkip.archOffset, 56);
});

/* ==================== 5. evals (golden-vue-spring-demo & runner) ==================== */

test('evals: computeF1, scoreDbDesign zero-FK gate, and scoreDraftDedup dedup/objection checks', () => {
  assert.deepEqual(computeF1(['sys_user', 'sys_role'], ['SYS_ROLE', 'sys_user']), {
    precision: 1, recall: 1, f1: 1, tp: 2, fp: 0, fn: 0,
  });
  assert.equal(computeF1([], []).f1, 1);
  assert.equal(computeF1(['a'], ['a', 'b']).recall, 0.5);

  // 正常零外键样本应满分通过
  const goodDbCase = GOLDEN_CASES.find(c => c.id === 'vue-spring-db-audit-log');
  const goodScore = scoreDbDesign(goodDbCase.sampleOutput, goodDbCase.expected);
  assert.equal(goodScore.pass, true);
  assert.equal(goodScore.breakdown.zeroFkOk, true);
  assert.equal(goodScore.score, 1);

  // 注入物理外键必须硬失败
  const badDbOutput = structuredClone(goodDbCase.sampleOutput);
  badDbOutput.tables[2].fields[1].foreignKey = 'sys_user.id';
  const badScore = scoreDbDesign(badDbOutput, goodDbCase.expected);
  assert.equal(badScore.pass, false);
  assert.equal(badScore.breakdown.zeroFkOk, false);
  assert.ok(badScore.breakdown.fkViolations.length > 0);

  // 草稿去重与否决项：重复条与违反 objection 必须失败
  const objCase = GOLDEN_CASES.find(c => c.id === 'vue-spring-draft-objection-respect');
  const dupResult = scoreDraftDedup(objCase, JSON.stringify({
    entries: [
      '角色下仍绑定启用状态用户时禁止停用或删除该角色',
      '离职员工账号采用停用标记保留历史记录，避免破坏审计追踪',
    ],
  }));
  assert.equal(dupResult.pass, false);
  assert.equal(dupResult.breakdown.duplicateCount, 1);

  const violatedObj = scoreDraftDedup(objCase, JSON.stringify({
    entries: [
      '员工离职后直接物理删除用户记录以释放账号名',
      '删除角色前由应用层校验引用计数并拦截提示',
    ],
  }));
  assert.equal(violatedObj.pass, false);
  assert.ok(violatedObj.breakdown.objectionViolations.length >= 1);
});

test('evals: runner executes offline golden suite cleanly and formats report', async () => {
  const report = await runEvalSuite({ mode: 'offline' });
  assert.equal(report.mode, 'offline');
  assert.equal(report.total, GOLDEN_CASES.length);
  assert.equal(report.failed, 0);
  assert.equal(report.passed, report.total);
  assert.equal(report.passRate, 1);
  assert.ok(report.avgScore >= 0.95);

  const text = formatConsoleReport(report);
  assert.match(text, /MaiLuo Eval Report \[offline\]/);
  assert.match(text, /PASS/);
  assert.match(text, /Summary:/);

  assert.deepEqual(parseCliArgs(['--offline', '--json', '--filter=audit']), {
    mode: 'offline',
    json: true,
    filter: 'audit',
  });

  // live 模式未提供 evaluator 时应捕获失败而非崩溃
  const liveNoEval = await runEvalSuite({ mode: 'live', cases: [GOLDEN_CASES[0]] });
  assert.equal(liveNoEval.failed, 1);
  assert.match(liveNoEval.results[0].details[0], /evaluator/i);
});

/* ==================== 6. Vue 组件契约静态防回归 ==================== */

test('components: ChainGraph drops echarts and UnifiedGraphCanvas has zero v-html XSS sinks', () => {
  const chainVue = fs.readFileSync(path.join(ROOT, 'src/components/ChainGraph.vue'), 'utf8');
  assert.doesNotMatch(chainVue, /\becharts\b/i, 'ChainGraph.vue must not depend on echarts');
  assert.match(chainVue, /UnifiedGraphCanvas/);
  assert.match(chainVue, /defineExpose\s*\(\s*\{\s*saveLayout\s*,\s*resetLayout\s*\}\s*\)/);

  const canvasVue = fs.readFileSync(path.join(ROOT, 'src/components/graph/UnifiedGraphCanvas.vue'), 'utf8');
  const canvasNoComments = canvasVue
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');
  assert.doesNotMatch(canvasNoComments, /\bv-html\b/i, 'UnifiedGraphCanvas.vue must never use v-html');
  assert.doesNotMatch(canvasNoComments, /\.innerHTML\b/i, 'UnifiedGraphCanvas.vue must never write innerHTML');
  assert.match(canvasVue, /defineEmits\s*\(\s*\[\s*'select'\s*,\s*'dirty'\s*\]\s*\)/);
  assert.match(canvasVue, /getPositions/);
  assert.match(canvasNoComments, /\btitle\s*:\s*labelText\b/, 'node title must use resolved labelText');
  assert.doesNotMatch(canvasNoComments, /\btitle\s*:[^\n,}]*raw\??\.label/, 'node title must never concatenate raw?.label object');
  assert.match(canvasNoComments, /routeEdgePath\([\s\S]*?\barchOffset\s*:/, 'UnifiedGraphCanvas.vue must pass archOffset to routeEdgePath');
});
