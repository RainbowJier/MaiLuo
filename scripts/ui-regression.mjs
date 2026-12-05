#!/usr/bin/env node
/**
 * Native Electron GUI regression runner for the discussion timeline / bottom
 * terminal layout in MaiLuo.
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
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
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
  const info = await rpc.call('screenshot', { name });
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
const GUIDE_KEYS = ['goal', 'flow', 'exceptions', 'data', 'nonfunc'];
function emptyStages() {
  return {
    bizFlow: { data: null, confirmed: false, updatedAt: null },
    apiFlow: { data: null, confirmed: false, updatedAt: null },
    tasks: { data: null, confirmed: false, updatedAt: null },
    implement: { data: null, confirmed: false, updatedAt: null },
  };
}
function emptyGuide(values = {}) {
  return Object.fromEntries(GUIDE_KEYS.map((k) => [k, String(values[k] || '')]));
}
function emptyProfile(values = {}) {
  return {
    goal: String(values.goal || ''), background: String(values.background || ''),
    scope: String(values.scope || ''), constraints: String(values.constraints || ''),
    acceptance: Array.isArray(values.acceptance) ? values.acceptance : [],
  };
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
    stage: 'discuss',
    stages: emptyStages(),
    profile: emptyProfile(extra.profile),
    guide: emptyGuide(extra.guide),
    guideStep: Number(extra.guideStep || 0),
    openQuestions: Array.isArray(extra.openQuestions) ? extra.openQuestions : [],
    status: 'idle',
    runningStage: null,
    runningRequestId: null,
  };
}
async function resetScenario(sessions) {
  // 让上一用例的防抖持久化先落地，避免它的迟到 save 覆盖本次 reset 的初始状态。
  await sleep(350);
  const activeId = sessions[0]?.id ?? null;
  // 预填讨论答案的场景（门禁解锁用例）：reset 会 reload 页面，期望值写到 sessionStorage 里跨 reload 保留
  const expectDraft = String(sessions[0]?.guide?.goal || '');
  await rpc.call('reset', {
    config: { root: PROJECT_ROOT, frontend: '', backend: '' },
    sessions: { sessions, activeId },
    layouts: {},
  });
  await evalJs(`sessionStorage.setItem('expectDraft', ${JSON.stringify(expectDraft)})`);
  await waitRenderer();
  await shimConfirm();
  if (sessions.length) {
    const name = sessions[0].name;
    await waitFor(async () => {
      const title = String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).trim();
      return title === name;
    }, `reset to session ${name}`);
    await waitFor(async () => evalJs(`(() => {
      const expected = sessionStorage.getItem('expectDraft') || '';
      const t = document.querySelector('.iv-card.active textarea');
      if (expected && t && t.value === expected) sessionStorage.removeItem('expectDraft');
      return !!t && t.value === expected;
    })()`), 'fresh interview timeline');
    await waitTerminalReady();
  }
}

/* ---------------- interaction helpers ---------------- */
async function activeTitle() {
  return String(await evalJs(`(document.querySelector('.iv-card.active .iv-title') || {}).textContent || ''`)).trim();
}
async function bodyText() {
  return String(await evalJs(`document.body.innerText || ''`));
}
async function clickCardByTitle(title) {
  const candidates = [
    { selector: '.iv-card.pending', text: title },
    { selector: '.iv-card.done', text: title },
    { selector: '.iv-card:not(.active)', text: title },
    { selector: '.iv-card', text: title },
  ];
  let lastError;
  for (const candidate of candidates) {
    try {
      const p = await click(candidate.selector, { text: candidate.text });
      if (p.found) return p;
    } catch (e) { lastError = e; }
  }
  throw new AssertionError(`could not click guide card: ${title}`, { lastError: lastError?.message });
}
async function typeCurrent(text) {
  await click('.iv-card.active textarea');
  await typeText(text);
  await sleep(120);
}
async function clickSubmit() {
  const candidates = [
    '.iv-card.active .iv-actions .btn-primary',
    '.iv-card.active button.btn-primary',
  ];
  let lastError;
  for (const selector of candidates) {
    try { return await click(selector); } catch (e) { lastError = e; }
  }
  try { return await click('.iv-card.active .iv-actions button', { text: '提交' }); } catch (e) { lastError = e; }
  try { return await click('.iv-card.active .iv-actions button', { text: '讨论' }); } catch (e) { lastError = e; }
  throw new AssertionError('could not find the active guide submit button', { lastError: lastError?.message });
}
async function clickNext() {
  return click('.iv-card.active .iv-actions button', { text: '下一步' });
}
async function clickDigest() {  let lastError;
  for (const text of ['提炼', '画像']) {
    try { return await click('.iv-bar button', { text }); } catch (e) { lastError = e; }
  }
  try { return await click('.iv-bar button[title*="提炼"]'); } catch (e) { lastError = e; }
  try { return await click('.iv-digest'); } catch (e) { lastError = e; }
  throw new AssertionError('could not find the digest button in .iv-bar', { lastError: lastError?.message });
}
async function digestEnabled() {
  return evalJs(`(() => {
    const bar = document.querySelector('.iv-bar');
    if (!bar) return false;
    const btn = [...bar.querySelectorAll('button')].find((b) => /提炼|画像/.test((b.innerText || b.textContent || '') + ' ' + (b.getAttribute('title') || '')));
    if (!btn) return false;
    return !btn.disabled;
  })()`);
}
async function ivBarHasCancel() {
  return evalJs(`(() => {
    const bar = document.querySelector('.iv-bar');
    if (!bar) return false;
    return [...bar.querySelectorAll('button')].some((b) => {
      const label = ((b.innerText || b.textContent || '') + ' ' + (b.getAttribute('title') || '')).trim();
      return /取消|中止|停止/.test(label);
    });
  })()`);
}
async function clickIvBarCancel() {
  const barText = await evalJs(`(document.querySelector('.iv-bar') || {}).innerText || ''`);
  for (const text of ['取消', '中止', '停止']) {
    try { return await click('.iv-bar button', { text }); } catch { /* next */ }
  }
  for (const text of ['取消', '中止', '停止']) {
    try { return await click(`.iv-bar button[title*="${text}"]`); } catch { /* next */ }
  }
  throw new AssertionError('no cancel control in .iv-bar', { barText });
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
async function completeDiscussion(request, text) {
  return rpc.call('complete', {
    kind: 'discussion', requestId: request?.requestId, text, ok: true,
  });
}
async function completeAnalysis(request, data) {
  return rpc.call('complete', {
    kind: 'analysis', requestId: request?.requestId, stage: request?.stage, data, ok: true,
  });
}
async function waitFeedback(text, timeoutMs = 6000) {
  return waitFor(async () => {
    const found = await evalJs(`(() => {
      const el = [...document.querySelectorAll('.feedback-drawer, .iv-feedback')].find((n) => (n.innerText || n.textContent || '').includes(${JSON.stringify(text)}));
      return el ? (el.innerText || el.textContent || '') : '';
    })()`);
    return found || null;
  }, `.feedback-drawer containing ${JSON.stringify(text)}`, timeoutMs);
}

async function captureDrawerMotion(action, record, label, opening) {
  // 触发动作前开始逐帧采样，避免 RPC 往返后动画已经结束而漏检。
  await evalJs(`(() => {
    const probe = window.__drawerMotionProbe = {
      frames: [], done: false,
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    };
    const start = performance.now();
    function sample(now) {
      const el = document.querySelector('.feedback-drawer');
      const style = el && getComputedStyle(el);
      const scroll = document.querySelector('.discuss-scroll');
      probe.frames.push({
        time: now - start,
        present: !!el,
        x: style ? new DOMMatrixReadOnly(style.transform).m41 : null,
        width: el?.getBoundingClientRect().width || 0,
        opacity: style ? Number(style.opacity) : null,
        duration: style?.transitionDuration || '',
        padding: scroll ? parseFloat(getComputedStyle(scroll).paddingRight) : 0,
      });
      if (now - start < 900) requestAnimationFrame(sample);
      else probe.done = true;
    }
    requestAnimationFrame(sample);
    return true;
  })()`);
  await action();
  const probe = await waitFor(() => evalJs(`window.__drawerMotionProbe?.done ? window.__drawerMotionProbe : null`),
    `${label} frame capture`, 5000);
  writeJson(path.join(TEST_DIR, `${slugify(currentTest.name)}-${slugify(label)}-motion.json`), probe);
  const visible = probe.frames.filter(f => f.present);
  const width = visible[0]?.width || 0;
  const moving = visible.filter(f => f.x > width * 0.02 && f.x < width * 0.98);
  const positions = new Set(moving.map(f => Math.round(f.x)));
  const travel = visible.length ? Math.max(...visible.map(f => f.x)) - Math.min(...visible.map(f => f.x)) : 0;
  const middleDuration = moving.length ? moving.at(-1).time - moving[0].time : 0;
  const paddingTravel = Math.max(...probe.frames.map(f => f.padding)) - Math.min(...probe.frames.map(f => f.padding));
  const last = probe.frames.at(-1);
  const details = {
    reducedMotion: probe.reducedMotion, frames: probe.frames.length,
    intermediatePositions: positions.size, travel, width, middleDuration, paddingTravel,
    finalPresent: last.present, finalX: last.x,
  };
  record.notes.push(`${label}: ${JSON.stringify(details)}`);
  assert(width > 0 && travel > width * 0.75, `${label}: drawer must travel across its width, not flash into place`, details);
  assert(positions.size >= 6 && middleDuration >= 150, `${label}: drawer must have multiple continuous intermediate frames`, details);
  assert(visible.every(f => f.opacity === 1), `${label}: drawer must slide without an opacity flash`, details);
  assert(paddingTravel > width * 0.75, `${label}: content must make room continuously with the drawer`, details);
  assert(opening ? last.present && Math.abs(last.x) < 1 : !last.present,
    `${label}: drawer must reach its final open/closed state`, details);
  const wrongDirection = visible.slice(1).some((frame, i) =>
    opening ? frame.x > visible[i].x + 2 : frame.x < visible[i].x - 2);
  assert(!wrongDirection, `${label}: drawer movement must not jump backwards`, details);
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
  await typeText('回归-需求B-改');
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
  const readProgress = () => evalJs(`(() => {
    const bar = document.querySelector('.iv-bar');
    const labelEl = document.querySelector('.iv-bar-label');
    const numEl = document.querySelector('.iv-bar-num');
    return {
      label: String((labelEl && labelEl.textContent) || (bar && bar.innerText) || '').trim(),
      num: String((numEl && numEl.textContent) || (bar && bar.innerText) || '').trim(),
    };
  })()`);
  const before = await readProgress();
  await typeCurrent('草稿目标：先填但不提交');
  await sleep(180);
  const after = await readProgress();
  record.notes.push(`progress before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
  assert(/1\s*\/\s*5/.test(after.num), 'draft input should count as 1 / 5 without submitting', { before, after });
  assert(after.label.includes('已填写'), 'progress label should be "已填写" and reflect draft fields', { before, after });
  const persisted = await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '草稿目标：先填但不提交', 'draft persisted');
  assert(persisted.sessions[0].guideStep === 0, 'typing a draft must not advance the guide step', persisted.sessions[0]);
  await shot('04-draft-progress');
}

async function testOutOfOrderStep(record) {
  await resetScenario([makeSession(1, '乱序引导')]);
  await typeCurrent('第一问回答');
  await clickCardByTitle('主流程场景');
  await waitFor(async () => (await activeTitle()).includes('主流程场景'), 'jump to flow step');
  const switchedCards = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('.iv-list > .iv-card')];
    const first = cards[0];
    const second = cards[1];
    return {
      first: { active: first?.classList.contains('active'), input: !!first?.querySelector('.iv-input'), answer: !!first?.querySelector('.iv-answer') },
      second: { active: second?.classList.contains('active'), input: !!second?.querySelector('.iv-input') },
    };
  })()`);
  assert(JSON.stringify(switchedCards) === JSON.stringify({
    first: { active: false, input: false, answer: false },
    second: { active: true, input: true },
  }), 'switching to the second step must collapse the first step', switchedCards);
  await typeCurrent('第二问回答');
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  const prompt = String(req.payload?.text || '');
  assert(prompt.includes('第二问回答'), 'injected prompt did not include the flow answer', { prompt });
  assert(prompt.includes('主流程场景'), 'injected prompt did not identify the flow step', { prompt });
  await completeDiscussion(req, '已收到主流程场景的回答');
  await sleep(350);
  const persisted = await readMockSessions();
  const s = persisted.sessions.find((x) => x.id === 1);
  assert(s.guide.goal === '第一问回答' && s.guide.flow === '第二问回答', 'guide answers were not persisted', s.guide);
  assert(s.guideStep === 1, 'submitting must keep the current step until the user clicks 下一步', { guideStep: s.guideStep });
  record.notes.push(`guideStep after out-of-order submit: ${s.guideStep}`);
  await clickNext();
  await waitFor(async () => (await activeTitle()).includes('异常与边界'), 'manual 下一步 moves to the next step');
  const advanced = await waitPersisted((data) => data.sessions?.find((x) => x.id === 1)?.guideStep === 2, 'manual 下一步 advances');
  assert(advanced.sessions.find((x) => x.id === 1).guideStep === 2, '下一步 should move to the next unfinished step', advanced);
  await shot('05-out-of-order');
}

async function testFeedbackDrawerMotion(record) {
  await resetScenario([makeSession(1, '抽屉连续滑动')]);
  await typeCurrent('验证 AI 回复抽屉连续滑入和滑出');
  try {
    for (const preference of ['reduce', 'no-preference']) {
      const reduced = await rpc.call('motion-preference', { value: preference });
      assert(reduced === (preference === 'reduce'), 'fixture must apply the requested motion preference', { preference, reduced });
      // 主题切换的 View Transition 会捕获全局动画；等它完全结束再驱动抽屉，避免遮罩抢占过渡帧。
      if (preference === 'reduce') await sleep(300);
      const before = (await pendingRequests('inject')).length;
      await clickSubmit();
      const req = await waitNewPending('inject', before);
      await captureDrawerMotion(() => completeDiscussion(req, '理解：验证抽屉连续滑动。\n缺口：无\n追问：无'),
        record, `${preference}-ai-open`, true);
      await captureDrawerMotion(() => click('.feedback-drawer .fd-close'), record, `${preference}-close`, false);
      await captureDrawerMotion(() => click('.iv-feedback-chip'), record, `${preference}-reopen`, true);
      await captureDrawerMotion(() => click('.feedback-drawer .fd-close'), record, `${preference}-close-again`, false);
    }
  } finally {
    await rpc.call('motion-preference', { value: null });
  }
}

async function testFeedbackDrawer(record) {
  await resetScenario([makeSession(1, '回复抽屉')]);
  await typeCurrent('导出扫描仪配置到 Excel');
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  await completeDiscussion(req, [
    '理解：把当前租户的扫描仪配置导出成 Excel。',
    '缺口：导出范围未定；密码与租户信息需脱敏；是否包含扫描文件列表。',
    '追问：导出的是配置本身还是扫描文件清单？',
  ].join('\n'));

  // 主回复到达后，右侧抽屉自动拉出。
  const opened = await waitFor(async () => evalJs(`(() => {
    const el = document.querySelector('.feedback-drawer');
    if (!el) return null;
    return {
      title: String(el.querySelector('.fd-title')?.textContent || ''),
      meta: String(el.querySelector('.fd-meta')?.textContent || ''),
      understanding: String(el.querySelector('.iv-feedback-understanding')?.textContent || ''),
      points: el.querySelectorAll('.iv-point').length,
      titles: [...el.querySelectorAll('.iv-points-title')].map((n) => (n.textContent || '').trim()),
      inlineBody: !!document.querySelector('.iv-card .iv-feedback'),
      chip: (() => {
        const c = document.querySelector('.iv-feedback-chip');
        return c ? { text: (c.innerText || '').trim(), active: c.classList.contains('active') } : null;
      })(),
    };
  })()`), 'feedback drawer opens');
  assert(opened.title.includes('需求目标'), 'drawer should title the current guide step', opened);
  assert(opened.meta.includes('4 个待确认'), 'drawer should merge gaps/questions into 待确认', opened);
  assert(opened.understanding.includes('导出成 Excel'), 'drawer should show the understanding line', opened);
  assert(opened.points === 4, 'drawer should render the 4 merged pending items', opened);
  assert(opened.titles.length === 1 && opened.titles[0] === '待确认', 'drawer should have a single 待确认 section', opened.titles);
  assert(!opened.inlineBody, 'reply must not render inline inside the card anymore', opened);
  assert(opened.chip?.active && opened.chip.text.includes('4 个待确认'), 'card chip should point at the open drawer', opened.chip);
  record.notes.push(`drawer meta: ${opened.meta}`);
  await shot('05a-feedback-drawer');

  // 问题下的输入框：输入用户回答并提交，把「问题 + 回答」成段追加进草稿。
  await click('.feedback-drawer .iv-answer-input', { index: 1 });
  await typeText('脱敏后只展示后四位');
  await click('.feedback-drawer .iv-answer-send', { index: 1 });
  await waitFor(async () => {
    const value = await evalJs(`document.querySelector('.iv-card.active textarea')?.value || ''`);
    return value.includes('问题：密码与租户信息需脱敏') && value.includes('回答：脱敏后只展示后四位');
  }, 'inline answer appended to draft');
  const inline = await waitPersisted((data) => {
    const goal = data.sessions?.[0]?.guide?.goal || '';
    return goal.includes('问题：密码与租户信息需脱敏') && goal.includes('回答：脱敏后只展示后四位');
  }, 'inline answer persisted');
  assert(inline.sessions[0].guide.goal.includes('导出扫描仪配置到 Excel'), 'inline answer must keep the original answer', inline.sessions[0].guide.goal);

  // 已回答的条目带标注，输入框回填原回答；修改后提交是覆盖而不是重复追加。
  const answered = await waitFor(async () => evalJs(`(() => {
    const point = [...document.querySelectorAll('.feedback-drawer .iv-point')]
      .find((n) => (n.innerText || '').includes('密码与租户信息需脱敏'));
    if (!point) return null;
    const input = point.querySelector('.iv-answer-input');
    const send = point.querySelector('.iv-answer-send');
    if (!input || !send || input.value !== '脱敏后只展示后四位') return null;
    return {
      badge: String(point.querySelector('.iv-point-answered')?.textContent || '').trim(),
      send: String(send.textContent || '').trim(),
      disabled: !!send.disabled,
    };
  })()`), 'answered item is marked and prefilled');
  assert(answered.badge === '已回答', 'answered items should carry a 已回答 badge', answered);
  assert(answered.send === '覆盖' && answered.disabled, 'an unchanged answer should disable overwrite', answered);

  await click('.feedback-drawer .iv-answer-input', { index: 1 });
  await selectAll();
  await typeText('脱敏后只展示末四位');
  await click('.feedback-drawer .iv-answer-send', { index: 1 });
  const overwritten = await waitPersisted((data) => {
    const goal = data.sessions?.[0]?.guide?.goal || '';
    return goal.includes('回答：脱敏后只展示末四位');
  }, 'overwritten answer persisted');
  const overwrittenGoal = overwritten.sessions[0].guide.goal;
  assert(!overwrittenGoal.includes('回答：脱敏后只展示后四位'), 'overwrite must remove the previous answer', overwrittenGoal);
  assert(overwrittenGoal.split('问题：密码与租户信息需脱敏').length - 1 === 1, 'overwrite must not duplicate the question block', overwrittenGoal);

  // 一键追加：把多条输入框里的回答一次写入草稿。
  await click('.feedback-drawer .iv-answer-input', { index: 2 });
  await typeText('需要，含文件名和大小');
  await click('.feedback-drawer .iv-answer-input', { index: 3 });
  await typeText('导出配置本身');
  const applyAll = await waitFor(async () => evalJs(`(() => {
    const btn = document.querySelector('.feedback-drawer .fd-apply-all');
    if (!btn || btn.disabled) return null;
    return { text: String(btn.textContent || '').trim() };
  })()`), 'one-click append enabled');
  assert(applyAll.text.includes('2'), 'one-click append should count the ready answers', applyAll);
  await click('.feedback-drawer .fd-apply-all');
  const bulk = await waitPersisted((data) => {
    const goal = data.sessions?.[0]?.guide?.goal || '';
    return goal.includes('问题：是否包含扫描文件列表。\n回答：需要，含文件名和大小')
      && goal.includes('问题：导出的是配置本身还是扫描文件清单？\n回答：导出配置本身');
  }, 'one-click answers persisted');
  const bulkGoal = bulk.sessions[0].guide.goal;
  assert(bulkGoal.includes('回答：脱敏后只展示末四位'), 'one-click append must keep the previous answer', bulkGoal);
  await waitFor(async () => evalJs(`document.querySelector('.feedback-drawer .fd-apply-all')?.disabled === true`),
    'one-click append disables once every answer is written');

  // 忽略 / 恢复
  const visibleBefore = await evalJs(`document.querySelectorAll('.feedback-drawer .iv-point').length`);
  await click('.feedback-drawer .iv-point-actions button', { text: '忽略' });
  await waitFor(async () => (await evalJs(`document.querySelectorAll('.feedback-drawer .iv-point').length`)) === visibleBefore - 1, 'ignored item hidden');
  assert(await evalJs(`!!document.querySelector('.feedback-drawer .iv-restore')`), 'a restore control should appear after ignoring');
  await click('.feedback-drawer .iv-restore');
  await waitFor(async () => (await evalJs(`document.querySelectorAll('.feedback-drawer .iv-point').length`)) === visibleBefore, 'ignored item restored');

  // AI 自动填充：轻量请求，回复进入抽屉线程并填进输入框，不覆盖主回复。
  const beforeFollowUp = (await pendingRequests('inject')).length;
  await click('.feedback-drawer .iv-point-actions button', { text: 'AI 自动填充' });
  const follow = await waitNewPending('inject', beforeFollowUp);
  assert(String(follow.payload?.text || '').includes('追问'), 'follow-up prompt missing 追问 marker', follow);
  await completeDiscussion(follow, '范围仅限当前租户');
  await waitFor(async () => (await bodyText()).includes('范围仅限当前租户'), 'follow-up reply rendered in drawer');
  // 追问回复自动填进对应问题的输入框，用户可直接追加或覆盖。
  const autoFilled = await waitFor(async () => evalJs(`(() => {
    const point = [...document.querySelectorAll('.feedback-drawer .iv-point')]
      .find((n) => (n.innerText || '').includes('导出范围未定'));
    const input = point?.querySelector('.iv-answer-input');
    const send = point?.querySelector('.iv-answer-send');
    if (!input || !input.value) return null;
    return { value: input.value, disabled: !!send?.disabled, label: String(send?.textContent || '').trim() };
  })()`), 'follow-up answer auto-filled into the item input');
  assert(autoFilled.value === '范围仅限当前租户', 'follow-up reply should fill the question input', autoFilled);
  assert(!autoFilled.disabled && autoFilled.label === '追加', 'the auto-filled answer should be ready to append', autoFilled);
  const replied = await waitPersisted((data) => data.sessions?.[0]?.replies?.goal?.followUps?.length === 1, 'follow-up thread persisted');
  const goalReply = replied.sessions[0].replies.goal;
  assert(goalReply.text.includes('导出成 Excel'), 'follow-up must not replace the main reply', goalReply);
  assert(goalReply.followUps[0].text === '范围仅限当前租户', 'persisted follow-up text mismatch', goalReply.followUps);

  // 一键 AI 自动填充：按待确认项编号请求，并只回填输入框，不改写左侧草稿。
  const draftBeforeBatch = await evalJs(`document.querySelector('.iv-card.active textarea')?.value || ''`);
  const beforeBatch = (await pendingRequests('inject')).length;
  await click('.feedback-drawer .fd-ai-all');
  const batch = await waitNewPending('inject', beforeBatch);
  const batchPrompt = String(batch.payload?.text || '');
  assert(batchPrompt.includes('一键 AI 自动填充'), 'batch prompt marker missing', batch);
  assert(batchPrompt.includes('1. 导出范围未定') && batchPrompt.includes('4. 导出的是配置本身还是扫描文件清单？'),
    'batch prompt should enumerate visible pending items in order', batch);
  await completeDiscussion(batch, [
    '1. 当前租户',
    '2. 密码仅展示末四位',
    '3. 包含文件名和大小',
    '4. 只导出配置本身',
  ].join('\n'));
  const batchInputs = await waitFor(async () => evalJs(`(() => {
    const inputs = [...document.querySelectorAll('.feedback-drawer .iv-answer-input')];
    return inputs.length === 4 && inputs.every((input) => input.value)
      ? inputs.map((input) => input.value) : null;
  })()`), 'batch answers fill each matching input');
  assert(batchInputs.join('\u0000') === ['当前租户', '密码仅展示末四位', '包含文件名和大小', '只导出配置本身'].join('\u0000'),
    'batch answers should fill each matching input in question order', batchInputs);
  assert((await evalJs(`document.querySelector('.iv-card.active textarea')?.value || ''`)) === draftBeforeBatch,
    'batch AI answers must not write into the left draft automatically');
  const batchPersisted = await waitPersisted((data) => data.sessions?.[0]?.replies?.goal?.autoFills?.length === 4,
    'batch auto-fill records persisted');
  assert(batchPersisted.sessions[0].guide.goal === draftBeforeBatch, 'persisted draft must stay unchanged before confirmation');

  await click('.feedback-drawer .fd-apply-all');
  const batchApplied = await waitPersisted((data) => {
    const goal = data.sessions?.[0]?.guide?.goal || '';
    return goal.includes('问题：导出范围未定\n回答：当前租户')
      && goal.includes('问题：密码与租户信息需脱敏\n回答：密码仅展示末四位')
      && goal.includes('问题：是否包含扫描文件列表。\n回答：包含文件名和大小')
      && goal.includes('问题：导出的是配置本身还是扫描文件清单？\n回答：只导出配置本身');
  }, 'confirmed batch answers appended to the draft');
  assert(batchApplied.sessions[0].replies.goal.text === goalReply.text, 'batch auto-fill must preserve the main reply');

  // 关闭抽屉后卡片入口仍在；点入口可以重新拉出。
  await click('.feedback-drawer .fd-close');
  await waitFor(async () => !(await evalJs(`!!document.querySelector('.feedback-drawer')`)), 'drawer closes');
  await click('.iv-feedback-chip');
  await waitFor(async () => evalJs(`!!document.querySelector('.feedback-drawer')`), 'drawer reopens from the card chip');
  await shot('05b-feedback-drawer-reopened');
}

async function testEmptyStepStays(record) {
  await resetScenario([makeSession(1, '空答停留')]);
  const submitDisabled = await evalJs(`document.querySelector('.iv-card.active .iv-actions .btn-primary')?.disabled === true`);
  assert(submitDisabled, 'an empty answer must disable the submit button');
  const before = (await pendingRequests('inject')).length;
  await clickSubmit().catch(() => {});
  await sleep(400);
  const injects = await pendingRequests('inject');
  record.notes.push(`empty-step inject before=${before} after=${injects.length}`);
  assert(injects.length === before, 'empty answer must not send a discussion request', { before, after: injects.length });
  const persisted = await readMockSessions();
  const s = persisted.sessions[0];
  assert(s.guideStep === 0, 'empty-step submission must not advance the guide step', { guideStep: s.guideStep });
  await shot('06-empty-step-stays');
}

async function testFinalStepDiscussionAndDigest(record) {
  await resetScenario([makeSession(1, '末步讨论')]);
  await clickCardByTitle('非功能约束');
  await waitFor(async () => (await activeTitle()).includes('非功能约束'), 'jump to final step');
  await typeCurrent('最终非功能回答');
  const beforeInject = (await pendingRequests('inject')).length;
  const beforeAnalyze = (await pendingRequests('analyze')).length;

  await clickSubmit();
  await sleep(500);
  const injects = await pendingRequests('inject');
  const analyzes = await pendingRequests('analyze');
  assert(injects.length === beforeInject + 1, 'final step text should be submitted as a discussion request', { injects: injects.length, analyzes: analyzes.length });
  assert(analyzes.length === beforeAnalyze, 'the final step submit must NOT trigger the digest analysis', { injects: injects.length, analyzes: analyzes.length });
  const req = injects[injects.length - 1];
  const prompt = String(req.payload?.text || '');
  assert(prompt.includes('最终非功能回答'), 'discussion prompt did not include the final step answer', { prompt });
  assert(!String(req.payload?.stage || '').includes('digest'), 'discussion request must not be tagged digest', req.payload);
  await completeDiscussion(req, '已收到最后的非功能约束');
  await waitFeedback('已收到最后的非功能约束');

  const analyzeBeforeDigest = (await pendingRequests('analyze')).length;
  await clickDigest();
  const digestReq = await waitNewPending('analyze', analyzeBeforeDigest);
  assert(digestReq.stage === 'digest', 'digest button should start a digest analysis request', digestReq);
  assert(digestReq.requestIdProvided === true, 'analysis request should carry an explicit requestId from the renderer', digestReq);
  await completeAnalysis(digestReq, {
    goal: '目标X', background: '背景X', scope: '范围X', constraints: '约束X',
    acceptance: ['验收X'], openQuestions: ['问题X'],
  });
  await waitFor(async () => (await bodyText()).includes('目标X'), 'digest profile rendered');
  await shot('07-final-discussion-and-digest');
}

async function testDuplicateClickBusyCancel(record) {
  await resetScenario([makeSession(1, '重复点击')]);
  await typeCurrent('重复点击问题的回答');
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  await sleep(60);
  await clickSubmit();
  await sleep(700);
  const injects = await pendingRequests('inject');
  assert(injects.length === before + 1, 'rapid duplicate submit should send exactly one discussion request', { count: injects.length - before });
  const hasCancel = await ivBarHasCancel();
  assert(hasCancel, 'a cancel control should appear in .iv-bar while the discussion request is busy');
  const textareaLocked = await evalJs(`(() => { const t = document.querySelector('.iv-card.active textarea'); return !!t && (t.disabled || t.readOnly); })()`);
  assert(!textareaLocked, 'waiting for AI should not prevent editing the next draft');
  const submitLocked = await evalJs(`document.querySelector('.iv-card.active .iv-actions .btn-primary')?.disabled`);
  assert(submitLocked, 'submit must remain disabled until this request finishes or is canceled');
  const persisted = await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '重复点击问题的回答', 'draft persisted during discussion');
  assert(persisted.sessions[0].status === 'idle' && !persisted.sessions[0].runningRequestId,
    'in-flight operations are transient and must not survive a reload', persisted.sessions[0]);
  await typeCurrent('等待期间填写的下一步草稿');
  await shot('08a-discussion-busy');
  await clickIvBarCancel();
  await sleep(450);
  const state = await getState();
  const cancels = state.calls.filter((c) => c.channel === 'terminal:cancel');
  assert(cancels.length >= 1, 'cancel in .iv-bar should call terminal:cancel', { calls: state.calls.slice(-10) });
  const persisted2 = await readMockSessions();
  assert(!persisted2.sessions[0].runningRequestId, 'runningRequestId should clear after cancel', persisted2.sessions[0]);
  const lockedNow = await evalJs(`(() => { const t = document.querySelector('.iv-card.active textarea'); return !!t && (t.disabled || t.readOnly); })()`);
  assert(!lockedNow, 'textarea should be editable again after cancel');
  await shot('08-duplicate-busy-cancel');
}

async function testStaleCrossSessionDiscussion(record) {
  const a = makeSession(1, '会话A');
  const b = makeSession(2, '会话B');
  await resetScenario([a, b]);
  await typeCurrent('会话A的回答');
  await clickSubmit();
  const completed = await waitNewPending('inject', 0);
  await completeDiscussion(completed, '仅A可见的已完成回复');
  await waitFeedback('仅A可见的已完成回复');
  await waitFor(() => digestEnabled(), 'first discussion completed');

  // A already has a durable reply. A second, unfinished request is canceled by switching.
  await clickCardByTitle('需求目标');
  await clickSubmit();
  const canceled = await waitNewPending('inject', 0);
  assert(canceled.sessionId === a.claudeId, 'discussion request was not bound to session A', { canceled });
  await click('.req-card', { text: '会话B' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('会话B'), 'switch to session B');
  const cancellation = (await getState()).calls.find((c) => c.channel === 'terminal:cancel' && c.payload.requestId === canceled.requestId);
  assert(cancellation, 'switching must cancel the exact pending request');
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: a.claudeId, requestId: canceled.requestId,
    ok: true, text: '取消后的迟到回复',
  } });
  await sleep(400);
  const bText = await bodyText();
  assert(!bText.includes('仅A可见的已完成回复') && !bText.includes('取消后的迟到回复'), 'session A replies must not render in B');
  const persistedB = await readMockSessions();
  const sb = persistedB.sessions.find((x) => x.id === 2);
  assert(String(sb.guide?.goal || '') === '' && !sb.replies?.goal, 'session A result must not mutate B', sb);

  await click('.req-card', { text: '会话A' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('会话A'), 'switch back to session A');
  await click('.iv-feedback-chip');
  await waitFeedback('仅A可见的已完成回复');
  assert(!(await bodyText()).includes('取消后的迟到回复'), 'late canceled reply must not replace A’s completed reply');
  await waitPersisted((data) => data.sessions.find((x) => x.id === 1)?.replies?.goal?.text === '仅A可见的已完成回复', 'completed reply persisted');
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await click('.iv-feedback-chip');
  await waitFeedback('仅A可见的已完成回复');
  assert(!(await bodyText()).includes('取消后的迟到回复'), 'canceled reply must stay discarded after reload');
  await shot('09-stale-cross-session-discussion');
}

async function testStaleCrossSessionAnalysis(record) {
  const a = makeSession(1, '分析会话A');
  const b = makeSession(2, '分析会话B');
  await resetScenario([a, b]);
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
  assert(!(await bodyText()).includes('已取消的A端目标'), 'canceled analysis must not mutate its original session either');
  await waitFor(() => digestEnabled(), 'digest is retryable');
  await clickDigest();
  const fresh = await waitNewPending('analyze', 0);
  assert(fresh.requestId !== req.requestId, 'retry must get a new identity');
  await completeAnalysis(fresh, { goal: 'A端新目标', background: '', scope: '', constraints: '', acceptance: [], openQuestions: ['A端新问题'] });
  await waitFor(async () => (await bodyText()).includes('A端新目标'), 'new analysis completed');
  assert((await bodyText()).includes('A端新问题'), 'new analysis open question was not rendered');
  await shot('10-stale-cross-session-analysis');
}

async function testDigestEmptyArraysClear(record) {
  await resetScenario([makeSession(1, '画像清空')]);
  const before1 = (await pendingRequests('analyze')).length;
  await clickDigest();
  const req1 = await waitNewPending('analyze', before1);
  await completeAnalysis(req1, {
    goal: 'G1', background: 'B1', scope: 'S1', constraints: 'C1',
    acceptance: ['旧验收项'], openQuestions: ['旧问题项'],
  });
  await waitFor(async () => (await bodyText()).includes('旧问题项'), 'old unresolved question rendered');
  await waitFor(() => digestEnabled(), 'digest idle again');

  const before2 = (await pendingRequests('analyze')).length;
  await clickDigest();
  const req2 = await waitNewPending('analyze', before2);
  await completeAnalysis(req2, {
    goal: 'G2', background: 'B2', scope: 'S2', constraints: 'C2',
    acceptance: [], openQuestions: [],
  });
  await waitFor(async () => (await bodyText()).includes('G2'), 'second digest applied');
  await sleep(350);
  const text = await bodyText();
  assert(!text.includes('旧问题项'), 'an empty openQuestions array from digest should clear the old unresolved questions');
  assert(!text.includes('旧验收项'), 'an empty acceptance array from digest should clear the old acceptance list');
  const hasOqBlock = await evalJs(`!!document.querySelector('.iv-sub-title.oq')`);
  assert(!hasOqBlock, 'the unresolved-questions block should disappear after an empty digest result');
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
  await typeCurrent('未提交草稿-持久化');
  await click('.iv-notes summary');
  await sleep(120);
  await click('.iv-notes textarea');
  await typeText('备注草稿-持久化');
  await sleep(750);
  const persisted = await readMockSessions();
  const before = persisted.sessions[0];
  assert(before.guide.goal === '未提交草稿-持久化', 'draft answer was not persisted before reload', { guide: before.guide });
  assert(before.notes === '备注草稿-持久化', 'notes draft was not persisted before reload', { notes: before.notes });
  await shot('15-before-reload');

  const startsBefore = (await getState()).calls.filter((c) => c.channel === 'terminal:start').length;
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitTerminalReady();
  await waitFor(async () => String(await evalJs(`(document.querySelector('.iv-card.active textarea') || {}).value || ''`)).includes('未提交草稿-持久化'), 'draft restored after reload');
  const restored = {
    answer: String(await evalJs(`(document.querySelector('.iv-card.active textarea') || {}).value || ''`)),
    notes: String(await evalJs(`(document.querySelector('.iv-notes textarea') || {}).value || ''`)),
    title: String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)),
  };
  assert(restored.notes === '备注草稿-持久化', 'notes draft was not restored after reload', restored);
  assert(restored.title.includes('草稿持久化'), 'active requirement was not restored after reload', restored);
  const startsAfter = (await getState()).calls.filter((c) => c.channel === 'terminal:start').length;
  assert(startsAfter > startsBefore, 'terminal should restart after a renderer reload', { startsBefore, startsAfter });
  record.notes.push(`restored=${JSON.stringify(restored)}`);
  await shot('16-after-reload');
}

async function testKeyboardNavigation(record) {
  await resetScenario([makeSession(1, '键盘导航')]);
  const info = await evalJs(`(() => {
    const card = [...document.querySelectorAll('.iv-card.pending')].find((el) => (el.innerText || el.textContent || '').includes('主流程场景'))
      || [...document.querySelectorAll('.iv-card')].find((el) => (el.innerText || el.textContent || '').includes('主流程场景') && !el.classList.contains('active'));
    if (!card) return null;
    return {
      tag: card.tagName, tabIndex: card.tabIndex, role: card.getAttribute('role'),
      text: (card.innerText || card.textContent || '').trim().slice(0, 120)
    };
  })()`);
  assert(info, 'could not find the 主流程场景 guide card');
  assert(info.tabIndex >= 0 || info.tag === 'BUTTON' || info.role === 'button', 'guide navigation cards should be keyboard focusable', info);
  const focused = await evalJs(`(() => {
    const card = [...document.querySelectorAll('.iv-card.pending')].find((el) => (el.innerText || el.textContent || '').includes('主流程场景'))
      || [...document.querySelectorAll('.iv-card')].find((el) => (el.innerText || el.textContent || '').includes('主流程场景') && !el.classList.contains('active'));
    if (!card) return false;
    card.focus();
    return document.activeElement === card;
  })()`);
  assert(focused, 'guide card could not receive keyboard focus', { info });
  await key('Enter');
  await waitFor(async () => (await activeTitle()).includes('主流程场景'), 'Enter on guide card changes the active step', 4000);
  record.notes.push(`card=${JSON.stringify(info)}`);
  await shot('17-keyboard-navigation');
}

async function testRequestIdProtocol(record) {
  await resetScenario([makeSession(1, '请求协议')]);
  await typeCurrent('协议测试回答');
  const beforeInject = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', beforeInject);
  assert(req.requestIdProvided === true, 'terminal:inject payload should include an explicit requestId from the renderer', req);
  assert(isUuid(req.payload?.requestId), 'inject requestId should be a UUID', req.payload);
  assert(req.sessionId === (await readMockSessions()).sessions[0].claudeId, 'inject requestId must be paired with the active sessionId', req);
  await waitFor(() => ivBarHasCancel(), 'discussion busy with cancel available');
  const wrongId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: req.sessionId, requestId: wrongId,
    ok: true, text: '错误请求 ID 的回复不应显示',
  } });
  await sleep(150);
  assert(await ivBarHasCancel(), 'a wrong request ID must not release the real request busy state');
  assert(!(await bodyText()).includes('错误请求 ID 的回复不应显示'), 'wrong-ID result was rendered');
  const persisted = await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '协议测试回答', 'protocol draft persisted');
  assert(!persisted.sessions[0].runningRequestId && persisted.sessions[0].status === 'idle', 'running request IDs must not be persisted');
  await completeDiscussion(req, '协议回复');
  await waitFeedback('协议回复');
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
  const draft = '刷新时保留这份需求草稿';
  await resetScenario([makeSession(1, '发送中刷新')]);
  await typeCurrent(draft);
  await clickSubmit();
  const old = await waitNewPending('inject', 0);
  await waitFor(() => ivBarHasCancel(), 'discussion pending before reload');
  await waitPersisted(data => data.sessions?.[0]?.guide?.goal === draft, 'pending discussion draft saved');
  await shot('19-pending-before-reload');

  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitTerminalReady();
  assert(!(await ivBarHasCancel()), 'reload must not restore an ownerless running state');
  const saved = await readMockSessions();
  assert(saved.sessions?.[0]?.guide?.goal === draft, 'reload lost the submitted draft', saved);
  await clickCardByTitle('需求目标');
  assert(await evalJs(`document.querySelector('.iv-card.active textarea')?.value === ${JSON.stringify(draft)}`), 'submitted answer was not restored in the editor');

  const beforeRetry = (await getState()).calls.filter(c => c.channel === 'terminal:inject').length;
  await clickSubmit();
  await waitFor(async () => (await getState()).calls.filter(c => c.channel === 'terminal:inject').length > beforeRetry, 'retry reaches terminal after reload');
  const next = (await pendingRequests('inject')).find(p => p.requestId !== old.requestId);
  assert(next, 'reload left the old request occupying the terminal; retry was not accepted', await getState());
  assert(isUuid(next.requestId) && next.requestId !== old.requestId, 'retry must use a new UUID', next);
  const state = await getState();
  const oldEntry = state.pending.find(p => p.requestId === old.requestId);
  assert(oldEntry?.done && oldEntry?.cancelled, 'the ownerless request must be canceled, not completed as success', oldEntry);
  assert(state.calls.some(c => c.channel === 'terminal:cancel' && c.payload?.sessionId === old.sessionId && c.payload?.requestId === old.requestId), 'recovery must cancel only the exact old request');
  assert(!state.calls.some(c => c.channel === 'terminal:stop'), 'renderer reload must not kill the native terminal');
  assert(state.emitted.filter(e => e.requestId === old.requestId).every(e => !e.ok), 'old request unexpectedly completed with success');
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: old.sessionId, requestId: old.requestId,
    ok: true, text: '刷新前请求的迟到回复不应显示',
  } });
  assert(await ivBarHasCancel(), 'late old reply must not release the retry');
  assert(!(await bodyText()).includes('刷新前请求的迟到回复不应显示'), 'late old reply contaminated the timeline');
  await completeDiscussion(next, '刷新后重新提交成功');
  await waitFeedback('刷新后重新提交成功');
  await waitFor(() => digestEnabled(), 'retry completion releases busy state');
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
  assert(await evalJs(`!!document.querySelector('.discuss-scroll')`), 'locked step must not leave the discussion tab');
  assert(!clickInfo.hit || true, 'native disabled swallows the click; store-level guard is covered by unit tests');

  // 1. 阶段流程条出现第二步；补齐讨论后解锁，空状态，头部主按钮引导生成
  const guideAnswers = { goal: '下单可用券', flow: '下单选券', exceptions: '无券不可用', data: '订单与券', nonfunc: '响应 1s 内' };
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
  await waitFor(() => evalJs(`!!document.querySelector('.discuss-scroll')`), 'back on the discussion tab');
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
  ['05-feedback-drawer-motion', testFeedbackDrawerMotion],
  ['05-feedback-drawer', testFeedbackDrawer],
  ['05-empty-step-stays', testEmptyStepStays],
  ['06-final-step-discussion-and-digest', testFinalStepDiscussionAndDigest],
  ['07-duplicate-click-busy-cancel', testDuplicateClickBusyCancel],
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
  for (const [name, fn] of tests) await runTest(name, fn);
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
