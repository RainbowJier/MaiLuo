import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServerProfileStore } from '../electron/main/server-profiles.mjs';
import { createServerAiHistoryStore } from '../electron/main/server-ai-history.mjs';

const cryptoAdapter = {
  isAvailable: () => true,
  encrypt: text => Buffer.from(text, 'utf8').map(byte => byte ^ 0xa5),
  decrypt: bytes => Buffer.from(bytes).map(byte => byte ^ 0xa5).toString('utf8'),
};
const conversation = () => [{
  id: 'conversation-1', title: '运维', createdAt: 1, updatedAt: 2, goal: '检查状态',
  messages: [{ key: 'message-1', kind: 'step', command: 'uptime', stdout: '完整命令输出', stderr: '', exitCode: 0 }],
}];
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mailuo-ai-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = new Map();
  let selected = root;
  const store = createServerAiHistoryStore({
    getProjectRoot: async () => selected,
    serverHost: { getSession: id => sessions.get(id) || null },
    cryptoAdapter,
  });
  const connect = async (id, host = 'EXAMPLE.COM.') => {
    sessions.set(id, { host, port: 22, username: 'deploy', phase: 'ready' });
    store.bindSession(id, await store.captureProject());
  };
  return { root, store, sessions, connect, select: value => { selected = value; } };
}
async function historyFile(root) {
  const dir = path.join(root, '.MaiLuo');
  const names = await readdir(dir);
  return path.join(dir, names.find(name => /^server-ai-history-.*\.json$/.test(name)));
}

test('history encrypts whole snapshots, ignores files, and reconnects by normalized endpoint', async t => {
  const f = await fixture(t);
  await f.connect('first');
  const first = { root: f.root, serverId: 'first' };
  assert.deepEqual(await f.store.load(first), { ok: true, revision: 0, conversations: [] });
  assert.deepEqual(await f.store.save({ ...first, revision: 0, conversations: conversation() }), { ok: true, revision: 1 });
  const file = await historyFile(f.root);
  const encrypted = await readFile(file, 'utf8');
  for (const text of ['完整命令输出', 'uptime', 'deploy', 'EXAMPLE.COM']) assert.equal(encrypted.includes(text), false);
  assert.match(await readFile(path.join(f.root, '.MaiLuo', '.gitignore'), 'utf8'), /\/server-ai-history-\*/);
  f.sessions.delete('first');
  await f.connect('second', 'example.com');
  const loaded = await f.store.load({ root: f.root, serverId: 'second' });
  assert.deepEqual(loaded, { ok: true, revision: 1, conversations: conversation() });
});

test('history serializes same-endpoint snapshots and rejects stale revision', async t => {
  const f = await fixture(t);
  await f.connect('a'); await f.connect('b', 'example.com');
  const a = { root: f.root, serverId: 'a' };
  const b = { root: f.root, serverId: 'b' };
  assert.equal((await f.store.load(a)).revision, 0);
  assert.equal((await f.store.load(b)).revision, 0);
  const [first, second] = await Promise.all([
    f.store.save({ ...a, revision: 0, conversations: conversation() }),
    f.store.save({ ...b, revision: 0, conversations: [] }),
  ]);
  assert.deepEqual(first, { ok: true, revision: 1 });
  assert.equal(second.code, 'CONFLICT');
  assert.equal(second.revision, 1);
  assert.deepEqual((await f.store.load(b)).conversations, conversation());
});

test('corrupt or undecryptable history cannot be overwritten', async t => {
  const f = await fixture(t);
  await f.connect('a');
  const p = { root: f.root, serverId: 'a' };
  await f.store.save({ ...p, conversations: conversation() });
  const file = await historyFile(f.root);
  for (const corrupt of ['not json', JSON.stringify({ schema: 1, ciphertext: 'YQ==' })]) {
    await writeFile(file, corrupt);
    assert.equal((await f.store.load(p)).code, 'CORRUPT');
    assert.equal((await f.store.save({ ...p, revision: 1, conversations: [] })).code, 'CORRUPT');
    assert.equal(await readFile(file, 'utf8'), corrupt);
  }
});

test('verified server binding keeps history in its original project across project switches', async t => {
  const f = await fixture(t);
  const other = await mkdtemp(path.join(os.tmpdir(), 'mailuo-ai-other-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  await f.connect('a');
  assert.equal((await f.store.load({ root: other, serverId: 'a' })).code, 'PROJECT_CHANGED');
  f.select(other);
  assert.equal((await f.store.load({ root: other, serverId: 'a' })).code, 'PROJECT_CHANGED');
  f.select(f.root);
  const p = { root: f.root, serverId: 'a' };
  assert.equal((await f.store.load(p)).ok, true);
  f.sessions.delete('a');
  assert.equal((await f.store.save({ ...p, revision: 0, conversations: conversation() })).ok, true);
  assert.equal((await f.store.save({ ...p, serverId: 'unknown', conversations: [] })).code, 'SESSION_UNAVAILABLE');
  f.select(other);
  assert.deepEqual(await f.store.load(p), { ok: true, revision: 1, conversations: conversation() });
  assert.equal((await f.store.save({ ...p, revision: 1, conversations: conversation() })).ok, true);
  assert.equal((await f.store.load({ root: other, serverId: 'a' })).code, 'PROJECT_CHANGED');
  await f.connect('b');
  assert.deepEqual(await f.store.load({ root: other, serverId: 'b' }), { ok: true, revision: 0, conversations: [] });
});

test('rejects credentials and executable plan fields and refuses unavailable encryption', async t => {
  const f = await fixture(t);
  await f.connect('a');
  const p = { root: f.root, serverId: 'a', revision: 0 };
  assert.equal((await f.store.save({ ...p, conversations: [{ ...conversation()[0], password: 'no' }] })).code, 'INVALID_CONTENT');
  const c = conversation();
  c[0].messages[0].planId = 'do-not-restore';
  assert.equal((await f.store.save({ ...p, conversations: c })).code, 'INVALID_CONTENT');
  const disabled = createServerAiHistoryStore({ getProjectRoot: async () => f.root, serverHost: { getSession: () => ({ host: 'host', port: 22, username: 'user', phase: 'ready' }) }, cryptoAdapter: { ...cryptoAdapter, isAvailable: () => false } });
  disabled.bindSession('a', await disabled.captureProject());
  assert.equal((await disabled.save({ ...p, conversations: [] })).code, 'ENCRYPTION_UNAVAILABLE');
});

test('disconnect before first load retains the trusted project binding', async t => {
  const f = await fixture(t);
  await f.connect('early');
  f.sessions.delete('early');
  const p = { root: f.root, serverId: 'early' };
  assert.deepEqual(await f.store.load(p), { ok: true, revision: 0, conversations: [] });
  assert.equal((await f.store.save({ ...p, conversations: conversation() })).ok, true);
});

test('project lock preserves profile and history ignore entries under concurrent writes', async t => {
  const f = await fixture(t);
  await f.connect('a');
  const profiles = createServerProfileStore(async () => f.root, cryptoAdapter);
  const [profile, history] = await Promise.all([
    f.store.withProjectLock(f.root, () => profiles.saveEncrypted({ root: f.root, host: 'example.com', port: 22, username: 'deploy' })),
    f.store.save({ root: f.root, serverId: 'a', conversations: conversation() }),
  ]);
  assert.ok(profile.profile);
  assert.equal(history.ok, true);
  const ignore = await readFile(path.join(f.root, '.MaiLuo', '.gitignore'), 'utf8');
  assert.match(ignore, /(?:^|\n)servers\.json\r?\n/);
  assert.match(ignore, /(?:^|\n)\/server-ai-history-\*\r?\n/);
});

test('separate processes serialize revision checks using the same project lock', async t => {
  const f = await fixture(t);
  await f.connect('a');
  const p = { root: f.root, serverId: 'a', revision: 0, conversations: conversation() };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let acquired;
  const locked = new Promise(resolve => { acquired = resolve; });
  const hold = f.store.withProjectLock(f.root, async () => { acquired(); await gate; });
  await locked;
  const moduleUrl = new URL('../electron/main/server-ai-history.mjs', import.meta.url).href;
  const script = `import {createServerAiHistoryStore} from ${JSON.stringify(moduleUrl)};
    const root=process.argv[1], c={isAvailable:()=>true,encrypt:s=>Buffer.from(s).map(x=>x^165),decrypt:b=>Buffer.from(b).map(x=>x^165).toString()};
    const s=createServerAiHistoryStore({getProjectRoot:async()=>root,serverHost:{getSession:()=>({host:'example.com',port:22,username:'deploy',phase:'ready'})},cryptoAdapter:c});
    s.bindSession('b',await s.captureProject()); process.stdout.write(JSON.stringify(await s.save({root,serverId:'b',revision:0,conversations:[]})));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.root], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', data => { output += data; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', data => { errors += data; });
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error(errors))); });
  const parentSave = f.store.save(p);
  release();
  await hold;
  const result = await parentSave;
  await exited;
  const remote = JSON.parse(output);
  assert.deepEqual([result.ok, remote.ok].sort(), [false, true]);
  assert.equal(result.ok ? remote.code : result.code, 'CONFLICT');
});

test('flush reports timeout and can await pending writes to completion', async t => {
  const f = await fixture(t);
  await f.connect('a');
  let release, acquired;
  const gate = new Promise(resolve => { release = resolve; });
  const locked = new Promise(resolve => { acquired = resolve; });
  const hold = f.store.withProjectLock(f.root, async () => { acquired(); await gate; });
  await locked;
  const save = f.store.save({ root: f.root, serverId: 'a', conversations: conversation() });
  assert.equal((await f.store.flush(10)).code, 'FLUSH_TIMEOUT');
  release();
  await hold;
  assert.equal((await save).ok, true);
  assert.deepEqual(await f.store.flush(), { ok: true });
});

test('changed parent junction cannot retarget a previously bound project', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'mailuo-ai-parent-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const one = path.join(base, 'one'), two = path.join(base, 'two'), link = path.join(base, 'link');
  await mkdir(one); await mkdir(two); await mkdir(path.join(one, 'project')); await mkdir(path.join(two, 'project'));
  try { await symlink(one, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('symlink creation unavailable'); throw error; }
  const root = path.join(link, 'project');
  const serverHost = { getSession: () => ({ host: 'host', port: 22, username: 'user', phase: 'ready' }) };
  const store = createServerAiHistoryStore({ getProjectRoot: async () => root, serverHost, cryptoAdapter });
  store.bindSession('a', await store.captureProject());
  await rm(link); await symlink(two, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await store.save({ root, serverId: 'a', conversations: [] })).code, 'PROJECT_CHANGED');
  assert.deepEqual(await readdir(path.join(two, 'project')), []);
});

test('rejects linked project data directories', async t => {
  const f = await fixture(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'mailuo-ai-link-target-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  try { await symlink(outside, path.join(f.root, '.MaiLuo'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('symlink creation unavailable'); throw error; }
  await f.connect('a');
  assert.equal((await f.store.save({ root: f.root, serverId: 'a', conversations: [] })).code, 'UNSAFE_PATH');
  assert.deepEqual(await readdir(outside), []);
});
