import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_BYTES = 50 * 1024 * 1024;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const queueOf = session => session.stages?.implement?.data?.queue;
const omitted = new Set(['requirementHistory', 'requirementCheckpoints', 'checkpoints', 'logs', 'terminalLog', 'terminalOutput', 'sensitiveLogs']);
function snapshot(session) {
  const data = Object.fromEntries(Object.entries(session).filter(([key]) => !omitted.has(key)));
  if (data.status === 'running' || data.stages?.implement?.data?.pending || queueOf(data)?.tasks?.some(t => t.status === 'running')) {
    throw fail('BUSY', '请等待当前需求运行结束。');
  }
  return JSON.parse(JSON.stringify(data));
}
function identity(session) {
  if (!session?.id && session?.id !== 0) throw fail('INVALID_SESSION', '需求编号无效。');
  return hash([session.id, session.historyId || session.claudeId || session.daemonRequirementId]);
}
async function git(cwd, ...args) {
  try {
    const result = await exec('git', ['--literal-pathspecs', ...args], {
      cwd, windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return result.stdout.replace(/[\r\n]+$/, '');
  } catch {
    throw fail('GIT_ERROR', 'Git 操作失败，请检查分支、历史提交和工作区状态。');
  }
}
const statIfExists = file => lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
export async function readRepository(repoRoot) {
  if (!path.isAbsolute(repoRoot || '')) throw fail('INVALID_REPO', '请选择 Git 项目目录。');
  const project = await realpath(repoRoot);
  const [top, branch, head, prefix] = await Promise.all([
    git(project,'rev-parse','--show-toplevel'), git(project,'symbolic-ref','--quiet','--short','HEAD'),
    git(project,'rev-parse','--verify','HEAD^{commit}'), git(project,'rev-parse','--show-prefix'),
  ]);
  const root = await realpath(top);
  const [dir, common, status] = await Promise.all([
    git(root,'rev-parse','--absolute-git-dir'), git(root,'rev-parse','--git-common-dir'),
    git(project,'status','--porcelain=v1','-z','--untracked-files=no','--ignore-submodules=none','--','.'),
  ]);
  const operations = ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','BISECT_LOG','sequencer','index.lock'];
  const operation = (await Promise.all(operations.map(name => statIfExists(path.join(dir,name))))).some(Boolean);
  return { project, root, common: await realpath(path.resolve(root,common)), prefix, branch, head, status, operation };
}

async function directory(storageDir, session, repo, create = false) {
  if (!path.isAbsolute(storageDir || '')) throw fail('INVALID_STORAGE','历史目录无效。');
  const relative = path.relative(repo.root,storageDir);
  if (!relative || (!relative.startsWith('..'+path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    throw fail('INVALID_STORAGE','请将历史快照保存在仓库之外。');
  }
  const scope = hash([repo.common,repo.project,identity(session)]);
  const dest = path.resolve(storageDir,'requirement-history',scope);
  let current = path.parse(dest).root;
  for (const part of dest.slice(current.length).split(path.sep)) {
    current = path.join(current,part);
    if (create) await mkdir(current,{mode:0o700}).catch(e => { if (e.code !== 'EEXIST') throw e; });
    const st = await statIfExists(current);
    if (!st) return null;
    if (!st.isDirectory() || st.isSymbolicLink()) throw fail('UNSAFE_STORAGE','历史目录含链接或无效路径。');
  }
  return dest;
}
async function readNode(dir, id, session, repo) {
  if (!ID.test(id || '')) throw fail('INVALID_ID','历史节点编号无效。');
  if (!dir) throw fail('NOT_FOUND','找不到历史节点。');
  const file = path.join(dir,id+'.json');
  const st = await statIfExists(file);
  if (!st?.isFile() || st.nlink !== 1 || st.size > MAX_BYTES) throw fail('UNSAFE_STORAGE','历史文件缺失或不安全。');
  const handle = await open(file,constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const { digest, ...data } = JSON.parse(await handle.readFile('utf8'));
    if (data.version !== 1 || digest !== hash(data) || data.node?.id !== id || !SHA.test(data.node.head) ||
        data.project !== repo.project || data.common !== repo.common || identity(data.session) !== identity(session)) {
      throw fail('CORRUPT_CHECKPOINT','历史节点已损坏或不属于当前需求。');
    }
    return data;
  } finally { await handle.close(); }
}

// A plan belongs to a separate worktree. Restore its reference only if the original
// commit and local changes still match; never overwrite or delete other worktrees.
async function planState(session, repo) {
  const q = queueOf(session);
  if (!q?.workspace) return null;
  const { worktreePath, head } = q.workspace;
  if (!/^[\w-]{1,96}$/.test(q.runId) || !SHA.test(head) || !worktreePath ||
      path.relative(path.join(repo.root,'.mailuo-worktrees',q.runId),await realpath(worktreePath)) ||
      await git(worktreePath,'rev-parse','HEAD') !== head ||
      await git(worktreePath,'symbolic-ref','--short','HEAD') !== 'mailuo/plan-'+q.runId) {
    throw fail('PLAN_CHANGED','计划工作目录或提交已变化。');
  }
  const tracked = await git(worktreePath,'diff','--binary','--no-ext-diff','--no-textconv',head,'--');
  const staged = await git(worktreePath,'diff','--cached','--binary','--no-ext-diff','--no-textconv',head,'--');
  if (await git(worktreePath,'ls-files','--others','--exclude-standard','-z')) throw fail('PLAN_CHANGED','计划目录有未跟踪文件，请先核对。');
  return {runId:q.runId,head,digest:hash([tracked,staged])};
}

export async function createRequirementCheckpoint({storageDir,session,repoRoot,reason='手动保存'}) {
  const copy = snapshot(session);
  const repo = await readRepository(repoRoot);
  if (repo.status || repo.operation) throw fail('DIRTY_REPO','工作区有未提交的修改或 Git 操作，请先处理。');
  const dir = await directory(storageDir,copy,repo,true);
  const plan = await planState(copy,repo);
  const node = {id:randomUUID(),createdAt:new Date().toISOString(),reason,stage:copy.stage || 'discuss',
    branch:repo.branch,head:repo.head,version:copy.discussion?.version || 0,plan:plan?.head || null};
  const data = {version:1,node,project:repo.project,common:repo.common,plan,session:copy};
  const content = JSON.stringify({...data,digest:hash(data)});
  if (Buffer.byteLength(content)>MAX_BYTES) throw fail('SIZE_LIMIT','需求过大，无法保存历史节点。');
  if (hash(await readRepository(repoRoot)) !== hash(repo)) throw fail('REPO_CHANGED','保存期间 Git 状态变化，请重试。');
  const file = path.join(dir,node.id+'.json');
  const handle = await open(file,'wx',0o600);
  try { await handle.writeFile(content); await handle.sync(); }
  catch (error) { await handle.close(); await unlink(file).catch(()=>{}); throw error; }
  await handle.close();
  return node;
}
export async function listRequirementCheckpoints({storageDir,session,repoRoot}) {
  const repo = await readRepository(repoRoot);
  const dir = await directory(storageDir,session,repo);
  if (!dir) return [];
  const nodes = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.json') || !ID.test(name.slice(0,-5))) continue;
    const data = await readNode(dir,name.slice(0,-5),session,repo);
    nodes.push(data.node);
  }
  return nodes.sort((a,b)=>b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

async function changes(root,from,to) {
  const raw = (await git(root,'diff','--no-renames','--name-status','-z',from,to,'--')).split('\0');
  const files = [];
  for (let i=0;i+1<raw.length;i+=2) files.push({action:({A:'add',D:'delete',M:'modify',T:'modify'})[raw[i]],path:raw[i+1]});
  return files;
}
// Only follow first-parent edges recorded by this requirement. The target tree
// may be restored again after a compensating commit, including the safety copy.
async function recordEdge(dir, repo, from, to, files) {
  if (!SHA.test(from) || !SHA.test(to) || await git(repo.root,'rev-parse',to+'^1') !== from) {
    throw fail('INVALID_EDGE','交付提交与预览不符。');
  }
  const entry = {from,to,branch:repo.branch,files:files.map(f=>f.path).sort()};
  const file = path.join(dir,`edge-${to}.json`);
  const handle = await open(file,'wx',0o600).catch(async error => {
    if (error.code !== 'EEXIST') throw error;
    const previous = await readEdge(dir,repo,to);
    if (hash(previous) !== hash(entry)) throw fail('INVALID_EDGE','交付记录不一致。');
    return null;
  });
  if (!handle) return;
  try { await handle.writeFile(JSON.stringify({entry,digest:hash(entry)})); await handle.sync(); }
  finally { await handle.close(); }
}
async function readEdge(dir, repo, head) {
  const file = path.join(dir,`edge-${head}.json`);
  const stat = await statIfExists(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4*1024*1024) throw fail('UNSAFE_STORAGE','交付记录无效。');
  const handle = await open(file,constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const {entry,digest} = JSON.parse(await handle.readFile('utf8'));
    if (digest !== hash(entry) || entry.to !== head || !SHA.test(entry.from) || entry.branch !== repo.branch ||
        await git(repo.root,'rev-parse',head+'^1') !== entry.from) throw fail('INVALID_EDGE','交付记录已变化。');
    return entry;
  } finally { await handle.close(); }
}
export async function recordRequirementDelivery({storageDir,session,from,to}) {
  const repo = await readRepository(session.projectRoot);
  if (repo.head !== from || repo.status || repo.operation || !SHA.test(to)) throw fail('REPO_CHANGED','交付基准已改变。');
  const files = await changes(repo.root,from,to);
  const allowed = allowedPaths(repo,session);
  if (files.some(f=>!allowed.has(f.path))) throw fail('OUTSIDE_SCOPE','交付含未批准的文件。');
  const dir = await directory(storageDir,session,repo,true);
  await recordEdge(dir,repo,from,to,files);
}
function allowedPaths(repo,session) {
  return new Set((session.stages?.tasks?.data?.tasks || []).flatMap(t=>(t.files||[]).map(f=>repo.prefix+f.replaceAll('\\','/').replace(/^\.\//,''))));
}
async function checkCode(repo, target, session, issues, dir) {
  const issue = (code,message) => { issues.push({code,message}); return []; };
  if (repo.head === target.head) return [];
  const allowed = new Set();
  let cursor = repo.head;
  while (cursor !== target.head) {
    const edge = await readEdge(dir,repo,cursor);
    if (!edge) break;
    for (const file of edge.files) allowed.add(file);
    cursor = edge.from;
  }
  if (cursor !== target.head) {
    const q = queueOf(session);
    const delivery = q?.delivery;
    const parents = (await git(repo.root,'rev-list','--parents','-n','1',repo.head)).split(' ');
    if (cursor !== repo.head || !delivery || delivery.commit !== repo.head || delivery.target !== repo.branch ||
        parents.length !== 3 || parents[1] !== target.head || !SHA.test(q.workspace?.head)) {
      return issue('HEAD_MISMATCH','当前分支包含未关联的提交，无法只撤销该需求。请选择其他历史节点。');
    }
    if (parents[2] !== q.workspace.head) {
      const fix = (await git(repo.root,'rev-list','--parents','-n','1',parents[2])).split(' ');
      if (fix.length !== 2 || fix[1] !== q.workspace.head || await git(repo.root,'log','-1','--format=%s',parents[2]) !== 'Apply reviewed fixes') {
        return issue('UNKNOWN_SOURCE','交付提交与当前需求的计划不匹配。');
      }
    }
    for (const file of allowedPaths(repo,session)) allowed.add(file);
  }
  const files = await changes(repo.root,repo.head,target.head);
  for (const file of files) {
    if (!file.action || !allowed.has(file.path) || !file.path.startsWith(repo.prefix) || file.path.split('/').some(x=>!x || ['.','..','.git','.mailuo-worktrees'].includes(x.toLowerCase()))) {
      return issue('OUTSIDE_SCOPE','交付包含任务范围之外的文件，已阻止回滚。');
    }
    if (file.action !== 'add') continue;
    let dest = repo.root;
    for (const part of file.path.split('/')) {
      dest = path.join(dest,part);
      const st = await statIfExists(dest);
      if (st && (!st.isDirectory() || st.isSymbolicLink() || dest===path.join(repo.root,file.path))) {
        issues.push({code:'COLLISION',message:`本地已有同名文件或路径冲突：${file.path}`}); break;
      }
    }
  }
  return files;
}
async function inspect({storageDir,session,repoRoot,id}) {
  const current = snapshot(session);
  const repo = await readRepository(repoRoot);
  const dir = await directory(storageDir,session,repo);
  const data = await readNode(dir,id,session,repo);
  const issues = [];
  if (repo.status || repo.operation) issues.push({code:'DIRTY_REPO',message:'请先处理已跟踪文件的修改、暂存或进行中的 Git 操作。'});
  if (repo.branch !== data.node.branch) issues.push({code:'BRANCH_MISMATCH',message:'请切回保存节点时的分支。'});
  const plan = await planState(session,repo);
  try {
    if (hash(await planState(data.session,repo)) !== hash(data.plan)) throw fail('PLAN_CHANGED','计划目录的内容已改变。');
  } catch { issues.push({code:'PLAN_CHANGED',message:'目标计划工作树已修改或缺失，无法完整恢复。'}); }
  const files = await checkCode(repo,data.node,current,issues,dir);
  const documents = Object.fromEntries(['name','discussion','stages','guide','profile','draft','notes','openQuestions','stage'].map(key=>
    [key,{before:current[key]??null,after:data.session[key]??null}]));
  const token = hash([data,current,repo,plan,files,issues]);
  return {node:data.node,documents,files,issues,token,data,repo};
}
export async function previewRequirementCheckpoint(args) {
  const {data,repo,...preview} = await inspect(args);
  return preview;
}
export async function restoreRequirementCheckpoint(args) {
  const result = await inspect(args);
  if (!args.token || args.token !== result.token) throw fail('STALE_PREVIEW','状态已变化，请重新预览。');
  if (result.issues.length) throw fail(result.issues[0].code,result.issues[0].message);
  const {repo,node,data} = result;
  const oldHead = repo.head;
  let newHead = oldHead;
  if (oldHead !== node.head) {
    if (!args.beforeApply) throw fail('TRANSACTION_REQUIRED','代码回滚需要会话恢复事务。');
    // Only the proven first parent of this exact delivery can supply the tree.
    // A new child commit preserves the merge, the original plan and all other refs.
    const tree = await git(repo.root,'rev-parse',node.head+'^{tree}');
    newHead = await git(repo.root,'-c','user.name=MaiLuo','-c','user.email=delivery@mailuo.local',
      'commit-tree',tree,'-p',oldHead,'-m',`Revert requirement ${args.session.id} delivery ${oldHead.slice(0,12)}`);
  }
  await args.beforeApply?.({session:structuredClone(data.session),oldHead,newHead,branch:repo.branch});
  if ((await inspect(args)).token !== result.token) throw fail('STALE_PREVIEW','状态已变化，请重新预览。');
  if (newHead !== oldHead) {
    const dir = await directory(args.storageDir,args.session,repo);
    await recordEdge(dir,repo,oldHead,newHead,result.files);
    if (hash(await readRepository(args.repoRoot)) !== hash(repo)) throw fail('STALE_PREVIEW','项目状态已变化。');
    await git(repo.root,'merge','--ff-only','--no-overwrite-ignore',newHead);
  }
  return {session:data.session,...(newHead===oldHead?{}:{commit:newHead})};
}
