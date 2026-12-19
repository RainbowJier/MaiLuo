import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskScheduler } from '../daemon/task-scheduler.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const makePlan = () => ({ tasks: [
  { id: 'T4', title: '验证', deps: ['T2', 'T3'], files: ['test.js'] },
  { id: 'T2', title: '后端', deps: ['T1'], files: ['service.js'] },
  { id: 'T1', title: '数据', deps: [], files: ['data.sql'] },
  { id: 'T3', title: '页面', deps: ['T1'], files: ['page.vue'] },
] });

test('scheduler runs ready tasks concurrently and releases dependants only after both finish', async () => {
  const calls = [];
  const pending = new Map();
  let nextId = 0;
  const scheduler = createTaskScheduler({
    plan: makePlan(), concurrency: 2, createId: () => `run-${++nextId}`,
    execute: (task, options) => new Promise(resolve => { calls.push([task.id, options.runId]); pending.set(task.id, resolve); }),
  });
  scheduler.start();
  await tick();
  assert.deepEqual(calls.map(c => c[0]), ['T1']);
  pending.get('T1')({ status: 'done' });
  await tick();
  assert.deepEqual(calls.map(c => c[0]), ['T1', 'T2', 'T3']);
  pending.get('T3')({ status: 'done' });
  await tick();
  assert.equal(calls.length, 3);
  pending.get('T2')({ status: 'done' });
  await tick();
  assert.equal(calls[3][0], 'T4');
  pending.get('T4')({ status: 'done' });
  const end = await scheduler.whenIdle();
  assert.ok(end.tasks.every(t => t.status === 'done'));
  assert.equal(new Set(calls.map(c => c[1])).size, 4);
});

test('failed or partial task blocks downstream; retry uses a new run and releases it', async () => {
  let calls = 0;
  const scheduler = createTaskScheduler({
    plan: { tasks: [
      { id: 'a', title: 'a', files: ['a'], deps: [] },
      { id: 'b', title: 'b', files: ['b'], deps: ['a'] },
      { id: 'c', title: 'c', files: ['c'], deps: ['b'] },
    ] },
    execute: async task => task.id === 'a' && ++calls === 1 ? { status: 'partial' } : { status: 'done' },
  });
  scheduler.start();
  const first = await scheduler.whenIdle();
  assert.deepEqual(first.tasks.map(t => t.status), ['partial', 'blocked', 'blocked']);
  const oldRun = first.tasks[0].runId;
  assert.equal(scheduler.retry('a'), true);
  const second = await scheduler.whenIdle();
  assert.deepEqual(second.tasks.map(t => t.status), ['done', 'done', 'done']);
  assert.notEqual(second.tasks[0].runId, oldRun);
  assert.equal(second.tasks[0].attempt, 2);
});

test('cancel running task waits for executor settlement and blocks its children', async () => {
  let abort;
  const scheduler = createTaskScheduler({
    plan: { tasks: [
      { id: 'a', title: 'a', files: ['a'], deps: [] },
      { id: 'b', title: 'b', files: ['b'], deps: ['a'] },
    ] },
    execute: (_task, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { abort = true; resolve({ status: 'done' }); });
    }),
  });
  scheduler.start();
  await tick();
  assert.equal(scheduler.cancel('a'), true);
  const end = await scheduler.whenIdle();
  assert.equal(abort, true);
  assert.deepEqual(end.tasks.map(t => t.status), ['canceled', 'blocked']);
});

test('invalid dependency graphs and unordered file overlaps are rejected', () => {
  assert.throws(() => createTaskScheduler({ plan: { tasks: [
    { id: 'a', title: 'a', deps: ['b'] }, { id: 'b', title: 'b', deps: ['a'] },
  ] }, execute: async () => ({ status: 'done' }) }));
  assert.throws(() => createTaskScheduler({ plan: { tasks: [
    { id: 'a', title: 'a', files: ['src/a'] }, { id: 'b', title: 'b', files: ['src/a'] },
  ] }, execute: async () => ({ status: 'done' }) }), /冲突/);
});
