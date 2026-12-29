#!/usr/bin/env node
/**
 * Native Electron GUI regression runner for the discussion, live requirement
 * document, database design and bottom terminal in MaiLuo.
 *
 * It launches `scripts/fixtures/ui-main.mjs` in a separate Electron process,
 * which loads the REAL built renderer (`out/renderer/index.html`) with the REAL
 * built preload and mocked IPC only. No production main, no `pi` CLI, no
 * original user config/sessions.
 *
 * Usage:
 *   node scripts/ui-regression.mjs                 # baseline; all tests, record failures
 *   node scripts/ui-regression.mjs --build         # run `node scripts/dev.mjs build` first
 *   node scripts/ui-regression.mjs --only=crud --only=discussion
 *
 * Artifacts: .verify/ui-regression/<run-id>/
 *   findings.json, run.json, electron.log, runner.log,
 *   screenshots/*.png, tests/*.json, fixture-state-final.json
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const FIXTURE_MAIN = path.join(__dirname, 'fixtures', 'ui-main.mjs');
const require = createRequire(import.meta.url);

/* ------------------------------------------------------------------ */
/* CLI / run layout                                                    */
/* ------------------------------------------------------------------ */
const argv = process.argv.slice(2);
const argValue = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const flags = new Set(argv.filter((a) => !a.includes('=')));
const ONLY = argv.filter((a) => a.startsWith('--only=')).map((a) => a.slice(7)).filter(Boolean);
const DO_BUILD = flags.has('--build');
const RUN_ID = argValue('run-id') || `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}`;
const RUN_DIR = path.join(REPO_ROOT, '.verify', 'ui-regression', RUN_ID);
const SHOT_DIR = path.join(RUN_DIR, 'screenshots');
const TEST_DIR = path.join(RUN_DIR, 'tests');
const IPC_DIR = path.join(RUN_DIR, 'ipc');
const PROJECT_ROOT = path.join(RUN_DIR, 'project');
for (const dir of [RUN_DIR, SHOT_DIR, TEST_DIR, IPC_DIR, PROJECT_ROOT]) fs.mkdirSync(dir, { recursive: true });
const RUNNER_LOG = path.join(RUN_DIR, 'runner.log');
fs.writeFileSync(RUNNER_LOG, '');
const startedAt = new Date().toISOString();

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try { fs.appendFileSync(RUNNER_LOG, `${text}\n`); } catch { /* ignore */ }
}
function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/* ------------------------------------------------------------------ */
/* Build preflight (does not compete with a parent build by default)    */
/* ------------------------------------------------------------------ */
function newestMtime(files) {
  let newest = 0;
  for (const file of files) {
    try { newest = Math.max(newest, fs.statSync(file).mtimeMs); } catch { /* ignore */ }
  }
  return newest;
}
function walkFiles(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'out' || entry.name === '.verify') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.(mjs|js|vue|css|html|json)$/.test(entry.name)) out.push(full);
  }
  return out;
}
function buildInfo() {
  const outFiles = [
    path.join(REPO_ROOT, 'out', 'renderer', 'index.html'),
    path.join(REPO_ROOT, 'out', 'preload', 'index.cjs'),
    path.join(REPO_ROOT, 'out', 'main', 'index.mjs'),
  ];
  const sourceFiles = [...walkFiles(path.join(REPO_ROOT, 'src')), ...walkFiles(path.join(REPO_ROOT, 'electron')),
    path.join(REPO_ROOT, 'package.json'), path.join(REPO_ROOT, 'electron.vite.config.mjs')];
  const outMtime = newestMtime(outFiles);
  const srcMtime = newestMtime(sourceFiles);
  return {
    outFiles: outFiles.map((f) => ({ file: f, exists: fs.existsSync(f), mtime: fs.existsSync(f) ? fs.statSync(f).mtime.toISOString() : null })),
    outputMtime: outMtime ? new Date(outMtime).toISOString() : null,
    newestSourceMtime: srcMtime ? new Date(srcMtime).toISOString() : null,
    stale: !outMtime || (srcMtime > outMtime + 1000),
  };
}

function cleanEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  delete env.EVITE_DEV_SERVER_URL;
  return env;
}

if (DO_BUILD) {
  log('running npm build wrapper: node scripts/dev.mjs build');
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'dev.mjs'), 'build'], {
    cwd: REPO_ROOT, env: cleanEnv(), stdio: 'inherit',
  });
  if (r.status !== 0) {
    log(`build failed with exit ${r.status}`);
    writeJson(path.join(RUN_DIR, 'findings.json'), {
      runId: RUN_ID, startedAt, finishedAt: new Date().toISOString(), fatal: 'npm build failed',
      summary: { total: 0, passed: 0, failed: 1, skipped: 0 }, tests: [],
    });
    process.exit(r.status || 1);
  }
}
const build = buildInfo();
const missingOut = build.outFiles.some((f) => !f.exists);
if (missingOut) {
  log('built renderer/preload is missing. Run `npm run build` (or pass --build).');
  writeJson(path.join(RUN_DIR, 'findings.json'), {
    runId: RUN_ID, startedAt, finishedAt: new Date().toISOString(), fatal: 'out/ build missing', build,
    summary: { total: 0, passed: 0, failed: 1, skipped: 0 }, tests: [],
  });
  process.exit(2);
}
if (build.stale) {
  log('WARNING: out/ looks older than src/electron sources; the parent may still be building. Running against the current build.');
} else {
  log('built output looks current relative to sources.');
}

/* ------------------------------------------------------------------ */
/* File-based RPC client                                               */
/* ------------------------------------------------------------------ */
class RpcClient {
  constructor() {
    this.inFile = path.join(RUN_DIR, 'ipc', 'rpc-in.ndjson');
    this.outFile = path.join(RUN_DIR, 'ipc', 'rpc-out.ndjson');
    fs.writeFileSync(this.inFile, '');
    fs.writeFileSync(this.outFile, '');
    this.outOffset = 0;
    this.seq = 0;
    this.pending = new Map();
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
    this.fatal = null;
    this.child = null;
    this.timer = setInterval(() => this.poll(), 35);
  }

  async start() {
    const electronBin = require('electron');
    if (typeof electronBin !== 'string' || !fs.existsSync(electronBin)) {
      throw new Error(`cannot resolve Electron binary from node_modules (got ${String(electronBin)})`);
    }
    writeJson(path.join(RUN_DIR, 'initial.json'), {
      config: { root: PROJECT_ROOT, frontend: '', backend: '' },
      sessions: { sessions: [], activeId: null },
      layouts: {},
    });
    const env = cleanEnv();
    env.MAILUO_UI_RUN_DIR = RUN_DIR;
    env.MAILUO_UI_PROJECT_ROOT = PROJECT_ROOT;
    env.MAILUO_UI_REPO_ROOT = REPO_ROOT;
    this.child = spawn(electronBin, [FIXTURE_MAIN], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
    const errFile = path.join(RUN_DIR, 'electron-stderr.log');
    fs.writeFileSync(errFile, '');
    this.child.stdout?.on('data', (d) => fs.appendFileSync(path.join(RUN_DIR, 'electron-stdout.log'), d));
    this.child.stderr?.on('data', (d) => fs.appendFileSync(errFile, d));
    this.child.on('exit', (code, signal) => {
      log(`electron exited code=${code} signal=${signal}`);
      if (this.readyReject && !this.readyResolve?.done) {
        const rej = this.readyReject;
        this.readyReject = null;
        rej(new Error(`electron exited before ready (code=${code})`));
      }
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`electron exited before response (code=${code})`));
      }
      this.pending.clear();
    });
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      setTimeout(() => reject(new Error('fixture ready timeout (30s); see electron.log')), 30000).unref?.();
    });
    await this.readyPromise;
  }

  poll() {
    let text = '';
    try {
      const stat = fs.statSync(this.outFile);
      if (stat.size <= this.outOffset) return;
      const fd = fs.openSync(this.outFile, 'r');
      try {
        const buf = Buffer.alloc(stat.size - this.outOffset);
        const read = fs.readSync(fd, buf, 0, buf.length, this.outOffset);
        const chunk = buf.subarray(0, read).toString('utf8');
        const lastNl = chunk.lastIndexOf('\n');
        if (lastNl < 0) return;             // incomplete line: do not advance
        const complete = chunk.slice(0, lastNl + 1);
        this.outOffset += Buffer.byteLength(complete, 'utf8');
        text = complete;
      } finally { fs.closeSync(fd); }
    } catch { return; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === 'ready') {
        this.versions = msg.version;
        this.bounds = msg.bounds;
        this.readyResolve?.({ ...msg, done: true });
        this.readyResolve = null;
      } else if (msg.type === 'fatal') {
        this.fatal = msg.error;
        this.readyReject?.(new Error(`fixture fatal: ${msg.error}`));
        this.readyReject = null;
      } else if (msg.type === 'response') {
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.value);
        else entry.reject(new Error(msg.error || 'fixture command failed'));
      }
    }
  }

  call(cmd, args = {}, timeoutMs = 25000) {
    // 夹具卡住一次之后，后面的命令也不会有人应答：直接失败，别让每个用例都再等一遍超时。
    if (this.wedged) return Promise.reject(new Error(`fixture stopped responding (no reply to ${this.wedged.cmd})`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (!this.wedged) {
          this.wedged = { cmd, at: new Date().toISOString() };
          log(`fixture stopped responding to ${cmd}; stopping the run`);
          try { this.child?.kill(); } catch { /* ignore */ }
        }
        reject(new Error(`fixture RPC timeout: ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      fs.appendFileSync(this.inFile, `${JSON.stringify({ id, cmd, ...args })}\n`);
    });
  }

  async shutdown() {
    clearInterval(this.timer);
    try { await this.call('shutdown', {}, 3000); } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (!this.child || this.child.exitCode != null) return resolve();
      const timer = setTimeout(() => resolve(), 3500);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    if (this.child && this.child.exitCode == null) {
      try { this.child.kill(); } catch { /* ignore */ }
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* ignore */ }
      }
    }
    clearInterval(this.timer);
  }
}

/* ------------------------------------------------------------------ */
/* Assertions / polling                                                */
/* ------------------------------------------------------------------ */
class AssertionError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'AssertionError';
    this.details = details;
  }
}
function assert(cond, message, details) {
  if (!cond) throw new AssertionError(message, details);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Runner context                                                      */
/* ------------------------------------------------------------------ */
const rpc = new RpcClient();
const results = [];
let currentTest = null;

async function evalJs(code) {
  return rpc.call('eval', { code }, 15000);
}
async function waitFor(fn, label, timeoutMs = 9000, intervalMs = 90) {
  const start = Date.now();
  let last;
  let lastError;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { lastError = e; }
    await sleep(intervalMs);
  }
  throw new AssertionError(`timeout waiting for ${label}`, { last, lastError: lastError?.message });
}
async function click(selector, opts = {}) {
  const point = await rpc.call('click', { selector, text: opts.text || '', index: opts.index || 0, button: opts.button || 'left' });
  return point;
}
async function dblclick(selector, opts = {}) {
  return rpc.call('dblclick', { selector, text: opts.text || '', index: opts.index || 0 });
}
async function typeText(text) { return rpc.call('type', { text }); }
async function key(keyCode, modifiers = []) { return rpc.call('key', { keyCode, modifiers }); }
async function selectAll() { return rpc.call('select-all'); }
async function getState(callLimit = 600) { return rpc.call('state', { callLimit }); }
async function shot(name) {
  // 夹具窗口是隐藏的：偶尔在页面重载后还没有可捕获的画面（"display surface not available"），稍等再试。
  let info = null;
  let lastError = null;
  for (let attempt = 0; attempt < 4 && !info; attempt++) {
    try { info = await rpc.call('screenshot', { name }); } catch (e) { lastError = e; await sleep(350); }
  }
  if (!info) throw lastError;
  assert(info.nonEmpty, `screenshot appears empty: ${name}`, info);
  if (currentTest) currentTest.screenshots.push(info);
  return info;
}
async function readMockSessions() {
  const file = path.join(RUN_DIR, 'mock-state', 'sessions.json');
  for (let i = 0; i < 20; i++) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { await sleep(100); }
  }
  return { sessions: [], activeId: null };
}
async function waitPersisted(predicate, label, timeoutMs = 5000) {
  return waitFor(async () => {
    const data = await readMockSessions();
    return predicate(data) ? data : null;
  }, label, timeoutMs, 120);
}
async function shimConfirm() {
  return evalJs(`(() => {
    window.__uiConfirmCalls = window.__uiConfirmCalls || [];
    window.confirm = (msg) => { window.__uiConfirmCalls.push(String(msg)); return true; };
    return true;
  })()`);
}
async function waitRenderer() {
  await waitFor(async () => evalJs(`!!document.querySelector('.sidebar') && !!document.querySelector('.detail-header')`), 'renderer mounted');
}
async function waitTerminalReady(timeoutMs = 9000) {
  await waitFor(async () => {
    const text = await evalJs(`(document.querySelector('.td-status') || {}).textContent || ''`);
    return String(text).includes('已连接');
  }, 'mock terminal connected', timeoutMs);
}

/* ---------------- session seeding ---------------- */
const GUIDE_KEYS = ['goal', 'flow', 'exceptions', 'nonfunc'];
function emptyStages() {
  return {
    dbDesign: { data: null, confirmed: false, updatedAt: null },
    bizFlow: { data: null, confirmed: false, updatedAt: null },
    apiFlow: { data: null, confirmed: false, updatedAt: null },
    tasks: { data: null, confirmed: false, updatedAt: null },
    implement: { data: null, confirmed: false, updatedAt: null },
  };
}
// 仅迁移用例预置旧版四步数据。新需求从空白讨论开始，靠真实渲染层创建文档。
const LEGACY_GUIDE = { goal: '下单可用券', flow: '下单选券', exceptions: '无券不可用', nonfunc: '响应 1s 内' };
function draftFromText(values = {}) {
  return Object.fromEntries(GUIDE_KEYS.map((key) => {
    const lines = String(values[key] || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return [key, lines.length ? {
      version: 1,
      entries: lines.map((text, i) => ({ id: `e${i + 1}`, origin: 'me', confirmed: true, parts: [{ text }] })),
      proposals: {}, objections: [],
      log: [{ v: 1, at: '', text: '由你之前写下的回答整理而来' }],
    } : { version: 0, entries: [], proposals: {}, objections: [], log: [] }];
  }));
}
function makeSession(id, name, extra = {}) {
  return {
    id,
    isRequirement: true,
    name,
    notes: String(extra.notes || ''),
    projectRoot: PROJECT_ROOT,
    frontend: '',
    backend: '',
    claudeId: extra.claudeId || randomUUID(),
    claudeError: '',
    stage: extra.stage || 'discuss',
    stages: emptyStages(),
    ...(extra.guide ? { guide: extra.guide, draft: draftFromText(extra.guide) } : {}),
    status: 'idle',
    runningStage: null,
    runningRequestId: null,
  };
}
async function resetScenario(sessions, config = {}) {
  // 让上一用例的防抖持久化先落地，避免它的迟到 save 覆盖本次 reset 的初始状态。
  await sleep(350);
  const activeId = sessions[0]?.id ?? null;
  await rpc.call('reset', {
    config: { root: PROJECT_ROOT, frontend: '', backend: '', ...config },
    sessions: { sessions, activeId },
    layouts: {},
  });
  await waitRenderer();
  await shimConfirm();
  if (sessions.length) {
    const name = sessions[0].name;
    await waitFor(async () => {
      const title = String(await evalJs(`(document.querySelector('.req-card.active .req-name') || {}).textContent || ''`)).trim();
      return title === name;
    }, `reset to session ${name}`);
    if (sessions[0].stage === 'discuss') await waitVisible('discussion');
    if (config.root !== '') await waitTerminalReady();
  }
}

/* ---------------- interaction helpers ---------------- */
const byId = (name) => `[data-testid="${name}"]`;
const textOf = (selector) => `String((document.querySelector(${JSON.stringify(selector)}) || {}).textContent || '').trim()`;
const visible = (name) => evalJs(`!!document.querySelector(${json(byId(name))})?.getClientRects().length`);
const waitVisible = (name) => waitFor(() => visible(name), `${name} visible`);
const enabled = (name) => evalJs(`!!document.querySelector(${json(byId(name) + ':enabled')})?.getClientRects().length`);
const readText = (name) => evalJs(textOf(byId(name)));
const readValue = (name) => evalJs(`document.querySelector(${json(byId(name))})?.value`);
async function bodyText() {
  return String(await evalJs(`document.body.innerText || ''`));
}
async function fill(name, text) {
  await click(byId(name));
  await selectAll();
  await typeText(text);
  assert(await readValue(name) === text, `${name} did not receive the typed text`);
}
const STOP_BUTTON = '.stage-dock .btn-primary, .detail-header .btn-primary';
async function busyHasCancel() {
  return evalJs(`!!document.querySelector('.wf-step.running') && ${textOf(STOP_BUTTON)}.includes('取消')
    && !document.querySelector('${STOP_BUTTON}').disabled`);
}
async function clickBusyCancel() {
  await click(STOP_BUTTON, { text: '取消' });
  await waitFor(() => evalJs(`!document.querySelector('.wf-step.running')`), 'cancel clears running stage');
  await waitTerminalReady();
}
async function pendingRequests(kind) {
  const state = await getState();
  return state.pending.filter((p) => !p.done && (!kind || p.kind === kind));
}
async function waitNewPending(kind, countBefore, timeoutMs = 7000) {
  return waitFor(async () => {
    const list = await pendingRequests(kind);
    return list.length > countBefore ? list[list.length - 1] : null;
  }, `new ${kind} request`, timeoutMs, 90);
}
function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}
const json = (value) => JSON.stringify(value);
async function completeDiscussion(request, text) {
  return rpc.call('complete', {
    kind: 'discussion', requestId: request?.requestId, text, ok: true,
  });
}
/** 模型或终端失败：按 ok:false 回给渲染进程。 */
async function failDiscussion(request, error) {
  return rpc.call('complete', {
    kind: 'discussion', requestId: request?.requestId, ok: false, error,
  });
}
async function completeAnalysis(request, data) {
  return rpc.call('complete', {
    kind: 'analysis', requestId: request?.requestId, stage: request?.stage, data, ok: true,
  });
}

/* ---------------- v1.3 需求讨论与实时文档 ---------------- */
const LIMIT = {
  key: 'order.coupon.limit', question: '单笔订单最多用几张券？', why: '影响优惠计算的复杂度',
  options: [
    { label: '3 张', desc: '计算最快', suggested: true },
    { label: '5 张', desc: '可选范围更大' },
  ],
};
const COUPON_DOC = '# 优惠券叠加\n\n下单时可叠加使用优惠券。';
const QUESTION_REPLY = { message: '已整理叠加规则。', document: COUPON_DOC, decisions: [], question: LIMIT };
function reply(document, message = '已更新需求文档。', decisions = []) {
  return { message, document, decisions, question: null };
}
function limitReply(answer) {
  return reply(`${COUPON_DOC}\n\n每笔订单最多使用 ${answer}券。`, `已记录上限为 ${answer}。`, [
    { key: LIMIT.key, question: LIMIT.question, answer, status: 'confirmed' },
  ]);
}
async function waitDiscussion(predicate, label) {
  const saved = await waitPersisted(({ sessions, activeId }) => {
    const d = sessions.find(s => s.id === activeId)?.discussion;
    return d && predicate(d);
  }, label);
  return saved.sessions.find(s => s.id === saved.activeId).discussion;
}
async function waitDiscussionRequest(...expected) {
  const req = await waitNewPending('inject', 0);
  const prompt = String(req.payload?.text || '');
  assert(prompt.includes('【需求讨论】') && expected.every(text => prompt.includes(text)),
    'discussion prompt is missing its marker or user context', { expected, prompt });
  await waitFor(busyHasCancel, 'pending discussion offers cancellation');
  return req;
}
async function sendDiscussion(text) {
  await fill('discuss-input', text);
  await click(byId('discuss-send'));
  return waitDiscussionRequest(text);
}
async function waitDocument(document) {
  // 预览可能将 Markdown 标题渲染为 h1，完整原文另在持久化快照中比较。
  const lines = document.split('\n').map(line => line.replace(/^#+\s+/, '').trim()).filter(Boolean);
  await waitFor(async () => {
    const preview = await readText('doc-read');
    return lines.every(line => preview.includes(line));
  }, `document preview: ${lines[0]}`);
}
async function finishTurn(req, result) {
  await completeDiscussion(req, json(result));
  await waitTerminalReady();
  await waitDocument(result.document);
  const saved = await waitDiscussion(d => d.document === result.document && d.messages.at(-1)?.role === 'assistant'
    && d.messages.at(-1).text === result.message, 'assistant message and document saved');
  assert((await readText('discussion')).includes(result.message), 'assistant message missing from discussion', result);
  return saved;
}
async function startQuestion() {
  const saved = await finishTurn(await sendDiscussion('允许下单时叠加优惠券'), QUESTION_REPLY);
  await waitVisible('decision-card');
  return saved;
}
async function readGates() {
  return evalJs(`(() => {
    const [discussion, db] = document.querySelectorAll('.wf-step');
    const confirm = document.querySelector('${byId('doc-confirm')}');
    return {
      pill: discussion.querySelector('.wf-count')?.textContent.trim(),
      confirmed: discussion.classList.contains('done'),
      canConfirm: !!confirm?.getClientRects().length && !confirm.disabled,
      dbDisabled: db.disabled,
    };
  })()`);
}
async function confirmDocument() {
  await waitFor(() => enabled('doc-confirm'), 'document can be confirmed');
  await click(byId('doc-confirm'));
  await waitDiscussion(d => d.confirmed, 'document confirmation persisted');
  await waitFor(async () => !(await readGates()).dbDisabled, 'confirmed document unlocks database design');
}
async function openEmptyDbDesign() {
  await waitFor(async () => !(await readGates()).dbDisabled, 'database design tab unlocked');
  if (!await evalJs(`!!document.querySelector('.tab-db')`)) await click('.wf-step', { text: '数据库表设计' });
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-empty .btn-primary:enabled')`), 'database design ready for generation');
}
async function switchTo(session) {
  await click('.req-card', { text: session.name });
  await waitFor(() => evalJs(`${textOf('.req-card.active .req-name')} === ${json(session.name)}`), `switch to ${session.name}`);
  await waitTerminalReady();
  assert((await getState()).terminal?.sessionId === session.claudeId, 'terminal did not follow the active requirement');
}
async function reloadRenderer() {
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitTerminalReady();
}

/* ------------------------------------------------------------------ */
/* Test harness                                                        */
/* ------------------------------------------------------------------ */
function testNameMatches(name) {
  return !ONLY.length || ONLY.some((needle) => name.includes(needle));
}
function slugify(name) {
  return name.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}
function writeFindings(final = false) {
  const summary = {
    total: results.length,
    passed: results.filter((r) => r.status === 'pass').length,
    failed: results.filter((r) => r.status === 'fail').length,
    skipped: results.filter((r) => r.status === 'skip').length,
  };
  const findings = {
    runId: RUN_ID,
    startedAt,
    finishedAt: final ? new Date().toISOString() : null,
    repoRoot: REPO_ROOT,
    mode: 'baseline',
    artifacts: {
      runnerLog: RUNNER_LOG,
      electronLog: path.join(RUN_DIR, 'electron.log'),
      screenshots: SHOT_DIR,
      tests: TEST_DIR,
    },
    build,
    versions: rpc.versions || null,
    summary,
    tests: results,
  };
  writeJson(path.join(RUN_DIR, 'findings.json'), findings);
  return findings;
}

async function runTest(name, fn) {
  if (!testNameMatches(name)) {
    results.push({ name, status: 'skip', reason: 'filtered by --only', screenshots: [] });
    return;
  }
  const record = {
    name, status: 'running', startedAt: new Date().toISOString(),
    durationMs: 0, error: null, details: null, screenshots: [], notes: [],
  };
  currentTest = record;
  const t0 = Date.now();
  log(`TEST start: ${name}`);
  try {
    await fn(record);
    record.status = 'pass';
    log(`TEST pass: ${name} (${Date.now() - t0}ms)`);
  } catch (e) {
    record.status = 'fail';
    record.error = e?.message || String(e);
    record.details = e?.details || null;
    log(`TEST FAIL: ${name} -> ${record.error}`);
    try { record.screenshots.push(await shot(`fail-${slugify(name)}`)); } catch (shotErr) {
      record.details = { ...(record.details || {}), screenshotError: shotErr.message };
    }
    try {
      const state = await getState(300);
      writeJson(path.join(TEST_DIR, `${slugify(name)}.json`), { name, error: record.error, details: record.details, state });
    } catch { /* ignore */ }
  } finally {
    record.durationMs = Date.now() - t0;
    record.finishedAt = new Date().toISOString();
    currentTest = null;
    results.push(record);
    writeFindings(false);
  }
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

async function testBootTerminalAndLayout(record) {
  await resetScenario([makeSession(1, '启动检查')]);
  const state = await getState();
  const startCalls = state.calls.filter((c) => c.channel === 'terminal:start');
  assert(startCalls.length >= 1, 'terminal:start was not invoked for the active requirement', { startCalls });
  assert(isUuid(startCalls[0].payload.sessionId), 'terminal:start did not carry the requirement claudeId', startCalls[0]);
  await waitTerminalReady();

  // 终端默认折叠：不占用底部空间，不会自动展开抢占讨论区。
  const boot = await evalJs(`(() => {
    const el = document.querySelector('.terminal-drawer');
    const r = el.getBoundingClientRect();
    return { collapsed: el.classList.contains('collapsed'), height: Math.round(r.height) };
  })()`);
  assert(boot.collapsed && boot.height === 0, 'terminal drawer must start collapsed', boot);
  await shot('01a-terminal-collapsed');
  await click('.terminal-toggle');
  // 终端抽屉展开动画 420ms：等高度稳定在 300px 再量布局。
  await waitFor(async () => evalJs(`(() => {
    const el = document.querySelector('.terminal-drawer');
    if (!el) return null;
    const h = el.getBoundingClientRect().height;
    return Math.abs(h - 300) < 2 ? { h } : null;
  })()`), 'terminal drawer expands to 300px', 4000);

  const layout = await evalJs(`(() => {
    const rect = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    return {
      sidebar: rect('.sidebar'), detail: rect('.detail-panel'), drawer: rect('.terminal-drawer'),
      stack: rect('.main-stack'), xterm: rect('.xterm-screen'), app: rect('.app-shell'),
      input: rect('${byId('discuss-input')}'), confirm: rect('${byId('doc-confirm')}')
    };
  })()`);
  assert(layout.xterm && layout.xterm.width > 200 && layout.xterm.height > 40, 'xterm screen has no usable size', layout);
  assert(Math.abs(layout.sidebar.width - 232) < 3, 'sidebar width should be 232px', layout.sidebar);
  // 抽屉锚定主工作区底部。讨论双栏在上方留出空间，输入框和确认按钮仍可操作。
  assert(Math.abs(layout.drawer.bottom - layout.stack.bottom) <= 1 && Math.abs(layout.stack.bottom - layout.drawer.top - 300) < 3,
    'the expanded terminal must occupy the bottom 300px of the main stack', layout);
  assert(layout.input?.height > 0 && layout.confirm?.height > 0 && Math.max(layout.input.bottom, layout.confirm.bottom) <= layout.drawer.top + 1,
    'the expanded terminal must not cover the discussion composer or document confirmation', layout);
  assert(Math.abs(layout.drawer.height - 300) < 3, 'terminal drawer should start at 300px', layout.drawer);
  record.notes.push(`boot layout ${JSON.stringify({ sidebar: layout.sidebar, drawer: layout.drawer, xterm: layout.xterm })}`);
  await shot('01-boot');

  // terminal data already proved alive; now simulate exit and restart via UI
  const beforeRestart = (await getState()).calls.filter((c) => c.channel === 'terminal:start').length;
  await rpc.call('event', { event: { type: 'exit', exitCode: 0 } });
  await waitFor(async () => {
    const overlay = await evalJs(`(document.querySelector('.ct-overlay') || {}).innerText || ''`);
    const status = await evalJs(`(document.querySelector('.td-status') || {}).textContent || ''`);
    return overlay.includes('会话已结束') && status.includes('未连接') ? { overlay, status } : null;
  }, 'terminal exit overlay');
  await click('.ct-overlay button', { text: '重新打开' });
  await waitFor(async () => {
    const state2 = await getState();
    return state2.calls.filter((c) => c.channel === 'terminal:start').length > beforeRestart;
  }, 'terminal restart call');
  await waitTerminalReady();
  await shot('02-terminal-restarted');
}

async function testFreeChatContinuity() {
  const first = { ...makeSession(2, '会话一'), freeChat: true, isRequirement: false };
  const second = { ...makeSession(3, '会话二'), freeChat: true, isRequirement: false };
  await resetScenario([makeSession(1, '需求'), first, second]);
  const toggle = 'section[aria-label="自由会话"] .groups-title';
  if (await evalJs(`document.querySelector('${toggle}').ariaExpanded === 'false'`)) {
    await click(toggle);
    await waitFor(() => evalJs(`getComputedStyle(document.querySelector('section[aria-label="自由会话"] .sidebar-fold')).opacity === '1'`), 'show free chats');
  }
  const select = async chat => {
    await click('.req-card', { text: chat.name });
    await waitFor(() => evalJs(`!!document.querySelector('[data-chat-id="${chat.id}"]')?.offsetWidth`), `show ${chat.name}`);
  };
  const send = (chat, chunk) => rpc.call('event', { event: { type: 'data', sessionId: chat.claudeId, chunk } });
  const screen = chat => evalJs(`${textOf(`[data-chat-id="${chat.id}"] .xterm-rows`)}`);
  await select(first);
  await send(first, 'FIRST-START');
  await waitFor(async () => (await screen(first)).includes('FIRST-START'), 'first chat running');
  await select(second);
  await send(first, 'FIRST-FINISH');
  await send(second, 'SECOND-ONLY');
  await waitFor(async () => (await screen(second)).includes('SECOND-ONLY'), 'second chat running');
  assert(!(await screen(second)).includes('FIRST-'), 'background output leaked to second chat');
  await select(first);
  await waitFor(async () => (await screen(first)).includes('FIRST-FINISH'), 'background output retained');
  const text = await screen(first);
  assert(text.includes('FIRST-START') && !text.includes('SECOND-ONLY'), 'first terminal history preserved');
  const starts = (await getState()).calls.filter(c => c.channel === 'terminal:start' && c.payload.freeChat);
  assert(starts.length === 2 && starts[0].payload.sessionId === first.claudeId && starts[1].payload.sessionId === second.claudeId, 'returning to a chat must reuse its terminal', starts);
}

async function testSchedule() {
  await resetScenario([], { root: '' });
  const open = async () => {
    await click(byId('schedule-open'));
    await waitVisible('schedule-version');
  };
  const pick = async (selector, value) => {
    await click(selector);
    const option = `.app-select-option[data-value="${value}"]`;
    await waitFor(() => evalJs(`!!document.querySelector('${option}')`), 'schedule option');
    await click(option);
  };
  const save = async () => {
    await click(byId('schedule-save'));
    await waitFor(() => evalJs(`!document.querySelector('.sc-drawer')`), 'save schedule');
  };
  await click(byId('schedule-open'));
  await waitVisible('schedule-config');
  await click(byId('schedule-config'));
  await click('#cfg-root');
  await typeText(PROJECT_ROOT);
  await click('.modal-footer .btn-primary');
  await waitVisible('schedule-empty-add');
  const waitDrawer = async () => {
    await waitVisible('schedule-name');
    await waitFor(() => evalJs(`(() => { const el = document.querySelector('.sc-drawer'); return !!el && el.getBoundingClientRect().right <= window.innerWidth + 1; })()`), 'schedule drawer settled');
  };
  const cancelTask = async () => {
    await key('Escape');
    await waitFor(() => evalJs(`!document.querySelector('.sc-drawer')`), 'cancel task');
  };
  await click(byId('schedule-create'));
  await waitDrawer();
  assert(await readValue('schedule-name') === '', 'toolbar opens a blank task');
  await cancelTask();
  await pick(byId('schedule-version'), 'new');
  await waitDrawer();
  await fill('schedule-name', '1.4.3');
  await save();
  await waitVisible('schedule-add');
  for (const name of ['整理客户反馈', '准备发布说明', '核对操作手册']) {
    await click(byId('schedule-add'));
    await waitDrawer();
    await fill('schedule-name', name);
    if (name === '准备发布说明') {
      await fill('schedule-assignee', '林晓');
      await evalJs(`(async () => {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#eee5d7'; ctx.fillRect(0, 0, 300, 150);
        ctx.fillStyle = '#b45233'; ctx.font = 'bold 24px sans-serif'; ctx.fillText('发布清单', 24, 48);
        ctx.fillRect(24, 78, 250, 6); ctx.fillRect(24, 104, 160, 6);
        const png = await new Promise(resolve => canvas.toBlob(resolve));
        const transfer = new DataTransfer();
        transfer.items.add(new File([png], '清单.png', { type: 'image/png' }));
        const input = document.querySelector('[data-testid="schedule-image-input"]');
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitVisible('schedule-image-thumb');
    }
    await evalJs(`(() => {
      const input = document.querySelector('[data-testid="schedule-end"]');
      input.valueAsNumber += 2 * 86400000;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await save();
  }
  assert(await evalJs(`document.querySelector('.sc-edit small').textContent === 'T1'`), 'version should not consume a task number');
  await click('.sc-tools button[title="下一个周期"]');
  await waitFor(() => evalJs(`!!document.querySelector('.sc-jump button')`), 'jump to earlier tasks');
  await click('.sc-jump button');
  await click('.sc-tools .btn-secondary');
  await pick('.sc-status', 'done');
  await waitFor(() => evalJs(`document.querySelector('.sc-release').innerText.includes('1 / 3')`), 'status and version count');
  await pick('.sc-task:nth-of-type(3) .sc-status', 'doing');
  await waitFor(() => evalJs(`!!document.querySelector('.sc-task.doing')`), 'status changed');
  await rpc.call('drag', { selector: '.sc-grip', dx: 0, dy: 108, steps: 10 });
  const sorted = () => evalJs(`[...document.querySelectorAll('.sc-task')].map(el => el.dataset.task).join(',') === '2,3,1'`);
  await waitFor(sorted, 'drag first task below third task');
  const task = '[data-task="2"]';
  const bar = `${task} .sc-bar`;
  const progress = `${task} ${byId('schedule-progress')}`;
  const dates = () => evalJs(`(() => {const {start,end}=document.querySelector('${bar}').dataset;return [Date.parse(start),Date.parse(end)]})()`);
  const [start, end] = await dates();
  const day = 86400000;
  const width = await evalJs(`document.querySelector('.sc-calendar .sc-day').getBoundingClientRect().width`);
  const drag = async (edge, delta, a, b, cancel = false) => {
    await rpc.call('drag', { selector: bar + (edge ? ` [data-edge="${edge}"]` : ''), dx: width * delta, cancel });
    await waitFor(async () => {
      const [left, right] = await dates();
      return left === start + a * day && right === end + b * day;
    }, `drag ${edge || 'bar'} by ${delta} days`, 2000);
    assert(await evalJs(`!document.querySelector('.sc-drawer,.sc-date-tip')`), 'drag should not open editor or leave a tooltip');
  };
  await drag('', 1, 1, 1);
  await drag('start', -1, 0, 1);
  await drag('end', 1, 0, 2);
  await drag('', -1, 0, 2, true);
  await click(progress);
  await waitFor(() => evalJs(`!!document.querySelector('form:popover-open')`), 'progress popover');
  await click('form:popover-open .presets button', { text: '75%' });
  await shot('schedule-progress');
  await click(`form:popover-open ${byId('schedule-progress-save')}`);
  await waitFor(() => evalJs(`${textOf(progress)} === '75%'`), 'save inline progress');
  await click(byId('schedule-manage'));
  await waitVisible('schedule-archive');
  await fill('schedule-name', '春节版');
  await evalJs(`(() => {const input=document.querySelector('#sc-dialog-title').closest('form').querySelector('input[type=date]');input.valueAsNumber=${start};input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await shot('schedule-version-edit');
  await save();
  await waitFor(() => evalJs(`document.querySelector('.sc-release').textContent.includes('春节版') && !!document.querySelector('.sc-risk')`), 'version rename and impact');
  await click(byId('schedule-manage'));
  await click(byId('schedule-archive'));
  await waitFor(() => evalJs(`!document.querySelector('.sc-task,.sc-drawer')`), 'archive hides tasks');
  await pick(byId('schedule-version'), '1');
  await waitFor(() => evalJs(`!!document.querySelector('.sc-task') && !document.querySelector('.sc-add')`), 'inspect archived tasks');
  await click(byId('schedule-manage'));
  await click(byId('schedule-archive'));
  await waitVisible('schedule-add');
  assert(await evalJs(`document.querySelectorAll('.sc-day.rest').length >= 2 && [...document.querySelectorAll('.sc-day.rest small')].every(el => el.textContent === '休') && document.querySelector('.sc-legend time').textContent.includes('北京时间')`), 'rest badges and Beijing date');
  await shot('schedule-board');
  await rpc.call('resize-window', { width: 980, height: 720 });
  await shot('schedule-compact');
  await rpc.call('resize-window', { width: 1280, height: 860 });
  await click('.sc-fold');
  await waitFor(() => evalJs(`!document.querySelector('.sc-task')`), 'collapse version');
  await click('.sc-fold');
  await waitFor(sorted, 'expand preserves order');
  const dayButton = '.sc-calendar .sc-day:nth-child(4)';
  const chosenDay = await evalJs(`document.querySelector('${dayButton}').dataset.day`);
  await click(dayButton);
  await waitDrawer();
  assert(await readValue('schedule-start') === chosenDay && await readValue('schedule-end') === chosenDay, 'calendar prefills both dates');
  assert(await readValue('schedule-target') === '1', 'calendar keeps selected version');
  await cancelTask();
  await click(byId('schedule-export'));
  await waitVisible('schedule-export-csv');
  await shot('schedule-export');
  await click(byId('schedule-export-csv'));
  await waitFor(async () => (await getState()).calls.some(c => c.channel === 'dbd:export' && String(c.payload.name).endsWith('.csv')), 'export CSV IPC');
  await click(byId('schedule-export'));
  await waitVisible('schedule-export-md');
  await click(byId('schedule-export-md'));
  await waitFor(async () => (await getState()).calls.some(c => c.channel === 'dbd:export' && String(c.payload.name).endsWith('.md')), 'export MD IPC');
  await click(byId('schedule-export'));
  await waitVisible('schedule-export-json');
  await click(byId('schedule-export-json'));
  await waitFor(async () => (await getState()).calls.some(c => c.channel === 'dbd:export' && String(c.payload.name).endsWith('.json')), 'export JSON IPC');
  const exports = (await getState()).calls.filter(c => c.channel === 'dbd:export');
  const csvCall = exports.find(c => String(c.payload.name).endsWith('.csv'));
  assert(csvCall.payload.content.startsWith('\uFEFF') && csvCall.payload.content.includes('春节版') && csvCall.payload.content.includes('准备发布说明'), 'CSV export payload valid', csvCall.payload);
  const mdCall = exports.find(c => String(c.payload.name).endsWith('.md'));
  assert(mdCall.payload.content.includes('## 春节版') && mdCall.payload.content.includes('75%'), 'Markdown export payload valid', mdCall.payload);
  const jsonCall = exports.find(c => String(c.payload.name).endsWith('.json'));
  assert(JSON.parse(jsonCall.payload.content).tasks.length === 3, 'JSON export payload valid', jsonCall.payload);
  await rpc.call('reload');
  await waitRenderer();
  await shimConfirm();
  await open();
  assert(await evalJs(`document.querySelectorAll('.sc-task').length === 3 && !!document.querySelector('.sc-task.done')`), 'schedule persisted after reload');
  assert(await sorted(), 'manual order survived reload');
  assert((await dates())[1] === end + 2 * day && await evalJs(`${textOf(progress)} === '75%'`), 'date and progress persisted');
  assert(await evalJs(`document.querySelector('${task} .sc-assignee').textContent.trim().startsWith('林晓')`), 'assignee persists after reload');
  const person = byId('schedule-person');
  await pick(person, 'unassigned');
  await waitFor(() => evalJs(`document.querySelectorAll('.sc-task').length === 2 && !document.querySelector('${task}')`), 'only unassigned tasks');
  await pick(person, '');
  await waitFor(sorted, 'all people restores manual order');
  await pick(person, 'person:林晓');
  await waitFor(() => evalJs(`document.querySelectorAll('.sc-task').length === 1 && !!document.querySelector('${task}') && document.querySelector('.sc-tabs > button span').textContent === '1'`), 'person filters rows and counts');
  await shot('schedule-person');
  await click(byId('schedule-create'));
  await waitDrawer();
  assert(await readValue('schedule-assignee') === '林晓', 'new task inherits person filter');
  await cancelTask();
  await click('.sc-tabs input');
  await typeText('发布说明');
  await waitFor(() => evalJs(`document.querySelectorAll('.sc-task').length === 1 && !!document.querySelector('${task}')`), 'search by assignee');
  await click(`${task} .sc-edit`);
  await waitDrawer();
  assert(await readValue('schedule-assignee') === '林晓', 'edit shows assignee');
  await waitFor(() => evalJs(`document.querySelector('[data-testid="schedule-image-thumb"] img')?.naturalWidth === 300`), 'attachment reloads from project');
  await click(byId('schedule-image-thumb'));
  await waitVisible('schedule-image-preview');
  await shot('schedule-image-preview');
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="schedule-image-preview"]') && !!document.querySelector('.sc-drawer')`), 'Escape only closes image preview');
  // 在编辑草稿中用真实 PNG 测试粘贴和拖放，再取消，避免影响后续已有附件断言。
  for (const [index, method] of ['paste', 'body', 'button', 'drop'].entries()) {
    await evalJs(`(async () => {
      const thumb = document.querySelector('[data-testid="schedule-image-thumb"] img');
      const canvas = document.createElement('canvas');
      canvas.getContext('2d').drawImage(thumb, 0, 0);
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], '${method}.png', { type: 'image/png' }));
      if ('${method}' === 'button') {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          read: async () => [new ClipboardItem({ 'image/png': blob })],
        } });
      } else if ('${method}' !== 'drop') {
        const target = '${method}' === 'body' ? document.body : document.querySelector('.sc-drawer textarea');
        target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: transfer }));
      } else {
        document.querySelector('.sc-drawer .images').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
      }
    })()`);
    if (method === 'button') {
      await click(byId('schedule-image-paste'));
      await evalJs('delete navigator.clipboard');
    }
    await waitFor(() => evalJs(`document.querySelectorAll('[data-testid="schedule-image-thumb"]').length === ${index + 2}`), `${method} image into draft`);
  }
  await cancelTask();
  await click(`${task} .sc-edit`);
  await waitDrawer();
  await waitVisible('schedule-image-thumb');
  assert(await evalJs(`document.querySelectorAll('[data-testid="schedule-image-thumb"]').length === 1`), 'discard unsaved additions');
  await fill('schedule-assignee', '周宁');
  await fill('schedule-name', '演示准备');
  await shot('schedule-edit');
  await pick(byId('schedule-target'), '0');
  await save();
  await pick(byId('schedule-version'), '0');
  await waitFor(() => evalJs(`document.querySelectorAll('.sc-task').length === 1 && document.querySelector('.sc-edit').innerText.includes('演示准备')`), 'moved task');
  assert(await evalJs(`document.querySelector('.sc-assignee').textContent.trim().startsWith('周宁')`), 'changed assignee stays with moved task');
  await click('.sc-edit');
  await waitDrawer();
  await waitVisible('schedule-image-thumb');
  await click(byId('schedule-image-remove'));
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="schedule-image-thumb"]')`), 'remove image from draft');
  await cancelTask();
  await click('.sc-edit');
  await waitDrawer();
  await waitVisible('schedule-image-thumb');
  await click(byId('schedule-image-remove'));
  await save();
  assert(await evalJs(`!document.querySelector('.sc-image-count')`), 'saved removal clears attachment count');
  await click('.sc-edit');
  await waitDrawer();
  await waitVisible('schedule-delete');
  await evalJs('window.__useConfirmDialog = true');
  await click(byId('schedule-delete'));
  await waitVisible('confirm-dialog');
  await shot('confirm-dialog');
  await click(byId('confirm-ok'));
  await evalJs('window.__useConfirmDialog = false');
  await waitFor(() => evalJs(`!document.querySelector('.sc-task') && !document.querySelector('.sc-drawer')`), 'deleted task');
  await pick(byId('schedule-version'), '1');
  await click(byId('schedule-manage'));
  await waitVisible('schedule-version-delete');
  await click(byId('schedule-version-delete'));
  await waitFor(() => evalJs(`!document.querySelector('.sc-drawer') && document.querySelectorAll('.sc-task').length === 2 && document.querySelector('.sc-release').textContent.includes('未分配')`), 'delete version keeps tasks');
  // AI 导入：先测「解析预览 -> 确认导入」自动新建版本与任务，再测「AI 一键导入」自动匹配已有版本。
  const setAiInput = async (text) => evalJs(`(() => {
    const el = document.querySelector('[data-testid="schedule-ai-input"]');
    el.value = ${json(text)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click(byId('schedule-ai-open'));
  await waitVisible('schedule-ai-input');
  await setAiInput('版本：v2.0 交付 2027-01-15\n1. 支付回调联调 3天 (进行中 60%)\n2. 灰度发布验证 2天');
  await shot('schedule-ai-input');
  await click(byId('schedule-ai-preview-btn'));
  await waitVisible('schedule-ai-preview');
  await waitFor(() => evalJs(`document.querySelectorAll('[data-testid="schedule-ai-task"]').length === 2`), 'ai preview tasks');
  await shot('schedule-ai-preview');
  await click(byId('schedule-ai-confirm-btn'));
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="schedule-ai-drawer"]') && document.querySelector('.sc-release').textContent.includes('v2.0') && document.querySelectorAll('.sc-task').length === 2`), 'ai preview import committed');
  await click(byId('schedule-ai-open'));
  await waitVisible('schedule-ai-input');
  await setAiInput('[v2.0] 补充压测验收 2天 (已完成)');
  await click(byId('schedule-ai-direct-btn'));
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="schedule-ai-drawer"]') && document.querySelector('.sc-release').textContent.includes('v2.0') && document.querySelectorAll('.sc-task').length === 3 && !!document.querySelector('.sc-task.done')`), 'ai direct import matched existing version');
  await shot('schedule-ai-imported');
  assert((await getState()).calls.filter(c => c.channel === 'schedule:ai-import').length === 2, 'schedule:ai-import IPC called twice');
  assert(await evalJs(`parseFloat(getComputedStyle(document.querySelector('.sc-tabs-indicator')).width) > 20`), 'sliding tab indicator measured');
  // 全部时间线 + 自动分组排序验证：先新增一个跨多周任务，再切到全部时间 / 按状态分组 / 按进度排序。
  await click(byId('schedule-add'));
  await waitVisible('schedule-name');
  await fill('schedule-name', '远期上线回归及生产环境数据迁移验收');
  await evalJs(`(() => {
    const startInput = document.querySelector('[data-testid="schedule-start"]');
    const endInput = document.querySelector('[data-testid="schedule-end"]');
    startInput.valueAsNumber += 21 * 86400000;
    endInput.valueAsNumber = startInput.valueAsNumber + 3 * 86400000;
    startInput.dispatchEvent(new Event('input', { bubbles: true }));
    endInput.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await save();
  await pick(byId('schedule-span'), 'all');
  await waitFor(() => evalJs(`document.querySelector('.sc-sheet')?.classList.contains('is-all') && document.querySelectorAll('.sc-calendar .sc-day').length > 21`), 'all-timeline span active');
  await waitFor(() => evalJs(`document.querySelectorAll('.sc-task').length === 4`), 'all tasks across weeks visible together');
  await shot('schedule-all-timeline');
  await pick(byId('schedule-group'), 'status');
  await waitFor(() => evalJs(`document.querySelectorAll('.sc-release-name.has-dot').length >= 2 && document.querySelector('.sc-grip').disabled`), 'status auto-grouping active and drag disabled');
  await shot('schedule-group-status');
  await pick(byId('schedule-group'), 'week');
  await waitFor(() => evalJs(`document.querySelectorAll('section').length >= 2 && document.querySelector('.sc-release').textContent.includes('按周自动分组')`), 'week auto-grouping active');
  await click(byId('schedule-add'));
  await waitDrawer();
  assert(await readValue('schedule-target') !== '0', 'week creation keeps the version');
  await cancelTask();
  await pick(byId('schedule-group'), 'version');
  await pick(byId('schedule-sort'), 'name-asc');
  await waitFor(() => evalJs(`document.querySelector('.sc-grip').disabled`), 'auto-sort disables manual grip');
  const sortedNames = await evalJs(`[...document.querySelectorAll('.sc-task .sc-edit span')].map(el => el.textContent.trim())`);
  const expectedNames = [...sortedNames].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  assert(sortedNames.join('|') === expectedNames.join('|'), 'tasks sorted by name-asc', { sortedNames, expectedNames });
  await pick(byId('schedule-sort'), 'manual');
  // 直接验证长任务名的可见宽度，进度和时间线之间不再提供列宽手柄。
  const divider = byId('schedule-name-resizer');
  const nameWidth = () => evalJs(`document.querySelector('.sc-task:last-child .sc-edit span').clientWidth`);
  const before = await nameWidth();
  assert(await evalJs(`document.querySelectorAll('.sc-calendar [role=separator]').length === 1 && !document.querySelector('.sc-col-resizer')`), 'only task name has a resize handle');
  await evalJs(`(() => {
    const guide = document.querySelector('.sc-resize-guide');
    window.__guidePositions = [];
    const observer = new MutationObserver(() => window.__guidePositions.push(guide.style.transform));
    observer.observe(guide, { attributes: true, attributeFilter: ['style'] });
    window.addEventListener('pointerup', () => observer.disconnect(), { once: true, capture: true });
  })()`);
  await rpc.call('drag', { selector: divider, dx: 180, steps: 12 });
  assert(await evalJs(`new Set(window.__guidePositions).size >= 2`), 'guide moves before release');
  assert(Math.abs(await nameWidth() - before - 180) <= 1, 'long task name grows by the drag distance');
  assert(await evalJs(`(() => {
    const header = document.querySelector('.sc-h-status').getBoundingClientRect();
    return [...document.querySelectorAll('.sc-task .sc-status')].every(el => Math.abs(el.getBoundingClientRect().left - header.left) < 1);
  })()`), 'status stays aligned after resizing');
  await shot('schedule-col-resized');
  await rpc.call('drag', { selector: '.sc-task .sc-name-resizer.is-row', dx: -150, steps: 6 });
  assert(Math.abs(await nameWidth() - before - 30) <= 1, 'row divider shrinks task name');
  const saved = await evalJs(`localStorage.getItem('mailuo:schedule:leftWidth')`);
  await rpc.call('drag', { selector: divider, dx: 90, cancel: true });
  assert(saved && await evalJs(`!document.querySelector('[data-resizing]') && localStorage.getItem('mailuo:schedule:leftWidth') === ${json(saved)}`)
    && Math.abs(await nameWidth() - before - 30) <= 1, 'Escape restores width without saving the preview');
  await dblclick(divider);
  assert(await nameWidth() === before, 'double click resets task name width');
  await click(divider);
  assert(await evalJs(`localStorage.getItem('mailuo:schedule:leftWidth') === null`), 'click without drag keeps automatic width');
  await pick(byId('schedule-span'), '14');
  await waitFor(() => evalJs(`!document.querySelector('.sc-sheet')?.classList.contains('is-all')`), 'return to biweekly view');
  await click(byId('open-palette'));
  await waitVisible('command-palette');
  await shot('command-palette');
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="command-palette"]')`), 'command palette closes on Escape');
  await click('.user-info-btn');
  await waitFor(() => evalJs(`document.querySelector('#env-status-pop')?.matches(':popover-open')`), 'env popover opens');
  await shot('env-popover');
  await key('Escape');
  assert(!(await getState()).calls.some(c => c.channel === 'terminal:start'), 'standalone schedule started a terminal');
  await click(byId('schedule-open'));
}

async function testRequirementGroups() {
  await resetScenario([makeSession(1, '用户管理')]);
  await click('.add-folder');
  await waitFor(() => evalJs(`!!document.querySelector('.modal-create input')`), 'group dialog');
  await typeText('系统管理');
  await key('Enter');
  const saved = await waitPersisted(data => data.requirementGroups?.length === 1, 'save empty folder');
  const id = saved.requirementGroups[0].id;
  await reloadRenderer();
  await click('.folder-toggle');
  await click('.folder-add');
  await waitFor(() => evalJs(`document.querySelector('#req-folder-select')?.value === ${json(id)}`), 'preselect folder');
  await typeText('部门管理');
  await key('Enter');
  await waitPersisted(data => data.sessions.some(s => s.name === '部门管理' && s.groupId === id), 'create in folder');
  await click('.folder-toggle');
  await waitPersisted(data => data.requirementGroups[0].collapsed, 'remember collapse');
  await reloadRenderer();
  assert(await evalJs(`document.querySelector('.folder-toggle').ariaExpanded === 'false'`), 'folder stays collapsed');
  await click('.folder-toggle');
  await waitFor(() => evalJs(`${textOf('.req-folder .req-card.active .req-name')} === '部门管理'`), 'grouped requirement remains active');
  await waitFor(() => evalJs(`document.querySelector('.req-folder .sidebar-fold').clientHeight >= document.querySelector('.req-folder .req-card').offsetHeight`), 'folder expansion settles');
  await shot('requirement-groups');
  await click('.folder-edit');
  await click('.remove-folder');
  await waitPersisted(data => !data.requirementGroups.length && data.sessions.length === 2 && data.sessions.every(s => !s.groupId), 'remove folder without deleting requirements');
}

async function testRequirementCrud(record) {
  await resetScenario([]);
  const names = () => evalJs(`[...document.querySelectorAll('.req-name')].map((e) => e.textContent.trim())`);

  // 新建需求走命名弹窗：先填名称再创建，不再自动生成「需求 N」。
  await click('button[title="新建需求"]');
  await waitFor(async () => evalJs(`!!document.querySelector('.modal-create input')`), 'new-requirement name dialog');
  await typeText('回归-需求A');
  await key('Enter');
  await waitFor(async () => (await names()).includes('回归-需求A'), 'requirement A row');

  await click('button[title="新建需求"]');
  await waitFor(async () => evalJs(`!!document.querySelector('.modal-create input')`), 'second name dialog');
  await typeText('回归-需求B');
  await key('Enter');
  await waitFor(async () => (await names()).length === 2, 'two requirement rows');

  await dblclick('.req-card.active .req-name');
  await waitFor(async () => evalJs(`!!document.querySelector('.g-rename')`), 'rename input via double click');
  await selectAll();
  // 分两次输入：防止行内重命名的函数 ref 在每次重渲染时重新 select() 导致后续击键覆盖前面字符
  await typeText('回归-需求B');
  await typeText('-改');
  await key('Enter');
  await waitFor(async () => (await names()).includes('回归-需求B-改'), 'renamed requirement B');

  await click('.req-card', { text: '回归-需求A' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.req-card.active .req-name') || {}).textContent || ''`)).includes('回归-需求A'), 'select requirement A');
  await click('.req-card', { text: '回归-需求B-改' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.req-card.active .req-name') || {}).textContent || ''`)).includes('回归-需求B-改'), 'select requirement B');
  await click('.req-card.active button[title="删除需求"]');
  await waitFor(async () => (await names()).length === 1, 'delete requirement B');
  const persisted = await waitPersisted((data) => data.sessions?.length === 1, 'persisted single requirement');
  assert(persisted.sessions[0].name === '回归-需求A', 'unexpected persisted requirement name', persisted.sessions[0]);
  record.notes.push(`persisted rows: ${persisted.sessions.map((s) => s.name).join(', ')}`);
  await click('button[title="新建自由会话"]');
  const chat = await waitPersisted(data => data.sessions?.find(s => s.freeChat && s.id === data.activeId), 'persisted free chat');
  const chatId = chat.sessions.find(s => s.freeChat).claudeId;
  await rpc.call('reload');
  await waitRenderer();
  await waitFor(() => evalJs(`!!document.querySelector('[aria-label="自由会话"] .req-card.active') && !!document.querySelector('.detail-panel > .ct-wrap') && !document.querySelector('.workflow-stepper')`), 'restore free chat');
  await waitFor(async () => (await getState()).terminal?.sessionId === chatId, 'independent Pi session');
  await switchTo(persisted.sessions[0]);
  await waitVisible('discussion');
  const chats = 'section[aria-label="自由会话"]';
  async function checkFoldMotion(opening) {
    await evalJs(`(() => {
      const fold = document.querySelector('${chats} .sidebar-fold');
      const frames = window.__foldFrames = [];
      const start = performance.now();
      function sample(now) {
        frames.push({ time: now - start, height: fold.clientHeight });
        if (now - start < 1050) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    })()`);
    await click(`${chats} .groups-title`);
    await waitFor(() => evalJs(`window.__foldFrames.at(-1)?.time >= 1000`), 'capture sidebar motion');
    const frames = await evalJs(`window.__foldFrames`);
    const max = Math.max(...frames.map(f => f.height));
    const mid = frames.filter(f => f.height > 0 && f.height < max);
    const elapsed = mid.length ? mid.at(-1).time - mid[0].time : 0;
    record.notes.push(`sidebar ${opening ? 'expand' : 'collapse'}: ${Math.round(elapsed)}ms of intermediate heights`);
    // 隐藏窗口可能被 Chromium 限帧，时长以实际 CSS 设置为准，另验中间帧及最终高度。
    const duration = await evalJs(`getComputedStyle(document.querySelector('${chats} .sidebar-fold')).transitionDuration.split(',')[0]`);
    assert(duration === '0.4s' && new Set(mid.map(f => f.height)).size >= 6 && frames.at(-1).height === (opening ? max : 0), 'sidebar should animate through intermediate heights', frames);
  }
  await checkFoldMotion(false);
  await reloadRenderer();
  await waitFor(() => evalJs(`document.querySelector('${chats} .groups-title')?.ariaExpanded === 'false'
    && document.querySelector('${chats} .sidebar-fold')?.clientHeight === 0
    && document.querySelector('.req-card.active')?.getClientRects().length`), 'chat collapse survives reload independently');
  await rpc.call('motion-preference', { value: 'reduce' });
  try { await checkFoldMotion(true); }
  finally { await rpc.call('motion-preference', { value: null }); }
  await waitFor(() => evalJs(`(() => {
    const fold = document.querySelector('${chats} .sidebar-fold');
    return fold.clientHeight > 0 && fold.clientHeight === fold.firstElementChild.scrollHeight && getComputedStyle(fold).opacity === '1';
  })()`), 'expand chats');
  await shot('03-requirements-crud');
}

async function testDiscussionProgress(record) {
  await resetScenario([makeSession(1, '自由讨论')]);
  const empty = await readGates();
  assert(empty.pill && !/\/\s*4|四步|4\s*步/.test(empty.pill) && empty.dbDisabled && !empty.canConfirm,
    'an empty discussion must show a status and keep database design locked', empty);
  assert(await evalJs(`!document.querySelector('.dr-step, .dr-digest, .dr-profile')`)
    && !/提炼画像|需求画像|四步草稿/.test(await bodyText()), 'legacy guide or profile still visible');
  assert(await enabled('discuss-input') && await enabled('discuss-seed') && !await enabled('discuss-send'),
    'an empty discussion offers free input and name-based seeding');
  const text = '收银员需要在结算时叠加优惠券';
  await fill('discuss-input', text);
  const draft = await waitDiscussion(d => d.input === text, 'unsent input saved independently');
  assert(!draft.document && draft.version === 0 && !draft.messages.length && !draft.confirmed
    && (await readGates()).pill === empty.pill, 'typing must not create a message or a document', draft);
  assert(!await enabled('discuss-seed') && await enabled('discuss-send'), 'a shortcut must not overwrite unsent input');
  await click(byId('discuss-send'));
  const req = await waitDiscussionRequest(text);
  const saved = await finishTurn(req, reply(COUPON_DOC));
  const after = await readGates();
  assert(saved.version === 1 && !saved.confirmed && saved.input === '' && await readValue('discuss-input') === ''
    && saved.messages.length === 2 && saved.messages[0].role === 'user' && saved.messages[0].text === text,
    'the first exchange should produce one document version and clear the composer', saved);
  assert(after.pill && after.pill !== empty.pill && after.canConfirm && after.dbDisabled,
    'the document is ready for confirmation but the database tab is still locked', after);
  const layout = await evalJs(`(() => {
    const input = document.querySelector('${byId('discuss-input')}').getBoundingClientRect();
    const doc = document.querySelector('${byId('doc-read')}').getBoundingClientRect();
    const chat = document.querySelector('[aria-label="讨论消息"]').innerText;
    return { left: input.left, inputRight: input.right, docLeft: doc.left, docRight: doc.right, chat };
  })()`);
  assert(layout.inputRight > layout.left && layout.inputRight <= layout.docLeft && layout.docRight > layout.docLeft,
    'discussion must be to the left of the document', layout);
  assert(layout.chat.includes(text) && layout.chat.includes(saved.messages[1].text) && !layout.chat.includes('下单时可叠加使用优惠券')
    && !layout.chat.includes('"document"'), 'chat must render the exchange without the JSON envelope or document', layout);
  record.notes.push(`discussion status ${empty.pill} -> ${after.pill}`);
  await shot('04-discussion-progress');
}

async function testDiscussionContext() {
  await resetScenario([makeSession(1, '订单结算')]);
  const first = await finishTurn(await sendDiscussion('先约定用券数量，最多 3 张'), limitReply('3 张'));
  const correction = '补充超时回滚，返还未使用的券';
  const req = await sendDiscussion(correction);
  assert(req.payload.text.includes('每笔订单最多使用 3 张券') && req.payload.text.includes(LIMIT.question),
    'the next turn must carry the current document and previous decision', req.payload);
  await waitDocument(first.document);
  const nextDoc = '# 订单结算\n\n每单限用 3 张券，超时自动返还。';
  const saved = await finishTurn(req, reply(nextDoc, '已补充超时回滚。'));
  assert(saved.version === first.version + 1 && saved.messages.map(m => m.role).join(',') === 'user,assistant,user,assistant'
    && saved.messages[2].text === correction && saved.decisions.some(d => d.key === LIMIT.key && d.answer === '3 张'),
    'a follow-up retains the conversation and previously confirmed decision', saved);
  assert(!(await readText('doc-read')).includes('下单时可叠加使用优惠券'), 'a new document replaces the complete prior text');
  await shot('05-discussion-context');
}

async function testDiscussionBlocked() {
  await resetScenario([makeSession(1, '空白输入')]);
  await fill('discuss-input', '   ');
  assert(!await enabled('discuss-send'), 'whitespace alone must not enable sending');
  await key('Enter');
  await click(byId('discuss-send'));
  assert(!(await getState()).calls.some(c => c.channel === 'terminal:inject'), 'blank input must not invoke the terminal');

  await resetScenario([makeSession(1, '未配置项目')], { root: '' });
  assert(!await enabled('discuss-seed') && (await readText('discussion')).includes('请先配置项目根路径'),
    'a missing project root must block seeding and explain why');
  await click(byId('discuss-seed'));
  await fill('discuss-input', '保留这段说明');
  assert(!await enabled('discuss-send'), 'sending also requires a project root');
  await key('Enter');
  await click(byId('discuss-send'));
  const saved = await waitDiscussion(d => d.input === '保留这段说明', 'blocked composer keeps input');
  assert(!saved.document && !saved.messages.length && !(await getState()).calls.some(c => c.channel === 'terminal:inject'),
    'blocked interactions must leave the requirement unchanged', saved);
  await shot('05-discussion-blocked');
}

async function testDiscussionScenario() {
  await resetScenario([makeSession(1, '退款推演')]);
  const first = await finishTurn(await sendDiscussion('退款时原路退回现金'), reply('# 退款\n\n退款时原路退回现金。'));
  assert(await enabled('discuss-scenario'), 'a document should offer scenario exploration');
  await click(byId('discuss-scenario'));
  const req = await waitDiscussionRequest('场景推演', '退款时原路退回现金');
  const result = await finishTurn(req, reply(`${first.document}\n\n支付渠道不可用时转人工处理。`, '已补充渠道异常场景。'));
  const user = result.messages.at(-2);
  assert(user.role === 'user' && user.text.includes('场景推演') && req.payload.text.includes(user.text)
    && result.version === first.version + 1, 'the scenario shortcut sends a real user turn and revises the document', result);
  await shot('05-discussion-scenario');
}

async function testDiscussionSeed() {
  const name = '收银优惠券方案';
  await resetScenario([makeSession(1, name)]);
  assert(await evalJs("getComputedStyle(document.querySelector('.dc-pen')).animationName === 'none'"), 'idle pen stays still');
  await click(byId('discuss-seed'));
  const req = await waitDiscussionRequest(name, '起草');
  assert(await enabled('discuss-input') && !await visible('discuss-send') && !await visible('discuss-seed') && await visible('discuss-stop')
    && await evalJs(`!!document.querySelector('${byId('discussion')} [role="status"]')`),
    'seeding must show progress, a stop button and an editable composer');
  try {
    await rpc.call('motion-preference', { value: 'no-preference' });
    const probe = await evalJs(`(async () => {
      const pen = document.querySelector('.dc-sheet.writing .dc-pen');
      const paper = pen.parentElement.querySelector('rect');
      const a = pen.getAnimations()[0];
      await a.ready;
      const points = [];
      for (const f of [0, .33, .74, .93]) {
        a.currentTime = a.effect.getTiming().duration * f;
        points.push([pen.getBoundingClientRect().left, paper.getBoundingClientRect().left]);
      }
      return points;
    })()`);
    assert(probe[2][0] - probe[0][0] > 20 && probe[2][0] - probe[3][0] > 16 && probe.every(p => p[1] === probe[0][1]),
      'only pen travels across paper and returns', probe);
    await shot('05-seed-busy');
    await rpc.call('motion-preference', { value: 'reduce' });
    assert(await evalJs("getComputedStyle(document.querySelector('.dc-pen')).animationName === 'none'"), 'reduced motion keeps pen still');
  } finally { await rpc.call('motion-preference', { value: null }); }
  await click('.dc-compose .dc-row');
  const draft = '继续讨论用券范围';
  await typeText(draft);
  await key('Enter');
  assert(await readValue('discuss-input') === draft && (await pendingRequests('inject')).length === 1,
    'clicking the composer background must allow drafting without submitting while busy');
  const saved = await finishTurn(req, QUESTION_REPLY);
  assert(await evalJs("!document.querySelector('.dc-sheet.writing')"), 'completed draft stops writing');
  assert(saved.input === draft && await readValue('discuss-input') === draft && await enabled('discuss-send'),
    'the reply must preserve the next draft and unlock sending');
  assert(saved.version === 1 && saved.messages[0].role === 'user' && saved.messages[0].text.includes(name)
    && req.payload.text.includes(saved.messages[0].text), 'seed turn must contain the requirement name and instruction', saved);
  assert(saved.decisions.length === 1 && saved.decisions[0].key === LIMIT.key && saved.decisions[0].status === 'open'
    && !await visible('discuss-stop') && await enabled('discuss-input'), 'seed reply must open a decision and release the composer', saved);
  await waitVisible('decision-card');
  await shot('05-seed-question');
  await click(byId('decision-option'));
  await click('.dc-custom svg');
  await typeText('每单限两张');
  assert(await readValue('decision-input') === '每单限两张' && await enabled('decision-submit'),
    'clicking the pencil must focus the custom input even after selecting an option');
  await click(byId('doc-edit'));
  await fill('decision-input', '最多四张');
  assert(!await enabled('decision-submit'), 'document editing allows typing but blocks decision submission');
  await click(byId('doc-cancel'));
  assert(await readValue('decision-input') === '最多四张' && await enabled('decision-submit'),
    'the custom draft survives closing the editor');
}

async function testDiscussionFlow() {
  const session = makeSession(1, '订单创建与库存管理');
  const steps = ['用户提交订单', '系统校验可售库存', '处理订单库存', '等待用户支付', '支付成功，订单待发货'];
  const question = {
    key: 'order.stock.policy', question: '下单后，库存应该怎么处理？',
    anchor: steps[2], why: '这会影响超卖风险，以及未付款订单如何释放库存。',
    options: [
      { label: '下单预占，支付后扣减', desc: '保留 15 分钟，超时自动释放库存。', suggested: true },
      { label: '下单时直接扣减', desc: '避免超卖，取消订单时需要回补库存。' },
      { label: '支付成功后扣减', desc: '不占用库存，支付时需要再次校验。' },
    ],
  };
  const doc = ['# 订单创建与库存管理', '', '用户提交订单后，系统校验库存并引导支付。', '', '## 核心流程',
    '1. ' + steps[0], '2. ' + steps[1], '   - 库存不足 → 提示调整购买数量', '3. ' + steps[2],
    '4. ' + steps[3], '   - 支付超时 → 关闭未支付订单', '5. ' + steps[4],
    '', '## 业务规则', '', '库存校验失败时保留购物车，用户可以修改数量后重新提交。'].join('\n');
  session.discussion = { document: doc, version: 1, decisions: [{ ...question, status: 'open' }],
    messages: [{ role: 'assistant', text: '已梳理下单流程，补充了缺货和支付超时两个分支。' }] };
  await resetScenario([session]);
  await waitVisible('decision-card');
  await shot('05-flow-document');
  await click(byId('flow-tab'));
  await waitVisible('discussion-flow');
  const viewport = () => evalJs(`(() => {
    const canvas = document.querySelector('.dc-flow-canvas').getBoundingClientRect();
    const matrix = new DOMMatrix(getComputedStyle(document.querySelector('.dc-flow-stage')).transform);
    const nodes = [...document.querySelectorAll('.dc-flow-edit-node')];
    const node = nodes.find(n => n.title === '处理订单库存');
    const rect = node.getBoundingClientRect();
    const pos = new DOMMatrix(getComputedStyle(node).transform);
    return { zoom: matrix.a, x: matrix.e, y: matrix.f, width: canvas.width, height: canvas.height,
      left: rect.left, top: rect.top, nodeX: pos.e, nodeY: pos.f,
      edges: [...document.querySelectorAll('.dc-flow-edges > path')].map(p => p.getAttribute('d')).join(),
      fits: nodes.every(n => {
        const r = n.getBoundingClientRect();
        return r.left >= canvas.left && r.top >= canvas.top && r.right <= canvas.right && r.bottom <= canvas.bottom;
      }) };
  })()`);
  await waitFor(async () => (await viewport()).fits, 'flow initially fits the canvas');
  await click(byId('flow-reset-view'));
  await click(byId('flow-zoom-in'));
  assert(await readText('flow-reset-view') === '110%', 'zoom button enlarges flow');
  await click(byId('flow-zoom-out'));
  const before = await viewport();
  assert(before.zoom === 1, 'zoom out returns to actual size');
  await evalJs(`(() => {
    const el = document.querySelector('.dc-flow-canvas'), r = el.getBoundingClientRect();
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true,
      clientX: r.left + r.width * .4, clientY: r.top + r.height * .4 }));
  })()`);
  const enlarged = await viewport();
  assert(enlarged.zoom === 1.1 && Math.abs(enlarged.x - (before.x * 1.1 - before.width * .04)) < 1
    && Math.abs(enlarged.y - (before.y * 1.1 - before.height * .04)) < 1, 'wheel zoom keeps cursor anchor', enlarged);
  await rpc.call('drag', { selector: '.dc-flow-canvas', dx: 70, dy: 30, steps: 4 });
  const panned = await viewport();
  assert(Math.abs(panned.x - enlarged.x - 70) < 1 && Math.abs(panned.y - enlarged.y - 30) < 1
    && panned.edges === enlarged.edges && !await enabled('flow-remove'), 'canvas pans without changing nodes', panned);
  await rpc.call('drag', { selector: '.dc-flow-edit-node', text: steps[2], dx: 33, dy: 11, steps: 5 });
  const moved = await viewport();
  assert(moved.zoom === panned.zoom && moved.x === panned.x && moved.y === panned.y
    && Math.abs(moved.left - panned.left - 33) < 1 && Math.abs(moved.top - panned.top - 11) < 1
    && moved.edges !== panned.edges, 'zoomed node follows the pointer with its edges', moved);
  await waitDiscussion(d => d.flow?.nodes.some(n => n.label === steps[2]
    && n.x === before.nodeX + 30 && n.y === before.nodeY + 10), 'node saves unscaled coordinates');
  await shot('05-flow-zoomed');
  await click(byId('flow-expand'));
  await waitFor(async () => {
    const wide = await viewport();
    return wide.width > moved.width && wide.height > moved.height && wide.fits;
  }, 'expand flow across discussion pane');
  await shot('05-flow-expanded');
  await key('Escape');
  await waitFor(async () => (await viewport()).width === moved.width, 'Escape restores split view');
  await reloadRenderer();
  await waitVisible('decision-card');
  await click(byId('flow-tab'));
  await waitVisible('discussion-flow');
  const restored = await viewport();
  assert(restored.nodeX === moved.nodeX && restored.nodeY === moved.nodeY, 'dragged position survives reload');
  await click(byId('flow-reset-view'));
  assert((await viewport()).zoom === 1, 'percentage resets zoom');
  await click(byId('flow-fit'));
  assert((await viewport()).fits, 'fit restores all nodes');
  await click('.dc-flow-edit-node', { text: steps[2] });
  await click(byId('flow-add'));
  await waitFor(async () => (await readText('discussion-flow')).includes('新步骤'), 'flow node added');
  await dblclick('.dc-flow-edit-node', { text: '新步骤' });
  await waitVisible('flow-node-input');
  await fill('flow-node-input', '人工复核');
  await key('Enter');
  assert((await readText('discussion-flow')).includes('人工复核'), 'flow node can be renamed');
  await click('.dc-flow-edit-node', { text: '人工复核' });
  await click(byId('flow-remove'));
  assert(!(await readText('discussion-flow')).includes('人工复核'), 'selected flow node can be removed');
  const flow = await readText('discussion-flow');
  assert(steps.every(step => flow.includes(step)) && flow.includes('库存不足') && flow.includes('支付超时')
    && !flow.includes('保留购物车'), 'flow must reflect the business steps and branches only', flow);
  await click(byId('decision-option'), { text: '直接扣减' });
  await waitFor(async () => (await readText('flow-question')).includes('下单时直接扣减') && (await readText('discussion-flow')).includes('方案预览'), 'preview alternative');
  await click(byId('decision-option'), { text: '下单预占' });
  await waitFor(async () => (await readText('flow-question')).includes('下单预占，支付后扣减') && (await readText('discussion-flow')).includes('方案预览'), 'preview recommended option');
  assert(!await enabled('doc-confirm') && !(await pendingRequests('inject')).length, 'preview cannot submit a decision');
  await shot('05-business-flow');
  const { bounds } = await getState();
  try {
    await evalJs("document.documentElement.dataset.theme = 'dark'");
    await rpc.call('resize-window', { width: 1000, height: 720 });
    await shot('05-flow-dark');
    assert(await evalJs(`[...document.querySelectorAll('.dc-doc .dc-bar, .dc-thread, .dc-decision, .dc-flow')]
      .every(el => el.scrollWidth <= el.clientWidth + 1)`), 'options and document controls fit a narrow window');
  } finally {
    await evalJs("document.documentElement.dataset.theme = 'light'");
    await rpc.call('resize-window', { width: bounds.width, height: bounds.height });
  }
  await click(byId('decision-records'));
  await click(byId('flow-question'));
  await waitVisible('decision-card');
  await click(byId('doc-tab'));
  await waitVisible('doc-read');
  await click(byId('decision-submit'));
  await finishTurn(await waitDiscussionRequest('下单预占'), reply('# 订单创建\n\n## 核心流程\n\n提交订单 → 预占库存 → 等待支付'));
  await click(byId('flow-tab'));
  await waitFor(async () => (await readText('discussion-flow')).includes('文档已变更') && await visible('flow-sync'), 'flow keeps edits, marks document changes, and offers sync');
}

async function testDecisionConflictLoop() {
  await resetScenario([makeSession(1, '需求决策闭环')]);
  const baseDoc = ['# 订单创建与库存管理', '', '## 核心流程', '1. 提交订单', '2. 处理订单库存', '3. 等待支付', '', '## 规则', '单笔订单最多使用 3 张券。'].join('\n');
  const richQuestion = {
    key: 'order.stock.policy', question: '下单后库存怎么处理？', why: '影响超卖风险与超时释放。', anchor: '处理订单库存',
    affects: ['核心流程'],
    options: [
      { label: '下单预占', desc: '保留 15 分钟，超时自动释放。', affects: ['库存表', '超时分支'], suggested: true },
      { label: '直接扣减', desc: '取消订单时需要回补库存。', affects: ['库存表'] },
    ],
  };
  const req = await sendDiscussion('做一个订单库存管理，单笔订单最多使用 3 张券。');
  await completeDiscussion(req, json({
    document: baseDoc,
    message: '已整理流程与规则。',
    decisions: [{
      key: 'order.coupon.limit', question: '单笔订单最多用几张券？', answer: '3 张',
      status: 'confirmed', evidence: '单笔订单最多使用 3 张券。', anchor: '单笔订单最多使用 3 张券。',
      affects: ['订单表'],
    }],
    question: richQuestion,
  }));
  await waitTerminalReady();
  await waitDiscussion(d => d.document === baseDoc, 'base flow document persisted');
  const cardText = await readText('decision-card');
  assert(cardText.includes('核心流程') && cardText.includes('库存表') && cardText.includes('超时分支') && cardText.includes('处理订单库存'),
    'decision card must display affects tags and anchor hint', cardText);
  await click(byId('flow-tab'));
  await waitFor(async () => (await evalJs(textOf('.dc-flow-edit-node .dc-flow-badge'))).includes('待决定'), 'flow node shows linked open badge');
  await click(byId('decision-option'), { text: '下单预占' });
  await click(byId('decision-submit'));
  const follow = await waitDiscussionRequest('下单预占');
  const syncedDoc = baseDoc.replace('处理订单库存', '预占订单库存');
  await completeDiscussion(follow, json(reply(syncedDoc, '已同步预占策略。')));
  await waitTerminalReady();
  await waitDiscussion(d => d.document === syncedDoc, 'synced flow document persisted');
  await click(byId('decision-records'));
  const recText = await evalJs(textOf('.dc-records'));
  assert(recText.includes('选择选项') && recText.includes('核心流程') && recText.includes('库存表') && recText.includes('超时分支'),
    'records must retain option affects and source metadata', recText);

  // 手动改写锚点 → 触发冲突卡并阻塞确认
  const edited5 = syncedDoc.replace('3 张券', '5 张券');
  await click(byId('doc-edit'));
  await fill('doc-input', edited5);
  await click(byId('doc-save'));
  await waitVisible('decision-conflict');
  await waitFor(async () => !await enabled('doc-confirm') && await visible('doc-conflicts'), 'conflict blocks confirmation');
  assert((await readValue('conflict-answer-input')) === '5 张', 'conflict input must pre-fill extracted replacement value');
  await shot('05-decision-conflict-light');
  const { bounds } = await getState();
  try {
    await evalJs("document.documentElement.dataset.theme = 'dark'");
    await rpc.call('resize-window', { width: 1000, height: 720 });
    await shot('05-decision-conflict-dark');
    assert(await evalJs(`[...document.querySelectorAll('.dc-conflict-card, .dc-doc .dc-bar, .dc-thread')]
      .every(el => el.scrollWidth <= el.clientWidth + 1)`), 'conflict card must fit narrow dark layout');
  } finally {
    await evalJs("document.documentElement.dataset.theme = 'light'");
    await rpc.call('resize-window', { width: bounds.width, height: bounds.height });
  }

  // 1) 恢复原文档内容
  await click(byId('conflict-restore-doc'));
  await waitFor(async () => !await visible('decision-conflict') && await enabled('doc-confirm'), 'restore clears conflict');
  assert((await readText('doc-read')).includes('3 张券'), 'restore recovers original rule text');

  // 2) 更新决定为当前正文
  await click(byId('doc-edit'));
  const edited8 = syncedDoc.replace('3 张券', '8 张券');
  await fill('doc-input', edited8);
  await click(byId('doc-save'));
  await waitVisible('decision-conflict');
  await click(byId('conflict-update-decision'));
  const afterUpdate = await waitDiscussion(d => d.decisions.find(x => x.key === 'order.coupon.limit')?.answer === '8 张', 'decision updated from document');
  assert(afterUpdate.decisions.find(x => x.key === 'order.coupon.limit').source === '冲突更新' && await enabled('doc-confirm'), 'updated decision clears conflict');

  // 3) 保留修改并标记下游待更新
  const edited9 = edited8.replace('8 张券', '9 张券');
  await click(byId('doc-edit'));
  await fill('doc-input', edited9);
  await click(byId('doc-save'));
  await waitVisible('decision-conflict');
  await click(byId('conflict-keep-edit'));
  await waitFor(async () => !await visible('decision-conflict') && await enabled('doc-confirm'), 'keep-edit unblocks while marking stale');
  await click(byId('decision-records'));
  assert((await evalJs(textOf('.dc-records'))).includes('下游待更新'), 'records must show downstream stale badge');
  await click(byId('flow-tab'));
  await waitVisible('flow-sync');
  await click(byId('flow-sync'));
  await waitFor(async () => !await visible('flow-sync'), 'sync updates flow from document');
  assert((await readText('discussion-flow')).includes('预占订单库存'), 'synced flow contains updated step');
  await shot('05-decision-loop-synced');
}

async function testDecisionOption() {
  await resetScenario([makeSession(1, '用券上限')]);
  const first = await startQuestion();
  const card = await readText('decision-card');
  const options = await evalJs(`[...document.querySelectorAll('${byId('decision-card')} ${byId('decision-option')}')].map(el => el.innerText)`);
  assert(card.includes(LIMIT.question) && card.includes(LIMIT.why) && options.length === 2
    && LIMIT.options.every((o, i) => options[i].includes(o.label) && options[i].includes(o.desc))
    && options[0].includes('推荐') && !options[1].includes('推荐'), 'decision card must explain both choices and mark the recommendation', { card, options });
  await shot('05-decision-open');
  await click(byId('decision-option'), { text: '5 张' });
  await click(byId('decision-submit'));
  const req = await waitDiscussionRequest('5 张', LIMIT.question);
  const selected = await waitDiscussion(d => d.decisions.some(x => x.key === LIMIT.key && x.status === 'confirmed'), 'choice saved before the next reply');
  assert(selected.decisions[0].answer === '5 张' && !await visible('decision-card'), 'the selected option must replace the open decision', selected);
  const saved = await finishTurn(req, limitReply('5 张'));
  assert(saved.version > first.version && saved.decisions.length === 1 && saved.decisions[0].answer === '5 张'
    && saved.decisions[0].status === 'confirmed' && saved.messages.at(-2).text.includes('5 张'),
    'automatic follow-up must update the document without duplicating the decision', saved);
  assert((await getState()).calls.filter(c => c.channel === 'terminal:inject').length === 2, 'choosing an option should send exactly one follow-up');
  await click(byId('decision-records'));
  const record = await evalJs(textOf('.dc-record'));
  assert(record.includes('已确认') && record.includes('5 张') && record.includes(LIMIT.question), 'decision record must show the actual choice', record);
  await shot('05-decision-confirmed');
}

async function testDocumentHistory() {
  await resetScenario([makeSession(1, '还原历史版本')]);
  const v1 = await startQuestion();
  assert(!await enabled('doc-history'), 'a first version has no earlier snapshot');
  await click(byId('decision-option'), { text: '3 张' });
  await click(byId('decision-submit'));
  const current = await finishTurn(await waitDiscussionRequest('3 张'), limitReply('3 张'));
  assert(current.history.at(-1).document === v1.document && current.history.at(-1).version === v1.version
    && current.history[0].version === current.version - 1, 'older versions must be preserved newest first', current.history);
  await click(byId('doc-history'));
  await waitVisible('doc-restore');
  assert(!await visible('doc-edit') && !await visible('doc-confirm'), 'history preview should be read-only');
  await click(byId('doc-current'));
  await waitDocument(current.document);
  await click(byId('doc-history'));
  await evalJs(`document.querySelector('${byId('doc-version')}').focus()`);
  await key('End');
  await waitFor(async () => await readValue('doc-version') === String(v1.version), 'select original version');
  await waitDocument(v1.document);
  assert(!(await readText('doc-read')).includes('每笔订单最多使用')
    && (await readMockSessions()).sessions[0].discussion.document === current.document,
    'previewing v1 must leave the current document intact');
  await shot('05-document-history');
  await click(byId('doc-restore'));
  await waitVisible('decision-card');
  const restored = await waitDiscussion(d => d.version === current.version + 1, 'restoring records a new version');
  assert(restored.document === v1.document && restored.history[0].document === current.document
    && restored.decisions[0].status === 'open' && !restored.decisions[0].answer && !restored.confirmed,
    'restore must recover the older decision and preserve the displaced version', restored);
  await shot('05-document-restored');
}

async function testDecisionDeduplication() {
  await resetScenario([makeSession(1, '重复追问')]);
  const first = await finishTurn(await sendDiscussion('每笔订单最多用 3 张券'), limitReply('3 张'));
  const req = await sendDiscussion('检查当前规则是否完整');
  // 同一 key 换问法，不应重新打开已确认的问题，也不应凭空创建版本。
  await completeDiscussion(req, json({ ...limitReply('3 张'), question: { ...LIMIT, question: '每单用券上限是多少？' } }));
  await waitTerminalReady();
  const repeated = await waitDiscussion(d => d.messages.length === 4, 'duplicate question processed');
  assert(repeated.version === first.version && repeated.history.length === first.history.length
    && repeated.decisions.length === 1 && repeated.decisions[0].answer === '3 张' && repeated.decisions[0].status === 'confirmed'
    && !await visible('decision-card') && await enabled('doc-confirm'), 'repeated questions should keep the existing decision', repeated);
  const custom = { key: 'order.refund.deadline', question: '退款保留多久？', why: '影响对账周期', options: [] };
  const next = await sendDiscussion('增加退款保留期限');
  await finishTurn(next, { ...reply(first.document, '已检查退款场景。'), question: custom });
  assert((await readText('decision-card')).includes(custom.question) && !await visible('decision-option')
    && !await enabled('decision-submit'), 'an optionless question requires a custom answer');
  await fill('decision-input', '15 天');
  await click(byId('decision-submit'));
  const follow = await waitDiscussionRequest(custom.question, '15 天');
  const saved = await finishTurn(follow, reply(`${first.document}\n\n退款保留 15 天。`));
  assert(saved.decisions.length === 2 && saved.decisions.some(d => d.key === custom.key && d.answer === '15 天' && d.status === 'confirmed'),
    'a distinct decision must accept a custom answer independently', saved);
  await shot('05-decision-custom');
}

async function testRequirementRollback() {
  const git = args => {
    const result = spawnSync('git',args,{cwd:PROJECT_ROOT,windowsHide:true,encoding:'utf8'});
    assert(result.status===0,'isolated Git fixture ready', result.stderr);
  };
  git(['init','-q']);
  git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','baseline']);
  await resetScenario([makeSession(1,'版本恢复'), makeSession(2,'保持不变')]);
  const edit = async text => {
    await click(byId('doc-edit'));
    await fill('doc-input',text);
    await click(byId('doc-save'));
    await waitDiscussion(d => d.document===text,'saved requirement');
  };
  await edit('# 初版业务需求');
  await click(byId('rollback-open'));
  await waitFor(() => enabled('rollback-create'),'history ready');
  await click(byId('rollback-create'));
  await waitVisible('rollback-node');
  await click(byId('rollback-close'));
  await edit('# 修改后的业务需求');
  await click(byId('rollback-open'));
  await waitVisible('rollback-node');
  await click(byId('rollback-node'));
  await waitFor(() => enabled('rollback-review'),'preview ready');
  await shot('rollback-preview');
  await click(byId('rollback-review'));
  await waitVisible('rollback-confirm-dialog');
  await click(byId('rollback-confirm-cancel'));
  assert((await readMockSessions()).sessions[0].discussion.document==='# 修改后的业务需求','cancel leaves requirement untouched');
  await click(byId('rollback-review'));
  await click(byId('rollback-confirm'));
  await waitFor(async () => !await visible('rollback-dialog'),'restored');
  await waitDocument('# 初版业务需求');
  await reloadRenderer();
  await waitDocument('# 初版业务需求');
  const saved = await readMockSessions();
  assert(saved.sessions[1].name==='保持不变' && saved.sessions[0].restoreEpoch,'only target restored');
}

async function testRequirementCheck() {
  await resetScenario([makeSession(1, '部门编码检查')]);
  const doc = '# 部门管理\n\n## 3. 业务规则\n部门编码仅允许小写字母、数字、下划线。\n\n## 9. 验收示例\n部门编码为 `sales-east`，创建成功。';
  await click(byId('doc-edit'));
  await fill('doc-input', doc);
  await click(byId('doc-save'));
  await waitDiscussion(d => d.document === doc, 'conflicting Markdown saved');
  await click(byId('doc-confirm'));
  await waitVisible('requirement-check-finding');
  assert(await visible('doc-confirm'), 'conflicts keep the user in discussion');
  await shot('05-requirement-check');
  await click(byId('requirement-check-ignore'));
  await waitVisible('requirement-check-restore');
  await click(byId('requirement-check-restore'));
  await click(byId('requirement-check-replace'));
  await waitDiscussion(d => !d.confirmed && d.document === doc.replace('sales-east','sales_east'), 'only the example is corrected');
  await click(byId('doc-confirm'));
  await waitDiscussion(d => d.confirmed, 'corrected document can advance');
}

async function testDocumentEdit() {
  await resetScenario([makeSession(1, '自己写文档')]);
  await click(byId('doc-edit'));
  await waitFor(() => evalJs(`document.activeElement.matches('${byId('doc-input')}')`), 'editor receives focus');
  assert(!await enabled('doc-save') && !await enabled('doc-confirm'), 'a blank editor cannot save or confirm');
  await fill('doc-input', COUPON_DOC);
  await click(byId('doc-save'));
  await waitDocument(COUPON_DOC);
  const saved = await waitDiscussion(d => d.document === COUPON_DOC && d.edit == null, 'manual version saved');
  assert(saved.version === 1 && !saved.messages.length && !saved.confirmed, 'manual editing should be local', saved);
  await click(byId('doc-edit'));
  assert(await readValue('doc-input') === COUPON_DOC, 'editor should load the Markdown source');
  await fill('doc-input', '放弃的改动');
  await click(byId('doc-cancel'));
  await waitDocument(COUPON_DOC);
  await click(byId('doc-edit'));
  assert(await readValue('doc-input') === COUPON_DOC, 'cancel should discard unsaved changes');
  const edited = `${COUPON_DOC}\n\n## 退款\n\n退款时返还优惠券。`;
  await fill('doc-input', edited);
  await click(byId('doc-save'));
  await waitDocument(edited);
  const result = await waitDiscussion(d => d.document === edited, 'edited document saved');
  assert(result.version === 2 && result.history[0].document === COUPON_DOC && !result.confirmed,
    'only saved changes should enter history', result);
  assert(await evalJs(`!!document.querySelector('${byId('doc-read')} h2[data-changed]')
    && !document.querySelector('${byId('doc-read')} h1[data-changed]')`), 'preview should mark only changed Markdown blocks');
  assert(!(await getState()).calls.some(c => c.channel === 'terminal:inject'), 'manual edits must never send prompts');
  await shot('05-document-edit');
}

async function testDecisionDefer() {
  await resetScenario([makeSession(1, '暂缓和排除')]);
  await startQuestion();
  await click(byId('decision-defer'));
  const saved = await waitDiscussion(d => d.decisions[0]?.status === 'deferred', 'deferral persisted');
  assert(!saved.decisions[0].answer && saved.document === COUPON_DOC && !await visible('decision-card') && await enabled('doc-confirm'),
    'a deferred decision must not count as an answer or block confirmation', saved);
  await click(byId('decision-records'));
  assert((await evalJs(textOf('.dc-record'))).includes('已暂缓'), 'deferred question missing from records');
  await click(byId('decision-reopen'));
  await waitVisible('decision-card');
  assert(!await enabled('doc-confirm'), 'reopening the question should block confirmation again');
  await click(byId('decision-exclude'));
  const excluded = await waitDiscussion(d => d.decisions[0]?.status === 'excluded', 'exclusion persisted');
  assert(excluded.decisions.length === 1 && await enabled('doc-confirm') && !await visible('decision-card'),
    'excluded decisions stay in records without blocking confirmation', excluded);
  assert((await getState()).calls.filter(c => c.channel === 'terminal:inject').length === 1,
    'defer, reopen and exclude must be local actions');
  await shot('05-decision-deferred-excluded');
}

async function testDiscussionErrorRetry() {
  await resetScenario([makeSession(1, '讨论出错重试')]);
  const retry = async (failed, text, error) => {
    await waitFor(() => enabled('discuss-retry'), 'discussion retry available');
    const alert = await evalJs(textOf(`${byId('discussion')} [role="alert"]`));
    assert(alert.includes(error) && !await busyHasCancel(), 'failure should explain the error and release the busy state', alert);
    assert(await evalJs("!document.querySelector('.dc-sheet.writing')"), 'failed draft stops writing');
    const snapshot = await waitDiscussion(d => d.retry === text, 'retry preserves original input');
    assert(snapshot.messages.at(-1).text === text && snapshot.messages.at(-1).role === 'user',
      'a failed answer must not become a message', snapshot);
    await shot(`05-discussion-error-v${snapshot.version}`);
    await click(byId('discuss-retry'));
    const next = await waitDiscussionRequest(text);
    assert(next.requestId !== failed.requestId && next.sessionId === failed.sessionId && !await visible('discuss-retry'),
      'retry should clear the error and issue a new request for the same session', next);
    return next;
  };
  const initial = '先起草用券规则，每单最多 3 张';
  const first = await sendDiscussion(initial);
  await completeDiscussion(first, '这不是完整的文档回复。');
  const second = await retry(first, initial, '完整的需求文档');
  assert(!await visible('doc-read'), 'malformed reply must not produce a document');
  const original = await finishTurn(second, limitReply('3 张'));
  assert(!original.retry && original.messages.length === 2, 'retry must not duplicate the user turn', original);

  const text = '增加到期提醒';
  const failed = await sendDiscussion(text);
  await failDiscussion(failed, '等待回复超时');
  const third = await retry(failed, text, '等待回复超时');
  await waitDocument(original.document);
  assert(third.payload.text.includes(original.document), 'retry must carry the unchanged document');
  await completeDiscussion(third, json(limitReply('5 张')));
  const last = await retry(third, text, '决定冲突');
  await waitDocument(original.document);
  const saved = await finishTurn(last, reply(`${original.document}\n\n到期前一天提醒。`, '已补充提醒规则。'));
  assert(saved.version === original.version + 1 && saved.messages.length === 4 && saved.decisions[0].answer === '3 张'
    && !saved.retry && !await visible('discuss-retry'), 'only a valid retry may advance the document', saved);
  await shot('05-discussion-recovered');
}

async function testGateCoverage() {
  await resetScenario([makeSession(1, '文档确认门禁')]);
  const initial = await readGates();
  assert(initial.dbDisabled && !initial.canConfirm && initial.pill === '待起草', 'empty document must lock both actions', initial);
  await startQuestion();
  const pending = await readGates();
  assert(pending.pill === '1 项待定' && pending.dbDisabled && !pending.canConfirm, 'an open decision blocks confirmation', pending);
  await click(byId('doc-confirm'));
  await click('.wf-step', { text: '数据库表设计' });
  assert(await visible('decision-card') && !await evalJs(`!!document.querySelector('.tab-db')`), 'disabled actions must not navigate');
  await click(byId('decision-option'), { text: '3 张' });
  await click(byId('decision-submit'));
  const follow = await waitDiscussionRequest('3 张');
  assert(!await enabled('doc-confirm'), 'confirmation must wait for the follow-up document');
  await finishTurn(follow, limitReply('3 张'));
  const ready = await readGates();
  assert(ready.pill === '草稿' && ready.canConfirm && ready.dbDisabled && !ready.confirmed,
    'all decisions resolved still requires explicit document confirmation', ready);
  await confirmDocument();
  const confirmed = await readGates();
  assert(confirmed.confirmed && confirmed.pill === '已确认' && !confirmed.dbDisabled
    && await evalJs(`!!document.querySelector('.tab-db .db-empty')`), 'confirmation enters database design', confirmed);
  assert(!(await getState()).calls.some(c => c.channel === 'terminal:analyze'), 'confirmation must not start analysis automatically');
  await click('.wf-step', { text: '需求讨论' });
  await click(byId('doc-edit'));
  const editing = await readGates();
  assert(!editing.canConfirm && editing.dbDisabled, 'unsaved edits must block downstream navigation', editing);
  await fill('doc-input', '# 新规则\n\n每单仅允许一张券。');
  await click(byId('doc-save'));
  const changed = await waitDiscussion(d => d.document.includes('仅允许一张券'), 'revised document saved');
  assert(!changed.confirmed && changed.decisions.some(d => d.answer === '3 张' && d.conflict)
    && (await readGates()).dbDisabled && !(await readGates()).canConfirm && await visible('decision-conflict'),
    'editing a confirmed rule invalidates confirmation, keeps the record, and flags a conflict', changed);
  await shot('05-gate-coverage');
}

async function testDiscussionDarkNarrowLong() {
  const long = '允许当前组织及已授权子组织导出配置，导出前逐项校验权限和脱敏规则，拒绝时记录原因。'.repeat(16);
  await resetScenario([makeSession(1, '长文档与决策卡')]);
  const { bounds } = await getState();
  try {
    const req = await sendDiscussion(long);
    const doc = `# 导出规则\n\n${long}\n\n导出完成后通知申请人。`;
    await finishTurn(req, {
      ...reply(doc, '已记录导出前的校验流程。'),
      question: { key: 'export.retention.days', question: '导出文件保留多久？', why: '保留期限影响下载和空间占用。',
        options: [{ label: '7 天', desc: '短期内允许下载', suggested: true }, { label: '30 天', desc: '便于回查，占用更多空间' }] },
    });
    await shot('05-discussion-long-light');
    await evalJs(`document.documentElement.dataset.theme = 'dark'`);
    await rpc.call('resize-window', { width: 1000, height: 720 });
    const layout = await evalJs(`(() => {
      const chat = document.querySelector('[aria-label="讨论消息"]');
      const doc = document.querySelector('${byId('doc-read')}');
      const input = document.querySelector('${byId('discuss-input')}').getBoundingClientRect();
      const confirm = document.querySelector('${byId('doc-confirm')}').getBoundingClientRect();
      const bottom = document.querySelector('.terminal-drawer').getBoundingClientRect().top;
      const card = document.querySelector('${byId('decision-card')}');
      const fonts = ['discuss-input', 'doc-read', 'decision-option', 'decision-defer', 'doc-confirm']
        .map(id => parseFloat(getComputedStyle(document.querySelector('[data-testid="' + id + '"]')).fontSize));
      const before = chat.scrollTop;
      doc.scrollTop = doc.scrollHeight;
      return { pageOverflow: document.documentElement.scrollWidth - innerWidth,
        overflow: [chat, doc, card].map(el => el.scrollWidth - el.clientWidth), fonts,
        leftRight: chat.getBoundingClientRect().right, rightLeft: doc.getBoundingClientRect().left,
        scrolled: doc.scrollTop, independent: chat.scrollTop === before, chatRange: chat.scrollHeight - chat.clientHeight,
        inputBottom: input.bottom, confirmBottom: confirm.bottom, bottom };
    })()`);
    assert(layout.pageOverflow <= 1 && layout.overflow.every(v => v <= 1) && layout.leftRight <= layout.rightLeft,
      'long content must fit both columns in a narrow window', layout);
    assert(layout.fonts.every(size => size >= 12) && Math.max(layout.inputBottom, layout.confirmBottom) <= layout.bottom + 1,
      'discussion controls must be legible and remain above the collapsed terminal', layout);
    assert(layout.scrolled > 0 && layout.chatRange > 0 && layout.independent,
      'the document and discussion must scroll independently', layout);
    await shot('05-discussion-dark-narrow-long');
    await click(byId('decision-defer'));
    await waitFor(() => enabled('doc-confirm'), 'last decision action reachable in the narrow layout');
  } finally {
    await evalJs(`document.documentElement.dataset.theme = 'light'`);
    await rpc.call('resize-window', { width: bounds.width, height: bounds.height });
  }
}

async function testLegacyDiscussionMigration() {
  const partial = makeSession(1, '旧需求未完成', { guide: { goal: LEGACY_GUIDE.goal } });
  const complete = makeSession(2, '旧需求已完成', { guide: LEGACY_GUIDE, notes: '迁移时保留原始备注' });
  await resetScenario([partial, complete]);
  assert((await readText('doc-read')).includes(LEGACY_GUIDE.goal) && (await readGates()).dbDisabled,
    'incomplete legacy work must be readable without bypassing confirmation');
  await switchTo(complete);
  const doc = await readText('doc-read');
  const gate = await readGates();
  assert(Object.values(LEGACY_GUIDE).every(text => doc.includes(text)) && doc.includes(complete.notes)
    && gate.confirmed && !gate.dbDisabled, 'completed legacy work must migrate with all four answers and notes', { doc, gate });
  await openEmptyDbDesign();
  await waitPersisted(data => data.activeId === complete.id && data.sessions.find(s => s.id === complete.id)?.stage === 'dbDesign',
    'migrated requirement enters database design');
  await reloadRenderer();
  assert(await evalJs(`!!document.querySelector('.tab-db .db-empty')`) && !(await readGates()).dbDisabled,
    'reload must preserve access to the legacy design tab');
  await click('.wf-step', { text: '需求讨论' });
  assert(await readText('doc-read') === doc, 'reloading must not migrate the same document twice');
  assert(!(await getState()).calls.some(c => ['terminal:inject', 'terminal:analyze'].includes(c.channel)),
    'migration must not generate a new discussion or analysis');
  await shot('06-legacy-discussion');
}

async function assertCanceled(req) {
  const state = await getState();
  const entry = state.pending.find(p => p.requestId === req.requestId);
  const cancels = state.calls.filter(c => c.channel === 'terminal:cancel' && c.payload.requestId === req.requestId);
  assert(entry?.done && entry.cancelled && cancels.length === 1 && cancels[0].payload.sessionId === req.sessionId,
    'cancellation must target exactly the pending request and its session', { entry, cancels });
}

async function assertInterruptedDiscussion() {
  await waitFor(() => enabled('discuss-retry'), 'interrupted turn can be retried');
  const status = await evalJs(textOf(`${byId('discussion')} [role="status"]`));
  const gate = await readGates();
  assert(status.includes('上次讨论未完成') && !await evalJs(`!!document.querySelector('${byId('discussion')} [role="alert"]')`)
    && !await visible('discuss-stop') && await enabled('discuss-input') && !gate.canConfirm && gate.dbDisabled,
    'an interrupted turn must show a neutral retry status and block confirmation', { status, gate });
}

async function testDuplicateClickBusyCancel() {
  await resetScenario([makeSession(1, '重复点击')]);
  const injectCount = async () => (await getState()).calls.filter(c => c.channel === 'terminal:inject').length;
  await dblclick(byId('discuss-seed'));
  const seed = await waitDiscussionRequest('重复点击');
  const persisted = await waitPersisted(data => data.sessions[0]?.discussion?.messages.length === 1,
    'the user message is saved during the pending turn');
  const session = persisted.sessions[0];
  assert(session.status === 'idle' && !session.runningRequestId && !session.runningStage && !session.discussion.document
    && !('runningDraft' in session) && !('draftFailure' in session), 'transient request state must not be persisted', session);
  assert(await injectCount() === 1 && await enabled('discuss-stop'), 'rapid seed clicks must send exactly one request');
  await shot('08a-seed-busy');
  await click(byId('discuss-stop'));
  await waitTerminalReady();
  await assertCanceled(seed);
  assert(await evalJs("getComputedStyle(document.querySelector('.dc-pen')).animationName === 'none'"), 'canceled draft stops writing');
  await assertInterruptedDiscussion();
  assert(!await visible('doc-read'), 'canceling a first turn must not generate a document');
  await click(byId('discuss-retry'));
  const resumed = await waitDiscussionRequest('重复点击', '起草');
  assert(resumed.requestId !== seed.requestId, 'retry after cancel must use a new request ID');
  const saved = await finishTurn(resumed, reply(COUPON_DOC));
  assert(saved.messages.length === 2, 'retrying the seed must not duplicate its user message');
  const before = await injectCount();
  await dblclick(byId('discuss-scenario'));
  const scenario = await waitDiscussionRequest('场景推演');
  assert(await injectCount() === before + 1 && !await enabled('discuss-scenario') && !await enabled('doc-edit'),
    'the scenario shortcut must block duplicate requests and concurrent editing');
  await waitDocument(saved.document);
  await shot('08b-scenario-busy');
  await clickBusyCancel();
  await assertCanceled(scenario);
  await waitDocument(saved.document);
  await assertInterruptedDiscussion();
  const after = await waitDiscussion(d => d.retry.includes('场景推演'), 'canceled scenario can be retried');
  assert(after.version === saved.version && after.document === saved.document,
    'canceling the follow-up should preserve the last completed version', after);
  await click(byId('doc-edit'));
  await click(byId('doc-save'));
  const kept = await waitDiscussion(d => !d.retry && d.edit == null, 'explicit save abandons unfinished turn');
  assert(kept.version === saved.version && await enabled('doc-confirm') && !await visible('discuss-retry'),
    'saving the unchanged document must clear retry without creating another version', kept);
}

async function testWorkflowRunningMotion(record) {
  const sample = (label, duration = 3100) => evalJs(`new Promise(resolve => {
    const frames = [];
    const start = performance.now();
    function tick(now) {
      const badge = document.querySelector('.wf-step.active .wf-num');
      const ring = getComputedStyle(badge, '::before');
      const center = getComputedStyle(badge);
      const rect = badge.getBoundingClientRect();
      const animation = document.getAnimations().find(a => a.animationName === 'wfBreathe');
      frames.push({ time: now - start, currentTime: animation?.currentTime ?? null,
        ring: ring.transform, name: ring.animationName, opacity: Number(ring.opacity),
        shadow: ring.boxShadow, after: getComputedStyle(badge, '::after').content,
        center: center.transform, centerOpacity: center.opacity, text: badge.textContent.trim(),
        x: rect.x, y: rect.y, w: rect.width, h: rect.height });
      if (now - start < ${duration}) requestAnimationFrame(tick);
      else resolve(frames);
    }
    requestAnimationFrame(tick);
  })`).then(frames => {
    writeJson(path.join(TEST_DIR, `${slugify(currentTest.name)}-${label}.json`), frames);
    return frames;
  });
  try {
    await rpc.call('motion-preference', { value: 'no-preference' });
    await resetScenario([makeSession(1, '等待动效')]);
    const idle = await sample('idle', 250);
    assert(idle.every(f => f.text === '01' && f.name === 'none'), 'idle step must keep its number without a breathing light');
    await click(byId('discuss-seed'));
    await waitDiscussionRequest('等待动效');
    await waitFor(() => evalJs(`document.querySelector('.wf-step.running .wf-num')?.textContent.trim() === '…'`), 'running ellipsis');
    for (const [theme, preference] of [['light', 'no-preference'], ['dark', 'no-preference'], ['dark', 'reduce']]) {
      // 隔离呼吸灯本身，不触发整页主题切换动画。
      await evalJs(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
      await rpc.call('motion-preference', { value: preference });
      const label = preference === 'reduce' ? 'reduced' : theme;
      const frames = await sample(label);
      const first = frames[0];
      const times = frames.map(f => f.currentTime).filter(t => typeof t === 'number');
      const opacities = frames.map(f => f.opacity);
      const detail = { theme, preference, frames: frames.length,
        min: Math.min(...opacities), max: Math.max(...opacities), elapsed: times.at(-1) - times[0] };
      record.notes.push(JSON.stringify(detail));
      assert(detail.elapsed >= 2800 && detail.min < 0.22 && detail.max > 0.94,
        'breathing light must naturally complete a visible dim-to-bright cycle under both motion preferences', detail);
      const rising = frames.some((f, i) => i && f.opacity - frames[i - 1].opacity > 0.001);
      const falling = frames.some((f, i) => i && frames[i - 1].opacity - f.opacity > 0.001);
      assert(rising && falling, 'breathing light must fade both in and out', detail);
      assert(frames.every(f => f.name === 'wfBreathe' && f.ring === 'none' && f.text === '…' &&
        f.center === 'none' && f.centerOpacity === '1' && f.after === 'none' &&
        Math.abs(f.x - first.x) < 0.1 && Math.abs(f.y - first.y) < 0.1 && f.w === first.w && f.h === first.h),
        'breathing must change light only, never rotate, scale, fade the text or shift the layout', detail);
      assert(frames.every(f => f.shadow !== 'none'), 'breathing light must include a soft outer glow');
      if (preference === 'no-preference') {
        for (const [phase, condition] of [['bright', '> 0.95'], ['dim', '< 0.20']]) {
          await waitFor(() => evalJs(`Number(getComputedStyle(document.querySelector('.wf-step.running .wf-num'), '::before').opacity) ${condition}`), `${theme} breathing ${phase}`, 5000, 30);
          await shot(`08b-workflow-breathe-${theme}-${phase}`);
        }
      }
    }
    assert(await enabled('discuss-stop'), 'the composer must keep its stop control during the animation');
    await clickBusyCancel();
    assert(!await visible('discuss-stop'), 'cancel removes the composer stop control');
    const canceled = await sample('canceled', 250);
    assert(canceled.every(f => f.name === 'none' && f.currentTime === null && f.text === '01' && f.shadow === 'none'),
      'cancel must stop the breathing light and restore the number without residual glow');
  } finally {
    await evalJs(`document.documentElement.dataset.theme = 'light'`);
    await rpc.call('motion-preference', { value: null });
  }
}

async function testStaleCrossSessionDiscussion() {
  const a = makeSession(1, '会话A');
  const b = makeSession(2, '会话B');
  await resetScenario([a, b]);
  const original = await finishTurn(await sendDiscussion('整理会话A'), reply('# 文档A\n\n仅A可见的内容。', '已整理会话A。'));
  const canceled = await sendDiscussion('会话A尚未完成的补充');
  assert(canceled.sessionId === a.claudeId, 'discussion must be bound to A', canceled);
  await switchTo(b);
  await assertCanceled(canceled);
  const current = await sendDiscussion('整理会话B');
  assert(current.sessionId === b.claudeId && !current.payload.text.includes('仅A可见'), 'B must start with its own context', current);
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: a.claudeId, requestId: canceled.requestId,
    ok: true, text: json(reply('# 迟到的文档\n\n取消后的迟到内容', '迟到回复。')),
  } });
  assert(await busyHasCancel() && !await visible('doc-read') && !/仅A可见|取消后的迟到/.test(await bodyText()),
    'the late event for A must not interrupt B or publish a document');
  const result = await finishTurn(current, reply('# 文档B\n\n仅B可见的内容。', '已整理会话B。'));
  assert(result.version === 1 && result.messages.length === 2 && !json(result).includes('迟到'), 'B must contain only its own turn', result);
  await switchTo(a);
  await waitDocument(original.document);
  const saved = await waitDiscussion(d => d.document === original.document, 'A keeps its completed document');
  assert(saved.version === original.version && !/仅B可见|取消后的迟到/.test(json(saved)), 'A must discard the late reply', saved);
  await reloadRenderer();
  await waitDocument(original.document);
  assert(!/仅B可见|取消后的迟到/.test(await bodyText()), 'stale discussion must stay discarded after reload');
  await shot('09-stale-cross-session-discussion');
}

async function testStaleCrossSessionAnalysis() {
  const a = makeSession(1, '分析会话A', { guide: LEGACY_GUIDE });
  const b = makeSession(2, '分析会话B', { guide: LEGACY_GUIDE });
  await resetScenario([a, b]);
  await openEmptyDbDesign();
  await click('.db-empty .btn-primary');
  const req = await waitNewPending('analyze', 0);
  assert(req.sessionId === a.claudeId && req.stage === 'dbDesign', 'database analysis should be bound to A', req);
  await switchTo(b);
  await assertCanceled(req);
  await openEmptyDbDesign();
  await rpc.call('event', { event: {
    type: 'analysis', stage: 'dbDesign', sessionId: a.claudeId, requestId: req.requestId,
    ok: true, data: dbAdjustedContract(),
  } });
  assert(await evalJs(`!!document.querySelector('.db-empty') && !document.querySelector('.db-result')`),
    'stale analysis must not render a design in B');
  await switchTo(a);
  await openEmptyDbDesign();
  assert((await readMockSessions()).sessions.every(s => !s.stages.dbDesign.data), 'canceled analysis must not mutate either session');
  await click('.db-empty .btn-primary');
  const fresh = await waitNewPending('analyze', 0);
  assert(fresh.requestId !== req.requestId && fresh.sessionId === a.claudeId, 'retry must have a new identity for A', fresh);
  await completeAnalysis(fresh, dbFixtureContract());
  await waitFor(() => evalJs(`document.querySelectorAll('.db-result .er-node').length === 3`), 'fresh analysis rendered');
  const saved = await waitPersisted(data => data.sessions.find(s => s.id === a.id)?.stages.dbDesign.data?.tables.length === 3,
    'retry result persisted to A');
  assert(!saved.sessions.find(s => s.id === b.id).stages.dbDesign.data && !(await bodyText()).includes('t_refund'),
    'only the new analysis may land, only in A');
  await shot('10-stale-cross-session-analysis');
}

async function testResetDiscussion() {
  const session = makeSession(1, '清空讨论');
  await resetScenario([session]);
  await startQuestion();
  await click(byId('decision-defer'));
  await fill('discuss-input', '即将清空的输入');
  await waitDiscussion(d => d.history.length && d.input && d.decisions[0].status === 'deferred', 'discussion populated before reset');
  await click('.detail-header button[aria-label="清空当前需求全部内容"]');
  await waitTerminalReady();
  const data = await waitPersisted(d => d.sessions[0].claudeId !== session.claudeId, 'reset starts a new terminal session');
  const saved = data.sessions[0];
  const d = saved.discussion;
  assert(saved.id === session.id && saved.name === session.name && isUuid(saved.claudeId)
    && !d.messages.length && !d.history.length && !d.decisions.length && !d.input && !d.document && d.version === 0 && !d.confirmed,
    'reset must clear the discussion and preserve the requirement identity', saved);
  await reloadRenderer();
  assert(await enabled('discuss-seed') && !await visible('decision-records') && !await visible('doc-read')
    && (await readGates()).dbDisabled && (await getState()).terminal.sessionId === saved.claudeId,
    'reset must persist and return to an empty discussion on the new terminal');
  await shot('11-discussion-reset');
}

async function testThemeGradient(record) {
  await resetScenario([makeSession(1, '主题渐变')]);
  assert(await evalJs(`typeof document.startViewTransition === 'function'`),
    'Electron must support theme view transitions');
  try {
    // 本机开启减少动态效果；两种偏好都应保留用户明确要求的主题铺开效果。
    for (const preference of ['no-preference', 'reduce']) {
      await rpc.call('motion-preference', { value: preference });
      for (const mode of ['dark', 'light']) {
        await evalJs(`(() => {
          const probe = window.__themeMotionProbe = { frames: [], ticks: 0, gaps: [], done: false };
          const start = performance.now();
          let lastTick = -1;
          function sample(now) {
            probe.ticks++;
            const t = now - start;
            if (lastTick >= 0 && t - lastTick > 80) probe.gaps.push({ from: lastTick, to: t });
            lastTick = t;
            const animation = document.getAnimations().find(a => a.animationName === 'themeReveal');
            if (animation) {
              const style = getComputedStyle(document.documentElement, '::view-transition-new(root)');
              probe.frames.push({ time: t, found: true, progress: animation.effect.getComputedTiming().progress,
                maskPosition: style.maskPosition, maskImage: style.maskImage, duration: style.animationDuration });
            }
            if (t < 1200) requestAnimationFrame(sample);
            else probe.done = true;
          }
          requestAnimationFrame(sample);
          return true;
        })()`);
        await click('.theme-toggle');
        const probe = await waitFor(() => evalJs(`window.__themeMotionProbe?.done ? window.__themeMotionProbe : null`),
          `${preference}-${mode} theme capture`, 5000);
        const state = await evalJs(`(() => ({
          mode: document.documentElement.dataset.theme, saved: localStorage.getItem('mailuo.theme'),
          transitioning: document.documentElement.classList.contains('theme-transition'),
          background: getComputedStyle(document.querySelector('.app-shell')).backgroundImage,
          sidebar: getComputedStyle(document.querySelector('.sidebar')).backgroundColor,
          panel: getComputedStyle(document.querySelector('.detail-panel')).backgroundColor
        }))()`);
        const controls = await evalJs(`(() => {
          const el = document.querySelector('.main-stack .window-controls');
          return el ? { color: getComputedStyle(el).color,
            buttons: el.querySelectorAll('button').length,
            background: getComputedStyle(el.closest('.detail-header')).backgroundColor } : null;
        })()`);
        writeJson(path.join(TEST_DIR, `theme-${preference}-${mode}.json`), { ...probe, state, controls });
        const moving = probe.frames.filter(f => f.progress > 0.02 && f.progress < 0.98);
        const positions = new Set(moving.map(f => f.maskPosition));
        assert(positions.size >= 10 && moving.at(-1).time - moving[0].time >= 300,
          `${preference}-${mode}: theme must reveal gradually, not flash`,
          { frames: probe.frames, ticks: probe.ticks, gaps: probe.gaps });
        assert(controls?.buttons === 3 && (mode === 'dark'
          ? controls.background === 'rgb(40, 37, 47)' && controls.color === 'rgb(246, 239, 230)'
          : controls.background === 'rgb(255, 255, 255)' && controls.color === 'rgb(48, 45, 41)'),
          `${preference}-${mode}: window control buttons must follow the theme color`, controls);
        const first = probe.frames[0].maskPosition.split(' ').map(parseFloat);
        const last = probe.frames.at(-1).maskPosition.split(' ').map(parseFloat);
        assert(first[0] > last[0] + 80 && last[1] > first[1] + 80,
          `${preference}-${mode}: mask must travel from bottom left toward top right`, { first, last });
        assert(state.mode === mode && state.saved === mode && !state.transitioning,
          'theme must finish, persist, and release its transition state', state);
        if (mode === 'dark') {
          assert(state.background === 'none' && state.sidebar === 'rgb(34, 31, 40)'
            && state.panel === controls.background, 'dark sidebar and workspace use distinct solid surfaces', state);
          await shot(`theme-${preference}-dark`);
        }
        record.notes.push(`${preference}-${mode}: ${positions.size} intermediate mask positions`);
      }
    }
    await rpc.call('reload', {}, 30000);
    await waitRenderer();
    assert(await evalJs(`document.documentElement.dataset.theme === 'light'
      && !document.documentElement.classList.contains('theme-transition')`),
      'startup must restore the saved theme without replaying the transition');
  } finally {
    await rpc.call('motion-preference', { value: null });
  }
}

async function testTitlebarThemeMotion(record) {
  await evalJs(`localStorage.setItem('mailuo.theme', 'light')`);
  await resetScenario([makeSession(1, '标题栏主题动画')]);
  const light = [255, 255, 255];
  const dark = [40, 37, 47];
  const distance = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  try {
    for (const preference of ['no-preference', 'reduce']) {
      await rpc.call('motion-preference', { value: preference });
      for (const mode of ['dark', 'light']) {
        // 冻结真实 toggleTheme 创建的动画，捕捉同一张快照的起点、中途、终点。
        await evalJs(`(() => {
          const original = document.startViewTransition.bind(document);
          window.__restoreViewTransition = () => { document.startViewTransition = original; };
          window.__titlebarReady = false;
          document.startViewTransition = (...args) => {
            const transition = original(...args);
            transition.ready.then(() => {
              const animation = document.getAnimations().find(a => a.animationName === 'themeReveal');
              animation.pause();
              animation.currentTime = 0;
              window.__titlebarReady = true;
            });
            return transition;
          };
          return true;
        })()`);
        await click('.theme-toggle');
        await waitFor(() => evalJs(`window.__titlebarReady`), 'titlebar theme snapshot ready');
        const frames = await rpc.call('theme-titlebar-frames', { label: `${preference}-${mode}` });
        writeJson(path.join(TEST_DIR, `titlebar-${preference}-${mode}.json`), frames);
        const from = mode === 'dark' ? light : dark;
        const to = mode === 'dark' ? dark : light;
        assert(distance(frames[0].rgb, from) < 5,
          `${preference}-${mode}: buttons must retain the old theme at animation start`, frames);
        assert(distance(frames.at(-1).rgb, to) < 5,
          `${preference}-${mode}: buttons must reach the new theme with the page`, frames);
        assert(frames.slice(1, -1).some(f => distance(f.rgb, from) > 8 && distance(f.rgb, to) > 8),
          `${preference}-${mode}: buttons must be revealed through intermediate colors`, frames);
        await waitFor(() => evalJs(`!document.documentElement.classList.contains('theme-transition')`), 'titlebar animation finishes');
        await evalJs(`window.__restoreViewTransition()`);
        record.notes.push(`${preference}-${mode}: titlebar pixels ${frames.map(f => `${f.progress}:${f.rgb.join(',')}`).join(' / ')}`);
      }
    }
  } finally {
    await evalJs(`(() => {
      window.__restoreViewTransition?.();
      document.getAnimations().find(a => a.animationName === 'themeReveal')?.finish();
      return true;
    })()`);
    await rpc.call('motion-preference', { value: null });
  }
}

async function testWindowControls(record) {
  await resetScenario([makeSession(1, '窗口按钮')]);
  const layout = await evalJs(`(() => {
    const title = document.querySelector('.detail-panel > .detail-header');
    const buttons = [...title.querySelectorAll('.window-control')];
    return { top: title.getBoundingClientRect().top, sidebarTop: document.querySelector('.sidebar').getBoundingClientRect().top, drag: getComputedStyle(title).webkitAppRegion,
      controls: buttons.map(el => ({ label: el.getAttribute('aria-label'),
        drag: getComputedStyle(el).webkitAppRegion, height: el.getBoundingClientRect().height })) };
  })()`);
  assert(layout.top <= 10 && layout.sidebarTop <= 10 && layout.drag === 'drag' && layout.controls.length === 3
    && layout.controls.every(b => b.drag === 'no-drag' && b.height === 32),
    'detail header and sidebar sit inside top frame; header drags and controls stay clickable', layout);
  try {
    await click('.window-control[aria-label="最大化"]');
    await waitFor(async () => (await rpc.call('window-state')).maximized
      && await evalJs(`!!document.querySelector('.window-control[aria-label="还原"]')`), 'maximize and restore icon');
    await rpc.call('reload');
    await waitRenderer();
    await waitFor(() => evalJs(`!!document.querySelector('.window-control[aria-label="还原"]')`), 'reload restores maximized state');
    await click('.window-control[aria-label="还原"]');
    await waitFor(async () => !(await rpc.call('window-state')).maximized
      && await evalJs(`!!document.querySelector('.window-control[aria-label="最大化"]')`), 'restore and maximize icon');
    await click('.window-control[aria-label="最大化"]');
    await waitFor(async () => (await rpc.call('window-state')).maximized, 'maximize again');
    await rpc.call('restore-window');
    await waitFor(() => evalJs(`!!document.querySelector('.window-control[aria-label="最大化"]')`), 'system restore updates icon');
    await click('.window-control[aria-label="最小化"]');
    await waitFor(async () => (await rpc.call('window-state')).minimized, 'minimize actual fixture window');
  } finally {
    await rpc.call('restore-window');
  }
  await click('.window-control[aria-label="关闭"]');
  const state = await getState();
  assert(state.calls.some(c => c.channel === 'window:close'), 'close button reaches main through preload IPC');
  record.notes.push('Real minimize/maximize/restore and state events passed; close IPC recorded without ending fixture.');
  await shot('titlebar-window-controls');
}

async function testTerminalDrawerMotion(record) {
  await resetScenario([makeSession(1, '终端开合动效')]);
  const originalPreference = await evalJs(`matchMedia('(prefers-reduced-motion: reduce)').matches`);
  const captures = [];
  try {
    for (const preference of ['no-preference', 'reduce']) {
      await rpc.call('motion-preference', { value: preference });
      for (const opening of [true, false]) {
        const label = `${preference}-${opening ? 'expand' : 'collapse'}`;
        await evalJs(`(() => {
          const drawer = document.querySelector('.terminal-drawer');
          const terminal = document.querySelector('.xterm');
          const probe = window.__terminalMotionProbe = { frames: [], done: false,
            reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches };
          const start = performance.now();
          function sample(now) {
            const style = getComputedStyle(drawer);
            const rect = drawer.getBoundingClientRect();
            const screen = document.querySelector('.xterm-screen')?.getBoundingClientRect();
            probe.frames.push({ time: now - start, height: rect.height, top: rect.top,
              bottom: rect.bottom, duration: style.transitionDuration,
              terminalSame: terminal === document.querySelector('.xterm'),
              screenHeight: screen?.height || 0 });
            if (now - start < 900) requestAnimationFrame(sample);
            else probe.done = true;
          }
          requestAnimationFrame(sample);
          return true;
        })()`);
        // 右上角按钮控制抽屉开合。
        await click('.terminal-toggle');
        const probe = await waitFor(() => evalJs(`window.__terminalMotionProbe?.done ? window.__terminalMotionProbe : null`),
          `${label} terminal frame capture`, 5000);
        writeJson(path.join(TEST_DIR, `${slugify(currentTest.name)}-${label}-motion.json`), probe);
        const middle = probe.frames.filter(f => f.height > 45 && f.height < 295);
        const details = { label, originalPreference, reducedMotion: probe.reducedMotion,
          frames: probe.frames.length, duration: probe.frames.at(-1).duration,
          intermediateHeights: new Set(middle.map(f => Math.round(f.height))).size,
          middleDuration: middle.length ? middle.at(-1).time - middle[0].time : 0,
          minHeight: Math.min(...probe.frames.map(f => f.height)),
          maxHeight: Math.max(...probe.frames.map(f => f.height)),
          finalHeight: probe.frames.at(-1).height };
        captures.push({ details, frames: probe.frames, opening });
        record.notes.push(`terminal motion ${JSON.stringify(details)}`);
      }
    }
  } finally {
    await rpc.call('motion-preference', { value: null });
  }
  for (const { details, frames, opening } of captures) {
    assert(details.intermediateHeights >= 6 && details.middleDuration >= 150,
      `${details.label}: terminal must slide through multiple heights, not flash`, details);
    assert(Math.abs(details.finalHeight - (opening ? 300 : 0)) < 2,
      `${details.label}: terminal must reach its intended height`, details);
    assert(details.minHeight >= 0 && details.maxHeight <= 301,
      `${details.label}: height motion must not overshoot`, details);
    assert(frames.every(f => f.terminalSame && f.screenHeight > 80),
      `${details.label}: terminal must remain mounted and usable throughout motion`, details);
    assert(Math.max(...frames.map(f => f.screenHeight)) - Math.min(...frames.map(f => f.screenHeight)) < 2,
      `${details.label}: terminal content must keep its size throughout motion`, details);
    assert(Math.max(...frames.map(f => f.bottom)) - Math.min(...frames.map(f => f.bottom)) < 2,
      `${details.label}: terminal bottom must remain anchored`, details);
  }
}

async function testDrawerDragCollapseResize(record) {
  await resetScenario([makeSession(1, '抽屉布局')]);
  const initialCollapsed = await evalJs(`document.querySelector('.terminal-drawer').classList.contains('collapsed')`);
  assert(initialCollapsed, 'drawer should default to collapsed');

  // 等待实际高度就位，再验证拖动与手动折叠。
  await click('.terminal-toggle');
  await waitFor(() => evalJs(`Math.abs(document.querySelector('.terminal-drawer').getBoundingClientRect().height - 300) < 1`),
    'terminal expansion settles');
  const before = await evalJs(`(() => {
    const rect = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { width: Math.round(r.width), height: Math.round(r.height), top: Math.round(r.top) }; };
    return { drawer: rect('.terminal-drawer'), body: rect('.td-body'), xterm: rect('.xterm-screen') };
  })()`);
  assert(before.drawer.height >= 295 && before.drawer.height <= 305, 'drawer should start at ~300px', before);

  await rpc.call('drag', { selector: '.td-resize', dx: 0, dy: -80, steps: 10 });
  await sleep(250);
  const dragged = await evalJs(`(() => { const r = document.querySelector('.terminal-drawer').getBoundingClientRect(); return { height: Math.round(r.height) }; })()`);
  assert(dragged.height > before.drawer.height + 40, 'dragging the resize bar up should increase the drawer height', { before, dragged });

  await click('.terminal-toggle');
  await waitFor(() => evalJs(`Math.abs(document.querySelector('.terminal-drawer').getBoundingClientRect().height) < 1`),
    'terminal collapse settles');
  const collapsed = await evalJs(`(() => {
    const drawer = document.querySelector('.terminal-drawer');
    const d = drawer.getBoundingClientRect();
    const body = document.querySelector('.td-body');
    const b = body ? body.getBoundingClientRect() : null;
    const x = document.querySelector('.xterm-screen');
    const xr = x ? x.getBoundingClientRect() : null;
    return {
      collapsed: drawer.classList.contains('collapsed'),
      drawerHeight: Math.round(d.height),
      bodyHeight: b ? Math.round(b.height) : null,
      xterm: xr ? { width: Math.round(xr.width), height: Math.round(xr.height) } : null
    };
  })()`);
  assert(collapsed.collapsed, 'drawer did not enter the collapsed state', collapsed);
  assert(collapsed.drawerHeight === 0, 'hidden terminal must take no space', collapsed);
  assert(collapsed.bodyHeight >= 200, 'collapsed drawer must keep the terminal body laid out at its target height', collapsed);
  assert(collapsed.xterm && collapsed.xterm.width > 200 && collapsed.xterm.height > 80, 'xterm must keep a real size while collapsed', collapsed);
  const resizeState1 = await getState();
  const resizes1 = resizeState1.calls.filter((c) => c.channel === 'terminal:resize');
  assert(resizes1.length >= 1, 'expected xterm resize callbacks');
  const last1 = resizes1[resizes1.length - 1].payload;
  assert(last1.cols > 20 && last1.rows > 5, 'xterm must not collapse to zero rows while the drawer is collapsed', last1);
  await shot('12-drawer-collapsed');

  const widthBefore = collapsed.xterm.width;
  await rpc.call('resize-window', { width: 1000, height: 720 });
  await sleep(900);
  const afterWindow = await evalJs(`(() => {
    const x = document.querySelector('.xterm-screen');
    const r = x ? x.getBoundingClientRect() : null;
    return { xterm: r ? { width: Math.round(r.width), height: Math.round(r.height) } : null, collapsed: document.querySelector('.terminal-drawer').classList.contains('collapsed') };
  })()`);
  assert(afterWindow.xterm && afterWindow.xterm.width < widthBefore - 40, 'xterm should resize when the window narrows while collapsed', { widthBefore, afterWindow });
  assert(afterWindow.collapsed, 'drawer should remain collapsed during window resize');
  const resizeState2 = await getState();
  const resizes2 = resizeState2.calls.filter((c) => c.channel === 'terminal:resize');
  const last2 = resizes2[resizes2.length - 1].payload;
  assert(last2.cols > 10 && last2.rows > 5, 'xterm resize while collapsed must keep usable cols/rows', last2);

  await click('.terminal-toggle');
  await sleep(450);
  const expanded = await evalJs(`(() => {
    const drawer = document.querySelector('.terminal-drawer');
    const d = drawer.getBoundingClientRect();
    const x = document.querySelector('.xterm-screen');
    const r = x ? x.getBoundingClientRect() : null;
    return { collapsed: drawer.classList.contains('collapsed'), height: Math.round(d.height), xterm: r ? { width: Math.round(r.width), height: Math.round(r.height) } : null };
  })()`);
  assert(!expanded.collapsed, 'drawer did not expand again', expanded);
  assert(expanded.height > 200, 'expanded drawer height was not restored', expanded);
  assert(expanded.xterm && expanded.xterm.height > 80, 'xterm height not restored after expanding', expanded);
  const dockLayout = await evalJs(`(() => {
    const dock = document.querySelector('.stage-dock-wrap').getBoundingClientRect();
    const drawer = document.querySelector('.terminal-drawer').getBoundingClientRect();
    const header = document.querySelector('.detail-header').getBoundingClientRect();
    return { top: dock.top, bottom: dock.bottom, drawerTop: drawer.top, headerBottom: header.bottom };
  })()`);
  assert(dockLayout.top >= dockLayout.headerBottom - 1 && dockLayout.bottom <= dockLayout.drawerTop + 1,
    'stage navigation must remain visible above the expanded terminal', dockLayout);
  record.notes.push(`drawer before=${JSON.stringify(before)} dragged=${dragged.height} collapsed=${JSON.stringify(collapsed)} window=${JSON.stringify(afterWindow)} expanded=${JSON.stringify(expanded)}`);
  await shot('13-drawer-expanded');
  await rpc.call('drag', { selector: '.td-resize', dx: 0, dy: -400, steps: 10 });
  const tallHeight = await evalJs(`document.querySelector('.terminal-drawer').getBoundingClientRect().height`);
  await rpc.call('resize-window', { width: 980, height: 640 });
  await sleep(500);
  const resizedDock = await evalJs(`(() => {
    const dock = document.querySelector('.stage-dock-wrap').getBoundingClientRect();
    const drawer = document.querySelector('.terminal-drawer').getBoundingClientRect();
    const header = document.querySelector('.detail-header').getBoundingClientRect();
    return { top: dock.top, bottom: dock.bottom, drawerTop: drawer.top, headerBottom: header.bottom };
  })()`);
  assert(resizedDock.top >= resizedDock.headerBottom - 1 && resizedDock.bottom <= resizedDock.drawerTop + 1,
    'stage navigation must remain visible after shrinking a window with a tall terminal', resizedDock);
  await rpc.call('drag', { selector: '.td-resize', dx: 0, dy: -40, steps: 5 });
  await rpc.call('resize-window', { width: 1000, height: 720 });
  await sleep(500);
  const restoredHeight = await evalJs(`document.querySelector('.terminal-drawer').getBoundingClientRect().height`);
  assert(Math.abs(restoredHeight - tallHeight) < 2,
    'dragging against the reduced window limit should preserve the preferred terminal height', { tallHeight, restoredHeight });
}

async function testSidebarPhysicalCollapse(record) {
  await resetScenario([makeSession(1, '侧栏收起')]);
  const read = () => evalJs(`(() => {
    const sb = document.querySelector('.sidebar');
    const ms = document.querySelector('.main-stack');
    const sr = sb.getBoundingClientRect();
    const mr = ms.getBoundingClientRect();
    return {
      sidebar: { left: Math.round(sr.left), right: Math.round(sr.right), width: Math.round(sr.width) },
      main: { left: Math.round(mr.left), width: Math.round(mr.width) },
      marginLeft: getComputedStyle(sb).marginLeft
    };
  })()`);
  const open = await read();
  assert(open.sidebar.left >= -1 && Math.abs(open.sidebar.width - 232) < 3, 'sidebar should be open at 232px', open);
  // 需求侧栏的开合滑动与终端抽屉一样，在系统「减少动态效果」下也必须保留（用户明确要求）。
  const originalMotion = await evalJs(`matchMedia('(prefers-reduced-motion: reduce)').matches`);
  await rpc.call('motion-preference', { value: 'reduce' });
  await evalJs(`(() => {
    const sb = document.querySelector('.sidebar');
    const probe = window.__sidebarMotionProbe = { frames: [], done: false };
    const start = performance.now();
    function sample(now) {
      probe.frames.push({ time: now - start, marginLeft: getComputedStyle(sb).marginLeft });
      if (now - start < 700) requestAnimationFrame(sample);
      else probe.done = true;
    }
    requestAnimationFrame(sample);
    return true;
  })()`);
  await click('.menu-btn');
  const motion = await waitFor(() => evalJs(`window.__sidebarMotionProbe?.done ? window.__sidebarMotionProbe : null`), 'sidebar motion frames', 5000);
  const distinctMargin = new Set(motion.frames.map(f => Math.round(parseFloat(f.marginLeft)))).size;
  assert(distinctMargin > 3, 'sidebar should keep its slide animation under prefers-reduced-motion', { distinctMargin, frames: motion.frames.length });
  record.notes.push(`sidebar reduced-motion frames=${motion.frames.length} distinctMarginLeft=${distinctMargin}`);
  const closed = await read();
  assert(Math.abs(parseFloat(closed.marginLeft) + closed.sidebar.width) <= 2 && closed.sidebar.right <= 12,
    'sidebar should slide out of the main layout after the collapse animation', closed);
  assert(Math.abs(closed.main.left - 10) <= 2, 'collapsed canvas should retain its 10px outer margin', closed);
  assert(closed.main.width - open.main.width >= open.sidebar.width - 12,
    'main stack should reclaim the sidebar space while retaining the outer margin', { open, closed });
  await shot('14-sidebar-collapsed');
  await click('.menu-btn');
  await sleep(450);
  const reopened = await read();
  assert(reopened.sidebar.left >= -1 && Math.abs(reopened.sidebar.width - 232) < 3, 'sidebar should reopen to 232px', reopened);
  await rpc.call('motion-preference', { value: originalMotion ? 'reduce' : 'no-preference' });
  record.notes.push(`open=${JSON.stringify(open)} closed=${JSON.stringify(closed)} reopened=${JSON.stringify(reopened)}`);
}

async function testPersistenceReloadDiscussion() {
  await resetScenario([makeSession(1, '讨论持久化')]);
  const original = await finishTurn(await sendDiscussion('先限制每单最多 3 张券'), limitReply('3 张'));
  const refund = {
    key: 'order.refund.coupon', question: '退款后是否返还券？', why: '影响退款流程',
    options: [{ label: '原路返还', desc: '恢复可用' }, { label: '直接作废', desc: '不再使用' }],
  };
  const req = await sendDiscussion('补充退款流程');
  const snapshot = await finishTurn(req, { ...reply(`${original.document}\n\n允许申请退款。`, '已增加退款流程。'), question: refund });
  const input = '保留还没发出的讨论';
  const edit = `${snapshot.document}\n\n尚未保存的正文。`;
  await fill('discuss-input', input);
  await click(byId('doc-edit'));
  await fill('doc-input', edit);
  await waitDiscussion(d => d.edit === edit && d.input === input, 'local composer and editor saved separately');
  await shot('15-before-reload');
  const starts = async () => (await getState()).calls.filter(c => c.channel === 'terminal:start').length;
  const before = await starts();
  await reloadRenderer();
  assert(await starts() > before && !await busyHasCancel(), 'reload should reconnect without restoring an in-flight request');
  assert(await readValue('doc-input') === edit && await readValue('discuss-input') === input && !await enabled('discuss-send'),
    'both unsaved text buffers must be restored after reload');
  await click(byId('doc-cancel'));
  await waitDocument(snapshot.document);
  await waitVisible('decision-card');
  const restored = await waitDiscussion(d => d.edit == null, 'cancel stale edit after reload');
  assert(restored.version === snapshot.version && restored.history[0].document === original.document
    && json(restored.messages) === json(snapshot.messages) && restored.decisions.some(x => x.key === LIMIT.key && x.answer === '3 张')
    && restored.decisions.some(x => x.key === refund.key && x.status === 'open'),
    'reload must preserve the exchanges, confirmed decision, open question and history', restored);
  assert((await readText('decision-card')).includes(refund.question) && !(await readText('decision-card')).includes('推荐'),
    'restored options must not invent a recommendation');
  await click(byId('decision-option'), { text: '原路返还' });
  await click(byId('decision-submit'));
  const follow = await waitDiscussionRequest(refund.question, '原路返还');
  const final = await finishTurn(follow, reply(`${snapshot.document}\n\n退款后原路返还券。`));
  assert(final.input === input && final.decisions.some(x => x.key === refund.key && x.answer === '原路返还' && x.status === 'confirmed'),
    'the restored question must still accept an answer without losing typed input', final);
  await shot('16-after-reload');
}

async function testKeyboardNavigation() {
  await resetScenario([makeSession(1, '键盘导航')]);
  // sendInputEvent 的 Space keyup 可以激活原生按钮，Enter 用于输入框自己的 keydown 处理。
  const activate = async name => {
    const focused = await evalJs(`(() => {
      const button = document.querySelector('${byId(name)}');
      button?.focus();
      return button?.tagName === 'BUTTON' && button.tabIndex >= 0 && button === document.activeElement;
    })()`);
    assert(focused, `${name} must be a focusable native button`);
    await key('Space');
  };
  await fill('discuss-input', '讨论叠加用券');
  await key('Enter', ['shift']);
  assert((await pendingRequests('inject')).length === 0, 'Shift+Enter must not submit');
  await key('Enter');
  await finishTurn(await waitDiscussionRequest('讨论叠加用券'), QUESTION_REPLY);
  await activate('decision-option');
  await evalJs(`document.querySelector('${byId('decision-input')}').focus()`);
  assert(await enabled('decision-submit'), 'tabbing past the custom input keeps the selected option');
  await activate('decision-submit');
  await finishTurn(await waitDiscussionRequest('3 张'), limitReply('3 张'));
  await activate('doc-edit');
  await waitFor(() => evalJs(`document.activeElement.matches('${byId('doc-input')}')`), 'keyboard editing focuses the document');
  const edited = `${limitReply('3 张').document}\n\n退款可退券。`;
  await fill('doc-input', edited);
  await key('S', ['control']);
  await waitDocument(edited);
  await waitDiscussion(d => d.document === edited && d.edit == null, 'Ctrl+S saved Markdown');
  await activate('doc-history');
  await waitVisible('doc-restore');
  await evalJs(`document.querySelector('${byId('doc-current')}').focus()`);
  await key('Escape');
  await waitFor(async () => !await visible('doc-restore'), 'Escape closes the history preview');
  await waitDocument(edited);
  await shot('17-keyboard-navigation');
}

async function testRequestIdProtocol() {
  const session = makeSession(1, '请求协议');
  await resetScenario([session]);
  const req = await sendDiscussion('每笔最多用 3 张券');
  assert(req.requestIdProvided && isUuid(req.payload.requestId) && req.sessionId === session.claudeId,
    'terminal:inject requires a renderer UUID paired with the active session', req);
  const wrongId = randomUUID();
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: req.sessionId, requestId: wrongId,
    ok: true, text: json(reply('# 错误请求 ID 的回复', '错误请求 ID 的消息。')),
  } });
  // 在真实请求仍挂起时测试夹具的精确匹配，避免空队列让此断言虚假通过。
  const rejected = await rpc.call('complete', { kind: 'discussion', requestId: wrongId, text: 'wrong id' })
    .then(() => false, e => e.message.includes('no pending'));
  assert(rejected, 'fixture must reject an unknown ID even when another request is pending');
  const persisted = await waitPersisted(data => data.sessions[0]?.discussion?.messages.length === 1, 'pending turn saved');
  assert(persisted.sessions[0].status === 'idle' && !persisted.sessions[0].runningRequestId
    && await busyHasCancel() && !(await bodyText()).includes('错误请求 ID'), 'wrong ID must not land or release the pending request', persisted);
  const doc = await finishTurn(req, limitReply('3 张'));
  await confirmDocument();
  await click('.db-empty .btn-primary');
  const analysis = await waitNewPending('analyze', 0);
  assert(analysis.requestIdProvided && isUuid(analysis.payload.requestId) && analysis.requestId !== req.requestId
    && analysis.sessionId === req.sessionId && analysis.stage === 'dbDesign', 'analysis needs a fresh UUID in the same session', analysis);
  const notes = analysis.payload.context.notes;
  assert(notes.includes(doc.document) && notes.includes(LIMIT.question) && notes.includes('3 张'),
    'database analysis must carry the confirmed document and business decision', { notes });
  await rpc.call('event', { event: {
    type: 'analysis', stage: 'dbDesign', sessionId: analysis.sessionId, requestId: req.requestId,
    ok: true, data: dbAdjustedContract(),
  } });
  assert(await busyHasCancel() && await evalJs(`!!document.querySelector('.db-skeleton')`), 'a previous ID cannot finish a new analysis');
  await completeAnalysis(analysis, dbFixtureContract());
  await waitTerminalReady();
  await waitPersisted(({ sessions }) => !sessions[0].runningRequestId && sessions[0].stages.dbDesign.data?.tables.length === 3,
    'analysis result persisted with no outstanding request ID');
  await shot('18-request-id-protocol');
}

async function testReloadDuringPendingDiscussion(record) {
  await resetScenario([makeSession(1, '发送中刷新')]);
  const saved = await finishTurn(await sendDiscussion('起草优惠券方案'), reply(COUPON_DOC));
  const text = '补充刷新后的使用规则';
  const old = await sendDiscussion(text);
  await shot('19-pending-before-reload');
  await reloadRenderer();
  assert(!await busyHasCancel() && await enabled('discuss-input'), 'reload must not restore an ownerless running state');
  await waitDocument(saved.document);
  await assertCanceled(old);
  const state = await getState();
  assert(!state.calls.some(c => c.channel === 'terminal:stop'), 'renderer reload must not kill the native terminal');
  assert(state.emitted.filter(e => e.requestId === old.requestId).every(e => !e.ok), 'old request unexpectedly completed with success');
  await assertInterruptedDiscussion();
  await click(byId('discuss-retry'));
  const next = await waitDiscussionRequest(text);
  assert(isUuid(next.requestId) && next.requestId !== old.requestId && next.sessionId === old.sessionId,
    'retry must reuse the same terminal with a new request UUID', next);
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: old.sessionId, requestId: old.requestId,
    ok: true, text: json(reply('# 刷新前的迟到文档', '刷新前的迟到消息。')),
  } });
  assert(await busyHasCancel() && !(await bodyText()).includes('刷新前的迟到'), 'late old reply must not release or contaminate the retry');
  const final = await finishTurn(next, limitReply('3 张'));
  assert(final.version === saved.version + 1 && final.history[0].document === saved.document && !json(final).includes('刷新前的迟到')
    && final.messages.length === saved.messages.length + 2 && !final.retry,
    'only the new reply may advance the restored document', final);
  record.notes.push(`old request ${old.requestId} canceled, new request ${next.requestId} completed on the same PTY`);
  await shot('20-reloaded-discussion-retry');
}

/* ---------------- 数据库表设计（dbDesign） ---------------- */
function dbField(name, type, comment, extra = {}) {
  return { name, type, nullable: true, default: '', pk: false, autoIncrement: false, unique: false, comment: comment || '', ...extra };
}
function dbFixtureContract() {
  const t = (id, comment, status, fields) => ({ id, name: id, comment, purpose: comment, status, fields, indexes: [] });
  return {
    dialect: 'mysql',
    summary: '下单叠加优惠券 · 库表设计',
    openQuestions: ['优惠券是否允许跨订单累加'],
    openQuestionOptions: [
      {
        question: '优惠券是否允许跨订单累加',
        why: '影响优惠核销与分摊明细表设计',
        options: [
          { label: '不允许跨订单累加', desc: '单笔订单独立核销，模型简单', suggested: true },
          { label: '允许跨订单累加', desc: '需引入核销分摊流水表', suggested: false },
        ],
      },
    ],
    tables: [
      t('t_sku', '商品 SKU', 'existing', [
        dbField('id', 'BIGINT', '主键', { pk: true, autoIncrement: true, nullable: false }),
        dbField('sku_name', 'VARCHAR(128)', 'SKU 名称'),
      ]),
      t('t_order', '订单主表', 'modified', [
        dbField('id', 'BIGINT', '主键', { pk: true, autoIncrement: true, nullable: false }),
        dbField('order_no', 'VARCHAR(32)', '订单号', { unique: true, nullable: false }),
        dbField('coupon_count', 'INT', '使用的优惠券数量', { default: '0' }),
      ]),
      t('t_order_item', '订单明细', 'new', [
        dbField('id', 'BIGINT', '主键', { pk: true, autoIncrement: true, nullable: false }),
        dbField('order_id', 'BIGINT', '订单 ID（引用 t_order.id）', { nullable: false }),
        dbField('sku_id', 'BIGINT', 'SKU ID（引用 t_sku.id）', { nullable: false }),
      ]),
    ],
    relations: [
      { id: 'rel_order_item_order', from: { table: 't_order_item', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'cascade', desc: '订单删除时级联删除明细（应用层）' },
      { id: 'rel_order_item_sku', from: { table: 't_order_item', columns: ['sku_id'] }, to: { table: 't_sku', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '被引用的 SKU 不允许删除' },
      { id: 'rel_order_sku', from: { table: 't_order', columns: [] }, to: { table: 't_sku', columns: [] }, cardinality: 'N:M', kind: 'indirect', onDelete: 'none', desc: '经订单明细间接关联' },
    ],
  };
}
function dbAdjustedContract() {
  const c = dbFixtureContract();
  const order = c.tables.find((x) => x.id === 't_order');
  const coupon = order.fields.find((f) => f.name === 'coupon_count');
  coupon.comment = '已用优惠券数量';
  coupon.default = '1';
  order.fields.push(dbField('refund_status', 'TINYINT', '退款状态 0-无 1-申请中 2-已退款', { default: '0' }));
  c.tables.push({ id: 't_refund', name: 't_refund', comment: '退款单', purpose: '退款单', status: 'new', indexes: [], fields: [
    dbField('id', 'BIGINT', '主键', { pk: true, autoIncrement: true, nullable: false }),
    dbField('order_id', 'BIGINT', '订单 ID（引用 t_order.id）', { nullable: false }),
  ] });
  c.relations.push({ id: 'rel_refund_order', from: { table: 't_refund', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '退款单引用订单' });
  return c;
}

async function testDbDesignTab() {
  await resetScenario([makeSession(1, '下单叠加优惠券')]);

  // 先实际点击锁定的 Tab，再通过讨论和文档确认进入。旧需求另有独立迁移用例。
  const locked = await evalJs(`(() => { const b = document.querySelectorAll('.wf-step')[1]; return { disabled: b.disabled, cls: b.className, title: b.title }; })()`);
  assert(locked.disabled && /locked/.test(locked.cls) && locked.title.includes('确认需求文档'),
    'database design must explain the document confirmation prerequisite', locked);
  await click('.wf-step', { text: '数据库表设计' });
  assert(await visible('discussion') && !await evalJs(`!!document.querySelector('.tab-db')`), 'locked tab must not leave the discussion');
  const doc = await finishTurn(await sendDiscussion('每笔订单最多使用 3 张券'), limitReply('3 张'));
  await confirmDocument();
  await openEmptyDbDesign();
  const steps = await evalJs(`[...document.querySelectorAll('.wf-step .wf-label')].map((n) => n.textContent.trim())`);
  assert(steps.join('/') === '需求讨论/数据库表设计/功能代码设计/拆分任务/功能实现', 'stepper lists all five stages in order', { steps });
  const primary = String(await evalJs(`(document.querySelector('.stage-dock .btn-primary, .detail-header .btn-primary') || {}).textContent || ''`)).trim();
  assert(primary.includes('生成表设计'), 'stage dock primary button should offer generation', { primary });
  await shot('17-db-design-empty');

  // 2. 生成：只读分析请求携带目标方言；骨架屏可见；结果落地后 ER / 关联 / DDL 同步渲染
  await click('.db-empty .btn-primary');
  const req = await waitNewPending('analyze', 0);
  assert(req.stage === 'dbDesign' && req.payload.context.notes.includes(doc.document), 'generation must use the confirmed document', { req });
  assert(req.payload?.context?.dbDialect === 'mysql' && req.payload?.context?.dbAdjust === undefined, 'first generation must not carry an adjust payload', { context: req.payload?.context });
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-skeleton')`), 'generation skeleton');
  await completeAnalysis(req, dbFixtureContract());
  await waitFor(() => evalJs(`document.querySelectorAll('.tab-db .db-canvas-body svg .er-node').length === 3`), 'ER graph renders 3 tables');
  const relRows = await evalJs(`document.querySelectorAll('.db-relations tbody tr[data-rel]').length`);
  assert(relRows === 3, 'relations table should list 3 relations', { relRows });
  const oqCheck = await evalJs(`(() => {
    const oq = document.querySelector('.db-open-questions');
    const wb = document.querySelector('.db-workbench');
    return {
      insideRelations: !!document.querySelector('.db-relations .db-open-questions'),
      beforeWorkbench: !!(oq && wb && (oq.compareDocumentPosition(wb) & Node.DOCUMENT_POSITION_FOLLOWING)),
      standaloneItems: Array.from(document.querySelectorAll('.db-open-questions .db-open-questions-list li')).map((li) => li.querySelector('.db-oq-text')?.textContent?.trim() || ''),
      optionCount: document.querySelectorAll('.db-open-questions [data-testid="db-oq-option"]').length,
      hasSuggested: !!document.querySelector('.db-open-questions .db-oq-badge'),
    };
  })()`);
  assert(
    !oqCheck.insideRelations
      && oqCheck.beforeWorkbench
      && oqCheck.standaloneItems.length === 1
      && oqCheck.standaloneItems[0] === '优惠券是否允许跨订单累加'
      && oqCheck.optionCount === 2
      && oqCheck.hasSuggested,
    'open questions should render at the top before workbench with multi-options and recommended badge',
    oqCheck,
  );
  const ddlText = String(await evalJs(`document.querySelector('.db-ddl-body')?.textContent || ''`));
  assert(ddlText.includes('CREATE TABLE `t_order`') && !ddlText.includes('FOREIGN KEY'), 'DDL should be MySQL without physical foreign keys', { ddlText: ddlText.slice(0, 200) });
  await waitPersisted((d) => d.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.data?.tables?.length === 3, 'dbDesign contract persisted');
  const stepNums = await evalJs(`[...document.querySelectorAll('.wf-step .wf-num')].map((n) => n.textContent.trim())`);
  assert(stepNums[0] === '✓', 'confirmed discussion should be marked as done', { stepNums });
  await shot('17-db-design-result');

  // 3. 表清单选择 → 表详情；编辑模式可进可退
  await click('.db-item[title^="t_order ·"]');
  await waitFor(() => evalJs(`(document.querySelector('.db-detail .db-detail-name')?.textContent || '').includes('t_order')`), 'table detail follows list selection');
  const fieldRows = await evalJs(`document.querySelectorAll('.db-detail .db-grid tbody tr').length`);
  assert(fieldRows === 3, 't_order detail should list 3 fields', { fieldRows });
  await click('.edit-toggle button');
  await waitFor(() => evalJs(`document.querySelectorAll('.db-detail .db-grid input.cell').length >= 3`), 'edit mode renders inputs');
  await click('.edit-toggle button');
  await waitFor(() => evalJs(`document.querySelectorAll('.db-detail .db-grid input.cell').length === 0`), 'edit mode exits without changes');

  // 3b. 全屏查看：画布切为固定浮层铺满窗口；Esc 退出后回到嵌入状态
  await click('.db-canvas-tools .btn-icon-small[title^="全屏查看"]');
  await waitFor(() => evalJs(`!!document.querySelector('.db-canvas.db-fs')`), 'fullscreen canvas');
  const fsRect = await evalJs(`(() => { const r = document.querySelector('.db-canvas.db-fs').getBoundingClientRect(); return { w: r.width, h: r.height, iw: innerWidth, ih: innerHeight, x: r.left, y: r.top }; })()`);
  assert(fsRect.w >= fsRect.iw - 40 && fsRect.h >= fsRect.ih - 40 && fsRect.x >= 0 && fsRect.y >= 0, 'fullscreen canvas should cover the window', fsRect);
  await shot('17-db-design-fullscreen');
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector('.db-canvas.db-fs')`), 'Esc leaves fullscreen');

  // 4. 调整设计：请求携带指令 + 当前契约；返回后出现变更摘要并增量更新 ER
  await evalJs(`(() => { const i = document.querySelector('.db-adjust-input'); i.value = '增加退款单表'; i.dispatchEvent(new Event('input', { bubbles: true })); return i.value; })()`);
  await waitFor(() => evalJs(`!document.querySelector('.db-adjust .btn-primary')?.disabled`), 'adjust button enabled');
  await click('.db-adjust .btn-primary');
  const req2 = await waitNewPending('analyze', 0);
  assert(req2.stage === 'dbDesign' && req2.payload?.context?.dbAdjust === '增加退款单表', 'adjust should carry the instruction', { context: req2.payload?.context });
  assert(req2.payload?.context?.dbDesign?.tables?.length === 3, 'adjust should carry the current contract', { context: req2.payload?.context });
  await completeAnalysis(req2, dbAdjustedContract());
  await waitFor(() => evalJs(`!!document.querySelector('.change-card')`), 'change summary card appears');
  const changeText = String(await evalJs(`document.querySelector('.change-card')?.innerText || ''`));
  assert(changeText.includes('新增 1 表') && changeText.includes('t_refund') && changeText.includes('refund_status') && changeText.includes('coupon_count'),
    'change summary lists the new table, added field and modified field', { changeText });
  await waitFor(() => evalJs(`document.querySelectorAll('.tab-db .db-canvas-body svg .er-node').length === 4`), 'ER graph renders the new table');
  const anchorCheck = await evalJs(`(() => {
    const parseTranslate = (s) => {
      const m = String(s || '').match(/translate\\(\\s*([\\d.-]+)[,\\s]+([\\d.-]+)\\s*\\)/);
      return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
    };
    const rowCenterY = (tableId, field) => {
      const node = document.querySelector('.er-node[data-id="' + tableId + '"]');
      const tr = parseTranslate(node?.getAttribute('transform'));
      const idx = Array.from(node?.querySelectorAll('.er-field-row[data-field]') || []).findIndex(r => r.getAttribute('data-field') === field);
      if (!tr || idx < 0) return null;
      return tr.y + 26 + idx * 17 + 8.5;
    };
    const check = (relId, fromT, fromF, toT, toF) => {
      const el = document.querySelector('.er-edge[data-rel="' + relId + '"]');
      const sy = Number(el?.getAttribute('data-sy'));
      const ty = Number(el?.getAttribute('data-ty'));
      const fy = rowCenterY(fromT, fromF);
      const py = rowCenterY(toT, toF);
      return {
        relId,
        fromMatch: el?.getAttribute('data-from-field') === fromF && fy != null && Math.abs(sy - fy) <= 4,
        toMatch: el?.getAttribute('data-to-field') === toF && py != null && Math.abs(ty - py) <= 4,
        hasPort: !!el?.querySelector('.er-port'),
        sy, fy, ty, py,
      };
    };
    const markerUnits = document.querySelector('#erArrow')?.getAttribute('markerUnits');
    return {
      markerUnits,
      items: [
        check('rel_order_item_order', 't_order_item', 'order_id', 't_order', 'id'),
        check('rel_order_item_sku', 't_order_item', 'sku_id', 't_sku', 'id'),
        check('rel_refund_order', 't_refund', 'order_id', 't_order', 'id'),
      ],
    };
  })()`);
  assert(
    anchorCheck.markerUnits === 'userSpaceOnUse'
      && anchorCheck.items.every((x) => x.fromMatch && x.toMatch && x.hasPort),
    'direct ER arrows must anchor precisely to their source and target field rows with port dots',
    anchorCheck,
  );
  const erChanges = await evalJs(`(() => {
    const read = (tableId) => Array.from(document.querySelectorAll('.er-node[data-id="' + tableId + '"] .er-field-row[data-change]'))
      .map((el) => ({ name: el.getAttribute('data-field'), change: el.getAttribute('data-change') }));
    return { order: read('t_order'), refund: read('t_refund') };
  })()`);
  assert(
    erChanges.order.some((x) => x.name === 'coupon_count' && x.change === 'mod')
      && erChanges.order.some((x) => x.name === 'refund_status' && x.change === 'add')
      && erChanges.refund.length === 0,
    'ER graph highlights changed fields on t_order without tinting every row on new table t_refund',
    erChanges,
  );
  await shot('17-db-design-adjusted');
  await evalJs(`(() => { const btn = Array.from(document.querySelectorAll('.db-item')).find(el => el.querySelector('.db-item-name')?.textContent?.trim() === 't_order'); if (!btn) throw new Error('t_order item missing'); btn.click(); })()`);
  await waitFor(() => evalJs(`(document.querySelector('.db-detail-name')?.textContent || '').match(/\\bt_order\\b/)`), 't_order detail selected');
  const detailCheck = await evalJs(`(() => {
    const bar = document.querySelector('.db-field-changes-bar')?.innerText || '';
    const modRow = !!document.querySelector('.db-detail tr[data-field="coupon_count"].row-mod');
    const addRow = !!document.querySelector('.db-detail tr[data-field="refund_status"].row-new');
    const readOnlyMoveBtns = document.querySelectorAll('.db-detail [data-testid="field-move-up"], .db-detail [data-testid="field-move-down"]').length;
    return { bar, modRow, addRow, readOnlyMoveBtns };
  })()`);
  assert(
    detailCheck.bar.includes('refund_status')
      && detailCheck.bar.includes('coupon_count')
      && detailCheck.modRow
      && detailCheck.addRow
      && detailCheck.readOnlyMoveBtns === 0,
    'table detail displays colored changed field chips/rows without read-only reorder buttons',
    detailCheck,
  );
  await evalJs(`document.querySelector('.db-detail')?.scrollIntoView({ block: 'center' })`);
  await sleep(150);
  await shot('17-db-design-detail-changes');

  // 直接在 ER 画布中拖拽 t_order.refund_status 到 order_no 上方，核对 ER / 明细表 / DDL 同步
  await evalJs(`document.querySelector('.db-canvas-body')?.scrollIntoView({ block: 'center' })`);
  await sleep(150);
  const nodeBeforeDrag = await evalJs(`document.querySelector('.er-node[data-id="t_order"]')?.getAttribute('transform') || ''`);
  const dragDelta = await evalJs(`(() => {
    const src = document.querySelector('.er-node[data-id="t_order"] .er-field-row[data-field="refund_status"]').getBoundingClientRect();
    const dst = document.querySelector('.er-node[data-id="t_order"] .er-field-row[data-field="order_no"]').getBoundingClientRect();
    return { dy: Math.round((dst.top + dst.height / 2) - (src.top + src.height / 2)) };
  })()`);
  await rpc.call('drag', {
    selector: '.er-node[data-id="t_order"] .er-field-row[data-field="refund_status"]',
    dx: 0,
    dy: dragDelta.dy,
    steps: 8,
  });
  const expectedOrder = 'id,refund_status,order_no,coupon_count';
  await waitFor(() => evalJs(`Array.from(document.querySelectorAll('.db-detail tbody tr[data-field]')).map(r => r.getAttribute('data-field')).join(',') === '${expectedOrder}'`), 'detail field order updated');
  const nodeAfterFieldDrag = await evalJs(`document.querySelector('.er-node[data-id="t_order"]')?.getAttribute('transform') || ''`);
  assert(nodeAfterFieldDrag === nodeBeforeDrag, 'dragging a field row must not move the table card', { nodeBeforeDrag, nodeAfterFieldDrag });

  const syncedOrders = await evalJs(`(() => {
    const tableOrder = Array.from(document.querySelectorAll('.db-detail tbody tr[data-field]')).map(r => r.getAttribute('data-field')).join(',');
    const erOrder = Array.from(document.querySelectorAll('.er-node[data-id="t_order"] .er-field-row[data-field]')).map(r => r.getAttribute('data-field')).join(',');
    const ddl = document.querySelector('.db-ddl-body')?.textContent || '';
    const m = ddl.match(/CREATE TABLE \`t_order\` \\(([\\s\\S]*?)\\n\\)/);
    const ddlOrder = m ? [...m[1].matchAll(/^\\s*\`([a-zA-Z0-9_]+)\`/gm)].map(x => x[1]).join(',') : '';
    return { tableOrder, erOrder, ddlOrder };
  })()`);
  assert(
    syncedOrders.tableOrder === expectedOrder
      && syncedOrders.erOrder === expectedOrder
      && syncedOrders.ddlOrder === expectedOrder,
    'reordering fields updates table detail, ER card and DDL column order together',
    syncedOrders,
  );
  await waitPersisted((d) => d.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.data?.tables?.find((t) => t.id === 't_order')?.fields?.map((f) => f.name).join(',') === expectedOrder, 'reordered field sequence persisted');

  // 验证拖动表头仍可移动整张表卡片，且不影响字段顺序
  await rpc.call('drag', { selector: '.er-node[data-id="t_order"] .er-head', dx: 24, dy: 12, steps: 6 });
  const nodeAfterHeadDrag = await evalJs(`document.querySelector('.er-node[data-id="t_order"]')?.getAttribute('transform') || ''`);
  assert(nodeAfterHeadDrag !== nodeBeforeDrag, 'dragging the table header still moves the table node', { nodeBeforeDrag, nodeAfterHeadDrag });
  const orderAfterHeadDrag = await evalJs(`Array.from(document.querySelectorAll('.er-node[data-id="t_order"] .er-field-row[data-field]')).map(r => r.getAttribute('data-field')).join(',')`);
  assert(orderAfterHeadDrag === expectedOrder, 'moving the table keeps field order intact', { orderAfterHeadDrag });
  await evalJs(`document.querySelector('.db-canvas')?.scrollIntoView({ block: 'center' })`);
  await sleep(150);
  await shot('17-db-design-er-changes');
  await evalJs(`document.documentElement.dataset.theme = 'dark'`);
  await sleep(200);
  await shot('17-db-design-er-dark');
  await evalJs(`document.querySelector('.db-detail')?.scrollIntoView({ block: 'center' })`);
  await sleep(200);
  await shot('17-db-design-detail-dark');
  await evalJs(`document.documentElement.dataset.theme = 'light'`);

  // 5. 方言切换即时反映到 DDL；确认后停留在本 Tab 并提示下一阶段未开放
  await click('[data-testid="db-sort-select"]');
  await waitFor(() => evalJs(`document.querySelectorAll('.app-select-menu .app-select-option').length === 3`), 'custom sort dropdown opens');
  await shot('17-db-design-dropdown-light');
  await evalJs(`document.documentElement.dataset.theme = 'dark'`);
  await sleep(160);
  await shot('17-db-design-dropdown-dark');
  await evalJs(`document.documentElement.dataset.theme = 'light'`);
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector('.app-select-menu')`), 'Escape closes custom dropdown');
  await click('[data-testid="db-dialect-select"]');
  await waitFor(() => evalJs(`!!document.querySelector('.app-select-menu .app-select-option[data-value="postgresql"]')`), 'dialect dropdown opens');
  await click('.app-select-menu .app-select-option[data-value="postgresql"]');
  await waitFor(() => evalJs(`(document.querySelector('.db-dialect-badge')?.textContent || '').includes('PostgreSQL')`), 'dialect badge follows the switch');
  await waitFor(() => evalJs(`(document.querySelector('.db-ddl-body')?.textContent || '').includes('CREATE TABLE "t_order"')`), 'DDL regenerates for PostgreSQL');
  await click('.gate-actions .btn-primary');
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="code-design-panel"]')`), 'confirming dbDesign advances to code design');
  await waitFor(async () => (await bodyText()).includes('已进入功能代码设计'), 'toast announces transition to design tab');
  await waitPersisted((d) => d.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.confirmed === true, 'confirmation persisted');
  await click('.wf-step', { text: '数据库表设计' });
  await waitFor(() => evalJs(`(document.querySelector('.gate-badge')?.textContent || '').includes('已确认')`), 'dbDesign gate badge turns confirmed');

  // 6. 返回讨论不丢失设计；再次进入直接看到结果
  await click('.gate-actions .btn-ghost', { text: '返回讨论' });
  await waitVisible('discussion');
  await waitDocument(doc.document);
  await click('.wf-step', { text: '数据库表设计' });
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-result')`), 'returning to the tab shows the existing design');
  await shot('17-db-design-final');

  // 7. 刷新渲染进程后，变更着色与字段排序都必须保留
  await reloadRenderer();
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-result')`), 'dbDesign tab restored after reload');
  await evalJs(`(() => { const btn = Array.from(document.querySelectorAll('.db-item')).find(el => el.querySelector('.db-item-name')?.textContent?.trim() === 't_order'); if (!btn) throw new Error('t_order item missing after reload'); btn.click(); })()`);
  await waitFor(() => evalJs(`(document.querySelector('.db-detail-name')?.textContent || '').match(/\\bt_order\\b/)`), 't_order detail selected after reload');
  const afterReload = await evalJs(`(() => {
    const tableOrder = Array.from(document.querySelectorAll('.db-detail tbody tr[data-field]')).map(r => r.getAttribute('data-field')).join(',');
    const erOrder = Array.from(document.querySelectorAll('.er-node[data-id="t_order"] .er-field-row[data-field]')).map(r => r.getAttribute('data-field')).join(',');
    const modRow = !!document.querySelector('.db-detail tr[data-field="coupon_count"].row-mod');
    const addRow = !!document.querySelector('.db-detail tr[data-field="refund_status"].row-new');
    const erMod = !!document.querySelector('.er-node[data-id="t_order"] .er-field-row[data-field="coupon_count"][data-change="mod"]');
    const erAdd = !!document.querySelector('.er-node[data-id="t_order"] .er-field-row[data-field="refund_status"][data-change="add"]');
    return { tableOrder, erOrder, modRow, addRow, erMod, erAdd };
  })()`);
  assert(
    afterReload.tableOrder === expectedOrder
      && afterReload.erOrder === expectedOrder
      && afterReload.modRow
      && afterReload.addRow
      && afterReload.erMod
      && afterReload.erAdd,
    'reloading keeps both field ordering and colored field change highlights',
    afterReload,
  );

  // 滚动到底部：表详情 / 关联列表 / DDL 预览（供人工核对）
  await evalJs(`(() => { const el = document.querySelector('.tab-db'); el.scrollTo(0, el.scrollHeight); return el.scrollTop; })()`);
  await sleep(300);
  await shot('17-db-design-bottom');

  // 8. 待决问题交互：采纳推荐项 → 填入调整框 → 一键应用到调整设计（并验证暗色主题渲染）
  await evalJs(`document.querySelector('.db-open-questions')?.scrollIntoView({ block: 'center' })`);
  await sleep(150);
  await click('[data-testid="db-oq-adopt-suggested"]');
  await waitFor(() => evalJs(`document.querySelector('.db-open-questions [data-testid="db-oq-option"][aria-pressed="true"]')?.innerText?.includes('不允许跨订单累加')`), 'recommended option selected');
  await waitPersisted((d) => {
    const drafts = d.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.openQuestionDrafts;
    return !!drafts?.['优惠券是否允许跨订单累加'] && drafts['优惠券是否允许跨订单累加'].optionLabel === '不允许跨订单累加';
  }, 'open question draft persisted');
  await click('[data-testid="db-oq-toggle"]');
  await waitFor(() => evalJs(`document.querySelector('[data-testid="db-oq-toggle"]')?.getAttribute('aria-expanded') === 'false'`), 'open questions collapsed');
  const collapsedCheck = await evalJs(`(() => ({
    listHidden: getComputedStyle(document.querySelector('.db-open-questions-list')).display === 'none',
    progress: document.querySelector('.db-oq-progress')?.textContent?.trim() || '',
  }))()`);
  assert(collapsedCheck.listHidden && collapsedCheck.progress.includes('1 / 1'), 'collapsed open questions hides list while keeping selection progress visible', collapsedCheck);
  await click('[data-testid="db-oq-toggle"]');
  await waitFor(() => evalJs(`document.querySelector('[data-testid="db-oq-toggle"]')?.getAttribute('aria-expanded') === 'true'`), 'open questions expanded');
  await reloadRenderer();
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-result')`), 'dbDesign tab restored after open question draft reload');
  await evalJs(`document.querySelector('.db-open-questions')?.scrollIntoView({ block: 'center' })`);
  await waitFor(() => evalJs(`document.querySelector('.db-open-questions [data-testid="db-oq-option"][aria-pressed="true"]')?.innerText?.includes('不允许跨订单累加')`), 'selected open question option restored after reload');
  await shot('17-db-design-open-questions');
  await evalJs(`document.documentElement.dataset.theme = 'dark'`);
  await sleep(200);
  await shot('17-db-design-open-questions-dark');
  await evalJs(`document.documentElement.dataset.theme = 'light'`);
  await click('[data-testid="db-oq-fill"]');
  const filledAdjust = String(await evalJs(`document.querySelector('.db-adjust-input')?.value || ''`));
  assert(filledAdjust.includes('优惠券是否允许跨订单累加') && filledAdjust.includes('不允许跨订单累加'),
    'fill button copies summarized decisions into adjust input', { filledAdjust });
  await evalJs(`document.querySelector('.db-open-questions')?.scrollIntoView({ block: 'center' })`);
  await click('[data-testid="db-oq-apply"]');
  const req3 = await waitNewPending('analyze', 0);
  assert(req3.stage === 'dbDesign' && req3.payload?.context?.dbAdjust?.includes('不允许跨订单累加'),
    'apply button submits summarized open question decisions to adjustDbDesign', { context: req3.payload?.context });
  const inflightSessions = await readMockSessions();
  assert(inflightSessions.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.openQuestionDrafts?.['优惠券是否允许跨订单累加']?.optionLabel === '不允许跨订单累加',
    'open question draft remains intact while adjustment request is in flight', { inflight: inflightSessions.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.openQuestionDrafts });
  const resolvedContract = dbAdjustedContract();
  resolvedContract.openQuestions = [];
  resolvedContract.openQuestionOptions = [];
  await completeAnalysis(req3, resolvedContract);
  await waitFor(() => evalJs(`!document.querySelector('.db-open-questions')`), 'resolved open questions card disappears');
  await waitPersisted((d) => !d.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.openQuestionDrafts, 'resolved open question draft pruned');

  // 9. 旧版纯字符串待决问题（无 openQuestionOptions）自动提取可点选 A/B 按钮，且保留「让 AI 补充选项」
  await evalJs(`(() => { const i = document.querySelector('.db-adjust-input'); i.value = '恢复旧版待决问题'; i.dispatchEvent(new Event('input', { bubbles: true })); return i.value; })()`);
  await click('.db-adjust .btn-primary');
  const req4 = await waitNewPending('analyze', 0);
  const legacyContract = dbAdjustedContract();
  legacyContract.openQuestions = ['迁移完成后是否将 sys_user.dept_id 收紧为 NOT NULL（MySQL 需先回填历史数据），还是长期保持可空？'];
  delete legacyContract.openQuestionOptions;
  await completeAnalysis(req4, legacyContract);
  await waitFor(() => evalJs(`document.querySelectorAll('.db-open-questions [data-testid="db-oq-option"]').length === 2`), 'legacy string question renders derived A/B buttons');
  const legacyCheck = await evalJs(`(() => ({
    labels: Array.from(document.querySelectorAll('.db-open-questions [data-testid="db-oq-option"]')).map(el => el.querySelector('.db-oq-option-label span')?.textContent?.trim()),
    hasBadge: !!document.querySelector('.db-open-questions .db-oq-badge'),
    hasAiFillBtn: !!document.querySelector('[data-testid="db-oq-generate-options"]'),
  }))()`);
  assert(
    legacyCheck.labels[0] === '将 sys_user.dept_id 收紧为 NOT NULL'
      && legacyCheck.labels[1] === '长期保持可空'
      && !legacyCheck.hasBadge
      && legacyCheck.hasAiFillBtn,
    'legacy question derives clean A/B buttons without fake recommended badge and keeps AI fill button',
    legacyCheck,
  );
  await evalJs(`document.querySelector('.db-open-questions')?.scrollIntoView({ block: 'center' })`);
  await sleep(150);
  await shot('17-db-design-open-questions-legacy');
}

function tasksFixtureContract() {
  return {
    summary: '先执行建表迁移，再并行推进后端服务与前端页面，最后统一联调',
    tasks: [
      {
        id: 'T1',
        title: '新增部门表与迁移脚本',
        desc: '创建 sys_dept 建表 SQL 并为 sys_user 增加 dept_id 列与普通索引。',
        files: ['backend/sql/V2__add_dept.sql'],
        deps: [],
        apiIds: [],
        accept: ['Flyway 迁移可正常执行', '无物理外键约束'],
      },
      {
        id: 'T2',
        title: '后端部门树接口与防环校验',
        desc: '实现部门 CRUD、树查询与移动部门防环逻辑。',
        files: ['backend/src/DeptService.java', 'backend/src/OrderService.java'],
        deps: ['T1'],
        apiIds: ['deptTree'],
        accept: ['不可将上级设为自身或子孙部门'],
      },
      {
        id: 'T3',
        title: '前端部门管理与订单归属筛选',
        desc: '实现部门树列表、弹窗表单及订单页按部门筛选。',
        files: ['frontend/src/views/Dept.vue', 'backend/src/OrderService.java'],
        deps: ['T1'],
        apiIds: [],
        accept: ['筛选部门时返回直属与子部门数据'],
      },
      {
        id: 'T4',
        title: '联调与回归验证',
        desc: '补充接口测试与边界用例。',
        files: ['tests/dept-flow.spec.ts'],
        deps: ['T2', 'T3'],
        apiIds: ['deptTree'],
        accept: ['核心路径与异常分支全部通过'],
      },
    ],
  };
}

async function testCodeDesign() {
  await resetScenario([makeSession(1, '部门管理')]);
  const mixed = '# 部门管理需求\n\n## 功能范围\n查看部门树。\n\n## 8. 建议接口\nGET /api/departments/tree\n\n## 验收标准\n停用后保留历史归属。';
  await click(byId('doc-edit'));
  await fill('doc-input', mixed);
  await click(byId('doc-save'));
  await waitVisible('doc-move-design');
  assert(!await enabled('doc-confirm'), 'technical sections require separation');
  await click(byId('doc-move-design'));
  const d = await waitDiscussion(d => d.version >= 2 && !d.document.includes('GET /api'), 'API design moved out of requirement');
  assert(d.document.includes('查看部门树') && d.document.includes('历史归属') && d.history[0].document === mixed, 'requirements and history preserved');
  await confirmDocument();
  await openEmptyDbDesign();
  await click('.db-empty .btn-primary');
  await completeAnalysis(await waitNewPending('analyze', 0), dbFixtureContract());
  await waitFor(() => evalJs(`!!document.querySelector('.gate-actions .btn-primary')`), 'schema generated');
  await click('.gate-actions .btn-primary');
  await waitVisible('code-design-editor');
  assert((await readValue('code-design-editor')).includes('GET /api/departments/tree'), 'third step receives migrated API');
  const text = '## 功能设计\n查询时保留上级路径。\n\n## 接口设计\n| 方法 | 路径 | 访问条件 |\n|---|---|---|\n| GET | /api/departments/tree | 登录 |';
  await fill('code-design-editor', text);
  await waitPersisted(state => state.sessions[0].stages.codeDesign.edit === text, 'design draft persisted');
  await reloadRenderer();
  await waitVisible('code-design-save-btn');
  assert(await readValue('code-design-editor') === text, 'draft survives reload');
  await click(byId('code-design-save-btn'));
  await waitFor(() => enabled('code-design-confirm-btn'), 'saved design ready');
  await shot('18-design-preview');
  await click(byId('code-design-confirm-btn'));
  await waitVisible('tasks-empty');
}

async function testTasksTab() {
  await resetScenario([makeSession(1, '部门管理与权限归属')]);

  // 1. 表设计未确认时，拆分任务 Tab 必须锁定
  const lockedBefore = await evalJs(`(() => { const b = document.querySelectorAll('.wf-step')[3]; return { disabled: b.disabled, cls: b.className, title: b.title }; })()`);
  assert(lockedBefore.disabled && /locked/.test(lockedBefore.cls) && lockedBefore.title.includes('数据库表设计'),
    'tasks tab must be locked until dbDesign is confirmed', lockedBefore);

  await finishTurn(await sendDiscussion('新增部门管理并支持用户归属部门'), limitReply('支持树形部门'));
  await confirmDocument();
  await openEmptyDbDesign();
  await click('.db-empty .btn-primary');
  const dbReq = await waitNewPending('analyze', 0);
  await completeAnalysis(dbReq, dbFixtureContract());
  await waitFor(() => evalJs(`document.querySelectorAll('.tab-db .db-canvas-body svg .er-node').length === 3`), 'ER graph ready');

  // 2. 确认表设计，生成、编辑并确认代码设计。
  await click('.gate-actions .btn-primary');
  await waitVisible('code-design-panel');
  assert(await evalJs(`document.querySelectorAll('.wf-step')[3].disabled`), 'tasks need an approved design');
  await click(byId('code-design-generate-btn'));
  const designReq = await waitNewPending('analyze', 0);
  assert(designReq.stage === 'codeDesign' && designReq.payload.context.dbDesign && designReq.payload.context.notes, 'design receives requirement and schema');
  const designText = '## 功能设计\n部门树保留命中节点的上级路径。\n\n## 接口设计\nGET /api/departments/tree';
  await completeAnalysis(designReq, { document: designText });
  await waitFor(async () => await readValue('code-design-editor') === designText, 'generated design editable');
  const editedDesign = designText + '\n仅登录后可以查看。';
  await fill('code-design-editor', editedDesign);
  assert(!await enabled('code-design-confirm-btn'), 'unsaved design cannot advance');
  await click(byId('code-design-save-btn'));
  await waitFor(() => enabled('code-design-confirm-btn'), 'design saved');
  await shot('18-code-design');
  await click(byId('code-design-confirm-btn'));
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="tasks-empty"]')`), 'tasks empty hero visible');
  const prereqsOk = await evalJs(`document.querySelectorAll('.tk-prereq.ok').length === 3`);
  assert(prereqsOk, 'all prerequisite badges should be ok on tasks empty state');

  // 3. 点击拆分任务 → 骨架屏 → 落地 DAG、批次、关键路径与并行文件冲突告警
  await click('[data-testid="tasks-generate-btn"]');
  const req = await waitNewPending('analyze', 0);
  assert(req.stage === 'tasks' && req.payload?.context?.codeDesign?.document === editedDesign && !!req.payload?.context?.dbDesign, 'tasks analyze must carry dbDesign contract', { stage: req.stage, hasDb: !!req.payload?.context?.dbDesign });
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="tasks-skeleton"]')`), 'tasks skeleton visible');
  await completeAnalysis(req, tasksFixtureContract());
  await waitFor(() => evalJs(`document.querySelectorAll('[data-testid="tasks-waves"] [data-wave]').length === 3`), '3 execution waves rendered');
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="tasks-alerts"]')`), 'parallel file conflict alert rendered');

  const initialCheck = await evalJs(`(() => ({
    alertText: document.querySelector('[data-testid="tasks-alerts"]')?.textContent || '',
    conflictChips: document.querySelectorAll('.tk-file-chip.conflict').length,
    stepCount: document.querySelectorAll('.wf-step').length,
    tasksBadge: document.querySelectorAll('.wf-step')[3]?.querySelector('.wf-count')?.textContent?.trim() || '',
  }))()`);
  assert(
    initialCheck.alertText.includes('OrderService.java')
      && initialCheck.conflictChips === 2
      && initialCheck.stepCount === 5
      && initialCheck.tasksBadge === '4 任务',
    'tasks view should highlight parallel conflict and show stepper count badge',
    initialCheck,
  );
  await shot('18-tasks-tab');

  await click('.tk-switch button', { text: '依赖地图' });
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="tasks-graph-section"]')`), 'dependency map view visible');
  await shot('18-tasks-map');
  await click('.tk-switch button', { text: '执行看板' });
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="tasks-waves"]')`), 'execution board view restored');

  for (const theme of ['dark', 'light']) {
    if (!await evalJs(`document.documentElement.dataset.theme === '${theme}'`)) await click('.theme-toggle');
    await waitFor(() => evalJs(`document.documentElement.dataset.theme === '${theme}' && !document.documentElement.classList.contains('theme-transition')`), 'theme transition finished');
    if (theme === 'dark') await shot('18-tasks-tab-dark');
  }

  await click(byId('task-edit-T3'));
  await waitVisible('task-editor');
  await click('[data-testid="task-editor"] input[type="checkbox"][value="T2"]');
  await click('[data-testid="task-edit-save"]');
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="tasks-alerts"]')`), 'conflict alert clears after adding dependency');
  await waitFor(() => evalJs(`document.querySelectorAll('[data-testid="tasks-waves"] [data-wave]').length === 4`), 'waves recomputed to 4');

  // 5. 新增任务并验证刷新后持久化
  await click('[data-testid="tasks-add-btn"]');
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="task-editor"]')`), 'new task opens in editor');
  await evalJs(`(() => {
    const input = document.querySelector('[data-testid="task-edit-title"]');
    input.value = '补充部门迁移回滚脚本';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click('[data-testid="task-edit-save"]');
  await waitPersisted((d) => d.sessions.find((x) => x.id === 1)?.stages?.tasks?.data?.tasks?.length === 5, '5 tasks persisted');

  await reloadRenderer();
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="tasks-result"]')`), 'tasks tab restored after reload');
  const reloaded = await evalJs(`document.querySelectorAll('[data-task-id]').length`);
  assert(reloaded === 5, 'all 5 tasks must persist across reload', { reloaded });

  // 6. 确认任务后进入功能实现空态
  await click('[data-testid="tasks-confirm-btn"]');
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="implement-panel"]')`), 'implement tab opens after tasks confirmation');
  await waitFor(() => evalJs(`!!document.querySelector('[data-testid="implement-readiness"]')`), 'implement readiness is visible');
  await shot('18-implement-empty');

  // 7. 启动实现请求，显示执行态并落地结果卡片
  const file = 'backend/src/test/java/admin/BaseApiTest.java';
  const base = 'a'.repeat(40);
  await rpc.call('preflight', { result: { ok:true, base, blockers:[], warnings:[],
    suggestions:[{taskId:'T4',file,evidence:'UserCreateRequest.deptId 必填，newUserRequest 未赋值'}] } });
  await click('[data-testid="implement-start-btn"]');
  await waitFor(() => evalJs(`!!document.querySelector('.preflight-dialog summary')`), 'preflight before starting a run');
  await click('.preflight-dialog summary');
  assert(await evalJs(`document.querySelector('.preflight-dialog').innerText.includes('deptId')`), 'preflight evidence');
  await shot('18-preflight');
  await click('.preflight-dialog .btn-primary');
  await waitVisible('implement-cancel-btn');
  const latest = async channel => (await getState()).calls.findLast(c => c.channel === channel)?.payload;
  const job = await latest('run:start');
  assert(job.preflightBase === base && job.stages.tasks.data.tasks.find(t=>t.id==='T4').files.includes(file), 'approved scope reaches pinned run');
  assert(job.taskQueue && job.stages.codeDesign.data.document === editedDesign && job.stages.tasks.data.tasks.length === 5 && job.notes, 'implementation sends current plan and requirement', job);
  const send = (runId, seq, type, extra) => rpc.call('queue-event', { event: { stage:'implement', taskQueue:true, runId, seq, type, ...extra } });
  const queue = { runId: job.runId, workspace: { branch: 'mailuo/plan-test', head: base },
    tasks: ['running','queued','queued','queued','running'].map((status,i) => ({taskId:'T'+(i+1),status})) };
  const startedAt = Date.now() - 9000;
  Object.assign(queue.tasks[0], {runId:'child-1', startedAt, attempt:1});
  Object.assign(queue.tasks[4], {runId:'child-5', startedAt, attempt:2,
    history:[{attempt:1,status:'failed',runId:'old-5',startedAt:startedAt-8000,finishedAt:startedAt-1000,error:'上次执行中断'}]});
  await send(job.runId, 2, 'plan:progress', { queue });
  await waitFor(() => evalJs("document.querySelectorAll('.im-status.running').length === 2"), 'two tasks running');
  const activity = {events:[{action:'读取',file:'backend/sql/schema.sql',at:startedAt,end:startedAt+1100},
    {action:'写入',file:'backend/sql/V2__add_dept.sql',at:startedAt+2000}],
    reports:1,priced:1,usage:{inputTokens:1120,outputTokens:113,costUsd:0.0024}};
  await send(job.runId, 3, 'plan:activity', {taskId:'T1',childId:'child-1',activity});
  await waitFor(async () => (await readText('metrics-T1')).includes('1,233'), 'usage for active attempt');
  assert((await readText('metrics-T5')).includes('费用未上报'), 'other task keeps missing usage');
  await click(byId('log-T1') + ' summary');
  await click(byId('log-T5') + ' summary');
  assert((await readText('log-T5')).includes('上次执行中断'), 'retry history visible');
  assert((await readText('log-T1')).includes('schema.sql'), 'tool event visible');
  await shot('18-implement-live');
  activity.events[1].end = Date.now();
  Object.assign(queue.tasks[0], {activity, finishedAt:Date.now()});
  queue.tasks[0].result = { status:'done', review:{ files:[
    {key:'backend/sql/schema.sql',name:'backend/sql/schema.sql',kind:'modified'},
  ] } };
  Object.assign(queue.tasks[1], {runId:'child-2',result:{status:'partial',worktreePath:'test-worktree',review:{ files:[
    {key:'src/DeptService.java',name:'src/DeptService.java',kind:'modified'},
    {key:'notes.html',name:'notes.html',kind:'added',outside:true},
  ] }}});
  await click(byId('cancel-T5'));
  const stop = await latest('run:cancel');
  assert(stop.runId === job.runId && stop.taskId === 'T5', 'cancel targets one child', stop);
  queue.tasks.forEach((t,i) => t.status = ['done','partial','blocked','blocked','canceled'][i]);
  await send(job.runId, 4, 'run:completed', { data: { queue, summary:'已完成 1 / 5 项任务', results:[], nextSteps:['检查部门接口'] } });
  await waitVisible('retry-T2');
  await waitVisible('diagnosis-T2');
  await click(byId('diagnose-scope-T2'));
  assert(await evalJs(`document.querySelector('.im-recovery textarea[aria-label="批准追加文件"]').value === 'notes.html'`), 'diagnosis proposes only out-of-scope files');
  assert(!await visible('implement-cancel-btn'), 'scope suggestion does not run without approval');
  await shot('18-diagnosis');
  assert(await evalJs("document.querySelector('.im-recovery').innerText.includes('验证并采纳')"),'manual recovery actions');
  await evalJs("document.querySelector('.im-recovery').scrollIntoView({block:'center'})");
  await shot('18-recovery');
  await click(byId('recover-T2'));
  await click(byId('im-files-T2'));
  await waitVisible('review-T2-1');
  assert(!await visible('review-T1-0'),'shortcut limits files to selected task');
  await fill('im-search','schema.sql');
  await waitVisible('review-T1-0');
  assert(!await visible('review-T2-1'),'filter by path');
  await fill('im-search','');
  await waitVisible('review-T2-1');
  await shot('18-review-files');
  await click(byId('review-T2-1'));
  await waitVisible('task-diff');
  await waitFor(() => evalJs("document.querySelector('.review .patch')?.textContent.includes('<script>review</script>')"), 'source displayed as text');
  assert(await evalJs("!!document.querySelector('.review .warning') && !document.querySelector('.review script')"), 'scope warning and no rendered HTML');
  assert(!await visible('review-start'), 'outside files cannot be sent for review');
  await click(byId('diff-file-0'));
  await click('.review .tk-switch button', { text:'左右对比' });
  await waitFor(() => evalJs("document.querySelectorAll('.review .paired .add').length === 5"), 'paired lines');
  await click(byId('diff-inline'));
  assert(await evalJs("!document.querySelector('.review .paired') && document.querySelectorAll('.review .del').length === 1"), 'inline diff');
  await key('Escape');
  await waitFor(async () => !await visible('task-diff'), 'escape closes review');
  assert(await evalJs("document.querySelector('.im-meter').value === 1 && document.querySelectorAll('.im-status.blocked').length === 2"), 'progress and blocked tasks');
  await click(byId('im-tab-work'));
  await waitFor(() => enabled('retry-T2'), 'retry available after closing review');
  await evalJs(`document.querySelector('[data-testid="retry-T2"]').scrollIntoView({block:'center',behavior:'instant'})`);
  await waitFor(() => evalJs(`(() => {
    const b = document.querySelector('[data-testid="retry-T2"]');
    const r = b.getBoundingClientRect();
    return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === b;
  })()`), 'retry button unobstructed');
  await click(byId('retry-T2'));
  await waitVisible('implement-cancel-btn');
  const retry = await latest('run:start');
  assert(retry.resumeRunId === job.runId && retry.retryTaskId === 'T2' && retry.runId !== job.runId, 'retry resumes plan', retry);
  queue.runId = retry.runId;
  delete queue.tasks[1].result;
  for (const task of queue.tasks.slice(0,4)) task.status = 'done';
  await send(retry.runId, 2, 'run:completed', { data: { queue, summary:'已完成 4 / 5 项任务', results:[], nextSteps:[] } });
  await waitVisible('retry-T5');
  await waitPersisted(d => d.sessions[0].stages.implement.data.queue.tasks[3].status === 'done', 'queue saved');
  await reloadRenderer();
  await waitVisible('retry-T5');
  assert(await evalJs("document.querySelector('.im-meter').value === 4"), 'progress restored');
  assert((await readText('metrics-T1')).includes('$0.0024'), 'reported costs survive reload');
  await shot('18-implement-results');
  await click(byId('im-tab-verify'));
  await waitVisible('verify-one-build');
  await click(byId('verify-run'));
  await waitVisible('verify-stop');
  await click(byId('verify-stop'));
  await waitFor(async ()=>(await readText('verify-status-build')).includes('已取消'),'cancel verification');
  await click(byId('verify-run'));
  await click(byId('im-tab-work'));
  assert(await evalJs("document.querySelector('[data-testid=implement-start-btn]').disabled"),'block restart during checks');
  await click(byId('im-tab-verify'));
  await waitVisible('verify-analyze');
  await click(byId('verify-analyze'));
  await waitVisible('verify-advice');
  await evalJs("document.querySelector('.verify').scrollIntoView({block:'start'})");
  await sleep(320);
  await shot('18-verify-overview');
  await click(byId('verify-criteria'));
  await click('.verify input:not(:disabled)');
  await waitPersisted(d=>d.sessions[0].stages.implement.data.queue.verification?.accepted.length===1,'save acceptance');
  await shot('18-verify-center');
  await reloadRenderer();
  await waitVisible('im-tab-verify');
  await click(byId('im-tab-verify'));
  await waitVisible('verify-advice');
  assert((await readText('verify-status-build')).includes('通过'),'restored build');
  assert(await evalJs("!!document.querySelector('.verify input:checked')"),'restored acceptance');
  await click(byId('im-tab-delivery'));
  await waitVisible('delivery-blocked');
  assert(await evalJs("document.querySelector('[data-testid=delivery-merge]').disabled"),'incomplete queue cannot merge');
  await click(byId('delivery-file-0'));
  await waitVisible('delivery-patch');
  assert((await readText('delivery-patch')).includes('dept_id'),'merged diff');
  await click(byId('delivery-ai'));
  await waitFor(()=>evalJs("document.querySelector('#delivery-message').value.includes('新增部门表')"),'commit message');
  await evalJs("document.querySelector('.delivery').scrollIntoView({block:'start'})");
  await sleep(320);
  await shot('18-delivery');
  await click(byId('im-tab-review'));
  await click(byId('review-T1-0'));
  await click('.review .tk-switch button', { text:'左右对比' });
  await waitFor(() => evalJs("!!document.querySelector('.review .paired .del')"), 'reopen review after reload');
  await shot('18-task-diff');
  await click(byId('review-start'));
  await waitVisible('review-cancel');
  await click(byId('review-cancel'));
  await sleep(650);
  assert(!await visible('review-report'), 'ignore late result after cancel');
  await click(byId('review-start'));
  await waitVisible('review-report');
  await click(byId('review-locate'));
  assert(await evalJs("document.querySelector('.review .marked code')?.textContent.includes('dept_id')"), 'anchor new line');
  await shot('18-ai-review');
  await click(byId('fix-start'));
  await waitVisible('fix-apply');
  assert((await readText('fix-panel')).includes('DEFAULT NULL'), 'preview replacement');
  await shot('18-fix-preview');
  await click(byId('fix-discard'));
  await click(byId('fix-start'));
  await waitVisible('fix-apply');
  await click(byId('fix-apply'));
  await waitVisible('fix-undo');
  await click(byId('diff-close'));
  await reloadRenderer();
  await waitVisible('im-tab-review');
  await click(byId('im-tab-review'));
  await waitVisible('review-T1-0');
  await click(byId('review-T1-0'));
  await waitVisible('fix-undo');
  await click(byId('fix-undo'));
  await waitVisible('review-ignore');
  await click(byId('review-ignore'));
  await waitVisible('review-ignored');
  await click(byId('diff-close'));
  await reloadRenderer();
  await waitVisible('im-tab-review');
  await click(byId('im-tab-review'));
  await waitVisible('review-T1-0');
  await click(byId('review-T1-0'));
  await waitVisible('review-ignored');
  await click(byId('review-ignored'));
  await click(byId('review-ignore'));
  await click(byId('review-locate'));
  const { bounds } = await getState();
  try {
    await rpc.call('resize-window', {width:1000, height:720});
    await evalJs("document.documentElement.dataset.theme = 'dark'");
    await click(byId('diff-inline'));
    assert(await evalJs("document.querySelector('.review .marked code')?.textContent.includes('dept_id')"), 'inline anchor');
    assert(await evalJs("['.review','.review .tools','.review .patch'].every(s => {const el=document.querySelector(s); return el.scrollWidth <= el.clientWidth+1})"), 'diff fits narrow window');
    await shot('18-task-diff-dark');
  } finally {
    await evalJs("document.documentElement.dataset.theme = 'light'");
    await rpc.call('resize-window', {width:bounds.width,height:bounds.height});
  }
  await click(byId('diff-close'));
  const tabBounds = (await getState()).bounds;
  try {
    await rpc.call('resize-window', {width:1000, height:720});
    await evalJs("document.documentElement.dataset.theme = 'dark'");
    await click(byId('im-tab-work'));
    await key('Right');
    assert(await evalJs("document.querySelector('[data-testid=im-tab-review]').getAttribute('aria-selected') === 'true'"), 'keyboard moves to review');
    assert(await evalJs("['.tab-implement','#im-view-review'].every(s=>{const el=document.querySelector(s);return el.scrollWidth<=el.clientWidth+1})"), 'tabs and review fit narrow window');
    await shot('18-tabs-dark-narrow');
    await key('End');
    assert(await evalJs("document.querySelector('[data-testid=im-tab-delivery]').getAttribute('aria-selected') === 'true'"), 'keyboard reaches delivery');
    await key('Home');
    assert(await evalJs("document.querySelector('[data-testid=im-tab-work]').getAttribute('aria-selected') === 'true'"), 'keyboard returns to work');
  } finally {
    await evalJs("document.documentElement.dataset.theme = 'light'");
    await rpc.call('resize-window', {width:tabBounds.width,height:tabBounds.height});
  }
}

function departmentSession() {
  const session = makeSession(1, '部门管理与用户归属', { stage: 'tasks', guide: LEGACY_GUIDE });
  session.stages.dbDesign = { confirmed: true, data: dbFixtureContract() };
  const titles = ['数据库脚本：新增 sys_department 表与 sys_user.dept_id',
    '后端部门模块：实体 / Mapper / DTO / Service / Controller', '后端用户模块接入部门归属',
    '后端集成测试：DepartmentApiTest 与 UserApiTest 扩展', '前端部门树与用户筛选', '部门菜单与权限配置', '文档更新与全量回归验收'];
  const deps = [[], [1], [2], [2, 3], [], [3], [2, 3, 4, 5, 6]];
  const descriptions = ['添加部门层级和用户归属索引，保留现有用户数据。','实现部门树查询，校验上级部门，防止循环引用。','用户列表支持按部门筛选，返回部门名称。','覆盖新增、移动和删除异常场景。','支持树形筛选与部门编辑。','补充角色授权。','核对验收清单。'];
  session.stages.tasks = { data: { summary: '先完成表结构和页面，再接入部门服务与用户筛选。', tasks: titles.map((title, i) => ({
    id: 'T' + (i + 1), title, desc: descriptions[i], deps: deps[i].map(n => 'T' + n),
    files: i ? ['src/views/department/' + i + '.vue'] : ['backend/src/main/resources/db/schema-mysql.sql', 'backend/src/main/resources/db/schema-h2.sql'],
    apiIds: i === 1 ? ['dept_tree', 'dept_update', 'dept_create', 'dept_detail', 'dept_options'] : [],
    accept: ['覆盖正常操作与异常场景', '现有用户功能通过回归测试']
  })) } };
  return session;
}

async function testImplementRestore() {
  const session = departmentSession();
  session.stage = 'implement';
  session.stages.tasks.confirmed = true;
  const tasks = session.stages.tasks.data.tasks.map(({id:taskId}, i) => ({
    taskId, status:i===3 ? 'partial' : i===6 ? 'blocked' : 'done',
  }));
  session.stages.implement = {data:{pending:false,results:[],queue:{
    runId:'historical', workspace:{branch:'mailuo/plan-historical'}, tasks,
  }}};
  await resetScenario([session]);
  for (const reload of [false,true]) {
    if (reload) await reloadRenderer();
    await waitVisible('retry-T4');
    assert(await evalJs("document.querySelectorAll('.im-task-card').length===7 && document.querySelectorAll('.im-tabs button').length===4 && document.querySelector('.im-meter').value===5 && document.querySelectorAll('.im-status.blocked').length===1"), 'seven-task implementation renders on startup and reload');
  }
  await shot('20-implement-restore');
}

async function testWideBoard(record) {
  const session = departmentSession();
  await resetScenario([session]);
  await waitVisible('wave-next');
  const { bounds } = await getState();
  let sidebarClosed = false;
  const alignment = index => evalJs(`(() => {
    const b = document.querySelector('.tk-waves.board');
    const wave = b.children[${index}];
    const left = wave.getBoundingClientRect().left - b.getBoundingClientRect().left;
    return { scroll: b.scrollLeft, max: b.scrollWidth - b.clientWidth, left };
  })()`);
  const waitAligned = async (index, label) => {
    let actual;
    try {
      await waitFor(async () => {
        actual = await alignment(index);
        return Math.abs(actual.left) < 2;
      }, label);
    } catch (error) {
      throw new AssertionError(error.message, { index, ...actual });
    }
    return actual;
  };
  try {
    for (const { width, closed } of [
      { width: 1520, closed: false }, { width: 1280, closed: false },
      { width: 1000, closed: false }, { width: 1000, closed: true },
    ]) {
      await rpc.call('resize-window', { width, height: width === 1520 ? 930 : 820 });
      if (closed) {
        await click('.menu-btn');
        sidebarClosed = true;
        await sleep(600);
      }
      await evalJs("document.querySelector('.tk-waves.board').scrollTo({ left: 0, behavior: 'instant' })");
      await waitAligned(0, 'first wave aligned');
      const layout = await evalJs(`(() => {
        const b = document.querySelector('.tk-waves.board');
        const w = b.firstElementChild;
        const card = w.querySelector('.tk-card');
        const title = card.querySelector('.tk-card-title');
        return { width: b.clientWidth, column: w.getBoundingClientRect().width,
          gap: parseFloat(getComputedStyle(b).columnGap), waves: b.children.length,
          sidebarClosed: document.querySelector('.sidebar').classList.contains('closed'),
          extra: card.clientWidth - title.offsetWidth,
          overflow: document.querySelector('.tab-tasks').scrollWidth - document.querySelector('.tab-tasks').clientWidth,
          detailsClosed: !card.querySelector('details').open };
      })()`);
      const columns = layout.width >= 1100 ? 3 : layout.width >= 760 ? 2 : 1;
      record.notes.push(`board width=${width} ${JSON.stringify(layout)} columns=${columns}`);
      assert(layout.sidebarClosed === closed && layout.detailsClosed && layout.extra < 42 && layout.overflow < 2
        && Math.abs(layout.column - ((layout.width + 16) / columns - 16)) < 2,
      'board uses full width and fits readable columns', layout);
      if (width === 1000 && !closed) {
        await shot('19-board-' + width);
        await click('.tk-more summary');
        assert(await evalJs("!!document.querySelector('.tk-more[open] .tk-file-chip')"), 'details reveal full paths');
        await click('.tk-more summary');
      } else {
        await shot('19-board-' + width + (closed ? '-sidebar-closed' : ''));
      }
      assert(!await enabled('wave-prev'), 'first wave disables previous');
      for (let i = 1; i <= layout.waves - columns; i++) {
        assert(await enabled('wave-next'), 'next wave available before last page', { i, layout });
        await click(byId('wave-next'));
        const actual = await waitAligned(i, `next wave ${i + 1} aligned`);
        record.notes.push(`wave ${i + 1} ${JSON.stringify(actual)}`);
      }
      const last = await alignment(layout.waves - columns);
      assert(!await enabled('wave-next') && Math.abs(last.scroll - last.max) < 2,
        'last page reached and next disabled', { layout, last });
      await click(byId('wave-prev'));
      await waitAligned(layout.waves - columns - 1, 'previous wave aligned');
      assert(await enabled('wave-next'), 'next enabled after moving back');
    }
  } finally {
    if (sidebarClosed) await click('.menu-btn');
    await rpc.call('resize-window', { width: bounds.width, height: bounds.height });
  }
}

async function testServerWorkspace() {
  await resetScenario([], { root: PROJECT_ROOT });
  await click(byId('server-open'));
  await waitVisible('server-panel');
  assert(await evalJs(`document.querySelector('[data-testid="server-open"]').getAttribute('aria-pressed') === 'true'`), 'server sidebar entry pressed');
  assert(await evalJs(`!document.querySelector('.terminal-toggle')`), 'Pi terminal toggle hidden on server page');
  await shot('server-empty');

  const connectOne = async ({ host, port = '22', username = 'deploy', password = 'secret-demo-password', saveToProject = false, expectChanged = false }) => {
    await click(byId('server-add'));
    await waitVisible('server-connect-dialog');
    await fill('server-host', host);
    await fill('server-port', port);
    await fill('server-username', username);
    await fill('server-password', password);
    if (saveToProject) {
      await click(byId('server-save-project'));
    }
    await click(byId('server-connect-submit'));
    await waitVisible('server-fingerprint-dialog');
    if (expectChanged) {
      assert(await evalJs(`document.querySelector('[data-testid="server-fingerprint-dialog"]').textContent.includes('指纹已变更')`), 'changed host key warning shown');
      await shot('server-fingerprint-changed');
    } else {
      await shot('server-fingerprint');
    }
    await click(byId('server-fingerprint-accept'));
    await waitFor(() => evalJs(`!document.querySelector('[data-testid="server-fingerprint-dialog"]')`), 'fingerprint dialog closed');
  };

  const openSwitcher = async () => {
    const isOpen = await evalJs(`!!document.querySelector('[data-testid="server-switcher-menu"]')`);
    if (!isOpen) {
      await click(byId('server-switcher'));
      await waitVisible('server-switcher-menu');
    }
  };
  const switchServerTab = async (index) => {
    await openSwitcher();
    await click('[data-testid="server-tab"]', { index });
    await waitFor(() => evalJs(`!document.querySelector('[data-testid="server-switcher-menu"]')`), 'switcher closed after selecting server');
  };
  const closeServerTab = async (index) => {
    await openSwitcher();
    await click('[data-testid="server-tab-close"]', { index });
  };
  const serverCount = () => evalJs(`(() => { const el = document.querySelector('[data-testid="server-switcher-count"]'); return el ? parseInt(el.textContent, 10) : 0; })()`);

  await connectOne({ host: '192.0.2.10', saveToProject: true });
  await waitFor(async () => (await serverCount()) === 1 && await evalJs(`!!document.querySelector('.server-terminal .xterm')`), 'first server terminal ready');
  assert(await evalJs(`!document.querySelector('.server-terminal-head')`), 'no duplicate terminal header bar');
  // Verify saved profile persisted encrypted (never plaintext) and added to .gitignore.
  const serversJsonPath = path.join(PROJECT_ROOT, '.MaiLuo', 'servers.json');
  const gitignorePath = path.join(PROJECT_ROOT, '.MaiLuo', '.gitignore');
  await waitFor(() => fs.existsSync(serversJsonPath), 'servers.json written after connect');
  const savedRaw = fs.readFileSync(serversJsonPath, 'utf8');
  assert(!savedRaw.includes('secret-demo-password'), 'plaintext password must not appear in servers.json');
  assert(fs.existsSync(gitignorePath) && fs.readFileSync(gitignorePath, 'utf8').includes('servers.json'), '.gitignore ignores servers.json');
  // Re-open connect dialog to verify form fields reset, inspect saved server list, and connect via saved profile.
  await click(byId('server-add'));
  await waitVisible('server-saved-list');
  assert(await evalJs(`document.querySelector('[data-testid="server-name"]').value === '' && document.querySelector('[data-testid="server-host"]').value === '' && document.querySelector('[data-testid="server-port"]').value === '22' && document.querySelector('[data-testid="server-username"]').value === '' && document.querySelector('[data-testid="server-password"]').value === ''`), 'connect dialog resets old endpoint fields when reopened');
  assert(await evalJs(`document.querySelector('[data-testid="server-saved-item"]').textContent.includes('192.0.2.10:22') && document.querySelector('[data-testid="server-saved-item"]').textContent.includes('已存密码')`), 'saved profile shown with password badge');
  await shot('server-saved-profiles');
  // Select saved profile then click "改为新连接" to verify endpoint fields are cleared too.
  await click('[data-testid="server-saved-item"] .server-saved-select');
  await waitFor(() => evalJs(`document.querySelector('[data-testid="server-host"]').value === '192.0.2.10'`), 'saved profile populates form');
  await click('.server-saved-reset');
  await waitFor(() => evalJs(`document.querySelector('[data-testid="server-host"]').value === '' && document.querySelector('[data-testid="server-username"]').value === '' && document.querySelector('[data-testid="server-port"]').value === '22'`), 'switching to new connection clears endpoint fields');
  await click(byId('server-saved-connect'));
  await waitVisible('server-fingerprint-dialog');
  await click(byId('server-fingerprint-accept'));
  await waitFor(async () => (await serverCount()) === 2, 'connected using saved encrypted password');
  await closeServerTab(1);
  await waitFor(async () => (await serverCount()) === 1, 'closed duplicate saved tab');
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="server-switcher-menu"]')`), 'Escape closes server switcher');
  await connectOne({ host: '192.0.2.11', expectChanged: true });
  await waitFor(async () => (await serverCount()) === 2, 'second server tab opened');

  // Verify dropdown lists both servers, test inline tab rename + persistence, and screenshot open switcher menu.
  await openSwitcher();
  assert(await evalJs(`document.querySelectorAll('[data-testid="server-tab"]').length === 2`), 'dropdown lists 2 servers');
  await click('[data-testid="server-tab-rename"]', { index: 0 });
  await waitVisible('server-tab-rename-input');
  await fill('server-tab-rename-input', '生产 API 节点');
  await click(byId('server-tab-rename-save'));
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="server-tab-rename-input"]') && document.querySelectorAll('[data-testid="server-tab"]')[0].textContent.includes('生产 API 节点')`), 'server 1 renamed inline');
  await waitFor(() => JSON.parse(fs.readFileSync(serversJsonPath, 'utf8')).profiles[0]?.name === '生产 API 节点', 'renamed server persisted to servers.json');
  await shot('server-switcher-open');
  // Switch back to server 1 via dropdown and verify trigger shows custom name + delayed planning keeps bound target!
  await click('[data-testid="server-tab"]', { index: 0 });
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="server-switcher-menu"]')`), 'switcher closed after choosing server 1');
  assert(await evalJs(`document.querySelector('[data-testid="server-switcher"]').textContent.includes('生产 API 节点')`), 'switcher trigger displays custom server name');
  await fill('server-ai-goal', '跨标签延迟规划检查磁盘');
  await click(byId('server-ai-submit'));
  // Immediately switch to server 2 while server 1 plan is still in-flight.
  await switchServerTab(1);
  await sleep(800);
  assert(await evalJs(`!document.querySelector('[data-testid="server-ai-scope-dialog"]')`), 'server 1 plan does not pop over server 2');
  // Switch back to server 1 — its bound scope dialog appears showing server 1 address!
  await switchServerTab(0);
  await waitVisible('server-ai-scope-dialog');
  assert(await evalJs(`document.querySelector('[data-testid="server-ai-scope-target"]').textContent.includes('192.0.2.10:22')`), 'scope dialog bound to server 1 snapshot');
  assert(await evalJs(`document.querySelector('[data-testid="server-ai-scope-dialog"]').textContent.includes('高危')`), 'high risk step flagged in scope dialog');
  // Open command palette over scope dialog via Ctrl+K and press Escape — only palette closes!
  await key('K', ['control']);
  await waitVisible('command-palette');
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="command-palette"]')`), 'palette closed on Escape');
  assert(await evalJs(`!!document.querySelector('[data-testid="server-ai-scope-dialog"]')`), 'scope dialog stays open after closing palette');
  // Switching to schedule via command palette hides the Teleport scope dialog cleanly.
  await key('K', ['control']);
  await waitVisible('command-palette');
  await fill('command-palette-input', '打开任务排期看板');
  await key('Enter');
  await waitVisible('schedule-panel');
  assert(await evalJs(`!document.querySelector('[data-testid="server-ai-scope-dialog"]')`), 'scope dialog hidden on schedule page');
  await click(byId('server-open'));
  await waitVisible('server-panel');
  await waitVisible('server-ai-scope-dialog');
  await shot('server-ai-scope');
  // Opt into redacted output summary explicitly.
  await click(byId('server-ai-allow-summary'));
  await click(byId('server-ai-authorize'));
  await waitVisible('server-ai-approval');
  await shot('server-ai-approval');
  // Switch to server 2 while server 1 waits for approval — verify state isolation & background attention badge!
  await switchServerTab(1);
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="server-ai-approval"]')`), 'server 2 does not show server 1 approval');
  assert(await evalJs(`document.querySelector('[data-testid="server-switcher"]').textContent.includes('待确认')`), 'switcher surfaces background approval badge');
  await switchServerTab(0);
  await waitVisible('server-ai-approval');
  await click(byId('server-ai-approve-step'));
  await waitFor(() => evalJs(`document.querySelector('.server-ai-log').textContent.includes('根分区使用率 62%')`), 'AI summary rendered after execution');

  // Verify AI panel horizontal drag-resize via splitter and double-click reset.
  const beforeAiW = await evalJs(`Math.round(document.querySelector('.server-assistant').getBoundingClientRect().width)`);
  await evalJs(`(() => {
    const el = document.querySelector('[data-testid="server-splitter"]');
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, clientX: x + 90, clientY: y }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: x + 90, clientY: y }));
  })()`);
  await waitFor(async () => {
    const afterAiW = await evalJs(`Math.round(document.querySelector('.server-assistant').getBoundingClientRect().width)`);
    return afterAiW >= beforeAiW + 70;
  }, 'AI panel resized wider via splitter');
  await shot('server-workspace-light');
  await evalJs(`document.querySelector('[data-testid="server-splitter"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await waitFor(async () => Math.abs((await evalJs(`Math.round(document.querySelector('.server-assistant').getBoundingClientRect().width)`)) - 348) <= 4, 'AI panel double-click resets default width');

  await evalJs(`document.documentElement.dataset.theme = 'dark'`);
  await sleep(180);
  await shot('server-workspace-dark');
  await evalJs(`document.documentElement.dataset.theme = 'light'`);

  // Verify switching to schedule and back keeps both server tabs alive!
  await click(byId('schedule-open'));
  await waitVisible('schedule-panel');
  await click(byId('server-open'));
  await waitVisible('server-panel');
  assert((await serverCount()) === 2, 'server tabs survive page switches');

  // Verify password is never echoed into any AI IPC call.
  const calls = (await getState()).calls.filter(c => String(c.channel).startsWith('server:ai-'));
  assert(calls.length >= 2 && !JSON.stringify(calls).includes('secret-demo-password'), 'SSH password never sent to AI IPC');

  // Close servers cleanly via dropdown menu.
  await closeServerTab(1);
  await waitFor(async () => (await serverCount()) === 1, 'second server tab closed');
  await closeServerTab(0);
  await waitFor(async () => (await serverCount()) === 0 && await evalJs(`!!document.querySelector('[data-testid="server-empty-connect"]')`), 'last server tab closed');

  // Delete saved server profile from project and confirm it is removed from servers.json.
  await click(byId('server-empty-connect'));
  await waitVisible('server-saved-list');
  await evalJs('window.__useConfirmDialog = true');
  await click(byId('server-saved-delete'));
  await waitVisible('confirm-dialog');
  await click(byId('confirm-ok'));
  await evalJs('window.__useConfirmDialog = false');
  await waitFor(() => evalJs(`!document.querySelector('[data-testid="server-saved-list"]')`), 'saved profile deleted from dialog');
  assert(JSON.parse(fs.readFileSync(serversJsonPath, 'utf8')).profiles.length === 0, 'servers.json cleared after delete');
}

async function testServerAiConversations() {
  await resetScenario([], { root: PROJECT_ROOT });
  await click(byId('server-open'));
  await waitVisible('server-panel');
  await click(byId('server-add'));
  await waitVisible('server-connect-dialog');
  await fill('server-host', '192.0.2.31');
  await fill('server-port', '22');
  await fill('server-username', 'deploy');
  await fill('server-password', 'session-fixture-password');
  await click(byId('server-save-project'));
  await click(byId('server-connect-submit'));
  await waitVisible('server-fingerprint-dialog');
  await click(byId('server-fingerprint-accept'));
  await waitVisible('server-ai-new-conversation');
  await waitFor(() => evalJs(`document.querySelectorAll('[data-testid="server-ai-conversation"]').length === 1`), 'initial AI conversation');
  const conversationIds = () => evalJs(`Array.from(document.querySelectorAll('[data-testid="server-ai-conversation"]'), el => el.dataset.conversationId)`);
  const selectConversation = async id => {
    await click(`[data-testid="server-ai-conversation"][data-conversation-id="${id}"] .server-ai-conversation-select`);
  };
  const [firstId] = await conversationIds();
  assert(firstId, 'initial conversation has a stable ID');
  const goal = '多会话延迟归属检查磁盘';
  await fill('server-ai-goal', goal);
  await click(byId('server-ai-submit'));
  await click(byId('server-ai-new-conversation'));
  await waitFor(async () => (await conversationIds()).length === 2, 'new conversation appended');
  const [originalId, secondId] = await conversationIds();
  assert(originalId === firstId && secondId && secondId !== firstId, 'new conversation has a distinct ID');
  assert(await evalJs(`document.querySelector('[data-testid="server-ai-conversation"][data-conversation-id="${secondId}"] .server-ai-conversation-select')?.getAttribute('aria-current') === 'true'`), 'new conversation is selected');
  await waitFor(async () => (await getState()).calls.some(c => c.channel === 'mock:server-ai-plan-complete'), 'background planning completes', 10000);
  await sleep(100);
  assert(!await visible('server-ai-scope-dialog'), 'background plan must not show its scope dialog in the new conversation');
  assert(!(await evalJs(`document.querySelector('.server-ai-log')?.textContent || ''`)).includes(goal), 'new conversation does not contain the first goal');
  await selectConversation(firstId);
  await waitVisible('server-ai-scope-dialog');
  await click(byId('server-ai-allow-summary'));
  await click(byId('server-ai-authorize'));
  await waitVisible('server-ai-approval');
  await selectConversation(secondId);
  assert(!await visible('server-ai-approval'), 'background approval stays with its conversation');
  await selectConversation(firstId);
  await waitVisible('server-ai-approval');
  await click(byId('server-ai-approve-step'));
  await selectConversation(secondId);
  await waitFor(async () => (await getState()).calls.some(c => c.channel === 'mock:server-ai-event' && c.payload?.type === 'done'), 'background execution completes', 10000);
  await sleep(150); // Let the renderer process the delivered event while the second conversation is still selected.
  assert(!(await evalJs(`document.querySelector('.server-ai-log')?.textContent || ''`)).includes('根分区使用率 62%'), 'background result does not leak into the selected conversation');
  await selectConversation(firstId);
  await waitFor(() => evalJs(`document.querySelector('.server-ai-log')?.textContent.includes('根分区使用率 62%')`), 'result belongs to original conversation');
  await waitFor(async () => {
    const calls = (await getState()).calls;
    const savedSnapshot = calls.findLast(c => c.channel === 'server:ai-history-save'
      && c.payload?.conversations?.length === 2 && JSON.stringify(c.payload).includes('根分区使用率 62%'));
    return savedSnapshot && calls.some(c => c.channel === 'mock:server-ai-history-saved' && c.payload?.requestSeq === savedSnapshot.seq && c.payload?.ok);
  }, 'completed result saved in both-conversation snapshot');
  await rpc.call('server-ai-history-flush');
  const dataDir = path.join(PROJECT_ROOT, '.MaiLuo');
  const endpointHash = createHash('sha256').update(JSON.stringify(['192.0.2.31', 22, 'deploy'])).digest('hex');
  const historyFile = path.join(dataDir, `server-ai-history-${endpointHash}.json`);
  assert(fs.existsSync(historyFile), 'real history store wrote this server’s encrypted file');
  const historyBytes = fs.readFileSync(historyFile, 'utf8');
  assert(JSON.parse(historyBytes).ciphertext && !historyBytes.includes(goal) && !historyBytes.includes('根分区使用率 62%') && !historyBytes.includes('session-fixture-password'), 'history file keeps goal, output and credentials out of plaintext');
  assert(fs.readFileSync(path.join(dataDir, '.gitignore'), 'utf8').includes('/server-ai-history-*'), 'encrypted history files are ignored by Git');
  await click(byId('server-switcher'));
  await waitVisible('server-switcher-menu');
  await click(byId('server-tab-close'));
  await waitVisible('server-empty-connect');
  // Destroy renderer memory before reconnecting, so restored data must come from the store.
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await click(byId('server-open'));
  await waitVisible('server-empty-connect');
  await click(byId('server-empty-connect'));
  await waitVisible('server-saved-list');
  await click(byId('server-saved-connect'));
  await waitVisible('server-fingerprint-dialog');
  await click(byId('server-fingerprint-accept'));
  await waitFor(async () => (await conversationIds()).length === 2, 'conversations restored after reconnect');
  const restoredIds = await conversationIds();
  assert(restoredIds.includes(firstId) && restoredIds.includes(secondId), 'reconnected server restores both conversation IDs', restoredIds);
  await selectConversation(firstId);
  await waitFor(() => evalJs(`document.querySelector('.server-ai-log')?.textContent.includes('根分区使用率 62%')`), 'original result restored after reconnect');
  await selectConversation(secondId);
  assert(!(await evalJs(`document.querySelector('.server-ai-log')?.textContent || ''`)).includes('根分区使用率 62%'), 'restored second conversation remains isolated');
  const historyCalls = (await getState()).calls.filter(c => c.channel === 'server:ai-history-load');
  assert(historyCalls.length >= 2 && historyCalls[0].payload.serverId !== historyCalls.at(-1).payload.serverId, 'history loads again using the new connection ID');
  await shot('server-ai-conversations-restored');
}

const tests = [
  ['01-boot-terminal-and-layout', testBootTerminalAndLayout],
  ['02-requirement-crud', testRequirementCrud],
  ['02-requirement-groups', testRequirementGroups],
  ['02-free-chat-continuity', testFreeChatContinuity],
  ['23-schedule', testSchedule],
  ['24-server', testServerWorkspace],
  ['24-server-ai-sessions', testServerAiConversations],
  ['03-discussion-progress-label', testDiscussionProgress],
  ['04-discussion-context', testDiscussionContext],
  ['05-discussion-blocked', testDiscussionBlocked],
  ['05-discussion-scenario', testDiscussionScenario],
  ['05-discussion-seed', testDiscussionSeed],
  ['05-business-flow', testDiscussionFlow],
  ['05-decision-option', testDecisionOption],
  ['05-decision-conflict-loop', testDecisionConflictLoop],
  ['05-document-history-restore', testDocumentHistory],
  ['05-decision-dedupe-custom', testDecisionDeduplication],
  ['05-document-edit', testDocumentEdit],
  ['05-requirement-check', testRequirementCheck],
  ['05-decision-defer', testDecisionDefer],
  ['05-discussion-error-retry', testDiscussionErrorRetry],
  ['05-gate-coverage', testGateCoverage],
  ['05-discussion-dark-narrow-long', testDiscussionDarkNarrowLong],
  ['06-legacy-discussion-migration', testLegacyDiscussionMigration],
  ['07-duplicate-click-busy-cancel', testDuplicateClickBusyCancel],
  ['07-workflow-running-motion', testWorkflowRunningMotion],
  ['08-stale-cross-session-discussion', testStaleCrossSessionDiscussion],
  ['09-stale-cross-session-analysis', testStaleCrossSessionAnalysis],
  ['10-discussion-reset', testResetDiscussion],
  ['11-theme-gradient', testThemeGradient],
  ['11-titlebar-theme-motion', testTitlebarThemeMotion],
  ['11-titlebar-window-controls', testWindowControls],
  ['11-terminal-drawer-motion', testTerminalDrawerMotion],
  ['11-drawer-drag-collapse-resize', testDrawerDragCollapseResize],
  ['12-sidebar-physical-collapse', testSidebarPhysicalCollapse],
  ['13-persistence-reload-discussion', testPersistenceReloadDiscussion],
  ['14-keyboard-navigation', testKeyboardNavigation],
  ['15-requestid-protocol', testRequestIdProtocol],
  ['16-reload-during-pending-discussion', testReloadDuringPendingDiscussion],
  ['17-db-design-tab', testDbDesignTab],
  ['18-code-design', testCodeDesign],
  ['18-tasks-tab', testTasksTab],
  ['19-wide-board', testWideBoard],
  ['20-implement-restore', testImplementRestore],
  ['21-requirement-rollback', testRequirementRollback],
];

async function main() {
  writeJson(path.join(RUN_DIR, 'run.json'), {
    runId: RUN_ID, startedAt, repoRoot: REPO_ROOT, only: ONLY, buildRequested: DO_BUILD, build,
  });
  log(`run ${RUN_ID}`);
  log(`artifacts: ${RUN_DIR}`);
  log(`build stale=${build.stale} output=${build.outputMtime} source=${build.newestSourceMtime}`);
  await rpc.start();
  log(`fixture ready electron=${rpc.versions?.electron || '?'} chrome=${rpc.versions?.chrome || '?'}`);
  for (const [name, fn] of tests) {
    if (rpc.wedged) {
      results.push({ name, status: 'skip', reason: 'fixture stopped responding', screenshots: [] });
      log(`TEST skip: ${name} (fixture stopped responding)`);
      continue;
    }
    await runTest(name, fn);
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (rpc.child && rpc.child.exitCode == null) {
    try {
      const state = await getState(300);
      writeJson(path.join(RUN_DIR, 'fixture-state-final.json'), state);
    } catch { /* ignore */ }
  }
  await rpc.shutdown();
}

process.on('SIGINT', async () => {
  log('SIGINT received, shutting down');
  await shutdown();
  writeFindings(true);
  process.exit(130);
});

try {
  await main();
} catch (e) {
  log(`FATAL: ${e?.stack || e}`);
  results.push({
    name: 'runner-fatal', status: 'fail', error: String(e?.message || e),
    details: e?.details || null, screenshots: [], notes: [], durationMs: 0,
  });
} finally {
  await shutdown();
  const findings = writeFindings(true);
  log(`summary: total=${findings.summary.total} passed=${findings.summary.passed} failed=${findings.summary.failed} skipped=${findings.summary.skipped}`);
  log(`findings: ${path.join(RUN_DIR, 'findings.json')}`);
  process.exit(findings.summary.failed > 0 ? 1 : 0);
}
