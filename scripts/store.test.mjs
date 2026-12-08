import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = realSetTimeout(fn, ms, ...args);
  if (ms > 1000) t.unref?.();
  return t;
};

const calls = [];
const listeners = new Set();
const onEvent = (ev) => { for (const cb of [...listeners]) cb(ev); };
let saved = null;
let analyzeReply;
let injectReply;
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
  onTerminalEvent: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }
};
globalThis.window = { api };
const {
  S, initApp, createRequirement, switchSession, deleteRequirement, runStage, confirmAndAdvance,
  cancelAnalysis, activeSession, composeRequirementNotes, resetWorkflow,
  setStage, backToDiscussion, adjustDbDesign, updateDbTable, updateDbField, addDbField, removeDbField, addDbTable, removeDbTable, setDbDialect, dismissDbChanges,
  draftStep, retryDraft, dismissDraftError, confirmDraftSlot, addDraftEntries, editDraftEntry, removeDraftEntry,
  undoRemoveDraftEntry, confirmDraftEntry, acceptDraftRewrite, rejectDraftRewrite, selectDraftStep,
  digestBlockReason, persistSessions, saveLayoutQuiet,
} = await import('../src/store.js');
const { GUIDE_KEYS, isDiscussionComplete, createEmptyGuide, canonicalizeSessions } = await import('../src/session-key.js');
const { entryTag, isPending, pendingCount, stepCountLabel, createEmptyDraft, MAX_DRAFT_ENTRIES } = await import('../src/draft.js');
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
  S.config.root = 'D:/p';
  ready(); calls.length = 0; saved = null;
  analyzeReply = injectReply = async () => ({ ok: true });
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
  for (const stage of ['apiFlow', 'tasks', 'implement']) await runStage(stage);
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

test('reset clears the whole requirement and starts a fresh Claude session', async () => {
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
  assert.deepEqual(Object.keys(s.stages), ['dbDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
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

test('persisted sessions keep the draft but never a live operation token or an in-memory error', async () => {
  const s = fresh();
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

test('removing a referenced parent field drops the direct relation too, indirect relations survive', () => {
  const s = fresh();
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: 'x' };
  const c = s.stages.dbDesign.data;
  c.relations.push({ id: 'rel_indirect', from: { table: 't_order', columns: [] }, to: { table: 't_sku', columns: [] }, cardinality: 'N:M', kind: 'indirect', onDelete: 'none', desc: '' });
  removeDbField('t_sku', 'id');                 // 父表侧失去被引用字段
  assert.deepEqual(c.relations.map(r => r.id), ['rel_indirect'], 'only the direct relation is dropped');
});

test('confirming the table design keeps the tab and reports that bizFlow is still closed', async () => {
  const s = fresh();
  s.stage = 'dbDesign';
  s.stages.dbDesign = { data: structuredClone(DB), confirmed: false, updatedAt: null };
  await confirmAndAdvance('dbDesign');
  assert.equal(s.stages.dbDesign.confirmed, true);
  assert.equal(s.stage, 'dbDesign');
  assert.equal(count('terminalAnalyze'), 0, 'bizFlow is closed, nothing is started');
  assert.match(S.toast, /数据库表设计已确认；业务流程暂未开放/);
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
  const s = fresh();
  await draftStep('goal', 'seed');
  reply(last('terminalInject'), json({ entries: ['只落地一次'] }));
  assert.equal(s.draft.goal.entries.length, 1);
  assert.equal(s.draft.goal.version, 1);
});
