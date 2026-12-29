import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import ssh2 from 'ssh2';
import { createServerHost } from '../electron/main/server-host.mjs';

const key = ssh2.utils.generateKeyPairSync('ed25519');
const key2 = ssh2.utils.generateKeyPairSync('ed25519');
const password = 'test-secret-only';
const login = { host: '127.0.0.1', username: 'tester', password };
const fpOf = pair => 'SHA256:' + createHash('sha256').update(ssh2.utils.parseKey(pair.public).getPublicSSH()).digest('base64').slice(0, -1);

test('invalid connection arguments fail before network access', async () => {
  const host = createServerHost(() => assert.fail());
  for (const invalid of [{ host: 'bad host' }, { port: 0 }, { port: 65536 }, { username: '' }, { password: null }])
    await assert.rejects(host.connect({ ...login, ...invalid }), /参数无效/);
});

for (const mode of ['accept', 'reject', 'dispose', 'wrong password']) {
  test(`SSH loopback: ${mode}`, { timeout: 8000 }, async t => {
    const events = [], attempts = [];
    const signals = new EventEmitter();
    const host = createServerHost(event => {
      events.push(event);
      signals.emit('event:' + event.type, event);
    });
    const server = new ssh2.Server({ hostKeys: [key.private] }, client => {
      client.on('error', () => {}).on('close', () => signals.emit('gone'));
      client.on('authentication', ctx => {
        attempts.push(ctx.method);
        if (ctx.username === login.username && ctx.password === password) ctx.accept();
        else ctx.reject();
      });
      client.on('session', accept => {
        const session = accept();
        session.on('pty', allow => allow());
        session.on('window-change', (_, __, { cols, rows }) => signals.emit('size', cols, rows));
        session.on('shell', allow => {
          const stream = allow();
          stream.on('data', chunk => stream.write(chunk));
        });
      });
    });
    server.listen(0, login.host);
    await once(server, 'listening');
    t.after(() => { host.dispose(); server.close(); });
    const gone = once(signals, 'gone');
    const { id, fingerprint, changed } = await host.connect({ ...login, port: server.address().port,
      password: mode === 'wrong password' ? password + '-bad' : password });
    assert.equal(fingerprint, fpOf(key));
    assert.equal(changed, false);
    assert.deepEqual(attempts, []);
    assert.throws(() => host.write({ id, data: 'a' }));
    await assert.rejects(() => host.confirm({ id, accept: 'false' }));
    const connected = once(signals, 'event:connected');
    const closed = once(signals, 'event:closed');
    if (mode === 'dispose') host.dispose();
    else await host.confirm({ id, accept: mode !== 'reject' });
    await assert.rejects(() => host.confirm({ id, accept: true }));
    if (mode === 'accept') {
      await connected;
      assert.throws(() => host.resize({ id, cols: -1, rows: 20 }));
      const size = once(signals, 'size');
      host.resize({ id, cols: 120, rows: 42 });
      assert.deepEqual(await size, [120, 42]);
      const data = once(signals, 'event:data');
      host.write({ id, data: '你好' });
      assert.equal((await data)[0].data, '你好');
      host.disconnect(id);
    }
    await closed;
    await gone;
    assert.deepEqual(attempts, ['reject', 'dispose'].includes(mode) ? [] : ['password']);
    assert.deepEqual(events.map(e => e.type), mode === 'accept' ? ['connected', 'data', 'closed'] :
      mode === 'wrong password' ? ['error', 'closed'] : ['closed']);
    assert.ok(events.every(e => e.id === id));
    assert.ok(!JSON.stringify(events).includes(password));
  });
}

test('known hosts persist endpoint keys, detect changed fingerprint, and never store password', { timeout: 8000 }, async t => {
  let stored = {};
  const storage = {
    read: async () => ({ ...stored }),
    write: async next => { stored = { ...next }; },
  };
  let activeKey = key;
  const server = new ssh2.Server({ hostKeys: [key.private] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => ctx.accept());
    client.on('session', accept => {
      const s = accept();
      s.on('pty', allow => allow());
      s.on('shell', allow => allow());
    });
  });
  server.listen(0, login.host);
  await once(server, 'listening');
  const port = server.address().port;
  const events = new EventEmitter();
  const host = createServerHost(ev => events.emit(ev.type, ev), storage);
  t.after(() => { host.dispose(); server.close(); });

  const first = await host.connect({ ...login, port });
  assert.equal(first.changed, false);
  assert.equal(first.previousFingerprint, null);
  const connected = once(events, 'connected');
  await host.confirm({ id: first.id, accept: true });
  await connected;
  const endpointKey = JSON.stringify([login.host, port]);
  assert.equal(stored[endpointKey], fpOf(activeKey));
  assert.ok(!JSON.stringify(stored).includes(password));
  host.disconnect(first.id);

  // Spin a second server using key2 on a different port, pre-seed old fingerprint for that endpoint.
  const server2 = new ssh2.Server({ hostKeys: [key2.private] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => ctx.accept());
  });
  server2.listen(0, login.host);
  await once(server2, 'listening');
  const port2 = server2.address().port;
  stored[JSON.stringify([login.host, port2])] = fpOf(key);
  t.after(() => server2.close());

  const second = await host.connect({ ...login, port: port2 });
  assert.equal(second.changed, true);
  assert.equal(second.previousFingerprint, fpOf(key));
  assert.equal(second.fingerprint, fpOf(key2));
  await host.confirm({ id: second.id, accept: false });
  assert.equal(stored[JSON.stringify([login.host, port2])], fpOf(key));
});

test('execCommand runs independently from shell, caps output, supports abort, and cancels pre-confirm', { timeout: 8000 }, async t => {
  const shellData = [];
  const server = new ssh2.Server({ hostKeys: [key.private] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => ctx.accept());
    client.on('session', accept => {
      const s = accept();
      s.on('pty', allow => allow());
      s.on('shell', allow => { allow().on('data', d => shellData.push(d.toString())); });
      s.on('exec', (allow, _reject, info) => {
        const ch = allow();
        if (info.command === 'ok-cmd') {
          ch.write('hello-exec');
          ch.stderr.write('warn-exec');
          ch.exit(0);
          ch.end();
        } else if (info.command === 'big-cmd') {
          ch.write('x'.repeat(2048));
          ch.exit(0);
          ch.end();
        } else if (info.command === 'slow-cmd') {
          setTimeout(() => { if (!ch.destroyed) { ch.exit(0); ch.end(); } }, 5000);
        } else {
          ch.stderr.write('boom');
          ch.exit(2);
          ch.end();
        }
      });
    });
  });
  server.listen(0, login.host);
  await once(server, 'listening');
  const port = server.address().port;
  const events = new EventEmitter();
  const host = createServerHost(ev => events.emit(ev.type, ev));
  t.after(() => { host.dispose(); server.close(); });

  const info = await host.connect({ ...login, port, requestId: 'req-1' });
  await assert.rejects(() => host.execCommand(info.id, 'ok-cmd'), /状态无效/);
  const connected = once(events, 'connected');
  await host.confirm({ id: info.id, accept: true });
  await connected;

  assert.deepEqual(host.getSession(info.id), { id: info.id, host: login.host, port, username: login.username, phase: 'ready', unconfirmedExec: false });
  const okRes = await host.execCommand(info.id, 'ok-cmd');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.stdout, 'hello-exec');
  assert.equal(okRes.stderr, 'warn-exec');
  assert.deepEqual(shellData, []);

  const bigRes = await host.execCommand(info.id, 'big-cmd', { maxBytes: 128 });
  assert.equal(bigRes.truncated, true);
  assert.equal(bigRes.stdout.length, 128);

  const failRes = await host.execCommand(info.id, 'bad-cmd');
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 2);
  assert.equal(failRes.stderr, 'boom');

  const controller = new AbortController();
  const slowPromise = host.execCommand(info.id, 'slow-cmd', { signal: controller.signal, timeoutMs: 10000 });
  setTimeout(() => controller.abort(), 80);
  const aborted = await slowPromise;
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.ok, false);
  assert.equal(aborted.remoteExitConfirmed, false);

  // Cancel by requestId while waiting for fingerprint confirmation.
  const req2 = await host.connect({ ...login, port, requestId: 'req-cancel' });
  const closed = once(events, 'closed');
  host.cancel('req-cancel');
  await closed;
  assert.equal(host.getSession(req2.id), null);
});

test('corrupt known-hosts storage rejects connect instead of silently trusting host', { timeout: 8000 }, async t => {
  const server = new ssh2.Server({ hostKeys: [key.private] }, client => {
    client.on('error', () => {});
  });
  server.listen(0, login.host);
  await once(server, 'listening');
  const host = createServerHost(() => {}, {
    read: async () => { throw new Error('corrupt file'); },
  });
  t.after(() => { host.dispose(); server.close(); });
  await assert.rejects(() => host.connect({ ...login, port: server.address().port }), /已知主机记录/);
});
