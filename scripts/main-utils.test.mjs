import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJsonStore } from '../electron/main/json-store.mjs';
import { detectProjects } from '../electron/main/project.mjs';
import { BLOCKED_CHILD_ENV_KEYS, sanitizeChildEnv } from '../electron/main/child-env.mjs';
import { createLogger, redactSensitiveText } from '../electron/main/logger.mjs';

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

test('sanitizeChildEnv strips inherited and overridden process markers without mutating its inputs', () => {
  const source = { PATH: '/usr/bin', KEEP: '1' };
  for (const key of BLOCKED_CHILD_ENV_KEYS) source[key] = 'inherited';
  const override = { KEEP: '2', electron_run_as_node: '1', claudeCode: '1' };
  assert.deepEqual(sanitizeChildEnv(source, override), { PATH: '/usr/bin', KEEP: '2' });
  assert.equal(source.ELECTRON_RUN_AS_NODE, 'inherited');
  assert.equal(override.electron_run_as_node, '1');
});

test('logger: writes daily rotating structured JSONL logs and optional human-readable mirror', async () => {
  await withTempDir(async (dir) => {
    const logDir = path.join(dir, 'logs');
    const mirrorFile = path.join(dir, '.verify', 'renderer.log');
    const fixedNow = () => new Date('2026-12-11T08:30:00.000Z');
    const logger = createLogger({ dir: logDir, retentionDays: 7, mirrorFile, now: fixedNow });

    const circular = { label: 'loop' };
    circular.self = circular;
    logger.info('app started', { version: '0.1.0' });
    logger.warn('slow call', { circular });
    logger.error('boom', new Error('sample failure'));
    logger.debug('trace detail', { step: 2 });
    logger.line('plain line entry');

    const logFile = path.join(logDir, 'mailuo-2026-12-11.jsonl');
    const records = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(records.length, 5);
    assert.deepEqual(records.map((r) => r.level), ['info', 'warn', 'error', 'debug', 'info']);
    assert.equal(records[0].ts, '2026-12-11T08:30:00.000Z');
    assert.equal(records[0].msg, 'app started');
    assert.deepEqual(records[0].meta, { version: '0.1.0' });
    assert.equal(records[1].meta.circular.self, '[Circular]');
    assert.equal(records[2].meta.message, 'sample failure');
    assert.equal(records[4].msg, 'plain line entry');

    const mirrorText = readFileSync(mirrorFile, 'utf8');
    assert.ok(mirrorText.includes('[INFO] app started'));
    assert.ok(mirrorText.includes('[ERROR] boom'));
    assert.ok(mirrorText.includes('plain line entry'));
  });
});

test('logger: re-initialization never wipes prior day logs or prior launch entries', async () => {
  await withTempDir(async (dir) => {
    const logDir = path.join(dir, 'logs');
    const mirrorFile = path.join(dir, 'mirror.log');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, 'mailuo-2026-12-10.jsonl'),
      `${JSON.stringify({ ts: '2026-12-10T22:00:00.000Z', level: 'info', msg: 'yesterday launch' })}\n`,
      'utf8'
    );

    const first = createLogger({
      dir: logDir,
      retentionDays: 7,
      mirrorFile,
      now: () => new Date('2026-12-11T01:00:00.000Z'),
    });
    first.info('launch one');

    const second = createLogger({
      dir: logDir,
      retentionDays: 7,
      mirrorFile,
      now: () => new Date('2026-12-11T02:00:00.000Z'),
    });
    second.info('launch two');

    const prevDay = readFileSync(path.join(logDir, 'mailuo-2026-12-10.jsonl'), 'utf8');
    assert.ok(prevDay.includes('yesterday launch'), 'prior day log must remain untouched');

    const todayRecords = readFileSync(path.join(logDir, 'mailuo-2026-12-11.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepEqual(todayRecords.map((r) => r.msg), ['launch one', 'launch two']);

    const mirrorLines = readFileSync(mirrorFile, 'utf8').trim().split('\n');
    assert.equal(mirrorLines.length, 2);
    assert.ok(mirrorLines[0].includes('launch one'));
    assert.ok(mirrorLines[1].includes('launch two'));
  });
});

test('logger: removes daily log files older than retentionDays on init without touching recent or unrelated files', async () => {
  await withTempDir(async (dir) => {
    const logDir = path.join(dir, 'logs');
    mkdirSync(logDir, { recursive: true });
    const seedFiles = [
      'mailuo-2026-12-01.jsonl', // 10 days old -> expired
      'mailuo-2026-12-03.jsonl', // 8 days old -> expired
      'mailuo-2026-12-04.jsonl', // 7 days old -> keep
      'mailuo-2026-12-10.jsonl', // 1 day old -> keep
      'mailuo-2026-12-11.jsonl', // today -> keep
      'unrelated.txt',           // non-log file -> keep
    ];
    for (const f of seedFiles) writeFileSync(path.join(logDir, f), 'seed\n', 'utf8');

    createLogger({
      dir: logDir,
      retentionDays: 7,
      now: () => new Date('2026-12-11T12:00:00.000Z'),
    });

    const remaining = readdirSync(logDir).sort();
    assert.deepEqual(remaining, [
      'mailuo-2026-12-04.jsonl',
      'mailuo-2026-12-10.jsonl',
      'mailuo-2026-12-11.jsonl',
      'unrelated.txt',
    ]);
  });
});

test('logger: exportDiagnostics collects recent maxFiles and redacts Bearer tokens, API keys, and home user paths', async () => {
  await withTempDir(async (dir) => {
    const logDir = path.join(dir, 'logs');
    mkdirSync(logDir, { recursive: true });

    // 4 daily files; maxFiles=3 should pick only the newest 3
    writeFileSync(path.join(logDir, 'mailuo-2026-12-08.jsonl'), '{"msg":"too old for bundle"}\n', 'utf8');
    writeFileSync(path.join(logDir, 'mailuo-2026-12-09.jsonl'), '{"msg":"day 9 entry"}\n', 'utf8');
    writeFileSync(path.join(logDir, 'mailuo-2026-12-10.jsonl'), '{"msg":"day 10 entry"}\n', 'utf8');

    const logger = createLogger({
      dir: logDir,
      retentionDays: 14,
      now: () => new Date('2026-12-11T15:00:00.000Z'),
      homeDir: 'D:\\Profiles\\CustomHomeUser',
    });

    logger.info('request failed', {
      auth: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload.sig',
      rawBearer: 'Bearer another_secret_token_987654',
      anthropicKey: 'sk-ant-api03-abcdef1234567890XYZ',
      openaiKey: 'sk-proj-secretkey99887766',
      winPath: 'C:\\Users\\AliceSecret\\Projects\\MaiLuo',
      macPath: '/Users/bobhidden/dev/app',
      linuxPath: '/home/carolprivate/repo',
      customHome: 'D:\\Profiles\\CustomHomeUser\\workspace\\app',
    });

    const bundle = logger.exportDiagnostics({ maxFiles: 3 });
    assert.equal(bundle.ok, true);
    assert.deepEqual(bundle.files, [
      'mailuo-2026-12-09.jsonl',
      'mailuo-2026-12-10.jsonl',
      'mailuo-2026-12-11.jsonl',
    ]);
    assert.ok(!bundle.content.includes('too old for bundle'));
    assert.ok(bundle.content.includes('day 9 entry'));
    assert.ok(bundle.content.includes('request failed'));

    const forbidden = [
      'supersecretpayload',
      'another_secret_token_987654',
      'abcdef1234567890XYZ',
      'secretkey99887766',
      'AliceSecret',
      'bobhidden',
      'carolprivate',
      'CustomHomeUser',
    ];
    for (const secret of forbidden) {
      assert.ok(!bundle.content.includes(secret), `diagnostics must redact ${secret}`);
    }
    assert.ok(bundle.content.includes('[REDACTED]'));
    assert.ok(bundle.content.includes('[REDACTED_API_KEY]'));
    assert.ok(bundle.content.includes('<USER>'));
    assert.ok(bundle.content.includes('<HOME>'));
  });
});

test('logger: redactSensitiveText handles double-escaped Windows paths, JSON/header secrets, lockfile tokens, and query tokens', () => {
  const sample = [
    'doubleEscWin="C:\\\\\\\\Users\\\\\\\\AliceDouble\\\\\\\\proj"',
    'doubleEscHome="D:\\\\\\\\Profiles\\\\\\\\CustomDoubleHome\\\\\\\\repo"',
    '{"Authorization":"Basic dXNlcjpwYXNzMTIz"}',
    '{\\"Authorization\\":\\"Basic ZGVlcGVzY2FwZWQ6c2VjcmV0\\"}',
    '{"ANTHROPIC_API_KEY":"anth_json_secret_987654"}',
    '{"x-api-key":"xapi_header_secret_12345","x-mailuo-token":"mailuo_hdr_tok_67890"}',
    'x-api-key: raw_header_apikey_555666',
    'MAILUO_DAEMON_TOKEN=daemon_env_secret_444333',
    '{"accessToken":"acc_tok_secret_111222","apiKey":"api_key_secret_333444"}',
    '{"endpoint":"http://127.0.0.1:4321","token":"abcdef0123456789abcdef0123456789"}',
    'GET http://127.0.0.1:4321/runs/1/events?sinceSeq=0&token=qs_tok_secret_999&keep=yes',
    'GET https://example.test/v1?api_key=qs_apikey_secret_888&key=qs_key_secret_777',
  ].join('\n');

  const redacted = redactSensitiveText(sample, { homeDir: 'D:\\Profiles\\CustomDoubleHome' });

  const forbidden = [
    'AliceDouble',
    'CustomDoubleHome',
    'dXNlcjpwYXNzMTIz',
    'ZGVlcGVzY2FwZWQ6c2VjcmV0',
    'anth_json_secret_987654',
    'xapi_header_secret_12345',
    'mailuo_hdr_tok_67890',
    'raw_header_apikey_555666',
    'daemon_env_secret_444333',
    'acc_tok_secret_111222',
    'api_key_secret_333444',
    'abcdef0123456789abcdef0123456789',
    'qs_tok_secret_999',
    'qs_apikey_secret_888',
    'qs_key_secret_777',
  ];
  for (const secret of forbidden) {
    assert.ok(!redacted.includes(secret), `redactSensitiveText must redact ${secret}; got:\n${redacted}`);
  }
  assert.ok(redacted.includes('C:\\\\\\\\Users\\\\\\\\<USER>\\\\\\\\proj'));
  assert.ok(redacted.includes('<HOME>\\\\\\\\repo'));
  assert.ok(redacted.includes('&keep=yes'), 'non-sensitive query params must remain intact');
});
