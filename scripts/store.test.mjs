import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = realSetTimeout(fn, ms, ...args);
  if (ms > 1000) t.unref?.();
  return t;
};

const calls = [];
const listeners = new Set();
const onEvent = (ev) => { for (const cb of [...listeners]) cb(ev); };
const runListeners = new Set();
const onRunEvent = (ev) => { for (const cb of [...runListeners]) cb(ev); };
let saved = null;
let analyzeReply;
let injectReply;
let runStartReply;
let runCancelReply;
let runListReply;
let repoExportReply;
let workspaceIndexReply;
const api = {
  getConfig: async () => ({ root: 'D:/p', frontend: 'frontend', backend: 'backend' }),
  loadSessions: async () => ({ sessions: [], activeId: null }),
  loadLayouts: async () => ({}),
  claudeCheck: async () => ({ ok: true, version: 'test' }),
  detectProjects: async () => ({}),
  saveConfig: async () => true,
  saveSessions: async (data) => { saved = data; calls.push(['saveSessions']); return true; },
  saveLayouts: async () => true,
  terminalStop: async () => { calls.push(['terminalStop']); return { ok: true }; },
  terminalAnalyze: async (p) => {
    // IPC must receive a cloneable payload, not a Vue Proxy.
    structuredClone(p);
    calls.push(['terminalAnalyze', p]);
    return analyzeReply(p);
  },
  terminalInject: async (p) => { calls.push(['terminalInject', p]); return injectReply(p); },
  terminalCancel: async (p) => { calls.push(['terminalCancel', p]); return { ok: true }; },
  onTerminalEvent: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  onRunEvent: (cb) => { runListeners.add(cb); return () => { runListeners.delete(cb); }; },
  runPreflight: async (p) => { structuredClone(p); return {ok:true, base:'a'.repeat(40)}; },
  runStart: async (p) => { structuredClone(p); calls.push(['runStart', p]); return runStartReply(p); },
  runCancel: async (p) => { structuredClone(p); calls.push(['runCancel', p]); return runCancelReply(p); },
  runList: async (p) => { calls.push(['runList', p]); return runListReply(p); },
  repoExport: async (p) => { structuredClone(p); calls.push(['repoExport', p]); return repoExportReply(p); },
  workspaceIndex: async (root) => { calls.push(['workspaceIndex', root]); return workspaceIndexReply(root); },
};
globalThis.window = { api };
const {
  S, initApp, createRequirement, switchSession, deleteRequirement, runStage, confirmAndAdvance,
  cancelAnalysis, activeSession, composeRequirementNotes, resetWorkflow,
  setStage, backToDiscussion, adjustDbDesign, updateDbTable, updateDbField, addDbField, removeDbField, addDbTable, removeDbTable, setDbDialect, dismissDbChanges,
  moveDbField, moveDbFieldTo, ensureDbSchemaBaseline,
  undoDbEdit, redoDbEdit, canUndoDb, canRedoDb, rollbackDbDesign, stageStaleness, markStageFresh,
  startDaemonStageRun, cancelRun, exportRepoSpec, sanitizeRepoSlug,
  draftStep, retryDraft, dismissDraftError, confirmDraftSlot, addDraftEntries, editDraftEntry, removeDraftEntry,
  undoRemoveDraftEntry, confirmDraftEntry, acceptDraftRewrite, rejectDraftRewrite, selectDraftStep,
  digestBlockReason, persistSessions, saveLayoutQuiet,
  sendDiscussion, resolveDecision, saveDiscussionDocument, updateDiscussionInput, updateDiscussionEdit,
  confirmDiscussion, restoreDiscussionVersion, retryDiscussion, resolveDiscussionConflict, syncDiscussionFlow,
  dbOpenQuestionDraftsOf, saveDbOpenQuestionDrafts,
} = await import('../src/store.js');
const { GUIDE_KEYS, isDiscussionComplete, createEmptyGuide, canonicalizeSessions } = await import('../src/session-key.js');
const { entryTag, isPending, pendingCount, stepCountLabel, createEmptyDraft, MAX_DRAFT_ENTRIES } = await import('../src/draft.js');
const { exportRequirementToRepo } = await import('../daemon/repo-sync.mjs');
await initApp();

const last = name => calls.filter(c => c[0] === name).at(-1)?.[1];
const count = name => calls.filter(c => c[0] === name).length;
const sleep = ms => new Promise(r => realSetTimeout(r, ms));
const ready = () => { S.terminal.alive = true; S.terminal.error = ''; };
const fresh = (name = '测试需求') => { createRequirement(name); ready(); return activeSession(); };
const done = (p, data) => onEvent({ type: 'analysis', stage: p.stage, sessionId: p.sessionId, requestId: p.requestId, ok: true, data });
const reply = (p, text) => onEvent({ type: 'discussion', sessionId: p.sessionId, requestId: p.requestId, ok: true, text });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const json = value => JSON.stringify(value);
/** 键顺序无关的比较：Vue 响应式对象经 JSON 往返后键顺序可能和字面量不同。 */
const canon = value => Array.isArray(value) ? value.map(canon)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canon(value[k])])) : value;

beforeEach(() => {
  cancelAnalysis();
  S.sessions = []; S.activeId = null; S.analyzing = false;
  S.runs = {};
  S.dbChanges = {}; S.dbManual = {}; S.dbSchemaByRoot = {};
  S.toast = ''; S.toastAction = null;
  S.config.root = 'D:/p';
  ready(); calls.length = 0; saved = null;
  analyzeReply = injectReply = async () => ({ ok: true });
  runStartReply = async () => ({ ok: true, runId: 'run-default' });
  runCancelReply = async () => ({ ok: true });
  runListReply = async () => ({ runs: [] });
  repoExportReply = async () => ({ ok: true });
  workspaceIndexReply = async () => ({ ok: false, error: 'Daemon 未就绪' });
});

/* ---------------- 需求草稿：测试数据 ---------------- */

/** 一条带方框的条目：MaiLuo 写了半句话，中间留一个「最多用几张券」的决定。 */
const SLOT_ENTRY = { parts: ['单笔订单最多用 ', { question: '最多用几张券？', why: '影响优惠计算的复杂度', value: '3 张', options: ['3 张', '5 张'] }, ' 张券'] };

/** 让 MaiLuo 起草一步，并由夹具回一封信封；返回这一步的草稿。 */
const seed = async (key, entries = ['下单可以叠加优惠券', SLOT_ENTRY], summary = '初始草稿') => {
  const s = activeSession();
  assert.equal(await draftStep(key, 'seed'), true);
  reply(last('terminalInject'), json({ entries, summary }));
  return s.draft[key];
};

test('digest waits for readiness, carries request identity and cloneable saved artifacts', async () => {
  const s = fresh();
  addDraftEntries('goal', '下单可用券');
  for (const key of ['flow', 'exceptions', 'nonfunc']) addDraftEntries(key, '已定稿');
  s.stages.bizFlow.data = { title: '历史业务流程', nodes: [] };
  S.terminal.alive = false;
  const running = runStage('digest');
  assert.equal(s.status, 'running');
  assert.ok(s.runningRequestId);
  await sleep(120);
  assert.equal(count('terminalAnalyze'), 0);
  ready(); await running;
  const p = last('terminalAnalyze');
  assert.equal(p.stage, 'digest');
  assert.equal(p.sessionId, s.claudeId);
  assert.equal(p.requestId, s.runningRequestId);
  assert.match(p.context.notes, /【需求目标】1\. 下单可用券/);
  done(p, { goal: '下单', acceptance: [], openQuestions: [] });
  assert.equal(s.profile.goal, '下单');
  assert.equal(s.stage, 'discuss');
  assert.equal(S.analyzing, false);
});

test('disabled pipeline stages do not send or accept unsolicited results; old data is retained', async () => {
  const s = fresh();
  s.stages.apiFlow.data = { title: '历史产物' };
  for (const stage of ['apiFlow', 'implement']) await runStage(stage);
  assert.equal(s.stage, 'discuss');
  assert.equal(count('terminalAnalyze'), 0);
  onEvent({ type: 'analysis', stage: 'apiFlow', sessionId: s.claudeId, ok: true, data: { title: '未经请求' } });
  assert.equal(s.stages.apiFlow.data.title, '历史产物');
});

test('bizFlow is closed in v1.0: it neither sends nor lands, unsolicited results are dropped and old data is retained', async () => {
  const s = fresh();
  await runStage('bizFlow');
  assert.equal(count('terminalAnalyze'), 0, 'closed stage must not send');
  assert.equal(s.stage, 'discuss', 'closed stage must not become the active tab');
  onEvent({ type: 'analysis', stage: 'bizFlow', sessionId: s.claudeId, ok: true, data: { title: '未经请求', nodes: [], edges: [] } });
  assert.equal(s.stages.bizFlow.data, null);
  assert.equal(s.stages.bizFlow.confirmed, false);
  // 历史产物仍保留，不会被载入归一丢弃
  s.stages.bizFlow = { data: { title: '历史流程' }, confirmed: true, updatedAt: 'x' };
  await confirmAndAdvance('bizFlow');
  assert.equal(s.stage, 'discuss', 'confirm must not move the tab to a closed stage');
  assert.equal(s.stages.bizFlow.data.title, '历史流程');
});

/* ---------------- 需求草稿：起草、续写、改写、定稿 ---------------- */

test('a new requirement starts with four empty drafts and a guide that mirrors them', () => {
  const s = fresh();
  assert.deepEqual(Object.keys(s.draft), GUIDE_KEYS);
  assert.equal(json(s.draft), json(createEmptyDraft(GUIDE_KEYS)));
  assert.equal(json(s.guide), json(createEmptyGuide()));
  assert.equal(s.runningDraft, null);
  assert.equal(s.draftFailure, null);
  assert.equal(stepCountLabel(s.draft.goal), '未起草');
});

test('seeding an empty step lands numbered AI entries, mirrors the guide and records a version', async () => {
  const s = fresh('叠加优惠券');
  assert.equal(await draftStep('goal', 'seed'), true);
  const p = last('terminalInject');
  assert.equal(p.sessionId, s.claudeId);
  assert.equal(p.requestId, s.runningRequestId);
  assert.match(p.text, /^【需求草稿 · 需求目标 · 起草】\n需求：叠加优惠券/);
  assert.match(p.text, /这一步要回答的问题是：.*希望达成什么效果/);
  assert.match(p.text, /【四步草稿】/, 'every request carries the whole draft');
  assert.equal(s.status, 'running');
  assert.deepEqual({ ...s.runningDraft }, { key: 'goal', mode: 'seed', entryId: null });
  assert.equal(S.analyzing, true);
  assert.equal(s.draft.goal.entries.length, 0, 'nothing lands before the reply');

  reply(p, '```json\n' + json({ entries: ['下单可以叠加优惠券', SLOT_ENTRY], summary: '初始草稿' }) + '\n```');
  const [e1, e2] = s.draft.goal.entries;
  assert.deepEqual([e1.id, e2.id], ['e1', 'e2']);
  assert.deepEqual([e1.origin, e1.confirmed], ['ai', false]);
  assert.equal(e2.parts[1].slot.question, '最多用几张券？');
  assert.equal(e2.parts[1].slot.value, '3 张');
  assert.equal(e2.parts[1].slot.options[0].suggested, true, 'the option matching the inferred value is the suggestion');
  assert.equal(s.guide.goal, '1. 下单可以叠加优惠券\n2. 单笔订单最多用3 张（待确认）张券', 'guide is a plain-text mirror of the draft');
  assert.equal(s.draft.goal.version, 1);
  assert.equal(s.draft.goal.log[0].v, 1);
  assert.equal(s.draft.goal.log[0].text, 'MaiLuo 起草了 2 条：初始草稿');
  assert.equal(s.status, 'idle');
  assert.equal(s.runningDraft, null);
  assert.equal(S.analyzing, false);
  assert.match(S.toast, /起草了 2 条/);
  assert.equal(isDiscussionComplete(s), false, 'the other three steps are still empty');
  assert.match(composeRequirementNotes(s), /【需求目标】1\. 下单可以叠加优惠券\n2\. 单笔订单最多用3 张（待确认）张券/);
});

test('seeding a step that already has entries, or with a bad key or mode, sends nothing', async () => {
  const s = fresh();
  addDraftEntries('goal', '自己写的');
  assert.equal(await draftStep('goal', 'seed'), false, 'a step with content cannot be seeded over');
  assert.equal(await draftStep('background', 'seed'), false);
  assert.equal(await draftStep('goal', 'polish'), false);
  assert.equal(await draftStep('goal', 'rewrite', { entryId: 'e1' }), false, 'rewrite needs a reason');
  assert.equal(await draftStep('goal', 'rewrite', { entryId: 'e404', reason: '不对' }), false, 'rewrite needs an existing entry');
  assert.equal(count('terminalInject'), 0);
  assert.equal(s.status, 'idle');
});

test('writing your own entries: one per line, into an empty step or after a given entry', () => {
  const s = fresh();
  assert.equal(addDraftEntries('goal', '   \n\n'), 0);
  assert.equal(s.draft.goal.version, 0, 'blank text changes nothing');
  assert.equal(addDraftEntries('goal', '- 第一条\n2. 第二条\n\n第三条'), 3);
  assert.deepEqual(s.draft.goal.entries.map(e => [e.id, e.origin, e.confirmed, e.parts[0].text]),
    [['e1', 'me', true, '第一条'], ['e2', 'me', true, '第二条'], ['e3', 'me', true, '第三条']]);
  assert.equal(s.guide.goal, '1. 第一条\n2. 第二条\n3. 第三条');
  assert.equal(s.draft.goal.log[0].text, '你写下了第 1–3 条');
  assert.equal(addDraftEntries('goal', '插在第二条之后', 'e2'), 1);
  assert.equal(s.draft.goal.entries[2].id, 'e4');
  assert.equal(s.guide.goal, '1. 第一条\n2. 第二条\n3. 插在第二条之后\n4. 第三条');
  assert.equal(s.draft.goal.log[0].text, '你补充了第 3 条');
  assert.equal(addDraftEntries('goal', '接在末尾', 'e404'), 1, 'an unknown anchor appends at the end');
  assert.equal(s.draft.goal.entries.at(-1).parts[0].text, '接在末尾');
  assert.equal(s.draft.goal.version, 3, 'every change records a version');
  assert.equal(stepCountLabel(s.draft.goal), '5 条', 'your own entries need no confirmation');
});

test('a step never holds more than the entry cap, whether written by you or by MaiLuo', async () => {
  const s = fresh();
  const lines = Array.from({ length: MAX_DRAFT_ENTRIES + 5 }, (_, i) => `第 ${i + 1} 条`).join('\n');
  assert.equal(addDraftEntries('goal', lines), MAX_DRAFT_ENTRIES);
  assert.equal(s.draft.goal.entries.length, MAX_DRAFT_ENTRIES);
  assert.equal(addDraftEntries('goal', '再来一条'), 0);
  assert.match(S.toast, /最多 12 条/);
  const version = s.draft.goal.version;
  assert.equal(await draftStep('goal', 'continue'), false, 'continuing a full step is refused before sending');
  assert.equal(count('terminalInject'), 0);
  assert.equal(s.draft.goal.version, version);
});

test('continuing appends only what the step does not have yet, as unconfirmed AI entries', async () => {
  const s = fresh();
  await seed('goal', ['下单可以叠加优惠券']);
  assert.equal(await draftStep('goal', 'continue'), true);
  const p = last('terminalInject');
  assert.match(p.text, /^【需求草稿 · 需求目标 · 续写】/);
  assert.match(p.text, /1\. 下单可以叠加优惠券/, 'the prompt carries the current draft of this step');
  assert.deepEqual({ ...s.runningDraft }, { key: 'goal', mode: 'continue', entryId: null });
  reply(p, json({ entries: [
    '下单可以叠加优惠券！',                                   // 和已有的一条只差一个标点
    '库存不足时推荐替代商品', '库存不足时推荐替代商品',        // 同一次回复里的重复
    '优惠按到期时间从近到远使用',
  ] }));
  const entries = s.draft.goal.entries;
  assert.deepEqual(entries.map(e => [e.id, e.origin, e.confirmed, e.parts[0].text]), [
    ['e1', 'ai', false, '下单可以叠加优惠券'],
    ['e2', 'ai', false, '库存不足时推荐替代商品'],
    ['e3', 'ai', false, '优惠按到期时间从近到远使用'],
  ]);
  assert.equal(entryTag(entries[1]).kind, 'new');
  assert.equal(pendingCount(s.draft), 3);
  assert.equal(stepCountLabel(s.draft.goal), '3 条 · 待确认 3');
  assert.equal(s.draft.goal.version, 2);
  assert.equal(s.draft.goal.log[0].text, 'MaiLuo 新增了第 2–3 条，待你认可');
  assert.match(S.toast, /新增了 2 条/);
});

test('an empty or fully duplicated continuation leaves the draft untouched and says so', async () => {
  const s = fresh();
  await seed('goal', ['下单可以叠加优惠券']);
  const before = json(s.draft.goal);
  await draftStep('goal', 'continue');
  reply(last('terminalInject'), json({ entries: [], summary: '没有要补充的' }));
  assert.equal(S.toast, '这一步 MaiLuo 没有要补充的');
  assert.equal(s.status, 'idle');
  await draftStep('goal', 'continue');
  reply(last('terminalInject'), json({ entries: ['下单可以叠加优惠券！'] }));
  assert.equal(S.toast, '这一步 MaiLuo 没有要补充的');
  assert.equal(json(s.draft.goal), before, 'no version bump when nothing was added');
  assert.equal(count('terminalInject'), 3, 'continuing is not limited in count');
});

test('an empty seed reply leaves the step empty and offers a retry instead of logging "0 条"', async () => {
  const s = fresh();
  const before = json(s.draft.goal);
  assert.equal(await draftStep('goal', 'seed'), true);
  const p1 = last('terminalInject');
  reply(p1, json({ entries: [], summary: '想不出' }));
  assert.equal(s.draft.goal.entries.length, 0, 'nothing is committed');
  assert.equal(s.draft.goal.version, 0, 'no version bump');
  assert.equal(s.draft.goal.log.length, 0, 'no revision log entry');
  assert.equal(json(s.draft.goal), before);
  assert.match(s.draftFailure.message, /没有起草出内容/);
  assert.equal(s.status, 'idle');
  assert.equal(await retryDraft(), true);
  reply(last('terminalInject'), json({ entries: ['起草出的第一条'] }));
  assert.equal(s.draft.goal.entries.length, 1);
  assert.equal(s.draft.goal.version, 1);
  assert.equal(s.draftFailure, null);
});

test('unparsable replies keep the draft, surface a retryable error, and retry resends the same request', async () => {
  const s = fresh();
  await seed('goal', ['原条目']);
  const before = json(s.draft.goal);
  assert.equal(await draftStep('goal', 'continue'), true);
  const p1 = last('terminalInject');
  reply(p1, '抱歉，我无法完成这个请求。');
  assert.deepEqual({ ...s.draftFailure }, { key: 'goal', mode: 'continue', entryId: null, reason: '', message: '模型没有返回可解析的草稿。当前仍是 v1，内容没有变化。' });
  assert.match(S.toast, /没有返回可解析的草稿/);
  assert.equal(s.status, 'idle');
  assert.equal(s.claudeError, '', 'the error bar owns this failure; it is not shown twice');
  assert.equal(S.analyzing, false);
  assert.equal(s.runningDraft, null);
  assert.equal(json(s.draft.goal), before, 'the draft itself does not change');

  assert.equal(await retryDraft(), true);
  const p2 = last('terminalInject');
  assert.notEqual(p2.requestId, p1.requestId);
  assert.match(p2.text, /^【需求草稿 · 需求目标 · 续写】/);
  assert.equal(s.draftFailure, null, 'a new request clears the old error');
  reply(p2, json({ entries: [42, null] }));
  assert.match(s.draftFailure.message, /没有返回可解析的草稿/, 'a list with no usable entry counts as unparsable');

  dismissDraftError();
  assert.equal(s.draftFailure, null, 'cancel only removes the error bar');
  assert.equal(json(s.draft.goal), before);
  assert.equal(await retryDraft(), false, 'nothing to retry');
  reply(p1, json({ entries: ['迟到的回复'] }));
  assert.equal(json(s.draft.goal), before, 'a reply to an already-finished request never lands');
});

test('transport failures land on the draft error bar, keep the draft and can be retried', async () => {
  const s = fresh();
  addDraftEntries('goal', '自己写的');
  injectReply = async () => { throw new Error('发送失败'); };
  assert.equal(await draftStep('goal', 'continue'), false);
  assert.deepEqual({ ...s.draftFailure }, { key: 'goal', mode: 'continue', entryId: null, reason: '', message: '发送失败' });
  assert.equal(s.status, 'error');
  assert.equal(s.claudeError, '');
  assert.equal(S.analyzing, false);
  assert.equal(s.runningDraft, null);
  assert.equal(s.guide.goal, '1. 自己写的');

  injectReply = async () => ({ ok: true });
  assert.equal(await retryDraft(), true);
  const p2 = last('terminalInject');
  onEvent({ type: 'discussion', sessionId: s.claudeId, requestId: p2.requestId, ok: false, error: '等待回复超时' });
  assert.equal(s.draftFailure.message, '等待回复超时');
  assert.equal(s.draftFailure.mode, 'continue');
  assert.equal(s.status, 'error');

  assert.equal(await retryDraft(), true);
  reply(last('terminalInject'), json({ entries: ['重试后新增的一条'] }));
  assert.deepEqual(s.draft.goal.entries.map(e => e.parts[0].text), ['自己写的', '重试后新增的一条']);
  assert.equal(s.draftFailure, null);
  assert.equal(s.status, 'idle');

  assert.equal(await draftStep('goal', 'rewrite', { entryId: 'e1', reason: '太笼统' }), true);
  onEvent({ type: 'discussion', sessionId: s.claudeId, requestId: last('terminalInject').requestId, ok: true, text: '' });
  assert.equal(s.draftFailure.mode, 'rewrite', 'a rewrite failure remembers the entry and the reason');
  assert.equal(s.draftFailure.entryId, 'e1');
  assert.equal(s.draftFailure.reason, '太笼统');
  assert.equal(s.status, 'idle');
  assert.equal(S.analyzing, false);
});

test('a seed reply never overwrites what the user wrote while waiting', async () => {
  const s = fresh();
  await draftStep('goal', 'seed');
  const p = last('terminalInject');
  addDraftEntries('goal', '等待时自己写的');
  reply(p, json({ entries: ['MaiLuo 起草的一条'], summary: '初始草稿' }));
  assert.deepEqual(s.draft.goal.entries.map(e => [e.origin, e.parts[0].text]),
    [['me', '等待时自己写的'], ['ai', 'MaiLuo 起草的一条']]);
  assert.equal(s.draft.goal.log[0].text, 'MaiLuo 新增了第 2 条，待你认可');
});

test('a rewrite is only a proposal until accepted; accepting keeps confirmed slot answers', async () => {
  const s = fresh();
  await seed('goal', [SLOT_ENTRY]);
  assert.equal(confirmDraftSlot('goal', 'e1', 1, '3 张'), true);
  assert.equal(s.guide.goal, '1. 单笔订单最多用3 张张券');
  const version = s.draft.goal.version;

  assert.equal(await draftStep('goal', 'rewrite', { entryId: 'e1', reason: '读起来不像一条规则' }), true);
  const p = last('terminalInject');
  assert.match(p.text, /^【需求草稿 · 需求目标 · 改写】/);
  assert.match(p.text, /我认为「需求目标」第 1 条不对。\n原条目：单笔订单最多用3 张张券\n哪里不对：读起来不像一条规则/);
  assert.deepEqual({ ...s.runningDraft }, { key: 'goal', mode: 'rewrite', entryId: 'e1' });

  const rewritten = { parts: ['每笔订单最多叠加 ', { question: '最多用几张券？', value: '3 张', options: ['3 张', '5 张'] }, ' 张优惠券，系统自动选最优组合'] };
  reply(p, json({ entries: [rewritten], summary: '改写' }));
  assert.equal(s.draft.goal.proposals.e1.parts[0].text, '每笔订单最多叠加');
  assert.equal(s.draft.goal.entries[0].parts[0].text, '单笔订单最多用', 'the original entry is untouched');
  assert.equal(s.guide.goal, '1. 单笔订单最多用3 张张券');
  assert.equal(s.draft.goal.version, version, 'a proposal is not a revision');
  assert.match(S.toast, /改写了第 1 条，请认可或还原/);

  assert.equal(acceptDraftRewrite('goal', 'e1'), true);
  const entry = s.draft.goal.entries[0];
  assert.equal(entry.parts[0].text, '每笔订单最多叠加');
  assert.equal(entry.parts[1].slot.answer, '3 张', 'a slot with the same question keeps the confirmed answer');
  assert.equal(entry.origin, 'ai');
  assert.equal(entry.confirmed, true);
  assert.equal(s.draft.goal.proposals.e1, undefined);
  assert.equal(s.draft.goal.version, version + 1);
  assert.equal(s.draft.goal.log[0].text, '你指出问题，改写了第 1 条');
  assert.equal(s.guide.goal, '1. 每笔订单最多叠加3 张张优惠券，系统自动选最优组合');
  assert.match(S.toast, /第 1 条已更新/);
  assert.equal(acceptDraftRewrite('goal', 'e1'), false, 'there is nothing left to accept');
});

test('a rewrite that opens a new question leaves the entry waiting for the user', async () => {
  const s = fresh();
  await seed('goal', ['订单按提交时间先后处理']);
  await draftStep('goal', 'rewrite', { entryId: 'e1', reason: '没说清并发的情形' });
  reply(last('terminalInject'), json({ entries: [{ parts: ['同一用户的订单按提交时间处理；不同用户之间 ', { question: '要不要保证先后？', options: ['保证', '不保证'], value: '不保证' }] }] }));
  acceptDraftRewrite('goal', 'e1');
  const entry = s.draft.goal.entries[0];
  assert.equal(entry.confirmed, false);
  assert.equal(entryTag(entry).kind, 'ai');
  assert.equal(isPending(entry), true);
  assert.equal(s.guide.goal, '1. 同一用户的订单按提交时间处理；不同用户之间不保证（待确认）');
});

test('rejecting a rewrite restores the original and records an objection that later requests carry', async () => {
  const s = fresh();
  await seed('goal', ['提供部门的停用功能']);
  await draftStep('goal', 'rewrite', { entryId: 'e1', reason: '停用会让历史单据对不上部门' });
  reply(last('terminalInject'), json({ entries: ['删除部门时一并归档它的历史单据'] }));
  assert.equal(s.draft.goal.version, 1);
  assert.equal(rejectDraftRewrite('goal', 'e1'), true);
  assert.equal(s.draft.goal.proposals.e1, undefined);
  assert.equal(s.guide.goal, '1. 提供部门的停用功能');
  assert.equal(s.draft.goal.version, 1, 'rejecting is not a revision of the draft');
  assert.deepEqual(JSON.parse(json(s.draft.goal.objections)), [{ entryId: 'e1', reason: '停用会让历史单据对不上部门', proposalText: '删除部门时一并归档它的历史单据', at: s.draft.goal.objections[0].at }]);
  assert.equal(rejectDraftRewrite('goal', 'e1'), false);

  await draftStep('exceptions', 'seed');
  assert.match(last('terminalInject').text, /【用户否决过的改写】[^\n]*\n- 需求目标：停用会让历史单据对不上部门（被否决的改写：删除部门时一并归档它的历史单据）/);
});

test('a rewrite that returns nothing usable fails, and one whose entry was deleted meanwhile is dropped', async () => {
  const s = fresh();
  await seed('goal', ['原条目一', '原条目二']);
  await draftStep('goal', 'rewrite', { entryId: 'e1', reason: '太笼统' });
  reply(last('terminalInject'), json({ entries: [] }));
  assert.equal(s.draftFailure.message, '模型没有返回改写后的条目。第 1 条没有变化。');
  assert.equal(s.draftFailure.entryId, 'e1');

  await draftStep('goal', 'rewrite', { entryId: 'e2', reason: '太笼统' });
  const p = last('terminalInject');
  removeDraftEntry('goal', 'e2');
  reply(p, json({ entries: ['不会落地的改写'] }));
  assert.equal(json(s.draft.goal.proposals), '{}');
  assert.equal(S.toast, '这一条已经删除，改写没有应用');
  assert.equal(s.status, 'idle');
});

test('confirming a slot fills its box; the entry is confirmed once no slot is open', async () => {
  const s = fresh();
  await seed('goal', [{ parts: ['部门树默认展开到 ', { question: '默认展开几层？', value: '第 1 层' }, '，停用的部门 ', { question: '谁还能看到？', options: ['仅管理员', '所有人'] }] }]);
  const entry = () => s.draft.goal.entries[0];
  assert.equal(entryTag(entry()).kind, 'ai', 'a slot with an inferred value reads as an AI inference');
  assert.equal(confirmDraftSlot('goal', 'e1', 0, 'x'), false, 'a text part is not a slot');
  assert.equal(confirmDraftSlot('goal', 'e1', 4, 'x'), false, 'out of range');
  assert.equal(confirmDraftSlot('goal', 'e1', 1, '   '), false, 'an empty answer leaves the slot open');
  assert.equal(confirmDraftSlot('goal', 'e404', 1, '第 2 层'), false);

  assert.equal(confirmDraftSlot('goal', 'e1', 1, '  第 2 层 '), true);
  assert.equal(entry().parts[1].slot.answer, '第 2 层');
  assert.equal(entry().confirmed, false, 'one slot is still open');
  assert.equal(confirmDraftSlot('goal', 'e1', 1, '第 3 层'), false, 'a confirmed slot is no longer open');
  assert.equal(entryTag(entry()).kind, 'wait', 'with no inferred value left, the entry waits for the user');
  assert.equal(s.guide.goal, '1. 部门树默认展开到第 2 层，停用的部门待确认（谁还能看到？）');
  assert.equal(s.draft.goal.log[0].text, '你确认了第 1 条：默认展开几层？');

  assert.equal(confirmDraftSlot('goal', 'e1', 3, '仅管理员'), true);
  assert.equal(entry().confirmed, true);
  assert.equal(entryTag(entry()).kind, 'done');
  assert.equal(pendingCount(s.draft), 0);
  assert.equal(stepCountLabel(s.draft.goal), '1 条');
  assert.equal(s.guide.goal, '1. 部门树默认展开到第 2 层，停用的部门仅管理员');
  assert.equal(s.draft.goal.version, 3);
});

test('entries without a slot can be edited; entries with a slot go through rewrite instead', async () => {
  const s = fresh();
  await seed('goal', ['没有方框的一条', SLOT_ENTRY]);
  assert.equal(editDraftEntry('goal', 'e2', '直接改'), false, 'entries with a slot cannot be edited in place');
  assert.equal(editDraftEntry('goal', 'e1', '   '), false);
  assert.equal(editDraftEntry('goal', 'e1', '  改过的一条\n第二行  '), true);
  assert.equal(json(canon(s.draft.goal.entries[0])), json(canon({ id: 'e1', origin: 'me', confirmed: true, parts: [{ text: '改过的一条 第二行' }] })));
  assert.equal(entryTag(s.draft.goal.entries[0]).kind, 'me');
  assert.equal(s.draft.goal.version, 2);
  assert.equal(s.draft.goal.log[0].text, '你修改了第 1 条');
  assert.equal(s.guide.goal, '1. 改过的一条 第二行\n2. 单笔订单最多用3 张（待确认）张券');

  s.draft.goal.proposals.e1 = { parts: [{ text: '旧的改写建议' }], reason: 'r', at: 'x' };
  editDraftEntry('goal', 'e1', '再改一次');
  assert.equal(s.draft.goal.proposals.e1, undefined, 'editing drops a pending proposal for the same entry');
  assert.equal(editDraftEntry('goal', 'e404', 'x'), false);
});

test('deleting an entry drops its proposal, empties the guide with the step, and can be undone once', async () => {
  const s = fresh();
  addDraftEntries('goal', '第一条\n第二条');
  addDraftEntries('flow', '主流程');
  assert.equal(isDiscussionComplete(s), false);
  s.draft.goal.proposals.e1 = { parts: [{ text: '建议' }], reason: 'r', at: 'x' };
  assert.equal(removeDraftEntry('goal', 'e1'), true);
  assert.deepEqual(s.draft.goal.entries.map(e => e.id), ['e2']);
  assert.equal(s.draft.goal.proposals.e1, undefined);
  assert.equal(s.guide.goal, '1. 第二条');
  assert.equal(s.draft.goal.log[0].text, '你删除了第 1 条');
  assert.equal(S.toast, '已删除第 1 条');
  assert.equal(S.toastAction.label, '撤销');
  assert.equal(removeDraftEntry('goal', 'e1'), false, 'already gone');

  assert.equal(undoRemoveDraftEntry(), true);
  assert.deepEqual(s.draft.goal.entries.map(e => [e.id, e.parts[0].text]), [['e1', '第一条'], ['e2', '第二条']]);
  assert.equal(s.draft.goal.log[0].text, '你撤销了删除');
  assert.equal(undoRemoveDraftEntry(), false, 'the undo is consumed');

  removeDraftEntry('goal', 'e2');
  removeDraftEntry('goal', 'e1');
  assert.equal(s.draft.goal.entries.length, 0);
  assert.equal(s.guide.goal, '');
  assert.equal(stepCountLabel(s.draft.goal), '未起草');

  const b = fresh('B');
  addDraftEntries('flow', 'B 的流程');
  removeDraftEntry('flow', 'e1');
  switchSession(s.id);
  assert.equal(undoRemoveDraftEntry(), false, 'an undo belongs to the requirement it was made in');
  assert.equal(b.draft.flow.entries.length, 0);
});

test('「没问题」 confirms an AI entry that has no slot', async () => {
  const s = fresh();
  await seed('goal', ['MaiLuo 写的一条']);
  assert.equal(entryTag(s.draft.goal.entries[0]).kind, 'new');
  assert.equal(confirmDraftEntry('goal', 'e1'), true);
  assert.equal(s.draft.goal.entries[0].confirmed, true);
  assert.equal(entryTag(s.draft.goal.entries[0]).kind, 'done');
  assert.equal(s.draft.goal.version, 2);
  assert.equal(s.draft.goal.log[0].text, '你认可了第 1 条');
  assert.equal(confirmDraftEntry('goal', 'e1'), false, 'already confirmed');
});

test('cancelling a draft request stops waiting, and its late reply never lands', async () => {
  const s = fresh();
  const pending = deferred(); injectReply = () => pending.promise;
  const running = draftStep('goal', 'seed');
  const p = last('terminalInject');
  assert.equal(s.status, 'running');
  cancelAnalysis();
  assert.deepEqual(last('terminalCancel'), { sessionId: s.claudeId, requestId: p.requestId });
  pending.resolve({ ok: true }); await running;
  assert.equal(s.status, 'idle');
  assert.equal(s.runningDraft, null);
  assert.equal(s.draftFailure, null, 'stopping is not an error');
  assert.equal(s.claudeError, '');
  assert.equal(S.analyzing, false);
  reply(p, json({ entries: ['迟到的起草'] }));
  assert.equal(s.draft.goal.entries.length, 0);
  assert.equal(s.guide.goal, '');
});

test('cancel then retry ignores the obsolete IPC failure and late results', async () => {
  const s = fresh();
  addDraftEntries('goal', '已有');
  const old = deferred(); injectReply = () => old.promise;
  const submitting = draftStep('goal', 'continue');
  const p1 = last('terminalInject');
  cancelAnalysis();
  injectReply = async () => ({ ok: true });
  await draftStep('goal', 'continue');
  const p2 = last('terminalInject');
  assert.notEqual(p2.requestId, p1.requestId);
  old.resolve({ ok: false, error: '旧 IPC 错误' }); await submitting;
  reply(p1, json({ entries: ['过期回复'] }));
  assert.equal(s.runningRequestId, p2.requestId);
  assert.equal(s.status, 'running');
  assert.equal(s.draftFailure, null);
  assert.equal(s.draft.goal.entries.length, 1);
  reply(p2, json({ entries: ['本次新增'] }));
  assert.deepEqual(s.draft.goal.entries.map(e => e.parts[0].text), ['已有', '本次新增']);
});

for (const action of ['switch', 'create', 'delete', 'reset']) {
  test(`${action} invalidates a pending draft request and ignores its late reply`, async () => {
    const s = fresh('A'); addDraftEntries('goal', 'A 的草稿');
    const b = fresh('B'); switchSession(s.id); ready();
    await draftStep('goal', 'continue'); const p = last('terminalInject');
    if (action === 'switch') switchSession(b.id);
    if (action === 'create') createRequirement('C');
    if (action === 'delete') deleteRequirement(s.id);
    if (action === 'reset') resetWorkflow();
    reply(p, json({ entries: ['不应回填的迟到回复'] }));
    assert.equal(s.runningRequestId, null);
    assert.equal(s.runningDraft, null);
    assert.equal(S.analyzing, false);
    assert.equal(b.draft.goal.entries.length, 0);
    if (action === 'reset') { assert.equal(s.guide.goal, '', 'reset clears the discussion draft'); assert.equal(s.draft.goal.entries.length, 0); }
    else { assert.equal(s.guide.goal, '1. A 的草稿', 'cancel/switch/create/delete must preserve the draft'); assert.equal(s.draft.goal.entries.length, 1); }
  });
}

test('reset clears the whole requirement and starts a fresh Pi session', async () => {
  const s = fresh('完整清空');
  const oldClaudeId = s.claudeId;
  await seed('goal', ['目标一', SLOT_ENTRY]);
  addDraftEntries('flow', '流程'); s.guideStep = 2;
  s.draft.goal.objections.push({ entryId: 'e1', reason: 'r', proposalText: 'p', at: 'x' });
  s.profile.goal = '画像目标'; s.profile.acceptance = ['验收'];
  s.openQuestions = ['未决问题']; s.notes = '备注';
  s.stages.bizFlow = { data: { title: '流程' }, confirmed: true, updatedAt: 'x' };
  s.status = 'done';

  resetWorkflow();

  assert.equal(s.stage, 'discuss');
  assert.deepEqual(Object.keys(s.stages), ['dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
  assert.equal(s.stages.bizFlow.data, null);
  assert.equal(s.stages.bizFlow.confirmed, false);
  assert.equal(json(s.guide), json(createEmptyGuide()));
  assert.equal(json(s.draft), json(createEmptyDraft(GUIDE_KEYS)), 'entries, proposals, objections and the revision log all go');
  assert.equal(s.runningDraft, null);
  assert.equal(s.draftFailure, null);
  assert.equal(s.guideStep, 0);
  assert.equal(s.profile.goal, '');
  assert.deepEqual([...s.profile.acceptance], []);
  assert.deepEqual([...s.openQuestions], []);
  assert.equal(s.notes, '');
  assert.equal(s.status, 'idle');
  assert.equal(s.runningRequestId, null);
  assert.notEqual(s.claudeId, oldClaudeId, 'a fresh session prevents --resume from restoring the old transcript');
});

test('switching during pending IPC must not change the selected step of either requirement', async () => {
  const a = fresh('A'); addDraftEntries('goal', 'A回答');
  const b = fresh('B'); switchSession(a.id); ready();
  const pending = deferred(); injectReply = () => pending.promise;
  const submitting = draftStep('flow', 'seed');
  switchSession(b.id); pending.resolve({ ok: true }); await submitting;
  assert.equal(b.guideStep, 0);
  assert.equal(a.guideStep, 0);
});

test('selecting a step is remembered per requirement', () => {
  const s = fresh();
  assert.equal(selectDraftStep('flow'), true);
  assert.equal(s.guideStep, 1);
  assert.equal(selectDraftStep('background'), false);
  assert.equal(s.guideStep, 1);
});

test('digest empty arrays clear stale items and failures are visible and retryable', async () => {
  const s = fresh();
  for (const key of GUIDE_KEYS) addDraftEntries(key, '已定稿');
  s.profile.acceptance = ['旧验收']; s.openQuestions = ['旧问题'];
  await runStage('digest');
  done(last('terminalAnalyze'), { goal: '新目标', acceptance: [], openQuestions: [] });
  assert.deepEqual([...s.profile.acceptance], []); assert.deepEqual([...s.openQuestions], []);
  analyzeReply = async () => { throw new Error('IPC 断开'); };
  await runStage('digest');
  assert.equal(s.status, 'error');
  assert.match(s.claudeError, /IPC 断开/);
  assert.equal(S.analyzing, false);
  analyzeReply = async () => ({ ok: true });
  await runStage('digest');
  const p = last('terminalAnalyze');
  onEvent({ type: 'analysis', stage: 'digest', sessionId: s.claudeId, requestId: p.requestId, error: '提炼超时' });
  assert.equal(s.status, 'error'); assert.equal(s.claudeError, '提炼超时');
});

/* ---------------- 提炼画像门禁：四步草稿全部定稿 ---------------- */

test('digest is locked until all four drafts are finalized; open boxes and unconfirmed AI entries both block', async () => {
  const s = fresh();
  assert.equal(digestBlockReason(s), '「需求目标」「主流程场景」「异常与边界」「非功能约束」还没有草稿');
  await runStage('digest');
  assert.equal(count('terminalAnalyze'), 0, 'digest is blocked at the store level');
  assert.match(S.toast, /四步草稿全部定稿后才能提炼画像：.*还没有草稿/);

  addDraftEntries('goal', '自己写的目标');
  assert.equal(digestBlockReason(s), '「主流程场景」「异常与边界」「非功能约束」还没有草稿');

  // 其余三步让 MaiLuo 起草，每条都留一个方框：四步都有草稿，但都还没定稿。
  const boxed = [{ parts: ['一条规则，其中 ', { question: '这一点怎么定？', value: 'MaiLuo 的推断' }, ' 由你确认'] }];
  for (const key of ['flow', 'exceptions', 'nonfunc']) await seed(key, boxed);
  assert.equal(isDiscussionComplete(s), true, 'every step has a draft, so the database design gate is open');
  setStage('dbDesign');
  assert.equal(s.stage, 'dbDesign');
  backToDiscussion();
  assert.equal(s.stage, 'discuss');
  assert.equal(digestBlockReason(s), '还有 3 条等你确认');
  await runStage('digest');
  assert.equal(count('terminalAnalyze'), 0, 'a profile cannot be distilled while boxes are open');
  assert.match(S.toast, /还有 3 条等你确认/);

  for (const key of ['flow', 'exceptions', 'nonfunc']) assert.equal(confirmDraftSlot(key, 'e1', 1, '就按推断'), true);
  assert.equal(digestBlockReason(s), '');
  assert.equal(pendingCount(s.draft), 0);

  // 续写带来的「AI 新增」同样要等认可。
  await draftStep('goal', 'continue');
  reply(last('terminalInject'), json({ entries: ['MaiLuo 补的一条'] }));
  assert.equal(digestBlockReason(s), '还有 1 条等你确认');
  await runStage('digest');
  assert.equal(count('terminalAnalyze'), 0);
  assert.equal(confirmDraftEntry('goal', 'e2'), true);

  await runStage('digest');
  const p = last('terminalAnalyze');
  assert.equal(p?.stage, 'digest', 'the request goes through once every step is finalized');
  assert.match(p.context.notes, /【异常与边界】1\. 一条规则，其中就按推断由你确认/, 'the profile is distilled from the finalized draft');
});

test('unknown IDs and wrong result kinds cannot finish or mutate a pending request', async () => {
  const s = fresh();
  for (const key of GUIDE_KEYS) addDraftEntries(key, '已定稿');
  await runStage('digest'); const p = last('terminalAnalyze');
  onEvent({ type: 'analysis', stage: 'digest', sessionId: 'unknown', requestId: p.requestId, ok: true, data: { goal: '污染' } });
  done({ ...p, requestId: 'obsolete' }, { goal: '污染' });
  done({ ...p, requestId: undefined }, { goal: '污染' });
  reply(p, 'wrong event kind');
  assert.equal(s.profile.goal, '');
  assert.equal(S.analyzing, true);
  done(p, { goal: '正确', acceptance: [], openQuestions: [] });
  assert.equal(s.profile.goal, '正确');
  assert.equal(s.draftFailure, null, 'a digest request never touches the draft error state');

  await draftStep('goal', 'continue'); const d = last('terminalInject');
  done(d, { goal: '污染' });
  onEvent({ type: 'discussion', sessionId: s.claudeId, requestId: 'obsolete', ok: true, text: json({ entries: ['污染'] }) });
  assert.equal(s.draft.goal.entries.length, 1);
  assert.equal(S.analyzing, true);
});

test('switch immediately saves the selected requirement and its draft before reload', async () => {
  const a = fresh('A');
  await seed('goal', ['保留 A 的草稿', SLOT_ENTRY]);
  const b = fresh('B');
  saved = null;
  switchSession(a.id);
  assert.equal(saved?.activeId, a.id, 'switch must send its snapshot before a renderer reload can lose the debounce');
  const row = saved.sessions.find(x => x.id === a.id);
  assert.deepEqual(row.draft.goal.entries.map(e => e.parts[0].text), ['保留 A 的草稿', '单笔订单最多用']);
  assert.equal(row.guide.goal, '1. 保留 A 的草稿\n2. 单笔订单最多用3 张（待确认）张券');
  assert.equal(row.draft.goal.version, 1);
  assert.equal(saved.sessions.find(x => x.id === b.id).guide.goal, '');
});

test('persisted sessions keep draft and daemon identity while clearing transient operations', async () => {
  const s = fresh();
  s.daemonRequirementId = 'req-daemon-77';
  await seed('goal', ['保留草稿']);
  await draftStep('goal', 'continue');
  reply(last('terminalInject'), '不是 JSON');
  for (const key of ['flow', 'exceptions', 'nonfunc']) addDraftEntries(key, '已定稿');
  await runStage('digest');
  await sleep(400);
  const row = saved.sessions.find(x => x.id === s.id);
  assert.equal(row.status, 'idle');
  assert.ok(!row.runningRequestId, 'request tokens are transient, not resumable work');
  assert.equal('runningDraft' in row, false);
  assert.equal('draftFailure' in row, false, 'the error bar is not restored after a reload');
  for (const key of ['guideTextDrafts', 'replies', 'questionDrafts']) assert.equal(key in row, false, `${key} is no longer persisted`);
  assert.deepEqual(row.draft.goal.entries.map(e => e.parts[0].text), ['保留草稿']);
  assert.equal(row.guide.goal, '1. 保留草稿');
  const again = canonicalizeSessions(JSON.parse(json(saved.sessions)), { root: 'D:/p', activeId: saved.activeId }).sessions[0];
  assert.equal(json(canon(again.draft)), json(canon(s.draft)), 'what is saved loads back as the same draft');
  assert.equal(json(canon(again.guide)), json(canon(s.guide)));
  assert.equal(again.daemonRequirementId, 'req-daemon-77');
});

test('usage events update the active session without a tracked request and reset on session transitions', () => {
  const a = fresh('A');
  const b = fresh('B');
  switchSession(a.id);
  const usageA = { contextTokens: 12000, inputTokens: 2000, cacheReadTokens: 9000, cacheCreationTokens: 1000, outputTokens: 300, model: 'claude' };
  onEvent({ type: 'usage', sessionId: a.claudeId, usage: usageA });
  assert.deepEqual({ ...S.contextUsage }, usageA, 'usage events have no requestId and must still update the active session');
  onEvent({ type: 'usage', sessionId: b.claudeId, usage: { contextTokens: 99999 } });
  assert.deepEqual({ ...S.contextUsage }, usageA, 'usage from an inactive session must not overwrite the active session');
  switchSession(b.id);
  assert.equal(S.contextUsage, null, 'switching requirements must clear previous context usage');
  onEvent({ type: 'usage', sessionId: b.claudeId, usage: { contextTokens: 5000 } });
  resetWorkflow();
  assert.equal(S.contextUsage, null, 'resetting a requirement must clear context usage');
  onEvent({ type: 'usage', sessionId: b.claudeId, usage: { contextTokens: 4000 } });
  deleteRequirement(b.id);
  assert.equal(S.contextUsage, null, 'deleting the active requirement must clear context usage');
});

for (const delay of [0, 130]) {
  test(`cancel during terminal ${delay ? 'settling' : 'readiness'} prevents later injection`, async () => {
    const s = fresh();
    for (const key of GUIDE_KEYS) addDraftEntries(key, '已定稿');
    S.terminal.alive = delay > 0;
    const running = runStage('digest');
    await sleep(delay);
    cancelAnalysis(); ready(); await running;
    assert.equal(count('terminalAnalyze'), 0, 'canceled work must not send after readiness');
    assert.equal(s.status, 'idle');
    assert.equal(s.runningRequestId, null);
  });
}

/* ---------------- v1.2：数据库表设计（dbDesign） ---------------- */

const DB = {
  dialect: 'mysql', summary: '下单叠加优惠券',
  tables: [
    { id: 't_sku', name: 't_sku', comment: '商品', purpose: '', status: 'existing', fields: [{ name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: false, comment: '主键' }], indexes: [] },
    { id: 't_order', name: 't_order', comment: '订单', purpose: '', status: 'new', fields: [
      { name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: false, comment: '主键' },
      { name: 'sku_id', type: 'BIGINT', nullable: false, default: '', pk: false, autoIncrement: false, unique: false, comment: '商品' }],
      indexes: [{ name: 'idx_sku', columns: ['sku_id'], unique: false }] }
  ],
  relations: [{ id: 'rel_order_sku', from: { table: 't_order', columns: ['sku_id'] }, to: { table: 't_sku', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '' }],
  openQuestions: []
};

/* ---------------- v1.2：门禁——需求讨论完成后才能进行数据库设计（FR-4a） ---------------- */

const FULL_GUIDE = { goal: '下单可用券', flow: '下单选券', exceptions: '无券不可用', nonfunc: '响应 1s 内' };
/** 用自己写的条目把四步填满（自己写的条目不需要认可）。 */
const fillGuide = (s, except = null) => {
  for (const [k, v] of Object.entries(FULL_GUIDE)) if (k !== except) addDraftEntries(k, v);
  return s;
};

test('dbDesign tab and generation are locked until every step has a draft, even one that is not finalized', async () => {
  const s = fresh();
  assert.equal(s.stage, 'discuss');
  setStage('dbDesign');
  assert.equal(s.stage, 'discuss', 'incomplete discussion cannot enter the tab');
  assert.match(S.toast, /请先完成需求讨论/);
  await runStage('dbDesign');
  assert.equal(last('terminalAnalyze'), undefined, 'generation is blocked at the store level');
  await adjustDbDesign('加个字段');
  assert.equal(last('terminalAnalyze'), undefined, 'adjustment is blocked too (inherits the runStage guard)');

  fillGuide(s, 'nonfunc');
  setStage('dbDesign');
  assert.equal(s.stage, 'discuss', 'three steps out of four is still locked');
  // 最后一步由 MaiLuo 起草，还带着方框：数据库设计的门禁只看四步有没有草稿，不看是否定稿。
  await seed('nonfunc', [{ parts: ['下单接口 P95 在 ', { question: '要求多快？', value: '300ms' }, ' 以内'] }]);
  assert.equal(pendingCount(s.draft), 1);
  setStage('dbDesign');
  assert.equal(s.stage, 'dbDesign', 'entering is allowed once every step has a draft');
  await runStage('dbDesign');
  const p = last('terminalAnalyze');
  assert.equal(p?.stage, 'dbDesign', 'generation request goes through after the gate opens');
  assert.match(p.context.notes, /【非功能约束】1\. 下单接口 P95 在300ms（待确认）以内/, 'unconfirmed boxes are spelled out in the mirror');
  done(p, DB);
  assert.ok(s.stages.dbDesign.data, 'result lands');
});

test('a session with an already-generated design stays on its tab, but the store still blocks regeneration once the discussion is emptied', async () => {
  const s = fillGuide(fresh());
  setStage('dbDesign');
  await runStage('dbDesign');
  const p = last('terminalAnalyze');
  done(p, DB);
  assert.ok(s.stages.dbDesign.data);
  removeDraftEntry('nonfunc', 'e1');   // 讨论被清空（删除了这一步最后一条）
  assert.equal(s.guide.nonfunc, '');
  // 已经在 dbDesign 时不会被自动踢走，已有的表设计还能看。
  assert.equal(s.stage, 'dbDesign');
  const before = count('terminalAnalyze');
  setStage('dbDesign');
  await runStage('dbDesign');
  // FR-4a 要求「已有表设计的会话不受回溯影响，Tab 仍可进入、可重新生成」；当前门禁只看讨论是否完整，
  // 属于既有偏差（本次不改数据库设计流程），这里如实记录，避免测试假通过。
  assert.equal(count('terminalAnalyze'), before, 'the current guard still refuses a regeneration');
});

test('retry is refused with a reason when the draft moved on, instead of leaving a dead error bar', async () => {
  const s = fresh();
  assert.equal(await draftStep('goal', 'seed'), true);
  reply(last('terminalInject'), '抱歉，我无法完成这个请求。');
  assert.match(s.draftFailure.message, /没有返回可解析的草稿/);
  addDraftEntries('goal', '我自己写的一条');
  assert.equal(await retryDraft(), false);
  assert.equal(s.draftFailure, null, 'the error bar goes away instead of pointing at a request that cannot be sent');
  assert.match(S.toast, /已经有草稿/);
  assert.equal(count('terminalInject'), 1, 'no request is sent');
});

test('each delete toast undoes its own entry, and a new entry never reuses a pending undo id', async () => {
  const s = fresh();
  await seed('goal', ['甲', '乙', '丙']);
  removeDraftEntry('goal', 'e3');
  const undoFirst = S.toastAction;
  addDraftEntries('goal', '丁');
  assert.ok(!s.draft.goal.entries.some(entry => entry.id === 'e3'), 'the id of an entry that can still be undone is reserved');
  removeDraftEntry('goal', 'e2');
  const undoSecond = S.toastAction;
  undoFirst.run();
  undoSecond.run();
  const texts = s.draft.goal.entries.map(entry => entry.parts.map(part => part.text || part.slot?.value || '').join(''));
  assert.deepEqual([...texts].sort(), ['丙', '乙', '丁', '甲'].sort(), 'both deletions come back, each through its own toast');
  const ids = s.draft.goal.entries.map(entry => entry.id);
  assert.equal(new Set(ids).size, ids.length, 'ids stay unique after the undo');
});

test('dbDesign is the second tab: stage switch, generation payload, result landing and dialect sync', async () => {
  const s = fillGuide(fresh());
  setStage('dbDesign');
  assert.equal(s.stage, 'dbDesign');
  S.dbDialect = 'postgresql';
  await runStage('dbDesign');
  const p = last('terminalAnalyze');
  assert.equal(p.stage, 'dbDesign');
  assert.equal(s.stage, 'dbDesign', 'generation keeps the tab');
  assert.equal(p.context.dbDialect, 'postgresql');
  assert.equal(p.context.dbDesign, undefined, 'plain generation carries no previous contract');
  assert.equal(p.context.dbAdjust, undefined);
  done(p, DB);
  assert.equal(s.stages.dbDesign.data.summary, '下单叠加优惠券');
  assert.equal(s.stages.dbDesign.confirmed, false);
  assert.equal(S.dbDialect, 'mysql', 'AI-detected dialect wins when a result arrives');
  assert.equal(S.dbSelected, 't_sku');
  assert.equal(S.dbChanges[s.id], null, 'first generation has nothing to diff against');
  assert.equal(S.dbManual[s.id], false);
  assert.match(S.toast, /数据库表设计已生成/);
  const p2 = last('terminalAnalyze');
  assert.equal(p2.sessionId, s.claudeId);
  backToDiscussion();
  assert.equal(s.stage, 'discuss');
  assert.match(S.toast, /已保留/);
});

test('adjust resends the current contract with the instruction and records a change summary', async () => {
  const s = fillGuide(fresh());
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: 'x' };
  await adjustDbDesign('   ');
  assert.equal(count('terminalAnalyze'), 0, 'blank instruction is rejected');
  const running = adjustDbDesign('订单增加退款状态字段');
  await running;
  const p = last('terminalAnalyze');
  assert.equal(p.context.dbAdjust, '订单增加退款状态字段');
  assert.equal(p.context.dbDesign.summary, '下单叠加优惠券');
  const next = structuredClone(DB);
  next.tables[1].fields.push({ name: 'refund_status', type: 'TINYINT', nullable: true, default: '0', pk: false, autoIncrement: false, unique: false, comment: '退款状态' });
  done(p, next);
  assert.deepEqual(S.dbChanges[s.id].summary.modifiedTables.map(m => m.id), ['t_order']);
  assert.deepEqual(S.dbChanges[s.id].summary.modifiedTables[0].addedFields, ['refund_status']);
  assert.equal(S.dbChanges[s.id].count, 1);
  dismissDbChanges();
  assert.equal(S.dbChanges[s.id], undefined);
});

test('manual edits mark the design as modified, drop confirmation and keep relations consistent', () => {
  const s = fresh();
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: true, updatedAt: 'x' };
  const c = s.stages.dbDesign.data;
  updateDbTable('t_order', { comment: '订单主表' });
  assert.equal(c.tables[1].comment, '订单主表');
  assert.equal(s.stages.dbDesign.confirmed, false, 'confirming state is dropped after a manual edit');
  assert.equal(S.dbManual[s.id], true);
  assert.match(S.toast, /需重新确认/);
  updateDbField('t_order', 'sku_id', { nullable: true, name: 'item_sku_id' });
  assert.equal(c.tables[1].fields[1].name, 'item_sku_id');
  assert.equal(c.tables[1].fields[1].nullable, true);
  assert.deepEqual(c.relations[0].from.columns, ['item_sku_id'], 'relations follow the rename');
  assert.deepEqual(c.tables[1].indexes[0].columns, ['item_sku_id']);
  addDbField('t_order', { name: 'remark', type: 'VARCHAR(255)' });
  assert.equal(c.tables[1].fields.at(-1).name, 'remark');
  assert.equal(c.tables[1].fields.at(-1).nullable, true);
  removeDbField('t_order', 'item_sku_id');
  assert.deepEqual(c.tables[1].indexes, [], 'index without columns is dropped');
  assert.deepEqual(c.relations, [], 'direct relation without columns is dropped');
  const t = addDbTable({ name: 't_refund', comment: '退款' });
  assert.equal(t.id, 't_refund');
  assert.equal(c.tables.length, 3);
  assert.equal(S.dbSelected, 't_refund');
  removeDbTable('t_refund');
  assert.equal(c.tables.length, 2);
  setDbDialect('postgresql');
  assert.equal(S.dbDialect, 'postgresql');
  assert.match(S.toast, /PostgreSQL/);
  setDbDialect('oracle');
  assert.equal(S.dbDialect, 'postgresql', 'unknown dialects are ignored');
});

test('moveDbField reorders fields with undo/redo and without fake diffs, while updateDbField records real diffs', () => {
  const s = fresh();
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: true, updatedAt: 'x' };
  const order = () => s.stages.dbDesign.data.tables[1].fields.map(f => f.name);
  assert.equal(moveDbField('t_order', 'id', -1), false, 'first field cannot move up');
  assert.equal(moveDbField('t_order', 'sku_id', 1), false, 'last field cannot move down');
  assert.equal(moveDbField('t_order', 'missing', 1), false, 'missing field is ignored');
  assert.equal(moveDbField('t_order', 'id', 0), false, 'zero delta is ignored');
  assert.equal(s.stages.dbDesign.confirmed, true, 'no-op moves keep confirmation');
  assert.equal(canUndoDb.value, false, 'no-op moves push no undo entry');

  assert.equal(moveDbField('t_order', 'sku_id', -1), true);
  assert.deepEqual(order(), ['sku_id', 'id']);
  assert.equal(s.stages.dbDesign.confirmed, false);
  assert.equal(S.dbManual[s.id], true);
  assert.equal(S.dbChanges[s.id], undefined, 'reordering alone does not create fake field diffs');

  assert.equal(undoDbEdit(), true);
  assert.deepEqual(order(), ['id', 'sku_id']);
  assert.equal(s.stages.dbDesign.confirmed, true);
  assert.equal(S.dbManual[s.id], false);

  assert.equal(redoDbEdit(), true);
  assert.deepEqual(order(), ['sku_id', 'id']);
  assert.equal(s.stages.dbDesign.confirmed, false);

  assert.equal(updateDbField('t_order', 'sku_id', { comment: '关联商品' }), true);
  assert.deepEqual(S.dbChanges[s.id]?.summary?.modifiedTables?.[0]?.modifiedFields, [
    { name: 'sku_id', changes: ['comment'] },
  ]);
  const clone = v => JSON.parse(JSON.stringify(v));
  const diffSnapshot = clone(S.dbChanges[s.id]);

  assert.equal(moveDbField('t_order', 'sku_id', 1), true);
  assert.deepEqual(order(), ['id', 'sku_id']);
  assert.deepEqual(clone(S.dbChanges[s.id]), diffSnapshot, 'reordering after edit keeps the real diff intact');

  assert.equal(undoDbEdit(), true);
  assert.deepEqual(order(), ['sku_id', 'id']);
  assert.deepEqual(clone(S.dbChanges[s.id]), diffSnapshot, 'undoing reorder preserves the real diff');

  assert.equal(undoDbEdit(), true);
  assert.equal(s.stages.dbDesign.data.tables[1].fields[0].comment, '商品');
  assert.equal(S.dbChanges[s.id], undefined, 'undoing edit restores the prior change state');
});

test('moveDbFieldTo jumps directly to target index as a single undo step without fake diffs', () => {
  const s = fresh();
  const data = structuredClone(DB);
  data.tables[1].fields.push(
    { name: 'coupon_count', type: 'INT', nullable: false, default: '0', pk: false, autoIncrement: false, unique: false, comment: '券数' },
    { name: 'refund_status', type: 'TINYINT', nullable: true, default: '', pk: false, autoIncrement: false, unique: false, comment: '退款状态' },
  );
  s.stages.dbDesign = { data, confirmed: true, updatedAt: 'x' };
  const order = () => s.stages.dbDesign.data.tables[1].fields.map(f => f.name);

  assert.equal(moveDbFieldTo('t_order', 'id', 0), false, 'same index is a no-op');
  assert.equal(moveDbFieldTo('t_order', 'missing', 1), false, 'missing field is ignored');
  assert.equal(moveDbFieldTo('t_order', 'id', Number.NaN), false, 'non-finite index is ignored');
  assert.equal(s.stages.dbDesign.confirmed, true);

  assert.equal(moveDbFieldTo('t_order', 'refund_status', 1), true);
  assert.deepEqual(order(), ['id', 'refund_status', 'sku_id', 'coupon_count']);
  assert.equal(s.stages.dbDesign.confirmed, false);
  assert.equal(S.dbChanges[s.id], undefined, 'canvas drag reorder does not invent diffs');

  assert.equal(undoDbEdit(), true);
  assert.deepEqual(order(), ['id', 'sku_id', 'coupon_count', 'refund_status'], 'single undo reverts multi-slot jump');
  assert.equal(s.stages.dbDesign.confirmed, true);

  assert.equal(redoDbEdit(), true);
  assert.deepEqual(order(), ['id', 'refund_status', 'sku_id', 'coupon_count']);

  // Out-of-bounds target index clamps to ends cleanly.
  assert.equal(moveDbFieldTo('t_order', 'id', 99), true);
  assert.deepEqual(order(), ['refund_status', 'sku_id', 'coupon_count', 'id']);
});

test('dbDesign field diffs persist on the slot across canonicalization and schema baseline caches only valid results', async () => {
  const s = fresh();
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: 'x' };
  updateDbField('t_order', 'sku_id', { comment: '关联商品' });
  assert.ok(s.stages.dbDesign.changes?.summary, 'manual edit stores changes on the persisted slot');
  const canonRes = canonicalizeSessions([JSON.parse(JSON.stringify(s))], { root: 'D:/p', activeId: s.id });
  assert.deepEqual(canonRes.sessions[0].stages.dbDesign.changes.summary.modifiedTables, [
    { id: 't_order', addedFields: [], removedFields: [], modifiedFields: [{ name: 'sku_id', changes: ['comment'] }] },
  ]);

  dismissDbChanges();
  assert.equal(S.dbChanges[s.id], undefined);
  assert.equal(s.stages.dbDesign.changes, undefined, 'dismissing clears persisted changes too');

  // Failed index responses are not cached; valid existingSchema results are cached per root.
  workspaceIndexReply = async () => ({ ok: false, error: 'index unavailable' });
  assert.equal(await ensureDbSchemaBaseline({ projectRoot: 'D:/repo-a' }), null);
  assert.equal(Object.prototype.hasOwnProperty.call(S.dbSchemaByRoot, 'D:/repo-a'), false);
  const schema = { tables: [{ name: 'sys_user', fields: [], indexes: [] }], sources: [], sourcesCount: 1 };
  workspaceIndexReply = async () => ({ root: 'D:/repo-a', existingSchema: schema });
  assert.deepEqual(await ensureDbSchemaBaseline({ projectRoot: 'D:/repo-a' }), schema);
  assert.equal(count('workspaceIndex'), 2);
  assert.deepEqual(await ensureDbSchemaBaseline({ projectRoot: 'D:/repo-a' }), schema);
  assert.equal(count('workspaceIndex'), 2, 'cached schema avoids repeated IPC calls');
});

test('removing a referenced parent field drops the direct relation too, indirect relations survive', () => {
  const s = fresh();
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: 'x' };
  const c = s.stages.dbDesign.data;
  c.relations.push({ id: 'rel_indirect', from: { table: 't_order', columns: [] }, to: { table: 't_sku', columns: [] }, cardinality: 'N:M', kind: 'indirect', onDelete: 'none', desc: '' });
  removeDbField('t_sku', 'id');                 // 父表侧失去被引用字段
  assert.deepEqual(c.relations.map(r => r.id), ['rel_indirect'], 'only the direct relation is dropped');
});

test('completed implementation can be reconfirmed only against the same approved blueprint', async () => {
  const { canReconfirmImplementation, reconfirmImplementation, markStageFresh, stageStaleness } = await import('../src/store.js');
  const s = fillGuide(fresh());
  s.stages.dbDesign = {confirmed:true, data:structuredClone(DB)};
  s.stages.tasks = {confirmed:true, data:{tasks:[{id:'A',title:'建表',files:['schema.sql']}]}};
  const queue = {runId:'r1',workspace:{head:'a'.repeat(40)},tasks:[{taskId:'A',status:'done'}]};
  s.stages.implement = {data:{executionId:'r1',queue}};
  markStageFresh('implement');
  const original = json(s.stages.implement.lineage);
  assert.equal(canReconfirmImplementation(),false);
  s.stages.dbDesign.data.tables[0].comment = '修正示例';
  s.stages.dbDesign.confirmed = false;
  assert.equal(reconfirmImplementation(),false);
  s.stages.dbDesign.confirmed = true;
  s.stages.tasks.data.tasks[0].title = '替换表';
  assert.equal(reconfirmImplementation(),false);
  s.stages.tasks.data.tasks[0].title = '建表';
  queue.tasks[0].status = 'partial';
  assert.equal(reconfirmImplementation(),false);
  queue.tasks[0].status = 'done';
  assert.equal(reconfirmImplementation(),true);
  assert.equal(stageStaleness('implement').status,'fresh');
  assert.equal(s.stages.implement.confirmed,true);
  assert.equal(json(s.stages.implement.reviewedAgainst.original),original);
  assert.equal(count('runStart'),0);
});

test('queue owns its run across session switches, ignores stale events and cannot execute an unconfirmed blueprint', async () => {
  const a = fillGuide(fresh());
  a.stages.dbDesign = { confirmed: true, data: structuredClone(DB) };
  a.stages.tasks = { confirmed: false, data: { tasks: [{id:'A',title:'迁移',files:['schema.sql']}] } };
  assert.equal(await runStage('implement'), false);
  assert.equal(count('runStart'), 0);
  await confirmAndAdvance('tasks');
  runStartReply = async ({ runId }) => {
    onRunEvent({ runId, stage:'implement', type:'run:started', seq:1, taskQueue:true });
    return {ok:true, runId};
  };
  assert.equal(await runStage('implement'), true);
  const job = last('runStart');
  assert.ok(job.taskQueue);
  assert.equal(count('terminalAnalyze'), 0);
  assert.equal(await runStage('implement'), false);
  const b = fresh('其他需求');
  const event = {runId:job.runId, stage:'implement', taskQueue:true};
  const queue = {runId:job.runId, tasks:[{taskId:'A', status:'done'}]};
  onRunEvent({...event, type:'plan:progress', seq:3, queue});
  onRunEvent({...event, type:'plan:progress', seq:2, queue:{tasks:[]}});
  assert.equal(a.stages.implement.data.queue.tasks.length, 1);
  onRunEvent({...event, type:'run:completed', seq:4, data:{queue,results:[{taskId:'A',status:'done'}]}});
  assert.ok(a.stages.implement.confirmed);
  assert.equal(b.stages.implement.data, null);
  switchSession(a.id);
  resetWorkflow();
  onRunEvent({...event, type:'run:completed', seq:5, data:{queue}});
  assert.equal(a.stages.implement.data, null);
});

test('preflight approves selected files only and refuses a changed Git base', async () => {
  const { startImplementation, resolveImplementationPreflight, implementationPreflight } = await import('../src/store.js');
  const s = fillGuide(fresh());
  s.stages.dbDesign = {confirmed:true,data:structuredClone(DB)};
  s.stages.tasks = {confirmed:true,data:{tasks:[{id:'T4',title:'集成测试',files:['Test.java'],deps:[]}]}};
  const original = api.runPreflight;
  const suggestions = ['Ignored.java','BaseApiTest.java'].map(file => ({taskId:'T4',file}));
  try {
    for (const allow of [false,true]) {
      let checks = 0;
      api.runPreflight = async () => ({ok:true,base:(++checks===2 && !allow ? 'b' : 'a').repeat(40),suggestions});
      runStartReply = async p => ({ok:true,runId:p.runId});
      const pending = startImplementation();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(implementationPreflight.open,true);
      assert.equal(count('runStart'),0);
      resolveImplementationPreflight([1]);
      assert.equal(await pending,allow);
      assert.equal(checks,2);
      if (!allow) assert.deepEqual(s.stages.tasks.data.tasks[0].files,['Test.java']);
    }
    assert.deepEqual(last('runStart').stages.tasks.data.tasks[0].files,['Test.java','BaseApiTest.java']);
    assert.deepEqual(s.stages.tasks.history[0].data.tasks[0].files,['Test.java']);
  } finally { api.runPreflight = original; resolveImplementationPreflight(null); }
});

test('implementation preflight stops if another request starts while checking', async () => {
  const s = fillGuide(fresh());
  s.stages.dbDesign = {confirmed:true,data:structuredClone(DB)};
  s.stages.tasks = {confirmed:true,data:{tasks:[{id:'A',title:'修复',files:['test.js'],deps:[]}]}};
  const original = api.runPreflight;
  try {
    api.runPreflight = async input => {
      s.status = 'running';
      return original(input);
    };
    assert.equal(await runStage('implement'),false);
    assert.equal(count('runStart'),0);
    assert.equal(s.stages.implement.data,null);
  } finally { api.runPreflight = original; }
});

test('manual recovery rolls back rejected scope extension and keeps accepted task history', async ()=>{
  const s=fillGuide(fresh());
  s.stages.dbDesign={confirmed:true,data:structuredClone(DB)};
  s.stages.tasks={confirmed:true,data:{tasks:[{id:'A',title:'修复',files:['test.js'],deps:[]}]}};
  s.stages.implement={data:{queue:{runId:'old',workspace:{head:'a'.repeat(40)},tasks:[{taskId:'A',status:'partial'}]}}};
  api.supportsTaskRecovery=true;
  const opts={retryTaskId:'A',recovery:{mode:'adopt',check:'test',notes:'',extraFiles:['base.js']}};
  try {
    runStartReply=async()=>({ok:false,error:'rejected'});
    assert.equal(await runStage('implement',opts),false);
    assert.deepEqual(s.stages.tasks.data.tasks[0].files,['test.js']);
    runStartReply=async p=>({ok:true,runId:p.runId});
    assert.equal(await runStage('implement',opts),true);
    assert.deepEqual(last('runStart').stages.tasks.data.tasks[0].files,['test.js','base.js']);
    assert.deepEqual(s.stages.tasks.history[0].data.tasks[0].files,['test.js']);
  } finally {delete api.supportsTaskRecovery;}
});

test('reloading an interrupted implementation retains done tasks and retries only the interrupted task', async () => {
  const s = fillGuide(fresh());
  s.stages.dbDesign = { confirmed: true, data: structuredClone(DB) };
  s.stages.tasks = { confirmed: true, data: { tasks: [
    {id:'A',title:'迁移',files:['schema.sql']}, {id:'B',title:'查询',files:['query.js'],deps:['A']},
  ] } };
  s.stage = 'implement';
  const runId = 'lost-plan';
  const queue = { runId, workspace:{head:'a'.repeat(40)}, active: 1, tasks: [{taskId:'A',status:'done'}, {taskId:'B',status:'running'}] };
  s.stages.implement.data = { pending: true, executionId: runId, lastSeq: 4, queue };
  const load = api.loadSessions;
  api.loadSessions = async () => JSON.parse(json({sessions:[s], activeId:s.id}));
  api.runEvents = async p => {
    assert.deepEqual(p, {runId, sinceSeq:4});
    return [{seq:5, type:'run:failed', payload:{code:'DAEMON_RESTARTED'}}];
  };
  try {
    await initApp();
    await sleep(0);
    const data = activeSession().stages.implement.data;
    assert.equal(data.pending, false);
    assert.match(data.error, /重启/);
    assert.equal(data.queue.active, 0);
    assert.deepEqual(data.queue.tasks.map(t => t.status), ['done','canceled']);
    assert.equal(count('runStart'), 0);
    runStartReply = async p => ({ok:true,runId:p.runId});
    assert.equal(await runStage('implement', {retryTaskId:'B'}), true);
    assert.equal(last('runStart').resumeRunId, runId);
    assert.equal(last('runStart').retryTaskId, 'B');
  } finally {
    api.loadSessions = load;
    delete api.runEvents;
  }
});

test('code design gates generation, tracks stale plans and keeps design out of the requirement export', async () => {
  const { importLegacyCodeDesign, saveCodeDesign, stageStaleness, updateCodeDesignDraft } = await import('../src/store.js');
  const s = fresh('部门');
  const mixed = '# 部门管理\n\n## 功能需求\n筛选部门\n\n## 建议接口\nGET /api/departments\n\n## 验收标准\n保留上级';
  assert.ok(saveDiscussionDocument(mixed));
  assert.equal(confirmDiscussion(), false);
  assert.ok(importLegacyCodeDesign());
  assert.equal(importLegacyCodeDesign(), false);
  assert.equal(s.discussion.history[0].document, mixed);
  assert.doesNotMatch(s.discussion.document, /GET/);
  assert.ok(confirmDiscussion());
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: true };
  assert.equal(await runStage('tasks'), false);
  assert.equal(await startDaemonStageRun('tasks'), null);
  const design = '## 功能设计\n保留上级\n\n## 接口设计\nGET /api/departments';
  assert.ok(saveCodeDesign(design));
  assert.match(s.stages.codeDesign.history[0].data.document, /GET/);
  await confirmAndAdvance('codeDesign');
  assert.equal(s.stage, 'tasks');
  assert.ok(await runStage('tasks'));
  const request = last('terminalAnalyze');
  assert.equal(request.context.codeDesign.document, design);
  done(request,{ tasks:[{ id:'A', title:'查询', files:['a.js'], deps:[] }] });
  await confirmAndAdvance('tasks');
  assert.equal(s.stage,'implement');
  updateCodeDesignDraft('待核对');
  assert.equal(await runStage('implement'),false);
  updateCodeDesignDraft(null);
  assert.ok(await exportRepoSpec('split-spec'));
  const payload = last('repoExport');
  assert.doesNotMatch(payload.draftText,/GET/);
  assert.equal(payload.codeDesign.document, design);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mailuo-design-'));
  try {
    await exportRequirementToRepo({...payload,repoRoot:root});
    const dir = path.join(root,'.mailuo','reqs','split-spec');
    assert.doesNotMatch(await fs.readFile(path.join(dir,'spec.md'),'utf8'),/GET/);
    assert.equal((await fs.readFile(path.join(dir,'code-design.md'),'utf8')).trim(), design);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
  assert.ok(saveCodeDesign(design + ' 修改'));
  assert.equal(s.stages.tasks.confirmed,false);
  await confirmAndAdvance('codeDesign');
  assert.equal(stageStaleness('tasks').status,'stale');
  await confirmAndAdvance('tasks');
  assert.equal(s.stage,'tasks');
  assert.equal(s.stages.tasks.confirmed,false);
});

test('confirming the table design advances to code design without auto-starting generation', async () => {
  const s = fresh();
  s.stage = 'dbDesign';
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: null };
  await confirmAndAdvance('dbDesign');
  assert.equal(s.stages.dbDesign.confirmed, true);
  assert.equal(s.stage, 'codeDesign');
  assert.equal(count('terminalAnalyze'), 0, 'confirming dbDesign must not auto-start tasks generation');
  assert.match(S.toast, /数据库表设计已确认，已进入功能代码设计/);
});

test('consecutive identical toasts bump toastSeq and preserve custom durations', async () => {
  const s = fresh();
  await seed('goal', ['一', '二']);
  const seq0 = S.toastSeq;
  removeDraftEntry('goal', 'e1');
  const seq1 = S.toastSeq;
  const dur1 = S.toastDuration;
  const msg1 = S.toast;
  removeDraftEntry('goal', 'e2');
  assert.equal(msg1, '已删除第 1 条');
  assert.equal(S.toast, '已删除第 1 条');
  assert.equal(seq1, seq0 + 1);
  assert.equal(S.toastSeq, seq1 + 1, 'an identical message still increments toastSeq so ToastStack pushes a fresh item');
  assert.equal(dur1, 6000, 'delete undo toast keeps its 6s duration');
  assert.equal(S.toastDuration, 6000);
});

test('switchSession, resetWorkflow and deleteRequirement clean up transient db UI state and orphaned layouts', async () => {
  const a = fresh('需求A');
  const aCid = a.claudeId;
  a.stages.dbDesign = { data: structuredClone({ ...DB, dialect: 'postgresql' }), confirmed: false, updatedAt: 'x' };
  S.layouts[`${aCid}|dbDesign`] = { t_sku: { x: 10, y: 20 } };
  S.dbChanges[a.id] = { summary: {}, count: 1 };
  S.dbManual[a.id] = true;
  S.dbEditing = true;
  S.dbFilter = 'sku';
  S.dbOnlyRelated = true;
  S.dbDialect = 'postgresql';

  const b = fresh('需求B');
  assert.equal(S.dbEditing, false, 'creating/switching clears table edit mode');
  assert.equal(S.dbFilter, '', 'creating/switching clears table filter');
  assert.equal(S.dbOnlyRelated, false, 'creating/switching clears ER only-related toggle');
  assert.equal(S.dbDialect, 'mysql', 'a fresh requirement without dbDesign resets dialect to mysql instead of leaking postgresql');

  // S.dbDialect 现在是 mysql，切回有 postgresql 契约的 A 后必须真实同步回 postgresql
  switchSession(a.id);
  assert.equal(S.dbDialect, 'postgresql', 'switching syncs dialect to the target design');
  assert.equal(S.dbSelected, 't_sku', 'switching selects a valid table in the target design');

  S.dbEditing = true;
  resetWorkflow();
  assert.equal(S.dbEditing, false);
  assert.equal(S.dbDialect, 'mysql');
  assert.equal(S.dbChanges[a.id], undefined, 'reset clears stale change summary');
  assert.equal(S.dbManual[a.id], undefined, 'reset clears stale manual-edit flag');
  assert.equal(S.layouts[`${aCid}|dbDesign`], undefined, 'reset purges orphaned layout entries for the old claudeId');
  assert.equal(saveLayoutQuiet({ t_sku: { x: 1, y: 1 } }, `${aCid}|dbDesign`), false,
    'a stale unmount flush for a reset session must not resurrect purged layout keys');
  assert.equal(S.layouts[`${aCid}|dbDesign`], undefined);

  const bCid = b.claudeId;
  S.layouts[`${bCid}|dbDesign`] = { t_sku: { x: 1, y: 2 } };
  S.dbChanges[b.id] = { summary: {}, count: 2 };
  S.dbManual[b.id] = true;
  deleteRequirement(b.id);
  assert.equal(S.dbChanges[b.id], undefined);
  assert.equal(S.dbManual[b.id], undefined);
  assert.equal(S.layouts[`${bCid}|dbDesign`], undefined, 'deleting a requirement purges its saved layouts');
  assert.equal(saveLayoutQuiet({ t_sku: { x: 1, y: 2 } }, `${bCid}|dbDesign`), false,
    'a stale flush for a deleted session must not resurrect purged layout keys');
});

test('a delete-undo toast captured before resetWorkflow cannot resurrect entries after reset', async () => {
  const s = fresh();
  await seed('goal', ['重置前的条目']);
  removeDraftEntry('goal', 'e1');
  const staleUndo = S.toastAction;
  resetWorkflow();
  assert.equal(staleUndo.run(), false, 'undo bound to the old claudeId must be rejected after reset');
  assert.equal(s.draft.goal.entries.length, 0);
});

test('addDbField deduplicates repeated field names so table keys never collide', () => {
  const s = fresh();
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: 'x' };
  addDbField('t_order', { name: 'new_field' });
  addDbField('t_order', { name: 'new_field' });
  const names = s.stages.dbDesign.data.tables.find(t => t.id === 't_order').fields.map(f => f.name);
  assert.equal(new Set(names).size, names.length, 'every field name in a table must stay unique');
  assert.ok(names.includes('new_field') && names.includes('new_field_1'));
});

test('initApp is idempotent for terminal event wiring and survives partial IPC failures', async () => {
  const origCheck = api.claudeCheck;
  api.claudeCheck = async () => { throw new Error('boom'); };
  S.ready = false;
  try {
    await initApp();
    assert.equal(S.ready, true, 'a failing claudeCheck must not prevent the app from booting');
    assert.equal(S.claudeOk, false);
  } finally {
    api.claudeCheck = origCheck;
  }
  assert.equal(listeners.size, 1, 're-initializing must unregister the prior terminal:event listener instead of stacking duplicates');
  assert.equal(runListeners.size, 1, 're-initializing must unregister the prior run:event listener instead of stacking duplicates');
  const s = fresh();
  await draftStep('goal', 'seed');
  reply(last('terminalInject'), json({ entries: ['只落地一次'] }));
  assert.equal(s.draft.goal.entries.length, 1);
  assert.equal(s.draft.goal.version, 1);
});

/* ---------------- v2 回归：后台运行、撤销/重做、回滚血缘、过时检测、仓库导出 ---------------- */

test('cancelRun recovers cleanly when runCancel throws/fails or reports ALREADY_FINISHED completed', async () => {
  const s = fillGuide(fresh('后台取消恢复'));
  runStartReply = async () => ({ ok: true, runId: 'run-cancel-1' });
  await startDaemonStageRun('dbDesign');
  onRunEvent({ type: 'run:started', runId: 'run-cancel-1', sessionId: s.id, stage: 'dbDesign' });
  const slotKey = `${s.id}:dbDesign`;
  assert.equal(S.runs[slotKey].status, 'running');

  // 1) runCancel throws -> must restore previous running state, never wedge in canceling
  const pendingErr = deferred();
  runCancelReply = () => pendingErr.promise;
  const cancelingPromise = cancelRun('run-cancel-1');
  assert.equal(S.runs[slotKey].status, 'canceling');
  pendingErr.reject(new Error('daemon disconnected'));
  assert.equal(await cancelingPromise, false);
  assert.equal(S.runs[slotKey].status, 'running', 'throwing runCancel must restore prior run state');
  assert.match(S.toast, /daemon disconnected/);

  // 2) runCancel returns { ok: false, error } -> restores running state
  runCancelReply = async () => ({ ok: false, error: '无法连接子进程' });
  assert.equal(await cancelRun('run-cancel-1'), false);
  assert.equal(S.runs[slotKey].status, 'running');
  assert.match(S.toast, /取消任务失败：无法连接子进程/);

  // 3) runCancel returns ALREADY_FINISHED with status: 'completed' -> transitions cleanly out of canceling
  runCancelReply = async () => ({ ok: false, code: 'ALREADY_FINISHED', status: 'completed', result: structuredClone(DB) });
  assert.equal(await cancelRun('run-cancel-1'), false);
  assert.equal(S.runs[slotKey].status, 'completed', 'ALREADY_FINISHED completed must transition cleanly out of canceling');
  assert.deepEqual(S.runs[slotKey].result.summary, DB.summary);
});

test('onRunEvent lands dbDesign with lineage + history, bumps dataRev, and run:failed surfaces errors', async () => {
  const s = fillGuide(fresh('后台事件流'));
  const rev0 = S.dataRev;

  runStartReply = async () => ({ ok: true, runId: 'run-ev-1' });
  await startDaemonStageRun('dbDesign');
  onRunEvent({ type: 'run:started', runId: 'run-ev-1', sessionId: s.id, stage: 'dbDesign' });
  onRunEvent({ type: 'run:completed', runId: 'run-ev-1', sessionId: s.id, stage: 'dbDesign', data: structuredClone(DB) });

  assert.equal(S.dataRev, rev0 + 1);
  assert.equal(s.stages.dbDesign.data.summary, DB.summary);
  assert.ok(s.stages.dbDesign.lineage?.upstream?.discuss?.hash, 'dbDesign must record upstream discuss lineage');
  assert.deepEqual(s.stages.dbDesign.history, []);
  assert.equal(S.runs[`${s.id}:dbDesign`].status, 'completed');

  // Second run: previous result is archived into history with its lineage
  const DB2 = structuredClone(DB);
  DB2.summary = '下单叠加优惠券 v2';
  runStartReply = async () => ({ ok: true, runId: 'run-ev-2' });
  await startDaemonStageRun('dbDesign');
  onRunEvent({ type: 'run:started', runId: 'run-ev-2', sessionId: s.id, stage: 'dbDesign' });
  onRunEvent({ type: 'run:completed', runId: 'run-ev-2', sessionId: s.id, stage: 'dbDesign', data: DB2 });

  assert.equal(S.dataRev, rev0 + 2);
  assert.equal(s.stages.dbDesign.data.summary, '下单叠加优惠券 v2');
  assert.equal(s.stages.dbDesign.history.length, 1);
  assert.equal(s.stages.dbDesign.history[0].data.summary, DB.summary);
  assert.ok(s.stages.dbDesign.history[0].lineage?.upstream?.discuss?.hash, 'archived history entry must retain lineage');

  // run:failed surfaces error in s.claudeError and S.toast
  runStartReply = async () => ({ ok: true, runId: 'run-ev-3' });
  await startDaemonStageRun('dbDesign');
  onRunEvent({ type: 'run:started', runId: 'run-ev-3', sessionId: s.id, stage: 'dbDesign' });
  onRunEvent({ type: 'run:failed', runId: 'run-ev-3', sessionId: s.id, stage: 'dbDesign', error: '模型返回结构非法' });

  assert.equal(S.runs[`${s.id}:dbDesign`].status, 'failed');
  assert.equal(s.claudeError, '模型返回结构非法');
  assert.equal(S.toast, '模型返回结构非法');
  assert.equal(s.status, 'error');
});

test('mutateDbDesign ignores no-op edits and undoDbEdit/redoDbEdit faithfully restore confirmed, manual, and updatedAt', () => {
  const s = fresh('撤销重做');
  const origUpdatedAt = '2026-12-01T12:00:00.000Z';
  s.stages.dbDesign = {
    data: structuredClone(DB),
    confirmed: true,
    manual: false,
    updatedAt: origUpdatedAt,
  };
  S.dbManual[s.id] = false;

  // No-op edits: duplicate field rename and identical values
  assert.equal(updateDbField('t_order', 'sku_id', { name: 'id' }), false, 'duplicate field rename is a no-op');
  assert.equal(updateDbField('t_order', 'sku_id', { comment: '商品', type: 'BIGINT', nullable: false }), false, 'identical field values are a no-op');
  assert.equal(updateDbTable('t_order', { comment: '订单' }), false, 'identical table comment is a no-op');

  assert.equal(s.stages.dbDesign.confirmed, true);
  assert.equal(s.stages.dbDesign.manual, false);
  assert.equal(S.dbManual[s.id], false);
  assert.equal(s.stages.dbDesign.updatedAt, origUpdatedAt);
  assert.equal(canUndoDb.value, false);

  // Real edit revokes confirmed, sets manual, updates updatedAt
  assert.equal(updateDbField('t_order', 'sku_id', { comment: '关联商品ID' }), true);
  assert.equal(s.stages.dbDesign.confirmed, false);
  assert.equal(s.stages.dbDesign.manual, true);
  assert.equal(S.dbManual[s.id], true);
  assert.notEqual(s.stages.dbDesign.updatedAt, origUpdatedAt);
  assert.equal(canUndoDb.value, true);

  // Undo restores confirmed: true, manual: false, and original updatedAt
  assert.equal(undoDbEdit(), true);
  assert.equal(s.stages.dbDesign.data.tables[1].fields[1].comment, '商品');
  assert.equal(s.stages.dbDesign.confirmed, true);
  assert.equal(s.stages.dbDesign.manual, false);
  assert.equal(S.dbManual[s.id], false);
  assert.equal(s.stages.dbDesign.updatedAt, origUpdatedAt);
  assert.equal(canUndoDb.value, false);
  assert.equal(canRedoDb.value, true);

  // Redo reapplies the manual edit
  assert.equal(redoDbEdit(), true);
  assert.equal(s.stages.dbDesign.data.tables[1].fields[1].comment, '关联商品ID');
  assert.equal(s.stages.dbDesign.confirmed, false);
  assert.equal(s.stages.dbDesign.manual, true);
  assert.equal(S.dbManual[s.id], true);
});

test('rollbackDbDesign preserves and restores lineage accurately for staleness detection and unconfirms downstream stages', async () => {
  const s = fillGuide(fresh('回滚血缘'));

  // Generate v1 matching initial discussion
  setStage('dbDesign');
  await runStage('dbDesign');
  done(last('terminalAnalyze'), structuredClone(DB));
  const v1LineageHash = s.stages.dbDesign.lineage.upstream.discuss.hash;
  assert.equal(stageStaleness('dbDesign', s).status, 'fresh');

  // Edit discussion -> v1 becomes stale
  addDraftEntries('goal', '新增会员积分规则');
  assert.equal(stageStaleness('dbDesign', s).status, 'stale');

  // Generate v2 matching updated discussion -> v1 archived into history[0] with v1 lineage
  const DB2 = structuredClone(DB);
  DB2.summary = '下单叠加优惠券与积分';
  await runStage('dbDesign');
  done(last('terminalAnalyze'), DB2);
  const v2LineageHash = s.stages.dbDesign.lineage.upstream.discuss.hash;
  assert.notEqual(v2LineageHash, v1LineageHash);
  assert.equal(stageStaleness('dbDesign', s).status, 'fresh');
  assert.equal(s.stages.dbDesign.history.length, 1);
  assert.equal(s.stages.dbDesign.history[0].lineage.upstream.discuss.hash, v1LineageHash);

  // Confirm downstream stage bizFlow
  s.stages.bizFlow = { data: { title: '业务流程', nodes: [], edges: [] }, confirmed: true, updatedAt: '2026-12-10T00:00:00.000Z' };

  // Roll back to v1 -> restores v1 lineage (now stale against updated discuss) and unconfirms bizFlow
  assert.equal(rollbackDbDesign(0), true);
  assert.equal(s.stages.dbDesign.data.summary, DB.summary);
  assert.equal(s.stages.dbDesign.lineage.upstream.discuss.hash, v1LineageHash);
  assert.equal(stageStaleness('dbDesign', s).status, 'stale', 'restored v1 lineage must accurately flag stale vs updated discuss');
  assert.equal(s.stages.bizFlow.confirmed, false, 'rollback must unconfirm downstream stages');
  assert.equal(s.stages.dbDesign.history[0].lineage.upstream.discuss.hash, v2LineageHash, 'pushed snapshot preserves v2 lineage');

  // Roll back to pushed v2 snapshot -> restores v2 lineage -> fresh again
  assert.equal(rollbackDbDesign(0), true);
  assert.equal(s.stages.dbDesign.data.summary, DB2.summary);
  assert.equal(s.stages.dbDesign.lineage.upstream.discuss.hash, v2LineageHash);
  assert.equal(stageStaleness('dbDesign', s).status, 'fresh', 'restored v2 lineage must accurately flag fresh');
});

test('deleteRequirement of a non-active requirement does not wipe the active requirement DB undo stack', () => {
  const a = fresh('需求A');
  a.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: 'x' };
  const b = fresh('需求B');
  b.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: 'y' };

  switchSession(a.id);
  assert.equal(updateDbTable('t_order', { comment: 'A的修改' }), true);
  assert.equal(canUndoDb.value, true);

  // Delete non-active requirement B
  deleteRequirement(b.id);
  assert.equal(S.activeId, a.id);
  assert.equal(canUndoDb.value, true, 'deleting a non-active requirement must preserve active requirement DB undo stack');
  assert.equal(undoDbEdit(), true);
  assert.equal(a.stages.dbDesign.data.tables[1].comment, '订单');
});

test('discuss staleness ignores rejected draft rewrites, triggers on notes edits, and clears on markStageFresh', async () => {
  const s = fillGuide(fresh('讨论血缘隔离'));
  setStage('dbDesign');
  await runStage('dbDesign');
  done(last('terminalAnalyze'), structuredClone(DB));
  assert.equal(stageStaleness('dbDesign', s).status, 'fresh');

  // Propose and reject a draft rewrite -> only touches proposals/objections, not guide/notes/profile
  await draftStep('goal', 'rewrite', { entryId: 'e1', reason: '想换个措辞' });
  reply(last('terminalInject'), json({ entries: ['新的表达方式'] }));
  assert.equal(rejectDraftRewrite('goal', 'e1'), true);
  assert.equal(s.draft.goal.objections.length, 1);
  assert.equal(stageStaleness('dbDesign', s).status, 'fresh', 'rejecting a draft rewrite must NOT falsely mark dbDesign stale');

  // Edit s.notes -> must mark dbDesign stale
  s.notes = '订单号长度调整为 64 位';
  const staleCheck = stageStaleness('dbDesign', s);
  assert.equal(staleCheck.status, 'stale');
  assert.ok(staleCheck.reasons.some(r => r.upstreamStage === 'discuss'));

  // markStageFresh clears staleness
  assert.equal(markStageFresh('dbDesign'), true);
  assert.equal(stageStaleness('dbDesign', s).status, 'fresh');
});

test('exportRepoSpec sanitizes .., leading ./_, and Windows reserved names without violating repo-sync.mjs rules', async () => {
  const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
  const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.[a-zA-Z0-9._-]*)?$/i;

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mailuo-repo-export-'));
  try {
    S.config.root = tempRoot;
    const s = fillGuide(fresh('仓库导出测试'));
    s.stages.dbDesign = { data: structuredClone(DB), confirmed: true, updatedAt: '2026-12-11T00:00:00.000Z' };

    const inputs = ['..', '../escape/../../dir', 'foo..bar', '.hidden', '_leading', '__double', 'CON', 'nul', 'COM1', 'LPT9', ''];
    for (const rawSlug of inputs) {
      const sanitized = sanitizeRepoSlug(rawSlug, `req-${s.id}`);
      assert.match(sanitized, SLUG_RE, `slug "${rawSlug}" -> "${sanitized}" must satisfy SLUG_RE`);
      assert.equal(sanitized.includes('..'), false, `slug "${sanitized}" must not contain ..`);
      assert.equal(WINDOWS_RESERVED_RE.test(sanitized), false, `slug "${sanitized}" must not be Windows reserved`);
      assert.equal(/[.\s]$/.test(sanitized), false, `slug "${sanitized}" must not end with dot or space`);
    }

    repoExportReply = async (payload) => {
      await exportRequirementToRepo(payload);
      return { ok: true };
    };

    for (const badSlug of ['..', '.dotfile', '_underscore', 'CON', 'NUL', '../traversal..test']) {
      const ok = await exportRepoSpec(badSlug);
      assert.equal(ok, true, `exportRepoSpec("${badSlug}") must succeed against real repo-sync.mjs`);
      const sent = last('repoExport');
      assert.match(sent.slug, SLUG_RE);
      assert.equal(sent.slug.includes('..'), false);
      assert.equal(WINDOWS_RESERVED_RE.test(sent.slug), false);
      const specPath = path.join(tempRoot, '.mailuo', 'reqs', sent.slug, 'spec.json');
      const rawSpec = await fs.readFile(specPath, 'utf8');
      assert.equal(JSON.parse(rawSpec).requirement.name, '仓库导出测试');
    }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/* ---------------- v1.3 自由讨论与需求文档 ---------------- */

test('讨论选择、重试与表设计使用同一份已确认的文档', async () => {
  const s = fresh('优惠券');
  assert.equal(isDiscussionComplete(s), false);
  assert.equal(await startDaemonStageRun('dbDesign'), null);
  updateDiscussionInput('一单可以叠加优惠券');
  assert.equal(await sendDiscussion(s.discussion.input), true);
  const first = last('terminalInject');
  assert.match(first.text, /【需求讨论】优惠券/);
  assert.equal(s.discussion.input, '');
  reply(first, json({ document: '# 优惠券\n\n订单可以叠加优惠券。', message: '已起草。', decisions: [], question: {
    key: 'coupon.limit', question: '最多叠加多少张？', options: ['3 张', '5 张'], why: '影响订单金额',
  } }));
  assert.equal(s.discussion.decisions[0].status, 'open');
  assert.equal(confirmDiscussion(), false);
  assert.equal(await resolveDecision('coupon.limit', '5 张'), true);
  const second = last('terminalInject');
  assert.match(second.text, /已确定|confirmed/);
  assert.match(second.text, /5 张/);
  onEvent({ type: 'discussion', sessionId: second.sessionId, requestId: second.requestId, ok: false, error: '网络中断' });
  assert.equal(s.discussion.decisions[0].answer, '5 张');
  assert.ok(s.discussion.retry);
  assert.equal(confirmDiscussion(), false);
  assert.equal(await retryDiscussion(), true);
  const third = last('terminalInject');
  assert.notEqual(third.requestId, second.requestId);
  reply(third, json({ document: '# 优惠券\n\n订单最多叠加 5 张券。', message: '已更新。', decisions: [], question: null }));
  assert.equal(s.discussion.retry, '');
  assert.equal(confirmDiscussion(), true);
  assert.equal(s.stage, 'dbDesign');
  assert.equal(await runStage('dbDesign'), true);
  assert.match(last('terminalAnalyze').context.notes, /最多叠加 5 张券/);
  done(last('terminalAnalyze'), DB);
  assert.equal(stageStaleness('dbDesign').status, 'fresh');
  backToDiscussion();
  updateDiscussionEdit(s.discussion.document);
  assert.equal(saveDiscussionDocument('# 优惠券\n\n订单最多叠加 6 张券。'), true);
  assert.equal(stageStaleness('dbDesign').status, 'stale');
  assert.equal(isDiscussionComplete(s), false);
  // 回到生成表设计时的同一版本，内容指纹应一致，不再误报过时。
  const generated = s.discussion.history.find(item => item.document.includes('5 张'));
  assert.equal(restoreDiscussionVersion(generated.version), true);
  assert.equal(stageStaleness('dbDesign').status, 'fresh');
});

test('输入、编辑草稿、取消的请求和版本可重载，恢复旧版本不会带入新决定', async () => {
  const s = fresh('版本与恢复');
  assert.equal(saveDiscussionDocument('# 文档\n\n版本一'), true);
  updateDiscussionInput('尚未发送的说明');
  updateDiscussionEdit('# 未保存的编辑');
  await persistSessions(true);
  const restored = canonicalizeSessions(saved.sessions).sessions[0];
  assert.equal(restored.discussion.input, '尚未发送的说明');
  assert.equal(restored.discussion.edit, '# 未保存的编辑');
  updateDiscussionEdit(null);
  updateDiscussionInput('');
  assert.equal(await sendDiscussion('补充业务规则'), true);
  const pending = last('terminalInject');
  cancelAnalysis();
  reply(pending, json({ document: '# 不应回填', decisions: [], question: null }));
  assert.equal(s.discussion.document, '# 文档\n\n版本一');
  assert.ok(s.discussion.retry);
  assert.equal(confirmDiscussion(), false);
  updateDiscussionEdit(s.discussion.document);
  assert.equal(saveDiscussionDocument(s.discussion.document), true);
  assert.equal(s.discussion.retry, '');
  assert.equal(saveDiscussionDocument('# 文档\n\n版本二'), true);
  assert.equal(restoreDiscussionVersion(1), true);
  assert.equal(s.discussion.document, '# 文档\n\n版本一');
  assert.equal(s.discussion.history[0].document, '# 文档\n\n版本二');
  assert.equal(s.discussion.confirmed, false);
});

test('后台和仓库导出使用 v1.3 文档而不是历史四步内容', async () => {
  const s = fresh('后台文档');
  assert.equal(saveDiscussionDocument('# 当前文档\n\n使用新规则。'), true);
  assert.equal(confirmDiscussion(), true);
  assert.ok(await startDaemonStageRun('dbDesign'));
  const payload = last('runStart');
  assert.match(payload.draft.requirement.entries[0].parts[0].text, /使用新规则/);
  assert.deepEqual(payload.steps, [{ key: 'requirement', title: '需求文档' }]);
  assert.equal(payload.profile, null);
  assert.equal(await exportRepoSpec('new-spec'), true);
  assert.match(last('repoExport').draftText, /使用新规则/);
});

test('决策闭环：影响面、锚点冲突三选一与表设计/流程图同步状态联动', async () => {
  const s = fresh('决策闭环');
  assert.equal(await sendDiscussion('做一个订单库存管理，单笔订单最多使用 3 张券。'), true);
  const baseDoc = '# 订单\n\n## 核心流程\n1. 提交订单\n2. 处理订单库存\n3. 等待支付\n\n## 规则\n单笔订单最多使用 3 张券。';
  reply(last('terminalInject'), json({
    document: baseDoc,
    message: '已梳理流程。',
    decisions: [{
      key: 'order.coupon.limit', question: '最多用几张券？', answer: '3 张',
      status: 'confirmed', evidence: '单笔订单最多使用 3 张券。', anchor: '单笔订单最多使用 3 张券。',
      affects: ['订单表', '营销校验'],
    }],
    question: {
      key: 'order.stock.policy', question: '库存怎么处理？', why: '影响超卖风险', anchor: '处理订单库存',
      affects: ['核心流程'],
      options: [{ label: '下单预占', desc: '保留 15 分钟', affects: ['库存表'], suggested: true }, { label: '直接扣减', desc: '取消需回补' }],
    },
  }));
  assert.equal(s.discussion.flow.nodes.find(n => n.label === '处理订单库存').questionKey, 'order.stock.policy');
  assert.equal(await resolveDecision('order.stock.policy', '下单预占'), true);
  const stockDec = s.discussion.decisions.find(item => item.key === 'order.stock.policy');
  assert.equal(stockDec.source, '选择选项');
  assert.deepEqual(stockDec.affects, ['核心流程', '库存表']);
  assert.equal(stockDec.anchor, '处理订单库存');
  assert.ok(stockDec.decidedAt);
  const syncedDoc = baseDoc.replace('处理订单库存', '预占订单库存');
  reply(last('terminalInject'), json({ document: syncedDoc, message: '已同步。', decisions: [], question: null }));
  assert.equal(confirmDiscussion(), true);
  assert.equal(await runStage('dbDesign'), true);
  assert.match(last('terminalAnalyze').context.notes, /影响：核心流程、库存表/);
  done(last('terminalAnalyze'), DB);
  assert.equal(stageStaleness('dbDesign').status, 'fresh');

  // 手动修改已锚定的确认规则：触发冲突并阻塞继续到表设计
  backToDiscussion();
  const edited = syncedDoc.replace('3 张券', '5 张券');
  assert.equal(saveDiscussionDocument(edited), true);
  assert.ok(s.discussion.decisions.find(item => item.key === 'order.coupon.limit').conflict);
  assert.equal(confirmDiscussion(), false);
  assert.equal(isDiscussionComplete(s), false);
  assert.equal(stageStaleness('dbDesign').status, 'stale');

  // 恢复原文档后：冲突解除、表设计回到 fresh
  assert.equal(resolveDiscussionConflict('order.coupon.limit', 'restore-document'), true);
  assert.equal(s.discussion.decisions.find(item => item.key === 'order.coupon.limit').conflict, null);
  assert.equal(stageStaleness('dbDesign').status, 'fresh');

  // 再次手动改写 → 选择「保留修改并标记待更新」：冲突解除，流程与表设计保持待更新
  assert.equal(saveDiscussionDocument(edited), true);
  assert.equal(resolveDiscussionConflict('order.coupon.limit', 'keep-edit'), true);
  assert.equal(s.discussion.decisions.find(item => item.key === 'order.coupon.limit').syncStatus, 'stale');
  assert.equal(s.discussion.flow.stale, true);
  assert.equal(stageStaleness('dbDesign').status, 'stale');
  assert.equal(syncDiscussionFlow(), true);
  assert.equal(s.discussion.flow.stale, false);
  assert.ok(s.discussion.flow.nodes.some(n => n.label === '预占订单库存'));

  // 再次手动改写 → 选择「更新决定为当前正文」：自动提取 5 张并解除冲突
  const prevSnap = s.discussion.history.find(item => item.document.includes('3 张券'));
  assert.equal(restoreDiscussionVersion(prevSnap.version), true);
  assert.equal(saveDiscussionDocument(syncedDoc.replace('3 张券', '8 张券')), true);
  assert.ok(s.discussion.decisions.find(item => item.key === 'order.coupon.limit').conflict);
  assert.equal(resolveDiscussionConflict('order.coupon.limit', 'update-decision'), true);
  const updated = s.discussion.decisions.find(item => item.key === 'order.coupon.limit');
  assert.equal(updated.conflict, null);
  assert.equal(updated.answer, '8 张');
  assert.equal(updated.source, '冲突更新');
  assert.equal(updated.syncStatus, '');

  // 没有核心流程章节时同步不清空已有节点
  const countBefore = s.discussion.flow.nodes.length;
  assert.equal(saveDiscussionDocument('# 只有正文\n\n没有核心流程列表。'), true);
  assert.equal(syncDiscussionFlow(), false);
  assert.equal(s.discussion.flow.nodes.length, countBefore);
});

test('saveDbOpenQuestionDrafts persists drafts without mutating confirmation, manual flag, or undo stack', () => {
  const s = fresh('草稿持久化需求');
  s.stages.dbDesign = {
    data: {
      dialect: 'mysql',
      summary: '部门设计',
      tables: [],
      relations: [],
      openQuestions: ['迁移完成后是否将 sys_user.dept_id 收紧为 NOT NULL，还是长期保持可空？'],
    },
    confirmed: true,
    manual: false,
    updatedAt: '2026-12-19T00:00:00.000Z',
    history: [],
  };
  const q = s.stages.dbDesign.data.openQuestions[0];
  assert.equal(saveDbOpenQuestionDrafts({
    [q]: { optionIndex: 1, optionLabel: '长期保持可空', custom: '' },
    '已删除的问题': { optionIndex: 0, optionLabel: '无', custom: '' },
  }, s), true);
  assert.equal(s.stages.dbDesign.confirmed, true);
  assert.equal(s.stages.dbDesign.manual, false);
  assert.deepEqual(dbOpenQuestionDraftsOf(s), {
    [q]: { optionIndex: 1, optionLabel: '长期保持可空', custom: '' },
  });
  assert.equal(saveDbOpenQuestionDrafts({}, s), true);
  assert.equal(s.stages.dbDesign.openQuestionDrafts, undefined);
});
