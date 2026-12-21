import { realpath, lstat, cp } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { snapshotTask } from './task-diff.mjs';
import { runCheck } from '../electron/main/task-verify.mjs';

const exec = promisify(execFile);
async function git(cwd,...args) {
  return (await exec('git',['--literal-pathspecs',...args],{cwd,windowsHide:true,timeout:30000})).stdout.trimEnd();
}

// Compare the original signed plan after removing only the explicitly appended paths.
export function priorPlan(plan,id,recovery) {
  const prior = structuredClone(plan);
  const task = prior.tasks.find(t=>t.id===id);
  const extra = recovery.extraFiles;
  if (!task || !Array.isArray(extra) || extra.length > 30 ||
      !['adopt','retry'].includes(recovery.mode) || !['maven','build','test'].includes(recovery.check)
      || typeof recovery.notes !== 'string' || recovery.notes.length > 4000)
    throw new Error('恢复参数无效');
  if (extra.length && JSON.stringify(task.files.splice(-extra.length)) !== JSON.stringify(extra))
    throw new Error('只能追加明确批准的文件');
  return prior;
}

export async function recoverFiles({record,repoRoot,root,files}) {
  const sourceId = record?.result?.recoverySource || record?.runId;
  if (!record?.result?.worktreePath || !/^[\w-]+$/.test(sourceId)) throw new Error('缺少原任务目录');
  const source = await realpath(record.result.worktreePath);
  if (path.relative(path.join(await realpath(repoRoot),'.mailuo-worktrees',sourceId),source)
      || path.relative(source,await git(source,'rev-parse','--show-toplevel')))
    throw new Error('原任务目录不匹配');
  const base = record.result.review?.base || await git(source,'rev-parse','HEAD');
  const snapshot = await snapshotTask({worktreePath:source,baseCommit:base},files,'',false);
  if (!snapshot.files.length) throw new Error('原任务没有可接续的改动');
  for (const f of snapshot.files) {
    if (f.outside) throw new Error('请先批准额外文件 '+f.key);
    if (await git(root,'diff','--name-only',base,'HEAD','--',f.key))
      throw new Error('汇总分支已修改同一文件，请先核对 '+f.key);
  }
  await git(root,'restore','--source='+snapshot.tree,'--worktree','--',...snapshot.files.map(f=>f.key));
  return snapshot;
}

export async function verifyRecovery(project,context,check,signal,sourceProject) {
  const java = check==='maven';
  const dir = java ? context.backendRel : context.frontendRel;
  const sub = java ? 'backend' : 'frontend';
  const file = java ? 'pom.xml' : 'package.json';
  const fallback = await lstat(path.join(project,sub,file)).catch(()=>null);
  const cwd = path.resolve(project,dir==='(根目录)' ? '.' : dir || (fallback ? sub : '.'));
  const rel = path.relative(project,cwd);
  const manifest = path.join(cwd,file);
  if (rel.startsWith('..') || path.isAbsolute(rel) || path.relative(cwd,await realpath(cwd))
      || !(await lstat(manifest)).isFile()) throw new Error('验证目录不可用');
  if (!java && sourceProject) {
    const modules = path.join(sourceProject,rel,'node_modules');
    const dest = path.join(cwd,'node_modules');
    if ((await lstat(modules).catch(()=>null))?.isDirectory() && !path.relative(modules,await realpath(modules)) &&
        !(await lstat(dest).catch(()=>null))) {
      await cp(modules,dest,{recursive:true,force:false,errorOnExist:true});
    }
  }
  const command = java ? 'mvn -B verify' : check==='build' ? 'npm run build' : 'npm test';
  const result = await runCheck({id:check,command,cwd},signal);
  signal.throwIfAborted();
  return {...result,command};
}
