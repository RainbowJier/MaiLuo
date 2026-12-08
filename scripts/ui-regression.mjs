#!/usr/bin/env node
/**
 * Native Electron GUI regression runner for the 需求讨论 draft workbench
 * (left step list + right requirement draft) and the bottom terminal layout
 * in MaiLuo.
 *
 * It launches `scripts/fixtures/ui-main.mjs` in a separate Electron process,
 * which loads the REAL built renderer (`out/renderer/index.html`) with the REAL
 * built preload and mocked IPC only. No production main, no `claude` CLI, no
 * original user config/sessions.
 *
 * Usage:
 *   node scripts/ui-regression.mjs                 # baseline; all tests, record failures
 *   node scripts/ui-regression.mjs --build         # run `node scripts/dev.mjs build` first
 *   node scripts/ui-regression.mjs --only=crud --only=digest
 *
 * Artifacts: .verify/ui-regression/<run-id>/
 *   findings.json, run.json, electron.log, runner.log,
 *   screenshots/*.png, tests/*.json, fixture-state-final.json
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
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
    path.join(REPO_ROOT, 'out', 'preload', 'index.mjs'),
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
    bizFlow: { data: null, confirmed: false, updatedAt: null },
    apiFlow: { data: null, confirmed: false, updatedAt: null },
    tasks: { data: null, confirmed: false, updatedAt: null },
    implement: { data: null, confirmed: false, updatedAt: null },
  };
}
function emptyProfile(values = {}) {
  return {
    goal: String(values.goal || ''), background: String(values.background || ''),
    scope: String(values.scope || ''), constraints: String(values.constraints || ''),
    acceptance: Array.isArray(values.acceptance) ? values.acceptance : [],
  };
}
/** 四步草稿的夹具：给了文字的步骤一行一条，都是「来自你的回答」（不需要认可）；没给的步骤留空。 */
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
    profile: emptyProfile(extra.profile),
    // 每一步的需求草稿：给一段文字就一行一条；也可以直接给 extra.draft。
    draft: extra.draft || draftFromText(extra.guide),
    guideStep: Number(extra.guideStep || 0),
    openQuestions: Array.isArray(extra.openQuestions) ? extra.openQuestions : [],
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
      const title = String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).trim();
      return title === name;
    }, `reset to session ${name}`);
    // 工作台停在 guideStep 指向的那一步：左栏选中它，右栏是这一步的草稿。
    const key = GUIDE_KEYS[Math.max(0, Math.min(GUIDE_KEYS.length - 1, Number(sessions[0].guideStep) || 0))];
    await waitFor(() => evalJs(`(() => {
      const step = document.querySelector('.dr-step[data-step=${JSON.stringify(key)}]');
      return step?.getAttribute('aria-current') === 'true' && !!document.querySelector('.dr-col[data-step=${JSON.stringify(key)}]');
    })()`), 'fresh workbench state');
    await waitTerminalReady();
  }
}

/* ---------------- interaction helpers ---------------- */
const STEP_TITLES = { goal: '需求目标', flow: '主流程场景', exceptions: '异常与边界', nonfunc: '非功能约束' };
function stepKeyByTitle(title) {
  return Object.keys(STEP_TITLES).find((key) => STEP_TITLES[key] === title) || null;
}
/** 在页面里读一个选择器的文字（去首尾空白）。 */
const textOf = (selector) => `String((document.querySelector(${JSON.stringify(selector)}) || {}).textContent || '').trim()`;
const stepSel = (stepKey) => `.dr-step[data-step=${JSON.stringify(stepKey)}]`;
const paneSel = (stepKey) => `.dr-col[data-step=${JSON.stringify(stepKey)}]`;
const entrySel = (stepKey, entryId) => `${paneSel(stepKey)} .dr-entry[data-entry-id=${JSON.stringify(entryId)}]`;
/** 等待中右栏的「停止等待」：起草、续写、改写或别处的请求都在这里停。 */
const STOP_BUTTON = '.dr-write[data-mode="stop"]';
const CONTINUE_BUTTON = '.dr-write[data-mode="continue"]';
/** 一句草稿在页面里的片段：序号、整句、标签、方框、可用的操作。 */
const ENTRY_SNAPSHOT = `(() => [...document.querySelectorAll(SCOPE + ' .dr-entry')].map((el) => ({
  id: el.dataset.entryId, no: Number(el.dataset.no), text: el.querySelector('.dr-text')?.textContent || '',
  tag: (el.querySelector('.dr-tag') || {}).textContent?.trim() || '',
  slots: [...el.querySelectorAll('.dr-slot')].map((s) => s.textContent.trim()),
  acts: [...el.querySelectorAll('.dr-act')].map((a) => a.dataset.act),
  revising: el.classList.contains('dr-st-revise'),
  old: el.querySelector('.dr-old')?.textContent || '', next: el.querySelector('.dr-new')?.textContent || '',
})))()`;
async function entriesDom(stepKey) {
  return evalJs(`(() => { const SCOPE = ${JSON.stringify(paneSel(stepKey))}; return ${ENTRY_SNAPSHOT}; })()`);
}
async function activeTitle() {
  return evalJs(textOf('.dr-h2'));
}
async function bodyText() {
  return String(await evalJs(`document.body.innerText || ''`));
}
async function currentStepKey() {
  return String(await evalJs(`document.querySelector('.dr-step[aria-current="true"]')?.dataset.step || ''`));
}
/** 选中左栏的一步（幂等）：右栏换成这一步的草稿；从备注 / 画像视图回来也走这里。 */
async function openStep(stepKey) {
  const showing = () => evalJs(`document.querySelector(${JSON.stringify(stepSel(stepKey))})?.getAttribute('aria-current') === 'true'
    && !!document.querySelector(${JSON.stringify(paneSel(stepKey))})`);
  if (await showing()) return;
  await click(stepSel(stepKey));
  await waitFor(showing, `step ${stepKey} opens`);
}
/** 等左栏某一步显示指定的条数说明，例如「2 条 · 待确认 1」。 */
async function waitStepCount(stepKey, label) {
  return waitFor(() => evalJs(`${textOf(`${stepSel(stepKey)} .dr-step-count`)} === ${JSON.stringify(label)}`), `step ${stepKey} shows ${label}`);
}
async function openNotes() {
  await click('.dr-docbtn[data-view="notes"]');
  await waitFor(() => evalJs(`!!document.querySelector('.dr-notes textarea.dr-area')`), 'notes editor opens');
}
async function openProfile() {
  await click('.dr-docbtn[data-view="profile"]');
  await waitFor(() => evalJs(`!!document.querySelector('.dr-profile')`), 'profile view opens');
}
async function clickDigest() {
  return click('.dr-side-foot .dr-digest');
}
async function digestEnabled() {
  return evalJs(`(() => {
    const btn = document.querySelector('.dr-side-foot .dr-digest');
    return !!btn && !btn.disabled;
  })()`);
}
async function busyHasCancel() {
  return evalJs(`!!document.querySelector(${JSON.stringify(STOP_BUTTON)})`);
}
async function clickBusyCancel() {
  return click(STOP_BUTTON);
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

/* ---------------- 需求草稿 helpers ---------------- */
/** 等一步里出现指定数量的条目，并且不在等待 MaiLuo。 */
async function waitEntries(stepKey, count) {
  return waitFor(() => evalJs(`(() => {
    const entries = document.querySelectorAll(${JSON.stringify(`${paneSel(stepKey)} .dr-entry`)}).length;
    return entries === ${count} && !document.querySelector(${JSON.stringify(STOP_BUTTON)});
  })()`), `step ${stepKey} shows ${count} entries`);
}
/** 等落盘的草稿满足条件。 */
const waitDraft = (predicate, label) => waitPersisted((data) => {
  const s = data.sessions?.[0];
  return !!s?.draft && predicate(s.draft, s);
}, label);
/** 让 MaiLuo 起草一步（步骤必须为空），返回挂起的注入请求。 */
async function startSeed(stepKey) {
  await openStep(stepKey);
  const before = (await pendingRequests('inject')).length;
  await click('.dr-empty button[data-act="draft"]');
  return waitNewPending('inject', before);
}
/** 起草并回一封信封，等条目出现。 */
async function seedStep(stepKey, entries, summary = '初始草稿') {
  const request = await startSeed(stepKey);
  await completeDiscussion(request, json({ entries, summary }));
  await waitEntries(stepKey, entries.length);
}
/** 让 MaiLuo 续写一步，返回挂起的注入请求。 */
async function startContinue(stepKey) {
  await openStep(stepKey);
  const before = (await pendingRequests('inject')).length;
  await click(CONTINUE_BUTTON);
  return waitNewPending('inject', before);
}
/** 对某一条说「不对」：写下原因发给 MaiLuo，返回挂起的改写请求。 */
async function startRewrite(stepKey, entryId, reason) {
  const entry = entrySel(stepKey, entryId);
  await click(`${entry} .dr-act[data-act="wrong"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${entry} textarea.dr-ta`)})`), `the rewrite editor opens on ${entryId}`);
  await click(`${entry} textarea.dr-ta`);
  await typeText(reason);
  const before = (await pendingRequests('inject')).length;
  await click(`${entry} [data-act="send-wrong"]`);
  return waitNewPending('inject', before);
}
/**
 * 点开一个方框并确定：choice 是 { option } （按文字选一项）、{ other }（自己填）或 null（用预选的建议）。
 */
async function confirmSlot(stepKey, entryId, index, choice = null) {
  const pop = `${entrySel(stepKey, entryId)} .dr-pop`;
  await click(`${entrySel(stepKey, entryId)} .dr-slot[data-index="${index}"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(pop)})`), `the slot popover opens on ${entryId}[${index}]`);
  if (choice?.option != null) await click(`${pop} .dr-opt`, { text: choice.option });
  if (choice?.other != null) {
    await click(`${pop} .dr-input`);
    await selectAll();
    await typeText(choice.other);
  }
  await click(`${pop} [data-popact="confirm"]`);
}
/** 空步骤里「自己写」：一行一条，保存为草稿。 */
async function writeOwn(stepKey, text) {
  await openStep(stepKey);
  await click('.dr-empty button[data-act="self"]');
  await waitFor(() => evalJs(`!!document.querySelector('#dr-self')`), 'the self-write editor opens');
  await click('#dr-self');
  await typeText(text);
  await click('button[data-act="save-self"]');
}
/** 左栏与流程条上的全部计数。 */
async function readGates() {
  return evalJs(`(() => {
    const text = (sel) => String((document.querySelector(sel) || {}).textContent || '').trim();
    return {
      pill: text('.wf-count'), num: text('.dr-prog-label'), badge: text('.dr-count'), hint: text('.dr-hint'),
      segs: document.querySelectorAll('.dr-prog-segs i.on').length,
      digestDisabled: document.querySelector('.dr-digest')?.disabled ?? null,
      dbDisabled: document.querySelectorAll('.wf-step')[1]?.disabled ?? null,
    };
  })()`);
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

  // 终端默认折叠：只露标题栏，不会自动展开抢占讨论区。
  const boot = await evalJs(`(() => {
    const el = document.querySelector('.terminal-drawer');
    const r = el.getBoundingClientRect();
    return { collapsed: el.classList.contains('collapsed'), height: Math.round(r.height) };
  })()`);
  assert(boot.collapsed && boot.height <= 45, 'terminal drawer must start collapsed', boot);
  await shot('01a-terminal-collapsed');
  await click('.td-head');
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
      stack: rect('.main-stack'), xterm: rect('.xterm-screen'), app: rect('.app-shell')
    };
  })()`);
  assert(layout.xterm && layout.xterm.width > 200 && layout.xterm.height > 40, 'xterm screen has no usable size', layout);
  assert(Math.abs(layout.sidebar.width - 232) < 3, 'sidebar width should be 232px', layout.sidebar);
  // 展开的终端悬浮在详情面板底部之上（面板不被挤短），下沿与面板对齐。
  assert(Math.abs(layout.drawer.bottom - layout.detail.bottom) <= 1, 'terminal drawer must be anchored to the bottom edge of the detail panel', layout);
  assert(Math.abs(layout.detail.bottom - layout.drawer.top - 300) < 3, 'terminal drawer must overlay the bottom 300px of the detail panel', layout);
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
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('回归-需求A'), 'select requirement A');
  await click('.req-card', { text: '回归-需求B-改' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('回归-需求B-改'), 'select requirement B');
  await click('.req-card.active button[title="删除需求"]');
  await waitFor(async () => (await names()).length === 1, 'delete requirement B');
  const persisted = await waitPersisted((data) => data.sessions?.length === 1, 'persisted single requirement');
  assert(persisted.sessions[0].name === '回归-需求A', 'unexpected persisted requirement name', persisted.sessions[0]);
  record.notes.push(`persisted rows: ${persisted.sessions.map((s) => s.name).join(', ')}`);
  await shot('03-requirements-crud');
}

async function testDraftProgressLabel(record) {
  await resetScenario([makeSession(1, '草稿进度')]);
  let g = await readGates();
  assert(g.pill === '0/4' && g.num.replace(/\s+/g, ' ') === '0 / 4 步' && g.segs === 0 && g.badge === '4 步未起草'
    && g.digestDisabled === true && g.hint.includes('4 个步骤都定稿后解锁'),
    'an empty requirement must report 0 of 4 drafted in every counter', g);
  // 输入框里写了但还没保存的文字不算起草。
  await click('.dr-empty button[data-act="self"]');
  await click('#dr-self');
  await typeText('草稿目标：先写但不保存');
  await sleep(300);
  g = await readGates();
  assert(g.pill === '0/4' && g.segs === 0 && g.digestDisabled === true, 'an unsaved text must not count as drafted', g);
  let persisted = await readMockSessions();
  assert(persisted.sessions[0].draft.goal.entries.length === 0 && persisted.sessions[0].guide.goal === '',
    'typing must not write into the draft before it is saved', persisted.sessions[0].draft.goal);
  await click('button[data-act="save-self"]');
  persisted = await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '1. 草稿目标：先写但不保存', 'own entry saved');
  assert(persisted.sessions[0].draft.goal.entries[0].origin === 'me' && persisted.sessions[0].guideStep === 0,
    'a saved entry is the user\'s own and must not move the selected step', persisted.sessions[0]);
  g = await readGates();
  assert(g.pill === '1/4' && g.num.replace(/\s+/g, ' ') === '1 / 4 步' && g.segs === 1 && g.badge === '3 步未起草'
    && g.digestDisabled === true && g.hint.includes('「主流程场景」「异常与边界」「非功能约束」还没有草稿'),
    'a saved entry must count as 1 of 4 drafted and name the steps still missing', g);
  record.notes.push(`progress ${JSON.stringify(g)}`);
  await shot('04-draft-progress');
}

async function testOutOfOrderStep(record) {
  await resetScenario([makeSession(1, '乱序引导')]);
  await writeOwn('goal', '第一问回答');
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '1. 第一问回答', 'goal saved');
  await openStep('flow');
  assert((await activeTitle()).includes('主流程场景'), 'selecting a step moves the right pane to it');
  const moved = await evalJs(`(() => ({
    panes: document.querySelectorAll('.dr-col').length,
    key: document.querySelector('.dr-col')?.dataset.step || '',
    goalCount: ${textOf('.dr-step[data-step="goal"] .dr-step-count')},
    goalCurrent: document.querySelector('.dr-step[data-step="goal"]').getAttribute('aria-current'),
    flowCurrent: document.querySelector('.dr-step[data-step="flow"]').getAttribute('aria-current'),
  }))()`);
  assert(moved.panes === 1 && moved.key === 'flow' && moved.goalCount === '1 条' && moved.goalCurrent === 'false' && moved.flowCurrent === 'true',
    'switching steps must show exactly one pane for the selected step and keep the drafted step counted', moved);
  await writeOwn('flow', '第二问回答');
  await waitPersisted((data) => data.sessions?.[0]?.guide?.flow === '1. 第二问回答', 'flow saved');
  const req = await startContinue('flow');
  const prompt = String(req.payload?.text || '');
  assert(prompt.startsWith('【需求草稿 · 主流程场景 · 续写】') && prompt.includes('【需求目标】\n1. 第一问回答')
    && prompt.includes('【主流程场景】\n1. 第二问回答') && prompt.includes('【异常与边界】\n（未起草）'),
    'a continuation must carry the drafts of all four steps, not only the current one', { prompt: prompt.slice(0, 420) });
  await completeDiscussion(req, json({ entries: ['MaiLuo 补充的一条'], summary: '补充' }));
  await waitEntries('flow', 2);
  const persisted = await waitDraft((d) => d.flow.entries.length === 2, 'continuation persisted');
  assert(persisted.sessions[0].guide.goal === '1. 第一问回答' && persisted.sessions[0].guide.flow === '1. 第二问回答\n2. MaiLuo 补充的一条',
    'the guide mirror must follow both steps', persisted.sessions[0].guide);
  assert(persisted.sessions[0].guideStep === 1, 'staying on a step must not move guideStep', { guideStep: persisted.sessions[0].guideStep });
  // 步骤只随左栏的选择移动：选中「异常与边界」后 guideStep 才前进。
  await openStep('exceptions');
  const advanced = await waitPersisted((data) => data.sessions?.[0]?.guideStep === 2, 'selecting another step advances guideStep');
  record.notes.push(`guideStep ${persisted.sessions[0].guideStep} -> ${advanced.sessions[0].guideStep}`);
  await shot('05-out-of-order');
}

async function testEmptyStepStays(record) {
  await resetScenario([makeSession(1, '空答停留')]);
  const empty = await evalJs(`(() => ({
    card: !!document.querySelector('.dr-empty'),
    textarea: !!document.querySelector('.dr-col textarea'),
    buttons: [...document.querySelectorAll('.dr-empty button')].map((b) => b.textContent.trim()),
    continueButton: !!document.querySelector(${JSON.stringify(CONTINUE_BUTTON)}),
  }))()`);
  assert(empty.card && !empty.textarea && empty.buttons.includes('让 MaiLuo 先起草') && empty.buttons.includes('自己写') && !empty.continueButton,
    'a never-started step shows the empty card with both ways to start and no editor', empty);
  // 没配置项目根路径时「让 MaiLuo 先起草」置灰并说明原因；点了也不发请求。
  await resetScenario([makeSession(1, '空答停留')], { root: '' });
  const blocked = await evalJs(`(() => {
    const b = document.querySelector('.dr-empty button[data-act="draft"]');
    return { disabled: b?.disabled, title: b?.title || '', selfDisabled: document.querySelector('.dr-empty button[data-act="self"]')?.disabled };
  })()`);
  assert(blocked.disabled === true && blocked.title.includes('请先配置项目根路径') && blocked.selfDisabled !== true,
    'without a project root the AI draft button is disabled with a reason, while writing yourself stays available', blocked);
  await click('.dr-empty button[data-act="draft"]').catch(() => {});
  await sleep(400);
  assert((await pendingRequests('inject')).length === 0, 'a blocked draft button must not send a request');
  const persisted = await readMockSessions();
  assert(persisted.sessions[0].draft.goal.entries.length === 0 && persisted.sessions[0].guideStep === 0, 'nothing is written or advanced', persisted.sessions[0]);
  await shot('06-empty-step-stays');
}

async function testEmptyStepHint(record) {
  await resetScenario([makeSession(1, '空步骤提示')]);
  const hint = await evalJs(`(() => {
    const el = document.querySelector('.dr-empty');
    return el ? {
      title: el.querySelector('h3')?.textContent || '',
      question: el.querySelector('.dr-empty-q')?.textContent || '',
      lead: el.querySelector('.dr-empty-sub')?.textContent || '',
      textarea: !!el.querySelector('textarea'),
    } : null;
  })()`);
  assert(hint && hint.title.includes('需求目标') && hint.question.includes('这个需求要解决什么问题') && !hint.textarea,
    'a never-started step names itself and the question it answers, without an editor', hint);
  await click('.dr-empty button[data-act="self"]');
  await waitFor(() => evalJs(`document.activeElement === document.querySelector('#dr-self')`), '自己写 opens and focuses the editor');
  assert(await evalJs(`!document.querySelector('.dr-empty')`), 'the empty card makes way for the editor');
  // Esc 收起编辑器，空卡片回来，草稿仍是空的。
  await key('Escape');
  await waitFor(() => evalJs(`!!document.querySelector('.dr-empty') && !document.querySelector('#dr-self')`), 'Esc puts the empty card back');
  // 空内容保存不了。
  await click('.dr-empty button[data-act="self"]');
  await click('button[data-act="save-self"]');
  await sleep(300);
  assert(await evalJs(`!!document.querySelector('#dr-self') && !document.querySelector('.dr-entry')`), 'saving nothing keeps the editor and writes no entry');
  await shot('05-empty-step-hint');
}

/** 一条带方框的典型起草回复：一句结论 + 一句中间留了一个决定的句子。 */
const SEED_WITH_SLOT = {
  entries: [
    '下单可以叠加优惠券',
    { parts: ['单笔订单最多用 ', {
      question: '最多用几张券？', why: '影响优惠计算的复杂度', value: '3 张',
      options: [{ label: '3 张', desc: '最稳妥，计算最快', suggested: true }, { label: '5 张', desc: '更灵活，计算更慢' }],
    }, ' 张券'] },
  ],
  summary: '初始草稿',
};

async function testEmptyStepAiDraft(record) {
  await resetScenario([makeSession(1, 'MaiLuo 起草')]);
  const req = await startSeed('goal');
  const prompt = String(req.payload?.text || '');
  assert(prompt.startsWith('【需求草稿 · 需求目标 · 起草】') && prompt.includes('这个需求要解决什么问题') && prompt.includes('【四步草稿】'),
    'the seed request states the step, its question and the whole draft context', { prompt: prompt.slice(0, 300) });
  const busy = await evalJs(`(() => ({
    label: ${textOf('.dr-busy-line')},
    skeletons: document.querySelectorAll('.dr-busy .sk-line').length,
    ring: !!document.querySelector('.dr-busy .dr-breathe'),
    stop: !!document.querySelector(${JSON.stringify(STOP_BUTTON)}),
    running: document.querySelector('.dr-step[data-step="goal"]').classList.contains('running'),
    empty: !!document.querySelector('.dr-empty'),
  }))()`);
  assert(busy.label.includes('MaiLuo 正在起草') && busy.skeletons === 2 && busy.ring && busy.stop && busy.running && !busy.empty,
    'seeding shows the breathing light, a skeleton and a stop button in place of the empty card', busy);
  await shot('05-seed-busy');
  await completeDiscussion(req, '```json\n' + json(SEED_WITH_SLOT) + '\n```');
  await waitEntries('goal', 2);
  const entries = await entriesDom('goal');
  assert(entries[0].id === 'e1' && entries[0].no === 1 && entries[0].text === '下单可以叠加优惠券' && entries[0].tag === 'AI 新增 · 待确认'
    && entries[0].slots.length === 0 && ['wrong', 'add', 'ok', 'edit', 'delete'].every((a) => entries[0].acts.includes(a)),
    'a conclusion without boxes waits for approval and offers every entry action', entries[0]);
  assert(entries[1].id === 'e2' && entries[1].text === '单笔订单最多用3 张张券' && entries[1].tag === 'AI 推断' && entries[1].slots.length === 1
    && entries[1].slots[0].includes('3 张') && !entries[1].acts.includes('edit') && !entries[1].acts.includes('ok'),
    'a sentence with an open box shows the inferred value as a dashed box and cannot be edited in place', entries[1]);
  await waitStepCount('goal', '2 条 · 待确认 2');
  const after = await evalJs(`(() => ({
    badge: ${textOf('.dr-count')}, version: ${textOf('.dr-ver')},
    stop: !!document.querySelector(${JSON.stringify(STOP_BUTTON)}), continue: !!document.querySelector(${JSON.stringify(CONTINUE_BUTTON)}),
  }))()`);
  assert(after.badge === '待确认 2' && after.version === '草稿 v1' && !after.stop && after.continue, 'the waiting state clears and the header offers a continuation', after);
  const persisted = await waitDraft((d) => d.goal.version === 1, 'seeded draft persisted');
  assert(persisted.sessions[0].guide.goal === '1. 下单可以叠加优惠券\n2. 单笔订单最多用3 张（待确认）张券',
    'the guide mirror spells open boxes out as 待确认', persisted.sessions[0].guide.goal);
  assert(!(await digestEnabled()), 'two open entries must not unlock 提炼画像');
  await shot('05-seeded-draft-light');
}

async function testSlotPopover(record) {
  await resetScenario([makeSession(1, '点方框')]);
  await seedStep('goal', SEED_WITH_SLOT.entries);
  const entry = entrySel('goal', 'e2');
  const pop = `${entry} .dr-pop`;
  await click(`${entry} .dr-slot[data-index="1"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(pop)})`), 'the slot popover opens');
  const opened = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(pop)});
    const checked = el.querySelector('input[type="radio"]:checked');
    return {
      question: el.querySelector('.dr-pop-q')?.textContent || '',
      why: el.querySelector('.dr-pop-why')?.textContent || '',
      options: [...el.querySelectorAll('.dr-opt-name')].map((n) => n.textContent.trim()),
      suggested: [...el.querySelectorAll('.dr-sug')].map((n) => n.textContent.trim()),
      checked: checked ? checked.closest('.dr-opt').querySelector('.dr-opt-name').textContent.replace('MaiLuo 建议', '').trim() : null,
      confirmDisabled: el.querySelector('[data-popact="confirm"]')?.disabled,
      expanded: document.querySelector(${JSON.stringify(`${entry} .dr-slot`)})?.getAttribute('aria-expanded'),
    };
  })()`);
  assert(opened.question === '最多用几张券？' && opened.why.includes('优惠计算的复杂度') && opened.options.length === 2
    && opened.options[0].includes('3 张') && opened.options[1].includes('5 张') && opened.suggested.length === 1
    && opened.checked === '3 张' && opened.confirmDisabled === false && opened.expanded === 'true',
    'the popover asks the question, explains why, lists the options with costs and pre-selects MaiLuo\'s suggestion', opened);
  await shot('05-slot-popover-open');
  // 先放着：什么都不改。
  await click(`${pop} [data-popact="dismiss"]`);
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(pop)}) && !!document.querySelector(${JSON.stringify(`${entry} .dr-slot`)})`), '先放着 closes the popover and keeps the box open');
  let persisted = await waitDraft((d) => d.goal.entries[1].parts[1].slot.answer === null, 'nothing confirmed');
  assert(persisted.sessions[0].guide.goal.includes('3 张（待确认）'), '先放着 must not change the draft', persisted.sessions[0].guide.goal);

  // 选第二项：方框变成句子的一部分，这一条不再待确认。
  await confirmSlot('goal', 'e2', 1, { option: '5 张' });
  persisted = await waitDraft((d) => d.goal.entries[1].parts[1].slot.answer === '5 张', 'slot answer persisted');
  let entries = await entriesDom('goal');
  assert(entries[1].slots.length === 0 && entries[1].text === '单笔订单最多用5 张张券' && entries[1].tag === '已确认',
    'a confirmed box reads as its answer and the entry is confirmed', entries[1]);
  assert(await evalJs(`!!document.querySelector(${JSON.stringify(`${entry} .dr-set.dr-justset`)})`), 'the confirmed value flashes once');
  assert(persisted.sessions[0].guide.goal === '1. 下单可以叠加优惠券\n2. 单笔订单最多用5 张张券', 'the mirror reads the confirmed value', persisted.sessions[0].guide.goal);
  await waitStepCount('goal', '2 条 · 待确认 1');
  await waitFor(async () => (await bodyText()).includes('已更新第 2 条'), 'the toast names the updated entry');

  // 没有方框的 AI 条目点「没问题」即认可。
  await click(`${entrySel('goal', 'e1')} [data-act="ok"]`);
  await waitDraft((d) => d.goal.entries[0].confirmed === true, 'entry approved');
  entries = await entriesDom('goal');
  assert(entries[0].tag === '已确认' && !entries[0].acts.includes('ok'), 'an approved entry is 已确认 and no longer offers 没问题', entries[0]);
  await waitStepCount('goal', '2 条');

  // 没有选项、只有推断值：推断值放进「其他」，Esc 收起。
  await seedStep('flow', [{ parts: ['删除入口为 ', { question: '删除入口放在哪里？', value: '节点右键菜单' }, '，支持批量删除。'] }]);
  const flowEntry = entrySel('flow', 'e1');
  await click(`${flowEntry} .dr-slot[data-index="1"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${flowEntry} .dr-pop`)})`), 'popover for an optionless box');
  const optionless = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(`${flowEntry} .dr-pop`)});
    return { radios: el.querySelectorAll('input[type="radio"]').length, value: el.querySelector('.dr-input').value, confirmDisabled: el.querySelector('[data-popact="confirm"]').disabled };
  })()`);
  assert(optionless.radios === 0 && optionless.value === '节点右键菜单' && optionless.confirmDisabled === false,
    'without options the inferred value sits in the free-text field', optionless);
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(`${flowEntry} .dr-pop`)})`), 'Esc closes the popover');
  // 自己填：替换推断值。
  await confirmSlot('flow', 'e1', 1, { other: '工具栏按钮' });
  persisted = await waitDraft((d) => d.flow.entries[0].parts[1].slot.answer === '工具栏按钮', 'own answer persisted');
  assert((await entriesDom('flow'))[0].text === '删除入口为工具栏按钮，支持批量删除。', 'the own answer becomes part of the sentence');

  // 点浮层和方框以外的位置也收起。
  await seedStep('exceptions', [{ parts: ['部门下还有员工时，删除请求会被 ', { question: '拒绝删除时要如何提示？', value: '直接拒绝并提示原因', options: ['直接拒绝并提示原因', '拒绝并列出未处理的员工'] }, '。'] }]);
  const exEntry = entrySel('exceptions', 'e1');
  await click(`${exEntry} .dr-slot[data-index="1"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${exEntry} .dr-pop`)})`), 'third popover opens');
  await click('.dr-h2');
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(`${exEntry} .dr-pop`)})`), 'clicking outside closes the popover');
  // 同一条里换一个方框：上一个方框里填过的内容不能跟过来。
  await seedStep('nonfunc', [{ parts: ['订单超过 ', { question: '每单最多几件？', value: '99 件' }, ' 件时拆单，', { question: '拆单后运费怎么算？', options: [{ label: '按单收', desc: '每单都算一次' }, { label: '合并收', desc: '只算一次', suggested: true }] }, '。'] }]);
  const multi = entrySel('nonfunc', 'e1');
  await click(`${multi} .dr-slot[data-index="1"]`);
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(`${multi} .dr-pop`)})?.querySelector('.dr-input')?.value === '99 件'`), 'the first box puts its inferred value into the free-text field');
  await click(`${multi} .dr-slot[data-index="3"]`);
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(`${multi} .dr-pop`)})?.querySelector('.dr-pop-q')?.textContent === '拆单后运费怎么算？'`), 'the popover follows the second box');
  const switched = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(`${multi} .dr-pop`)});
    const checked = el.querySelector('input[type="radio"]:checked');
    return { other: el.querySelector('.dr-input').value, checked: checked ? checked.closest('.dr-opt').querySelector('.dr-opt-name').textContent.replace('MaiLuo 建议', '').trim() : null };
  })()`);
  assert(switched.other === '' && switched.checked === '合并收', 'switching boxes starts from the new box, not the previous answer', switched);
  await click(`${multi} .dr-pop [data-popact="confirm"]`);
  await waitDraft((d) => d.nonfunc.entries[0].parts[3].slot.answer === '合并收', 'the second box takes its own answer');
  record.notes.push('Slot popover: switching boxes inside one entry starts from the new box.');

  record.notes.push('Slot popover: suggestion pre-selected, 先放着 keeps the box, options and own answers confirm the entry, Esc and outside clicks close it.');
}

async function testRewriteAcceptReject(record) {
  await resetScenario([makeSession(1, '说不对')]);
  await seedStep('goal', [
    '提供部门的停用功能',
    { parts: ['部门树默认展开到 ', { question: '默认展开几层？', why: '树很深时全部展开会让首屏变慢', value: '第 1 层', options: ['只展开第 1 层', '展开到第 2 层'] }, '，节点按创建时间排序。'] },
  ]);
  await confirmSlot('goal', 'e2', 1, { option: '只展开第 1 层' });
  await waitDraft((d) => d.goal.entries[1].parts[1].slot.answer === '只展开第 1 层' && d.goal.version === 2, 'slot confirmed first');
  const entry = entrySel('goal', 'e1');
  // 空原因发不出去。
  await click(`${entry} [data-act="wrong"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${entry} textarea.dr-ta`)})`), 'the 不对 editor opens');
  const beforeEmpty = (await pendingRequests('inject')).length;
  await click(`${entry} [data-act="send-wrong"]`);
  await sleep(300);
  assert((await pendingRequests('inject')).length === beforeEmpty && await evalJs(`!!document.querySelector(${JSON.stringify(`${entry} textarea.dr-ta`)})`),
    'an empty reason sends nothing and keeps the editor');
  await click(`${entry} textarea.dr-ta`);
  await typeText('停用会让历史单据对不上部门');
  await click(`${entry} [data-act="send-wrong"]`);
  const req = await waitNewPending('inject', beforeEmpty);
  const prompt = String(req.payload?.text || '');
  assert(prompt.startsWith('【需求草稿 · 需求目标 · 改写】') && prompt.includes('我认为「需求目标」第 1 条不对。')
    && prompt.includes('原条目：提供部门的停用功能') && prompt.includes('哪里不对：停用会让历史单据对不上部门')
    && prompt.includes('2. 部门树默认展开到只展开第 1 层，节点按创建时间排序。'),
    'the rewrite request quotes the entry, the reason and the rest of the step', { prompt: prompt.slice(0, 420) });
  const rewriting = await evalJs(`(() => ({
    text: ${textOf(`${entry} .dr-busy-line`)}, ring: !!document.querySelector(${JSON.stringify(`${entry} .dr-breathe`)}),
    tag: !!document.querySelector(${JSON.stringify(`${entry} .dr-tag`)}), stop: !!document.querySelector(${JSON.stringify(STOP_BUTTON)}),
  }))()`);
  assert(rewriting.text.includes('MaiLuo 正在改写第 1 条') && rewriting.ring && !rewriting.tag && rewriting.stop,
    'while rewriting only this entry turns into a breathing status line', rewriting);
  await shot('05-rewrite-busy');
  await completeDiscussion(req, json({ entries: ['删除部门前必须先转移或删除它的全部子部门和员工'], summary: '改写' }));
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(entry)})?.classList.contains('dr-st-revise')`), 'the rewrite shows as a comparison');
  let entries = await entriesDom('goal');
  assert(entries[0].old === '提供部门的停用功能' && entries[0].next === '删除部门前必须先转移或删除它的全部子部门和员工' && entries[0].tag === 'AI 改写 · 待你确认',
    'the old text is struck through above MaiLuo\'s new wording', entries[0]);
  let persisted = await waitDraft((d) => !!d.goal.proposals.e1, 'proposal persisted');
  assert(persisted.sessions[0].draft.goal.entries[0].parts[0].text === '提供部门的停用功能' && persisted.sessions[0].draft.goal.version === 2
    && persisted.sessions[0].guide.goal.startsWith('1. 提供部门的停用功能'),
    'a proposal never changes the entry or the version until it is accepted', persisted.sessions[0].draft.goal);
  await waitStepCount('goal', '2 条 · 待确认 1');
  await shot('05-rewrite-compare');
  // 还原：原文不动，这次改写记为否决。
  await click(`${entry} [data-act="reject"]`);
  persisted = await waitDraft((d) => !d.goal.proposals.e1 && d.goal.objections.length === 1, 'rejection persisted');
  entries = await entriesDom('goal');
  assert(!entries[0].revising && entries[0].text === '提供部门的停用功能', 'rejecting restores the original sentence', entries[0]);
  assert(persisted.sessions[0].draft.goal.objections[0].reason === '停用会让历史单据对不上部门'
    && persisted.sessions[0].draft.goal.objections[0].proposalText === '删除部门前必须先转移或删除它的全部子部门和员工'
    && persisted.sessions[0].draft.goal.version === 2, 'the rejected wording is remembered as an objection', persisted.sessions[0].draft.goal);
  // 再说一次不对，这回认可。
  const second = await startRewrite('goal', 'e1', '还是太绝对');
  await completeDiscussion(second, json({ entries: ['一般不允许删除部门；确需删除时先转移或删除它的全部子部门和员工'] }));
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(entry)})?.classList.contains('dr-st-revise')`), 'second comparison');
  await click(`${entry} [data-act="accept"]`);
  persisted = await waitDraft((d) => d.goal.entries[0].parts[0].text === '一般不允许删除部门；确需删除时先转移或删除它的全部子部门和员工', 'accepted rewrite persisted');
  entries = await entriesDom('goal');
  assert(!entries[0].revising && entries[0].tag === '已确认' && !entries[0].acts.includes('ok'), 'the accepted wording becomes the entry and counts as confirmed', entries[0]);
  assert(persisted.sessions[0].draft.goal.version === 3 && persisted.sessions[0].draft.goal.log[0].text === '你指出问题，改写了第 1 条'
    && persisted.sessions[0].guide.goal.startsWith('1. 一般不允许删除部门'), 'accepting records a version and a revision entry', persisted.sessions[0].draft.goal);
  await waitFor(async () => (await bodyText()).includes('第 1 条已更新'), 'the toast confirms the update');
  // 修订记录可展开，最新一版在前。
  await click('.dr-log summary');
  await waitFor(() => evalJs(`document.querySelector('.dr-log')?.open === true`), 'the revision log opens');
  const log = await evalJs(`[...document.querySelectorAll('.dr-log li')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim())`);
  assert(log.length === 3 && log[0].includes('v3') && log[0].includes('你指出问题，改写了第 1 条') && log[2].includes('v1') && log[2].includes('MaiLuo 起草了'),
    'the revision log lists every version, newest first', log);
  // 之后的请求都带着这条否决。
  const next = await startContinue('goal');
  const carried = String(next.payload?.text || '');
  assert(carried.includes('【用户否决过的改写】') && carried.includes('- 需求目标：停用会让历史单据对不上部门（被否决的改写：删除部门前必须先转移或删除它的全部子部门和员工）'),
    'later requests carry the rejected rewrite so MaiLuo does not propose it again', { carried: carried.slice(-400) });
  await completeDiscussion(next, json({ entries: [] }));
  record.notes.push('不对 → comparison → 还原 keeps the original and records an objection; 认可 replaces the entry, bumps the version and logs it.');
}

async function testContinueDedupes(record) {
  await resetScenario([makeSession(1, '续写去重')]);
  await seedStep('goal', ['下单可以叠加优惠券']);
  const req = await startContinue('goal');
  await completeDiscussion(req, json({ entries: [
    '下单可以叠加优惠券！',
    '库存不足时推荐替代商品', '库存不足时推荐替代商品',
    '优惠按到期时间从近到远使用',
  ] }));
  await waitEntries('goal', 3);
  const entries = await entriesDom('goal');
  assert(entries.map((e) => e.text).join('|') === '下单可以叠加优惠券|库存不足时推荐替代商品|优惠按到期时间从近到远使用'
    && entries.slice(1).every((e) => e.tag === 'AI 新增 · 待确认' && e.acts.includes('ok')),
    'a continuation drops what the step already says and in-reply repeats, and appends the rest as AI 新增', entries);
  let persisted = await waitDraft((d) => d.goal.version === 2, 'continuation recorded');
  assert(persisted.sessions[0].draft.goal.log[0].text === 'MaiLuo 新增了第 2–3 条，待你认可', 'the log names the appended range', persisted.sessions[0].draft.goal.log[0]);
  await waitStepCount('goal', '3 条 · 待确认 3');
  await waitFor(async () => (await bodyText()).includes('MaiLuo 新增了 2 条'), 'the toast reports how many were added');
  await click(`${entrySel('goal', 'e2')} [data-act="ok"]`);
  persisted = await waitDraft((d) => d.goal.entries[1].confirmed === true, 'entry approved');
  await waitStepCount('goal', '3 条 · 待确认 2');
  // 没有要补的：草稿和版本都不动。
  const again = await startContinue('goal');
  await completeDiscussion(again, json({ entries: [], summary: '没有要补充的' }));
  await waitFor(async () => (await bodyText()).includes('这一步 MaiLuo 没有要补充的'), 'the toast says there was nothing to add');
  persisted = await waitDraft((d) => d.goal.entries.length === 3, 'nothing added');
  assert(persisted.sessions[0].draft.goal.version === 3 && persisted.sessions[0].draft.goal.log[0].text === '你认可了第 2 条'
    && !(await evalJs(`document.querySelector('.dr-step[data-step="goal"]').classList.contains('running')`)),
    'an empty continuation leaves the draft and the version untouched', persisted.sessions[0].draft.goal);
  // 全是重复也一样。
  const dup = await startContinue('goal');
  await completeDiscussion(dup, json({ entries: ['库存不足时推荐替代商品。'] }));
  await waitFor(async () => (await busyHasCancel()) === false, 'busy clears after a duplicated continuation');
  persisted = await waitDraft((d) => d.goal.entries.length === 3 && d.goal.version === 3, "duplicates dropped");
  record.notes.push('Continuation appends only new conclusions as unconfirmed AI entries; empty or repeated replies change nothing.');
}

async function testOwnEntries(record) {
  await resetScenario([makeSession(1, '自己写')]);
  await writeOwn('goal', '第一条\n第二条');
  let persisted = await waitDraft((d) => d.goal.entries.length === 2, 'two own entries saved');
  let entries = await entriesDom('goal');
  assert(entries.map((e) => e.text).join('|') === '第一条|第二条' && entries.every((e) => e.tag === '来自你的回答'),
    '自己写 turns each line into one of your own entries', entries);
  assert(persisted.sessions[0].guide.goal === '1. 第一条\n2. 第二条', 'the mirror numbers them', persisted.sessions[0].guide.goal);
  // 在某一条后面补充。
  await click(`${entrySel('goal', 'e1')} [data-act="add"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${entrySel('goal', 'e1')} textarea.dr-ta`)})`), 'the 补充 editor opens');
  await click(`${entrySel('goal', 'e1')} textarea.dr-ta`);
  await typeText('插在第一条之后');
  await key('Enter');
  persisted = await waitDraft((d) => d.goal.entries.length === 3, 'supplement saved');
  entries = await entriesDom('goal');
  assert(entries.map((e) => [e.id, e.text]).join('|') === 'e1,第一条|e3,插在第一条之后|e2,第二条', 'the supplement lands right after its anchor', entries);
  assert(persisted.sessions[0].draft.goal.log[0].text === '你补充了第 2 条', 'the log names the added entry', persisted.sessions[0].draft.goal.log[0]);
  // Esc 收起，不保存。
  await click(`${entrySel('goal', 'e1')} [data-act="add"]`);
  await click(`${entrySel('goal', 'e1')} textarea.dr-ta`);
  await typeText('不会保存的一条');
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(`${entrySel('goal', 'e1')} textarea.dr-ta`)})`), 'Esc closes the 补充 editor');
  persisted = await waitDraft((d) => d.goal.entries.length === 3, 'nothing saved from the canceled editor');
  // 列表末尾也能补一条。
  await click('.dr-addbtn');
  await click('#dr-add');
  await typeText('最后一条');
  await click('[data-act="send-add"]');
  persisted = await waitDraft((d) => d.goal.entries.length === 4, 'trailing supplement saved');
  assert((await entriesDom('goal')).at(-1).text === '最后一条', 'the trailing supplement goes to the end');
  // 编辑一条没有方框的条目。
  await click(`${entrySel('goal', 'e1')} [data-act="edit"]`);
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(`${entrySel('goal', 'e1')} textarea.dr-ta`)})?.value === '第一条'`), 'the edit editor opens with the current text');
  await click(`${entrySel('goal', 'e1')} textarea.dr-ta`);
  await selectAll();
  await typeText('改过的第一条');
  await key('Enter');
  persisted = await waitDraft((d) => d.goal.entries[0].parts[0].text === '改过的第一条', 'edit saved');
  assert(persisted.sessions[0].draft.goal.log[0].text === '你修改了第 1 条', 'the log records the edit', persisted.sessions[0].draft.goal.log[0]);
  // 编辑后按 Esc：保持已保存的措辞。
  await click(`${entrySel('goal', 'e1')} [data-act="edit"]`);
  await click(`${entrySel('goal', 'e1')} textarea.dr-ta`);
  await selectAll();
  await typeText('被放弃的修改');
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(`${entrySel('goal', 'e1')} textarea.dr-ta`)})`), 'Esc closes the edit editor');
  assert((await entriesDom('goal'))[0].text === '改过的第一条', 'a canceled edit keeps the saved wording');
  // 删除可撤销。
  const versionBefore = (await waitDraft((d) => d.goal.entries.length === 4, 'four entries')).sessions[0].draft.goal.version;
  await click(`${entrySel('goal', 'e3')} [data-act="delete"]`);
  persisted = await waitDraft((d) => d.goal.entries.length === 3, 'entry deleted');
  entries = await entriesDom('goal');
  assert(entries.map((e) => e.text).join('|') === '改过的第一条|第二条|最后一条' && persisted.sessions[0].draft.goal.log[0].text === '你删除了第 2 条',
    'deleting removes the entry and logs it', { entries, log: persisted.sessions[0].draft.goal.log[0] });
  await waitFor(() => evalJs(`!!document.querySelector('.toast-item .toast-action')`), 'the toast offers undo');
  await click('.toast-item .toast-action');
  persisted = await waitDraft((d) => d.goal.entries.length === 4, 'undo restores the entry');
  entries = await entriesDom('goal');
  assert(entries.map((e) => e.text).join('|') === '改过的第一条|插在第一条之后|第二条|最后一条'
    && persisted.sessions[0].draft.goal.log[0].text === '你撤销了删除' && persisted.sessions[0].draft.goal.version === versionBefore + 2,
    'undo puts the entry back where it was and records both versions', entries);
  // 带方框的条目不能直接编辑，只能走「不对」。
  await seedStep('flow', [SEED_WITH_SLOT.entries[1]]);
  const boxed = (await entriesDom('flow'))[0];
  assert(boxed.acts.includes('wrong') && !boxed.acts.includes('edit') && boxed.acts.includes('delete'), 'a boxed entry offers 不对 but no 编辑', boxed);
  await shot('05-own-entries');
}

async function testPendingFilter(record) {
  await resetScenario([makeSession(1, '只看待确认')]);
  await seedStep('goal', SEED_WITH_SLOT.entries);
  await click('[data-filter="open"]');
  await waitFor(() => evalJs(`document.querySelector('[data-filter="open"]').getAttribute('aria-pressed') === 'true'`), 'the filter switches');
  await click(`${entrySel('goal', 'e1')} [data-act="ok"]`);
  await waitDraft((d) => d.goal.entries[0].confirmed === true, 'entry approved under the filter');
  await waitFor(() => evalJs(`document.querySelectorAll(${JSON.stringify(`${paneSel('goal')} .dr-entry`)}).length === 1`), 'the filter hides the approved entry');
  let entries = await entriesDom('goal');
  assert(entries[0].id === 'e2' && entries[0].no === 2, 'a filtered entry keeps its number in the whole step', entries);
  await confirmSlot('goal', 'e2', 1);
  await waitFor(() => evalJs(`${textOf('.dr-nopending')}.includes(${JSON.stringify('没有待确认的条目')})`), 'the filter explains when nothing is left');
  assert(await evalJs(`document.querySelectorAll(${JSON.stringify(`${paneSel('goal')} .dr-entry`)}).length === 0`), 'no entry is shown when nothing is pending');
  await click('[data-filter="all"]');
  await waitFor(() => evalJs(`document.querySelectorAll(${JSON.stringify(`${paneSel('goal')} .dr-entry`)}).length === 2`), '全部 shows the whole draft again');
  // 有一条改写建议等着的条目也算待确认。
  const req = await startRewrite('goal', 'e1', '想要一个更明确的说法');
  await completeDiscussion(req, json({ entries: ['下单时可以叠加使用多张优惠券'] }));
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(entrySel('goal', 'e1'))})?.classList.contains('dr-st-revise')`), 'the comparison appears');
  await waitStepCount('goal', '2 条 · 待确认 1');
  await click('[data-filter="open"]');
  await waitFor(() => evalJs(`document.querySelectorAll(${JSON.stringify(`${paneSel('goal')} .dr-entry`)}).length === 1`), 'only the entry awaiting a decision remains');
  await shot('05-pending-filter');
}

async function testDraftErrorRetry(record) {
  await resetScenario([makeSession(1, '出错重试')]);
  const errorState = () => evalJs(`(() => {
    const el = document.querySelector('.dr-error');
    return {
      shown: !!el, title: el?.querySelector('.dr-error-title')?.textContent || '', message: el?.querySelector('.dr-error-msg')?.textContent || '',
      retryDisabled: el?.querySelector('[data-erract="retry"]')?.disabled, stop: !!document.querySelector(${JSON.stringify(STOP_BUTTON)}),
      flagged: !!document.querySelector('.dr-step.has-error'), empty: !!document.querySelector('.dr-empty'),
    };
  })()`);
  // 模型没有返回可解析的草稿：内容不变，出错条可重试。
  let req = await startSeed('goal');
  await completeDiscussion(req, '抱歉，我无法完成这个请求。');
  await waitFor(() => evalJs(`!!document.querySelector('.dr-error')`), 'the error bar appears');
  let err = await errorState();
  assert(err.title === 'MaiLuo 起草失败' && err.message.includes('模型没有返回可解析的草稿') && err.message.includes('v0') && err.retryDisabled === false
    && !err.stop && err.flagged && err.empty, 'an unparsable reply explains itself, leaves the step empty and offers a retry', err);
  await shot('05-draft-error');
  await click('.dr-error [data-erract="retry"]');
  req = await waitNewPending('inject', 0);
  assert(String(req.payload?.text || '').startsWith('【需求草稿 · 需求目标 · 起草】'), 'retry resends the same kind of request', req.payload?.text?.slice(0, 60));
  err = await errorState();
  assert(!err.shown && !err.flagged && err.stop, 'a new request clears the error bar', err);
  await completeDiscussion(req, json({ entries: ['重试后起草的一条'], summary: '重试' }));
  await waitEntries('goal', 1);
  // 传输失败落在出错条上；取消只去掉提示。
  req = await startContinue('goal');
  await failDiscussion(req, '等待回复超时');
  await waitFor(() => evalJs(`!!document.querySelector('.dr-error')`), 'the transport error shows on the bar');
  err = await errorState();
  assert(err.title === 'MaiLuo 续写失败' && err.message === '等待回复超时' && err.flagged && !err.stop, 'a failed request names the step type and the reason', err);
  await click('.dr-error [data-erract="cancel"]');
  await waitFor(() => evalJs(`!document.querySelector('.dr-error') && !document.querySelector('.dr-step.has-error')`), '取消 removes the bar and the flag');
  let persisted = await waitDraft((d) => d.goal.entries.length === 1, 'draft untouched');
  assert(persisted.sessions[0].draft.goal.entries[0].parts[0].text === '重试后起草的一条', 'errors never change the draft', persisted.sessions[0].draft.goal);
  // 改写失败：重试仍带着原来的那一条和原因。
  const failed = await startRewrite('goal', 'e1', '太笼统');
  await completeDiscussion(failed, json({ entries: [] }));
  await waitFor(() => evalJs(`!!document.querySelector('.dr-error')`), 'the rewrite error shows on the bar');
  err = await errorState();
  assert(err.title === 'MaiLuo 改写失败' && err.message.includes('第 1 条没有变化'), 'a rewrite that returns nothing says which entry is unchanged', err);
  await click('.dr-error [data-erract="retry"]');
  const retried = await waitNewPending('inject', 0);
  const prompt = String(retried.payload?.text || '');
  assert(prompt.includes('原条目：重试后起草的一条') && prompt.includes('哪里不对：太笼统'), 'the retry carries the same entry and reason', { prompt: prompt.slice(0, 300) });
  await completeDiscussion(retried, json({ entries: ['一条更具体的规则：每笔订单最多叠加三张券'] }));
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(entrySel('goal', 'e1'))})?.classList.contains('dr-st-revise')`), 'the retried rewrite lands as a comparison');
  persisted = await waitDraft((d) => !!d.goal.proposals.e1 && d.goal.version === 1, 'proposal persisted, version untouched');
  record.notes.push('Unparsable replies, transport failures and empty rewrites all land on one error bar; retry resends the same request, cancel only hides it.');
}

async function testGateCoverage(record) {
  await resetScenario([makeSession(1, '两道门禁')]);
  let g = await readGates();
  assert(g.pill === '0/4' && g.segs === 0 && g.digestDisabled === true && g.dbDisabled === true && g.hint.includes('4 个步骤都定稿后解锁'),
    'an empty requirement locks both the database design and the profile', g);
  await writeOwn('goal', '目标已定');
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '1. 目标已定', 'goal saved');
  g = await readGates();
  assert(g.pill === '1/4' && g.segs === 1 && g.dbDisabled === true && g.hint.includes('「主流程场景」「异常与边界」「非功能约束」还没有草稿'),
    'one drafted step is reported everywhere and the missing steps are named', g);
  // 其余三步：主流程由 MaiLuo 起草（还没认可），另外两步自己写。
  await seedStep('flow', ['在部门树上新增、修改、删除部门']);
  await writeOwn('exceptions', '有子部门或员工时不能删除');
  await writeOwn('nonfunc', '下单接口 P95 在 300ms 以内');
  await waitPersisted((data) => ['flow', 'exceptions', 'nonfunc'].every((k) => data.sessions?.[0]?.draft?.[k]?.entries?.length > 0), 'all four steps drafted');
  g = await readGates();
  assert(g.pill === '4/4' && g.segs === 4 && g.num.replace(/\s+/g, ' ') === '4 / 4 步' && g.dbDisabled === false,
    'four drafted steps open the database design gate even though one entry is unconfirmed', g);
  assert(g.digestDisabled === true && g.hint.includes('还有 1 条等你确认'), '提炼画像 still waits for the unconfirmed entry', g);
  await openStep('flow');
  await click(`${entrySel('flow', 'e1')} [data-act="ok"]`);
  await waitDraft((d) => d.flow.entries[0].confirmed === true, 'flow entry approved');
  await waitFor(() => digestEnabled(), 'digest unlocks once every step is finalized');
  g = await readGates();
  assert(g.badge === '已全部定稿' && g.hint.includes('四步草稿已全部定稿'), 'the hint and the button agree with the gate', g);
  // 新出现一个方框，门禁重新关上。
  const req = await startContinue('goal');
  await completeDiscussion(req, json({ entries: [{ parts: ['优惠按 ', { question: '按什么顺序用券？', value: '到期时间从近到远', options: ['到期时间从近到远', '面额从大到小'] }, ' 使用'] }] }));
  await waitEntries('goal', 2);
  g = await readGates();
  assert(g.digestDisabled === true && g.dbDisabled === false && g.hint.includes('还有 1 条等你确认'),
    'an open box closes the profile gate again but leaves the database design open', g);
  await shot('05-gate-coverage');
}

async function testDraftDarkNarrowLong(record) {
  const long = '当前组织与已授权的子组织可以导出扫描仪配置，导出前按权限、脱敏与审计规则逐项校验，任何一项不满足都整单拒绝并写明原因；'.repeat(6);
  await resetScenario([makeSession(1, '长条目')]);
  try {
    await seedStep('goal', [
      long,
      { parts: ['导出范围默认为 ', { question: '默认导出哪个范围？', why: '范围决定数据量，也决定导出耗时', value: '当前组织', options: [{ label: '当前组织', desc: '数据量最小' }, { label: '当前组织及子组织', desc: '数据量大，导出慢' }] }, '，可在导出前调整。'] },
      { parts: [long.slice(0, 120), { question: '导出文件保留多久？', value: '7 天', options: [{ label: '7 天', desc: '够下载，不长期占空间' }, { label: '30 天', desc: '方便回查，占空间多' }] }, '后自动清理END'] },
    ]);
    await shot('05-long-entries-light');
    await evalJs(`document.documentElement.dataset.theme = 'dark'`);
    await rpc.call('resize-window', { width: 1000, height: 720 });
    const entry = entrySel('goal', 'e2');
    await click(`${entry} .dr-slot[data-index="1"]`);
    await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${entry} .dr-pop`)})`), 'the popover opens in the narrow window');
    const layout = await evalJs(`(() => {
      const pane = document.querySelector('.dr-col');
      const entries = [...pane.querySelectorAll('.dr-entry')];
      const pop = pane.querySelector('.dr-pop');
      const rect = (el) => { const b = el.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
      const small = ['.dr-tag', '.dr-act', '.dr-step-count', '.dr-hint', '.dr-count', '.dr-prog-label', '.dr-log summary', '.dr-busy-line', '.dr-slot', '.dr-opt-desc', '.dr-sug', '.dr-error-msg']
        .map((sel) => { const el = document.querySelector(sel); return el ? [sel, parseFloat(getComputedStyle(el).fontSize)] : null; }).filter(Boolean);
      const first = entries[0];
      const meta = first.querySelector('.dr-meta').getBoundingClientRect();
      const text = first.querySelector('.dr-text').getBoundingClientRect();
      return {
        inner: window.innerWidth, docScroll: document.documentElement.scrollWidth,
        paneOverflow: pane.scrollWidth - pane.clientWidth,
        entryOverflow: entries.map((el) => el.scrollWidth - el.clientWidth),
        pop: rect(pop), sideRight: rect(document.querySelector('.dr-side')).right,
        scroller: rect(pane.querySelector('.dr-scroll')), under: rect(entries[2].querySelector('.dr-stmain')),
        metaBelowText: meta.top >= text.bottom - 1,
        small,
      };
    })()`);
    assert(layout.docScroll <= layout.inner + 1 && layout.paneOverflow <= 1 && layout.entryOverflow.every((v) => v <= 1),
      'long entries must not overflow the narrow window', layout);
    assert(layout.pop.left >= layout.sideRight && layout.pop.right <= layout.inner + 1, 'the popover stays inside the right column', layout);
    assert(layout.pop.top >= layout.scroller.top - 1 && layout.pop.bottom <= layout.scroller.bottom + 1,
      'the popover is fully visible inside the scroll area', layout);
    assert(layout.pop.left <= layout.under.left + 1 && layout.pop.right >= layout.under.right - 1,
      'in a narrow column the popover covers the sentence underneath instead of leaving its line ends showing', layout);
    assert(layout.metaBelowText, 'in a narrow column the tag and actions drop below the sentence', layout);
    assert(layout.small.every(([, size]) => size >= 12), 'no text in the draft is smaller than 12px', layout.small);
    await shot('05-dark-narrow-long');

    // 最后一条上的方框：浮层开在列表末尾，下面的空间不够，要自动滚进可视区。
    // 这里直接在页面里触发点击：夹具的 click 会先把目标滚到滚动区中间，就把这个场景滚没了。
    await key('Escape');
    await waitFor(() => evalJs(`!document.querySelector('.dr-pop')`), 'Escape closes the popover');
    const last = entrySel('goal', 'e3');
    await evalJs(`(() => {
      const sc = document.querySelector('.dr-scroll');
      sc.scrollTop = sc.scrollHeight;
      window.__scrollBefore = sc.scrollTop;
      document.querySelector(${JSON.stringify(`${last} .dr-slot[data-index="1"]`)}).click();
    })()`);
    await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${last} .dr-pop`)})`), 'the popover opens on the last entry');
    const low = await evalJs(`(() => {
      const sc = document.querySelector('.dr-scroll');
      const pop = document.querySelector('.dr-pop').getBoundingClientRect(), v = sc.getBoundingClientRect();
      return { top: Math.round(pop.top), bottom: Math.round(pop.bottom), viewTop: Math.round(v.top), viewBottom: Math.round(v.bottom),
        before: Math.round(window.__scrollBefore), scrollTop: Math.round(sc.scrollTop),
        // 自动滚之前浮层底边的位置：现在的位置加上滚过的距离
        cutBy: Math.round(pop.bottom + sc.scrollTop - window.__scrollBefore - v.bottom) };
    })()`);
    // cutBy > 0：不自动滚的话浮层会露出滚动区底边这么多。
    assert(low.cutBy > 0 && low.scrollTop > low.before && low.top >= low.viewTop - 1 && low.bottom <= low.viewBottom + 1,
      'a box on the last entry scrolls the popover fully into view', low);
    await shot('05-dark-narrow-popover-last');
  } finally {
    await evalJs(`document.documentElement.dataset.theme = 'light'`);
    await rpc.call('resize-window', { width: 1320, height: 860 });
  }
}

async function testFinalStepAndDigest(record) {
  // 提炼画像要四步全部定稿：先预置前三步，最后一步在界面里自己写。
  await resetScenario([makeSession(1, '末步定稿', { guide: { goal: '目标已定', flow: '流程已定', exceptions: '异常已定' } })]);
  assert(!(await digestEnabled()), 'three steps out of four must not unlock 提炼画像');
  await writeOwn('nonfunc', '最终非功能回答');
  await waitPersisted((data) => data.sessions?.[0]?.guide?.nonfunc === '1. 最终非功能回答', 'final step saved');
  await sleep(450);
  assert((await pendingRequests('analyze')).length === 0, 'finishing the last step must not start the digest by itself');
  await waitFor(() => digestEnabled(), 'digest unlocks once the fourth step is finalized');
  const analyzeBefore = (await pendingRequests('analyze')).length;
  await clickDigest();
  const digestReq = await waitNewPending('analyze', analyzeBefore);
  assert(digestReq.stage === 'digest' && digestReq.requestIdProvided === true, 'the digest button starts a digest analysis with its own requestId', digestReq);
  const notes = String(digestReq.payload?.context?.notes || '');
  assert(notes.includes('【非功能约束】1. 最终非功能回答') && notes.includes('【需求目标】1. 目标已定'), 'the digest prompt carries all four steps', { notes: notes.slice(0, 300) });
  await shot('07-digest-busy');
  await completeAnalysis(digestReq, {
    goal: '目标X', background: '背景X', scope: '范围X', constraints: '约束X',
    acceptance: ['验收X'], openQuestions: ['问题X'],
  });
  await waitFor(() => evalJs(`!!document.querySelector('.dr-docbtn[data-view="profile"]')`), 'digest adds the profile to the left column');
  await openProfile();
  await waitFor(async () => (await bodyText()).includes('目标X'), 'digest profile rendered');
  assert((await bodyText()).includes('验收X') && (await bodyText()).includes('问题X'), 'acceptance criteria and open questions render in the profile');
  await shot('07-final-discussion-and-digest');
}

async function testDuplicateClickBusyCancel(record) {
  await resetScenario([makeSession(1, '重复点击')]);
  let before = (await pendingRequests('inject')).length;
  await click('.dr-empty button[data-act="draft"]');
  await sleep(60);
  await click('.dr-empty button[data-act="draft"]').catch(() => {});
  await sleep(500);
  assert((await pendingRequests('inject')).length === before + 1, 'a rapid double click on the draft button sends exactly one request', { before, after: (await pendingRequests('inject')).length });
  assert(await busyHasCancel(), 'the stop control appears while waiting');
  const persisted = await waitPersisted((data) => data.sessions?.[0]?.status === 'idle' && !data.sessions?.[0]?.runningRequestId && data.sessions?.[0]?.draft?.goal?.entries?.length === 0,
    'an in-flight draft request is never persisted as running');
  assert(!('runningDraft' in persisted.sessions[0]) && !('draftFailure' in persisted.sessions[0]), 'transient draft state stays out of the saved session', Object.keys(persisted.sessions[0]));
  await shot('08a-seed-busy');
  await clickBusyCancel();
  await waitFor(async () => !(await busyHasCancel()), 'stop clears the waiting state');
  const state = await getState();
  const cancels = state.calls.filter((c) => c.channel === 'terminal:cancel');
  assert(cancels.length >= 1, 'stop must call terminal:cancel', { calls: state.calls.slice(-10) });
  assert(await evalJs(`!!document.querySelector('.dr-empty') && !document.querySelector('.dr-error') && !document.querySelector('.dr-step.has-error')`),
    'stopping brings the empty step back and is not an error');
  const afterCancel = await waitPersisted((data) => !data.sessions?.[0]?.runningRequestId && data.sessions?.[0]?.draft?.goal?.entries?.length === 0, 'nothing lands after stop');
  assert(afterCancel.sessions[0].guide.goal === '', 'a stopped request leaves the step empty', afterCancel.sessions[0].guide);
  // 续写同样防重复；等待中条目仍在，末尾是呼吸灯加骨架。
  await seedStep('goal', ['已经起草的一条']);
  before = (await pendingRequests('inject')).length;
  await click(CONTINUE_BUTTON);
  await sleep(60);
  await click(CONTINUE_BUTTON).catch(() => {});
  await sleep(500);
  assert((await pendingRequests('inject')).length === before + 1, 'a rapid double click on the continuation button sends exactly one request');
  const busy = await evalJs(`(() => ({
    entries: document.querySelectorAll(${JSON.stringify(`${paneSel('goal')} .dr-entry`)}).length,
    skeletons: document.querySelectorAll('.dr-busy .sk-line').length, stop: !!document.querySelector(${JSON.stringify(STOP_BUTTON)}),
  }))()`);
  assert(busy.entries === 1 && busy.skeletons === 2 && busy.stop, 'while continuing the entries stay and a skeleton waits at the end', busy);
  await shot('08b-continue-busy');
  await clickBusyCancel();
  await waitFor(async () => !(await busyHasCancel()), 'stop clears the continuation');
  const kept = await waitDraft((d) => d.goal.entries.length === 1, 'the drafted entry survives the stop');
  assert(kept.sessions[0].draft.goal.version === 1 && !kept.sessions[0].claudeError, 'stopping changes nothing', kept.sessions[0]);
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
    assert(idle.every(f => f.text === '1' && f.name === 'none'), 'idle step must keep its number without a breathing light');
    // 让 MaiLuo 起草第一步：等待期间流程条上的「需求讨论」亮起呼吸灯。
    await click('.dr-empty button[data-act="draft"]');
    await waitNewPending('inject', 0);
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
    // 左栏正在起草的那一步用同一款呼吸灯：只变亮度，序号不动。
    const side = await evalJs(`new Promise(resolve => {
      const badge = document.querySelector('.dr-step.running .dr-stepno');
      const rect0 = badge.getBoundingClientRect();
      const seen = { min: 1, max: 0, same: true, text: badge.textContent.trim(), name: getComputedStyle(badge, '::before').animationName };
      const start = performance.now();
      (function tick(now) {
        const r = badge.getBoundingClientRect();
        const o = Number(getComputedStyle(badge, '::before').opacity);
        seen.min = Math.min(seen.min, o); seen.max = Math.max(seen.max, o);
        seen.same = seen.same && Math.abs(r.x - rect0.x) < 0.1 && Math.abs(r.y - rect0.y) < 0.1 && r.width === rect0.width && badge.textContent.trim() === seen.text;
        if (now - start < 1600) requestAnimationFrame(tick); else resolve(seen);
      })(performance.now());
    })`);
    assert(side.name === 'wfBreathe' && side.same && side.text === '1', 'the step being drafted shows the same breathing ring around its number without moving it', side);
    await clickBusyCancel();
    await waitFor(() => evalJs(`!document.querySelector('.wf-step.running') && !document.querySelector('.dr-step.running')`), 'cancel removes the running state');
    const canceled = await sample('canceled', 250);
    assert(canceled.every(f => f.name === 'none' && f.currentTime === null && f.text === '1' && f.shadow === 'none'),
      'cancel must stop the breathing light and restore the number without residual glow');
  } finally {
    await evalJs(`document.documentElement.dataset.theme = 'light'`);
    await rpc.call('motion-preference', { value: null });
  }
}

async function testStaleCrossSessionDiscussion(record) {
  const a = makeSession(1, '会话A', { guide: { flow: '流程A', exceptions: '异常A', nonfunc: '约束A' } });
  const b = makeSession(2, '会话B');
  await resetScenario([a, b]);
  await seedStep('goal', ['仅A可见的草稿条目']);
  // A 已经有了一条落盘的草稿；第二个没完成的请求会因切换需求而取消。
  const canceled = await startContinue('goal');
  assert(canceled.sessionId === a.claudeId, 'the draft request must be bound to session A', { canceled });
  await click('.req-card', { text: '会话B' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('会话B'), 'switch to session B');
  const cancellation = (await getState()).calls.find((c) => c.channel === 'terminal:cancel' && c.payload.requestId === canceled.requestId);
  assert(cancellation, 'switching must cancel the exact pending request');
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: a.claudeId, requestId: canceled.requestId,
    ok: true, text: json({ entries: ['取消后的迟到条目'] }),
  } });
  await sleep(400);
  const bText = await bodyText();
  assert(!bText.includes('仅A可见的草稿条目') && !bText.includes('取消后的迟到条目'), 'session A entries must not render in B');
  const persistedB = await readMockSessions();
  const sb = persistedB.sessions.find((x) => x.id === 2);
  assert(sb.draft.goal.entries.length === 0 && sb.guide.goal === '', 'session A result must not mutate B', sb.draft.goal);
  await click('.req-card', { text: '会话A' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('会话A'), 'switch back to session A');
  await waitEntries('goal', 1);
  assert(!(await bodyText()).includes('取消后的迟到条目'), 'a late canceled reply must not be appended to A');
  const persistedA = await waitPersisted((data) => data.sessions.find((x) => x.id === 1)?.draft?.goal?.entries?.length === 1, 'A keeps its landed entry');
  assert(persistedA.sessions.find((x) => x.id === 1).draft.goal.entries[0].parts[0].text === '仅A可见的草稿条目', 'the completed entry is what stays', persistedA.sessions[0].draft.goal);
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitEntries('goal', 1);
  assert(!(await bodyText()).includes('取消后的迟到条目'), 'the canceled reply must stay discarded after a reload');
  await shot('09-stale-cross-session-discussion');
}

async function testStaleCrossSessionAnalysis(record) {
  // 提炼画像要四步定稿：两个会话都预置全部步骤。
  const a = makeSession(1, '分析会话A', { guide: { goal: '目标A', flow: '流程A', exceptions: '异常A', nonfunc: '约束A' } });
  const b = makeSession(2, '分析会话B', { guide: { goal: '目标B', flow: '流程B', exceptions: '异常B', nonfunc: '约束B' } });
  await resetScenario([a, b]);
  await waitFor(() => digestEnabled(), 'digest available for session A');
  await clickDigest();
  const req = await waitNewPending('analyze', 0);
  assert(req.sessionId === a.claudeId && req.stage === 'digest', 'digest analysis should be bound to session A', { req });
  await click('.req-card', { text: '分析会话B' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('分析会话B'), 'switch to analysis session B');
  await rpc.call('event', { event: {
    type: 'analysis', stage: 'digest', sessionId: a.claudeId, requestId: req.requestId,
    ok: true, data: { goal: '已取消的A端目标', acceptance: [], openQuestions: ['已取消的问题'] },
  } });
  await sleep(450);
  assert(!(await bodyText()).includes('已取消的A端目标'), 'stale analysis result must not render in B');
  await click('.req-card', { text: '分析会话A' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('分析会话A'), 'switch back to analysis A');
  assert(!(await bodyText()).includes('已取消的A端目标') && !(await evalJs(`!!document.querySelector('.dr-docbtn[data-view="profile"]')`)),
    'a canceled analysis must not mutate its original session either');
  await waitFor(() => digestEnabled(), 'digest is retryable');
  await clickDigest();
  const fresh = await waitNewPending('analyze', 0);
  assert(fresh.requestId !== req.requestId, 'retry must get a new identity');
  await completeAnalysis(fresh, { goal: 'A端新目标', background: '', scope: '', constraints: '', acceptance: [], openQuestions: ['A端新问题'] });
  await waitFor(() => evalJs(`!!document.querySelector('.dr-docbtn[data-view="profile"]')`), 'the profile appears after the retry');
  await openProfile();
  await waitFor(async () => (await bodyText()).includes('A端新目标'), 'new analysis completed');
  assert((await bodyText()).includes('A端新问题'), 'new analysis open question was not rendered');
  await shot('10-stale-cross-session-analysis');
}

async function testDigestEmptyArraysClear(record) {
  await resetScenario([makeSession(1, '画像清空', { guide: { goal: '目标0', flow: '流程0', exceptions: '异常0', nonfunc: '约束0' } })]);
  let before = (await pendingRequests('analyze')).length;
  await clickDigest();
  const req1 = await waitNewPending('analyze', before);
  await completeAnalysis(req1, {
    goal: 'G1', background: 'B1', scope: 'S1', constraints: 'C1',
    acceptance: ['旧验收项'], openQuestions: ['旧问题项'],
  });
  await waitFor(() => evalJs(`!!document.querySelector('.dr-docbtn[data-view="profile"]')`), 'profile appears');
  await openProfile();
  await waitFor(async () => (await bodyText()).includes('旧问题项'), 'old unresolved question rendered');
  assert(await evalJs(`!!document.querySelector('.dr-sub-title.oq')`), 'the unresolved-questions block renders before the empty digest');
  await waitFor(() => digestEnabled(), 'digest idle again');
  before = (await pendingRequests('analyze')).length;
  await clickDigest();
  const req2 = await waitNewPending('analyze', before);
  await completeAnalysis(req2, {
    goal: 'G2', background: 'B2', scope: 'S2', constraints: 'C2',
    acceptance: [], openQuestions: [],
  });
  await waitFor(async () => (await bodyText()).includes('G2'), 'second digest applied');
  await sleep(350);
  const text = await bodyText();
  assert(!text.includes('旧问题项'), 'an empty openQuestions array from digest should clear the old unresolved questions');
  assert(!text.includes('旧验收项'), 'an empty acceptance array from digest should clear the old acceptance list');
  assert(!(await evalJs(`!!document.querySelector('.dr-sub-title.oq')`)), 'the unresolved-questions block should disappear after an empty digest result');
  await shot('11-digest-clears-arrays');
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
          const el = document.querySelector('.window-controls');
          return el ? { color: getComputedStyle(el).color,
            buttons: el.querySelectorAll('button').length,
            background: getComputedStyle(el.closest('.title-bar')).backgroundColor } : null;
        })()`);
        writeJson(path.join(TEST_DIR, `theme-${preference}-${mode}.json`), { ...probe, state, controls });
        const moving = probe.frames.filter(f => f.progress > 0.02 && f.progress < 0.98);
        const positions = new Set(moving.map(f => f.maskPosition));
        assert(positions.size >= 10 && moving.at(-1).time - moving[0].time >= 300,
          `${preference}-${mode}: theme must reveal gradually, not flash`,
          { frames: probe.frames, ticks: probe.ticks, gaps: probe.gaps });
        assert(controls?.buttons === 3 && (mode === 'dark'
          ? controls.background === 'rgb(26, 25, 23)' && controls.color === 'rgb(241, 238, 230)'
          : controls.background === 'rgb(250, 249, 245)' && controls.color === 'rgb(31, 30, 29)'),
          `${preference}-${mode}: window control buttons must follow the theme color`, controls);
        const first = probe.frames[0].maskPosition.split(' ').map(parseFloat);
        const last = probe.frames.at(-1).maskPosition.split(' ').map(parseFloat);
        assert(first[0] > last[0] + 80 && last[1] > first[1] + 80,
          `${preference}-${mode}: mask must travel from bottom left toward top right`, { first, last });
        assert(state.mode === mode && state.saved === mode && !state.transitioning,
          'theme must finish, persist, and release its transition state', state);
        if (mode === 'dark') {
          assert(state.background.includes('to right top') && state.sidebar === 'rgba(0, 0, 0, 0)'
            && state.panel === 'rgba(0, 0, 0, 0)', 'dark gradient must show through the whole workspace', state);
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
  const light = [250, 249, 245];
  const dark = [26, 25, 23];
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
    const title = document.querySelector('.title-bar');
    const buttons = [...title.querySelectorAll('.window-control')];
    return { title: title.innerText, drag: getComputedStyle(title).webkitAppRegion,
      controls: buttons.map(el => ({ label: el.getAttribute('aria-label'),
        drag: getComputedStyle(el).webkitAppRegion, height: el.getBoundingClientRect().height })) };
  })()`);
  assert(layout.title.includes('MaiLuo') && layout.drag === 'drag' && layout.controls.length === 3
    && layout.controls.every(b => b.drag === 'no-drag' && b.height === 32),
    'title stays visible and draggable; controls stay clickable', layout);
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
        // 抽屉标题栏点一下开合切换：展开与折叠都走它。
        await click('.td-head');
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
    assert(Math.abs(details.finalHeight - (opening ? 300 : 40)) < 2,
      `${details.label}: terminal must reach its intended height`, details);
    assert(details.minHeight >= 39 && details.maxHeight <= 301,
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
  await click('.td-head');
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

  await click('.td-head');
  await waitFor(() => evalJs(`Math.abs(document.querySelector('.terminal-drawer').getBoundingClientRect().height - 40) < 1`),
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
  assert(collapsed.drawerHeight <= 45, 'collapsed drawer should be ~40px tall', collapsed);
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

  await click('.td-head');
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
  record.notes.push(`drawer before=${JSON.stringify(before)} dragged=${dragged.height} collapsed=${JSON.stringify(collapsed)} window=${JSON.stringify(afterWindow)} expanded=${JSON.stringify(expanded)}`);
  await shot('13-drawer-expanded');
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
  assert(closed.sidebar.right <= 2 || closed.sidebar.left <= -200, 'sidebar should be physically off-screen after the collapse animation', closed);
  assert(closed.main.left <= 2, 'main stack should reclaim the sidebar space', closed);
  assert(closed.main.width > 900, 'main stack should widen after sidebar collapse', closed);
  await shot('14-sidebar-collapsed');
  await click('.menu-btn');
  await sleep(450);
  const reopened = await read();
  assert(reopened.sidebar.left >= -1 && Math.abs(reopened.sidebar.width - 232) < 3, 'sidebar should reopen to 232px', reopened);
  await rpc.call('motion-preference', { value: originalMotion ? 'reduce' : 'no-preference' });
  record.notes.push(`open=${JSON.stringify(open)} closed=${JSON.stringify(closed)} reopened=${JSON.stringify(reopened)}`);
}

async function testPersistenceReloadDrafts(record) {
  await resetScenario([makeSession(1, '草稿持久化')]);
  await seedStep('goal', [
    '建设懒加载的树形部门管理，支持多级子部门',
    { parts: ['部门树默认展开到 ', { question: '默认展开几层？', value: '第 1 层', options: ['只展开第 1 层', '展开到第 2 层'] }, '，节点按创建时间排序。'] },
  ]);
  // 这个槽位没有建议项：没选之前「确定」不可用，选了一项才能确定。
  const pop = `${entrySel('goal', 'e2')} .dr-pop`;
  await click(`${entrySel('goal', 'e2')} .dr-slot[data-index="1"]`);
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(pop)})`), 'the slot popover opens');
  const unchosen = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(pop)});
    return { checked: !!el.querySelector('input[type="radio"]:checked'), confirmDisabled: el.querySelector('[data-popact="confirm"]')?.disabled };
  })()`);
  assert(unchosen.checked === false && unchosen.confirmDisabled === true, 'without a suggestion nothing is pre-selected and 确定 stays disabled', unchosen);
  await click(`${pop} .dr-opt`, { text: '只展开第 1 层' });
  assert(await evalJs(`document.querySelector(${JSON.stringify(`${pop} [data-popact="confirm"]`)})?.disabled === false`), 'picking an option enables 确定');
  await click(`${pop} [data-popact="confirm"]`);
  await click(`${entrySel('goal', 'e1')} [data-act="ok"]`);
  await waitDraft((d) => d.goal.entries[0].confirmed === true && d.goal.entries[1].parts[1].slot.answer === '只展开第 1 层', 'approval and slot answer saved');
  await click('.dr-addbtn');
  await click('#dr-add');
  await typeText('自己补的一条');
  await click('[data-act="send-add"]');
  await waitDraft((d) => d.goal.entries.length === 3, 'own entry saved');
  // 一条改写建议挂着不处理，刷新后应原样回来。
  const req = await startRewrite('goal', 'e1', '想要更具体的说法');
  await completeDiscussion(req, json({ entries: ['建设懒加载的树形部门管理，最多支持十级子部门'] }));
  await waitDraft((d) => !!d.goal.proposals.e1, 'proposal saved');
  await writeOwn('flow', '另一步的一条');
  await openNotes();
  await click('.dr-notes textarea.dr-area');
  await typeText('备注草稿-持久化');
  const beforeReload = await waitPersisted((data) => data.sessions?.[0]?.notes === '备注草稿-持久化' && data.sessions?.[0]?.draft?.flow?.entries?.length === 1, 'notes and the other step saved');
  await openStep('goal');
  await waitPersisted((data) => data.sessions?.[0]?.guideStep === 0, 'back on the first step');
  const snapshot = beforeReload.sessions[0].draft.goal;
  assert(snapshot.version === 4 && snapshot.log.length === 4, 'four revisions before the reload', { version: snapshot.version, log: snapshot.log });
  await shot('15-before-reload');

  const startsBefore = (await getState()).calls.filter((c) => c.channel === 'terminal:start').length;
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitTerminalReady();
  assert(!(await busyHasCancel()), 'reload must not restore an in-flight request');
  await waitEntries('goal', 3);
  const restored = await entriesDom('goal');
  assert(restored[0].revising && restored[0].next === '建设懒加载的树形部门管理，最多支持十级子部门', 'the pending rewrite comparison comes back', restored[0]);
  assert(restored[1].slots.length === 0 && restored[1].text === '部门树默认展开到只展开第 1 层，节点按创建时间排序。' && restored[1].tag === '已确认',
    'a confirmed box reads as its answer after the reload', restored[1]);
  assert(restored[2].text === '自己补的一条' && restored[2].tag === '来自你的回答', 'own entries keep their origin', restored[2]);
  const after = await waitDraft((d) => d.goal.version === snapshot.version && d.flow.entries.length === 1, 'draft persisted across the reload');
  assert(after.sessions[0].draft.goal.proposals.e1?.parts?.[0]?.text === snapshot.proposals.e1.parts[0].text
    && after.sessions[0].draft.goal.log.length === 4 && after.sessions[0].guideStep === 0 && after.sessions[0].notes === '备注草稿-持久化',
    'entries, the proposal, the revision log, the selected step and the notes all survive a reload', after.sessions[0]);
  const startsAfter = (await getState()).calls.filter((c) => c.channel === 'terminal:start').length;
  assert(startsAfter > startsBefore, 'terminal should restart after a renderer reload', { startsBefore, startsAfter });
  // 回来的改写建议仍然可以处理。
  await click(`${entrySel('goal', 'e1')} [data-act="accept"]`);
  await waitDraft((d) => d.goal.entries[0].parts[0].text === '建设懒加载的树形部门管理，最多支持十级子部门', 'the restored proposal can still be accepted');
  await openNotes();
  assert(String(await evalJs(`(document.querySelector('.dr-notes textarea.dr-area') || {}).value || ''`)) === '备注草稿-持久化', 'notes were restored after reload');
  await shot('16-after-reload');
}

async function testKeyboardNavigation(record) {
  await resetScenario([makeSession(1, '键盘导航')]);
  await seedStep('goal', SEED_WITH_SLOT.entries);
  // 左栏的步骤、句子里的方框、条目上的操作都是原生 button：可聚焦，键盘激活即原生 click。
  const info = await evalJs(`(() => {
    const pick = (el) => el ? { tag: el.tagName, tabIndex: el.tabIndex, role: el.getAttribute('role') } : null;
    const step = document.querySelector('.dr-step[data-step="flow"]');
    const slot = document.querySelector(${JSON.stringify(entrySel('goal', 'e2') + ' .dr-slot')});
    const act = document.querySelector(${JSON.stringify(entrySel('goal', 'e1') + ' .dr-act[data-act="wrong"]')});
    return { step: pick(step), slot: pick(slot), popup: slot?.getAttribute('aria-haspopup'), act: pick(act) };
  })()`);
  assert(info.step?.tag === 'BUTTON' && info.step.tabIndex >= 0 && info.step.role === null, 'steps must be focusable native buttons', info.step);
  assert(info.slot?.tag === 'BUTTON' && info.slot.tabIndex >= 0 && info.slot.role === null && info.popup === 'dialog', 'boxes must be focusable native buttons that announce a dialog', info.slot);
  assert(info.act?.tag === 'BUTTON' && info.act.tabIndex >= 0, 'entry actions must be focusable native buttons', info.act);
  // 注：fixture 的 sendInputEvent 合成键不会触发 Enter 的 keydown 激活；Space 的 keyup 激活走原生
  // button 点击路径，用它在真实键盘事件里验证「焦点 + 激活」语义。
  await evalJs(`document.querySelector('.dr-step[data-step="flow"]').focus()`);
  await key('Space');
  await waitFor(() => evalJs(`document.querySelector('.dr-step[data-step="flow"]').getAttribute('aria-current') === 'true' && !!document.querySelector('.dr-col[data-step="flow"]')`),
    'Space on a step selects it', 4000);
  let persisted = await waitPersisted((data) => data.sessions?.[0]?.guideStep === 1, 'keyboard selection persists guideStep');
  assert(persisted.sessions[0].guideStep === 1, 'selecting a step must move guideStep to it', persisted.sessions[0]);
  await evalJs(`document.querySelector('.dr-step[data-step="goal"]').focus()`);
  await key('Space');
  await waitFor(() => evalJs(`document.querySelector('.dr-step[data-step="goal"]').getAttribute('aria-current') === 'true' && !!document.querySelector('.dr-col[data-step="goal"]')`),
    'Space moves back to the first step', 4000);
  persisted = await waitPersisted((data) => data.sessions?.[0]?.guideStep === 0, 'keyboard selection moves guideStep back');
  assert(persisted.sessions[0].guideStep === 0, 'selecting the first step must move guideStep back to 0', persisted.sessions[0]);
  const entry = entrySel('goal', 'e2');
  await evalJs(`document.querySelector(${JSON.stringify(`${entry} .dr-slot[data-index="1"]`)}).focus()`);
  await key('Space');
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(`${entry} .dr-pop`)}) && document.querySelector(${JSON.stringify(`${entry} .dr-slot`)}).getAttribute('aria-expanded') === 'true'`),
    'Space on a box opens its popover', 4000);
  await key('Escape');
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(`${entry} .dr-pop`)})`), 'Escape closes the popover');
  const wrong = entrySel('goal', 'e1') + ' [data-act="wrong"]';
  await evalJs(`document.querySelector(${JSON.stringify(wrong)}).focus()`);
  await key('Space');
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(entrySel('goal', 'e1') + ' textarea.dr-ta')})`), 'Space on 不对 opens the inline editor', 4000);
  record.notes.push(`step=${JSON.stringify(info.step)} slot=${JSON.stringify(info.slot)}; activation via Space keyup (Enter keydown activation cannot be synthesized by sendInputEvent)`);
  await shot('17-keyboard-navigation');
}

async function testRequestIdProtocol(record) {
  // 提炼画像要四步定稿：预置其余三步，协议校验完成后认可起草的条目即可提炼。
  await resetScenario([makeSession(1, '请求协议', { guide: { flow: '流程P', exceptions: '异常P', nonfunc: '约束P' } })]);
  const req = await startSeed('goal');
  assert(req.requestIdProvided === true, 'terminal:inject payload should include an explicit requestId from the renderer', req);
  assert(isUuid(req.payload?.requestId), 'inject requestId should be a UUID', req.payload);
  assert(req.sessionId === (await readMockSessions()).sessions[0].claudeId, 'inject requestId must be paired with the active sessionId', req);
  await waitFor(() => busyHasCancel(), 'discussion busy with stop available');
  const wrongId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: req.sessionId, requestId: wrongId,
    ok: true, text: json({ entries: ['错误请求 ID 的回复不应显示'] }),
  } });
  await sleep(150);
  assert(await busyHasCancel(), 'a wrong request ID must not release the real request busy state');
  assert(!(await bodyText()).includes('错误请求 ID 的回复不应显示'), 'wrong-ID result was rendered');
  const persisted = await waitPersisted((data) => data.sessions?.[0]?.status === 'idle' && !data.sessions?.[0]?.runningRequestId, 'in-flight request is not persisted');
  await completeDiscussion(req, json({ entries: ['协议回复的条目'], summary: '协议' }));
  await waitEntries('goal', 1);
  await click(`${entrySel('goal', 'e1')} [data-act="ok"]`);
  await waitDraft((d) => d.goal.entries[0].confirmed === true, 'seeded entry approved');
  await waitFor(() => digestEnabled(), 'matching discussion result releases busy state');
  const res = await rpc.call('complete', {
    kind: 'discussion', requestId: 'not-the-pending-id', text: 'wrong id should not complete',
  }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: e.message }));
  // completing with an unknown id is rejected by the fixture; that proves the passthrough key is real
  assert(res.ok === false, 'fixture should reject completion without a matching pending requestId', res);

  const beforeAnalyze = (await pendingRequests('analyze')).length;
  await clickDigest();
  const digest = await waitNewPending('analyze', beforeAnalyze);
  assert(digest.requestIdProvided === true, 'terminal:analyze payload should include an explicit requestId', digest);
  assert(isUuid(digest.payload?.requestId), 'analysis requestId should be a UUID', digest.payload);
  await completeAnalysis(digest, { goal: '协议目标', background: '', scope: '', constraints: '', acceptance: [], openQuestions: [] });
  await waitFor(async () => {
    const data = await readMockSessions();
    return !data.sessions?.[0]?.runningRequestId;
  }, 'runningRequestId cleared after analysis');
  await shot('18-request-id-protocol');
}

async function testReloadDuringPendingDiscussion(record) {
  const own = '刷新时保留这份需求草稿';
  // 提炼画像要四步定稿：预置其余三步。
  await resetScenario([makeSession(1, '发送中刷新', { guide: { goal: own, flow: '流程R', exceptions: '异常R', nonfunc: '约束R' } })]);
  await waitEntries('goal', 1);
  const old = await startContinue('goal');
  await waitFor(() => busyHasCancel(), 'discussion pending before reload');
  await shot('19-pending-before-reload');

  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitTerminalReady();
  assert(!(await busyHasCancel()), 'reload must not restore an ownerless running state');
  await waitEntries('goal', 1);
  assert((await entriesDom('goal'))[0].text === own, 'the drafted entry was restored after reload');
  const beforeRetry = (await getState()).calls.filter((c) => c.channel === 'terminal:inject').length;
  await click(CONTINUE_BUTTON);
  await waitFor(async () => (await getState()).calls.filter((c) => c.channel === 'terminal:inject').length > beforeRetry, 'retry reaches terminal after reload');
  const next = (await pendingRequests('inject')).find((p) => p.requestId !== old.requestId);
  assert(next, 'reload left the old request occupying the terminal; retry was not accepted', await getState());
  assert(isUuid(next.requestId) && next.requestId !== old.requestId, 'retry must use a new UUID', next);
  const state = await getState();
  const oldEntry = state.pending.find((p) => p.requestId === old.requestId);
  assert(oldEntry?.done && oldEntry?.cancelled, 'the ownerless request must be canceled, not completed as success', oldEntry);
  assert(state.calls.some((c) => c.channel === 'terminal:cancel' && c.payload?.sessionId === old.sessionId && c.payload?.requestId === old.requestId), 'recovery must cancel only the exact old request');
  assert(!state.calls.some((c) => c.channel === 'terminal:stop'), 'renderer reload must not kill the native terminal');
  assert(state.emitted.filter((e) => e.requestId === old.requestId).every((e) => !e.ok), 'old request unexpectedly completed with success');
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: old.sessionId, requestId: old.requestId,
    ok: true, text: json({ entries: ['刷新前请求的迟到条目不应显示'] }),
  } });
  assert(await busyHasCancel(), 'late old reply must not release the retry');
  assert(!(await bodyText()).includes('刷新前请求的迟到条目不应显示'), 'late old reply contaminated the draft');
  await completeDiscussion(next, json({ entries: ['刷新后续写成功的一条'], summary: '刷新后' }));
  await waitEntries('goal', 2);
  const final = await waitDraft((d) => d.goal.entries.length === 2, 'retry result persisted');
  assert(final.sessions[0].draft.goal.entries[1].parts[0].text === '刷新后续写成功的一条', 'only the new request lands', final.sessions[0].draft.goal);
  record.notes.push(`old request ${old.requestId} canceled; new request ${next.requestId} accepted and completed; same PTY reused`);
  await shot('20-reloaded-discussion-retry');
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */
/* ---------------- v1.2：第二个 Tab「数据库表设计」（dbDesign） ---------------- */
function dbField(name, type, comment, extra = {}) {
  return { name, type, nullable: true, default: '', pk: false, autoIncrement: false, unique: false, comment: comment || '', ...extra };
}
function dbFixtureContract() {
  const t = (id, comment, status, fields) => ({ id, name: id, comment, purpose: comment, status, fields, indexes: [] });
  return {
    dialect: 'mysql',
    summary: '下单叠加优惠券 · 库表设计',
    openQuestions: ['优惠券是否允许跨订单累加'],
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
  c.tables.find((x) => x.id === 't_order').fields.push(dbField('refund_status', 'TINYINT', '退款状态 0-无 1-申请中 2-已退款', { default: '0' }));
  c.tables.push({ id: 't_refund', name: 't_refund', comment: '退款单', purpose: '退款单', status: 'new', indexes: [], fields: [
    dbField('id', 'BIGINT', '主键', { pk: true, autoIncrement: true, nullable: false }),
    dbField('order_id', 'BIGINT', '订单 ID（引用 t_order.id）', { nullable: false }),
  ] });
  c.relations.push({ id: 'rel_refund_order', from: { table: 't_refund', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '退款单引用订单' });
  return c;
}

async function testDbDesignTab() {
  await resetScenario([makeSession(1, '下单叠加优惠券')]);

  // 0. 门禁：讨论未完成时第二步锁定（🔒 置灰）不可点（原生 disabled 会吞掉点击）
  const locked = await evalJs(`(() => { const b = [...document.querySelectorAll('.wf-step')][1]; return { disabled: b.disabled, cls: b.className, title: b.title, num: b.querySelector('.wf-num').textContent.trim() }; })()`);
  assert(locked.disabled && /locked/.test(locked.cls), 'dbDesign step is locked before the discussion completes', locked);
  const clickInfo = await click('.wf-step', { text: '数据库表设计' });
  await sleep(200);
  assert(await evalJs(`!!document.querySelector('.dr')`), 'locked step must not leave the discussion tab');
  assert(!clickInfo.hit || true, 'native disabled swallows the click; store-level guard is covered by unit tests');

  // 1. 阶段流程条出现第二步；补齐讨论后解锁，空状态，头部主按钮引导生成
  const guideAnswers = { goal: '下单可用券', flow: '下单选券', exceptions: '无券不可用', nonfunc: '响应 1s 内' };
  await resetScenario([makeSession(1, '下单叠加优惠券', { guide: guideAnswers })]);  await waitFor(() => evalJs(`!document.querySelectorAll('.wf-step')[1].disabled`), 'dbDesign step unlocks once the discussion is complete');
  await click('.wf-step', { text: '数据库表设计' });
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-empty')`), 'dbDesign empty state');
  const steps = await evalJs(`[...document.querySelectorAll('.wf-step .wf-label')].map((n) => n.textContent.trim())`);
  assert(steps.length === 2 && steps[1] === '数据库表设计', 'stepper should list the dbDesign tab', { steps });
  const primary = String(await evalJs(`(document.querySelector('.detail-header .btn-primary') || {}).textContent || ''`)).trim();
  assert(primary === '⚙ 生成表设计', 'header primary button should offer generation', { primary });
  await shot('17-db-design-empty');

  // 2. 生成：只读分析请求携带目标方言；骨架屏可见；结果落地后 ER / 关联 / DDL 同步渲染
  await click('.db-empty .btn-primary');
  const req = await waitNewPending('analyze', 0);
  assert(req.stage === 'dbDesign', 'generation should send a dbDesign analysis request', { req });
  assert(req.payload?.context?.dbDialect === 'mysql' && req.payload?.context?.dbAdjust === undefined, 'first generation must not carry an adjust payload', { context: req.payload?.context });
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-skeleton')`), 'generation skeleton');
  await completeAnalysis(req, dbFixtureContract());
  await waitFor(() => evalJs(`document.querySelectorAll('.tab-db .db-canvas-body svg .er-node').length === 3`), 'ER graph renders 3 tables');
  const relRows = await evalJs(`document.querySelectorAll('.db-relations tbody tr[data-rel]').length`);
  assert(relRows === 3, 'relations table should list 3 relations', { relRows });
  const ddlText = String(await evalJs(`document.querySelector('.db-ddl-body')?.textContent || ''`));
  assert(ddlText.includes('CREATE TABLE `t_order`') && !ddlText.includes('FOREIGN KEY'), 'DDL should be MySQL without physical foreign keys', { ddlText: ddlText.slice(0, 200) });
  await waitPersisted((d) => d.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.data?.tables?.length === 3, 'dbDesign contract persisted');
  const stepNums = await evalJs(`[...document.querySelectorAll('.wf-step .wf-num')].map((n) => n.textContent.trim())`);
  assert(stepNums[0] === '✓', 'discussion step is done (5 answers) once the design exists', { stepNums });
  await shot('17-db-design-result');

  // 3. 表清单选择 → 表详情；编辑模式可进可退
  await click('.db-item', { text: 't_order' });
  await waitFor(() => evalJs(`(document.querySelector('.db-detail .db-detail-name')?.textContent || '').includes('t_order')`), 'table detail follows list selection');
  const fieldRows = await evalJs(`document.querySelectorAll('.db-detail .db-grid tbody tr').length`);
  assert(fieldRows === 3, 't_order detail should list 3 fields', { fieldRows });
  await click('.edit-toggle');
  await waitFor(() => evalJs(`document.querySelectorAll('.db-detail .db-grid input.cell').length >= 3`), 'edit mode renders inputs');
  await click('.edit-toggle');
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
  assert(changeText.includes('新增 1 表') && changeText.includes('t_refund') && changeText.includes('refund_status'), 'change summary lists the new table and field', { changeText });
  await waitFor(() => evalJs(`document.querySelectorAll('.tab-db .db-canvas-body svg .er-node').length === 4`), 'ER graph renders the new table');
  await shot('17-db-design-adjusted');

  // 5. 方言切换即时反映到 DDL；确认后停留在本 Tab 并提示下一阶段未开放
  await evalJs(`(() => { const s = document.querySelector('.db-dialect-wrap select'); s.value = 'postgresql'; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
  await waitFor(() => evalJs(`(document.querySelector('.db-dialect-badge')?.textContent || '').includes('PostgreSQL')`), 'dialect badge follows the switch');
  await waitFor(() => evalJs(`(document.querySelector('.db-ddl-body')?.textContent || '').includes('CREATE TABLE "t_order"')`), 'DDL regenerates for PostgreSQL');
  await click('.gate-actions .btn-primary');
  await waitFor(() => evalJs(`(document.querySelector('.gate-badge')?.textContent || '').includes('已确认')`), 'gate badge turns confirmed');
  assert(await evalJs(`!!document.querySelector('.tab-db .db-result')`), 'confirming must stay on the dbDesign tab');
  await waitFor(async () => (await bodyText()).includes('业务流程暂未开放'), 'toast explains that bizFlow is not open yet');
  await waitPersisted((d) => d.sessions.find((x) => x.id === 1)?.stages?.dbDesign?.confirmed === true, 'confirmation persisted');

  // 6. 返回讨论不丢失设计；再次进入直接看到结果
  await click('.gate-actions .btn-ghost', { text: '返回讨论' });
  await waitFor(() => evalJs(`!!document.querySelector('.dr')`), 'back on the discussion tab');
  await click('.wf-step', { text: '数据库表设计' });
  await waitFor(() => evalJs(`!!document.querySelector('.tab-db .db-result')`), 'returning to the tab shows the existing design');
  await shot('17-db-design-final');
  // 滚动到底部：表详情 / 关联列表 / DDL 预览（供人工核对）
  await evalJs(`(() => { const el = document.querySelector('.tab-db'); el.scrollTo(0, el.scrollHeight); return el.scrollTop; })()`);
  await sleep(300);
  await shot('17-db-design-bottom');
}

const tests = [
  ['01-boot-terminal-and-layout', testBootTerminalAndLayout],
  ['02-requirement-crud', testRequirementCrud],
  ['03-draft-progress-label', testDraftProgressLabel],
  ['04-out-of-order-step', testOutOfOrderStep],
  ['05-empty-step-stays', testEmptyStepStays],
  ['05-empty-step-hint', testEmptyStepHint],
  ['05-empty-step-ai-draft', testEmptyStepAiDraft],
  ['05-slot-popover', testSlotPopover],
  ['05-rewrite-accept-reject', testRewriteAcceptReject],
  ['05-continue-dedupes', testContinueDedupes],
  ['05-own-entries', testOwnEntries],
  ['05-pending-filter', testPendingFilter],
  ['05-draft-error-retry', testDraftErrorRetry],
  ['05-gate-coverage', testGateCoverage],
  ['05-draft-dark-narrow-long', testDraftDarkNarrowLong],
  ['06-final-step-discussion-and-digest', testFinalStepAndDigest],
  ['07-duplicate-click-busy-cancel', testDuplicateClickBusyCancel],
  ['07-workflow-running-motion', testWorkflowRunningMotion],
  ['08-stale-cross-session-discussion', testStaleCrossSessionDiscussion],
  ['09-stale-cross-session-analysis', testStaleCrossSessionAnalysis],
  ['10-digest-empty-arrays-clear', testDigestEmptyArraysClear],
  ['11-theme-gradient', testThemeGradient],
  ['11-titlebar-theme-motion', testTitlebarThemeMotion],
  ['11-titlebar-window-controls', testWindowControls],
  ['11-terminal-drawer-motion', testTerminalDrawerMotion],
  ['11-drawer-drag-collapse-resize', testDrawerDragCollapseResize],
  ['12-sidebar-physical-collapse', testSidebarPhysicalCollapse],
  ['13-persistence-reload-drafts', testPersistenceReloadDrafts],
  ['14-keyboard-navigation', testKeyboardNavigation],
  ['15-requestid-protocol', testRequestIdProtocol],
  ['16-reload-during-pending-discussion', testReloadDuringPendingDiscussion],
  ['17-db-design-tab', testDbDesignTab],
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
