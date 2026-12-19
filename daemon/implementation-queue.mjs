import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { hashArtifact } from '../shared/artifact-dag.mjs';
import { buildStagePrompt } from '../electron/main/analyzer.mjs';
import { createTaskRunnerPool } from './task-runner.mjs';
import { createTaskScheduler } from './task-scheduler.mjs';

const exec = promisify(execFile);
async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['--literal-pathspecs', ...args], {
    cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trimEnd();
}

function cleanFile(file) {
  const name = file.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (/[\x00-\x1f:*?]/.test(name) || name.split('/').some(seg =>
    !seg || ['.', '..', '.git', '.mailuo-worktrees'].includes(seg.toLowerCase()))) {
    throw new Error('需要具体的项目相对文件路径 ' + file);
  }
  return name;
}

// A child sees the latest integrated tree at dispatch time. Serialize publication
// only, so siblings never overwrite one another's index or working files.
async function publish(workspace, child, task, beginPublish) {
  const cwd = child.worktreePath;
  const target = workspace.worktreePath;
  const files = new Set(task.files.map(cleanFile));
  if (!child.audit?.ok) throw new Error('修改超出负责文件范围 ' + child.audit?.unauthorizedFiles.join('、'));
  await git(cwd, 'add', '-A');
  const tree = await git(cwd, 'write-tree');
  const changed = (await git(cwd, 'diff', '--name-only', '-z', '--no-renames', child.baseCommit, tree)).split('\0').filter(Boolean);
  for (const file of changed) {
    if (!files.has(file)) throw new Error('未授权文件 ' + file);
  }
  if (!changed.length) return [];
  if (await git(target, 'status', '--porcelain') || await git(target, 'rev-parse', 'HEAD') !== workspace.head) {
    throw new Error('汇总目录已被修改，请保留现场并检查');
  }
  beginPublish();
  await git(target, 'restore', '--source=' + tree, '--staged', '--worktree', '--', ...changed);
  const newTree = await git(target, 'write-tree');
  const commit = await git(target, '-c', 'user.name=MaiLuo', '-c', 'user.email=queue@mailuo.local',
    'commit-tree', newTree, '-p', workspace.head, '-m', task.id + ' ' + task.title);
  await git(target, 'update-ref', 'HEAD', commit, workspace.head);
  workspace.head = commit;
  return changed;
}

export function createImplementationQueue({ worktreeManager, maxConcurrency, store }) {
  const workers = createTaskRunnerPool({ maxConcurrency, worktreeManager });
  const active = new Map();

  function cancelTask(parentId, taskId) {
    const ok = active.get(parentId)?.cancel(taskId) || false;
    return { ok, error: ok ? '' : '任务已结束或正在保存改动' };
  }

  function prepare({ runId, requirementId, cwd, params, validate, previousRun }) {
    if (!worktreeManager || !cwd || !/^[a-zA-Z0-9_-]{1,96}$/.test(runId)) throw new Error('工作目录或计划 ID 无效');
    const plan = params.stages?.tasks?.data;
    if (!plan?.tasks?.length) throw new Error('任务计划为空');
    for (const t of plan.tasks) {
      if (!t?.id?.trim() || t.id !== t.id.trim() || !t.title?.trim()) throw new Error('任务编号或标题无效');
      for (const file of t.files || []) cleanFile(file);
    }
    const context = {
      notes: params.notes,
      dbDesign: params.stages.dbDesign?.data, frontendRel: params.frontendRel, backendRel: params.backendRel,
    };
    const signature = hashArtifact({ requirementId, cwd: path.resolve(cwd), plan, context });
    const retry = params.retryTaskId || '';
    let previous = null;
    if (params.resumeRunId) {
      const events = store?.getRunEvents?.(params.resumeRunId) || [];
      previous = previousRun?.result?.queue || events.findLast(e => e.type === 'plan:progress')?.payload?.queue;
      if (!previous || previous.signature !== signature) throw new Error('历史队列不可用或蓝图已变更，请重新运行');
      if (retry && !previous.tasks.some(t => t.taskId === retry && ['canceled', 'failed', 'partial'].includes(t.status))) {
        throw new Error('当前任务无需重试');
      }
    }
    return async ({ signal, provider, emit }) => {
      const repoRoot = await git(cwd, 'rev-parse', '--show-toplevel');
      const prefix = await git(cwd, 'rev-parse', '--show-prefix');
      // Project roots can be subdirectories of a monorepo. Keep Pi in the
      // corresponding subdirectory but audit every change from the Git root.
      const scopedProvider = {
        id: provider.id,
        async *execute(spec, abort) {
          const root = await realpath(spec.cwd);
          const project = await realpath(path.join(root, prefix));
          if (path.relative(root, project).startsWith('..') || path.isAbsolute(path.relative(root, project))) {
            throw new Error('项目子目录超出独立工作目录');
          }
          yield* provider.execute({ ...spec, cwd: project }, abort);
        },
      };
      let workspace;
      let publication = Promise.resolve();
      let queue;
      const scheduler = createTaskScheduler({
        plan, concurrency: maxConcurrency, previous: previous?.tasks, retryTaskId: retry,
        onEvent(event) {
          queue = { ...event.snapshot, signature, runId, workspace: { ...workspace } };
          emit({ type: 'plan:progress', queue, taskId: event.taskId });
        },
        async execute(task, { runId: childId, signal: stop, beginPublish }) {
          const prompt = buildStagePrompt('implement', { ...context, requirementName: params.requirementName, tasks: { tasks: [task] } })
            + '\n本次只处理任务 ' + JSON.stringify(task.id)
            + '，前置改动已在当前工作目录。只使用当前工作目录的相对路径，禁止更改其他任务或创建 Git 提交。'
            + '仅返回一条与本次任务编号匹配的 results。无法执行的验证写入 nextSteps，不得声称通过。';
          const jobFiles = task.files.map(f => prefix + cleanFile(f));
          const job = workers.submit({
            provider: scopedProvider, runId: childId, requirementId: childId, stage: 'implement',
            repoRoot, baseRef: workspace.head, allowedFiles: jobFiles,
            slug: task.id, userPrompt: prompt, session: { mode: 'ephemeral' },
            toolPolicy: { mode: task.files.length ? 'scoped-write' : 'read-only' }, timeoutMs: 3600000, maxRepairs: 0,
            validate(candidate, text) {
              const check = validate(candidate, text);
              if (!check.ok) return check;
              const rows = check.data.results;
              return rows.length === 1 && rows[0].taskId === task.id ? check :
                { ok: false, errors: [{ message: '返回的任务编号与当前任务不匹配' }] };
            },
          });
          if (!job.ok) throw new Error(job.error);
          const abort = () => workers.cancel(childId);
          stop.addEventListener('abort', abort, { once: true });
          const child = await job.done;
          stop.removeEventListener('abort', abort);
          const location = { worktreePath: child.worktree?.worktreePath, branch: child.worktree?.branch };
          if (child.status !== 'completed') return { ...location, status: 'failed', notes: child.error };
          const item = child.result.results[0];
          const result = { ...item, ...location, nextSteps: child.result.nextSteps, filesChanged: child.worktree.audit.changedFiles };
          if (item.status === 'done') {
            const saving = publication.then(() => {
              stop.throwIfAborted();
              return publish(workspace, child.worktree, { ...task, files: jobFiles }, beginPublish);
            });
            publication = saving.catch(() => {});
            try { result.filesChanged = (await saving).map(file => file.slice(prefix.length)); }
            catch (err) { return { ...result, status: 'failed', notes: err.message }; }
          }
          return result;
        },
      });
      signal.throwIfAborted();
      const info = await worktreeManager.createWorktree({
        repoRoot, runId, slug: 'plan', baseRef: previous?.workspace.head || 'HEAD',
      });
      workspace = { worktreePath: info.worktreePath, branch: info.branch, head: info.baseCommit };
      signal.throwIfAborted();
      active.set(runId, scheduler);
      const cancel = () => scheduler.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        scheduler.start();
        const final = await scheduler.whenIdle();
        const results = final.tasks.filter(t => t.status !== 'blocked').map(t => ({
          taskId: t.taskId, status: t.status === 'canceled' ? 'failed' : t.status,
          filesChanged: t.result?.filesChanged || [], notes: t.result?.notes || t.error,
        }));
        const done = results.filter(t => t.status === 'done').length;
        return { summary: '已完成 ' + done + ' / ' + plan.tasks.length + ' 项任务',
          results, nextSteps: final.tasks.flatMap(t => t.result?.nextSteps || []), queue };
      } finally {
        active.delete(runId);
        signal.removeEventListener('abort', cancel);
      }
    };
  }
  return { prepare, cancelTask, dispose: workers.dispose };
}
