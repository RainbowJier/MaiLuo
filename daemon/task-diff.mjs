import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const exec = promisify(execFile);
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
async function git(cwd, args, env = process.env, maxBuffer = 8 * 1024 * 1024) {
  const { stdout } = await exec('git', ['--literal-pathspecs', ...args], {
    cwd, env, maxBuffer, timeout: 30000, windowsHide: true, encoding: 'buffer',
  });
  return stdout.toString('utf8');
}

// Snapshot all non-ignored changes including new files, without touching the
// task's index. Keep the tree reachable for as long as this worktree exists.
export async function snapshotTask(treeInfo, allowed, prefix = '', retain = true) {
  const { worktreePath: cwd, baseCommit: base } = treeInfo;
  if (!sha.test(base)) throw new Error('任务基准无效');
  const dir = await mkdtemp(path.join(tmpdir(), 'mailuo-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
    await git(cwd, ['read-tree', base], env);
    await git(cwd, ['add', '-A'], env);
    const tree = (await git(cwd, ['write-tree'], env)).trim();
    if (retain) await git(cwd, ['update-ref', 'refs/worktree/mailuo-review', tree]);
    const raw = await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--raw', '-z', base, tree, '--']);
    const parts = raw.split('\0');
    const files = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const key = parts[i + 1];
      const status = parts[i].split(' ').at(-1);
      files.push({ key, name: key.startsWith(prefix) ? key.slice(prefix.length) : key,
        kind: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified',
        outside: !allowed.includes(key) });
    }
    return { base, tree, files };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Only resolve recorded IDs. The renderer cannot supply a path or revision.
export async function readTaskDiff(session, { runId, fileIndex }) {
  const tasks = session?.stages?.implement?.data?.queue?.tasks;
  const result = tasks?.find(t => t.runId === runId)?.result;
  const review = result?.review;
  const file = review?.files?.[fileIndex];
  if (!Number.isInteger(fileIndex) || !file || !sha.test(review.base) || !sha.test(review.tree)
      || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw new Error('未找到任务文件记录');
  const root = (await git(session.projectRoot, ['rev-parse', '--show-toplevel'])).trimEnd();
  const expected = path.join(await realpath(root), '.mailuo-worktrees', runId);
  const cwd = await realpath(result.worktreePath);
  if (path.relative(expected, cwd) || (await git(cwd, ['rev-parse', '--verify', 'refs/worktree/mailuo-review'])).trim() !== review.tree) {
    throw new Error('任务快照已变更');
  }
  const patch = await git(cwd, ['diff', '--no-color', '--no-ext-diff', '--no-textconv',
    '--no-renames', '--unified=4', review.base, review.tree, '--', file.key], process.env, 512 * 1024);
  if (!patch) throw new Error('文件快照不可用');
  if (/^Binary files /m.test(patch) || patch.includes('\uFFFD')) return { binary: true };
  if (patch.split('\n').length > 4000) return { large: true };
  return { patch };
}
