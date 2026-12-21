// Explicit opt-in only: two live model calls using the locally configured Pi CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPiCliProvider } from '../daemon/agent-provider.mjs';
import { createStageRunner } from '../daemon/stage-runner.mjs';
import { createWorktreeManager } from '../daemon/worktree.mjs';

const provider = createPiCliProvider();
const health = await provider.checkHealth();
assert.ok(health.ok, health.error);
console.log('Pi CLI', health.version);
const root = await mkdtemp(path.join(tmpdir(), 'mailuo-pi-check-'));
const runner = createStageRunner({ provider, worktreeManager: createWorktreeManager() });
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
try {
  git('init', '--quiet');
  const sample = randomUUID();
  await writeFile(path.join(root, 'input.txt'), sample + '\n');
  git('add', 'input.txt');
  git('-c', 'user.name=MaiLuo', '-c', 'user.email=check@mailuo.local', 'commit', '-qm', 'fixture');
  const base = git('rev-parse', 'HEAD');
  const tasks = [
    { id: 'T1', title: '读取 input.txt，给内容加上 ready- 前缀并写入 first.txt', files: ['first.txt'], deps: [] },
    { id: 'T2', title: '只读取 first.txt，把它的原文复制到 second.txt', files: ['second.txt'], deps: ['T1'] },
  ];
  runner.subscribe(e => {
    if (e.type === 'plan:progress') console.log(e.queue.tasks.map(t => t.taskId + ' ' + t.status).join(' · '));
  });
  const job = await runner.startRun({
    requirementId: 'live-check', stage: 'implement', taskQueue: true, cwd: root,
    requirementName: '独立目录文件传递测试', timeoutMs: 180000,
    stages: { tasks: { data: { tasks } } },
  });
  assert.ok(job.ok, job.error);
  const run = await job.done;
  assert.equal(run.status, 'completed', run.error || '队列异常');
  const queue = run.result.queue;
  for (const t of queue.tasks) assert.equal(t.status, 'done', t.taskId + ' ' + t.error);
  assert.equal(new Set(queue.tasks.map(t => t.runId)).size, 2);
  for (const file of ['first.txt', 'second.txt']) {
    assert.equal(git('show', queue.workspace.head + ':' + file), 'ready-' + sample);
    assert.equal((await readFile(path.join(queue.workspace.worktreePath, file), 'utf8')).trim(), 'ready-' + sample);
  }
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('status', '--porcelain', '--', '.', ':(exclude).mailuo-worktrees'), '');
  console.log('PASS · 两项任务使用独立运行 ID，前置改动可见，原工作区未变');
} finally {
  await runner.dispose();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
