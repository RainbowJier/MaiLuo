import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { hashArtifact } from '../shared/artifact-dag.mjs';
import { buildStagePrompt } from '../electron/main/analyzer.mjs';
import { createTaskRunnerPool } from './task-runner.mjs';
import { createTaskScheduler } from './task-scheduler.mjs';
import { createTaskMonitor } from './task-monitor.mjs';
import { priorPlan, recoverFiles, verifyRecovery } from './task-recovery.mjs';
import { snapshotTask } from './task-diff.mjs';

const exec = promisify(execFile);
export function taskFailureMessage(error) {
  const raw = String(error || '任务执行失败');
  return /user location is not supported for the API use/i.test(raw)
    ? '当前地区不支持此模型服务，请在 Pi 中选择可用的模型后重试。'
    : raw;
}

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
async function publish(workspace, child, task, beginPublish, review) {
  const target = workspace.worktreePath;
  const files = new Set(task.files.map(cleanFile));
  if (!child.audit?.ok) throw new Error('修改超出负责文件范围 ' + child.audit?.unauthorizedFiles.join('、'));
  const tree = review.tree;
  const changed = review.files.map(file => file.key);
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
      ...(params.stages.codeDesign?.data ? { codeDesign: params.stages.codeDesign.data } : {}),
      dbDesign: params.stages.dbDesign?.data, frontendRel: params.frontendRel, backendRel: params.backendRel,
    };
    const signature = hashArtifact({ requirementId, cwd: path.resolve(cwd), plan, context });
    const retry = params.retryTaskId || '';
    const recovery = params.recovery;
    if (recovery && (!retry || !params.resumeRunId)) throw new Error('恢复需要指定历史任务');
    const priorSignature = recovery ? hashArtifact({requirementId,cwd:path.resolve(cwd),
      plan:priorPlan(plan,retry,recovery),context}) : signature;
    let previous = null;
    if (params.resumeRunId) {
      const previousStatus = previousRun?.status ?? store?.getRun?.(params.resumeRunId)?.status;
      if (!['completed', 'failed', 'canceled'].includes(previousStatus)) {
        throw new Error('历史队列仍在运行或记录不可用，无法重试');
      }
      const events = store?.getRunEvents?.(params.resumeRunId) || [];
      const last = events.findLastIndex(e => e.type === 'plan:progress');
      previous = previousRun?.result?.queue || events[last]?.payload?.queue;
      if (!previous || previous.signature !== priorSignature) throw new Error('历史队列不可用或蓝图已变更，请重新运行');
      // SQLite closes orphaned parent runs on restart. Their last task snapshot
      // can still say running, but no worker owns those attempts anymore.
      const latest = new Map();
      for (const event of events.slice(last + 1)) {
        if (event.type === 'plan:activity') latest.set(event.payload.childId, event.payload.activity);
      }
      previous = {
        ...previous,
        tasks: previous.tasks.map(t => t.status === 'running'
          ? { ...t, activity: latest.get(t.runId) || t.activity, status: 'canceled', error: '上次执行中断，等待重试' }
          : t),
      };
      if (retry && !previous.tasks.some(t => t.taskId === retry && ['canceled', 'failed', 'partial'].includes(t.status))) {
        throw new Error('当前任务无需重试');
      }
    }
    return async ({ signal, provider, emit }) => {
      const repoRoot = await git(cwd, 'rev-parse', '--show-toplevel');
      const prefix = await git(cwd, 'rev-parse', '--show-prefix');
      // Project roots can be subdirectories of a monorepo. Keep Pi in the
      // corresponding subdirectory but audit every change from the Git root.
      const scopedProvider = (report,taskId,files) => ({
        id: provider.id,
        async *execute(spec, abort) {
          const root = await realpath(spec.cwd);
          const project = await realpath(path.join(root, prefix));
          if (path.relative(root, project).startsWith('..') || path.isAbsolute(path.relative(root, project))) {
            throw new Error('项目子目录超出独立工作目录');
          }
          const observe = createTaskMonitor(project, report);
          const recovering = recovery && taskId===retry;
          if (recovering) {
            const record = previous.tasks.find(t=>t.taskId===retry);
            const install = recovery.mode==='install';
            const snapshot = await recoverFiles({record,repoRoot,root,files,allowEmpty:install});
            const prepareOnly = install && !snapshot.files.length;
            const check = install || recovery.mode==='adopt'
              ? await verifyRecovery(project,context,recovery.check,abort,cwd,{install,prepareOnly}) : null;
            // An install by itself cannot complete a coding task. Retry the model below.
            if (check && (!prepareOnly || check.status!=='passed')) {
              const ok = check.status==='passed';
              const summary = check.log.match(/Tests run: [^\r\n]+/g)?.at(-1);
              const detail = ok ? summary || '命令执行成功' : check.log.slice(-1600);
              const notes = '接续 '+snapshot.files.length+' 个文件，'+check.command+' · '+check.status+'\n'+detail;
              yield {type:'result',structuredOutput:{results:[{taskId,status:ok?'done':'partial',notes}]}};
              return;
            }
            const contextNote = prepareOnly ? '依赖已安装，请重新实现任务。' : '已恢复上一轮改动。';
            spec = {...spec,userPrompt:spec.userPrompt+'\n'+contextNote+'上次失败摘要和用户补充：'+
              JSON.stringify({reason:String(record.error||'').slice(-2000),notes:recovery.notes})};
          }
          for await (const event of provider.execute({ ...spec, cwd: project }, abort)) {
            if (event) observe(event);
            yield event;
          }
        },
      });
      let workspace;
      let publication = Promise.resolve();
      let queue;
      const scheduler = createTaskScheduler({
        plan, concurrency: maxConcurrency, previous: previous?.tasks, retryTaskId: retry,
        onEvent(event) {
          if (event.type === 'task:activity') {
            emit({ type: 'plan:activity', taskId: event.taskId, childId: event.runId, activity: event.activity });
            return;
          }
          queue = { ...event.snapshot, signature, runId, workspace: { ...workspace } };
          emit({ type: 'plan:progress', queue, taskId: event.taskId });
        },
        async execute(task, { runId: childId, signal: stop, beginPublish, report }) {
          const prompt = buildStagePrompt('implement', { ...context, requirementName: params.requirementName, tasks: { tasks: [task] } })
            + '\n本次只处理任务 ' + JSON.stringify(task.id)
            + '，前置改动已在当前工作目录。只使用当前工作目录的相对路径，禁止更改其他任务或创建 Git 提交。'
            + '仅返回一条与本次任务编号匹配的 results。无法执行的验证写入 nextSteps，不得声称通过。';
          const jobFiles = task.files.map(f => prefix + cleanFile(f));
          const job = workers.submit({
            provider: scopedProvider(report,task.id,jobFiles), runId: childId, requirementId: childId, stage: 'implement',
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
          if (!child.worktree || stop.aborted) return { ...location, status: 'failed', notes: taskFailureMessage(child.error) };
          const review = await snapshotTask(child.worktree, jobFiles, prefix);
          location.review = review;
          location.filesChanged = review.files.map(f => f.name);
          if (child.status !== 'completed' && retry===task.id && recovery && !review.files.length) {
            // Keep the editable source reachable when restoration failed before copying any file.
            const original = previous.tasks.find(t=>t.taskId===retry);
            return {...original.result,status:'failed',notes:taskFailureMessage(child.error),recoverySource:original.result.recoverySource || original.runId};
          }
          if (child.status !== 'completed') return { ...location, status: 'failed', notes: taskFailureMessage(child.error) };
          const item = child.result.results[0];
          const result = { ...item, ...location, nextSteps: child.result.nextSteps };
          if (item.status === 'done') {
            const saving = publication.then(() => {
              stop.throwIfAborted();
              return publish(workspace, child.worktree, { ...task, files: jobFiles }, beginPublish, review);
            });
            publication = saving.catch(() => {});
            try { result.filesChanged = (await saving).map(file => file.slice(prefix.length)); }
            catch (err) { return { ...result, status: 'failed', notes: err.message }; }
          }
          return result;
        },
      });
      signal.throwIfAborted();
      let baseRef = previous?.workspace.head || 'HEAD';
      if (params.preflightBase != null) {
        const actual = await git(cwd, 'rev-parse', '--verify', `${baseRef}^{commit}`);
        if (params.preflightBase !== actual) throw new Error('预检后 Git 基准已变化，请重新执行检查');
        baseRef = actual;
      }
      const info = await worktreeManager.createWorktree({
        repoRoot, runId, slug: 'plan', baseRef,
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
