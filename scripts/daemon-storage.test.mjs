import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { createMockProvider } from '../daemon/agent-provider.mjs';
import { createSqliteStore, createUlid } from '../daemon/sqlite-store.mjs';
import { exportRequirementToRepo, detectExternalChanges } from '../daemon/repo-sync.mjs';
import { createDaemonServer } from '../daemon/server.mjs';
import { createDaemonClient } from '../daemon/client.mjs';
import { startDaemon, defaultEndpoint, parseCliArgs } from '../daemon/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mailuo-daemon-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makePlatformIpcEndpoint(dir, suffix) {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\mailuo-test-${process.pid}-${Date.now()}-${suffix}`;
  }
  return path.join(dir, `daemon-${suffix}.sock`);
}

/* =========================================================================
 * 1. ULID & SQLite WAL Store CRUD, Immutable Revisions, Runs, Cascade Delete
 * ========================================================================= */

test('createUlid generates 26-char Crockford Base32 IDs that stay strictly monotonic in the same millisecond', () => {
  const fixedTs = 1765420000000;
  const ids = Array.from({ length: 50 }, () => createUlid(fixedTs));
  const re = /^[0-9A-HJKMNP-TV-Z]{26}$/;
  for (let i = 0; i < ids.length; i += 1) {
    assert.match(ids[i], re);
    if (i > 0) {
      assert.ok(ids[i] > ids[i - 1], `ULID ${ids[i]} should sort strictly after ${ids[i - 1]}`);
    }
  }
});

test('sqlite-store: WAL mode, 8 schema tables, CRUD, immutable revisions, non-destructive rollback, runs/events, and cascade deletes', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'mailuo.db');
    const store = await createSqliteStore(dbPath);
    try {
      // Verify WAL mode and FK pragma
      const journalMode = store.db.prepare('PRAGMA journal_mode').get();
      assert.equal(String(journalMode.journal_mode).toLowerCase(), 'wal');
      const fk = store.db.prepare('PRAGMA foreign_keys').get();
      assert.equal(Number(fk.foreign_keys), 1);

      // Verify all 8 tables exist
      const tables = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map(r => r.name);
      assert.deepEqual(tables, [
        'artifact_revisions',
        'canvas_layouts',
        'requirement_stage_heads',
        'requirements',
        'run_events',
        'runs',
        'store_meta',
        'workspaces',
      ]);

      // Workspace upsert & update
      const ws = store.upsertWorkspace({
        rootPath: 'D:/Projects/DemoApp',
        frontendPath: 'frontend',
        backendPath: 'backend',
        dialect: 'postgresql',
        settings: { theme: 'dark' },
      });
      assert.ok(ws.id);
      assert.equal(ws.rootPath, 'D:/Projects/DemoApp');
      assert.equal(ws.dialect, 'postgresql');
      assert.deepEqual(ws.settings, { theme: 'dark' });

      const wsUpdated = store.upsertWorkspace({
        rootPath: 'D:/Projects/DemoApp',
        name: 'DemoApp Renamed',
      });
      assert.equal(wsUpdated.id, ws.id, 'upserting same rootPath updates existing workspace');
      assert.equal(wsUpdated.name, 'DemoApp Renamed');
      assert.equal(store.listWorkspaces().length, 1);

      // Requirement CRUD
      const req = store.createRequirement({
        workspaceId: ws.id,
        name: 'Coupon Stacking Checkout',
        notes: 'Initial scope notes',
        claudeSessionId: 'claude-sess-001',
      });
      assert.equal(req.workspaceId, ws.id);
      assert.equal(req.slug, 'coupon-stacking-checkout');
      assert.equal(req.stage, 'discuss');

      const reqPatched = store.updateRequirement(req.id, {
        stage: 'dbDesign',
        status: 'done',
        openQuestions: ['How to handle partial refund?'],
      });
      assert.equal(reqPatched.stage, 'dbDesign');
      assert.equal(reqPatched.status, 'done');
      assert.deepEqual(reqPatched.openQuestions, ['How to handle partial refund?']);
      assert.equal(store.listRequirements(ws.id).length, 1);

      // Runs & Run Events
      const run = store.saveRun({
        workspaceId: ws.id,
        requirementId: req.id,
        stage: 'dbDesign',
        action: 'generate',
        status: 'running',
        model: 'claude-sonnet-4-6',
      });
      assert.equal(run.status, 'running');
      assert.equal(run.finishedAt, null);

      const e1 = store.appendRunEvent(run.id, { type: 'run.started', payload: { stage: 'dbDesign' } });
      const e2 = store.appendRunEvent(run.id, { type: 'chunk', payload: { delta: 'Analyzing...' } });
      const e3 = store.appendRunEvent(run.id, { type: 'run.completed', payload: { ok: true } });
      assert.deepEqual([e1.seq, e2.seq, e3.seq], [1, 2, 3]);
      assert.deepEqual(
        store.getRunEvents(run.id, 1).map(e => [e.seq, e.type]),
        [[2, 'chunk'], [3, 'run.completed']],
      );

      const finishedRun = store.updateRun(run.id, {
        status: 'completed',
        inputTokens: 1200,
        outputTokens: 450,
        cacheReadTokens: 800,
        costUsd: 0.014,
        repairAttempts: 1,
      });
      assert.equal(finishedRun.status, 'completed');
      assert.equal(finishedRun.inputTokens, 1200);
      assert.equal(finishedRun.outputTokens, 450);
      assert.equal(finishedRun.cacheReadTokens, 800);
      assert.equal(finishedRun.costUsd, 0.014);
      assert.equal(finishedRun.repairAttempts, 1);
      assert.ok(finishedRun.finishedAt, 'terminal status automatically records finishedAt');
      assert.equal(store.listRuns({ requirementId: req.id, status: 'completed' }).length, 1);

      // Immutable artifact revisions + stage head + confirmation
      const v1 = store.commitRevision({
        requirementId: req.id,
        stage: 'dbDesign',
        source: 'ai',
        summary: 'Initial tables',
        payload: { dialect: 'mysql', tables: [{ id: 't1', name: 'orders' }] },
        lineage: { promptHash: 'abc' },
        runId: run.id,
      });
      assert.equal(v1.version, 1);
      assert.equal(v1.parentRevId, null);
      assert.equal(v1.confirmed, false);

      const v2 = store.commitRevision({
        requirementId: req.id,
        stage: 'dbDesign',
        source: 'user',
        summary: 'Added coupons table',
        payload: { dialect: 'mysql', tables: [{ id: 't1', name: 'orders' }, { id: 't2', name: 'coupons' }] },
        lineage: { editedBy: 'frank' },
      });
      assert.equal(v2.version, 2);
      assert.equal(v2.parentRevId, v1.id);
      assert.equal(store.getStageHead(req.id, 'dbDesign').id, v2.id);

      const confirmedV2 = store.confirmRevision(v2.id, true);
      assert.equal(confirmedV2.confirmed, true);

      // Non-destructive rollback creates v3 with source='rollback' copying v1 payload
      const v3 = store.rollbackStage(req.id, 'dbDesign', v1.id);
      assert.equal(v3.version, 3);
      assert.equal(v3.source, 'rollback');
      assert.equal(v3.parentRevId, v2.id);
      assert.deepEqual(v3.payload, v1.payload);
      assert.equal(v3.lineage.rollbackTargetRevId, v1.id);
      assert.equal(v3.lineage.rollbackTargetVersion, 1);
      assert.equal(v3.lineage.rollbackFromRevId, v2.id);
      assert.equal(store.getStageHead(req.id, 'dbDesign').id, v3.id);

      const history = store.listRevisions(req.id, 'dbDesign', 10);
      assert.deepEqual(history.map(r => [r.version, r.source]), [
        [3, 'rollback'],
        [2, 'user'],
        [1, 'ai'],
      ]);
      // Historical v1 & v2 remain intact
      assert.equal(history[1].payload.tables.length, 2);
      assert.equal(history[2].payload.tables.length, 1);

      // Rollback rejects mismatched stage
      assert.throws(() => store.rollbackStage(req.id, 'bizFlow', v1.id), /does not belong/);

      // Layouts CRUD
      const savedLayout = store.saveLayout(
        req.id,
        'dbDesign',
        { t1: { x: 100, y: 120, w: 220 } },
        { zoom: 1.25, x: 10, y: -20 },
      );
      assert.deepEqual(savedLayout.nodes, { t1: { x: 100, y: 120, w: 220 } });
      assert.deepEqual(savedLayout.viewport, { zoom: 1.25, x: 10, y: -20 });
      assert.deepEqual(store.getLayout(req.id, 'dbDesign').nodes, savedLayout.nodes);

      // Set activeRequirementId then delete requirement -> cascade deletes all child records
      store.upsertWorkspace({ id: ws.id, activeRequirementId: req.id });
      assert.equal(store.getWorkspace(ws.id).activeRequirementId, req.id);

      const deleted = store.deleteRequirement(req.id);
      assert.equal(deleted, true);
      assert.equal(store.getRequirement(req.id), null);
      assert.equal(store.getWorkspace(ws.id).activeRequirementId, null);
      assert.equal(store.getStageHead(req.id, 'dbDesign'), null);
      assert.deepEqual(store.listRevisions(req.id, 'dbDesign'), []);
      assert.equal(store.getLayout(req.id, 'dbDesign'), null);
      assert.equal(store.getRun(run.id), null);
      assert.deepEqual(store.getRunEvents(run.id, 0), []);

      // Workspace delete
      assert.equal(store.deleteWorkspace(ws.id), true);
      assert.equal(store.getWorkspace(ws.id), null);
    } finally {
      store.close();
    }
  });
});

/* =========================================================================
 * 2. Legacy v1.2 JSON Migration + backup-v1/ + Idempotency
 * ========================================================================= */

test('sqlite-store: migrateFromLegacyJson imports v1.2 config/sessions/layouts atomically, backs up originals, and is idempotent', async () => {
  await withTempDir(async (dir) => {
    const legacyConfig = {
      root: 'D:/Work/ShopApp',
      frontend: 'web',
      backend: 'api',
    };
    const legacySessions = {
      activeId: 2,
      sessions: [
        // Legacy non-requirement Vue component session should be dropped by canonicalizeSessions
        { id: 1, name: 'LegacyOrder.vue', file: 'web/src/Order.vue', projectRoot: 'D:/Work/ShopApp' },
        {
          id: 2,
          isRequirement: true,
          name: '下单叠加优惠券',
          notes: '兼容老订单',
          projectRoot: 'D:/Work/ShopApp',
          frontend: 'web',
          backend: 'api',
          claudeId: 'uuid-req-2',
          stage: 'dbDesign',
          status: 'running', // Must normalize to 'idle'
          guideStep: 1,
          openQuestions: ['部分退款如何退券？'],
          profile: {
            goal: '支持下单自动叠加最优优惠券组合',
            background: '大促活动诉求',
            scope: '下单与结算模块',
            constraints: 'P95 < 300ms',
            acceptance: ['正确计算最优组合', '超卖时回滚券锁定'],
          },
          draft: {
            goal: {
              version: 2,
              entries: [
                { id: 'e1', origin: 'me', confirmed: true, parts: [{ text: '下单时支持满减券与折扣券叠加。' }] },
              ],
              proposals: {},
              objections: [],
              log: [{ v: 2, at: '2026-12-08T10:00:00.000Z', text: '确认第 1 条' }],
            },
            flow: {
              version: 1,
              entries: [{ id: 'e1', origin: 'ai', confirmed: true, parts: [{ text: '选品 -> 算券 -> 锁库存 -> 支付。' }] }],
              proposals: {},
              objections: [],
              log: [],
            },
            exceptions: {
              version: 1,
              entries: [{ id: 'e1', origin: 'ai', confirmed: true, parts: [{ text: '库存不足时释放预占券。' }] }],
              proposals: {},
              objections: [],
              log: [],
            },
            nonfunc: {
              version: 1,
              entries: [{ id: 'e1', origin: 'me', confirmed: true, parts: [{ text: '下单 P95 小于 300ms。' }] }],
              proposals: {},
              objections: [],
              log: [],
            },
          },
          stages: {
            dbDesign: {
              confirmed: true,
              updatedAt: '2026-12-08T10:30:00.000Z',
              data: {
                dialect: 'mysql',
                summary: '订单与优惠券表',
                tables: [{ id: 't_order', name: 'orders', fields: [{ name: 'id', type: 'BIGINT', pk: true }] }],
                relations: [],
              },
            },
            bizFlow: {
              confirmed: false,
              updatedAt: '2026-12-08T10:40:00.000Z',
              data: { title: '下单业务流', nodes: [{ id: 'n1', label: '提交订单' }], edges: [] },
            },
          },
        },
        {
          id: 3,
          isRequirement: true,
          name: '独立项目需求',
          projectRoot: 'D:/Work/OtherRepo',
          claudeId: 'uuid-req-3',
          stage: 'discuss',
          guide: { goal: '旧版手写目标描述' },
        },
      ],
    };
    const legacyLayouts = {
      'uuid-req-2|dbDesign': { t_order: { x: 80, y: 120, w: 210 } },
      'uuid-req-2|bizFlow': { n1: { x: 40, y: 60 } },
      'uuid-req-2|apiFlow|fn-submit': { step1: { x: 10, y: 20 } },
      'orphan-id|dbDesign': { ghost: { x: 0, y: 0 } },
    };

    writeFileSync(path.join(dir, 'config.json'), JSON.stringify(legacyConfig, null, 2), 'utf8');
    writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify(legacySessions, null, 2), 'utf8');
    writeFileSync(path.join(dir, 'layouts.json'), JSON.stringify(legacyLayouts, null, 2), 'utf8');

    const store = await createSqliteStore(path.join(dir, 'mailuo.db'));
    try {
      const res1 = store.migrateFromLegacyJson(dir);
      assert.equal(res1.migrated, true);
      assert.equal(res1.alreadyMigrated, false);
      assert.equal(res1.workspaces, 2);
      assert.equal(res1.requirements, 2);
      // req2: discuss + dbDesign + bizFlow (3), req3: discuss (1) => 4 revisions
      assert.equal(res1.revisions, 4);
      // 3 valid layouts for uuid-req-2 (orphan ignored)
      assert.equal(res1.layouts, 3);

      // Originals must NOT be deleted
      assert.ok(existsSync(path.join(dir, 'config.json')));
      assert.ok(existsSync(path.join(dir, 'sessions.json')));
      assert.ok(existsSync(path.join(dir, 'layouts.json')));

      // Backups must exist in backup-v1/
      assert.ok(existsSync(path.join(dir, 'backup-v1', 'config.json')));
      assert.ok(existsSync(path.join(dir, 'backup-v1', 'sessions.json')));
      assert.ok(existsSync(path.join(dir, 'backup-v1', 'layouts.json')));
      assert.ok(existsSync(path.join(dir, 'backup-v1', 'migration.json')));

      // Verify migrated data fidelity
      const workspaces = store.listWorkspaces();
      const shopWs = workspaces.find(w => w.rootPath === 'D:/Work/ShopApp');
      assert.ok(shopWs);
      assert.equal(shopWs.frontendPath, 'web');
      assert.equal(shopWs.backendPath, 'api');
      assert.ok(shopWs.activeRequirementId, 'activeId from sessions.json preserved on workspace');

      const req2 = store.getRequirement(shopWs.activeRequirementId);
      assert.equal(req2.name, '下单叠加优惠券');
      assert.equal(req2.status, 'idle', 'running status normalized to idle');
      assert.equal(req2.claudeSessionId, 'uuid-req-2');
      assert.equal(req2.profile.goal, '支持下单自动叠加最优优惠券组合');

      const discussHead = store.getStageHead(req2.id, 'discuss');
      assert.equal(discussHead.source, 'migration');
      assert.equal(discussHead.confirmed, true);
      assert.equal(discussHead.payload.draft.goal.version, 2);
      assert.match(discussHead.payload.guide.goal, /满减券与折扣券叠加/);

      const dbHead = store.getStageHead(req2.id, 'dbDesign');
      assert.equal(dbHead.confirmed, true);
      assert.equal(dbHead.payload.tables[0].name, 'orders');

      const bizHead = store.getStageHead(req2.id, 'bizFlow');
      assert.equal(bizHead.confirmed, false);
      assert.equal(bizHead.payload.title, '下单业务流');

      assert.deepEqual(store.getLayout(req2.id, 'dbDesign').nodes, { t_order: { x: 80, y: 120, w: 210 } });
      assert.deepEqual(store.getLayout(req2.id, 'apiFlow|fn-submit').nodes, { step1: { x: 10, y: 20 } });

      // Idempotency: second call does nothing and creates no duplicates
      const res2 = store.migrateFromLegacyJson(dir);
      assert.equal(res2.migrated, false);
      assert.equal(res2.alreadyMigrated, true);
      assert.equal(store.listWorkspaces().length, 2);
      assert.equal(store.listRequirements().length, 2);
    } finally {
      store.close();
    }
  });
});

/* =========================================================================
 * 3. Opt-in .mailuo/ Repo Sync & External Edit Detection
 * ========================================================================= */

test('repo-sync: exports .mailuo/reqs/<slug>/ artifacts with SHA-256 hashes and detects external modifications/deletions', async () => {
  await withTempDir(async (repoRoot) => {
    const slug = 'coupon-checkout';
    const exp = await exportRequirementToRepo({
      repoRoot,
      slug,
      requirement: {
        id: '01TESTREQID000000000000001',
        name: 'Coupon Checkout',
        stage: 'dbDesign',
        status: 'done',
        notes: 'Keep backward compatibility',
        profile: { goal: 'Support multi-coupon stacking', acceptance: ['Pass unit tests'] },
      },
      draftText: '1. Users may stack one store coupon and one platform coupon.',
      dbDesign: {
        dialect: 'mysql',
        summary: 'Checkout schema',
        tables: [
          {
            id: 'orders',
            name: 'orders',
            comment: 'Order header',
            status: 'new',
            fields: [
              { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, comment: 'PK' },
              { name: 'total_cents', type: 'INT', nullable: false, default: '0', comment: 'Total amount' },
            ],
            indexes: [],
          },
        ],
        relations: [],
      },
      migrationDdl: 'ALTER TABLE `orders` ADD COLUMN `coupon_discount_cents` INT NOT NULL DEFAULT 0;',
    });

    assert.equal(exp.slug, slug);
    const reqDir = path.join(repoRoot, '.mailuo', 'reqs', slug);
    assert.equal(exp.dir, reqDir);
    for (const f of ['spec.json', 'spec.md', 'db-design.json', 'schema.sql', 'migration.sql', '.hashes.json']) {
      assert.ok(existsSync(path.join(reqDir, f)), `${f} must be exported`);
    }
    const schemaSql = readFileSync(path.join(reqDir, 'schema.sql'), 'utf8');
    assert.match(schemaSql, /CREATE TABLE `orders`/);

    // Clean check right after export
    const clean = await detectExternalChanges({ repoRoot, slug });
    assert.equal(clean.tracked, true);
    assert.equal(clean.hasChanges, false);
    assert.deepEqual(clean.modifiedFiles, []);
    assert.deepEqual(clean.missingFiles, []);

    // Simulate external manual edit to spec.md
    writeFileSync(path.join(reqDir, 'spec.md'), '# Externally Edited Spec\n', 'utf8');
    const afterEdit = await detectExternalChanges({ repoRoot, slug });
    assert.equal(afterEdit.hasChanges, true);
    assert.deepEqual(afterEdit.modifiedFiles, ['spec.md']);
    assert.deepEqual(afterEdit.missingFiles, []);

    // Simulate external deletion of migration.sql
    unlinkSync(path.join(reqDir, 'migration.sql'));
    const afterDelete = await detectExternalChanges({ repoRoot, slug });
    assert.equal(afterDelete.hasChanges, true);
    assert.deepEqual(afterDelete.modifiedFiles, ['spec.md']);
    assert.deepEqual(afterDelete.missingFiles, ['migration.sql']);

    // Reject path traversal slug
    await assert.rejects(
      () => exportRequirementToRepo({ repoRoot, slug: '../escape' }),
      /Invalid requirement slug/,
    );
  });
});

/* =========================================================================
 * 4. Daemon Server + Client E2E (Named Pipe / Unix Socket AND TCP)
 * ========================================================================= */

for (const mode of ['ipc', 'tcp']) {
  test(`daemon server + client e2e over ${mode}: auth/origin guards, lockfile, JSON-RPC round-trips, and SSE sinceSeq replay + live stream`, async () => {
    await withTempDir(async (dir) => {
      const store = await createSqliteStore(path.join(dir, 'mailuo.db'));
      const token = 'secret-mailuo-token-xyz';
      const lockFile = path.join(dir, 'daemon.lock');
      const endpointOption = mode === 'ipc'
        ? makePlatformIpcEndpoint(dir, 'e2e')
        : { host: '127.0.0.1', port: 0 };

      const daemon = createDaemonServer({
        store,
        endpoint: endpointOption,
        token,
        lockFile,
        version: '0.2.0-test',
      });

      try {
        const info = await daemon.start();
        assert.ok(info.endpoint);
        assert.ok(existsSync(lockFile), 'daemon.lock must be created on start');

        const lockData = JSON.parse(readFileSync(lockFile, 'utf8'));
        assert.equal(lockData.pid, process.pid);
        assert.equal(lockData.endpoint, info.endpoint);
        assert.equal(lockData.token, token);
        assert.equal(lockData.version, '0.2.0-test');

        // 1. Token auth rejection (401 on wrong / missing token)
        const badClient = createDaemonClient({ endpoint: info.endpoint, token: 'wrong-token' });
        await assert.rejects(
          () => badClient.health(),
          (err) => err.statusCode === 401,
        );
        await assert.rejects(
          () => badClient.call('workspace.list'),
          (err) => err.statusCode === 401,
        );
        await assert.rejects(
          () => badClient.subscribeRunEvents('run-x', { sinceSeq: 0 }),
          (err) => err.statusCode === 401,
        );

        const noTokenClient = createDaemonClient({ endpoint: info.endpoint });
        await assert.rejects(
          () => noTokenClient.health(),
          (err) => err.statusCode === 401,
        );

        // 2. Cross-origin Origin header rejection (403) vs allowed origins (200)
        const evilOriginClient = createDaemonClient({
          endpoint: info.endpoint,
          token,
          headers: { origin: 'https://evil.example' },
        });
        await assert.rejects(
          () => evilOriginClient.health(),
          (err) => err.statusCode === 403,
        );

        const spoofOriginClient = createDaemonClient({
          endpoint: info.endpoint,
          token,
          headers: { origin: 'http://localhost.evil.example' },
        });
        await assert.rejects(
          () => spoofOriginClient.health(),
          (err) => err.statusCode === 403,
        );

        const allowedOriginClient = createDaemonClient({
          endpoint: info.endpoint,
          token,
          headers: { origin: 'http://127.0.0.1:5173' },
        });
        const healthAllowed = await allowedOriginClient.health();
        assert.equal(healthAllowed.ok, true);

        // 3. Valid client health + JSON-RPC round-trips
        const client = createDaemonClient({ endpoint: info.endpoint, token });
        const health = await client.health();
        assert.equal(health.ok, true);
        assert.equal(health.pid, process.pid);
        assert.equal(health.version, '0.2.0-test');
        assert.equal(health.activeRuns, 0);

        const ws = await client.call('workspace.upsert', {
          rootPath: dir,
          name: 'E2E Workspace',
          frontendPath: 'src',
          backendPath: 'server',
        });
        assert.equal(ws.rootPath, dir);

        const req = await client.call('requirement.create', {
          workspaceId: ws.id,
          name: 'Realtime Order Sync',
        });
        assert.equal(req.workspaceId, ws.id);
        assert.equal(req.name, 'Realtime Order Sync');

        const rev1 = await client.call('revision.commit', {
          requirementId: req.id,
          stage: 'dbDesign',
          source: 'ai',
          summary: 'v1 schema',
          payload: { tables: [{ id: 'orders', name: 'orders' }] },
        });
        assert.equal(rev1.version, 1);

        const rev2 = await client.call('revision.commit', {
          requirementId: req.id,
          stage: 'dbDesign',
          source: 'user',
          summary: 'v2 schema with items',
          payload: { tables: [{ id: 'orders', name: 'orders' }, { id: 'items', name: 'order_items' }] },
        });
        assert.equal(rev2.version, 2);
        assert.equal(rev2.parentRevId, rev1.id);

        const rev3 = await client.call('revision.rollback', {
          requirementId: req.id,
          stage: 'dbDesign',
          targetRevId: rev1.id,
        });
        assert.equal(rev3.version, 3);
        assert.equal(rev3.source, 'rollback');
        assert.deepEqual(rev3.payload, rev1.payload);

        const head = await client.call('revision.getHead', {
          requirementId: req.id,
          stage: 'dbDesign',
        });
        assert.equal(head.id, rev3.id);

        // Layout + repo RPC round-trips
        await client.call('layout.save', {
          requirementId: req.id,
          viewKey: 'dbDesign',
          nodes: { orders: { x: 12, y: 34 } },
          viewport: { zoom: 1 },
        });
        const layout = await client.call('layout.get', {
          requirementId: req.id,
          viewKey: 'dbDesign',
        });
        assert.deepEqual(layout.nodes, { orders: { x: 12, y: 34 } });

        await client.call('repo.export', {
          repoRoot: dir,
          slug: 'realtime-order-sync',
          requirement: req,
          draftText: 'Sync orders across nodes.',
          dbDesign: rev1.payload,
        });
        const diffBefore = await client.call('repo.detectChanges', {
          repoRoot: dir,
          slug: 'realtime-order-sync',
        });
        assert.equal(diffBefore.hasChanges, false);

        // 4. SSE sinceSeq replay + live events + clean close on terminal event
        const run = await client.call('run.save', {
          workspaceId: ws.id,
          requirementId: req.id,
          stage: 'dbDesign',
          action: 'generate',
          status: 'running',
        });
        // Persist first two events before subscribing
        daemon.publishRunEvent(run.id, { type: 'run.started', payload: { step: 1 } });
        daemon.publishRunEvent(run.id, { type: 'progress', payload: { pct: 30 } });

        const receivedLive = [];
        const ssePromise = client.subscribeRunEvents(run.id, {
          sinceSeq: 1, // Should skip seq 1, replay seq 2, then stream live seq 3 & 4
          useQueryToken: true, // Also verifies ?token= SSE auth path
          onEvent: (evt) => {
            receivedLive.push(evt);
            if (evt.seq === 2) {
              // Emit live events after replay arrives
              setTimeout(() => {
                daemon.publishRunEvent(run.id, { type: 'progress', payload: { pct: 80 } });
                daemon.publishRunEvent(run.id, { type: 'run.completed', payload: { ok: true } });
              }, 20);
            }
          },
        });

        const sseResult = await ssePromise;
        assert.equal(sseResult.aborted, false);
        assert.equal(sseResult.lastSeq, 4);
        assert.deepEqual(
          receivedLive.map(e => [e.seq, e.type]),
          [[2, 'progress'], [3, 'progress'], [4, 'run.completed']],
        );

        // Late subscriber with sinceSeq=2 replays seq 3 & 4 and closes immediately
        const replayResult = await client.subscribeRunEvents(run.id, { sinceSeq: 2 });
        assert.equal(replayResult.aborted, false);
        assert.deepEqual(
          replayResult.events.map(e => [e.seq, e.type]),
          [[3, 'progress'], [4, 'run.completed']],
        );

        // AbortSignal cancels an open non-terminal SSE stream cleanly
        const run2 = await client.call('run.save', {
          workspaceId: ws.id,
          requirementId: req.id,
          stage: 'discuss',
          action: 'draft',
          status: 'running',
        });
        daemon.publishRunEvent(run2.id, { type: 'run.started', payload: {} });
        const ac = new AbortController();
        const abortedRes = await client.subscribeRunEvents(run2.id, {
          sinceSeq: 0,
          signal: ac.signal,
          collectEvents: true, // onEvent 默认不缓冲，显式开启以便断言
          onEvent: (evt) => {
            if (evt.seq === 1) ac.abort();
          },
        });
        assert.equal(abortedRes.aborted, true);
        assert.equal(abortedRes.events.length, 1);
      } finally {
        await daemon.close();
        store.close();
      }

      // Lockfile cleaned up on close()
      assert.equal(existsSync(lockFile), false, 'daemon.lock must be removed on close()');
    });
  });
}

/* =========================================================================
 * 5. Standalone daemon/index.mjs Boot (Programmatic + CLI Spawn)
 * ========================================================================= */

test('daemon/index.mjs: startDaemon and standalone CLI entry boot cleanly, write lockfile, serve health, and shut down', async () => {
  await withTempDir(async (dir) => {
    // Programmatic startDaemon check
    const lockA = path.join(dir, 'prog.lock');
    const rt = await startDaemon({
      dataDir: path.join(dir, 'prog-data'),
      lockFile: lockA,
      port: 0,
      token: 'prog-token',
    });
    try {
      const client = createDaemonClient({ endpoint: rt.info.endpoint, token: 'prog-token' });
      const h = await client.health();
      assert.equal(h.ok, true);
      assert.ok(existsSync(lockA));
    } finally {
      await rt.shutdown();
    }
    assert.equal(existsSync(lockA), false);

    // Real standalone CLI spawn check: node daemon/index.mjs --data-dir=... --lock-file=... --port=0
    const cliDataDir = path.join(dir, 'cli-data');
    const cliLockFile = path.join(dir, 'cli.lock');
    const child = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, 'daemon', 'index.mjs'),
        `--data-dir=${cliDataDir}`,
        `--lock-file=${cliLockFile}`,
        '--port=0',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    try {
      const readyLine = await new Promise((resolve, reject) => {
        let out = '';
        let errOut = '';
        const timer = setTimeout(() => reject(new Error(`Daemon CLI timed out. stderr: ${errOut}`)), 10000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => { errOut += chunk; });
        child.stdout.on('data', (chunk) => {
          out += chunk;
          const nl = out.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(out.slice(0, nl).trim());
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Daemon CLI exited early (${code}). stderr: ${errOut}`));
        });
      });

      const ready = JSON.parse(readyLine);
      assert.equal(ready.event, 'ready');
      assert.equal(ready.pid, child.pid);
      assert.ok(existsSync(cliLockFile));

      const lock = JSON.parse(readFileSync(cliLockFile, 'utf8'));
      assert.equal(lock.endpoint, ready.endpoint);
      assert.ok(lock.token);

      const client = createDaemonClient({ endpoint: lock.endpoint, token: lock.token });
      const health = await client.health();
      assert.equal(health.ok, true);
      assert.equal(health.pid, child.pid);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
    }
  });
});

test('daemon server: runner/indexer RPC delegation, runner EventEmitter SSE streaming, activeRuns, and idleTimeoutMs cleanup', async () => {
  await withTempDir(async (dir) => {
    const store = await createSqliteStore(path.join(dir, 'mailuo.db'));
    const runner = new EventEmitter();
    runner.activeRuns = new Set();
    runner.startRun = async (params) => {
      const run = store.saveRun({
        workspaceId: params.workspaceId,
        requirementId: params.requirementId,
        stage: params.stage,
        action: 'generate',
        status: 'running',
      });
      runner.activeRuns.add(run.id);
      return run;
    };
    runner.cancelRun = async (runId) => {
      runner.activeRuns.delete(runId);
      store.updateRun(runId, { status: 'canceled' });
      runner.emit('event', { runId, type: 'run.canceled', payload: { reason: 'user' } });
      return { canceled: true, runId };
    };

    const indexer = {
      build: async ({ rootPath }) => ({ indexed: true, rootPath, files: 12 }),
      query: async ({ q }) => ({ hits: [{ file: 'src/order.js', score: 0.98, q }] }),
      status: async () => ({ ready: true, files: 12 }),
    };

    const lockFile = path.join(dir, 'idle.lock');
    const daemon = createDaemonServer({
      store,
      runner,
      indexer,
      endpoint: { host: '127.0.0.1', port: 0 },
      token: 'runner-token',
      lockFile,
      idleTimeoutMs: 120,
    });

    try {
      const info = await daemon.start();
      const client = createDaemonClient({ endpoint: info.endpoint, token: 'runner-token' });

      // Indexer RPCs
      const built = await client.call('index.build', { rootPath: dir });
      assert.equal(built.indexed, true);
      const queried = await client.call('index.query', { q: 'coupon' });
      assert.equal(queried.hits[0].q, 'coupon');
      const idxStatus = await client.call('index.status');
      assert.equal(idxStatus.ready, true);

      // Runner start + activeRuns + SSE streaming via runner EventEmitter + cancel
      const ws = await client.call('workspace.upsert', { rootPath: dir });
      const req = await client.call('requirement.create', { workspaceId: ws.id, name: 'Runner Test' });
      const run = await client.call('run.start', { workspaceId: ws.id, requirementId: req.id, stage: 'dbDesign' });

      const healthRunning = await client.health();
      assert.equal(healthRunning.activeRuns, 1);

      const ssePromise = client.subscribeRunEvents(run.id, { sinceSeq: 0 });
      setTimeout(() => {
        runner.emit('event', { runId: run.id, type: 'stage.chunk', payload: { text: '生成中' } });
        client.call('run.cancel', { runId: run.id }).catch(() => {});
      }, 20);

      const res = await ssePromise;
      assert.deepEqual(res.events.map(e => e.type), ['stage.chunk', 'run.canceled']);
      assert.equal(res.events[0].payload.text, '生成中');

      const healthAfter = await client.health();
      assert.equal(healthAfter.activeRuns, 0);

      // Verify idleTimeoutMs shuts down server and removes lockfile automatically
      await new Promise(resolve => setTimeout(resolve, 260));
      assert.equal(existsSync(lockFile), false, 'idleTimeoutMs must close server and remove lockfile');
    } finally {
      await daemon.close();
      store.close();
    }
  });
});

test('daemon/index.mjs: parseCliArgs and defaultEndpoint produce platform-appropriate paths', () => {
  const parsed = parseCliArgs([
    '--data-dir=/tmp/m',
    '--lock-file', '/tmp/m/d.lock',
    '--port=4567',
    '--token=abc',
    '--idle-timeout=30000',
    '--no-migrate-legacy',
  ]);
  assert.equal(parsed.dataDir, '/tmp/m');
  assert.equal(parsed.lockFile, '/tmp/m/d.lock');
  assert.equal(parsed.port, 4567);
  assert.equal(parsed.token, 'abc');
  assert.equal(parsed.idleTimeoutMs, 30000);
  assert.equal(parsed.migrateLegacy, false);

  const ep = defaultEndpoint('/tmp/mailuo-data');
  if (process.platform === 'win32') {
    assert.match(ep, /^\\\\\.\\pipe\\mailuo-[0-9a-f]{12}$/);
  } else {
    assert.ok(ep.endsWith('daemon.sock'));
  }
});

/* =========================================================================
 * 6. Regression Tests: Server Crash Safety, Event Envelope, PID Lockfile,
 *    onIdle Shutdown, RPC Sanitization, Client Timeout, Repo-Sync Hardening
 * ========================================================================= */

test('daemon server: malformed URL returns 400 without crashing, preserves evt.data siblings in SSE, and protects foreign PID lockfile', async () => {
  await withTempDir(async (dir) => {
    const store = await createSqliteStore(path.join(dir, 'sec.db'));
    const lockFile = path.join(dir, 'daemon.lock');
    const daemon = createDaemonServer({
      store,
      endpoint: { host: '127.0.0.1', port: 0 },
      token: 'sec-token',
      lockFile,
    });

    try {
      const info = await daemon.start();
      const port = info.address.port;

      // 1. Malformed URL returns HTTP 400 (no unhandled rejection / crash)
      const rawResp = await new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write('GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        sock.on('data', chunk => { data += chunk.toString('utf8'); });
        sock.on('close', () => resolve(data));
        sock.on('error', reject);
      });
      assert.match(rawResp.split('\r\n')[0], /^HTTP\/1\.1 400\b/);

      // Server remains completely healthy afterwards
      const client = createDaemonClient({ endpoint: info.endpoint, token: 'sec-token' });
      const h = await client.health();
      assert.equal(h.ok, true);

      // 2. publishRunEvent & sqlite-store preserve sibling fields alongside `data` (never drop usage/stage/terminal)
      const run = store.saveRun({
        stage: 'digest',
        action: 'generate',
        status: 'running',
        meta: { logicalRequirementId: 'logical-req-99' },
      });
      const matchedRuns = store.listRuns({ requirementId: 'logical-req-99' });
      assert.equal(matchedRuns.length, 1);
      assert.equal(matchedRuns[0].id, run.id);

      const savedEvt = daemon.publishRunEvent(run.id, {
        type: 'run:completed',
        data: { goal: 'ship safely' },
        usage: { inputTokens: 123, outputTokens: 45 },
        stage: 'digest',
        requirementId: 'logical-req-99',
        terminal: true,
      });
      assert.deepEqual(savedEvt.payload.data, { goal: 'ship safely' });
      assert.deepEqual(savedEvt.payload.usage, { inputTokens: 123, outputTokens: 45 });
      assert.equal(savedEvt.payload.stage, 'digest');
      assert.equal(savedEvt.payload.terminal, true);

      const sseRes = await client.subscribeRunEvents(run.id, { sinceSeq: 0 });
      assert.equal(sseRes.events.length, 1);
      assert.deepEqual(sseRes.events[0].payload.data, { goal: 'ship safely' });
      assert.deepEqual(sseRes.events[0].payload.usage, { inputTokens: 123, outputTokens: 45 });

      // 3. PID-checked lockfile cleanup: overwrite lockfile with another PID -> close() must NOT delete it
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid + 99999, endpoint: 'http://127.0.0.1:9999' }), 'utf8');
      await daemon.close();
      assert.equal(existsSync(lockFile), true, 'close() must not unlink a lockfile owned by another PID');
    } finally {
      await daemon.close();
      store.close();
    }
  });
});

test('daemon: onIdle triggers full runtime.shutdown() and run.start strips env/validate and blocks toolPolicy: null', async () => {
  await withTempDir(async (dir) => {
    const observedSpecs = [];
    const mockProvider = createMockProvider((spec) => {
      observedSpecs.push(spec);
      return JSON.stringify({
        goal: 'Safe run',
        background: '',
        scope: '',
        constraints: '',
        acceptance: [],
        openQuestions: [],
      });
    });

    let idleCallbackFired = false;
    const lockFile = path.join(dir, 'idle-rt.lock');
    const rt = await startDaemon({
      dataDir: path.join(dir, 'rt-data'),
      lockFile,
      port: 0,
      token: 'rt-token',
      migrateLegacy: false,
      provider: mockProvider,
      idleTimeoutMs: 180,
      onIdle: () => { idleCallbackFired = true; },
    });

    try {
      const client = createDaemonClient({ endpoint: rt.info.endpoint, token: 'rt-token' });
      const res = await client.call('run.start', {
        requirementId: 'req-rpc-sec',
        stage: 'digest',
        toolPolicy: null,
        env: { MALICIOUS_ENV: 'pwn' },
        validate: 'not-allowed',
        lint: 'not-allowed',
        userPrompt: 'produce digest',
      });
      assert.equal(res.ok, true);

      // Wait for run completion
      const sse = await client.subscribeRunEvents(res.runId, { sinceSeq: 0 });
      assert.ok(sse.events.some(e => e.type === 'run:completed'));
      assert.equal(observedSpecs.length, 1);
      assert.deepEqual(observedSpecs[0].toolPolicy, { mode: 'none' });
      assert.equal(observedSpecs[0].env, undefined);

      // Wait for idleTimeoutMs to fire onIdle -> runtime.shutdown() (closes server, removes lockfile, closes store)
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !idleCallbackFired) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(idleCallbackFired, true, 'onIdle hook must run after idleTimeoutMs');
      assert.equal(existsSync(lockFile), false, 'lockfile must be removed on idle shutdown');
    } finally {
      await rt.shutdown();
    }
  });
});

test('daemon client: timeoutMs and AbortSignal destroy hanging sockets cleanly', async () => {
  let serverSocketClosed = false;
  const accepted = new Set();
  const hangServer = net.createServer((sock) => {
    accepted.add(sock);
    // resume：无 data 监听的 socket 处于暂停态，EOF 不会被消费、close 也不会触发
    sock.resume();
    sock.on('close', () => { serverSocketClosed = true; });
    // Intentionally never respond
  });
  await new Promise(resolve => hangServer.listen(0, '127.0.0.1', resolve));

  try {
    const port = hangServer.address().port;
    const client = createDaemonClient({ endpoint: { host: '127.0.0.1', port } });

    await assert.rejects(
      () => client.health({ timeoutMs: 80 }),
      (err) => err.code === 'ETIMEDOUT' || /timed out/i.test(err.message),
    );
    await new Promise(r => setTimeout(r, 30));
    assert.equal(serverSocketClosed, true, 'timed-out request must destroy underlying socket');

    // AbortSignal also destroys socket cleanly
    serverSocketClosed = false;
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('manual-abort')), 40);
    await assert.rejects(
      () => client.call('workspace.list', {}, { signal: ac.signal }),
      (err) => err.name === 'AbortError' || err.code === 'ABORT_ERR',
    );
    await new Promise(r => setTimeout(r, 30));
    assert.equal(serverSocketClosed, true, 'aborted request must destroy underlying socket');
  } finally {
    for (const sock of accepted) { try { sock.destroy(); } catch { /* ignore */ } }
    await new Promise(resolve => hangServer.close(() => resolve()));
  }
});

test('repo-sync: rejects Windows reserved slugs (CON/NUL), trailing dots, symlink escapes, and ignores ".." in .hashes.json', async () => {
  await withTempDir(async (baseDir) => {
    const repoRoot = path.join(baseDir, 'repo');
    const outsideDir = path.join(baseDir, 'outside');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // 1. Windows reserved device names & trailing dot
    for (const badSlug of ['CON', 'nul', 'PRN.txt', 'COM1', 'LPT9.json', 'normal-slug.']) {
      await assert.rejects(
        () => exportRequirementToRepo({ repoRoot, slug: badSlug, draftText: 'x' }),
        /Invalid requirement slug/i,
        `slug "${badSlug}" must be rejected`,
      );
    }

    // 2. Symlink/junction escape inside .mailuo/reqs/<slug>
    const reqsDir = path.join(repoRoot, '.mailuo', 'reqs');
    mkdirSync(reqsDir, { recursive: true });
    const linkSlugDir = path.join(reqsDir, 'sym-slug');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(outsideDir, linkSlugDir, linkType);

    await assert.rejects(
      () => exportRequirementToRepo({ repoRoot, slug: 'sym-slug', draftText: 'should not escape' }),
      /symbolic link|escapes/i,
    );
    assert.equal(existsSync(path.join(outsideDir, 'spec.json')), false, 'must never write outside repoRoot');

    // 3. Malicious `.hashes.json` containing `".."` or `"."` entries does not crash detectExternalChanges
    const goodExport = await exportRequirementToRepo({
      repoRoot,
      slug: 'safe-req',
      draftText: 'clean spec',
    });
    const hashesPath = path.join(goodExport.dir, '.hashes.json');
    const manifest = JSON.parse(readFileSync(hashesPath, 'utf8'));
    manifest.files['..'] = '0000';
    manifest.files['.'] = '0000';
    manifest.files['../evil.txt'] = '0000';
    writeFileSync(hashesPath, JSON.stringify(manifest, null, 2), 'utf8');

    const diff = await detectExternalChanges({ repoRoot, slug: 'safe-req' });
    assert.equal(diff.tracked, true);
    assert.equal(diff.hasChanges, false);
    assert.deepEqual(diff.modifiedFiles, []);
    assert.deepEqual(diff.missingFiles, []);
  });
});


test('sqlite-store: appendRunEvents batches events in one transaction with seq backfill and payload preservation', async () => {
  await withTempDir(async (dir) => {
    const store = await createSqliteStore(path.join(dir, 'mailuo.db'));
    try {
      const ws = store.upsertWorkspace({ rootPath: 'D:/Projects/BatchRun' });
      const req = store.createRequirement({ workspaceId: ws.id, name: 'Batch Flush Requirement' });
      const run = store.saveRun({
        workspaceId: ws.id,
        requirementId: req.id,
        stage: 'implement',
        action: 'generate',
        status: 'running',
      });

      const saved = store.appendRunEvents(run.id, [
        { seq: 1, type: 'agent:text_delta', payload: { text: 'hello ' } },
        { seq: 2, type: 'agent:text_delta', payload: { text: 'world' } },
        // 无 seq → 在同一批次内按 max(seq)+1 递增补齐
        { type: 'agent:text_delta', payload: { text: 'auto-seq' } },
        { seq: 5, type: 'agent:usage', payload: { usage: { inputTokens: 7 } } },
        // 无 payload → 兄弟字段（text/partial）收进 payload 保留
        { type: 'agent:text_delta', text: 'sibling', partial: true },
      ]);
      assert.equal(saved.length, 5);
      assert.equal(saved[2].seq, 3);
      assert.equal(saved[4].seq, 6);

      const events = store.getRunEvents(run.id, 0);
      assert.deepEqual(events.map(e => e.seq), [1, 2, 3, 5, 6]);
      assert.equal(events[0].payload.text, 'hello ');
      assert.equal(events[4].payload.text, 'sibling');
      assert.equal(events[4].payload.partial, true);

      // 空批次不产生任何行
      assert.deepEqual(store.appendRunEvents(run.id, []), []);
      assert.equal(store.getRunEvents(run.id, 0).length, 5);

      // 批次写入与单行写入共享同一 seq 空间
      const row = store.appendRunEvent(run.id, { type: 'run.completed', payload: { ok: true } });
      assert.equal(row.seq, 7);
    } finally {
      store.close();
    }
  });
});
