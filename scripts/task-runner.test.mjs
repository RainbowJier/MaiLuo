import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { BLOCKED_CHILD_ENV_KEYS } from '../electron/main/child-env.mjs';
import {
  buildPiCliArgs,
  createPiCliProvider,
  createMockProvider,
  createPiEventTranslator,
  killProcessTree
} from '../daemon/agent-provider.mjs';
import {
  createStageRunner,
  createStageValidator,
  enforceToolPolicy
} from '../daemon/stage-runner.mjs';
import { startDaemon } from '../daemon/index.mjs';
import { createDaemonClient } from '../daemon/client.mjs';
import { readTaskDiff, snapshotTask } from '../daemon/task-diff.mjs';
import { createDeliveryGate } from '../electron/main/delivery-gate.mjs';
import { parseTaskDiff } from '../src/task-diff.js';

test('delivery confirmation excludes concurrent verification and file repair', () => {
  const gate = createDeliveryGate();
  const verify = gate.acquire('mutation');
  assert.equal(gate.acquire('mutation'), null);
  assert.equal(gate.acquire('merge'), null);
  verify();
  verify();
  const fix = gate.acquire('mutation');
  assert.ok(fix);
  assert.equal(gate.acquire('merge'), null);
  fix();
  const merge = gate.acquire('merge');
  assert.ok(merge);
  assert.equal(gate.acquire('mutation'), null);
  assert.equal(gate.acquire('merge'), null);
  merge();
  merge();
  assert.ok(gate.acquire('mutation'));
});
import { reviewInput, reviewTaskFile, validateFindings } from '../electron/main/task-review.mjs';

import { proposeFix, changeFix } from '../electron/main/task-fix.mjs';

import { verificationPlan, runCheck, analyzeFailure } from '../electron/main/task-verify.mjs';

import { inspectDelivery, deliveryDiff, mergeDelivery } from '../electron/main/task-delivery.mjs';

test('delivery previews final diff, blocks conflicts and drift, merges only after approval',async ()=>{
  await withTempDir('delivery-',async root=>{
    const git = initTempGitRepo(root);
    const runId = 'deliver';
    const plan = await createWorktreeManager().createWorktree({repoRoot:root,runId,slug:'plan'});
    const cwd = plan.worktreePath;
    const key = 'src/allowed.js';
    writeFileSync(path.join(cwd,key),'const limit = 4;\n');
    git('-C',cwd,'commit','-am','plan');
    const head = git('-C',cwd,'rev-parse','HEAD').trim();
    const queue = {runId,workspace:{...plan,head},tasks:[{taskId:'a',status:'done'}]};
    const session = {projectRoot:root,stages:{implement:{data:{queue}},tasks:{confirmed:true,
      data:{tasks:[{id:'a',files:[key],accept:['limit']}]}}}};
    const inspect = ()=>inspectDelivery(session,runId);
    const blocked = await inspect();
    assert.match(blocked.view.issues.join(),/人工验收/);
    await assert.rejects(mergeDelivery(session,runId,blocked.view.token,'blocked'));
    queue.verification = {accepted:[JSON.stringify(['a',0,'limit'])]};
    const first = await inspect();
    assert.deepEqual(first.view.issues,[]);
    assert.match((await deliveryDiff(first,0)).patch,/limit = 4/);
    git('commit','--allow-empty','-m','target moved');
    await assert.rejects(mergeDelivery(session,runId,first.view.token,'stale'));
    writeFileSync(path.join(root,key),'const limit = 9;\n');
    assert.match((await inspect()).view.issues.join(),/未提交/);
    git('commit','-am','conflict');
    const conflict = await inspect();
    assert.deepEqual(conflict.view.conflicts,[key]);
    await assert.rejects(mergeDelivery(session,runId,conflict.view.token,'conflict'));
    git('revert','--no-edit','HEAD');
    const fixed = 'const limit = 3;\n';
    writeFileSync(path.join(cwd,key),fixed);
    assert.match((await inspect()).view.issues.join(),/额外编辑/);
    const {createHash} = await import('node:crypto');
    queue.tasks[0].result = {review:{files:[{key,fix:{head,digest:createHash('sha256').update(fixed).digest('hex')}}]}};
    const ready = await inspect();
    assert.deepEqual(ready.view.issues,[]);
    assert.match((await deliveryDiff(ready,0)).patch,/limit = 3/);
    const result = await mergeDelivery(session,runId,ready.view.token,'accept');
    assert.equal(git('rev-parse','HEAD').trim(),result.commit);
    assert.equal(readFileSync(path.join(root,key),'utf8').trim(),'const limit = 3;');
    assert.equal(git('-C',cwd,'rev-parse','HEAD').trim(),head);
    assert.equal((await inspect()).view.delivered,true);
  });
});

test('verification uses published worktree, handles failures, masks tokens and rejects drift',async ()=>{
  await withTempDir('verify-',async root=>{
    initTempGitRepo(root);
    const runId = 'checks';
    const plan = await createWorktreeManager().createWorktree({repoRoot:root,runId,slug:'plan'});
    const cwd = plan.worktreePath;
    const queue = {runId,workspace:{...plan,head:plan.baseCommit},tasks:[{status:'done'}]};
    const session = {projectRoot:root,stages:{implement:{data:{queue}}}};
    writeFileSync(path.join(cwd,'package.json'),JSON.stringify({scripts:{
      build:'node build.cjs',test:'node fail.cjs',
    }}));
    writeFileSync(path.join(cwd,'build.cjs'),'console.log("built")');
    writeFileSync(path.join(cwd,'fail.cjs'),'console.log("token=private-value");process.exit(1)');
    writeFileSync(path.join(cwd,'pom.xml'),'<project/>');
    const checks = await verificationPlan({...session,frontend:'(根目录)',backend:'(根目录)'},runId);
    assert.deepEqual(checks.map(c=>c.id),['build','test','compile','maven']);
    const controller = new AbortController();
    const ok = await runCheck(checks[0],controller.signal);
    assert.equal(ok.status,'passed',ok.log);
    const bad = await runCheck(checks[1],controller.signal);
    assert.equal(bad.status,'failed');
    assert.match(bad.log,/token=\*+/);
    assert.doesNotMatch(bad.log,/private-value/);
    const advice = await analyzeFailure({async *execute(spec){
      assert.equal(spec.toolPolicy.mode,'none');
      assert.equal(spec.userPrompt,bad.log);
      yield {type:'result',text:'检查配置'};
    }},bad.log,controller.signal);
    assert.equal(advice,'检查配置');
    writeFileSync(path.join(cwd,'build.cjs'),'setTimeout(()=>{},20000)');
    const timed = await runCheck(checks[0],controller.signal,900);
    assert.equal(timed.status,'timeout');
    assert.ok(timed.ms < 10000,'timeout should stop the whole process tree');
    const pending = runCheck(checks[0],controller.signal);
    setTimeout(()=>controller.abort(),150);
    const canceled = await pending;
    assert.equal(canceled.status,'canceled');
    assert.ok(canceled.ms < 10000,'cancel should stop the whole process tree');
    const marker = path.join(cwd,'runner.pid');
    writeFileSync(path.join(cwd,'build.cjs'),`require('node:fs').writeFileSync('runner.pid',String(process.pid));setTimeout(()=>{},20000)`);
    const running = new AbortController();
    const active = runCheck(checks[0],running.signal);
    for (let i=0; i<100 && !existsSync(marker); i++) await new Promise(r=>setTimeout(r,50));
    running.abort();
    const stopped = await active;
    assert.equal(stopped.status,'canceled');
    assert.ok(stopped.ms < 10000);
    const pid = Number(readFileSync(marker,'utf8'));
    assert.ok(pid > 0);
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
    await assert.rejects(verificationPlan({...session,frontend:'..'},runId),/越界/);
    queue.workspace.head = 'wrong';
    await assert.rejects(verificationPlan(session,runId),/版本/);
  });
});

test('single-line fix previews without writing, guards drift and restores published bytes', async () => {
  await withTempDir('fix-',async root => {
    initTempGitRepo(root);
    const manager = createWorktreeManager();
    const child = await manager.createWorktree({repoRoot:root,runId:'child'});
    const key = 'src/allowed.js';
    const code = 'const limit = 4;\n';
    writeFileSync(path.join(child.worktreePath,key),code);
    const review = await snapshotTask(child,[key]);
    const plan = await manager.createWorktree({repoRoot:root,runId:'plan1',slug:'plan'});
    const cwd = plan.worktreePath;
    const dest = path.join(cwd,key);
    const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true}).trim();
    git('restore','--source='+review.tree,'--staged','--worktree','--',key);
    git('commit','-m','publish');
    const file = review.files[0];
    file.assessment = {findings:[{side:'new',line:1,kind:'mismatch',quote:'最多三张',title:'数量',reason:'上限错误',suggestion:'三张'}]};
    const queue = {runId:'plan1',workspace:{...plan,head:git('rev-parse','HEAD')},tasks:[
      {taskId:'A',runId:'child',status:'done',result:{review,worktreePath:child.worktreePath}},
    ]};
    const session = {projectRoot:root,discussion:{document:'最多三张',confirmed:true},stages:{
      implement:{data:{queue}},tasks:{confirmed:true,data:{tasks:[{id:'A',files:[key]}]}},
    }};
    const p = {runId:'child',fileIndex:0,fixIndex:0,action:'apply'};
    const generate = replacement => proposeFix(session,p,{async *execute(spec) {
      assert.equal(spec.toolPolicy.mode,'none');
      yield {type:'result',structuredOutput:{replacement}};
    }},new AbortController().signal);
    const read = () => readFileSync(dest,'utf8');
    const original = read();
    await assert.rejects(generate('one\ntwo'),/单行/);
    const draft = await generate('const limit = 3;');
    assert.equal(read(),original);
    writeFileSync(dest,'external');
    await assert.rejects(changeFix(session,p,draft),/修复条件/);
    assert.equal(read(),'external');
    writeFileSync(dest,original);
    file.fix = (await changeFix(session,p,draft)).fix;
    assert.equal(read(),original.replace('4','3'));
    assert.equal(readFileSync(path.join(child.worktreePath,key),'utf8'),code);
    assert.equal(git('diff','--cached','--name-only'),'');
    p.action = 'undo';
    const fixed = read();
    writeFileSync(dest,'later');
    await assert.rejects(changeFix(session,p),/修复条件/);
    writeFileSync(dest,fixed);
    await changeFix(session,p);
    assert.equal(read(),original);
  });
});

test('review enforces real change lines and requirement quotes, never gives Pi file tools', async () => {
  const file = { name:'coupon.js' };
  const record = { runId:'run', taskId:'A', result:{review:{files:[file]}} };
  const session = {discussion:{document:'\n# 用券\n每笔订单最多使用三张优惠券。',confirmed:true}, stages:{
    tasks:{confirmed:true,data:{tasks:[{id:'A',title:'用券'}]}},
    implement:{data:{queue:{tasks:[record]}}},
  }};
  const params = {runId:'run',fileIndex:0};
  const patch = '@@ -8,2 +9,2 @@\n context\n-return n <= 3\n+return n <= 4\n';
  const input = reviewInput(session, params, patch);
  const finding = {kind:'mismatch',side:'new',line:10,quote:'最多使用三张优惠券',title:'限制错误',reason:'允许四张',suggestion:'改为三张'};
  const provider = { async *execute(spec) {
    assert.equal(spec.toolPolicy.mode, 'none');
    assert.equal(spec.session.mode, 'ephemeral');
    yield {type:'result',text:JSON.stringify({findings:[finding,finding]})};
  }};
  const report = await reviewTaskFile(provider,input,new AbortController().signal);
  assert.equal(report.findings.length,1);
  assert.equal(report.findings[0].docLine,3);
  assert.equal(validateFindings({findings:[{...finding,side:'old',line:9}]},input)[0].line,9);
  for (const bad of [{line:9},{side:'old'},{quote:'伪造的需求原文'},{kind:'unknown'}]) {
    assert.throws(() => validateFindings({findings:[{...finding,...bad}]},input));
  }
  assert.deepEqual(validateFindings({findings:[]},input),[]);
  file.outside = true;
  assert.throws(() => reviewInput(session,params,patch),/越界/);
});
import { createWorktreeManager } from '../daemon/worktree.mjs';
import { createTaskRunnerPool, mergeUsage } from '../daemon/task-runner.mjs';

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('manual recovery restores approved edits, rejects drift, verifies then releases dependents', async () => {
  await withTempDir('recover-plan-', async root => {
    const git = initTempGitRepo(root);
    writeFileSync(path.join(root,'package.json'),JSON.stringify({scripts:{test:'node check.cjs'}}));
    writeFileSync(path.join(root,'check.cjs'),"if(require('fs').readFileSync('src/other.js','utf8').trim()!=='fixed')process.exit(1)");
    git('add','.'); git('commit','-m','test fixture');
    const calls = [];
    const provider = {id:'local',async *execute({cwd,userPrompt}) {
      const id = userPrompt.match(/本次只处理任务 "(T\d)"/)[1];
      calls.push(id);
      if (id==='T1') writeFileSync(path.join(cwd,'src/allowed.js'),'initial');
      else assert.equal(readFileSync(path.join(cwd,'src/other.js'),'utf8'),'fixed');
      yield {type:'result',structuredOutput:{results:[{taskId:id,status:id==='T1'?'partial':'done'}]}};
    }};
    const runner = createStageRunner({provider,worktreeManager:createWorktreeManager()});
    const tasks = [{id:'T1',title:'repair',deps:[],files:['src/allowed.js']},
      {id:'T2',title:'downstream',deps:['T1'],files:['notes.txt']}];
    const params = {stage:'implement',taskQueue:true,requirementId:'local',cwd:root,stages:{tasks:{data:{tasks}}}};
    try {
      const first = await (await runner.startRun(params)).done;
      const work = first.result.queue.tasks[0].result.worktreePath;
      const recovery = {extraFiles:['src/other.js'],mode:'adopt',check:'test',notes:''};
      const resume = {...params,resumeRunId:first.runId,retryTaskId:'T1',recovery};
      tasks[0].files.push('src/other.js');
      tasks[1].title = 'changed';
      await assert.rejects(runner.startRun(resume),/蓝图/);
      tasks[1].title = 'downstream';
      const fail = await (await runner.startRun(resume)).done;
      assert.deepEqual(fail.result.queue.tasks.map(t=>t.status),['partial','blocked']);
      writeFileSync(path.join(work,'src/other.js'),'fixed');
      const ok = await (await runner.startRun(resume)).done;
      assert.deepEqual(ok.result.queue.tasks.map(t=>t.status),['done','done']);
      assert.deepEqual(calls,['T1','T2']);
      assert.equal(git('show',ok.result.queue.workspace.head+':src/allowed.js'),'initial');
      assert.equal(git('show',ok.result.queue.workspace.head+':src/other.js'),'fixed');
    } finally {await runner.dispose();}
  });
});

test('dependency recovery requires a lockfile, installs in isolation and never adopts an empty retry', async () => {
  await withTempDir('install-recovery-', async root => {
    const git = initTempGitRepo(root);
    const manifest = {name:'fixture',version:'1.0.0',scripts:{postinstall:'exit 1',test:'node check.cjs'}};
    writeFileSync(path.join(root,'package.json'),JSON.stringify(manifest));
    writeFileSync(path.join(root,'check.cjs'),"if(!require('fs').existsSync('src/allowed.js'))process.exit(1)");
    const { verifyRecovery } = await import('../daemon/task-recovery.mjs');
    await assert.rejects(verifyRecovery(root,{},'test',new AbortController().signal,null,{install:true}),/package-lock/);
    writeFileSync(path.join(root,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'':manifest}}));
    await assert.rejects(verifyRecovery(root,{},'test',new AbortController().signal,null,{install:true}),/gitignore/);
    writeFileSync(path.join(root,'.gitignore'),'node_modules/\n');
    git('add','.'); git('commit','-m','locked fixture');
    let calls = 0;
    const provider = {id:'local',async *execute({cwd,userPrompt}) {
      assert.notEqual(cwd,root);
      if (++calls===2) {
        assert.match(userPrompt,/依赖已安装/);
        writeFileSync(path.join(cwd,'src/allowed.js'),'repaired');
      }
      yield {type:'result',structuredOutput:{results:[{taskId:'T1',status:'partial',notes:'missing dependencies'}]}};
    }};
    const runner = createStageRunner({provider,worktreeManager:createWorktreeManager()});
    const tasks = [{id:'T1',title:'retry',deps:[],files:['src/allowed.js']}];
    const params = {stage:'implement',taskQueue:true,requirementId:'local',cwd:root,stages:{tasks:{data:{tasks}}}};
    const recovery = {mode:'install',check:'test',extraFiles:[],notes:''};
    try {
      const stale = await (await runner.startRun({...params,preflightBase:git('rev-parse','HEAD~1').trim()})).done;
      assert.equal(stale.status,'failed');
      assert.equal(calls,0);
      params.preflightBase = git('rev-parse','HEAD').trim();
      const first = await (await runner.startRun(params)).done;
      const retry = async run => (await runner.startRun({...params,resumeRunId:run.runId,retryTaskId:'T1',recovery})).done;
      const second = await retry(first);
      assert.equal(second.result.queue.tasks[0].status,'partial',JSON.stringify(second.result.queue.tasks));
      assert.equal(calls,2);
      const final = await retry(second);
      assert.equal(final.result.queue.tasks[0].status,'done',JSON.stringify(final.result.queue.tasks));
      assert.equal(calls,2);
      assert.equal(git('show',final.result.queue.workspace.head+':src/allowed.js'),'repaired');
      assert.equal(existsSync(path.join(root,'node_modules')),false);
    } finally { await runner.dispose(); }
  });
});

test('real Git queue publishes successful siblings, isolates out-of-scope changes and retries only unfinished tasks', async () => {
  await withTempDir('mailuo-queue-', async root => {
    const git = initTempGitRepo(root);
    const original = git('rev-parse', 'HEAD');
    let calls = [];
    let release;
    const both = new Promise(resolve => { release = resolve; });
    const provider = {
      id: 'test-queue',
      async *execute({ cwd, userPrompt }) {
        const id = userPrompt.match(/本次只处理任务 "(T\d)"/)[1];
        calls.push(id);
        yield {type:'agent:tool_start', toolUseId:'write', toolName:'write', input:{path:id + '.txt', content:'private'}};
        yield {type:'agent:tool_end', toolUseId:'write', output:'private'};
        yield {type:'agent:usage', usage:{inputTokens:33,outputTokens:7,costUsd:0.01}};
        if (id === 'T2' || id === 'T3') {
          assert.equal(readFileSync(path.join(cwd, 'T1.txt'), 'utf8'), 'T1');
          if (calls.length === 3) release();
          await both;
        }
        if (id === 'T4') {
          assert.ok(existsSync(path.join(cwd, 'T2.txt')) && existsSync(path.join(cwd, 'T3.txt')));
        }
        if (id === 'T3' && calls.filter(x => x === id).length === 1) writeFileSync(path.join(cwd, 'unexpected'), 'wrong');
        writeFileSync(path.join(cwd, id + '.txt'), id);
        yield { type: 'result', structuredOutput: { results: [{ taskId: id, status: 'done' }] } };
      },
    };
    const runner = createStageRunner({ provider, worktreeManager: createWorktreeManager(), maxConcurrency: 2 });
    const tasks = [[], [1], [1], [2,3]].map((deps, i) => ({
      id: 'T' + (i+1), title: 'task ' + i, deps: deps.map(n => 'T' + n), files: ['T' + (i+1) + '.txt'],
    }));
    const params = { stage: 'implement', requirementId: 'req-1', taskQueue: true, cwd: root, stages: { tasks: { data: { tasks } } } };
    try {
      const first = await runner.startRun(params);
      assert.equal((await runner.startRun(params)).code, 'DUPLICATE_ACTIVE_RUN');
      const a = await first.done;
      assert.equal(a.status, 'completed', a.error);
      const activity = runner.getRunEvents(first.runId).filter(e => e.type === 'plan:activity');
      assert.equal(activity.length, 9);
      for (const e of activity) {
        assert.equal(e.childId, a.result.queue.tasks.find(t => t.taskId === e.taskId).runId);
        assert.equal(e.activity.events[0].file, e.taskId + '.txt');
        assert.doesNotMatch(JSON.stringify(e), /private/);
      }
      assert.deepEqual(a.result.queue.tasks.map(t => t.status), ['done', 'done', 'failed', 'blocked']);
      const blocked = a.result.queue.tasks[2];
      const fileIndex = blocked.result.review.files.findIndex(f => f.outside);
      const session = {projectRoot: root, stages:{implement:{data:a.result}}};
      const patch = await readTaskDiff(session, {runId:blocked.runId, fileIndex});
      assert.match(patch.patch, /\+wrong/);
      assert.ok(!existsSync(path.join(a.result.queue.workspace.worktreePath, 'unexpected')));
      const second = await runner.startRun({ ...params, resumeRunId: first.runId, retryTaskId: 'T3' });
      const b = await second.done;
      assert.equal(b.status, 'completed', b.error);
      assert.deepEqual(b.result.queue.tasks.map(t => t.status), ['done','done','done','done']);
      assert.equal(b.result.queue.tasks[2].attempt, 2);
      const [failed] = b.result.queue.tasks[2].history;
      assert.equal(failed.status, 'failed');
      assert.equal(failed.runId, a.result.queue.tasks[2].runId);
      assert.equal(failed.usage.inputTokens, 33);
      assert.equal(b.result.queue.tasks[2].activity.usage.inputTokens, 33);
      assert.equal(calls.length, 5);
      assert.equal(git('rev-parse', 'HEAD'), original);
      assert.ok(!existsSync(path.join(root, 'T1.txt')));
      assert.ok(existsSync(path.join(b.result.queue.workspace.worktreePath, 'T4.txt')));
    } finally { await runner.dispose(); }
  });
});

test('run.plan streams real task events, handles cancellation, and resumes from SQLite after daemon restart', {timeout: 30000}, async () => {
  await withTempDir('mailuo-plan-rpc-', async dir => {
    const root = path.join(dir, 'repo');
    mkdirSync(root);
    const git = initTempGitRepo(root);
    const cwd = path.join(root, 'src');
    let attempts = 0;
    const provider = {
      id: 'test-worker',
      async *execute(spec, signal) {
        assert.equal(path.basename(spec.cwd), 'src');
        if (++attempts === 1) {
          await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
          return;
        }
        writeFileSync(path.join(spec.cwd, 'test.txt'), 'fixed');
        yield { type: 'result', text: JSON.stringify({results: [{taskId:'a', status:'done'}]}) };
      },
    };
    const job = { requirementId: 'local-1', cwd, stages: { tasks: { data: { tasks: [
      {id:'a', title:'任务', files:['test.txt']},
    ] } } } };
    const options = { dataDir: path.join(dir, 'data'), migrateLegacy: false, port: 0, provider };
    const connect = rt => createDaemonClient({ endpoint: rt.info.endpoint, token: rt.token });
    let runtime = await startDaemon(options);
    try {
      let client = connect(runtime);
      const first = await client.call('run.plan', job);
      for (let i = 0; !attempts && i < 100; i++) await new Promise(r => setTimeout(r, 50));
      assert.equal(attempts, 1);
      await assert.rejects(client.call('run.plan', {...job, resumeRunId: first.runId, retryTaskId: 'a'}), /仍在运行/);
      const stop = await client.call('run.cancel', {runId:first.runId, taskId:'a'});
      assert.ok(stop.ok);
      const events = [];
      await client.subscribeRunEvents(first.runId, {onEvent: e => events.push(e)});
      assert.ok(events.some(e => e.type === 'plan:progress' && e.payload.queue.tasks[0].status === 'running'));
      assert.equal(events.at(-1).payload.data.queue.tasks[0].status, 'canceled');
      // Simulate a lost daemon by persisting its last running snapshot without
      // a terminal event. The original cancellation history stays untouched.
      const lost = events.find(e => e.type === 'plan:progress' && e.payload.queue.tasks[0].status === 'running');
      const orphan = runtime.store.saveRun({ stage: 'implement', status: 'running' });
      runtime.store.appendRunEvent(orphan.id, { type: lost.type, payload: {
        queue: { ...lost.payload.queue, runId: orphan.id },
      } });
      await runtime.shutdown();
      runtime = await startDaemon(options);
      client = connect(runtime);
      const second = await client.call('run.plan', {...job, resumeRunId: first.runId, retryTaskId: 'a'});
      await client.subscribeRunEvents(second.runId, {onEvent:e => events.push(e)});
      const end = events.at(-1).payload.data.queue;
      assert.equal(end.tasks[0].status, 'done', end.tasks[0].error);
      assert.equal(end.tasks[0].attempt, 2);
      assert.equal(git('show', end.workspace.head + ':src/test.txt'), 'fixed');
      assert.equal(existsSync(path.join(cwd, 'test.txt')), false);
      assert.equal(runtime.store.getRun(orphan.id).status, 'failed');
      const recoveredEvents = runtime.store.getRunEvents(orphan.id);
      assert.deepEqual(recoveredEvents.map(e => e.type), ['plan:progress', 'run:failed']);
      assert.equal(recoveredEvents.at(-1).payload.code, 'DAEMON_RESTARTED');
      assert.equal(runtime.store.getRun(orphan.id).error, recoveredEvents.at(-1).payload.error);
      assert.equal(runtime.store.recoverOrphanedRuns().count, 0);
      const recovered = await client.call('run.plan', {...job, resumeRunId: orphan.id, retryTaskId: 'a'});
      await client.subscribeRunEvents(recovered.runId, {onEvent:e => events.push(e)});
      const task = events.at(-1).payload.data.queue.tasks[0];
      assert.equal(task.status, 'done', task.error);
      assert.equal(task.attempt, 2);
      assert.notEqual(task.runId, lost.payload.queue.tasks[0].runId);
    } finally { await runtime.shutdown(); }
  });
});

test('review uses immutable Git trees and supports modified, deleted, binary and new Unicode paths', async () => {
  await withTempDir('review-', async root => {
    initTempGitRepo(root);
    const runId = 'review-test';
    const info = await createWorktreeManager().createWorktree({ repoRoot:root, runId });
    const cwd = info.worktreePath;
    writeFileSync(path.join(cwd, 'src/allowed.js'), 'const a = 42;\n');
    rmSync(path.join(cwd, 'src/other.js'));
    writeFileSync(path.join(cwd, 'a.bin'), Buffer.from([0,1,2]));
    writeFileSync(path.join(cwd, '新增 [1].txt'), 'line');
    const review = await snapshotTask(info, ['src/allowed.js']);
    const session = {projectRoot:root, stages:{implement:{data:{queue:{tasks:[
      {runId, result:{review,worktreePath:cwd}},
    ]}}}}};
    const load = name => readTaskDiff(session, {runId, fileIndex:review.files.findIndex(f => f.key === name)});
    writeFileSync(path.join(cwd, 'src/allowed.js'), 'later edit');
    const modified = parseTaskDiff((await load('src/allowed.js')).patch);
    assert.equal(modified.added, 1);
    assert.equal(modified.removed, 1);
    assert.equal(modified.split[1].right.text, 'const a = 42;');
    assert.equal(parseTaskDiff((await load('src/other.js')).patch).removed, 1);
    assert.ok((await load('a.bin')).binary);
    assert.equal(parseTaskDiff((await load('新增 [1].txt')).patch).inline[1].noNewline, true);
    assert.equal(review.files.filter(f => f.outside).length, 3);
    await assert.rejects(load('not-recorded'));
    await assert.rejects(readTaskDiff(session, {runId:'../other', fileIndex:0}));
  });
});

function initTempGitRepo(dir) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true, encoding: 'utf8' });
  git('init');
  git('config', 'user.email', 'test@mailuo.local');
  git('config', 'user.name', 'MaiLuo Test');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(path.join(dir, 'src', 'allowed-dir'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'allowed.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(path.join(dir, 'src', 'other.js'), 'export const b = 2;\n', 'utf8');
  writeFileSync(path.join(dir, 'src', 'allowed-dir', 'keep.js'), 'export const k = 3;\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'initial commit');
  return git;
}

function createFakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdinChunks = [];
  child.stdin.on('data', chunk => child.stdinChunks.push(chunk.toString('utf8')));
  child.kill = () => {};
  return child;
}

/* ========================================================================
 * 1. buildPiCliArgs
 * ======================================================================== */

test('buildPiCliArgs: always starts with the one-shot json mode', () => {
  const args = buildPiCliArgs({});
  assert.deepEqual(args, ['--mode', 'json']);
});

test('buildPiCliArgs: enforces toolPolicy modes (none, read-only, scoped-write) and rejects unknown modes', () => {
  const noneArgs = buildPiCliArgs({ toolPolicy: { mode: 'none' } });
  assert.deepEqual(noneArgs.slice(2), ['--no-extensions', '--no-mcp', '--no-tools']);

  // 契约层的 Claude 风格工具名映射到 pi 的内置工具名（Glob → find）
  for (const allowedTools of [[], ['Bash', 'write', 'Edit', 'unknown'], ['Read']]) {
    const args = buildPiCliArgs({ toolPolicy: { mode: 'read-only', allowedTools, disallowedTools: ['read'] } });
    assert.equal(args.at(-1), '--no-tools');
  }
  const roDefault = buildPiCliArgs({ toolPolicy: { mode: 'read-only' } });
  assert.deepEqual(roDefault.slice(2), ['--no-extensions', '--no-mcp', '--tools', 'read,find,grep']);

  const roCustom = buildPiCliArgs({ toolPolicy: { mode: 'read-only', allowedTools: ['Read', 'Grep'] } });
  assert.deepEqual(roCustom.slice(2), ['--no-extensions', '--no-mcp', '--tools', 'read,grep']);

  const roUnknown = buildPiCliArgs({ toolPolicy: { mode: 'read-only', allowedTools: ['Read', 'UnknownTool'] } });
  assert.deepEqual(roUnknown.slice(2), ['--no-extensions', '--no-mcp', '--tools', 'read'], 'unknown tool names are dropped, not forwarded to pi');

  const scopedWrite = buildPiCliArgs({
    toolPolicy: { mode: 'scoped-write', allowedTools: ['Read', 'Edit'], disallowedTools: ['Bash'] }
  });
  assert.deepEqual(scopedWrite.slice(2), ['--no-extensions', '--no-mcp', '--tools', 'read,edit']);

  const scopedWriteEmpty = buildPiCliArgs({ toolPolicy: { mode: 'scoped-write' } });
  assert.deepEqual(scopedWriteEmpty.slice(2), ['--no-extensions', '--no-mcp', '--tools', 'read,edit,write,find,grep,ls']);

  assert.throws(
    () => buildPiCliArgs({ toolPolicy: { mode: 'god-mode' } }),
    /Unsupported toolPolicy mode/
  );
});

test('buildPiCliArgs: supports ephemeral, resume (with/without fork), new session, systemPrompt, model; ignores pi-less flags', () => {
  const ephemeralArgs = buildPiCliArgs({
    session: { mode: 'ephemeral' },
    toolPolicy: { mode: 'none' },
    jsonSchema: { type: 'object', required: ['tables'] },
    systemPrompt: 'Stay concise.',
    model: 'glm-test',
    maxTurns: 4
  });

  assert.ok(ephemeralArgs.includes('--no-session'));
  // pi 没有 --json-schema / --max-turns：传了会直接报错，适配层必须忽略
  assert.equal(ephemeralArgs.includes('--json-schema'), false);
  assert.equal(ephemeralArgs.includes('--max-turns'), false);
  assert.equal(ephemeralArgs[ephemeralArgs.indexOf('--append-system-prompt') + 1], 'Stay concise.');
  assert.equal(ephemeralArgs[ephemeralArgs.indexOf('--model') + 1], 'glm-test');

  const resumeArgs = buildPiCliArgs({
    session: { mode: 'resume', providerSessionId: '11111111-2222-3333-4444-555555555555' }
  });
  assert.equal(resumeArgs[resumeArgs.indexOf('--session') + 1], '11111111-2222-3333-4444-555555555555');
  assert.equal(resumeArgs.includes('--session-id'), false);

  const forkArgs = buildPiCliArgs({
    session: { mode: 'resume', providerSessionId: 'sess-fork-1', fork: true }
  });
  assert.equal(forkArgs[forkArgs.indexOf('--fork') + 1], 'sess-fork-1');
  assert.equal(forkArgs.includes('--session'), false);

  const newArgs = buildPiCliArgs({ session: { mode: 'new', providerSessionId: 'sid-new-1' } });
  assert.equal(newArgs[newArgs.indexOf('--session-id') + 1], 'sid-new-1');

  assert.throws(
    () => buildPiCliArgs({ session: { mode: 'resume' } }),
    /providerSessionId is required/
  );
});

/* ========================================================================
 * 2. pi JSON 事件流翻译
 * ======================================================================== */

test('Pi translator preserves session identity and translates assistant, tool, and result events', () => {
  const translator = createPiEventTranslator();
  const initEvents = translator.push({
    type: 'session', version: 3, id: 'sid-100', cwd: 'D:/Projects/MaiLuo', timestamp: '2026-12-14T00:00:00.000Z'
  });
  assert.deepEqual(initEvents, [{
    type: 'run:started',
    providerSessionId: 'sid-100',
    model: null,
    cwd: 'D:/Projects/MaiLuo',
    tools: [],
    permissionMode: null
  }]);

  // message_end 的 assistant 终稿：thinking + toolCall + text + usage
  const assistantEvents = translator.push({
    type: 'message_end',
    message: {
      role: 'assistant',
      model: 'glm-4.7',
      content: [
        { type: 'thinking', thinking: 'Checking schema constraints...' },
        { type: 'toolCall', id: 'call_01', name: 'read', arguments: { file_path: 'src/app.js' } },
        { type: 'text', text: '{"ok":true}' }
      ],
      usage: { input: 1200, cacheRead: 300, cacheWrite: 100, output: 85, totalTokens: 1685 },
      stopReason: 'toolUse'
    }
  });
  assert.equal(assistantEvents.length, 4);
  assert.deepEqual(assistantEvents[0], { type: 'agent:thinking', text: 'Checking schema constraints...', partial: false });
  assert.deepEqual(assistantEvents[1], {
    type: 'agent:tool_start',
    toolUseId: 'call_01',
    toolName: 'read',
    input: { file_path: 'src/app.js' },
    partial: false
  });
  assert.deepEqual(assistantEvents[2], { type: 'agent:text_delta', text: '{"ok":true}', partial: false });
  assert.deepEqual(assistantEvents[3], {
    type: 'agent:usage',
    usage: {
      contextTokens: 1600,
      inputTokens: 1200,
      cacheReadTokens: 300,
      cacheCreationTokens: 100,
      outputTokens: 85,
      model: 'glm-4.7'
    }
  });

  const toolEndEvents = translator.push({
    type: 'tool_execution_end', toolCallId: 'call_01', toolName: 'read', result: 'export const x = 1;', isError: false
  });
  assert.deepEqual(toolEndEvents, [{ type: 'agent:tool_end', toolUseId: 'call_01', toolName: 'read', isError: false, output: 'export const x = 1;' }]);

  const textEvents = translator.push({
    type: 'message_end',
    message: { role: 'assistant', model: 'glm-4.7', content: [{ type: 'text', text: '{"tables":[{"name":"orders"}]}' }],
      usage: { input: 1500, output: 90, cost: { total: 0.0042 } }, stopReason: 'stop' }
  });
  assert.equal(textEvents.length, 2);
  const settled = translator.push({ type: 'agent_settled', aborted: false });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].type, 'result');
  assert.equal(settled[0].subtype, 'success');
  assert.equal(settled[0].isError, false);
  assert.equal(settled[0].providerSessionId, 'sid-100');
  assert.equal(settled[0].text, '{"tables":[{"name":"orders"}]}');
  assert.equal(settled[0].costUsd, 0.0042);
  assert.equal(settled[0].usage.contextTokens, 1500);
  // 收口后不再翻译任何事件
  assert.deepEqual(translator.push({ type: 'message_end', message: { role: 'assistant', content: [] } }), []);

  // 失败的 assistant 消息 → agent_settled 合成 error result
  const errTranslator = createPiEventTranslator();
  errTranslator.push({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }], stopReason: 'error', errorMessage: 'rate limited' } });
  const errSettled = errTranslator.push({ type: 'agent_settled', aborted: false });
  assert.equal(errSettled[0].subtype, 'error');
  assert.equal(errSettled[0].isError, true);
  assert.deepEqual(errSettled[0].errors, ['rate limited']);

  // 中止：agent_settled.aborted
  const abortedTranslator = createPiEventTranslator();
  const abortedSettled = abortedTranslator.push({ type: 'agent_settled', aborted: true });
  assert.equal(abortedSettled[0].subtype, 'aborted');
  assert.equal(abortedSettled[0].isError, true);

  // 进程退出但从未收口：synthesizeResult 兜底
  const dangling = createPiEventTranslator();
  const synth = dangling.synthesizeResult('exited without settling');
  assert.equal(synth.subtype, 'error');
  assert.deepEqual(synth.errors, ['exited without settling']);
  assert.equal(dangling.synthesizeResult('again'), null, 'already settled');
});

/* ========================================================================
 * 3. killProcessTree & createPiCliProvider
 * ======================================================================== */

test('killProcessTree: uses taskkill /T /PID with /F fallback on win32 and -pid SIGTERM -> SIGKILL on POSIX', async () => {
  // win32 fallback when graceful taskkill fails
  const winCalls = [];
  const winRes = await killProcessTree(9876, 'win32', {
    graceMs: 10,
    sleep: async () => {},
    isAlive: () => true,
    execFile: async (file, args) => {
      winCalls.push([file, ...args]);
      if (!args.includes('/F')) {
        const err = new Error('Process could only be terminated forcefully');
        err.code = 1;
        throw err;
      }
      return { stdout: 'SUCCESS', stderr: '' };
    }
  });
  assert.equal(winRes.ok, true);
  assert.equal(winRes.forced, true);
  assert.deepEqual(winCalls, [
    ['taskkill', '/T', '/PID', '9876'],
    ['taskkill', '/F', '/T', '/PID', '9876']
  ]);

  // POSIX: SIGTERM to -pid followed by SIGKILL when process stays alive
  const posixSignals = [];
  const posixRes = await killProcessTree(5555, 'linux', {
    graceMs: 1,
    pollIntervalMs: 1,
    sleep: async () => {},
    isAlive: () => !posixSignals.some(([, signal]) => signal === 'SIGKILL'),
    kill: (targetPid, sig) => { posixSignals.push([targetPid, sig]); }
  });
  assert.equal(posixRes.ok, true);
  assert.equal(posixRes.forced, true);
  assert.deepEqual(posixSignals, [[-5555, 'SIGTERM'], [-5555, 'SIGKILL']]);
});

test('createPiCliProvider: pipes prompt via stdin, strips session markers & ELECTRON_RUN_AS_NODE, synthesizes result on agent_settled, handles abort', async () => {
  const dirtyEnv = { PATH: '/usr/bin', KEEP_ME: 'yes' };
  for (const marker of BLOCKED_CHILD_ENV_KEYS) dirtyEnv[marker] = 'inherited';

  let spawned = null;
  let probe;
  const fakeChild = createFakeChild(7777);

  const provider = createPiCliProvider({
    resolveRuntime: () => ({ command: '/fake/pi', prefix: [] }),
    env: dirtyEnv,
    platform: 'linux',
    healthTimeoutMs: 7500,
    execFile: async (command, args, opts) => {
      probe = { command, args, opts };
      return { stdout: '1.10.0\r\n' };
    },
    spawnProcess: (command, args, opts) => {
      spawned = { command, args, opts };
      queueMicrotask(() => {
        fakeChild.stdout.write('not-json\r\nnull\n');
        fakeChild.stdout.write(`${JSON.stringify({ type: 'session', version: 3, id: 's-1', cwd: '/tmp/proj' })}\r\n`);
        const reply = { type: 'message_end', message: { role: 'assistant', model: 'glm-4.7', content: [{ type: 'text', text: '你好' }], usage: { input: 10, output: 5 }, stopReason: 'stop' } };
        const bytes = Buffer.from(JSON.stringify(reply) + '\n');
        const split = bytes.indexOf(Buffer.from('你')) + 1;
        fakeChild.stdout.write(bytes.subarray(0, split));
        fakeChild.stdout.write(bytes.subarray(split));
        fakeChild.stdout.end(JSON.stringify({ type: 'agent_settled', aborted: false }));
        fakeChild.emit('close', 0, null);
      });
      return fakeChild;
    }
  });

  const health = await provider.checkHealth();
  assert.deepEqual(health, { ok: true, id: 'pi-cli', executable: '/fake/pi', version: '1.10.0' });
  assert.deepEqual(probe, { command: '/fake/pi', args: ['--version'], opts: {
    env: { PATH: '/usr/bin', KEEP_ME: 'yes' }, timeout: 7500, windowsHide: true
  } });

  const events = [];
  for await (const ev of provider.execute({
    cwd: '/tmp/proj',
    userPrompt: 'Analyze requirements via stdin',
    toolPolicy: { mode: 'read-only' },
    session: { mode: 'ephemeral' }
  })) {
    events.push(ev);
  }

  assert.equal(spawned.command, '/fake/pi');
  assert.deepEqual(spawned.args, ['--mode', 'json', '--no-session', '--no-extensions', '--no-mcp', '--tools', 'read,find,grep']);
  assert.equal(spawned.opts.detached, true);
  assert.equal(spawned.opts.env.KEEP_ME, 'yes');
  for (const marker of BLOCKED_CHILD_ENV_KEYS) {
    assert.equal(spawned.opts.env[marker], undefined, `must strip ${marker}`);
  }
  assert.equal(fakeChild.stdinChunks.join(''), 'Analyze requirements via stdin');
  assert.equal(spawned.args.includes('Analyze requirements via stdin'), false);

  const textDeltas = events.filter(e => e.type === 'agent:text_delta').map(e => e.text);
  assert.deepEqual(textDeltas, ['你好']);
  assert.equal(events.at(-1).type, 'result');
  assert.equal(events.at(-1).text, '你好');
  assert.equal(events.at(-1).subtype, 'success');
  assert.equal(events.at(-1).providerSessionId, 's-1');

  // 零退出码但没有 agent_settled：合成失败 result，而不是静默结束
  const danglingChild = createFakeChild(7778);
  const danglingProvider = createPiCliProvider({
    resolveRuntime: () => ({ command: '/fake/pi', prefix: [] }),
    env: {},
    platform: 'linux',
    spawnProcess: () => {
      queueMicrotask(() => {
        danglingChild.stdout.write(`${JSON.stringify({ type: 'session', id: 's-2' })}\n`);
        danglingChild.stdout.end();
        danglingChild.emit('close', 0, null);
      });
      return danglingChild;
    }
  });
  const danglingEvents = [];
  for await (const ev of danglingProvider.execute({ userPrompt: 'x' })) danglingEvents.push(ev);
  const danglingResult = danglingEvents.at(-1);
  assert.equal(danglingResult.type, 'result');
  assert.equal(danglingResult.subtype, 'error');
  assert.match(danglingResult.errors[0], /agent_settled/);

  // 非零退出码且没有收口：抛出携带 stderr 的错误
  const crashChild = createFakeChild(7779);
  const crashProvider = createPiCliProvider({
    resolveRuntime: () => ({ command: '/fake/pi', prefix: [] }),
    env: {},
    platform: 'linux',
    spawnProcess: () => {
      queueMicrotask(() => {
        crashChild.stderr.write('pi exploded');
        const reply = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' };
        for (const entry of [{ type: 'message_end', message: reply }, { type: 'agent_settled' }]) {
          crashChild.stdout.write(JSON.stringify(entry) + '\n');
        }
        crashChild.emit('close', 3, null);
      });
      return crashChild;
    }
  });
  await assert.rejects(async () => {
    for await (const _ev of crashProvider.execute({ userPrompt: 'x' })) { /* drain */ }
  }, err => err.code === 'PROVIDER_EXIT_ERROR' && /pi exploded/.test(err.stderr));

  // Verify AbortSignal triggers deterministic killTree
  const killedPids = [];
  const abortChild = createFakeChild(8888);
  const abortProvider = createPiCliProvider({
    resolveRuntime: () => ({ command: '/fake/pi', prefix: [] }),
    env: {},
    platform: 'win32',
    killTree: async (pid, plat) => {
      killedPids.push({ pid, plat });
      abortChild.emit('close', 1, 'SIGTERM');
    },
    spawnProcess: () => abortChild
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('stop now')), 15);
  await assert.rejects(async () => {
    for await (const _ev of abortProvider.execute({ userPrompt: 'long task' }, ac.signal)) {
      // waiting for abort
    }
  }, err => err.name === 'AbortError');
  assert.deepEqual(killedPids, [{ pid: 8888, plat: 'win32' }]);
});

/* ========================================================================
 * 4. TaskRunnerPool: concurrency, cancel isolation, exclusivity, ring buffer
 * ======================================================================== */

test('TaskRunnerPool: runs 2 requirements in parallel, cancelling A does not affect B, and enforces same (reqId, stage) exclusivity', async () => {
  const started = new Set();
  const gates = new Map();
  let bothRunningResolve;
  const bothRunning = new Promise(resolve => { bothRunningResolve = resolve; });

  const provider = createMockProvider(async function* (spec, signal) {
    const reqTag = spec.userPrompt;
    started.add(reqTag);
    if (started.size === 2) bothRunningResolve();

    yield { type: 'agent:text_delta', text: `start-${reqTag}` };

    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const err = new Error('aborted by test');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      gates.set(reqTag, () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });

    yield { type: 'agent:text_delta', text: `-done-${reqTag}` };
    yield { type: 'result', subtype: 'success', isError: false, text: `result-${reqTag}` };
  });

  const pool = createTaskRunnerPool({ provider, maxConcurrency: 3 });

  const subA = pool.submit({ requirementId: 'req-A', stage: 'dbDesign', userPrompt: 'A' });
  const subB = pool.submit({ requirementId: 'req-B', stage: 'dbDesign', userPrompt: 'B' });
  assert.equal(subA.ok, true);
  assert.equal(subB.ok, true);

  // Exclusivity: duplicate (req-A, dbDesign) must be rejected while active
  const dupA = pool.submit({ requirementId: 'req-A', stage: 'dbDesign', userPrompt: 'A-dup' });
  assert.equal(dupA.ok, false);
  assert.equal(dupA.code, 'DUPLICATE_ACTIVE_RUN');
  assert.equal(dupA.activeRunId, subA.runId);

  // Wait until BOTH req-A and req-B are simultaneously executing inside the provider
  await bothRunning;
  assert.equal(pool.listRuns({ activeOnly: true }).length, 2);

  // Cancel req-A while req-B is still running
  const cancelRes = pool.cancel(subA.runId, 'User switched requirement');
  assert.equal(cancelRes.ok, true);
  const finalA = await subA.done;
  assert.equal(finalA.status, 'canceled');
  assert.equal(pool.getRun(subB.runId).status, 'running', 'cancelling A must not disturb B');

  // Now release req-B and verify it completes cleanly
  gates.get('B')();
  const finalB = await subB.done;
  assert.equal(finalB.status, 'completed');
  assert.equal(finalB.result, 'result-B');

  // After A is canceled (terminal), submitting (req-A, dbDesign) again must succeed
  const retryA = pool.submit({
    requirementId: 'req-A',
    stage: 'dbDesign',
    provider: createMockProvider(() => 'retry-ok')
  });
  assert.equal(retryA.ok, true);
  const finalRetryA = await retryA.done;
  assert.equal(finalRetryA.status, 'completed');
  assert.equal(finalRetryA.result, 'retry-ok');

  await pool.dispose();
});

test('TaskRunnerPool: bounded ring buffer and getRunEvents(runId, sinceSeq) replay strictly monotonic seq', async () => {
  const provider = createMockProvider(async function* () {
    for (let i = 1; i <= 8; i += 1) {
      yield { type: 'agent:text_delta', text: `chunk-${i};` };
    }
    yield { type: 'result', subtype: 'success', isError: false, text: 'all-done' };
  });

  const observed = [];
  const pool = createTaskRunnerPool({ provider, maxEventsPerRun: 5 });
  const unsubscribe = pool.subscribe(ev => observed.push(ev));

  const sub = pool.submit({ requirementId: 'req-ring', stage: 'discuss', userPrompt: 'hello' });
  await sub.done;
  unsubscribe();

  // Total emitted events = run:started (1) + 8 text_deltas (2..9) + run:completed (10) = 10
  assert.equal(observed.length, 10);
  assert.deepEqual(observed.map(e => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  // Bounded ring buffer keeps only the latest 5 events (seq 6..10)
  const bufferedAll = pool.getRunEvents(sub.runId, 0);
  assert.deepEqual(bufferedAll.map(e => e.seq), [6, 7, 8, 9, 10]);

  // SSE reconnect replay since seq 8 returns only seq 9 and 10
  const replayed = pool.getRunEvents(sub.runId, 8);
  assert.deepEqual(replayed.map(e => e.seq), [9, 10]);
  assert.equal(replayed.at(-1).type, 'run:completed');

  await pool.dispose();
});

/* ========================================================================
 * 5. Automatic Repair Loop (3-layer guarantee + exhaustion + domain lint)
 * ======================================================================== */

test('TaskRunnerPool: automatic repair loop recovers malformed JSON -> schema-invalid -> valid with repairAttempts: 2', async () => {
  const seenPrompts = [];
  const seenRepairContexts = [];
  let attemptCount = 0;

  const provider = createMockProvider((spec) => {
    attemptCount += 1;
    seenPrompts.push(spec.userPrompt);
    seenRepairContexts.push(spec.repairContext ?? null);
    if (attemptCount === 1) {
      return '{ "tables": [ broken json';
    }
    if (attemptCount === 2) {
      return JSON.stringify({ tables: [] });
    }
    return JSON.stringify({
      tables: [{ name: 'orders', fields: [{ name: 'id', type: 'BIGINT' }] }]
    });
  });

  const validate = (output, rawText) => {
    if (!output || typeof output !== 'object') {
      return { ok: false, errors: [{ path: '$', message: `Malformed JSON output (${rawText.slice(0, 20)})` }] };
    }
    if (!Array.isArray(output.tables) || output.tables.length === 0) {
      return { ok: false, errors: [{ path: 'tables', message: 'tables must be a non-empty array' }] };
    }
    return { ok: true, data: output, errors: [] };
  };

  const lint = (data) => [
    { severity: 'warning', rule: 'missing-comment', message: `Table ${data.tables[0].name} has no comment` }
  ];

  const pool = createTaskRunnerPool({ provider });
  const sub = pool.submit({
    requirementId: 'req-repair',
    stage: 'dbDesign',
    userPrompt: 'Design tables for order checkout',
    validate,
    lint,
    maxRepairs: 2
  });

  const finalRun = await sub.done;
  assert.equal(finalRun.status, 'completed');
  assert.equal(finalRun.repairAttempts, 2);
  assert.deepEqual(finalRun.result, {
    tables: [{ name: 'orders', fields: [{ name: 'id', type: 'BIGINT' }] }]
  });
  assert.equal(finalRun.diagnostics.length, 1);
  assert.equal(finalRun.diagnostics[0].severity, 'warning');

  const events = pool.getRunEvents(sub.runId, 0);
  const repairEvents = events.filter(e => e.type === 'contract:repairing');
  assert.equal(repairEvents.length, 2);
  assert.equal(repairEvents[0].attempt, 1);
  assert.equal(repairEvents[0].errors[0].path, '$');
  assert.equal(repairEvents[1].attempt, 2);
  assert.equal(repairEvents[1].errors[0].path, 'tables');

  // Verify exact structured errors were fed back into repair prompts
  assert.match(seenPrompts[1], /Malformed JSON output/);
  assert.match(seenPrompts[2], /tables must be a non-empty array/);
  assert.equal(seenRepairContexts[1].attempt, 1);
  assert.equal(seenRepairContexts[2].attempt, 2);

  // Only one terminal event (run:completed) emitted after becoming valid
  assert.equal(events.filter(e => e.type === 'run:completed').length, 1);
  assert.equal(events.filter(e => e.type === 'run:failed').length, 0);

  await pool.dispose();
});

test('TaskRunnerPool: repair loop exhaustion emits run:failed preserving rawText and structured errors, and lint errors trigger repair', async () => {
  // Case A: Repair budget exhausted
  const badRaw = '{"tables": "not-an-array"}';
  const failingProvider = createMockProvider(() => badRaw);
  const pool = createTaskRunnerPool({ provider: failingProvider });

  const subFail = pool.submit({
    requirementId: 'req-exhaust',
    stage: 'dbDesign',
    userPrompt: 'Design tables',
    maxRepairs: 2,
    validate: (output) => {
      if (!Array.isArray(output?.tables)) {
        return { ok: false, errors: [{ path: 'tables', message: 'tables must be an array' }] };
      }
      return { ok: true, data: output };
    }
  });

  const failedRun = await subFail.done;
  assert.equal(failedRun.status, 'failed');
  assert.equal(failedRun.repairAttempts, 2);
  assert.equal(failedRun.rawText, badRaw);
  assert.equal(failedRun.errors[0].path, 'tables');

  const failEvents = pool.getRunEvents(subFail.runId, 0);
  assert.equal(failEvents.filter(e => e.type === 'contract:repairing').length, 2);
  assert.equal(failEvents.filter(e => e.type === 'run:completed').length, 0);
  const failEv = failEvents.find(e => e.type === 'run:failed');
  assert.ok(failEv);
  assert.equal(failEv.rawText, badRaw);
  assert.equal(failEv.errors[0].message, 'tables must be an array');

  // Case B: Layer-3 lint severity === 'error' triggers repair and passes once fixed
  let lintAttempt = 0;
  const lintProvider = createMockProvider(() => {
    lintAttempt += 1;
    return JSON.stringify({
      tables: [{ name: 'orders', hasPhysicalFk: lintAttempt === 1 }]
    });
  });
  const subLint = pool.submit({
    requirementId: 'req-lint',
    stage: 'dbDesign',
    provider: lintProvider,
    userPrompt: 'Design tables without physical FK',
    validate: (out) => ({ ok: Boolean(out?.tables), data: out, errors: [] }),
    lint: (data) => data.tables[0].hasPhysicalFk
      ? [{ severity: 'error', rule: 'no-physical-fk', message: 'Physical foreign keys are forbidden' }]
      : []
  });
  const lintRun = await subLint.done;
  assert.equal(lintRun.status, 'completed');
  assert.equal(lintRun.repairAttempts, 1);
  assert.equal(lintRun.result.tables[0].hasPhysicalFk, false);

  await pool.dispose();
});

/* ========================================================================
 * 6. Real Git WorktreeManager & implement stage isolation/audit
 * ======================================================================== */

test('WorktreeManager: creates worktree, audits allowed & unauthorized edits (exact + directory prefix), diffs, and cleans up', async () => {
  await withTempDir('mailuo-wt-repo-', async (repoRoot) => {
    const git = initTempGitRepo(repoRoot);
    const manager = createWorktreeManager();

    // Non-git directory fails validation cleanly
    await withTempDir('mailuo-nongit-', async (nonGitDir) => {
      await assert.rejects(
        () => manager.createWorktree({ repoRoot: nonGitDir, runId: 'r0', slug: 'bad' }),
        /Not a git repository|failed/i
      );
    });

    const wt = await manager.createWorktree({
      repoRoot,
      runId: 'run-42',
      slug: 'Order Flow!'
    });

    assert.equal(wt.worktreePath, path.join(path.resolve(repoRoot), '.mailuo-worktrees', 'run-42'));
    assert.equal(wt.branch, 'mailuo/order-flow-run-42');
    assert.equal(existsSync(wt.worktreePath), true);

    // Modify 1 allowed file + add 1 file inside allowed directory + modify 1 unauthorized file + add 1 sibling-prefix unauthorized file
    writeFileSync(path.join(wt.worktreePath, 'src', 'allowed.js'), 'export const a = 100;\n', 'utf8');
    writeFileSync(path.join(wt.worktreePath, 'src', 'allowed-dir', 'added.js'), 'export const added = true;\n', 'utf8');
    writeFileSync(path.join(wt.worktreePath, 'src', 'other.js'), 'export const b = 999;\n', 'utf8');
    mkdirSync(path.join(wt.worktreePath, 'src', 'allowed-dir-evil'), { recursive: true });
    writeFileSync(path.join(wt.worktreePath, 'src', 'allowed-dir-evil', 'sneaky.js'), 'export const x = 0;\n', 'utf8');

    const audit = await manager.auditChanges({
      worktreePath: wt.worktreePath,
      allowedFiles: ['src\\allowed.js', './src/allowed-dir/']
    });

    assert.equal(audit.ok, false);
    assert.deepEqual(audit.changedFiles, [
      'src/allowed-dir-evil/sneaky.js',
      'src/allowed-dir/added.js',
      'src/allowed.js',
      'src/other.js'
    ]);
    assert.deepEqual(audit.allowedChanged, [
      'src/allowed-dir/added.js',
      'src/allowed.js'
    ]);
    assert.deepEqual(audit.unauthorizedFiles, [
      'src/allowed-dir-evil/sneaky.js',
      'src/other.js'
    ]);

    const diff = await manager.getDiff({ worktreePath: wt.worktreePath });
    assert.match(diff.patch, /export const a = 100;/);
    assert.match(diff.patch, /export const b = 999;/);
    assert.ok(diff.stat.includes('src/allowed.js'));
    assert.deepEqual(diff.untrackedFiles, ['src/allowed-dir-evil/sneaky.js', 'src/allowed-dir/added.js']);

    // Main repoRoot files must remain completely untouched
    assert.equal(readFileSync(path.join(repoRoot, 'src', 'allowed.js'), 'utf8'), 'export const a = 1;\n');
    assert.equal(readFileSync(path.join(repoRoot, 'src', 'other.js'), 'utf8'), 'export const b = 2;\n');

    // Clean up worktree and branch
    const removed = await manager.removeWorktree({
      repoRoot,
      worktreePath: wt.worktreePath,
      branch: wt.branch
    });
    assert.equal(removed.ok, true);
    assert.equal(existsSync(wt.worktreePath), false, 'worktree directory must be removed');
    const branches = git('branch', '--list', wt.branch).trim();
    assert.equal(branches, '', 'worktree branch must be deleted');
  });
});

test('TaskRunnerPool: implement stage creates worktree, runs provider inside worktreePath, audits changes, and never silently merges', async () => {
  await withTempDir('mailuo-impl-repo-', async (repoRoot) => {
    initTempGitRepo(repoRoot);
    const worktreeManager = createWorktreeManager();
    let providerCwd = null;

    const provider = createMockProvider((spec) => {
      providerCwd = spec.cwd;
      writeFileSync(path.join(spec.cwd, 'src', 'allowed.js'), 'export const a = 42;\n', 'utf8');
      writeFileSync(path.join(spec.cwd, 'src', 'other.js'), 'export const b = 42;\n', 'utf8');
      return JSON.stringify({ results: [{ id: 'T1', status: 'done' }] });
    });

    const pool = createTaskRunnerPool({ provider, worktreeManager });
    const sub = pool.submit({
      runId: 'impl-run-1',
      requirementId: 'req-impl',
      stage: 'implement',
      slug: 'checkout',
      repoRoot,
      allowedFiles: ['src/allowed.js'],
      userPrompt: 'Implement T1',
      validate: (out) => ({ ok: Array.isArray(out?.results), data: out, errors: [] })
    });

    const finalRun = await sub.done;
    assert.equal(finalRun.status, 'completed');
    assert.ok(finalRun.worktree);
    assert.equal(providerCwd, finalRun.worktree.worktreePath);
    assert.equal(finalRun.worktree.audit.ok, false);
    assert.deepEqual(finalRun.worktree.audit.allowedChanged, ['src/allowed.js']);
    assert.deepEqual(finalRun.worktree.audit.unauthorizedFiles, ['src/other.js']);

    const completedEv = pool.getRunEvents(sub.runId, 0).find(e => e.type === 'run:completed');
    assert.equal(completedEv.worktreePath, finalRun.worktree.worktreePath);
    assert.deepEqual(completedEv.audit.unauthorizedFiles, ['src/other.js']);

    // Main repo must NOT have received any edits
    assert.equal(readFileSync(path.join(repoRoot, 'src', 'allowed.js'), 'utf8'), 'export const a = 1;\n');
    assert.equal(readFileSync(path.join(repoRoot, 'src', 'other.js'), 'utf8'), 'export const b = 2;\n');

    await worktreeManager.removeWorktree({
      repoRoot,
      worktreePath: finalRun.worktree.worktreePath,
      branch: finalRun.worktree.branch
    });
    await pool.dispose();
  });
});

test('TaskRunnerPool: respects maxConcurrency queuing, conflictPolicy queue serialization, provider selection, and timeoutMs', async () => {
  const activeCountHistory = [];
  let active = 0;
  const order = [];
  const resolvers = new Map();

  const slowProvider = createMockProvider(async function* (spec, signal) {
    active += 1;
    activeCountHistory.push(active);
    order.push(`start:${spec.userPrompt}`);
    try {
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          const err = new Error(signal.reason?.message || 'aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        resolvers.set(spec.userPrompt, () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      order.push(`end:${spec.userPrompt}`);
      yield { type: 'result', subtype: 'success', isError: false, text: spec.userPrompt };
    } finally {
      active -= 1;
    }
  }, { id: 'slow' });

  const fastProvider = createMockProvider((spec) => `fast:${spec.userPrompt}`, { id: 'fast' });

  const pool = createTaskRunnerPool({
    providers: { slow: slowProvider, fast: fastProvider },
    maxConcurrency: 2,
    conflictPolicy: 'queue'
  });

  // Unknown providerId fails cleanly
  const badProv = pool.submit({ requirementId: 'r-x', stage: 'discuss', providerId: 'missing' });
  assert.equal(badProv.ok, false);
  assert.equal(badProv.code, 'NO_PROVIDER');

  // Submit 2 jobs for same (req-1, dbDesign) + 1 job for req-2 + 1 job for req-3
  const r1a = pool.submit({ requirementId: 'req-1', stage: 'dbDesign', providerId: 'slow', userPrompt: '1a' });
  const r1b = pool.submit({ requirementId: 'req-1', stage: 'dbDesign', providerId: 'slow', userPrompt: '1b' });
  const r2 = pool.submit({ requirementId: 'req-2', stage: 'dbDesign', providerId: 'slow', userPrompt: '2' });
  const r3 = pool.submit({ requirementId: 'req-3', stage: 'dbDesign', providerId: 'fast', userPrompt: '3' });

  // Wait a microtask tick for initial runs to enter provider
  await new Promise(r => setTimeout(r, 15));
  assert.equal(pool.getRun(r1a.runId).status, 'running');
  assert.equal(pool.getRun(r1b.runId).status, 'queued', 'same (req-1, dbDesign) must be serialized');
  assert.equal(pool.getRun(r2.runId).status, 'running');
  assert.equal(pool.getRun(r3.runId).status, 'queued', 'maxConcurrency=2 must queue 3rd concurrent run');

  // Finishing req-2 frees a slot -> r3 (req-3) starts while r1b still waits for r1a!
  resolvers.get('2')();
  assert.equal((await r2.done).status, 'completed');
  const finalR3 = await r3.done;
  assert.equal(finalR3.status, 'completed');
  assert.equal(finalR3.result, 'fast:3');
  assert.equal(pool.getRun(r1b.runId).status, 'queued', 'r1b must still wait for r1a');

  // Now finish r1a -> r1b starts and completes
  resolvers.get('1a')();
  assert.equal((await r1a.done).status, 'completed');
  await new Promise(r => setTimeout(r, 15));
  assert.equal(pool.getRun(r1b.runId).status, 'running');
  resolvers.get('1b')();
  assert.equal((await r1b.done).status, 'completed');

  assert.ok(Math.max(...activeCountHistory) <= 2, 'concurrency must never exceed maxConcurrency');
  assert.ok(order.indexOf('end:1a') < order.indexOf('start:1b'), '1b must start strictly after 1a ends');

  // Timeout test -> run:failed with RUN_TIMEOUT
  const timeoutRun = pool.submit({
    requirementId: 'req-timeout',
    stage: 'dbDesign',
    providerId: 'slow',
    userPrompt: 'hang',
    timeoutMs: 30
  });
  const timedOut = await timeoutRun.done;
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.errors[0].code, 'RUN_TIMEOUT');

  await pool.dispose();
});

/* ========================================================================
 * 7. Regression Tests: Worktree Containment, Usage Merge, costUsd/model,
 *    contract:validating, and StageRunner Policy/Validator Hardening
 * ======================================================================== */

test('WorktreeManager: rejects outside-container paths, symlink escapes, non-mailuo branches, and option-injected baseRef', async () => {
  await withTempDir('mailuo-wt-sec-', async (baseDir) => {
    const repoRoot = path.join(baseDir, 'repo');
    const outsideDir = path.join(baseDir, 'outside-victim');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const victimFile = path.join(outsideDir, 'precious.txt');
    writeFileSync(victimFile, 'must-survive', 'utf8');

    initTempGitRepo(repoRoot);
    const manager = createWorktreeManager();

    // 1. Reject `-`-prefixed baseRef (git option injection)
    await assert.rejects(
      () => manager.createWorktree({ repoRoot, runId: 'r-opt', slug: 's', baseRef: '--orphan' }),
      /Invalid baseRef/i
    );
    await assert.rejects(
      () => manager.createWorktree({ repoRoot, runId: 'r-opt2', slug: 's', baseRef: '-f' }),
      /Invalid baseRef/i
    );

    // 2. Reject removeWorktree targeting a path outside .mailuo-worktrees (never runs rmSync!)
    await assert.rejects(
      () => manager.removeWorktree({ repoRoot, worktreePath: outsideDir }),
      /escapes \.mailuo-worktrees/i
    );
    assert.equal(existsSync(victimFile), true, 'outside directory must never be touched');

    // 3. Reject removeWorktree targeting the container root itself or repoRoot
    await assert.rejects(
      () => manager.removeWorktree({ repoRoot, worktreePath: path.join(repoRoot, '.mailuo-worktrees') }),
      /escapes \.mailuo-worktrees/i
    );
    await assert.rejects(
      () => manager.removeWorktree({ repoRoot, worktreePath: repoRoot }),
      /escapes \.mailuo-worktrees/i
    );

    // 4. Reject symlink/junction escape inside .mailuo-worktrees
    const containerDir = path.join(repoRoot, '.mailuo-worktrees');
    mkdirSync(containerDir, { recursive: true });
    const linkPath = path.join(containerDir, 'symlink-escape');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(outsideDir, linkPath, linkType);
    await assert.rejects(
      () => manager.removeWorktree({ repoRoot, worktreePath: linkPath }),
      /symbolic link|escapes/i
    );
    assert.equal(existsSync(victimFile), true, 'symlink target must never be deleted');

    // 5. Reject deleting non-mailuo branches or option-like branch names
    await assert.rejects(
      () => manager.removeWorktree({ repoRoot, branch: 'main' }),
      /non-mailuo|invalid branch/i
    );
    await assert.rejects(
      () => manager.removeWorktree({ repoRoot, branch: '--all' }),
      /non-mailuo|invalid branch/i
    );
    await assert.rejects(
      () => manager.removeWorktree({ repoRoot, branch: 'mailuo/a..b' }),
      /non-mailuo|invalid branch/i
    );
  });
});

test('pi usage events & TaskRunnerPool: usage preserves contextTokens/model, tracks costUsd, and emits contract:validating', async () => {
  // 1. pi 的 message_end 携带完整 usage：input/cacheRead/cacheWrite 合成 contextTokens
  const startEvs = createPiEventTranslator().push({
    type: 'message_end',
    message: {
      role: 'assistant',
      model: 'glm-4.7',
      content: [{ type: 'text', text: '…' }],
      usage: { input: 1000, cacheRead: 500, cacheWrite: 200, output: 5 },
      stopReason: 'stop'
    }
  });
  const usageEv = startEvs.find(e => e.type === 'agent:usage');
  assert.ok(usageEv, 'message_end must emit usage');
  assert.deepEqual(usageEv.usage, {
    contextTokens: 1700,
    inputTokens: 1000,
    cacheReadTokens: 500,
    cacheCreationTokens: 200,
    outputTokens: 5,
    model: 'glm-4.7'
  });

  // 2. mergeUsage preserves contextTokens and model across later partial updates
  const deltaEvs = [{ type: 'agent:usage', usage: { outputTokens: 180 } }];
  const merged = mergeUsage(usageEv.usage, deltaEvs[0].usage);
  assert.equal(merged.contextTokens, 1700);
  assert.equal(merged.inputTokens, 1000);
  assert.equal(merged.cacheReadTokens, 500);
  assert.equal(merged.cacheCreationTokens, 200);
  assert.equal(merged.outputTokens, 180);
  assert.equal(merged.model, 'glm-4.7');

  // 3. TaskRunnerPool tracks model, costUsd, merged usage, and emits contract:validating right before validate()
  const provider = createMockProvider(async function* () {
    yield { type: 'run:started', providerSessionId: 'sess-u1', model: 'glm-4.7' };
    yield usageEv;
    yield { type: 'agent:text_delta', text: '{"ok":true}' };
    yield deltaEvs[0];
    yield {
      type: 'result',
      subtype: 'success',
      isError: false,
      text: '{"ok":true}',
      providerSessionId: 'sess-u1',
      costUsd: 0.0125,
      usage: { outputTokens: 195 }
    };
  });

  const pool = createTaskRunnerPool({ provider });
  const observedOrder = [];
  const sub = pool.submit({
    requirementId: 'req-usage',
    stage: 'digest',
    userPrompt: 'summarize',
    validate: (out) => {
      observedOrder.push('validate-called');
      return { ok: Boolean(out?.ok), data: out };
    }
  });
  pool.subscribe((ev) => {
    if (ev.runId === sub.runId && (ev.type === 'contract:validating' || ev.type === 'run:completed')) {
      observedOrder.push(ev.type);
    }
  });

  const finalRun = await sub.done;
  assert.equal(finalRun.status, 'completed');
  assert.equal(finalRun.model, 'glm-4.7');
  assert.equal(finalRun.costUsd, 0.0125);
  assert.equal(finalRun.usage.contextTokens, 1700);
  assert.equal(finalRun.usage.outputTokens, 195);
  assert.equal(finalRun.usage.model, 'glm-4.7');

  const events = pool.getRunEvents(sub.runId, 0);
  const validatingIdx = events.findIndex(e => e.type === 'contract:validating');
  const completedIdx = events.findIndex(e => e.type === 'run:completed');
  assert.ok(validatingIdx >= 0, 'contract:validating event must be emitted');
  assert.ok(validatingIdx < completedIdx, 'contract:validating must precede run:completed');
  assert.equal(events[validatingIdx].attempt, 1);
  assert.equal(events[completedIdx].model, 'glm-4.7');
  assert.equal(events[completedIdx].costUsd, 0.0125);

  await pool.dispose();
});

test('stage-runner: enforces hard toolPolicy upper bound, handles trailing JSON snippets in validator, and persists model/costUsd', async () => {
  // 1. enforceToolPolicy hard upper bound
  assert.deepEqual(enforceToolPolicy('dbDesign', null), {
    mode: 'read-only',
    allowedTools: ['Read', 'Glob', 'Grep']
  });
  assert.deepEqual(enforceToolPolicy('dbDesign', { mode: 'scoped-write' }), {
    mode: 'read-only',
    allowedTools: ['Read', 'Glob', 'Grep']
  });
  assert.deepEqual(enforceToolPolicy('dbDesign', { mode: 'read-only', allowedTools: ['Read', 'Bash'] }), {
    mode: 'read-only',
    allowedTools: ['Read', 'Glob', 'Grep']
  });
  assert.deepEqual(enforceToolPolicy('dbDesign', { mode: 'none' }), { mode: 'none' });
  assert.deepEqual(enforceToolPolicy('digest', { mode: 'read-only' }), { mode: 'none' });

  // 2. createStageValidator falls back to extractStageJson on trailing illustrative JSON
  const validDigest = {
    goal: 'Support multi-coupon checkout',
    background: '',
    scope: 'Self-operated items',
    constraints: '',
    acceptance: ['No overselling'],
    openQuestions: []
  };
  const rawWithTrailing = [
    '```json',
    JSON.stringify(validDigest),
    '```',
    '',
    'Example note:',
    '```json',
    '{"illustrativeOnly": true}',
    '```'
  ].join('\n');
  const validator = createStageValidator('digest');
  const valRes = validator({ illustrativeOnly: true }, rawWithTrailing);
  assert.equal(valRes.ok, true);
  assert.equal(valRes.data.goal, 'Support multi-coupon checkout');

  // 3. createStageRunner persists model/costUsd and ensures memoryFallback requirements commit revisions
  const savedRuns = new Map();
  const committedRevs = [];
  const memStore = {
    isMemoryFallback: true,
    reqs: new Map(),
    getRequirement: id => memStore.reqs.get(String(id)) || null,
    ensureRequirement({ id, name }) {
      const rec = { id: String(id), name: String(name || id) };
      memStore.reqs.set(rec.id, rec);
      return rec;
    },
    saveRun: r => { savedRuns.set(r.id, { ...r }); return r; },
    getRun: id => savedRuns.get(id) || null,
    updateRun: (id, patch) => {
      const next = { ...(savedRuns.get(id) || {}), ...patch };
      savedRuns.set(id, next);
      return next;
    },
    appendRunEvent: () => ({}),
    getStageHead: () => null,
    commitRevision: p => {
      const rev = { id: 'rev-mem-1', version: 1, stage: p.stage, requirementId: p.requirementId };
      committedRevs.push(rev);
      return rev;
    }
  };

  let observedSpec = null;
  const provider = createMockProvider(async function* (spec) {
    observedSpec = spec;
    yield { type: 'run:started', providerSessionId: 'sid-sr1', model: 'claude-opus-4-6' };
    yield {
      type: 'result',
      subtype: 'success',
      isError: false,
      text: rawWithTrailing,
      providerSessionId: 'sid-sr1',
      costUsd: 0.042,
      usage: { input_tokens: 400, output_tokens: 90 }
    };
  });

  const runner = createStageRunner({ store: memStore, provider });
  const startRes = await runner.startStageRun({
    requirementId: 'mem-req-1',
    stage: 'digest',
    toolPolicy: null,
    env: { SHOULD_BE_STRIPPED: '1' },
    userPrompt: 'digest'
  });
  const done = await startRes.done;
  assert.equal(done.status, 'completed');
  assert.deepEqual(observedSpec.toolPolicy, { mode: 'none' });
  assert.equal(observedSpec.env, undefined);
  assert.equal(committedRevs.length, 1);
  assert.equal(committedRevs[0].requirementId, 'mem-req-1');
  const stored = savedRuns.get(startRes.runId);
  assert.equal(stored.model, 'claude-opus-4-6');
  assert.equal(stored.costUsd, 0.042);

  await runner.dispose();
});


test('stage-runner: batches high-frequency partial deltas into appendRunEvents and preserves ordering', async () => {
  const rowCalls = [];
  const batchCalls = [];
  const savedRuns = new Map();
  const memStore = {
    isMemoryFallback: true,
    reqs: new Map(),
    getRequirement: id => memStore.reqs.get(String(id)) || null,
    ensureRequirement({ id, name }) {
      const rec = { id: String(id), name: String(name || id) };
      memStore.reqs.set(rec.id, rec);
      return rec;
    },
    saveRun: r => { savedRuns.set(r.id, { ...r }); return r; },
    getRun: id => savedRuns.get(id) || null,
    updateRun: (id, patch) => {
      const next = { ...(savedRuns.get(id) || {}), ...patch };
      savedRuns.set(id, next);
      return next;
    },
    appendRunEvent: (runId, evt) => {
      rowCalls.push({ runId, type: evt.type, seq: evt.seq });
      return { runId, seq: evt.seq, type: evt.type };
    },
    appendRunEvents: (runId, events) => {
      batchCalls.push({
        runId,
        events: events.map(e => ({ seq: e.seq, type: e.type, text: e.payload?.text })),
      });
      return events.length;
    },
    getStageHead: () => null,
    commitRevision: p => ({ id: 'rev-pd-1', version: 1, stage: p.stage, requirementId: p.requirementId })
  };

  const validDigest = { goal: 'g', background: '', scope: 's', constraints: '', acceptance: [], openQuestions: [] };
  const provider = createMockProvider(async function* () {
    yield { type: 'run:started', providerSessionId: 'sid-pd' };
    yield { type: 'agent:text_delta', text: 'partial-1 ', partial: true };
    yield { type: 'agent:text_delta', text: 'partial-2 ', partial: true };
    yield { type: 'agent:thinking', text: 'thinking-1', partial: true };
    // 非增量事件先冲刷缓冲（批次 #1）
    yield { type: 'agent:usage', usage: { input_tokens: 10, output_tokens: 2 } };
    yield { type: 'agent:text_delta', text: 'partial-3', partial: true };
    yield {
      type: 'result',
      subtype: 'success',
      isError: false,
      text: JSON.stringify(validDigest),
      providerSessionId: 'sid-pd',
      usage: { input_tokens: 30, output_tokens: 5 }
    };
  });

  const runner = createStageRunner({ store: memStore, provider });
  const emitted = [];
  runner.on('event', evt => emitted.push({
    type: evt.type,
    seq: evt.seq,
    partial: evt.partial,
    persisted: evt.persisted
  }));

  const startRes = await runner.startStageRun({
    requirementId: 'pd-req-1',
    stage: 'digest',
    toolPolicy: null,
    userPrompt: 'digest'
  });
  const done = await startRes.done;
  assert.equal(done.status, 'completed');

  // 非增量事件逐行落库；partial 增量绝不逐行
  const rowTypes = rowCalls.map(c => c.type);
  assert.ok(rowTypes.includes('run:started'));
  assert.ok(rowTypes.includes('run:completed'));
  assert.equal(rowTypes.some(t => t === 'agent:text_delta' || t === 'agent:thinking'), false,
    'partial deltas must never be written row-by-row');
  assert.ok(rowCalls.every(c => c.runId === startRes.runId));

  // 两次冲刷：agent:usage 前一批，终态事件前一批
  assert.equal(batchCalls.length, 2);
  assert.equal(batchCalls[0].runId, startRes.runId);
  assert.deepEqual(batchCalls[0].events.map(e => e.text), ['partial-1 ', 'partial-2 ', 'thinking-1']);
  assert.deepEqual(batchCalls[1].events.map(e => e.text), ['partial-3']);

  // 订阅侧 partial 事件当场认领 persisted，且全局 seq 单调递增
  const partialEmitted = emitted.filter(e => e.partial === true);
  assert.equal(partialEmitted.length, 4);
  assert.ok(partialEmitted.every(e => e.persisted === true));
  const seqs = emitted.map(e => e.seq);
  for (let i = 1; i < seqs.length; i += 1) {
    assert.ok(seqs[i] > seqs[i - 1], 'event seq must be monotonically increasing');
  }

  // 批次落库先于终态单行事件：所有 batch seq < run:completed 的 seq
  const completedRow = rowCalls.find(c => c.type === 'run:completed');
  assert.ok(completedRow);
  const maxBatchSeq = Math.max(...batchCalls.flatMap(b => b.events.map(e => e.seq)));
  assert.ok(completedRow.seq > maxBatchSeq);

  await runner.dispose();
});

test('stage-runner: flushes delta batch at the 200-event limit and degrades to row-by-row without appendRunEvents', async () => {
  const validDigest = { goal: 'g', background: '', scope: 's', constraints: '', acceptance: [], openQuestions: [] };

  function makeTrackingStore({ withBatch }) {
    const store = {
      isMemoryFallback: true,
      reqs: new Map(),
      rowCalls: [],
      batchCalls: [],
      savedRuns: new Map(),
      getRequirement: id => store.reqs.get(String(id)) || null,
      ensureRequirement({ id, name }) {
        const rec = { id: String(id), name: String(name || id) };
        store.reqs.set(rec.id, rec);
        return rec;
      },
      saveRun: r => { store.savedRuns.set(r.id, { ...r }); return r; },
      getRun: id => store.savedRuns.get(id) || null,
      updateRun: (id, patch) => {
        const next = { ...(store.savedRuns.get(id) || {}), ...patch };
        store.savedRuns.set(id, next);
        return next;
      },
      appendRunEvent: (runId, evt) => {
        store.rowCalls.push({ runId, type: evt.type, seq: evt.seq });
        return { runId, seq: evt.seq, type: evt.type };
      },
      getStageHead: () => null,
      commitRevision: p => ({ id: 'rev-lim-1', version: 1, stage: p.stage, requirementId: p.requirementId })
    };
    if (withBatch) {
      store.appendRunEvents = (runId, events) => {
        store.batchCalls.push({ runId, events: events.map(e => ({ seq: e.seq, text: e.payload?.text })) });
        return events.length;
      };
    }
    return store;
  }

  // —— 1. 批次上限（200）触发中途冲刷 ——
  {
    const store = makeTrackingStore({ withBatch: true });
    const provider = createMockProvider(async function* () {
      yield { type: 'run:started', providerSessionId: 'sid-lim' };
      for (let i = 1; i <= 205; i += 1) {
        yield { type: 'agent:text_delta', text: `t${i} `, partial: true };
      }
      yield {
        type: 'result',
        subtype: 'success',
        isError: false,
        text: JSON.stringify(validDigest),
        providerSessionId: 'sid-lim',
        usage: { input_tokens: 50, output_tokens: 9 }
      };
    });

    const runner = createStageRunner({ store, provider });
    const res = await runner.startStageRun({
      requirementId: 'lim-req-1',
      stage: 'digest',
      toolPolicy: null,
      userPrompt: 'digest'
    });
    const done = await res.done;
    assert.equal(done.status, 'completed');

    // 205 个 partial：第 200 个触发上限冲刷，终态事件前冲刷剩余 5 个
    assert.equal(store.batchCalls.length, 2, 'exactly two batch flushes: limit trigger + terminal flush');
    assert.equal(store.batchCalls[0].events.length, 200);
    assert.equal(store.batchCalls[0].events[199].text, 't200 ');
    assert.equal(store.batchCalls[1].events.length, 5);
    assert.equal(store.batchCalls[1].events[0].text, 't201 ');
    assert.equal(store.rowCalls.some(c => c.type === 'agent:text_delta'), false);
    await runner.dispose();
  }

  // —— 2. store 不提供 appendRunEvents（内存回退）时退化为逐行落库 ——
  {
    const store = makeTrackingStore({ withBatch: false });
    const provider = createMockProvider(async function* () {
      yield { type: 'run:started', providerSessionId: 'sid-deg' };
      yield { type: 'agent:text_delta', text: 'p1 ', partial: true };
      yield { type: 'agent:text_delta', text: 'p2', partial: true };
      yield {
        type: 'result',
        subtype: 'success',
        isError: false,
        text: JSON.stringify(validDigest),
        providerSessionId: 'sid-deg',
        usage: { input_tokens: 20, output_tokens: 4 }
      };
    });

    const runner = createStageRunner({ store, provider });
    const emitted = [];
    runner.on('event', evt => emitted.push({ type: evt.type, partial: evt.partial, persisted: evt.persisted }));
    const res = await runner.startStageRun({
      requirementId: 'deg-req-1',
      stage: 'digest',
      toolPolicy: null,
      userPrompt: 'digest'
    });
    const done = await res.done;
    assert.equal(done.status, 'completed');

    // 无批量 API：partial 逐行走 appendRunEvent，且订阅侧 persisted 仍然为 true
    const deltaRows = store.rowCalls.filter(c => c.type === 'agent:text_delta');
    assert.equal(deltaRows.length, 2, 'partials must degrade to row-by-row persistence');
    assert.ok(deltaRows.every(c => c.runId === res.runId));
    const emittedDeltas = emitted.filter(e => e.partial === true);
    assert.equal(emittedDeltas.length, 2);
    assert.ok(emittedDeltas.every(e => e.persisted === true));
    await runner.dispose();
  }
});

test('Pi accepts a recovered assistant turn and emits streamed text once', () => {
  const pi = createPiEventTranslator();
  pi.push({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
  const delta = pi.push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } });
  assert.equal(delta[0].text, 'ok');
  const end = pi.push({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] } });
  assert.equal(end.length, 0);
  const [result] = pi.push({ type: 'agent_settled' });
  assert.equal(result.text, 'ok');
  assert.equal(result.isError, false);
});
