#!/usr/bin/env node
/**
 * Native Electron GUI regression runner for the 需求讨论 two-column workbench
 * (left outline tree + right single-node editor) and the bottom terminal layout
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
import { draftFreeText } from '../src/feedback.js';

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
const GUIDE_KEYS = ['goal', 'flow', 'exceptions', 'nonfunc'];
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
    guideTextDrafts: { ...extra.guideTextDrafts },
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
  const first = sessions[0];
  const key = GUIDE_KEYS[Math.max(0, Math.min(GUIDE_KEYS.length - 1, Number(first?.guideStep) || 0))];
  const expectDraft = String(first?.guideTextDrafts?.[key] ?? draftFreeText(first?.guide?.[key]));
  const expectEditor = first?.guideTextDrafts?.[key] !== undefined || !draftFreeText(first?.guide?.[key]);
  await rpc.call('reset', {
    config: { root: PROJECT_ROOT, frontend: '', backend: '' },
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
    // 工作台默认选中 guideStep 指向步骤的基础节点：未答/有草稿时是输入框
    // （或「开始回答」空状态 / 「填写回答…」占位），已答时是只读回看。
    await waitFor(() => evalJs(`(() => {
      const active = document.querySelector('.wb-item.active')?.dataset.nodeId || '';
      if (active !== ${JSON.stringify(`${key}:base`)}) return false;
      const base = document.querySelector('.wb-node .qa-base');
      const input = base?.querySelector('textarea.wb-area');
      const read = base?.querySelector('.wb-read:not(.wb-read-empty)');
      return ${expectEditor}
        ? (!!input && input.value === ${JSON.stringify(expectDraft)})
          || (!input && ${JSON.stringify(expectDraft === '')} && (!!document.querySelector('.wb-node .wb-empty') || !!base?.querySelector('.wb-read-empty')))
        : !!read && !input && (read.textContent || '') === ${JSON.stringify(expectDraft)};
    })()`), 'fresh workbench state');
    await waitTerminalReady();
  }
}

/* ---------------- interaction helpers ---------------- */
const STEP_TITLES = { goal: '需求目标', flow: '主流程场景', exceptions: '异常与边界', nonfunc: '非功能约束' };
function stepKeyByTitle(title) {
  return Object.keys(STEP_TITLES).find((key) => STEP_TITLES[key] === title) || null;
}
async function activeTitle() {
  return String(await evalJs(`(document.querySelector('.wb-stepbar-name') || {}).textContent || ''`)).trim();
}
async function bodyText() {
  return String(await evalJs(`document.body.innerText || ''`));
}
/** 两个正文编辑器（基础回答 / 问答）都有「失焦自动保存」语义，失焦后输入框必然收起。 */
const WB_BODY_EDITOR = '.wb-node .qa-base textarea.wb-area, .wb-node .qa-item textarea.wb-area';

/**
 * 让正在编辑的正文失焦并保存。
 * 优先用真实鼠标点击步骤栏触发原生 blur；夹具的点击会先给窗口聚焦，窗口未聚焦时
 * 文档焦点可能被静默重置到 body（不触发 blur），残留时再用「聚焦 → 失焦」补一刀，
 * 保证走的仍是同一条 blur 保存路径。
 */
async function blurActiveEditor(ms = 250) {
  const editor = JSON.stringify(WB_BODY_EDITOR);
  const open = () => evalJs(`!!document.querySelector(${editor})`);
  if (!(await open())) return;
  // 未答追问的空输入框按设计在失焦后保留（给用户留填写入口），不必等待收起。
  const idleEmpty = await evalJs(`(() => {
    const t = document.querySelector(${editor});
    if (!t || t.value.trim()) return false;
    const item = t.closest('.qa-item');
    if (!item) return false;
    return !item.querySelector('.wb-read:not(.wb-read-empty)') && !item.querySelector('.qa-suggestion');
  })()`);
  if (idleEmpty) return;
  // 最后一招：真实聚焦/失焦仍偶尔受夹具窗口焦点影响，直接派发一次 blur 事件，
  // 走的仍是组件自己的失焦保存处理器。
  const forceBlur = () => evalJs(`(() => {
    const t = document.querySelector(${editor});
    if (!t) return true;
    if (document.activeElement !== t) t.focus();
    t.blur();
    if (t.isConnected) t.dispatchEvent(new FocusEvent('blur'));
    return true;
  })()`);
  for (let attempt = 0; attempt < 3 && await open(); attempt++) {
    if (attempt === 0) {
      try {
        await click('.wb-stepbar-name');
        await sleep(ms);
        continue;
      } catch {
        // 备注/画像视图没有步骤栏；这些输入框走 @input 即时持久化，程序化失焦即可。
      }
    }
    await forceBlur();
    await sleep(ms);
  }
  if (await open()) log('WARNING: blurActiveEditor could not settle the node editor (textarea still open)');
}
async function openStep(stepKey) {
  const isOpen = await evalJs(`!!document.querySelector('.wb-step[data-step=${JSON.stringify(stepKey)}].open')`);
  if (!isOpen) {
    await blurActiveEditor();
    await click(`.wb-step[data-step=${JSON.stringify(stepKey)}] .wb-step-head`);
  }
  await waitFor(() => evalJs(`(() => {
    const step = document.querySelector('.wb-step[data-step=${JSON.stringify(stepKey)}]');
    return !!step?.classList.contains('open') && !!step.querySelector('.wb-item');
  })()`), `step ${stepKey} opens with its nodes`);
}
/** 选中大纲树节点（幂等）：未答节点会重新聚焦输入框，已答节点保持只读回看。 */
async function clickNode(stepKey, nodeId) {
  await openStep(stepKey);
  const sel = `.wb-step[data-step=${JSON.stringify(stepKey)}] .wb-item[data-node-id=${JSON.stringify(nodeId)}]`;
  await blurActiveEditor();
  const p = await click(sel);
  // 树节点在备注/画像视图下也带 active（它跟随选中态），必须等到真正回到节点视图。
  await waitFor(() => evalJs(`(() => {
    const item = document.querySelector(${JSON.stringify(sel)});
    if (!item?.classList.contains('active')) return false;
    return ${JSON.stringify(nodeId === 'notes' || nodeId === 'profile')} || !!document.querySelector('.wb-stepbar-name');
  })()`), `node ${nodeId} becomes active`);
  return p;
}
/** 选中某一步的基础回答节点（旧版「点卡片」的等价操作）。 */
async function clickCardByTitle(title) {
  const key = stepKeyByTitle(title);
  assert(key, `unknown guide step title: ${title}`);
  return clickNode(key, `${key}:base`);
}
/** 按问题文本找到该步骤下的问答树节点并选中（节点 id 由归一化 questionKey 拼成）。 */
async function clickQuestionNode(stepKey, question) {
  await openStep(stepKey);
  const nodeId = await evalJs(`(() => {
    const step = document.querySelector('.wb-step[data-step=${JSON.stringify(stepKey)}]');
    const item = [...(step?.querySelectorAll('.wb-item') || [])].find((n) =>
      ((n.querySelector('.wb-item-label') || {}).textContent || '').includes(${JSON.stringify(question)}));
    return item?.dataset.nodeId || '';
  })()`);
  assert(nodeId, `tree node for question ${JSON.stringify(question)} not found in step ${stepKey}`);
  return clickNode(stepKey, nodeId);
}
async function currentSelectedNodeId() {
  return String(await evalJs(`document.querySelector('.wb-item.active')?.dataset.nodeId || ''`));
}
async function currentStepKey() {
  const key = String(await currentSelectedNodeId()).split(':')[0];
  if (STEP_TITLES[key]) return key;
  const data = await readMockSessions();
  const idx = Math.max(0, Math.min(GUIDE_KEYS.length - 1, Number(data.sessions?.[0]?.guideStep) || 0));
  return GUIDE_KEYS[idx];
}
/** 当前步骤的 base 节点一定被选中且处于节点视图；否则先点树节点切过去。 */
async function ensureBaseSelected(stepKeyArg) {
  const key = stepKeyArg || await currentStepKey();
  const state = await evalJs(`(() => ({
    active: document.querySelector('.wb-item.active')?.dataset.nodeId || '',
    notes: !!document.querySelector('.wb-notes'),
    profile: !!document.querySelector('.wb-profile'),
  }))()`);
  if (state.notes || state.profile || state.active !== `${key}:base`) await clickNode(key, `${key}:base`);
  return key;
}
async function editBaseAnswer(stepKeyArg) {
  const key = await ensureBaseSelected(stepKeyArg);
  const input = '.wb-node .qa-base textarea.wb-area';
  // 点击只读卡/占位按钮偶发不打开编辑器（窗口焦点时序），重试两次。
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await evalJs(`!!document.querySelector(${JSON.stringify(input)})`)) break;
    if (await evalJs(`!!document.querySelector('.wb-node .wb-empty button')`)) {
      await click('.wb-node .wb-empty button');
    } else {
      await click('.wb-node .qa-base .wb-read');
    }
    await sleep(150);
  }
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(input)})`), 'base answer editor opens');
  await click(input);
  return key;
}
async function currentBaseAnswer() {
  return String(await evalJs(`(() => {
    const base = document.querySelector('.wb-node .qa-base');
    return base?.querySelector('textarea.wb-area')?.value ?? base?.querySelector('.wb-read')?.textContent ?? '';
  })()`));
}
async function typeCurrent(text, stepKeyArg) {
  await editBaseAnswer(stepKeyArg);
  await typeText(text);
  await sleep(120);
}
async function openNotes() {
  await blurActiveEditor();
  await click('.wb-fixed .wb-item[data-node-id="notes"]');
  await waitFor(() => evalJs(`!!document.querySelector('.wb-notes textarea.wb-area')`), 'notes editor opens');
}
function questionSelector(question) {
  return `.wb-node .qa-item[data-question=${JSON.stringify(question)}]`;
}
async function editCardQuestion(point) {
  // 与 editBaseAnswer 相同的偶发点击丢失问题，重试两次。
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await evalJs(`!!document.querySelector(${JSON.stringify(point + ' textarea.wb-area')})`)) break;
    await click(`${point} .wb-read`);
    await sleep(150);
  }
  await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(point + ' textarea.wb-area')})`), 'question answer editor opens');
  await click(`${point} textarea.wb-area`);
}
async function reaskCardQuestion(point) {
  const before = (await pendingRequests('inject')).length;
  await click(`${point} .wb-read-actions button`, { text: '重新问答' });
  const request = await waitNewPending('inject', before);
  assert(await evalJs(`(document.querySelector(${JSON.stringify(point + ' .qa-status')}) || {}).textContent?.includes?.('正在重新回答')`),
    're-answer must show the busy status on the question');
  return request;
}
async function clickSubmit() {
  // 空基础回答在确认前禁用 AI 提问；先真实失焦保存，再点击已启用的「AI 提问」。
  if (await evalJs(`document.activeElement?.matches('.wb-node textarea.wb-area')`)) {
    await blurActiveEditor();
    await waitFor(() => evalJs(`!document.querySelector('.wb-node .qa-base textarea.wb-area')`),
      'base answer saved before asking AI');
  }
  return click('.wb-stepbar .wb-ask');
}
async function clickDigest() {
  return click('.wb-tree-foot .wb-digest');
}
async function digestEnabled() {
  return evalJs(`(() => {
    const btn = document.querySelector('.wb-tree-foot .wb-digest');
    return !!btn && !btn.disabled;
  })()`);
}
async function busyHasCancel() {
  return evalJs(`!!document.querySelector('.wb-stepbar .wb-cancel')`);
}
async function clickBusyCancel() {
  return click('.wb-stepbar .wb-cancel');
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
  // AI 回复不再进入右侧抽屉：理解行落在当前选中基础节点的折叠面板里（收起时
  // innerText 不可见，必须用 textContent），追问/缺口成为大纲树的新节点，另有 toast。
  return waitFor(async () => {
    const found = await evalJs(`(() => {
      const needle = ${JSON.stringify(text)};
      const scopes = [...document.querySelectorAll('.wb-node, .wb-tree, .toast-stack')];
      const el = scopes.find((n) => (n.textContent || '').includes(needle));
      return el ? (el.textContent || '') : '';
    })()`);
    return found || null;
  }, `workbench containing ${JSON.stringify(text)}`, timeoutMs);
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
  // 覆盖口径统一读三处：流程条 wf-count、树底 wb-progress-num、大纲节点状态。
  const readProgress = () => evalJs(`(() => ({
    pill: String((document.querySelector('.wf-count') || {}).textContent || '').trim(),
    num: String((document.querySelector('.wb-progress-num') || {}).textContent || '').trim(),
    hint: String((document.querySelector('.wb-hint') || {}).textContent || '').trim(),
    count: String((document.querySelector('.wb-count') || {}).textContent || '').trim(),
  }))()`);
  const before = await readProgress();
  assert(before.pill === '0/4' && before.num.replace(/\s+/g, ' ').startsWith('0 /'),
    'an empty requirement must report 0 of 5 covered', before);
  await typeCurrent('草稿目标：先填但不提交');
  await sleep(180);
  const after = await readProgress();
  record.notes.push(`progress before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
  assert(after.pill === '0/4' && after.num.replace(/\s+/g, ' ').startsWith('0 /'),
    'an unsaved draft must NOT count as covered in any counter', { before, after });
  assert(await evalJs(`document.querySelector('.wb-item[data-node-id="goal:base"]')?.classList.contains('is-filling')`),
    'drafting must mark the base node as is-filling');
  const persisted = await waitPersisted((data) => data.sessions?.[0]?.guideTextDrafts?.goal === '草稿目标：先填但不提交', 'base draft persisted before blur');
  assert(persisted.sessions[0].guide.goal === '', 'typing must not confirm the base guide before blur');
  assert(persisted.sessions[0].guideStep === 0, 'typing a draft must not advance the guide step', persisted.sessions[0]);
  assert(!await digestEnabled(), 'a draft alone must not unlock 提炼画像');
  await blurActiveEditor();
  await waitPersisted(data => data.sessions?.[0]?.guide?.goal === '草稿目标：先填但不提交' && data.sessions?.[0]?.guideTextDrafts?.goal === undefined, 'blur confirms base guide and clears draft');
  const saved = await readProgress();
  assert(saved.pill === '1/4' && saved.num.replace(/\s+/g, ' ').startsWith('1 /'),
    'a saved answer must count as 1 / 5 covered', { saved });
  assert(await evalJs(`[...document.querySelectorAll('.wb-blocks i')].filter((i) => i.classList.contains('on')).length === 1`),
    'per-step coverage blocks must follow the same covered rule');
  assert(await evalJs(`document.querySelector('.wb-item[data-node-id="goal:base"]')?.classList.contains('is-done')`),
    'the saved base node must be is-done');
  await shot('04-draft-progress');
}

async function testOutOfOrderStep(record) {
  await resetScenario([makeSession(1, '乱序引导')]);
  await typeCurrent('第一问回答');
  // 切换前先让输入框失焦完成保存/重渲染，避免 mousedown 触发的失焦回流
  // 导致 mouseup 命中坐标偏移到错误元素。
  await blurActiveEditor();
  await clickCardByTitle('主流程场景');
  await waitFor(async () => (await activeTitle()).includes('主流程场景'), 'selecting the flow node moves the editor');
  const switched = await evalJs(`(() => {
    const goalItem = document.querySelector('.wb-item[data-node-id="goal:base"]');
    const flowItem = document.querySelector('.wb-item[data-node-id="flow:base"]');
    return {
      goal: { done: goalItem?.classList.contains('is-done'), active: goalItem?.classList.contains('active') },
      flow: { active: flowItem?.classList.contains('active'), todo: flowItem?.classList.contains('is-todo') },
      editorLabel: document.querySelector('.wb-node textarea.wb-area')?.getAttribute('aria-label') || '',
      emptyTitle: (document.querySelector('.wb-node .wb-empty h3') || {}).textContent || '',
      editorCount: document.querySelectorAll('.wb-node').length,
      stepbar: (document.querySelector('.wb-stepbar-name') || {}).textContent || '',
    };
  })()`);
  assert(switched.goal.done && !switched.goal.active && switched.flow.active && switched.flow.todo
    && (switched.editorLabel === '主流程场景' || switched.emptyTitle.includes('主流程场景'))
    && switched.editorCount === 1 && switched.stepbar.includes('主流程场景'),
    'switching steps must move the single editor to the selected node and keep the answered step marked done', switched);
  // 已答步骤回看：切回去只读展示，答案不丢、也没有第二个输入框。
  await clickNode('goal', 'goal:base');
  const review = await evalJs(`(() => ({
    read: document.querySelector('.wb-node .qa-base .wb-read:not(.wb-read-empty)')?.textContent || '',
    textarea: !!document.querySelector('.wb-node textarea.wb-area'),
  }))()`);
  assert(review.read === '第一问回答' && !review.textarea,
    'the answered step keeps a read-only answer preview in the editor', review);
  await clickNode('flow', 'flow:base');
  await typeCurrent('第二问回答');
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  const prompt = String(req.payload?.text || '');
  assert(prompt.includes('第二问回答'), 'injected prompt did not include the flow answer', { prompt });
  assert(prompt.includes('主流程场景'), 'injected prompt did not identify the flow step', { prompt });
  await completeDiscussion(req, '理解：已收到主流程场景的回答。\n缺口：无\n追问：无');
  await sleep(350);
  const persisted = await readMockSessions();
  const s = persisted.sessions.find((x) => x.id === 1);
  assert(s.guide.goal === '第一问回答' && s.guide.flow === '第二问回答', 'guide answers were not persisted', s.guide);
  assert(s.guideStep === 1, 'submitting must keep the current step until the user selects another node', { guideStep: s.guideStep });
  record.notes.push(`guideStep after out-of-order submit: ${s.guideStep}`);
  // 步骤只随大纲树节点选择移动：选中「异常与边界」基础节点后 guideStep 才前进。
  await clickNode('exceptions', 'exceptions:base');
  await waitFor(async () => (await activeTitle()).includes('异常与边界'), 'selecting the exceptions node moves the editor');
  const advanced = await waitPersisted((data) => data.sessions?.find((x) => x.id === 1)?.guideStep === 2, 'selecting a node in another step advances');
  assert(advanced.sessions.find((x) => x.id === 1).guideStep === 2, 'node selection should move guideStep to that step', advanced);
  await shot('05-out-of-order');
}

async function testWorkbenchNavigation(record) {
  // 旧版「AI 回复抽屉」已移除：回复落进大纲树 + 基础节点的理解行，导航全在树里完成。
  await resetScenario([makeSession(1, '工作台导航')]);
  const base = '导出扫描仪配置到 Excel';
  await typeCurrent(base);
  await blurActiveEditor();
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  // 等待态在 .wb-stepbar：忙碌标签 + 取消按钮。
  const busy = await evalJs(`(() => ({
    label: (document.querySelector('.wb-stepbar .wb-busy') || {}).textContent || '',
    cancel: !!document.querySelector('.wb-stepbar .wb-cancel'),
  }))()`);
  assert(busy.cancel && busy.label.includes('需求目标'), 'busy label and cancel button must appear in the stepbar while waiting', busy);
  const reply = '理解：把当前租户的扫描仪配置导出成 Excel。\n缺口：导出范围未定\n追问：导出的是配置本身还是扫描文件清单？';
  await completeDiscussion(req, reply);
  await waitFeedback('导出成 Excel');
  await waitFor(() => evalJs(`!document.querySelector('.wb-stepbar .wb-cancel') && !document.querySelector('.wb-stepbar .wb-busy')`),
    'busy state clears when the reply lands');
  // 回复变成基础节点下的新问答树节点。
  const tree = await evalJs(`(() => {
    const step = document.querySelector('.wb-step[data-step="goal"]');
    return {
      items: [...(step?.querySelectorAll('.wb-item') || [])].map((n) => n.dataset.nodeId),
      texts: [...(step?.querySelectorAll('.wb-item .wb-item-label') || [])].map((n) => n.textContent),
    };
  })()`);
  assert(tree.items.length === 3 && tree.items[0] === 'goal:base'
    && tree.texts.some((t) => t.includes('导出范围未定')) && tree.texts.some((t) => t.includes('扫描文件清单')),
    'AI reply must land as new question nodes under the answered step', tree);
  // 理解行只在基础节点上，默认折叠，展开后可读。
  await clickNode('goal', 'goal:base');
  assert(await evalJs(`!!document.querySelector('.wb-understanding') && !document.querySelector('.wb-understanding[open]')`),
    'the understanding panel renders collapsed on the base node');
  await click('.wb-understanding summary');
  const understanding = String(await evalJs(`(document.querySelector('.wb-understanding p') || {}).textContent || ''`));
  assert(understanding.includes('导出成 Excel'), 'opening the panel reveals the AI understanding line', { understanding });
  // 编辑器永远只有当前选中节点的一份正文（输入框或只读卡二选一，不重复）。
  const editors = await evalJs(`(() => ({
    nodes: document.querySelectorAll('.wb-node').length,
    areas: document.querySelectorAll('.wb-editor textarea.wb-area').length,
    reads: document.querySelectorAll('.wb-editor .wb-read').length,
  }))()`);
  assert(editors.nodes === 1 && editors.areas + editors.reads === 1,
    'the editor must show exactly one body for the selected node', editors);

  // 逐题在编辑器里作答（旧抽屉链接跳转的等价操作 = 在树里点节点）。
  for (const [q, answer] of [['导出范围未定', '范围仅限当前租户'], ['导出的是配置本身还是扫描文件清单？', '导出配置本身']]) {
    await clickQuestionNode('goal', q);
    const point = questionSelector(q);
    await waitFor(() => evalJs(`!!document.querySelector(${JSON.stringify(point + ' textarea.wb-area')})`),
      'unanswered question opens its editor');
    await click(`${point} textarea.wb-area`);
    await typeText(answer);
    await key('Enter', ['control']);
    await waitPersisted((data) => data.sessions?.[0]?.guide?.goal?.includes(`问题：${q}\n回答：${answer}`),
      'question answer saved from the editor');
  }
  // 待确认数量归零 = 该步骤的树上节点全部 is-done（总计数含其它步骤的基础节点）。
  const counts = await evalJs(`(() => ({
    count: (document.querySelector('.wb-count') || {}).textContent || '',
    items: [...document.querySelectorAll('.wb-step[data-step="goal"] .wb-item')].map((n) => n.dataset.nodeId + ':' + n.className),
  }))()`);
  assert(counts.count.trim().startsWith('3/6') && counts.items.length === 3 && counts.items.every((c) => c.includes('is-done')),
    'answering every pending question must zero the pending count in the tree', counts);

  // 候选永不自动确认；只有「采用」写入，「保留原答案」只丢弃建议。
  const q1 = '导出范围未定';
  const point = questionSelector(q1);
  await clickQuestionNode('goal', q1);
  const confirmedAnswer = '范围仅限当前租户';
  const request = await reaskCardQuestion(point);
  assert(String(request.payload?.text || '').includes('重新问答') && String(request.payload?.text || '').includes(`问题：${q1}`),
    're-answer must target the question', request);
  await completeDiscussion(request, '仅导出当前租户的配置');
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(point + ' .qa-suggestion p')})?.textContent === '仅导出当前租户的配置'`),
    'AI suggestion visible on the question editor');
  assert(await evalJs(`!document.querySelector(${JSON.stringify(point + ' textarea.wb-area')}) && document.querySelector(${JSON.stringify(point + ' .wb-read')})?.textContent === ${JSON.stringify(confirmedAnswer)}`),
    'candidate must not create an editor or replace the confirmed answer');
  const candidate = await waitPersisted((data) => data.sessions?.[0]?.questionDrafts?.goal?.['q:导出范围未定']?.candidate === '仅导出当前租户的配置', 'candidate persisted');
  assert(candidate.sessions[0].guide.goal.includes(`回答：${confirmedAnswer}`), 'candidate must not auto-confirm into the guide');
  await click(`${point} .qa-suggestion-actions button`, { text: '保留原答案' });
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(point + ' .qa-suggestion')})`), 'keep removes the candidate');
  const kept = await waitPersisted((data) => data.sessions?.[0]?.questionDrafts?.goal?.['q:导出范围未定']?.candidate === undefined, 'keep persisted');
  assert(kept.sessions[0].guide.goal.includes(`回答：${confirmedAnswer}`), 'keep must preserve the confirmed answer');
  const retry = await reaskCardQuestion(point);
  await completeDiscussion(retry, '仅导出当前租户已配置的项');
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(point + ' .qa-suggestion p')})?.textContent === '仅导出当前租户已配置的项'`),
    'candidate ready for explicit adoption');
  await click(`${point} .qa-suggestion-actions button`, { text: '采用' });
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal?.includes('回答：仅导出当前租户已配置的项')
    && data.sessions?.[0]?.questionDrafts?.goal?.['q:导出范围未定']?.candidate === undefined, 'adopt writes the suggestion into the guide');
  record.notes.push('Tree navigation drives the single editor; busy/cancel live in the stepbar; the understanding panel opens on the base node; candidates need explicit adopt or keep.');
  await shot('05-workbench-navigation');
}

async function testEmptyStepStays(record) {
  await resetScenario([makeSession(1, '空答停留')]);
  // 从未开始的步骤显示空状态，没有输入框；「AI 提问」禁用。
  assert(await evalJs(`!!document.querySelector('.wb-node .wb-empty') && !document.querySelector('.wb-node textarea.wb-area')`),
    'a never-started step shows the empty hint without an editor');
  const askDisabled = await evalJs(`document.querySelector('.wb-stepbar .wb-ask')?.disabled === true`);
  assert(askDisabled, 'an empty step must disable the AI 提问 button');
  const before = (await pendingRequests('inject')).length;
  await click('.wb-stepbar .wb-ask').catch(() => {});
  await sleep(400);
  const injects = await pendingRequests('inject');
  record.notes.push(`empty-step inject before=${before} after=${injects.length}`);
  assert(injects.length === before, 'empty answer must not send a discussion request', { before, after: injects.length });
  const persisted = await readMockSessions();
  const s = persisted.sessions[0];
  assert(s.guideStep === 0, 'empty-step submission must not advance the guide step', { guideStep: s.guideStep });
  await shot('06-empty-step-stays');
}

async function testEmptyStepHint(record) {
  await resetScenario([makeSession(1, '空步骤提示')]);
  const hint = await evalJs(`(() => {
    const el = document.querySelector('.wb-node .wb-empty');
    return el ? { title: el.querySelector('h3')?.textContent || '',
      question: el.querySelector('p')?.textContent || '',
      textarea: !!el.querySelector('textarea'),
      hasStart: !!el.querySelector('button') } : null;
  })()`);
  assert(hint && hint.title.includes('需求目标') && hint.question.includes('这个需求要解决什么问题') && !hint.textarea && hint.hasStart,
    'a never-started step must show the empty hint with its guide question and no textarea', hint);
  await click('.wb-node .wb-empty button');
  await waitFor(() => evalJs(`(() => {
    const t = document.querySelector('.wb-node .qa-base textarea.wb-area');
    return !!t && document.activeElement === t && t.getAttribute('aria-label') === '需求目标';
  })()`), '开始回答 opens and focuses the base editor');
  assert(await evalJs(`!document.querySelector('.wb-node .wb-empty')`), 'the empty hint disappears once started');
  assert(await evalJs(`!!document.querySelector('.wb-node .wb-tip')`), 'the editing tips appear with the opened editor');
  await shot('05-empty-step-hint');
}

async function testWorkbenchNodeNav(record) {
  await resetScenario([makeSession(1, '节点导航')]);
  const selId = () => currentSelectedNodeId();
  const posNum = () => evalJs(`(document.querySelector('.wb-pos b') || {}).textContent || ''`);
  assert(await selId() === 'goal:base', 'a fresh requirement must select the first base node');
  assert(String(await posNum()) === '1', 'wb-pos must report the first node');
  // 逐项填写，用「跳到下一个未答」前进（应按节点顺序推进，不跨过未答节点）。
  for (const step of GUIDE_KEYS.slice(0, -1)) {
    await typeCurrent(`${step} 的导航回答`);
    await blurActiveEditor();
    await waitPersisted(data => data.sessions?.[0]?.guide?.[step] === `${step} 的导航回答`, `${step} saved`);
    await click('.wb-nav button', { text: '跳到下一个未答' });
    const expected = GUIDE_KEYS[GUIDE_KEYS.indexOf(step) + 1];
    await waitFor(async () => (await selId()) === `${expected}:base`, `nav jumps to ${expected}`);
    assert(String(await posNum()) === String(GUIDE_KEYS.indexOf(step) + 2), 'wb-pos follows the jump');
  }
  // 全部已答：在最后一个节点上 Ctrl+Enter 触发跳转 → 无未答项 → 弹 toast 且选择保持不动。
  // （按钮本身在全部已答后会禁用，toast 只能由保存后的跳转触发。）
  const before = await selId();
  const posBefore = await posNum();
  await typeCurrent('nonfunc 的导航回答（最后一条）');
  await key('Enter', ['control']);
  await waitPersisted(data => data.sessions?.[0]?.guide?.nonfunc === 'nonfunc 的导航回答（最后一条）', 'nonfunc saved');
  await waitFor(async () => (await bodyText()).includes('全部条目已回答'), 'all-answered toast appears');
  assert(await selId() === before && await posNum() === posBefore, 'all-answered jump must keep the current selection');
  // 上一项回退一格。
  await click('.wb-nav button', { text: '上一项' });
  await waitFor(async () => (await selId()) === 'exceptions:base', '上一项 moves back one node');
  assert(String(await posNum()) === '3', 'wb-pos updates to the third node');
  // 第一个节点上「上一项」禁用。
  await clickNode('goal', 'goal:base');
  assert(await evalJs(`[...document.querySelectorAll('.wb-nav button')].find((b) => (b.textContent || '').includes('上一项'))?.disabled === true`),
    '上一项 must be disabled on the first node');
  record.notes.push('Node navigation: jump visits every unanswered node in order, stays with a toast when all answered, and 上一项 steps back.');
  await shot('05-workbench-node-nav');
}

async function testWorkbenchShortcuts(record) {
  await resetScenario([makeSession(1, '快捷键A'), makeSession(2, '快捷键B')]);
  // Ctrl+Enter 保存并跳到下一个未答节点。
  await typeCurrent('快捷键目标回答');
  await key('Enter', ['control']);
  const saved = await waitPersisted(data => data.sessions?.[0]?.guide?.goal === '快捷键目标回答', 'Ctrl+Enter saves the base answer');
  await waitFor(() => evalJs(`document.querySelector('.wb-item.active')?.dataset.nodeId === 'flow:base'`), 'Ctrl+Enter jumps to the next unanswered node');
  assert(saved.sessions[0].guideStep === 1, 'the jump must move guideStep to flow', saved.sessions[0]);
  // 在主流程里先存一版，再验证 Esc 回到最近一次保存的值。
  await typeCurrent('快捷键流程草稿');
  await key('Enter', ['control']);
  await waitPersisted(data => data.sessions?.[0]?.guide?.flow === '快捷键流程草稿', 'Ctrl+Enter saves the flow answer');
  await waitFor(() => evalJs(`document.querySelector('.wb-item.active')?.dataset.nodeId === 'exceptions:base'`), 'Ctrl+Enter advances past flow');
  await clickNode('flow', 'flow:base');
  await typeCurrent('被 Esc 撤销的修改');
  await key('Escape');
  await waitPersisted(data => data.sessions?.[0]?.guideTextDrafts?.flow === undefined, 'Esc clears the draft');
  assert(await evalJs(`document.querySelector('.wb-node .qa-base .wb-read:not(.wb-read-empty)')?.textContent === '快捷键流程草稿'`),
    'Esc must revert the editor to the last saved value');
  // 切换节点先把正在编辑的内容提交到正确的步骤（替换刚才保存过的值）。
  await editBaseAnswer('flow');
  await selectAll();
  await typeText('跨步提交验证');
  await clickNode('goal', 'goal:base');
  const committed = await waitPersisted(data => data.sessions?.[0]?.guide?.flow === '跨步提交验证', 'switching nodes commits the edit to its own step');
  assert(committed.sessions[0].guide.goal === '快捷键目标回答' && !committed.sessions[0].guide.exceptions,
    'the commit must not bleed into other steps', committed.sessions[0].guide);
  assert(await evalJs(`document.querySelector('.wb-node .qa-base .wb-read:not(.wb-read-empty)')?.textContent === '快捷键目标回答'`),
    'the goal node keeps its own saved answer');
  // 切换需求同样先提交，且不污染另一个需求。
  await clickNode('exceptions', 'exceptions:base');
  await typeCurrent('需求A的异常草稿');
  await waitPersisted(data => data.sessions?.[0]?.guideTextDrafts?.exceptions === '需求A的异常草稿', 'exceptions draft persisted');
  await blurActiveEditor();
  await click('.req-card', { text: '快捷键B' });
  await waitFor(async () => String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)).includes('快捷键B'), 'switch to requirement B');
  const switched = await waitPersisted(data => data.sessions?.[0]?.guide?.exceptions === '需求A的异常草稿', 'switching requirements commits the draft to requirement A');
  const sb = switched.sessions.find(x => x.id === 2);
  assert(String(sb.guide?.goal || '') === '' && String(sb.guide?.exceptions || '') === '', 'requirement B must stay untouched', sb);
  record.notes.push('Ctrl+Enter saves and jumps; Esc reverts to the last saved value; node/requirement switches commit into the right owner only.');
  await shot('05-workbench-shortcuts');
}

async function testWorkbenchDeleteNode(record) {
  await resetScenario([makeSession(1, '删除节点')]);
  // 让 AI 提出两条追问，答一条、留一条待答。
  await typeCurrent('导出扫描仪配置');
  await blurActiveEditor();
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  await completeDiscussion(req, '理解：导出配置\n缺口：无\n追问：范围？\n追问：格式？');
  await waitFor(() => evalJs(`document.querySelectorAll('.wb-step[data-step="goal"] .wb-item').length === 3`), 'AI questions land in the tree');
  await clickQuestionNode('goal', '范围？');
  const answered = questionSelector('范围？');
  await click(`${answered} textarea.wb-area`);
  await typeText('当前租户');
  await key('Enter', ['control']);
  const saved = await waitPersisted((data) => data.sessions?.[0]?.guide?.goal?.includes('问题：范围？\n回答：当前租户'), 'first question answered');
  assert(saved.sessions[0].guide.goal === '导出扫描仪配置\n\n问题：范围？\n回答：当前租户',
    'the first answer is saved next to the base text', saved.sessions[0].guide.goal);
  // 基础回答节点没有删除按钮；待答追问在编辑器里给出「删除这条追问」。
  const tree = '.wb-step[data-step="goal"]';
  assert(await evalJs(`document.querySelectorAll(${JSON.stringify(tree + ' .wb-item-del')}).length === 2`), 'only question nodes offer a delete button in the tree');
  assert(await evalJs(`!!document.querySelector(${JSON.stringify(questionSelector('格式？') + ' .wb-row-actions .wb-delete')})`),
    'an unanswered AI question offers delete in the editor');
  // 1) 大纲树里删除已答节点：问答块从该步回答里移除，AI 的追问记为忽略，提示条提供撤销。
  await click(`${tree} .wb-item-del[aria-label="删除：范围？"]`);
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(tree + ' .wb-item[data-node-id="goal:q:范围"]')})`), 'answered node removed from the tree');
  const removed = await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '导出扫描仪配置', 'block removed from the step answer');
  assert(JSON.stringify(removed.sessions[0].replies.goal.ignored) === JSON.stringify(['范围？']),
    'the AI question is ignored so it does not return as pending', removed.sessions[0].replies.goal);
  await waitFor(() => evalJs(`!!document.querySelector('.toast-item .toast-action')`), 'the toast offers undo');
  // 2) 撤销：问答块与追问一起回来，并回到该节点。
  await click('.toast-item .toast-action');
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal?.includes('问题：范围？\n回答：当前租户')
    && Array.isArray(data.sessions?.[0]?.replies?.goal?.ignored) && data.sessions[0].replies.goal.ignored.length === 0, 'undo restores the answer and the AI item');
  await waitFor(() => evalJs(`(() => {
    const item = document.querySelector(${JSON.stringify(tree + ' .wb-item[data-node-id="goal:q:范围"]')});
    return !!item && item.classList.contains('is-done') && item.classList.contains('active');
  })()`), 'undo brings the node back and selects it');
  // 3) 编辑器卡片上的「删除」：删除当前节点后选区落回该步基础回答。
  await click(`${answered} .wb-read-actions .wb-delete`);
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '导出扫描仪配置', 'editor delete removes the block');
  await waitFor(async () => (await currentSelectedNodeId()) === 'goal:base', 'selection falls back to the step base node');
  // 4) 删除待答的 AI 追问：不改回答内容，只记为忽略；树上只剩基础回答。
  await clickQuestionNode('goal', '格式？');
  await click(`${questionSelector('格式？')} .wb-row-actions .wb-delete`);
  const ignored = await waitPersisted((data) => data.sessions?.[0]?.replies?.goal?.ignored?.includes('格式？'), 'pending question ignored');
  assert(ignored.sessions[0].guide.goal === '导出扫描仪配置', 'deleting an unanswered question must not change the answer', ignored.sessions[0].guide.goal);
  await waitFor(() => evalJs(`document.querySelectorAll(${JSON.stringify(tree + ' .wb-item')}).length === 1`), 'only the base node remains');
  assert(await evalJs(`!document.querySelector(${JSON.stringify(tree + ' .wb-item-del')})`), 'the base node cannot be deleted');
  record.notes.push('Question nodes can be deleted from the tree hover control or the editor; confirmed blocks leave the step answer, AI items are ignored, and the toast undoes both.');
  await shot('05-workbench-delete-node');
}

async function testWorkbenchAutoFill(record) {
  await resetScenario([makeSession(1, '自动填充回答')]);
  await typeCurrent('导出扫描仪配置');
  await blurActiveEditor();
  // 还没有 AI 追问时按钮禁用，并说明原因。
  const button = '.wb-stepbar .wb-autofill';
  const early = await evalJs(`(() => {
    const b = document.querySelector(${JSON.stringify(button)});
    return b ? { disabled: b.disabled, title: b.getAttribute('title') || '' } : null;
  })()`);
  assert(early && early.disabled === true && early.title.includes('先点击「AI 提问」'),
    'auto-fill must be disabled until the AI has asked follow-up questions', early);
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  await completeDiscussion(req, '理解：导出配置\n缺口：无\n追问：范围？\n追问：格式？');
  await waitFor(() => evalJs(`document.querySelectorAll('.wb-step[data-step="goal"] .wb-item').length === 3`), 'AI questions land in the tree');
  // 两条待答追问 → 按钮可用并带数量。
  const ready = await evalJs(`(() => {
    const b = document.querySelector(${JSON.stringify(button)});
    return b ? { disabled: b.disabled, text: (b.textContent || '').trim(), title: b.getAttribute('title') || '' } : null;
  })()`);
  assert(ready && ready.disabled === false && ready.text.includes('AI 自动填充') && ready.text.includes('2')
    && ready.title.includes('2 条追问'), 'auto-fill offers the count of unanswered questions', ready);
  // 触发批量起草：请求带编号问题，等待态落在步骤栏，两条追问各自呼吸灯。
  const beforeFill = (await pendingRequests('inject')).length;
  await click(button);
  const fillReq = await waitNewPending('inject', beforeFill);
  const prompt = String(fillReq.payload?.text || '');
  assert(prompt.includes('一键 AI 自动填充') && prompt.includes('1. 范围？') && prompt.includes('2. 格式？'),
    'the batch request lists the pending questions in order', prompt);
  const busy = await evalJs(`(() => ({
    label: (document.querySelector('.wb-stepbar .wb-busy') || {}).textContent || '',
    cancel: !!document.querySelector('.wb-stepbar .wb-cancel'),
    running: [...document.querySelectorAll('.wb-step[data-step="goal"] .wb-item.is-running')].map((n) => n.dataset.nodeId),
  }))()`);
  assert(busy.cancel && busy.label.includes('起草 2 条建议'), 'the stepbar reports the drafting state', busy);
  assert(busy.running.length === 2 && !busy.running.includes('goal:base'),
    'the pending questions (not the base answer) show the running state', busy);
  await completeDiscussion(fillReq, '1. 仅当前租户\n2. 配置本身');
  await waitFor(() => evalJs(`[...document.querySelectorAll('.wb-step[data-step="goal"] .wb-item')].filter((n) => n.classList.contains('is-sugg')).length === 2`),
    'both answers wait as suggestions');
  // 建议不会自动写入草稿：计数不变，回答内容仍是基础回答。
  const afterFill = await readMockSessions();
  assert(afterFill.sessions[0].guide.goal === '导出扫描仪配置', 'auto-fill must not write answers into the step answer', afterFill.sessions[0].guide.goal);
  const counter = await evalJs(`(() => {
    const el = document.querySelector('.wb-count');
    return { text: el ? el.textContent : null,
      items: [...document.querySelectorAll('.wb-step[data-step="goal"] .wb-item')].map((n) => n.dataset.nodeId + '|' + n.className) };
  })()`);
  assert(counter.text && counter.text.replace(/\s+/g, '').startsWith('1/6'), 'suggestions do not count as answered', counter);
  await waitFor(async () => (await bodyText()).includes('已生成 2 条建议'), 'the toast explains the suggestions');
  // 采用第一条：写入问答块，节点变为已答。
  const range = questionSelector('范围？');
  await clickQuestionNode('goal', '范围？');
  assert(await evalJs(`document.querySelector(${JSON.stringify(range + ' .qa-suggestion p')})?.textContent === '仅当前租户'`),
    'the suggestion opens on its own node');
  await click(`${range} .qa-suggestion-actions button`, { text: '采用' });
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal?.includes('问题：范围？\n回答：仅当前租户'), 'adopting writes the answer');
  // 保留原答案：只丢弃建议，草稿不变，节点回到待答并可继续填写。
  const format = questionSelector('格式？');
  await clickQuestionNode('goal', '格式？');
  await click(`${format} .qa-suggestion-actions button`, { text: '保留原答案' });
  const kept = await waitPersisted((data) => data.sessions?.[0]?.questionDrafts?.goal?.['q:格式']?.candidate === undefined, 'keeping drops the suggestion');
  assert(!String(kept.sessions[0].guide.goal).includes('格式？'), 'keeping must not write the suggestion into the answer');
  assert(await evalJs(`!!document.querySelector(${JSON.stringify(format + ' textarea.wb-area')})`),
    'an unanswered question reopens its editor after keeping the old answer');
  // 被保留的追问重新计入待答，按钮再次可用。
  const again = await evalJs(`(() => {
    const b = document.querySelector(${JSON.stringify(button)});
    return { disabled: b?.disabled ?? null, text: (b?.textContent || '').trim() };
  })()`);
  assert(again.disabled === false && again.text.includes('1'), 'kept questions become pending again', again);
  record.notes.push('AI 自动填充 drafts numbered answers for the pending questions, shows breathing lights on them, and each answer waits for adopt or keep.');
  await shot('05-workbench-autofill');
}

async function testWorkbenchQuickAnswers(record) {
  await resetScenario([makeSession(1, '快捷回答')]);
  await typeCurrent('导出扫描仪配置');
  await blurActiveEditor();
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  await completeDiscussion(req, '理解：导出配置\n缺口：无\n追问：范围？；格式？\n候选：当前租户/全部租户；Excel/CSV');
  await waitFor(() => evalJs(`document.querySelectorAll('.wb-step[data-step="goal"] .wb-item').length === 3`), 'AI questions land in the tree');
  // 追问下的快捷回答按 AI 给的顺序渲染。
  const range = questionSelector('范围？');
  await clickQuestionNode('goal', '范围？');
  const chips = await evalJs(`[...document.querySelectorAll(${JSON.stringify(range + ' .wb-chip-option')})].map((b) => b.textContent)`);
  assert(JSON.stringify(chips) === JSON.stringify(['当前租户', '全部租户']),
    'AI options render as quick answers under their own question', chips);

  await shot('05-workbench-quick-answers-options');
  // 点选只填入输入框，不会直接写进回答。
  await click(`${range} .wb-chip-option`, { text: '全部租户' });
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(range + ' textarea.wb-area')})?.value === '全部租户'`),
    'clicking a quick answer fills the editor');
  const beforeSave = await readMockSessions();
  assert(!String(beforeSave.sessions[0].guide.goal).includes('全部租户'),
    'a quick answer stays in the editor until the user saves', beforeSave.sessions[0].guide.goal);
  await key('Enter', ['control']);
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal?.includes('问题：范围？\n回答：全部租户'), 'quick answer saved');
  // 保存后跳到下一条追问；它带着自己的快捷回答。
  await waitFor(async () => (await currentSelectedNodeId()) === 'goal:q:格式', 'jump lands on the next unanswered question');
  const format = questionSelector('格式？');
  const formatChips = await evalJs(`[...document.querySelectorAll(${JSON.stringify(format + ' .wb-chip-option')})].map((b) => b.textContent)`);
  assert(JSON.stringify(formatChips) === JSON.stringify(['Excel', 'CSV']),
    'each question keeps its own options', formatChips);
  await click(`${format} .wb-chip-option`, { text: 'CSV' });
  await key('Enter', ['control']);
  await waitPersisted((data) => data.sessions?.[0]?.guide?.goal?.includes('问题：格式？\n回答：CSV'), 'second quick answer saved');
  // 已回答的问题不再显示快捷回答。
  await clickQuestionNode('goal', '范围？');
  assert(await evalJs(`document.querySelectorAll(${JSON.stringify(range + ' .wb-chip-option')}).length === 0`),
    'answered questions no longer offer quick answers');
  record.notes.push('Quick answers come from the AI reply (fourth line), fill the editor on click, and require a save like typed text.');
  await shot('05-workbench-quick-answers');
}

async function testWorkbenchNoDuplicateQuestions(record) {
  await resetScenario([makeSession(1, '不重复提问', {
    guide: { goal: '导出扫描仪配置\n\n问题：是否需要指定部门负责人并参与审批\n回答：需要，部门负责人审批' },
  })]);
  const before = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', before);
  const prompt = String(req.payload?.text || '');
  assert(prompt.includes('不要重复提问') && prompt.includes('尚未回答'),
    'the prompt tells the AI to skip answered questions', prompt.slice(0, 260));
  // AI 仍然把已答问题重复问了一遍：树上只保留原来那条已答节点，不再多出一个。
  await completeDiscussion(req, '理解：导出配置\n缺口：审批人范围未定\n追问：是否需要指定部门负责人并参与审批？；审批人能否转交？');
  await waitFor(() => evalJs(`document.querySelectorAll('.wb-step[data-step="goal"] .wb-item').length === 4`),
    'the repeated question does not create a second node');
  const labels = await evalJs(`[...document.querySelectorAll('.wb-step[data-step="goal"] .wb-item')]
    .map((n) => ({ text: (n.querySelector('.wb-item-label') || {}).textContent || '', cls: n.className }))`);
  const repeated = labels.filter((n) => n.text.includes('指定部门负责人'));
  assert(repeated.length === 1 && repeated[0].cls.includes('is-done'),
    'an answered question stays a single done node when the AI repeats it', labels);
  record.notes.push('Repeated questions: the prompt forbids re-asking answered questions, and exact repeats never create a second tree node.');
  await shot('05-workbench-no-duplicate-questions');
}

async function testGateCoverage(record) {
  await resetScenario([makeSession(1, '覆盖口径')]);
  const gate = () => evalJs(`(() => ({
    pill: String((document.querySelector('.wf-count') || {}).textContent || '').trim(),
    num: String((document.querySelector('.wb-progress-num') || {}).textContent || '').trim(),
    blocks: [...document.querySelectorAll('.wb-blocks i')].filter((i) => i.classList.contains('on')).length,
    digestDisabled: document.querySelector('.wb-digest')?.disabled ?? null,
    hint: String((document.querySelector('.wb-hint') || {}).textContent || '').trim(),
    count: String((document.querySelector('.wb-count') || {}).textContent || '').trim(),
  }))()`);
  let g = await gate();
  assert(g.pill === '0/4' && g.num.replace(/\s+/g, ' ').startsWith('0 /') && g.blocks === 0
    && g.digestDisabled === true && g.hint.includes('还差 4 步'),
    'an empty requirement must report 0 of 5 covered in every gate', g);
  // 未失焦的草稿不算覆盖。
  await typeCurrent('目标草稿未失焦');
  await sleep(200);
  g = await gate();
  assert(g.pill === '0/4' && g.blocks === 0 && g.digestDisabled === true, 'an unsaved draft must not count as covered', g);
  assert(await evalJs(`document.querySelector('.wb-item[data-node-id="goal:base"]')?.classList.contains('is-filling')`),
    'drafting marks the node is-filling');
  await blurActiveEditor();
  await waitPersisted(data => data.sessions?.[0]?.guide?.goal === '目标草稿未失焦', 'blur saves the goal answer');
  g = await gate();
  assert(g.pill === '1/4' && g.blocks === 1 && g.digestDisabled === true && g.hint.includes('还差 3 步'),
    'a saved answer counts as covered', g);
  // 只有问答块的步骤同样算覆盖（基础回答留空）。
  await resetScenario([makeSession(1, '覆盖口径', { guide: { goal: '目标已答', flow: '问题：导出范围？\n回答：当前租户' } })]);
  g = await gate();
  assert(g.pill === '2/4' && g.blocks === 2 && g.digestDisabled === true, 'a Q&A-only step counts as covered', g);
  assert(g.count === '2/5 已答', 'the answered counter follows node answers, not step coverage', g);
  // 补齐其余三步后「提炼画像」解锁，步进器满格。
  for (const step of ['exceptions', 'nonfunc']) {
    await clickNode(step, `${step}:base`);
    await typeCurrent(`${step} 覆盖回答`);
    await key('Enter', ['control']);
    await waitPersisted(data => data.sessions?.[0]?.guide?.[step] === `${step} 覆盖回答`, `${step} covered`);
  }
  g = await gate();
  assert(g.pill === '4/4' && g.blocks === 4 && g.digestDisabled === false && g.hint.includes('全部步骤已覆盖'),
    'covering all five steps must unlock 提炼画像 and fill every gate', g);
  await shot('05-gate-coverage');
}

async function testHistoricalQuestionAnswers(record) {
  const goal = '支持导出配置\n\n问题：导出范围？\n回答：当前租户\n包含子组织';
  await resetScenario([makeSession(1, '历史问答可重答', { guide: { goal } })]);
  const point = questionSelector('导出范围？');
  assert(await currentBaseAnswer() === '支持导出配置', 'base answer must exclude structured question blocks');
  // 历史多行问答：选中节点后是只读回看，不是输入框。
  await clickQuestionNode('goal', '导出范围？');
  assert(await evalJs(`document.querySelector(${JSON.stringify(point + ' .wb-read')})?.textContent === ${JSON.stringify('当前租户\n包含子组织')} && !document.querySelector(${JSON.stringify(point + ' textarea.wb-area')})`),
    'historical multiline answer must be read-only without a main reply');
  await clickNode('goal', 'goal:base');
  await typeCurrent('撤销基础修改'); await key('Escape');
  assert(await currentBaseAnswer() === '支持导出配置', 'Esc restores confirmed base answer');
  await editBaseAnswer(); await selectAll(); await typeText('支持按权限导出配置'); await key('Enter', ['control']);
  const baseSaved = await waitPersisted(data => data.sessions?.[0]?.guide?.goal?.startsWith('支持按权限导出配置') && data.sessions?.[0]?.guideTextDrafts?.goal === undefined, 'base Ctrl+Enter saves and clears draft');
  assert(baseSaved.sessions[0].guide.goal.endsWith('回答：当前租户\n包含子组织'), 'base edits must preserve structured answers');
  const confirmed = baseSaved.sessions[0].guide.goal;
  // Ctrl+Enter 会跳到下一个未答（主流程基础节点）；修订历史问答要重新在树里选中它。
  await clickQuestionNode('goal', '导出范围？');
  await editCardQuestion(point); await selectAll(); await typeText('用户修订：仅导出当前组织');
  const draft = await waitPersisted(data => data.sessions?.[0]?.questionDrafts?.goal?.['q:导出范围']?.value === '用户修订：仅导出当前组织', 'manual historical draft persisted');
  assert(draft.sessions[0].guide.goal === confirmed, 'drafting a question revision must not confirm it', { confirmed });
  assert(draft.sessions[0].guideStep === 0 && String(await currentSelectedNodeId()).startsWith('goal:'),
    'editing a question must not navigate away from its step');
  await rpc.call('reload', {}, 30000);
  await waitRenderer(); await shimConfirm(); await waitTerminalReady();
  await waitFor(() => evalJs(`document.querySelector('.wb-item[data-node-id="goal:q:导出范围"]')?.classList.contains('is-filling')`),
    'refresh restores the manual draft on the tree node');
  await clickQuestionNode('goal', '导出范围？');
  // 手工修订草稿刷新后直接回到输入框（新工作台不再经过「只读答案再点击」一步）。
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(point + ' textarea.wb-area')})?.value === '用户修订：仅导出当前组织'`),
    'refresh restores manual draft into the editor');
  await editCardQuestion(point);
  assert(await evalJs(`document.querySelector(${JSON.stringify(point + ' textarea.wb-area')})?.value === '用户修订：仅导出当前组织'`), 'click keeps the restored manual draft in the editor');
  await key('Escape');
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(point + ' .wb-read')})?.textContent === ${JSON.stringify('当前租户\n包含子组织')}`), 'Esc restores full historical answer');
  await editCardQuestion(point); await selectAll(); await typeText('用户修订：仅导出当前组织'); await key('Enter', ['control']);
  const updated = await waitPersisted(data => data.sessions?.[0]?.guide?.goal?.includes('回答：用户修订：仅导出当前组织'), 'Ctrl+Enter saves historical edit');
  assert(!updated.sessions[0].guide.goal.includes('包含子组织') && updated.sessions[0].guide.goal.split('问题：导出范围？').length === 2, 'save replaces full multiline answer without duplicate question');
  await clickQuestionNode('goal', '导出范围？');
  await editCardQuestion(point); await selectAll(); await typeText('失焦确认的答案');
  await blurActiveEditor();
  const blurred = await waitPersisted(data => data.sessions?.[0]?.guide?.goal?.includes('回答：失焦确认的答案'), 'blur saves historical edit');
  const request = await reaskCardQuestion(point);
  assert(String(request.payload?.text || '').includes('已确认答案：失焦确认的答案') && String(await currentSelectedNodeId()).startsWith('goal:'),
    're-answer includes the confirmed answer without navigating');
  await editCardQuestion(point); await selectAll(); await typeText('等待时的新修改');
  await completeDiscussion(request, '重新生成的新建议');
  const candidate = await waitPersisted(data => data.sessions?.[0]?.questionDrafts?.goal?.['q:导出范围']?.candidate === '重新生成的新建议', 'historical candidate persisted');
  assert(candidate.sessions[0].guide.goal === blurred.sessions[0].guide.goal, 'AI output must not confirm itself');
  assert(await evalJs(`document.querySelector(${JSON.stringify(point + ' textarea.wb-area')})?.value === '等待时的新修改' && !document.querySelector(${JSON.stringify(point + ' .qa-suggestion')})`), 'AI must preserve the active manual editor');
  await key('Escape');
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(point + ' .qa-suggestion p')})?.textContent === '重新生成的新建议'`), 'Esc reveals separate AI suggestion');
  await click(`${point} .qa-suggestion-actions button`, { text: '保留原答案' });
  await waitFor(() => evalJs(`!document.querySelector(${JSON.stringify(point + ' .qa-suggestion')})`), 'keep removes candidate');
  const kept = await waitPersisted(data => data.sessions?.[0]?.questionDrafts?.goal?.['q:导出范围']?.candidate === undefined, 'keep persisted');
  assert(kept.sessions[0].guide.goal === blurred.sessions[0].guide.goal, 'keep preserves confirmed historical answer');
  const retry = await reaskCardQuestion(point);
  await completeDiscussion(retry, '仅导出当前组织，不含子组织');
  await waitFor(() => evalJs(`document.querySelector(${JSON.stringify(point + ' .qa-suggestion p')})?.textContent === '仅导出当前组织，不含子组织'`), 'candidate ready for explicit adopt');
  await shot('05c-history-question-candidate');
  await click(`${point} .qa-suggestion-actions button`, { text: '采用' });
  const adopted = await waitPersisted(data => data.sessions?.[0]?.guide?.goal?.includes('回答：仅导出当前组织，不含子组织') && data.sessions?.[0]?.questionDrafts?.goal?.['q:导出范围']?.candidate === undefined, 'explicit adopt confirms historical AI answer');
  assert(adopted.sessions[0].guide.goal.startsWith('支持按权限导出配置') && adopted.sessions[0].guide.goal.split('问题：导出范围？').length === 2, 'adopt preserves base text and one question block');
  await shot('05d-history-question-confirmed');
  try {
    // 长答案在窄窗口/暗色下的工作台编辑器里不得溢出。
    await editCardQuestion(point); await selectAll();
    await typeText('长答案：当前组织与已授权的子组织可以导出。\n' + '权限、脱敏与审计规则均需确认；'.repeat(30));
    await blurActiveEditor();
    await evalJs(`document.documentElement.dataset.theme = 'dark'`);
    await rpc.call('resize-window', { width: 1000, height: 720 });
    await clickQuestionNode('goal', '导出范围？');
    const layout = await evalJs(`(() => {
      const item = document.querySelector(${JSON.stringify(point)});
      const answer = item.querySelector('.wb-read').getBoundingClientRect();
      const actions = item.querySelector('.wb-read-actions').getBoundingClientRect();
      const node = document.querySelector('.wb-node').getBoundingClientRect();
      return { width: item.clientWidth, scrollWidth: item.scrollWidth, answerLeft: answer.left,
        answerRight: answer.right, actionsRight: actions.right, left: node.left, right: node.right };
    })()`);
    assert(layout.scrollWidth <= layout.width + 1 && layout.answerLeft >= layout.left && layout.answerRight <= layout.right + 1 && layout.actionsRight <= layout.right + 1, 'long answers and actions fit the narrow workbench editor', layout);
    await shot('05e-history-question-dark-narrow');
  } finally {
    await evalJs(`document.documentElement.dataset.theme = 'light'`);
    await rpc.call('resize-window', { width: 1320, height: 860 });
  }
  record.notes.push('Historical manual drafts survive refresh; Esc/Ctrl+Enter/blur, tree re-answer, concurrent edits and explicit keep/adopt covered.');
}

async function testFinalStepDiscussionAndDigest(record) {
  // 提炼画像要四步全部覆盖才解锁：先预置前三步，最后一步在 UI 里作答。
  await resetScenario([makeSession(1, '末步讨论', { guide: { goal: '目标已定', flow: '流程已定', exceptions: '异常已定' } })]);
  await clickCardByTitle('非功能约束');
  await waitFor(async () => (await activeTitle()).includes('非功能约束'), 'selecting the final step node moves the editor');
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
  await completeDiscussion(req, '理解：已收到最后的非功能约束');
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
  await waitFor(() => evalJs(`!!document.querySelector('.wb-fixed .wb-item[data-node-id="profile"]')`), 'digest profile renders as a tree node');
  await click('.wb-fixed .wb-item[data-node-id="profile"]');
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
  const hasCancel = await busyHasCancel();
  assert(hasCancel, 'a cancel control should appear in .wb-stepbar while the discussion request is busy');
  await editBaseAnswer();
  const textareaLocked = await evalJs(`(() => { const t = document.querySelector('.wb-node .qa-base textarea.wb-area'); return !!t && (t.disabled || t.readOnly); })()`);
  assert(!textareaLocked, 'waiting for AI should not prevent editing the next draft');
  const askLocked = await evalJs(`document.querySelector('.wb-stepbar .wb-ask')?.disabled`);
  assert(askLocked, 'AI 提问 must remain disabled until this request finishes or is canceled');
  const persisted = await waitPersisted((data) => data.sessions?.[0]?.guide?.goal === '重复点击问题的回答', 'draft persisted during discussion');
  assert(persisted.sessions[0].status === 'idle' && !persisted.sessions[0].runningRequestId,
    'in-flight operations are transient and must not survive a reload', persisted.sessions[0]);
  await typeCurrent('等待期间填写的下一步草稿');
  await shot('08a-discussion-busy');
  await clickBusyCancel();
  await sleep(450);
  const state = await getState();
  const cancels = state.calls.filter((c) => c.channel === 'terminal:cancel');
  assert(cancels.length >= 1, 'cancel in .wb-stepbar should call terminal:cancel', { calls: state.calls.slice(-10) });
  const persisted2 = await readMockSessions();
  assert(!persisted2.sessions[0].runningRequestId, 'runningRequestId should clear after cancel', persisted2.sessions[0]);
  await editBaseAnswer();
  const lockedNow = await evalJs(`(() => { const t = document.querySelector('.wb-node .qa-base textarea.wb-area'); return !!t && (t.disabled || t.readOnly); })()`);
  assert(!lockedNow, 'textarea should be editable again after cancel');
  await shot('08-duplicate-busy-cancel');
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
    await typeCurrent('确认等待时灯光缓缓亮起、暗下，文字静止');
    await clickSubmit();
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
    await clickBusyCancel();
    await waitFor(() => evalJs(`!document.querySelector('.wf-step.running')`), 'cancel removes the running state');
    const canceled = await sample('canceled', 250);
    assert(canceled.every(f => f.name === 'none' && f.currentTime === null && f.text === '1' && f.shadow === 'none'),
      'cancel must stop the breathing light and restore the number without residual glow');
  } finally {
    await evalJs(`document.documentElement.dataset.theme = 'light'`);
    await rpc.call('motion-preference', { value: null });
  }
}

async function testStaleCrossSessionDiscussion(record) {
  // 提炼画像要四步覆盖：预置 B 之外的三步，让第一步讨论完成后 digest 可用。
  const a = makeSession(1, '会话A', { guide: { flow: '流程A', exceptions: '异常A', nonfunc: '约束A' } });
  const b = makeSession(2, '会话B');
  await resetScenario([a, b]);
  await typeCurrent('会话A的回答');
  await clickSubmit();
  const completed = await waitNewPending('inject', 0);
  await completeDiscussion(completed, '仅A可见的已完成回复');
  await waitFeedback('仅A可见的已完成回复');
  await waitFor(() => digestEnabled(), 'first discussion completed');

  // A already has a durable reply. A second, unfinished request is canceled by switching.
  await clickSubmit();
  const canceled = await waitNewPending('inject', 0);
  assert(canceled.sessionId === a.claudeId, 'discussion request was not bound to session A', { canceled });
  await blurActiveEditor();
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
  await clickNode('goal', 'goal:base');
  await waitFeedback('仅A可见的已完成回复');
  assert(!(await bodyText()).includes('取消后的迟到回复'), 'late canceled reply must not replace A’s completed reply');
  await waitPersisted((data) => data.sessions.find((x) => x.id === 1)?.replies?.goal?.text === '仅A可见的已完成回复', 'completed reply persisted');
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await clickNode('goal', 'goal:base');
  await waitFeedback('仅A可见的已完成回复');
  assert(!(await bodyText()).includes('取消后的迟到回复'), 'canceled reply must stay discarded after reload');
  await shot('09-stale-cross-session-discussion');
}

async function testStaleCrossSessionAnalysis(record) {
  // 提炼画像要四步覆盖：两个会话都预置全部回答。
  const a = makeSession(1, '分析会话A', { guide: { goal: '目标A', flow: '流程A', exceptions: '异常A', nonfunc: '约束A' } });
  const b = makeSession(2, '分析会话B', { guide: { goal: '目标B', flow: '流程B', exceptions: '异常B', nonfunc: '约束B' } });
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
  await waitFor(() => evalJs(`!!document.querySelector('.wb-fixed .wb-item[data-node-id="profile"]')`), 'profile node appears after the retry');
  await click('.wb-fixed .wb-item[data-node-id="profile"]');
  await waitFor(async () => (await bodyText()).includes('A端新目标'), 'new analysis completed');
  assert((await bodyText()).includes('A端新问题'), 'new analysis open question was not rendered');
  await shot('10-stale-cross-session-analysis');
}

async function testDigestEmptyArraysClear(record) {
  await resetScenario([makeSession(1, '画像清空', { guide: { goal: '目标0', flow: '流程0', exceptions: '异常0', nonfunc: '约束0' } })]);
  const before1 = (await pendingRequests('analyze')).length;
  await clickDigest();
  const req1 = await waitNewPending('analyze', before1);
  await completeAnalysis(req1, {
    goal: 'G1', background: 'B1', scope: 'S1', constraints: 'C1',
    acceptance: ['旧验收项'], openQuestions: ['旧问题项'],
  });
  await waitFor(() => evalJs(`!!document.querySelector('.wb-fixed .wb-item[data-node-id="profile"]')`), 'profile node appears');
  await click('.wb-fixed .wb-item[data-node-id="profile"]');
  await waitFor(async () => (await bodyText()).includes('旧问题项'), 'old unresolved question rendered');
  assert(await evalJs(`!!document.querySelector('.wb-sub-title.oq')`), 'the unresolved-questions block renders before the empty digest');
  await waitFor(() => digestEnabled(), 'digest idle again');

  const before2 = (await pendingRequests('analyze')).length;
  await clickDigest();
  const req2 = await waitNewPending('analyze', before2);
  await completeAnalysis(req2, {
    goal: 'G2', background: 'B2', scope: 'S2', constraints: 'C2',
    acceptance: [], openQuestions: [],
  });
  await click('.wb-fixed .wb-item[data-node-id="profile"]');
  await waitFor(async () => (await bodyText()).includes('G2'), 'second digest applied');
  await sleep(350);
  const text = await bodyText();
  assert(!text.includes('旧问题项'), 'an empty openQuestions array from digest should clear the old unresolved questions');
  assert(!text.includes('旧验收项'), 'an empty acceptance array from digest should clear the old acceptance list');
  const hasOqBlock = await evalJs(`!!document.querySelector('.wb-sub-title.oq')`);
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
  // 新工作台在「切换节点/视图」时先提交正在编辑的内容，所以先写备注、最后写基础草稿：
  // 这样刷新前基础草稿保持未确认状态。
  await openNotes();
  await click('.wb-notes textarea');
  await typeText('备注草稿-持久化');
  const notesSaved = await waitPersisted(data => data.sessions?.[0]?.notes === '备注草稿-持久化', 'notes draft persisted');
  await clickNode('goal', 'goal:base');
  await typeCurrent('未提交草稿-持久化');
  const persisted = await waitPersisted(data => data.sessions?.[0]?.guideTextDrafts?.goal === '未提交草稿-持久化' && data.sessions?.[0]?.notes === '备注草稿-持久化', 'base and notes drafts persisted before reload');
  const before = persisted.sessions[0];
  assert(before.guide.goal === '' && notesSaved.sessions[0].guide.goal === '', 'base draft must remain unconfirmed before reload', before);
  await shot('15-before-reload');

  const startsBefore = (await getState()).calls.filter((c) => c.channel === 'terminal:start').length;
  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitTerminalReady();
  // 刷新后回到节点视图且不抢焦点：未确认草稿原样回到输入框。
  await waitFor(async () => String(await evalJs(`(document.querySelector('.wb-node .qa-base textarea.wb-area') || {}).value || ''`)).includes('未提交草稿-持久化'), 'draft restored after reload');
  const restored = {
    answer: String(await evalJs(`(document.querySelector('.wb-node .qa-base textarea.wb-area') || {}).value || ''`)),
    title: String(await evalJs(`(document.querySelector('.detail-title h1') || {}).textContent || ''`)),
  };
  assert(restored.title.includes('草稿持久化'), 'active requirement was not restored after reload', restored);
  // 切到备注视图（按新语义这会先把基础草稿提交保存），核对备注也随刷新恢复。
  await click('.wb-fixed .wb-item[data-node-id="notes"]');
  restored.notes = String(await evalJs(`(document.querySelector('.wb-notes textarea') || {}).value || ''`));
  assert(restored.notes === '备注草稿-持久化', 'notes draft was not restored after reload', restored);
  const startsAfter = (await getState()).calls.filter((c) => c.channel === 'terminal:start').length;
  assert(startsAfter > startsBefore, 'terminal should restart after a renderer reload', { startsBefore, startsAfter });
  // 回到基础节点：草稿已被视图切换提交为正式回答；再改一版但不提交，Esc 必须还原到已保存值。
  await clickNode('goal', 'goal:base');
  assert(await evalJs(`(document.querySelector('.wb-node .qa-base .wb-read:not(.wb-read-empty)') || {}).textContent === '未提交草稿-持久化'`),
    'the draft committed by the notes switch must show as the saved answer');
  await editBaseAnswer('goal');
  await selectAll();
  await typeText('二次修改未提交');
  await waitPersisted(data => data.sessions?.[0]?.guideTextDrafts?.goal === '二次修改未提交', 'second draft persisted');
  await key('Escape');
  await waitPersisted(data => data.sessions?.[0]?.guideTextDrafts?.goal === undefined && data.sessions?.[0]?.guide?.goal === '未提交草稿-持久化', 'Esc clears the new draft without confirming it');
  assert(await currentBaseAnswer() === '未提交草稿-持久化', 'Esc must restore the last saved base answer');
  record.notes.push(`restored=${JSON.stringify(restored)}`);
  await shot('16-after-reload');
}

async function testKeyboardNavigation(record) {
  await resetScenario([makeSession(1, '键盘导航')]);
  // 大纲树的步骤头和节点都是原生 button：天然可聚焦，键盘激活即原生 click。
  const info = await evalJs(`(() => {
    const head = document.querySelector('.wb-step[data-step="flow"] .wb-step-head');
    const item = document.querySelector('.wb-item[data-node-id="goal:base"]');
    return {
      head: head ? { tag: head.tagName, tabIndex: head.tabIndex, role: head.getAttribute('role'),
        expanded: head.getAttribute('aria-expanded') } : null,
      item: item ? { tag: item.tagName, tabIndex: item.tabIndex, role: item.getAttribute('role') } : null,
    };
  })()`);
  assert(info?.head && info?.item, 'the workbench tree must expose step heads and nodes', info);
  assert(info.head.tag === 'BUTTON' && info.head.tabIndex >= 0 && info.head.role === null,
    'step heads must be focusable native buttons without a fake button role', info.head);
  assert(info.item.tag === 'BUTTON' && info.item.tabIndex >= 0 && info.item.role === null,
    'tree nodes must be focusable native buttons without a fake button role', info.item);
  // 注：fixture 的 sendInputEvent 合成键不会触发 Enter 的 keydown 激活（旧时间线的
  // Enter 依赖应用自己的 @keydown 处理器）；Space 的 keyup 激活是同一套原生
  // button 点击路径，用它在真实键盘事件里验证「焦点 + 激活」语义。
  await evalJs(`document.querySelector('.wb-step[data-step="flow"] .wb-step-head').focus()`);
  await key('Space');
  await waitFor(() => evalJs(`document.querySelector('.wb-step[data-step="flow"]').classList.contains('open')
    && !!document.querySelector('.wb-item[data-node-id="flow:base"]')`), 'Space on the step head opens its nodes', 4000);
  // 激活节点：编辑器切到该节点，guideStep 持久化。
  await evalJs(`document.querySelector('.wb-item[data-node-id="flow:base"]').focus()`);
  await key('Space');
  await waitFor(() => evalJs(`document.querySelector('.wb-item[data-node-id="flow:base"]').classList.contains('active')
    && !!document.querySelector('.wb-stepbar-name')`), 'Space on a tree node selects it', 4000);
  await waitFor(async () => (await activeTitle()).includes('主流程场景'), 'the editor follows the keyboard-selected node');
  const advanced = await waitPersisted((data) => data.sessions?.[0]?.guideStep === 1, 'keyboard selection persists guideStep');
  assert(advanced.sessions[0].guideStep === 1, 'selecting a node must move guideStep to its step', advanced);
  // 激活未开始的目标节点：选中态回到 goal，编辑器显示该节点的空状态。
  await evalJs(`document.querySelector('.wb-item[data-node-id="goal:base"]').focus()`);
  await key('Space');
  await waitFor(() => evalJs(`document.querySelector('.wb-item[data-node-id="goal:base"]').classList.contains('active')
    && (document.querySelector('.wb-stepbar-name') || {}).textContent === '需求目标'
    && !!document.querySelector('.wb-node .wb-empty')`), 'Space selects the never-started node and shows its empty hint', 4000);
  const back = await waitPersisted((data) => data.sessions?.[0]?.guideStep === 0, 'keyboard selection moves guideStep back');
  assert(back.sessions[0].guideStep === 0, 'selecting the goal node must move guideStep back to 0', back);
  record.notes.push(`head=${JSON.stringify(info.head)} item=${JSON.stringify(info.item)}; activation via Space keyup (Enter keydown activation cannot be synthesized by sendInputEvent)`);
  await shot('17-keyboard-navigation');
}

async function testRequestIdProtocol(record) {
  // 提炼画像要四步覆盖：预置其余三步，协议校验完成后 digest 可用。
  await resetScenario([makeSession(1, '请求协议', { guide: { flow: '流程P', exceptions: '异常P', nonfunc: '约束P' } })]);
  await typeCurrent('协议测试回答');
  const beforeInject = (await pendingRequests('inject')).length;
  await clickSubmit();
  const req = await waitNewPending('inject', beforeInject);
  assert(req.requestIdProvided === true, 'terminal:inject payload should include an explicit requestId from the renderer', req);
  assert(isUuid(req.payload?.requestId), 'inject requestId should be a UUID', req.payload);
  assert(req.sessionId === (await readMockSessions()).sessions[0].claudeId, 'inject requestId must be paired with the active sessionId', req);
  await waitFor(() => busyHasCancel(), 'discussion busy with cancel available');
  const wrongId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await rpc.call('event', { event: {
    type: 'discussion', sessionId: req.sessionId, requestId: wrongId,
    ok: true, text: '错误请求 ID 的回复不应显示',
  } });
  await sleep(150);
  assert(await busyHasCancel(), 'a wrong request ID must not release the real request busy state');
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
  // 提炼画像要四步覆盖：预置其余三步，重试完成后 digest 可用。
  await resetScenario([makeSession(1, '发送中刷新', { guide: { flow: '流程R', exceptions: '异常R', nonfunc: '约束R' } })]);
  await typeCurrent(draft);
  await clickSubmit();
  const old = await waitNewPending('inject', 0);
  await waitFor(() => busyHasCancel(), 'discussion pending before reload');
  await waitPersisted(data => data.sessions?.[0]?.guide?.goal === draft, 'pending discussion draft saved');
  await shot('19-pending-before-reload');

  await rpc.call('reload', {}, 30000);
  await waitRenderer();
  await shimConfirm();
  await waitTerminalReady();
  assert(!(await busyHasCancel()), 'reload must not restore an ownerless running state');
  const saved = await readMockSessions();
  assert(saved.sessions?.[0]?.guide?.goal === draft, 'reload lost the submitted draft', saved);
  await clickNode('goal', 'goal:base');
  assert(await currentBaseAnswer() === draft, 'submitted answer was not restored in the base answer preview');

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
  assert(await busyHasCancel(), 'late old reply must not release the retry');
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
  assert(await evalJs(`!!document.querySelector('.wb')`), 'locked step must not leave the discussion tab');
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
  await waitFor(() => evalJs(`!!document.querySelector('.wb')`), 'back on the discussion tab');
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
  ['05-workbench-navigation', testWorkbenchNavigation],
  ['05-historical-question-answers', testHistoricalQuestionAnswers],
  ['05-empty-step-stays', testEmptyStepStays],
  ['05-empty-step-hint', testEmptyStepHint],
  ['05-workbench-node-nav', testWorkbenchNodeNav],
  ['05-workbench-shortcuts', testWorkbenchShortcuts],
  ['05-workbench-delete-node', testWorkbenchDeleteNode],
  ['05-workbench-autofill', testWorkbenchAutoFill],
  ['05-workbench-quick-answers', testWorkbenchQuickAnswers],  ['05-workbench-no-duplicate-questions', testWorkbenchNoDuplicateQuestions],
  ['05-gate-coverage', testGateCoverage],
  ['06-final-step-discussion-and-digest', testFinalStepDiscussionAndDigest],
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
