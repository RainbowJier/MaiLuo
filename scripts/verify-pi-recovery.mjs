// Opt-in live test. Use only a fresh repository, synthetic data and a private daemon.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPiCliProvider } from '../daemon/agent-provider.mjs';
import { createDaemonClient } from '../daemon/client.mjs';
import { startDaemon } from '../daemon/index.mjs';

const processes = new Map();
const provider = createPiCliProvider({
  spawnProcess(command, args, options) {
    const child = spawn(command, args, options);
    const id = path.basename(options.cwd);
    child.once('spawn', () => {
      processes.set(id, { pid: child.pid, start: Date.now() });
      console.log('Pi started', id, child.pid);
    });
    child.once('close', () => {
      if (processes.has(id)) processes.get(id).end = Date.now();
    });
    return child;
  },
});
const health = await createPiCliProvider().checkHealth();
assert.ok(health.ok, health.error);
console.log('Pi CLI', health.version);
const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'mailuo-pi-recovery-')));
const root = path.join(dir, 'repo');
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
const config = { dataDir: path.join(dir, 'state'), migrateLegacy: false, port: 0, maxConcurrency: 3, provider };
const tasks = ['a', 'b', 'c'].map((name, i) => ({
  id: 'T' + (i + 1), title: '只读取 input.txt，将内容加上前缀 ' + name + '- 后写入 ' + name + '.txt',
  files: [name + '.txt'], deps: [],
}));
tasks.push({ id: 'T4', title: '依次读取 a.txt、b.txt、c.txt，将三行原文合并为 joined.txt，每行一条，保留前缀',
  deps: ['T1', 'T2', 'T3'], files: ['joined.txt'] });
const params = { requirementId: 'pi-parallel-check', requirementName: '临时文件传递测试',
  cwd: root, stages: { tasks: { data: { tasks } } }, timeoutMs: 240000 };
let runtime;

async function run(extra = {}) {
  const client = createDaemonClient({ endpoint: runtime.info.endpoint, token: runtime.token });
  const job = await client.call('run.plan', { ...params, ...extra });
  assert.ok(job.ok, job.error);
  const events = [];
  const stream = client.subscribeRunEvents(job.runId, {
    signal: AbortSignal.timeout(255000),
    onEvent(event) {
      events.push(event);
      if (event.type === 'plan:progress') {
        console.log(event.payload.queue.tasks.map(t => t.taskId + ' ' + t.status).join(' · '));
      }
    },
  });
  if (!extra.resumeRunId) {
    for (let i = 0; i < 600 && processes.size < 3 && !events.at(-1)?.terminal; i++) await delay(50);
    const live = [...processes.values()].filter(p => !p.end);
    assert.equal(new Set(live.map(p => p.pid)).size, 3, 'expected three simultaneous Pi processes');
    const stop = await client.call('run.cancel', { runId: job.runId, taskId: 'T3' });
    assert.ok(stop.ok, stop.error);
  }
  await stream;
  const end = events.at(-1);
  assert.equal(end?.type, 'run:completed', end?.payload?.error || 'missing completion event');
  const queue = end.payload.data.queue;
  for (const task of queue.tasks) {
    if (task.status === 'failed' || task.status === 'partial') throw new Error(task.taskId + ' ' + task.error);
  }
  return queue;
}

try {
  await mkdir(root);
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  const sample = randomUUID();
  await writeFile(path.join(root, 'input.txt'), sample + '\n');
  git('add', 'input.txt');
  git('-c', 'user.name=MaiLuo', '-c', 'user.email=check@mailuo.local', 'commit', '-qm', 'fixture');
  const base = git('rev-parse', 'HEAD');
  runtime = await startDaemon(config);
  const first = await run();
  assert.deepEqual(first.tasks.map(t => t.status), ['done', 'done', 'canceled', 'blocked']);
  assert.ok(processes.get(first.tasks[2].runId)?.end, 'canceled process must exit');
  assert.equal(first.tasks[3].attempt, 0);
  assert.deepEqual(git('ls-tree', '--name-only', first.workspace.head).split(/\r?\n/), ['a.txt','b.txt','input.txt']);
  await runtime.shutdown();
  runtime = null;
  console.log('Restarting private daemon with the same SQLite database');
  runtime = await startDaemon(config);
  const next = await run({ resumeRunId: first.runId, retryTaskId: 'T3' });
  assert.deepEqual(next.tasks.map(t => t.status), Array(4).fill('done'));
  assert.deepEqual(next.tasks.map(t => t.attempt), [1, 1, 2, 1]);
  assert.deepEqual(next.tasks.slice(0, 2), first.tasks.slice(0, 2));
  assert.notEqual(next.tasks[2].runId, first.tasks[2].runId);
  assert.equal(processes.size, 5);
  assert.equal(git('show', next.workspace.head + ':joined.txt').replaceAll('\r', ''),
    ['a', 'b', 'c'].map(n => n + '-' + sample).join('\n'));
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('status', '--porcelain', '--', '.', ':(exclude).mailuo-worktrees'), '');
  console.log('PASS · 并行执行、单任务取消、重启恢复、依赖汇总和工作区隔离');
} finally {
  await runtime?.shutdown();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
