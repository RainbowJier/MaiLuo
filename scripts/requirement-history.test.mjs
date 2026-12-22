import test from 'node:test';
import {createRollbackService} from '../electron/main/requirement-rollback.mjs';
import {createJsonStore} from '../electron/main/json-store.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { recordRequirementDelivery, createRequirementCheckpoint, listRequirementCheckpoints, previewRequirementCheckpoint, restoreRequirementCheckpoint } from '../electron/main/requirement-history.mjs';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mailuo-history-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const repoRoot = path.join(base, 'repo');
  const storageDir = path.join(base, 'storage');
  await fs.mkdir(repoRoot);
  const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'base\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const session = { id: 42, claudeId: 'session-uuid', isRequirement: true, discussion: { text: 'old', history: [{ text: 'earlier' }] }, stages: { tasks: { data: [{ id: 'task', files: ['tracked.txt'] }] } }, guide: { goal: 'goal' }, profile: { scope: 'scope' }, draft: { a: 1 }, notes: 'notes', queue: { tasks: [{ id: 'task' }] }, requirementHistory: [{ secret: 'recursive' }], logs: ['secret'] };
  return { base, repoRoot, storageDir, git, session, args: { repoRoot, storageDir, session } };
}

const rejectsCode = (p, code) => assert.rejects(p, error => error.code === code);

test('empty history, exact document/session snapshot and restart', async t => {
  const f = await fixture(t);
  assert.deepEqual(await listRequirementCheckpoints(f.args), []);
  const node = await createRequirementCheckpoint(f.args);
  assert.deepEqual(await listRequirementCheckpoints(f.args), [node]);
  const current = structuredClone(f.session); current.discussion.text = 'new'; current.notes = 'changed';
  const args = { ...f.args, session: current, id: node.id };
  const preview = await previewRequirementCheckpoint(args);
  assert.equal(preview.documents.discussion.before.text, 'new');
  assert.equal(preview.documents.discussion.after.text, 'old');
  assert.deepEqual(preview.files, []); assert.deepEqual(preview.issues, []);
  const result = await restoreRequirementCheckpoint({ ...args, token: preview.token });
  const expected = structuredClone(f.session); delete expected.requirementHistory; delete expected.logs;
  assert.deepEqual(result.session, expected);
  assert.deepEqual(result.session.stages.tasks.data, f.session.stages.tasks.data);
  const restarted = await import(`../electron/main/requirement-history.mjs?restart=${Date.now()}`);
  assert.deepEqual(await restarted.listRequirementCheckpoints(f.args), [node]);
  assert.deepEqual((await restarted.restoreRequirementCheckpoint({ ...args, token: preview.token })).session, expected);
  assert.equal(f.git('rev-parse', 'HEAD'), node.head);
});

test('latest snapshots and identity isolation; stale token detects changes', async t => {
  const f = await fixture(t);
  const first = await createRequirementCheckpoint(f.args);
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = await createRequirementCheckpoint(f.args);
  assert.deepEqual((await listRequirementCheckpoints(f.args)).map(x => x.id), [second.id, first.id]);
  assert.deepEqual(await listRequirementCheckpoints({ ...f.args, session: { ...f.session, id: 43 } }), []);
  const args = { ...f.args, id: first.id };
  const { token } = await previewRequirementCheckpoint(args);
  await rejectsCode(restoreRequirementCheckpoint({ ...args, session: { ...f.session, notes: 'edited' }, token }), 'STALE_PREVIEW');
  await rejectsCode(previewRequirementCheckpoint({ ...args, id: '../escape' }), 'INVALID_ID');
});

test('dirty tracked files block restoration and unrelated untracked files are preserved', async t => {
  const f = await fixture(t);
  const node = await createRequirementCheckpoint(f.args);
  const args = { ...f.args, id: node.id };
  const clean = await previewRequirementCheckpoint(args);
  await fs.writeFile(path.join(f.repoRoot, 'tracked.txt'), 'dirty');
  await rejectsCode(createRequirementCheckpoint(f.args), 'DIRTY_REPO');
  let preview = await previewRequirementCheckpoint(args);
  assert.equal(preview.issues[0].code, 'DIRTY_REPO');
  await rejectsCode(restoreRequirementCheckpoint({ ...args, token: clean.token }), 'STALE_PREVIEW');
  await rejectsCode(restoreRequirementCheckpoint({ ...args, token: preview.token }), 'DIRTY_REPO');
  f.git('checkout', '--', 'tracked.txt');
  await fs.writeFile(path.join(f.repoRoot, 'untracked.txt'), 'keep');
  preview = await previewRequirementCheckpoint(args);
  assert.deepEqual(preview.issues, []);
  await restoreRequirementCheckpoint({ ...args, token: preview.token });
  assert.equal(await fs.readFile(path.join(f.repoRoot, 'untracked.txt'), 'utf8'), 'keep');
});

test('other commits and branches cannot be restored', async t => {
  const f = await fixture(t);
  const node = await createRequirementCheckpoint(f.args);
  await fs.writeFile(path.join(f.repoRoot, 'tracked.txt'), 'other\n');
  f.git('add', '.'); f.git('commit', '-qm', 'other requirement');
  const args = { ...f.args, id: node.id };
  let preview = await previewRequirementCheckpoint(args);
  assert.equal(preview.issues[0].code, 'HEAD_MISMATCH');
  await rejectsCode(restoreRequirementCheckpoint({ ...args, token: preview.token }), 'HEAD_MISMATCH');
  f.git('checkout', '-qb', 'other-branch');
  preview = await previewRequirementCheckpoint(args);
  assert.ok(preview.issues.some(i => i.code === 'BRANCH_MISMATCH'));
  assert.equal(await fs.readFile(path.join(f.repoRoot, 'tracked.txt'), 'utf8'), 'other\n');
});

test('unproven merge attribution cannot roll back project code', async t => {
  const f = await fixture(t);
  const node = await createRequirementCheckpoint(f.args);
  const branch = f.git('branch', '--show-current');
  f.git('checkout', '-qb', 'delivery');
  await fs.writeFile(path.join(f.repoRoot, 'tracked.txt'), 'delivered\n');
  f.git('add', '.'); f.git('commit', '-qm', 'delivery');
  f.git('checkout', '-q', branch); f.git('merge', '--no-ff', '-qm', 'merge delivery', 'delivery');
  const commit = f.git('rev-parse', 'HEAD');
  const args = { ...f.args, session: { ...f.session, queue: { ...f.session.queue, delivery: { commit } } }, id: node.id };
  const preview = await previewRequirementCheckpoint(args);
  assert.equal(preview.issues[0].code, 'HEAD_MISMATCH');
  await rejectsCode(restoreRequirementCheckpoint({ ...args, token: preview.token }), 'HEAD_MISMATCH');
  assert.equal(f.git('rev-parse', 'HEAD'), commit);
  assert.equal(await fs.readFile(path.join(f.repoRoot, 'tracked.txt'), 'utf8'), 'delivered\n');
});

test('rejects storage inside repo and symlinked storage', async t => {
  const f = await fixture(t);
  await rejectsCode(createRequirementCheckpoint({ ...f.args, storageDir: path.join(f.repoRoot, 'storage') }), 'INVALID_STORAGE');
  const target = path.join(f.base, 'target'); await fs.mkdir(target);
  const link = path.join(f.base, 'link');
  try { await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (e) { if (e.code === 'EPERM') return; throw e; }
  await rejectsCode(createRequirementCheckpoint({ ...f.args, storageDir: path.join(link, 'storage') }), 'UNSAFE_STORAGE');
});

async function deliveryFixture(t) {
  const f = await fixture(t);
  const {git,repoRoot,storageDir,session} = f;
  const project = path.join(repoRoot,'demo');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project,'old.txt'),'old\n');
  git('add','demo'); git('commit','-qm','initial project');
  const target = git('branch','--show-current');
  const runId = 'plan1';
  const worktreePath = path.join(repoRoot,'.mailuo-worktrees',runId);
  git('worktree','add','-q','-b','mailuo/plan-'+runId,worktreePath);
  await fs.unlink(path.join(worktreePath,'demo','old.txt'));
  await fs.writeFile(path.join(worktreePath,'demo','new.txt'),'delivered\n');
  git('-C',worktreePath,'add','demo'); git('-C',worktreePath,'commit','-qm','code');
  const head = git('-C',worktreePath,'rev-parse','HEAD');
  const q = {runId,workspace:{worktreePath,head},tasks:[{taskId:'T1',status:'done'}]};
  session.projectRoot = project;
  session.stages.tasks.data = {tasks:[{id:'T1',files:['old.txt','new.txt']}]};
  session.stages.implement = {data:{queue:q}};
  const store = createJsonStore(storageDir);
  const other = {id:43,name:'unrelated'};
  const save = () => store.writeJson('sessions.json',{activeId:42,sessions:[session,other]});
  await save();
  const serviceArgs = {storageDir,...store,authorize:async p=>p===project,assertIdle:async()=>{},confirm:async()=>true};
  const service = createRollbackService(serviceArgs);
  const call = (action,opts={}) => service.request({action,sessionId:session.id,claudeId:session.claudeId,...opts});
  const {node} = await call('create');
  git('merge','--no-ff','-qm','merge delivery',head);
  const commit = git('rev-parse','HEAD');
  q.delivery = {commit,target};
  session.discussion.text = 'after';
  await save();
  return {...f,project,store,serviceArgs,service,call,node,commit,other,save};
}

test('document and scoped code restore create a new commit and keep other requirements intact',async t=>{
  const {call,node,store,git,commit,project,other,service,session} = await deliveryFixture(t);
  const {preview} = await call('preview',{id:node.id});
  assert.deepEqual(preview.issues,[]);
  assert.deepEqual(preview.files.map(f=>[f.path,f.action]),[['demo/new.txt','delete'],['demo/old.txt','add']]);
  const result = await call('restore',{id:node.id,token:preview.token});
  assert.equal(git('rev-parse','HEAD^'),commit);
  assert.equal(git('rev-parse','HEAD^{tree}'),git('rev-parse',node.head+'^{tree}'));
  assert.equal(git('rev-parse','HEAD'),result.commit);
  assert.equal(await fs.readFile(path.join(project,'old.txt'),'utf8'),'old\n');
  await assert.rejects(fs.stat(path.join(project,'new.txt')),{code:'ENOENT'});
  const saved = await store.readJson('sessions.json',{});
  assert.equal(saved.sessions[0].discussion.text,'old');
  assert.deepEqual(saved.sessions[1],other);
  assert.equal(saved.sessions[0].stages.implement.data.queue.delivery,undefined);
  assert.equal(service.maySave({sessions:[session,other]}),false);
  assert.equal(service.maySave(saved),true);
  assert.equal((await call('list')).nodes[0].reason,'回滚前自动备份');
});

test('cancellation, changed scope and colliding local files never overwrite code',async t=>{
  const f = await deliveryFixture(t);
  const {node,call,git,commit,project,session,save} = f;
  const {preview} = await call('preview',{id:node.id});
  const canceled = createRollbackService({...f.serviceArgs,confirm:async()=>false});
  assert.deepEqual(await canceled.request({action:'restore',sessionId:42,claudeId:session.claudeId,id:node.id,token:preview.token}),{canceled:true});
  await fs.writeFile(path.join(project,'old.txt'),'locally edited');
  assert.match((await call('preview',{id:node.id})).preview.issues.join(),/同名/);
  await assert.rejects(call('restore',{id:node.id,token:preview.token}));
  assert.equal(await fs.readFile(path.join(project,'old.txt'),'utf8'),'locally edited');
  session.stages.tasks.data.tasks[0].files = ['old.txt'];
  await save();
  assert.match((await call('preview',{id:node.id})).preview.issues.join(),/范围/);
  assert.equal(git('rev-parse','HEAD'),commit);
});

test('interrupted restore recovers the recorded session after Git was updated', async t=>{
  const {call,node,store,serviceArgs,session,git,other} = await deliveryFixture(t);
  const {preview} = await call('preview',{id:node.id});
  const interrupted = createRollbackService({...serviceArgs,writeJson:async(name,data)=>{
    if(name==='sessions.json') throw new Error('interrupted');
    return store.writeJson(name,data);
  }});
  await assert.rejects(interrupted.request({action:'restore',sessionId:42,claudeId:session.claudeId,id:node.id,token:preview.token}),/interrupted/);
  assert.equal(interrupted.locked,true);
  assert.equal(git('rev-parse','HEAD^{tree}'),git('rev-parse',node.head+'^{tree}'));
  await createRollbackService(serviceArgs).recover();
  const saved = await store.readJson('sessions.json',{});
  assert.equal(saved.sessions[0].discussion.text,'old');
  assert.deepEqual(saved.sessions[1],other);
  assert.equal(await store.readJson('requirement-restore.json',{}),null);
});


test('safety checkpoint can restore the delivered code after undoing the merge', async t => {
  const {call,node,git,commit,store} = await deliveryFixture(t);
  const {preview} = await call('preview',{id:node.id});
  await call('restore',{id:node.id,token:preview.token});
  const undo = git('rev-parse','HEAD');
  const [backup] = (await call('list')).nodes;
  const {preview:redo} = await call('preview',{id:backup.id});
  assert.deepEqual(redo.issues,[]);
  assert.equal(redo.files.length,2);
  await call('restore',{id:backup.id,token:redo.token});
  assert.equal(git('rev-parse','HEAD^'),undo);
  assert.equal(git('rev-parse','HEAD^{tree}'),git('rev-parse',commit+'^{tree}'));
  assert.equal((await store.readJson('sessions.json')).sessions[0].discussion.text,'after');
});

test('delivery registration survives a missing renderer receipt and rejects later unrelated changes', async t=>{
  const f = await fixture(t);
  f.session.projectRoot = f.repoRoot;
  f.session.stages.tasks.data = {tasks:[{id:'T1',files:['tracked.txt']}]};
  const node = await createRequirementCheckpoint(f.args);
  const blob = f.git('rev-parse','HEAD:tracked.txt');
  const branch = f.git('branch','--show-current');
  f.git('checkout','-qb','source');
  await fs.writeFile(path.join(f.repoRoot,'tracked.txt'),'one');
  f.git('commit','-qam','design');
  const plan = f.git('rev-parse','HEAD');
  const commit = f.git('commit-tree','HEAD^{tree}','-p',node.head,'-p',plan,'-m','delivery');
  f.git('checkout','-q',branch);
  await recordRequirementDelivery({...f.args,from:node.head,to:commit});
  f.git('merge','--ff-only',commit);
  const preview = await previewRequirementCheckpoint({...f.args,id:node.id});
  assert.deepEqual(preview.issues,[]);
  assert.deepEqual(preview.files,[{action:'modify',path:'tracked.txt'}]);
  assert.notEqual(f.git('rev-parse','HEAD:tracked.txt'),blob);
  f.git('commit','--allow-empty','-qm','other change');
  const changed = await previewRequirementCheckpoint({...f.args,id:node.id});
  assert.equal(changed.issues[0].code,'HEAD_MISMATCH');
});
