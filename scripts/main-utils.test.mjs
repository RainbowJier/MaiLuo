import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJsonStore } from '../electron/main/json-store.mjs';
import { detectProjects } from '../electron/main/project.mjs';
import { CLAUDE_SESSION_MARKERS, stripClaudeSessionMarkers } from '../electron/main/child-env.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mailuo-utils-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('json-store: missing file returns fallback; write and read round-trip cleanly without leaving tmp files', async () => {
  await withTempDir(async (dir) => {
    const store = createJsonStore(dir);
    assert.deepEqual(await store.readJson('sessions.json', { sessions: [] }), { sessions: [] });
    const payload = { sessions: [{ id: 1, name: '下单叠加优惠券' }], activeId: 1 };
    await store.writeJson('sessions.json', payload);
    assert.deepEqual(await store.readJson('sessions.json', null), payload);
    const files = readdirSync(dir);
    assert.deepEqual(files, ['sessions.json'], 'atomic rename must leave no .tmp files behind');
  });
});

test('json-store: concurrent writes serialize so the last write always wins, and flushAll waits for them', async () => {
  await withTempDir(async (dir) => {
    const store = createJsonStore(dir);
    for (let i = 1; i <= 15; i += 1) {
      store.writeJson('state.json', { seq: i, label: `v${i}` });
    }
    await store.flushAll(3000);
    const loaded = await store.readJson('state.json', null);
    assert.deepEqual(loaded, { seq: 15, label: 'v15' });
    assert.deepEqual(readdirSync(dir), ['state.json']);
  });
});

test('json-store: readJson waits for queued writes to the same file and writeJson snapshots synchronously', async () => {
  await withTempDir(async (dir) => {
    const store = createJsonStore(dir);
    const obj = { seq: 1, tag: 'first' };
    store.writeJson('state.json', obj);
    // 入队后立刻修改原对象，不应篡改已排队的快照
    obj.tag = 'mutated-after-call';
    const loaded = await store.readJson('state.json', null);
    assert.deepEqual(loaded, { seq: 1, tag: 'first' }, 'readJson must see the queued write and preserve its synchronous snapshot');
  });
});

test('json-store: corrupt JSON is backed up before returning fallback so recovery stays possible', async () => {
  await withTempDir(async (dir) => {
    const store = createJsonStore(dir);
    writeFileSync(path.join(dir, 'sessions.json'), '{"sessions": [broken', 'utf8');
    const result = await store.readJson('sessions.json', { sessions: [], activeId: null });
    assert.deepEqual(result, { sessions: [], activeId: null });
    const backups = readdirSync(dir).filter(f => f.startsWith('sessions.json.corrupt-'));
    assert.equal(backups.length, 1, 'corrupt file must be copied to a timestamped backup');
  });
});

test('detectProjects prefers subdirectories over root and ignores build/VCS/dot directories', async () => {
  await withTempDir(async (dir) => {
    // 根目录放一个 package.json，但真正的前后端都在子目录
    writeFileSync(path.join(dir, 'package.json'), '{}');
    mkdirSync(path.join(dir, 'web'));
    writeFileSync(path.join(dir, 'web', 'package.json'), '{}');
    mkdirSync(path.join(dir, 'api'));
    writeFileSync(path.join(dir, 'api', 'pom.xml'), '<project/>');
    mkdirSync(path.join(dir, 'node_modules', 'fake'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules', 'package.json'), '{}');
    mkdirSync(path.join(dir, '.hidden'));
    writeFileSync(path.join(dir, '.hidden', 'pom.xml'), '<project/>');
    mkdirSync(path.join(dir, 'dist'));
    writeFileSync(path.join(dir, 'dist', 'package.json'), '{}');

    const det = await detectProjects(dir);
    assert.equal(det.frontend, 'web');
    assert.equal(det.backend, 'api');
    assert.ok(!det.candidates.some(c => ['node_modules', '.hidden', 'dist'].includes(c.dir)));
  });
});

test('detectProjects recognizes Gradle Kotlin DSL and handles missing root gracefully', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'server'));
    writeFileSync(path.join(dir, 'server', 'build.gradle.kts'), '');
    const det = await detectProjects(dir);
    assert.equal(det.backend, 'server');
    assert.equal(det.frontend, '');
    assert.deepEqual(await detectProjects(''), { root: '', frontend: '', backend: '', candidates: [] });
  });
});

test('stripClaudeSessionMarkers removes every child-session marker without mutating the source env', () => {
  const source = { PATH: '/usr/bin', KEEP: '1' };
  for (const key of CLAUDE_SESSION_MARKERS) source[key] = 'inherited';
  const clean = stripClaudeSessionMarkers(source);
  assert.equal(clean.KEEP, '1');
  assert.equal(clean.PATH, '/usr/bin');
  for (const key of CLAUDE_SESSION_MARKERS) {
    assert.equal(Object.hasOwn(clean, key), false, `${key} must be stripped`);
    assert.equal(source[key], 'inherited', 'original env object must stay untouched');
  }
});
