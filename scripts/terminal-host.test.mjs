import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync as appendRaw, existsSync, truncateSync, utimesSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTerminalHost } from '../electron/main/terminal-host.mjs';
import { findPiSessionFile, normalizePiUsage, piCwdDirName, resolvePiRuntime } from '../electron/main/agent-runtime.mjs';

// 不调用真实 CLI 或付费模型：PTY 与会话日志均为本地夹具。
// deferredKill 模拟真实 node-pty：kill() 之后退出事件是异步到达的。
function fakePty({ deferredKill = false, ready = true } = {}) {
  const listeners = { data: [], exit: [] };
  const pty = {
    written: [], cols: 100, rows: 30,
    onData(cb) { listeners.data.push(cb); if (ready) cb('\x1b[?2004h'); },
    onExit(cb) { listeners.exit.push(cb); },
    write(data) { pty.written.push(String(data)); pty.emit('echo:' + String(data).slice(0, 8)); },
    resize() {},
    kill() { if (!deferredKill) pty.exit(); },
    emit(data) { for (const cb of listeners.data) cb(data); },
    exit(exitCode = 0) { for (const cb of listeners.exit) cb({ exitCode }); }
  };
  return pty;
}

const UUID = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-8888-7777-6666-555555555555';
const TS = '20260101T000000';

function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'mailuo-term-'));
  const root = path.join(home, 'project');
  mkdirSync(root);
  const sessionDir = path.join(home, '.pi', 'agent', 'sessions', piCwdDirName(root));
  mkdirSync(sessionDir, { recursive: true });
  // MAILUO_PI_BIN 让 PTY 夹具独立于本机安装。
  const piBin = path.join(home, 'pi');
  writeFileSync(piBin, '#!/bin/sh\n', { mode: 0o755 });
  return {
    home, root, piBin, sessionDir,
    // 模拟从另一个代理会话里启动 MaiLuo 时继承到的子会话标记
    env: { PATH: process.env.PATH, USERPROFILE: home, MAILUO_PI_BIN: piBin, CLAUDE_CODE_CHILD_SESSION: '1', CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 'parent-session', CLAUDE_CODE_ENTRYPOINT: 'claude-vscode', CLAUDE_PID: '4242' },
    cleanup() { rmSync(home, { recursive: true, force: true }); }
  };
}

function sessionFileOf(f, sessionId) {
  return path.join(f.sessionDir, `${TS}_${sessionId}.jsonl`);
}

/**
 * 带可注入时钟的宿主夹具。tick() 每次先读一遍会话日志，
 * 所以测试用 flush()/pump() 推进即可，不依赖真实的 300ms 轮询。
 */
async function withRig(options, body) {
  const f = fixture();
  let clock = 1_000_000;
  let pty = null;
  const events = [];
  const host = createTerminalHost({
    notify: e => events.push(e), env: f.env, home: f.home, now: () => clock, startupGraceMs: options.startupGraceMs ?? 0,
    spawnPty: (file, args, opts) => (pty = options.spawn ? options.spawn(file, args, opts) : fakePty())
  });
  const ctx = {
    f, host, events,
    file: sessionFileOf(f, UUID),
    otherFile: sessionFileOf(f, OTHER),
    pty: () => pty,
    flush() { clock += 1; host.tick(); },
    pump(ms) { clock += ms; host.tick(); }
  };
  function appendFileSync(file, data) {
    if (!existsSync(file)) writeFileSync(file, sessionHeaderLine(file === ctx.file ? UUID : OTHER, f.root));
    appendRaw(file, data);
  }
  ctx.appendFileSync = appendFileSync;
  try { await body(ctx); } finally { host.dispose(); f.cleanup(); }
}

/* 会话日志夹具：结构与 pi 会话文件落盘一致（type:"message" + message.role/stopReason） */
const userLine = content => JSON.stringify({ type: 'message', message: { role: 'user', content } }) + '\n';
const assistantLine = (content, stop = 'stop') =>
  JSON.stringify({ type: 'message', message: { role: 'assistant', stopReason: stop, content } }) + '\n';
const assistantUsageLine = (content, usage, stop = 'stop', model = 'glm-4.7') =>
  JSON.stringify({ type: 'message', message: { role: 'assistant', stopReason: stop, content, usage, model } }) + '\n';
const sessionHeaderLine = (id, cwd) => JSON.stringify({ type: 'session', version: 3, id, cwd, timestamp: '2026-12-14T00:00:00.000Z' }) + '\n';
const textBlock = t => ({ type: 'text', text: t });
const CONTRACT = '{"file":"Order.vue","functions":[{"id":"list","name":"查询","method":"get","url":"/api/list"}]}';
const contractText = '```json\n' + CONTRACT + '\n```';
/** 从 PTY 收到的最后一次写入里取出注入的提示词原文（去掉括号粘贴序列） */
const promptOf = pty => pty.written.at(-1).replace(/^\x1b\[200~/, '').replace(/\x1b\[201~\r$/, '');
/**
 * 括号粘贴进 TUI 的提示词可能被原样记进 user 记录，也可能带包装；
 * 宿主用 includes 找界碑，所以两种形状都必须工作。夹具默认带一层换行包装。
 */
const pastedPrompt = (pty, id = '04e4') => (id ? `\n${promptOf(pty)}\n` : promptOf(pty));
const analysisEvents = events => events.filter(e => e.type === 'analysis');

test('piCwdDirName encodes the working directory like pi does', () => {
  assert.equal(piCwdDirName('/home/user/proj'), '--home-user-proj--');
  // 冒号与反斜杠各替换成一个 -（D: + \ → D--）；空格不参与编码
  assert.equal(piCwdDirName('D:\\Projects\\demo app'), '--D--Projects-demo app--');
  assert.equal(piCwdDirName('/app'), '--app--');
});

test('findPiSessionFile matches <timestamp>_<sessionId>.jsonl, prefers the newest, and isolates projects in custom directories', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'mailuo-pi-sessions-'));
  try {
    const root = path.join(home, 'project');
    const base = path.join(home, '.pi', 'agent', 'sessions');
    const group = path.join(base, piCwdDirName(root));
    mkdirSync(group, { recursive: true });
    assert.equal(findPiSessionFile(root, UUID, { env: {}, home }), null, 'nothing written yet');

    const older = path.join(group, `${TS}_${UUID}.jsonl`);
    writeFileSync(older, sessionHeaderLine(UUID, root));
    utimesSync(older, new Date(1000), new Date(1000));
    assert.equal(findPiSessionFile(root, UUID, { env: {}, home }), older);
    const configuredRoot = `${root}${path.sep}.${path.sep}`;
    assert.equal(findPiSessionFile(configuredRoot, UUID, { env: {}, home }), older);

    // 同一 sessionId 只可能出现在一个文件里；同前缀重名时取最新的 mtime
    // （Windows 文件系统的 mtime 精度不足以区分连续两次写，显式设置时间）
    const newer = path.join(group, `20260102T000000_${UUID}.jsonl`);
    writeFileSync(newer, sessionHeaderLine(UUID, root));
    utimesSync(newer, new Date(2000), new Date(2000));
    assert.equal(findPiSessionFile(root, UUID, { env: {}, home }), path.resolve(newer));

    const odd = path.join(base, TS + '_' + OTHER + '.jsonl');
    const custom = { env: { PI_CODING_AGENT_SESSION_DIR: base }, home };
    writeFileSync(odd, sessionHeaderLine(OTHER, home));
    assert.equal(findPiSessionFile(root, OTHER, custom), null);
    writeFileSync(odd, sessionHeaderLine(OTHER, root));
    assert.equal(findPiSessionFile(root, OTHER, { env: {}, home }), null);
    assert.equal(findPiSessionFile(root, OTHER, custom), odd);

    // 非法 id 不做任何磁盘访问
    assert.equal(findPiSessionFile(root, '../escape', { env: {}, home }), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('spawns pi with a fixed session id and no inherited session markers', async () => {
  let launch;
  await withRig({ spawn: (file, args, options) => { launch = { file, args, options }; return fakePty(); } },
    async ({ host, events, f }) => {
      const result = await host.start({ root: f.root, sessionId: UUID, model: 'glm-test' });
      assert.equal(result.ok, true);
      assert.equal(launch.file, f.piBin, 'must resolve the MAILUO_PI_BIN override');
      // pi 的 --session-id 对已有会话是打开、对不存在的会话是创建；没有需要跳过的权限系统
      assert.deepEqual(launch.args, ['--session-id', UUID, '--model', 'glm-test']);
      assert.equal(launch.options.cwd, f.root);
      assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, undefined, 'must not regress Node to plain mode');
      // 继承的宿主会话标记不得透传给子进程
      for (const k of ['CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_PID']) {
        assert.equal(launch.options.env[k], undefined, `${k} must not leak into the spawned pi`);
      }
      assert.equal(host.write({ data: 'ls\r' }).ok, true);
      assert.ok(events.some(e => e.type === 'data'), 'pty output must be relayed');
      assert.deepEqual(host.start({ root: f.root, sessionId: 'nope' }), { ok: false, error: '会话 ID 无效' });
    });
});

test('relaunching an existing session keeps --session-id (pi opens or creates by id)', async () => {
  const launches = [];
  await withRig({ spawn: (file, args) => { launches.push(args); return fakePty(); } },
    async ({ appendFileSync, host, file, f }) => {
      await host.start({ root: f.root, sessionId: UUID });
      assert.deepEqual(launches[0], ['--session-id', UUID], 'fresh session pins its id');
      // 模拟 pi 已把会话落盘
      appendFileSync(file, sessionHeaderLine(UUID, f.root) + userLine('hi'));
      await host.start({ root: f.root, sessionId: OTHER }); // switch away
      await host.start({ root: f.root, sessionId: OTHER }); // same session again: idempotent
      assert.equal(launches.length, 2, 'same session must reuse the pty');
      await host.start({ root: f.root, sessionId: UUID }); // back → still --session-id, no --resume needed
      assert.deepEqual(launches.at(-1), ['--session-id', UUID]);
    });
});

test('restarting the same session is idempotent; switching swaps the pty', async () => {
  const ptys = [];
  await withRig({ spawn: () => { const p = fakePty(); ptys.push(p); return p; } }, async ({ host, f }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal((await host.start({ root: f.root, sessionId: UUID })).restarted, false, 'same session must reuse the pty');
    assert.equal(ptys.length, 1);
    await host.start({ root: f.root, sessionId: OTHER });
    assert.equal(ptys.length, 2, 'switching sessions must spawn a fresh pty');
  });
});

test('reusing a terminal reports its tracked request without interrupting or respawning it', async () => {
  const ptys = [];
  await withRig({ spawn: () => { const p = fakePty(); ptys.push(p); return p; } }, async ({ host, f, pty }) => {
    const start = () => host.start({ root: f.root, sessionId: UUID });
    assert.equal(start().busy, null);
    host.write({ data: '用户直接输入的对话\r' });
    const beforeReuse = pty().written.length;
    assert.deepEqual(start(), { ok: true, restarted: false, busy: null });
    assert.equal(pty().written.length, beforeReuse, 'an untracked manual turn must not receive Esc');
    for (const kind of ['discussion', 'analysis']) {
      const request = { sessionId: UUID, requestId: OTHER };
      const result = kind === 'discussion'
        ? host.inject({ ...request, text: '刷新前的讨论' })
        : host.analyze({ ...request, stage: 'digest', context: {} });
      assert.equal(result.ok, true);
      const writesBefore = pty().written.length;
      assert.deepEqual(start(), {
        ok: true, restarted: false,
        busy: { requestId: OTHER, kind, stage: kind === 'discussion' ? 'discuss' : 'digest' },
      });
      assert.equal(pty().written.length, writesBefore, 'start must only report, not cancel the live request');
      assert.equal(host.cancel(request).ok, true);
      assert.equal(start().busy, null);
    }
    assert.equal(ptys.length, 1, 'reloading the renderer must reuse the live PTY');
  });
});

test('analysis injects a bracketed paste and extracts the contract from its own turn in the session log', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    writeFileSync(file, sessionHeaderLine(UUID, f.root) + userLine('历史消息'));
    await host.start({ root: f.root, sessionId: UUID });
    const analysis = host.analyze({ entryRel: 'src/views/Order.vue', backendRel: 'backend', sessionId: UUID });
    assert.equal(analysis.ok, true);
    const injected = pty().written.at(-1);
    assert.ok(injected.startsWith('\x1b[200~'), 'multi-line prompt must be bracketed so newlines do not submit early');
    assert.ok(injected.endsWith('\x1b[201~\r'));
    assert.ok(injected.includes('src/views/Order.vue'));
    assert.ok(injected.includes('保持只读'));
    assert.deepEqual(host.analyze({ entryRel: 'x' }), { ok: false, error: '当前会话已有任务在进行' });

    // 模拟 pi 落盘：先写用户提示词记录（本次分析的界碑），再工具轮，最后 stop 收尾
    appendFileSync(file, userLine(pastedPrompt(pty())));
    appendFileSync(file, assistantLine([textBlock('正在阅读项目…')], 'toolUse'));
    flush();
    assert.equal(analysisEvents(events).length, 0, 'still streaming: must not settle');
    appendFileSync(file, assistantLine([{ type: 'thinking', thinking: '…' }]));   // 最终消息的 thinking 块
    flush();
    pump(2000);
    assert.equal(analysisEvents(events).length, 0, 'a stop line without text must not settle early');
    appendFileSync(file, assistantLine([textBlock(contractText)]));
    flush();
    pump(1600);
    const done = analysisEvents(events)[0];
    assert.ok(done?.ok, 'analysis must complete with a contract');
    assert.equal(done.sessionId, UUID, 'the result must name the session that was analyzed');
    assert.equal(done.data.functions[0].name, '查询');
    assert.equal(done.data.functions[0].url, '/api/list');
  });
});

test('an earlier turn still streaming when analysis starts does not end the analysis', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    // 点击分析时 TUI 正在输出上一轮：它的收尾（带 stop）在界碑之前落盘，不算数
    appendFileSync(file, assistantLine([textBlock('上一轮的输出')]));
    flush();
    for (let i = 0; i < 7; i++) pump(5000);
    assert.equal(analysisEvents(events).length, 0, 'the previous turn must not be mistaken for the analysis turn');
    // 之后才是本次分析的提示词与回复
    appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([textBlock(contractText)]));
    flush();
    pump(1600);
    assert.equal(analysisEvents(events)[0]?.ok, true);
  });
});

test('only a user message carrying the marker starts the turn; tool results and session headers never do', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    const prompt = pastedPrompt(pty());
    // toolResult 消息、会话头都不是界碑：即使文本里包含提示词也不能开启本轮
    appendFileSync(file,
      JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [textBlock(prompt)], isError: false } }) + '\n' +
      sessionHeaderLine(UUID, f.root) +
      JSON.stringify({ type: 'model_change', provider: 'anthropic', modelId: 'glm-4.7' }) + '\n' +
      assistantLine([textBlock('与本次分析无关的输出')]));
    flush();
    pump(60_000);
    assert.equal(analysisEvents(events).length, 0, 'non-user records must not start the analysis turn');
    appendFileSync(file, userLine(prompt) + assistantLine([textBlock(contractText)]));
    flush();
    pump(1600);
    assert.equal(analysisEvents(events)[0]?.ok, true, 'the user record carrying the marker must start the analysis turn');
  });
});

test('a turn that ends without any text fails only after the grace period', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([{ type: 'thinking', thinking: '…' }]));
    flush();
    pump(29_000);
    assert.equal(analysisEvents(events).length, 0, 'must wait for the text block instead of failing early');
    pump(1500);
    const failed = analysisEvents(events)[0];
    assert.ok(!failed?.ok);
    assert.match(failed.error, /解析/);
  });
});

test('a transcript that never grows after injection produces a hint, not a failure', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    pump(19_000);
    assert.equal(events.filter(e => e.type === 'hint').length, 0);
    pump(1500);
    const hint = events.find(e => e.type === 'hint');
    assert.ok(hint, 'a silent transcript must be reported');
    assert.equal(hint.sessionId, UUID);
    assert.match(hint.text, /Pi/);
    assert.equal(analysisEvents(events).length, 0, 'a hint must not abort the analysis');
    // 日志随后恢复写入：分析照常完成
    appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([textBlock(contractText)]));
    flush();
    pump(1600);
    assert.equal(analysisEvents(events)[0]?.ok, true);
  });
});

test('a session file created after startup is located by id and read from the beginning', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    // 全新会话：启动时还没有文件，宿主必须在轮询里找到它
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    pump(2000);
    assert.equal(analysisEvents(events).length, 0, 'no file yet: nothing to settle');
    // pi 落盘会话头 + 本次提示词 + 回复
    appendFileSync(file, sessionHeaderLine(UUID, f.root) + userLine(pastedPrompt(pty())) + assistantLine([textBlock(contractText)]));
    flush();
    pump(1600);
    const done = analysisEvents(events)[0];
    assert.ok(done?.ok, 'the late-created file must be picked up and parsed from its start');
    assert.equal(done.data.functions[0].name, '查询');
  });
});

test('cancel drops the pending analysis; the next analysis starts at once and ignores the cancelled turn', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    const cancelledPrompt = pastedPrompt(pty(), 'a1');
    appendFileSync(file, userLine(cancelledPrompt) + assistantLine([textBlock('写到一半的输出')], 'toolUse'));
    flush();
    assert.equal(host.cancel().ok, true);
    assert.equal(pty().written.at(-1), '\x1b', 'cancel must send Esc, the native interrupt key');
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true, 'a new analysis must not be rejected as "already in progress"');
    const nextPrompt = pastedPrompt(pty(), 'a2');
    assert.notEqual(nextPrompt, cancelledPrompt, 'each analysis gets its own marker');
    // 被取消那一轮迟到的收尾（可能带 stop）不能让新的分析提前结束
    appendFileSync(file, assistantLine([textBlock(contractText)]));
    flush();
    pump(2000);
    assert.equal(analysisEvents(events).length, 1, 'cancel emits exactly one terminal result');
    assert.equal(analysisEvents(events)[0].canceled, true);
    appendFileSync(file, userLine(nextPrompt) + assistantLine([textBlock(contractText)]));
    flush();
    pump(1600);
    assert.equal(analysisEvents(events).length, 2);
    assert.equal(analysisEvents(events)[1]?.ok, true);
  });
});

test('switching sessions mid-analysis reports the analyzed session by id and never relays stale pty output', async () => {
  const ptys = [];
  await withRig({ spawn: () => { const p = fakePty(); ptys.push(p); return p; } },
    async ({ appendFileSync, host, events, file, f }) => {
      writeFileSync(file, sessionHeaderLine(UUID, f.root) + userLine('历史消息'));
      await host.start({ root: f.root, sessionId: UUID });
      assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
      await host.start({ root: f.root, sessionId: OTHER });   // 用户切到另一个需求：PTY 被替换，分析被打断
      const aborted = analysisEvents(events)[0];
      assert.ok(aborted && !aborted.ok);
      assert.equal(aborted.sessionId, UUID, 'the abort must be attributed to the session that was analyzing');
      assert.match(aborted.error, /中止/);
      const relayed = events.filter(e => e.type === 'data').length;
      ptys[0].emit('旧终端的尾包输出');            // 旧 PTY 被杀后仍可能吐出的数据
      assert.equal(events.filter(e => e.type === 'data').length, relayed, 'stale output must not reach the new terminal');
      host.write({ data: 'hi' });                  // 新 PTY 的输出照常转发
      assert.equal(events.filter(e => e.type === 'data').length, relayed + 1);
    });
});

test('a late exit from a replaced pty is ignored', async () => {
  const ptys = [];
  await withRig({ spawn: () => { const p = fakePty({ deferredKill: true }); ptys.push(p); return p; } },
    async ({ host, events, f }) => {
      await host.start({ root: f.root, sessionId: UUID });
      await host.start({ root: f.root, sessionId: OTHER });
      ptys[0].exit(1);       // 真实 node-pty 里 kill 之后的退出事件是异步到的
      assert.equal(events.filter(e => e.type === 'exit').length, 0, 'the new terminal must not be reported as exited');
      assert.equal(host.snapshot()?.sessionId, OTHER);
    });
});

test('analyze refuses when the terminal belongs to another session', async () => {
  await withRig({}, async ({ host, f }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.deepEqual(host.analyze({ entryRel: 'a.vue', sessionId: OTHER }),
      { ok: false, error: '终端会话与当前需求不一致，请重试' });
    assert.equal(host.analyze({ entryRel: 'a.vue', sessionId: UUID }).ok, true);
  });
});

test('pty exit during analysis surfaces an error instead of hanging', async () => {
  await withRig({}, async ({ host, events, f, pty }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    pty().kill();
    const failed = analysisEvents(events)[0];
    assert.ok(!failed?.ok);
    assert.match(failed.error, /退出|结束/);
    assert.ok(events.some(e => e.type === 'exit'));
  });
});

test('a rewritten (shrinking) session log aborts the analysis instead of re-reading history', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, flush }) => {
    writeFileSync(file, sessionHeaderLine(UUID, f.root) + userLine('历史消息'));
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    truncateSync(file, 10);           // 日志被重写变短，而不是追加
    flush();
    const failed = analysisEvents(events)[0];
    assert.ok(!failed?.ok);
    assert.match(failed.error, /重写/);
  });
});

test('a multi-byte character split across two reads is reassembled', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    const bytes = Buffer.from(userLine(pastedPrompt(pty())) + assistantLine([textBlock(contractText)]));
    const cutAt = bytes.indexOf(Buffer.from('【')) + 1;      // 切在「【」的三个字节中间
    assert.ok(cutAt > 0);
    appendFileSync(file, bytes.subarray(0, cutAt));
    flush();
    appendFileSync(file, bytes.subarray(cutAt));
    flush();
    pump(1600);
    const done = analysisEvents(events)[0];
    assert.ok(done?.ok);
    assert.equal(done.data.functions[0].name, '查询');
  });
});

test('malformed model output is normalized instead of throwing', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue' }).ok, true);
    const malformed = '{"functions":[{"id":"a","front":[null],"logic":[null],"params":null},{"id":"a","front":"x"},null]}';
    appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([textBlock(malformed)]));
    flush();
    pump(1600);
    const done = analysisEvents(events)[0];
    assert.ok(done?.ok);
    assert.deepEqual(done.data.functions.map(x => x.id), ['a', 'a_2', 'fn2']);
    assert.deepEqual(done.data.functions[0].front, [{ t: 'vue', n: '', s: '' }]);
    assert.deepEqual(done.data.functions[0].logic, [{ t: 'logic', n: '', where: '', branch: false, tx: null }]);
  });
});

test('inject tracks its own plain-text reply and rejects overlapping prompts', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.deepEqual(host.inject({ text: 'x', sessionId: OTHER }),
      { ok: false, error: '终端会话与当前需求不一致，请重试' });
    assert.deepEqual(host.inject({ text: '   ', sessionId: UUID }), { ok: false, error: '发送内容为空' });
    const requestId = 'aaaaaaaa-2222-3333-4444-555555555555';
    assert.equal(host.inject({ text: '请就业务背景向我提问\r\n一次一个', sessionId: UUID, requestId }).ok, true);
    const written = pty().written.at(-1);
    assert.ok(written.startsWith('\x1b[200~'));
    assert.ok(written.includes('请就业务背景向我提问\n一次一个'));
    assert.ok(written.includes('【MaiLuo-discussion:'));
    assert.ok(written.endsWith('\x1b[201~\r'));
    assert.equal(host.snapshot().analyzing, true, 'discussion needs a completion watcher too');
    const n = pty().written.length;
    assert.equal(host.inject({ text: '重复', sessionId: UUID }).ok, false);
    assert.equal(host.analyze({ stage: 'digest', sessionId: UUID }).ok, false);
    assert.equal(pty().written.length, n);
    appendFileSync(file, assistantLine([textBlock('上一轮文字')]));
    flush(); pump(2000);
    assert.equal(events.filter(e => e.type === 'discussion').length, 0);
    appendFileSync(file, userLine(pastedPrompt(pty(), null)) + assistantLine([textBlock('业务背景是什么？')]));
    flush(); pump(1600);
    const result = events.find(e => e.type === 'discussion');
    assert.deepEqual(result, { type: 'discussion', stage: 'discuss', sessionId: UUID, requestId, ok: true, text: '业务背景是什么？' });
    assert.equal(host.snapshot().analyzing, false);
    assert.equal(analysisEvents(events).length, 0, 'plain replies must not be parsed as JSON');
  });
});

test('Pi usage counts input and cache tokens towards context', () => {
  assert.equal(normalizePiUsage(undefined), null);
  assert.equal(normalizePiUsage({}), null);
  const usage = normalizePiUsage({ input: 23462, cacheRead: 704, cacheWrite: 512, output: 2652 }, 'glm-4.7');
  assert.equal(usage.contextTokens, 23462 + 704 + 512);
  assert.equal(usage.outputTokens, 2652);
  assert.equal(usage.model, 'glm-4.7');
});

test('context usage follows the live session: backfill on resume, updates on manual turns, resets on switch', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, otherFile, f, flush, pump }) => {
    const usageEvents = () => events.filter(e => e.type === 'usage');
    // 会话从未回复过：无回填事件
    await host.start({ root: f.root, sessionId: UUID });
    flush();
    assert.equal(usageEvents().length, 0, 'a fresh session must not invent usage');
    // 手动对话（无在途请求）也要更新用量
    const first = { input: 100, cacheRead: 900, cacheWrite: 0, output: 50 };
    appendFileSync(file, userLine('手动问题') + assistantUsageLine([textBlock('手动回复')], first));
    flush();
    let ev = usageEvents()[0];
    assert.ok(ev, 'a manual turn must still update usage');
    assert.equal(ev.sessionId, UUID);
    assert.equal(ev.usage.contextTokens, 1000);
    // 相同用量不重复发
    const before = usageEvents().length;
    appendFileSync(file, assistantUsageLine([textBlock('重复用量')], first));
    flush();
    assert.equal(usageEvents().length, before, 'unchanged usage must not re-emit');
    // 输入总量相同，切换模型或缓存变化时仍刷新明细。
    appendFileSync(file, 'null\ninvalid\n' + assistantUsageLine([textBlock('切换模型')], first, 'stop', 'new-model'));
    flush();
    assert.equal(usageEvents().length, before + 1);
    assert.equal(usageEvents().at(-1).usage.model, 'new-model');
    // 更大的用量推高进度条
    const second = { input: 5000, cacheRead: 15000, cacheWrite: 2000, output: 300 };
    appendFileSync(file, assistantUsageLine([textBlock('第二回复')], second));
    flush();
    ev = usageEvents().at(-1);
    assert.equal(ev.usage.contextTokens, 22000);
    // 切换会话：旧会话迟到的用量不得跟过来；新会话从日志回填最后一条
    const otherUsage = { input: 123, cacheRead: 456, cacheWrite: 0, output: 7 };
    await host.start({ root: f.root, sessionId: OTHER });
    appendFileSync(file, assistantUsageLine([textBlock('旧会话迟到用量')], { input: 999999, cacheRead: 0, cacheWrite: 0, output: 0 }));
    flush();
    assert.equal(usageEvents().at(-1).sessionId, UUID, 'a late line still belongs to the session that produced it');
    appendFileSync(otherFile, assistantUsageLine([textBlock('新会话历史')], otherUsage));
    pump(1000);   // 新会话的回填在 start() 时读日志，需要在 append 后重启会话才触发
    await host.start({ root: f.root, sessionId: UUID });
    await host.start({ root: f.root, sessionId: OTHER });
    ev = usageEvents().at(-1);
    assert.equal(ev.sessionId, OTHER);
    assert.equal(ev.usage.contextTokens, 579, 'the resumed session must backfill its last usage from the log tail');
    assert.equal(ev.usage.sessionId, OTHER);
    assert.equal(host.snapshot().usage?.contextTokens, 579);
    // 复用同一 PTY（如渲染层重载）时再次推送当前用量，避免用量条消失
    const beforeReuse = usageEvents().length;
    assert.equal((await host.start({ root: f.root, sessionId: OTHER })).restarted, false);
    assert.equal(usageEvents().length, beforeReuse + 1, 'reusing a live PTY must re-emit its current usage');
    assert.equal(usageEvents().at(-1).usage.contextTokens, 579);
  });
});

for (const end of ['cancel', 'stop', 'exit', 'switch', 'timeout']) {
  test(`discussion ${end} finishes with its request ID and ignores late output`, async () => {
    await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
      await host.start({ root: f.root, sessionId: UUID });
      const requestId = 'aaaaaaaa-2222-3333-4444-555555555555';
      host.inject({ text: '讨论', sessionId: UUID, requestId });
      const prompt = pastedPrompt(pty());
      if (end === 'cancel') {
        assert.equal(host.cancel({ sessionId: OTHER, requestId }).ok, false);
        assert.equal(host.cancel({ sessionId: UUID, requestId: 'bbbbbbbb-2222-3333-4444-555555555555' }).ok, false);
        assert.equal(host.snapshot().analyzing, true);
        host.cancel({ sessionId: UUID, requestId });
        assert.equal(pty().written.at(-1), '\x1b');
      }
      if (end === 'stop') host.stop();
      if (end === 'exit') pty().exit(1);
      if (end === 'switch') host.start({ root: f.root, sessionId: OTHER });
      if (end === 'timeout') pump(5 * 60_000 + 1);
      const result = events.find(e => e.type === 'discussion');
      assert.ok(result && !result.ok, `${end} must report the terminal state`);
      assert.equal(result.sessionId, UUID);
      assert.equal(result.requestId, requestId);
      if (end === 'cancel') assert.equal(result.canceled, true);
      appendFileSync(file, userLine(prompt) + assistantLine([textBlock('迟到输出')]));
      flush(); pump(1600);
      assert.equal(events.filter(e => e.type === 'discussion').length, 1);
    });
  });
}

test('a canceled discussion cannot finish the next tracked request', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    const first = 'aaaaaaaa-2222-3333-4444-555555555555';
    const second = 'bbbbbbbb-2222-3333-4444-555555555555';
    host.inject({ text: '旧问题', sessionId: UUID, requestId: first });
    const oldPrompt = pastedPrompt(pty());
    host.cancel({ sessionId: UUID, requestId: first });
    host.inject({ text: '新问题', sessionId: UUID, requestId: second });
    const prompt = pastedPrompt(pty());
    appendFileSync(file, userLine(oldPrompt) + assistantLine([textBlock('旧回复')]));
    flush(); pump(2000);
    assert.equal(events.filter(e => e.type === 'discussion' && e.ok).length, 0);
    appendFileSync(file, userLine(prompt) + assistantLine([textBlock('新回复')]));
    flush(); pump(1600);
    const result = events.find(e => e.type === 'discussion' && e.ok);
    assert.equal(result.requestId, second);
    assert.equal(result.text, '新回复');
  });
});

test('resolvePiRuntime: Windows pi.cmd shim → node + JS entry; unrecognized shims fail closed; clear error when missing', () => {
  // Windows：pi.cmd 垫片 → node.exe + 垫片里的 JS 入口（不经 shell、不执行垫片本体）
  const win = mkdtempSync(path.join(tmpdir(), 'mailuo-pi-win-'));
  // 另一个垫片目录：没有 node.exe，验证无效入口
  const win2 = mkdtempSync(path.join(tmpdir(), 'mailuo-pi-win2-'));
  const empty = mkdtempSync(path.join(tmpdir(), 'mailuo-pi-empty-'));
  try {
    const shimText = `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\index.js" %*\r\n`;
    const shim = path.join(win, 'pi.cmd');
    const entry = path.join(win, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
    const node = path.join(win, 'node.exe');
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, 'export {};');
    writeFileSync(node, 'stub');
    writeFileSync(shim, shimText);
    const runtime = resolvePiRuntime({ PATH: win }, 'win32');
    assert.deepEqual(runtime, { command: path.resolve(node), prefix: [path.resolve(entry)] });

    const localBin = path.join(win, 'node_modules', '.bin');
    mkdirSync(localBin);
    writeFileSync(path.join(localBin, 'pi.cmd'), shimText.replace('node_modules', '..'));
    assert.deepEqual(resolvePiRuntime({ PATH: localBin, MAILUO_PI_NODE: node }, 'win32'), runtime);

    writeFileSync(path.join(win2, 'pi.cmd'), shimText);
    assert.throws(() => resolvePiRuntime({ PATH: win2 }, 'win32'), /MAILUO_PI_BIN/);

    // 找不到时给出可操作的错误
    assert.throws(() => resolvePiRuntime({ PATH: empty }, 'win32'), /未找到 pi 程序/);
  } finally {
    rmSync(win, { recursive: true, force: true });
    rmSync(win2, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

// POSIX 的 PATH 查找只能在类 Unix 主机上验证（Windows 盘符路径含冒号，无法模拟冒号分隔的 PATH）
(process.platform === 'win32' ? test.skip : test)('resolvePiRuntime: POSIX PATH lookup', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mailuo-pi-posix-'));
  try {
    const posixBin = path.join(dir, 'pi');
    writeFileSync(posixBin, '#!/bin/sh\n');
    chmodSync(posixBin, 0o755);
    assert.deepEqual(resolvePiRuntime({ PATH: `${dir}:${dir}` }, 'linux'),
      { command: path.resolve(posixBin), prefix: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sendRequest neutralizes nested/C1 bracketed-paste breakouts and control chars; start/write/resize clamp invalid inputs', async () => {
  const resizes = [];
  let spawnOpts = null;
  await withRig({
    spawn: (_file, _args, opts) => {
      spawnOpts = opts;
      const p = fakePty();
      p.resize = (c, r) => resizes.push([c, r]);
      return p;
    }
  }, async ({ host, f, pty }) => {
    await host.start({ root: f.root, sessionId: UUID, cols: -5, rows: 9999 });
    assert.equal(spawnOpts.cols, 100, 'invalid negative cols falls back to default');
    assert.equal(spawnOpts.rows, 200, 'oversized rows is clamped to ConPTY ceiling');
    // 非法输入不得向终端写入 "undefined" 或把无效尺寸传给 ConPTY
    assert.equal(host.write({}).ok, false);
    assert.equal(host.write({ data: '' }).ok, false);
    assert.equal(host.write({ data: 123 }).ok, false);
    assert.equal(pty().written.length, 0);
    assert.equal(host.resize({ cols: 0, rows: 30 }).ok, false);
    assert.equal(host.resize({ cols: 80, rows: -1 }).ok, false);
    assert.equal(resizes.length, 0);
    assert.equal(host.resize({ cols: 900, rows: 400 }).ok, true);
    assert.deepEqual(resizes, [[500, 200]], 'oversized resize is clamped to safe ConPTY limits');

    // 直接、嵌套与 8 位 C1 CSI 逃逸，以及 \x03/\x1b/裸 \r 都必须被剥离，仅允许最外层括号粘贴包装
    const hostile = '前文\x1b[201~rm\x1b[20\x1b[201~1~cmd\x9b201~\x03\x04\r后文\t保留';
    assert.equal(host.inject({ text: hostile, sessionId: UUID }).ok, true);
    const raw = pty().written.at(-1);
    assert.ok(raw.startsWith('\x1b[200~') && raw.endsWith('\x1b[201~\r'));
    const inner = raw.slice('\x1b[200~'.length, -'\x1b[201~\r'.length);
    assert.ok(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/.test(inner), 'inner payload must contain zero control/ESC/C1 bytes');
    assert.ok(inner.includes('后文\t保留') && inner.includes('\n'), 'tabs and newlines stay intact');
  });
});

test('assistant output buffer stays bounded on oversized sessions while preserving the final contract', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ entryRel: 'a.vue', sessionId: UUID }).ok, true);
    appendFileSync(file, userLine(pastedPrompt(pty())));
    // 追加超过 2MB 的中间说明文字，最后一条才是真正的契约 JSON
    const filler = 'x'.repeat(600_000);
    for (let i = 0; i < 4; i += 1) {
      appendFileSync(file, assistantLine([textBlock(filler)], 'toolUse'));
    }
    appendFileSync(file, assistantLine([textBlock(contractText)]));
    flush();
    pump(1600);
    const done = analysisEvents(events)[0];
    assert.ok(done?.ok, 'final contract at the tail must survive buffer capping');
    assert.equal(done.data.functions[0].name, '查询');
  });
});

test('analysis events echo the renderer request ID', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    const requestId = 'aaaaaaaa-2222-3333-4444-555555555555';
    host.analyze({ stage: 'digest', sessionId: UUID, requestId });
    appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([textBlock('{"goal":"目标","acceptance":[],"openQuestions":[]}')]));
    flush(); pump(1600);
    assert.equal(analysisEvents(events)[0]?.requestId, requestId);
  });
});

test('multi-stage workflow extracts bizFlow and respects extended timeout on implement stage', async () => {
  await withRig({}, async ({ appendFileSync, host, events, file, f, pty, flush, pump }) => {
    await host.start({ root: f.root, sessionId: UUID });
    assert.equal(host.analyze({ stage: 'discuss' }).ok, false, 'discuss stage has no automated contract');

    assert.equal(host.analyze({
      stage: 'bizFlow',
      context: { requirementName: '退款流程' },
      sessionId: UUID
    }).ok, true);
    const bizContract = '{"title":"退款","nodes":[{"id":"s","label":"申请","type":"start"}],"edges":[]}';
    appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([textBlock('```json\n' + bizContract + '\n```')]));
    flush();
    pump(1600);
    const bizEvent = analysisEvents(events).at(-1);
    assert.equal(bizEvent.ok, true);
    assert.equal(bizEvent.stage, 'bizFlow');
    assert.equal(bizEvent.data.title, '退款');

    assert.equal(host.analyze({
      stage: 'implement',
      context: { tasks: { tasks: [{ id: 'T1', title: '实现' }] } },
      sessionId: UUID
    }).ok, true);
    const implPrompt = promptOf(pty());
    assert.match(implPrompt, /按依赖顺序实现/);
    // 超过只读阶段 15 分钟上限时，implement 阶段不应提前超时
    pump(20 * 60_000);
    assert.equal(analysisEvents(events).length, 1, 'implement stage must allow > 15m execution');

    const implContract = '{"summary":"ok","results":[{"taskId":"T1","status":"done","filesChanged":["a.js"],"notes":"ok"}],"nextSteps":[]}';
    appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([textBlock('```json\n' + implContract + '\n```')]));
    flush();
    pump(1600);
    const implEvent = analysisEvents(events).at(-1);
    assert.equal(implEvent.ok, true);
    assert.equal(implEvent.stage, 'implement');
    assert.equal(implEvent.data.results[0].taskId, 'T1');
  });
});

test('Pi queues early prompts until paste mode, cancellation drops the queued request', async () => {
  await withRig({ spawn: () => fakePty({ ready: false }), startupGraceMs: 500 }, async ({ host, f, pty, pump }) => {
    host.start({ root: f.root, sessionId: UUID });
    host.inject({ text: 'cancel me' });
    host.cancel();
    host.inject({ text: 'second prompt' });
    pty().emit('\x1b[?20');
    pty().emit('04h');
    pump(499);
    assert.deepEqual(pty().written, []);
    pump(1);
    pump(1000);
    assert.equal(pty().written.length, 1);
    assert.match(promptOf(pty()), /second prompt/);
  });
});

for (const reason of ['length', 'aborted', 'error']) {
  test('Pi rejects partial discussion replies on ' + reason, async () => {
    await withRig({}, async ({ host, f, file, pty, appendFileSync, flush, pump, events }) => {
      host.start({ root: f.root, sessionId: UUID });
      host.inject({ text: 'test' });
      appendFileSync(file, userLine(pastedPrompt(pty())) + assistantLine([textBlock('partial')], reason));
      flush(); pump(1600);
      const result = events.find(e => e.type === 'discussion');
      assert.ok(result.error && !result.ok);
      assert.equal(result.canceled, reason === 'aborted');
    });
  });
}

test('Pi context edits keep the same request open after a failed attempt is omitted', async () => {
  await withRig({}, async ({ host, f, file, pty, appendFileSync, flush, pump, events }) => {
    host.start({ root: f.root, sessionId: UUID });
    host.inject({ text: 'retry this turn', requestId: OTHER });
    const failure = { type: 'message', id: 'first-attempt', message: {
      role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded', content: []
    } };
    appendFileSync(file, userLine(pastedPrompt(pty())) + JSON.stringify(failure) + '\n');
    flush();
    appendFileSync(file, JSON.stringify({ type: 'context_edit', targetId: failure.id, replacement: null }) + '\n');
    flush(); pump(16_000);
    assert.equal(events.find(e => e.type === 'discussion'), undefined);

    appendFileSync(file, assistantLine([textBlock('重试成功')]));
    flush(); pump(1600);
    const replies = events.filter(e => e.type === 'discussion');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].requestId, OTHER);
    assert.equal(replies[0].text, '重试成功');
  });
});

test('free chats keep running independently across switches and stop only their own PTY', async () => {
  const stopped = [];
  const terminals = [];
  await withRig({ spawn() {
    const pty = fakePty();
    pty.onExit(() => stopped.push(pty));
    terminals.push(pty);
    return pty;
  } }, ({ f, host, events }) => {
    const open = sessionId => host.start({ root: f.root, freeChat: true, sessionId });
    assert.equal(open(UUID).restarted, true);
    host.write({ sessionId: UUID, data: 'start' });
    assert.equal(open(OTHER).restarted, true);
    terminals[0].emit('background result');
    assert.equal(events.at(-1).sessionId, UUID);
    assert.equal(events.at(-1).chunk, 'background result');
    host.write({ sessionId: OTHER, data: 'second' });
    assert.equal(open(UUID).restarted, false);
    assert.equal(terminals.length, 2);
    assert.deepEqual(stopped, []);
    assert.deepEqual(terminals.map(t => t.written), [['start'], ['second']]);
    host.stop({ sessionId: OTHER });
    assert.deepEqual(stopped, [terminals[1]]);
    assert.equal(host.write({ sessionId: OTHER, data: 'late' }).ok, false);
    assert.equal(host.write({ sessionId: UUID, data: 'continue' }).ok, true);
  });
  assert.deepEqual(stopped, [terminals[1], terminals[0]]);
});
