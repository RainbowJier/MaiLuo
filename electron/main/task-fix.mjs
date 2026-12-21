import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { realpath, lstat, readFile, writeFile, rename, unlink, chmod } from 'node:fs/promises';
import path from 'node:path';
import { readTaskDiff } from '../../daemon/task-diff.mjs';
import { reviewInput, validateFindings, reviewTaskFile } from './task-review.mjs';

const exec = promisify(execFile);
const hash = s => createHash('sha256').update(s).digest('hex');
async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['--literal-pathspecs', ...args], {
    cwd, windowsHide:true, timeout:15000, encoding:'buffer', maxBuffer:1024*1024,
  });
  return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(stdout);
}
function check(ok) {
  if (!ok) throw new Error('修复条件已变化，请检查计划目录、文件内容与任务快照。');
}

// Re-resolve the published file for each operation. Never accept a renderer path.
async function target(session, p) {
  const data = session.stages.implement.data;
  const { queue } = data;
  const record = queue.tasks.find(t => t.runId === p.runId);
  const review = record?.result?.review;
  const file = review?.files[p.fileIndex];
  check(!data.pending && record?.status === 'done' && file && !file.outside && file.kind !== 'deleted'
    && /^[a-zA-Z0-9_-]+$/.test(queue.runId) && Number.isInteger(p.fileIndex));
  const { patch } = await readTaskDiff(session, p);
  check(patch);
  const root = await realpath((await git(session.projectRoot,'rev-parse','--show-toplevel')).trimEnd());
  const cwd = await realpath(queue.workspace.worktreePath);
  const key = file.key;
  check(!path.relative(path.join(root,'.mailuo-worktrees',queue.runId),cwd)
    && (await git(cwd,'symbolic-ref','--short','HEAD')).trim() === 'mailuo/plan-' + queue.runId
    && (await git(cwd,'rev-parse','HEAD')).trim() === queue.workspace.head
    && !/[\\:\x00-\x1f]/.test(key) && key.split('/').every(x => x && !['.','..','.git','.mailuo-worktrees'].includes(x.toLowerCase())));
  const prefix = (await git(session.projectRoot,'rev-parse','--show-prefix')).trimEnd();
  const task = session.stages.tasks.data.tasks.find(t => t.id === record.taskId);
  check(task?.files?.some(name => prefix + name.trim().replaceAll('\\','/').replace(/^\.\//,'') === key));
  const dest = path.join(cwd,key);
  const stat = await lstat(dest);
  check(stat.isFile() && stat.size <= 1024*1024 && !path.relative(dest,await realpath(dest)));
  const original = await git(cwd,'cat-file','blob',review.tree + ':' + key);
  check(!original.includes('\0') && !(await git(cwd,'diff','--cached','--name-only',review.tree,'--',key)));
  const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await readFile(dest));
  return { dest, mode:stat.mode, original, text, file, patch, head:queue.workspace.head };
}

export async function proposeFix(session,p,provider,signal) {
  const t = await target(session,p);
  const input = reviewInput(session,p,t.patch);
  const raw = t.file.assessment?.findings?.[p.fixIndex];
  check(raw?.side === 'new' && !raw.ignored);
  const [finding] = validateFindings({findings:[raw]},input);
  const crlf = t.text !== t.original;
  check(!t.file.fix && (!crlf || t.text === t.original.replace(/\r?\n/g,'\r\n')));
  const lines = t.text.split('\n');
  const index = finding.line - 1;
  const before = lines[index].replace(/\r$/,'');
  check(before === input.lines.find(([s,n]) => s === '+' && n === finding.line)[2].replace(/\r$/,''));
  const after = await reviewTaskFile(provider,input,signal,finding);
  check(after !== before);
  lines[index] = after + (lines[index].endsWith('\r') ? '\r' : '');
  const output = lines.join('\n');
  const preview = { line:finding.line, before, after, title:finding.title, crlf,
    base:hash(t.text), digest:hash(output), head:t.head };
  return { preview, output, dest:t.dest, context:hash(JSON.stringify(input)) };
}

const writing = new Set();
export async function changeFix(session,p,proposal) {
  const t = await target(session,p);
  const undo = p.action === 'undo';
  const fix = undo ? t.file.fix : proposal?.preview;
  check(fix && fix.head === t.head && hash(t.text) === (undo ? fix.digest : fix.base));
  if (!undo) check(proposal.dest === t.dest && !t.file.fix &&
    proposal.context === hash(JSON.stringify(reviewInput(session,p,t.patch))));
  const output = undo ? (fix.crlf ? t.original.replace(/\r?\n/g,'\r\n') : t.original) : proposal.output;
  check(hash(output) === (undo ? fix.base : fix.digest) && !writing.has(t.dest));
  writing.add(t.dest);
  const tmp = t.dest + '.' + randomUUID();
  try {
    await writeFile(tmp,output,{flag:'wx',mode:t.mode});
    await chmod(tmp,t.mode);
    check(!path.relative(t.dest,await realpath(t.dest)) && hash(await readFile(t.dest)) === hash(t.text));
    await rename(tmp,t.dest);
    return {fix:undo ? null : fix};
  } finally {
    writing.delete(t.dest);
    await unlink(tmp).catch(() => {});
  }
}
