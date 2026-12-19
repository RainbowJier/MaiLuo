import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockProvider } from '../daemon/agent-provider.mjs';
import { createDaemonClient } from '../daemon/client.mjs';
import { startDaemon } from '../daemon/index.mjs';
import { buildStagePrompt } from '../electron/main/analyzer.mjs';
import { createDaemonBridge, parseDaemonStdoutLines } from '../electron/main/daemon-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const VUE_SPRING_DEMO = path.join(REPO_ROOT, 'vue-spring-demo');

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mailuo-daemon-bridge-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function makeInvalidDbDesignWithFk() {
  return {
    dialect: 'mysql',
    summary: '订单与优惠券表设计（含违规物理外键）',
    tables: [
      {
        id: 'sys_user',
        name: 'sys_user',
        comment: '用户表',
        purpose: '复用现有用户表',
        status: 'existing',
        fields: [
          { name: 'id', type: 'BIGINT', nullable: false, default: null, pk: true, autoIncrement: true, unique: false, comment: '主键' },
        ],
        indexes: [],
      },
      {
        id: 't_coupon_order',
        name: 't_coupon_order',
        comment: '优惠券订单关联表',
        purpose: '记录下单用券明细',
        status: 'new',
        fields: [
          { name: 'id', type: 'BIGINT', nullable: false, default: null, pk: true, autoIncrement: true, unique: false, comment: '主键' },
          { name: 'user_id', type: 'BIGINT', nullable: false, default: null, pk: false, autoIncrement: false, unique: false, foreignKey: 'sys_user.id', comment: '用户ID' },
        ],
        indexes: [
          { name: 'idx_coupon_order_user', columns: ['user_id'], unique: false },
        ],
      },
    ],
    relations: [
      {
        id: 'rel_order_user',
        from: { table: 't_coupon_order', columns: ['user_id'] },
        to: { table: 'sys_user', columns: ['id'] },
        cardinality: 'N:1',
        kind: 'direct',
        onDelete: 'restrict',
        desc: '订单归属用户',
      },
    ],
    openQuestions: [],
  };
}

function makeValidDbDesign({ summary = '下单叠加优惠券表设计' } = {}) {
  return {
    dialect: 'mysql',
    summary,
    tables: [
      {
        id: 'sys_user',
        name: 'sys_user',
        comment: '用户表',
        purpose: '复用现有用户表',
        status: 'existing',
        fields: [
          { name: 'id', type: 'BIGINT', nullable: false, default: null, pk: true, autoIncrement: true, unique: false, comment: '主键' },
        ],
        indexes: [],
      },
      {
        id: 't_coupon_order',
        name: 't_coupon_order',
        comment: '优惠券订单关联表',
        purpose: '记录下单用券明细',
        status: 'new',
        fields: [
          { name: 'id', type: 'BIGINT', nullable: false, default: null, pk: true, autoIncrement: true, unique: false, comment: '主键' },
          { name: 'user_id', type: 'BIGINT', nullable: false, default: null, pk: false, autoIncrement: false, unique: false, comment: '引用 sys_user.id' },
          { name: 'coupon_code', type: 'VARCHAR(64)', nullable: false, default: '', pk: false, autoIncrement: false, unique: false, comment: '优惠券编码' },
        ],
        indexes: [
          { name: 'idx_coupon_order_user', columns: ['user_id'], unique: false },
        ],
      },
    ],
    relations: [
      {
        id: 'rel_order_user',
        from: { table: 't_coupon_order', columns: ['user_id'] },
        to: { table: 'sys_user', columns: ['id'] },
        cardinality: 'N:1',
        kind: 'direct',
        onDelete: 'restrict',
        desc: '订单归属用户（应用层维护，无物理外键）',
      },
    ],
    openQuestions: [],
  };
}

test('end-to-end daemon: SQLite WAL + indexer + contract repair loop + revision rollback + repo.export', async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, 'daemon-data');
    const exportDir = path.join(dir, 'exported-repo');
    const lockFile = path.join(dataDir, 'daemon.lock');
    const recordedSpecs = [];

    const mockProvider = createMockProvider([
      (spec) => {
        recordedSpecs.push(spec);
        // Delay slightly so SSE subscriber attaches before completion while backlog also works cleanly
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              providerSessionId: 'mock-session-1',
              text: `\`\`\`json\n${JSON.stringify(makeInvalidDbDesignWithFk(), null, 2)}\n\`\`\``,
              usage: { input_tokens: 120, output_tokens: 80 },
            });
          }, 30);
        });
      },
      (spec) => {
        recordedSpecs.push(spec);
        return {
          providerSessionId: 'mock-session-1',
          text: `\`\`\`json\n${JSON.stringify(makeValidDbDesign(), null, 2)}\n\`\`\``,
          usage: { input_tokens: 150, output_tokens: 95 },
        };
      },
    ]);

    const runtime = await startDaemon({
      dataDir,
      lockFile,
      port: 0,
      token: 'e2e-bridge-token',
      migrateLegacy: false,
      provider: mockProvider,
    });

    try {
      const client = createDaemonClient({ endpoint: runtime.info.endpoint, token: runtime.token });

      // 1. Upsert workspace pointing at vue-spring-demo, create requirement, commit discuss revision
      const ws = await client.call('workspace.upsert', {
        name: 'vue-spring-demo',
        rootPath: VUE_SPRING_DEMO,
        frontendPath: 'frontend',
        backendPath: 'backend',
        dialect: 'mysql',
      });
      assert.ok(ws.id);

      const req = await client.call('requirement.create', {
        workspaceId: ws.id,
        slug: 'coupon-order',
        name: '下单叠加优惠券',
        notes: '订单需关联 sys_user 并记录优惠券编码',
      });
      assert.ok(req.id);

      const discussRev = await client.call('revision.commit', {
        requirementId: req.id,
        stage: 'discuss',
        source: 'user',
        summary: '需求讨论确认',
        payload: {
          draft: {
            goal: {
              entries: [
                {
                  id: 'e1',
                  origin: 'me',
                  confirmed: true,
                  parts: [{ text: '支持下单使用优惠券并保留用券记录' }],
                },
              ],
            },
          },
        },
        confirmed: true,
      });
      assert.equal(discussRev.version, 1);

      // 2. Start dbDesign run via JSON-RPC and subscribe to SSE /runs/:runId/events
      const startedRun = await client.call('run.start', {
        workspaceId: ws.id,
        requirementId: req.id,
        stage: 'dbDesign',
      });
      assert.equal(startedRun.ok, true);
      const runId = startedRun.runId || startedRun.id;
      assert.ok(runId);

      const sseEvents = [];
      const sseRes = await client.subscribeRunEvents(runId, {
        sinceSeq: 0,
        onEvent: (evt) => sseEvents.push(evt),
      });

      assert.equal(sseRes.aborted, false);
      const eventTypes = sseEvents.map(e => e.type);
      assert.ok(eventTypes.includes('contract:repairing'), `expected contract:repairing in ${JSON.stringify(eventTypes)}`);
      assert.ok(eventTypes.includes('run:completed'), `expected run:completed in ${JSON.stringify(eventTypes)}`);

      // Verify attempt 1 compiled existingSchema from vue-spring-demo and attempt 2 received repair feedback
      assert.equal(recordedSpecs.length, 2);
      assert.match(recordedSpecs[0].userPrompt, /sys_user/, 'dbDesign prompt should include existingSchema from vue-spring-demo');
      assert.match(recordedSpecs[1].userPrompt, /foreignKey/, 'repair prompt should describe the physical foreignKey error');

      const repairingEvt = sseEvents.find(e => e.type === 'contract:repairing');
      assert.ok(repairingEvt?.payload?.errors?.length > 0);
      assert.match(JSON.stringify(repairingEvt.payload.errors), /foreignKey/);

      const completedEvt = sseEvents.find(e => e.type === 'run:completed');
      assert.equal(completedEvt?.payload?.repairAttempts, 1);
      assert.equal(completedEvt?.payload?.data?.tables?.length, 2);

      // Verify run & events & v1 revision persisted in SQLite
      const dbRun = await client.call('run.get', { runId });
      assert.equal(dbRun.status, 'completed');
      assert.equal(dbRun.repairAttempts, 1);

      const dbEvents = await client.call('run.events', { runId, sinceSeq: 0 });
      assert.ok(dbEvents.some(e => e.type === 'contract:repairing'));
      assert.ok(dbEvents.some(e => e.type === 'run:completed'));

      const revsAfterV1 = await client.call('revision.list', { requirementId: req.id, stage: 'dbDesign' });
      assert.equal(revsAfterV1.length, 1);
      const rev1 = revsAfterV1[0];
      assert.equal(rev1.version, 1);
      assert.equal(rev1.runId, runId);
      assert.ok(rev1.lineage?.upstream?.discuss, 'v1 lineage should track discuss revision');

      // 3. Commit v2, then rollback back to v1 -> asserts v3 (source: 'rollback') matches v1 payload
      const rev2 = await client.call('revision.commit', {
        requirementId: req.id,
        stage: 'dbDesign',
        source: 'manual',
        summary: '手工修改表设计 v2',
        payload: makeValidDbDesign({ summary: 'v2 临时调整' }),
      });
      assert.equal(rev2.version, 2);

      const rev3 = await client.call('revision.rollback', {
        requirementId: req.id,
        stage: 'dbDesign',
        targetRevId: rev1.id,
      });
      assert.equal(rev3.version, 3);
      assert.equal(rev3.source, 'rollback');
      assert.deepEqual(rev3.payload, rev1.payload);

      // 4. Call repo.export into temp dir -> asserts .mailuo/reqs/<slug>/schema.sql written cleanly without FOREIGN KEY
      const exported = await client.call('repo.export', {
        repoRoot: exportDir,
        requirementId: req.id,
        slug: 'coupon-order',
      });
      assert.ok(exported.files.includes('schema.sql'));
      const schemaSqlPath = path.join(exportDir, '.mailuo', 'reqs', 'coupon-order', 'schema.sql');
      assert.equal(existsSync(schemaSqlPath), true);
      const schemaSql = readFileSync(schemaSqlPath, 'utf8');
      assert.match(schemaSql, /CREATE TABLE `t_coupon_order`/);
      assert.doesNotMatch(schemaSql, /\bFOREIGN\s+KEY\b/i);
    } finally {
      await runtime.shutdown();
    }
  });
});

test('daemon-bridge: reuses live daemon lockfile, forwards SSE events, spawns detached daemon, and supports in-process fallback', async () => {
  await withTempDir(async (dir) => {
    // Part A: Reuse existing live daemon + SSE forwarding + dispose() leaves daemon alive
    const reuseUserData = path.join(dir, 'reuse-user-data');
    const providerA = createMockProvider(async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      return JSON.stringify(makeValidDbDesign());
    });
    const rtA = await startDaemon({
      dataDir: reuseUserData,
      port: 0,
      token: 'reuse-token',
      migrateLegacy: false,
      provider: providerA,
    });

    try {
      const forwarded = [];
      const bridge = createDaemonBridge({
        userDataDir: reuseUserData,
        repoRoot: REPO_ROOT,
        emitRunEvent: evt => forwarded.push(evt),
      });

      const status = await bridge.daemonStatus();
      assert.equal(status.ok, true);
      assert.equal(status.mode, 'daemon');
      assert.equal(status.pid, process.pid);

      const started = await bridge.runStart({
        requirementId: 'ad-hoc-req-1',
        stage: 'dbDesign',
        cwd: VUE_SPRING_DEMO,
        userPrompt: 'Design coupon tables',
      });
      assert.equal(started.ok, true);

      // Wait for SSE completion event forwarded through emitRunEvent
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !forwarded.some(e => e.type === 'run:completed')) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(forwarded.some(e => e.type === 'run:completed'), 'bridge must forward SSE run:completed to emitRunEvent');
      assert.equal(forwarded.find(e => e.type === 'run:completed').requirementId, 'ad-hoc-req-1');

      const idxRes = await bridge.workspaceIndex(VUE_SPRING_DEMO);
      assert.ok(idxRes.stacks.includes('vue'));
      assert.ok(idxRes.stacks.includes('spring-boot'));

      bridge.dispose();

      // Detached daemon must still be alive after bridge.dispose()
      const client = createDaemonClient({ endpoint: rtA.info.endpoint, token: rtA.token });
      const healthAfterDispose = await client.health();
      assert.equal(healthAfterDispose.ok, true);
    } finally {
      await rtA.shutdown();
    }

    // Part B: Spawn real detached daemon via host node >= 22
    const spawnUserData = path.join(dir, 'spawn-user-data');
    const spawnBridge = createDaemonBridge({
      userDataDir: spawnUserData,
      repoRoot: REPO_ROOT,
      port: 0,
    });
    let spawnedPid = null;
    try {
      const spawnStatus = await spawnBridge.daemonStatus();
      assert.equal(spawnStatus.ok, true);
      assert.equal(spawnStatus.mode, 'daemon');
      spawnedPid = spawnStatus.pid;
      assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0 && spawnedPid !== process.pid);

      const wsIdx = await spawnBridge.workspaceIndex({ rootPath: VUE_SPRING_DEMO });
      assert.ok(wsIdx.existingSchema.tables.length > 0);
      spawnBridge.dispose();
    } finally {
      if (spawnedPid) {
        try { process.kill(spawnedPid, 'SIGTERM'); } catch { /* ignore */ }
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }

    // Part C: Graceful in-process fallback when host Node >= 22 is unavailable
    const fallbackUserData = path.join(dir, 'fallback-user-data');
    const fallbackEvents = [];
    const fallbackBridge = createDaemonBridge({
      userDataDir: fallbackUserData,
      repoRoot: REPO_ROOT,
      nodePath: false,
      emitRunEvent: evt => fallbackEvents.push(evt),
      inProcessProvider: createMockProvider(() => JSON.stringify(makeValidDbDesign())),
    });

    try {
      const st = await fallbackBridge.daemonStatus();
      assert.equal(st.ok, true);
      assert.equal(st.mode, 'in-process');
      assert.ok(st.fallbackReason);

      const runRes = await fallbackBridge.runStart({
        requirementId: 'fallback-req-1',
        stage: 'dbDesign',
        cwd: VUE_SPRING_DEMO,
        userPrompt: 'Design tables in fallback mode',
      });
      assert.equal(runRes.ok, true);

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !fallbackEvents.some(e => e.type === 'run:completed')) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.ok(fallbackEvents.some(e => e.type === 'run:completed'));

      const exported = await fallbackBridge.repoExport({
        repoRoot: path.join(dir, 'fallback-export'),
        slug: 'fallback-req',
        dbDesign: makeValidDbDesign(),
      });
      assert.ok(exported.files.includes('schema.sql'));
    } finally {
      fallbackBridge.dispose();
    }
  });
});

test('analyzer: buildStagePrompt wires ctx.dbDesign into bizFlow, apiFlow, tasks, and implement prompts', () => {
  const dbDesign = makeValidDbDesign();
  const bizFlow = {
    title: '下单用券流程',
    actors: ['用户', '订单服务'],
    nodes: [{ id: 's', label: '下单', type: 'start', actor: '用户', desc: '' }],
    edges: [],
  };
  const apiFlow = {
    file: 'OrderController.java',
    functions: [{ id: 'createOrder', name: '下单', method: 'post', url: '/api/orders', front: [], logic: [] }],
  };
  const tasks = {
    summary: '拆分前后端任务',
    tasks: [{ id: 'T1', title: '创建订单表与接口', desc: '', files: ['Order.java'], deps: [], apiIds: ['createOrder'], accept: [] }],
  };

  for (const [stage, ctx] of [
    ['bizFlow', { requirementName: '下单用券', dbDesign }],
    ['apiFlow', { requirementName: '下单用券', dbDesign, bizFlow }],
    ['tasks', { requirementName: '下单用券', dbDesign, bizFlow, apiFlow }],
    ['implement', { requirementName: '下单用券', dbDesign, apiFlow, tasks }],
  ]) {
    const prompt = buildStagePrompt(stage, ctx);
    assert.match(prompt, /t_coupon_order/, `${stage} prompt must include dbDesign table name`);
    assert.match(prompt, /rel_order_user|sys_user/, `${stage} prompt must include dbDesign relation/parent table`);
  }
});

test('daemon-bridge: in-process mode commits revisions, rolls back, hydrates repoExport, and validates params', async () => {
  await withTempDir(async (dir) => {
    let callNum = 0;
    const events = [];
    const bridge = createDaemonBridge({
      userDataDir: path.join(dir, 'inproc-userdata'),
      repoRoot: REPO_ROOT,
      nodePath: false,
      emitRunEvent: evt => events.push(evt),
      inProcessProvider: createMockProvider(() => {
        callNum += 1;
        return JSON.stringify(makeValidDbDesign({ summary: `v${callNum} table design` }));
      }),
    });

    try {
      const reqId = 'inproc-req-rev-1';
      const run1 = await bridge.runStart({
        requirementId: reqId,
        requirementName: '订单叠加优惠券',
        slug: 'order-coupon',
        stage: 'dbDesign',
        cwd: VUE_SPRING_DEMO,
        userPrompt: 'Generate v1 dbDesign',
      });
      assert.equal(run1.ok, true);
      if (run1.done) await run1.done;

      const run2 = await bridge.runStart({
        requirementId: reqId,
        stage: 'dbDesign',
        cwd: VUE_SPRING_DEMO,
        userPrompt: 'Generate v2 dbDesign',
      });
      assert.equal(run2.ok, true);
      if (run2.done) await run2.done;

      const runs = await bridge.runList({ requirementId: reqId });
      assert.equal(runs.length, 2, 'runList must return in-process runs for requirementId');

      const revs = await bridge.revisionsList({ requirementId: reqId, stage: 'dbDesign' });
      assert.equal(revs.length, 2, 'in-process mode must commit revisions on stage completion');
      assert.equal(revs[0].version, 2);
      assert.equal(revs[1].version, 1);
      assert.equal(revs[1].payload.summary, 'v1 table design');

      const rolled = await bridge.revisionRollback({
        requirementId: reqId,
        stage: 'dbDesign',
        targetRevId: revs[1].id,
      });
      assert.equal(rolled.version, 3);
      assert.equal(rolled.source, 'rollback');
      assert.equal(rolled.payload.summary, 'v1 table design');

      const exportRoot = path.join(dir, 'hydrated-export');
      const exported = await bridge.repoExport({
        requirementId: reqId,
        repoRoot: exportRoot,
      });
      assert.equal(exported.slug, 'order-coupon');
      assert.ok(exported.files.includes('schema.sql'));
      const exportedDesign = JSON.parse(readFileSync(path.join(exported.dir, 'db-design.json'), 'utf8'));
      assert.equal(exportedDesign.summary, 'v1 table design', 'repoExport must hydrate dbDesign from memoryStore');

      await assert.rejects(() => bridge.runEvents({}), /runId/);
      await assert.rejects(() => bridge.revisionsList({}), /requirementId/);
    } finally {
      await bridge.dispose();
    }
  });
});

test('daemon-bridge: dispose during init does not resurrect an in-process runner', async () => {
  await withTempDir(async (dir) => {
    const bridge = createDaemonBridge({
      userDataDir: path.join(dir, 'dispose-race'),
      repoRoot: REPO_ROOT,
      daemonEntryPath: path.join(dir, 'nonexistent-daemon.mjs'),
      nodePath: path.join(dir, 'nonexistent-node'),
    });

    const initTask = bridge.init().catch(() => {});
    await bridge.dispose();
    await initTask;

    assert.notEqual(bridge.getMode(), 'in-process', 'dispose must prevent fallback runner resurrection');
    const st = await bridge.daemonStatus();
    assert.equal(st.ok, false);
    assert.equal(st.ready, false);
    assert.equal(st.mode, 'disposed');
    await assert.rejects(() => bridge.runList({}), /disposed/i);
  });
});

test('daemon-bridge: parseDaemonStdoutLines parses multi-line output and retains incomplete tail', () => {
  const chunk1 = 'booting daemon...\n{"event":"log","msg":"migrating"}\n{"event":"ready","pid":42,"endpoint":"http://127.0.0.1:9999"}\npartial-line';
  const res1 = parseDaemonStdoutLines(chunk1);
  assert.deepEqual(res1.readyInfo, { event: 'ready', pid: 42, endpoint: 'http://127.0.0.1:9999' });
  assert.equal(res1.remaining, 'partial-line');

  const res2 = parseDaemonStdoutLines(`${res1.remaining}-continued\n{"event":"ready","pid":99,"endpoint":"http://127.0.0.1:7777"}\n`);
  assert.deepEqual(res2.readyInfo, { event: 'ready', pid: 99, endpoint: 'http://127.0.0.1:7777' });
  assert.equal(res2.remaining, '');
});

test('daemon-bridge: seamlessly fails over to in-process mode when reused daemon disappears mid-flight', async () => {
  await withTempDir(async (dir) => {
    const userData = path.join(dir, 'failover-userdata');
    const lockFile = path.join(userData, 'daemon.lock');
    const rt = await startDaemon({
      dataDir: userData,
      lockFile,
      endpoint: { host: '127.0.0.1', port: 0 },
      migrateLegacy: false,
      provider: createMockProvider(() => JSON.stringify(makeValidDbDesign())),
    });

    const bridge = createDaemonBridge({
      userDataDir: userData,
      repoRoot: REPO_ROOT,
      nodePath: false,
      inProcessProvider: createMockProvider(() => JSON.stringify(makeValidDbDesign({ summary: 'failover in-process' }))),
    });

    try {
      const st1 = await bridge.daemonStatus();
      assert.equal(st1.mode, 'daemon');

      // Kill the daemon out from under the bridge; subsequent concurrent calls must single-flight failover to in-process.
      await rt.shutdown();

      const [runs, idx] = await Promise.all([
        bridge.runList({}),
        bridge.workspaceIndex(VUE_SPRING_DEMO),
      ]);
      assert.ok(Array.isArray(runs));
      assert.ok(Array.isArray(idx.stacks) && idx.stacks.includes('vue'));
      assert.equal(bridge.getMode(), 'in-process');
    } finally {
      await bridge.dispose();
      await rt.shutdown().catch(() => {});
    }
  });
});
