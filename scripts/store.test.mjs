import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = realSetTimeout(fn, ms, ...args);
  if (ms > 1000) t.unref?.();
  return t;
};

const calls = [];
let onEvent = null;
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
  onTerminalEvent: (cb) => { onEvent = cb; return () => {}; }
};
globalThis.window = { api };
const {
  S, initApp, createRequirement, switchSession, deleteRequirement, runStage, confirmAndAdvance,
  cancelAnalysis, activeSession, submitGuideStep, composeRequirementNotes, resetWorkflow,
  setStage, backToDiscussion, adjustDbDesign, updateDbTable, updateDbField, addDbField, removeDbField, addDbTable, removeDbTable, setDbDialect, dismissDbChanges,
  askFollowUp, askAutoFillAll, askGuideDraft, ignoreFeedbackItem, restoreIgnoredFeedback,
  appendQuestionAnswerToGuide, appendQuestionAnswersToGuide, openFeedback, closeFeedback
} = await import('../src/store.js');
const { GUIDE_STEPS } = await import('../src/session-key.js');
await initApp();

const last = name => calls.filter(c => c[0] === name).at(-1)?.[1];
const count = name => calls.filter(c => c[0] === name).length;
const sleep = ms => new Promise(r => realSetTimeout(r, ms));
const ready = () => { S.terminal.alive = true; S.terminal.error = ''; };
const fresh = (name = '测试需求') => { createRequirement(name); ready(); return activeSession(); };
const done = (p, data) => onEvent({ type: 'analysis', stage: p.stage, sessionId: p.sessionId, requestId: p.requestId, ok: true, data });
const reply = (p, text) => onEvent({ type: 'discussion', sessionId: p.sessionId, requestId: p.requestId, ok: true, text });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

beforeEach(() => {
  cancelAnalysis();
  S.sessions = []; S.activeId = null; S.analyzing = false; S.feedbackKey = null;
  S.config.root = 'D:/p';
  ready(); calls.length = 0; saved = null;
  analyzeReply = injectReply = async () => ({ ok: true });
});

test('digest waits for readiness, carries request identity and cloneable saved artifacts', async () => {
  const s = fresh();
  s.guide.goal = '下单可用券';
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
  assert.match(p.context.notes, /【需求目标】下单可用券/);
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

test('guide submission locks synchronously, stays on the step and renders the matching reply', async () => {
  const s = fresh();
  s.guide.goal = '支持优惠券叠加下单';
  const first = submitGuideStep('goal');
  const second = submitGuideStep('goal');
  assert.equal(S.analyzing, true, 'busy must be set before the first await');
  await Promise.all([first, second]);
  assert.equal(count('terminalInject'), 1, 'double click must not send twice');
  const p = last('terminalInject');
  assert.equal(p.requestId, s.runningRequestId);
  assert.match(p.text, /支持优惠券叠加下单/);
  assert.match(p.text, /理解：/, 'the prompt must request the short three-line contract');
  assert.match(p.text, /缺口：/);
  assert.match(p.text, /追问：/);
  assert.doesNotMatch(p.text, /专业补充建议/, 'the old open-ended analysis prompt must be gone');
  assert.equal(s.guideStep, 0, 'sending must not jump away before the user reads the reply');
  assert.equal(s.status, 'running', 'IPC acceptance is not model completion');
  reply(p, '理解：下单支持叠加优惠券\n缺口：叠加规则未定\n追问：无');
  assert.equal(s.replies.goal.text, '理解：下单支持叠加优惠券\n缺口：叠加规则未定\n追问：无');
  assert.deepEqual(s.replies.goal.followUps, []);
  assert.deepEqual(s.replies.goal.ignored, []);
  assert.equal(s.runningRequestId, null);
  assert.equal(S.analyzing, false);
});

test('follow-ups append to the step thread without replacing the main reply and stop at the cap', async () => {
  const s = fresh();
  s.guide.goal = '导出扫描仪配置';
  await submitGuideStep('goal');
  const main = last('terminalInject');
  reply(main, '理解：导出扫描仪配置\n缺口：范围未定\n追问：确认导出对象');

  assert.equal(await askFollowUp('goal', '范围未定'), true);
  const q1 = last('terminalInject');
  assert.match(q1.text, /追问/);
  assert.match(q1.text, /范围未定/);
  assert.match(q1.text, /导出扫描仪配置/);
  reply(q1, '范围仅限当前租户');
  assert.equal(s.replies.goal.text, '理解：导出扫描仪配置\n缺口：范围未定\n追问：确认导出对象');
  assert.equal(s.replies.goal.followUps.length, 1);
  assert.deepEqual(
    { question: s.replies.goal.followUps[0].question, text: s.replies.goal.followUps[0].text },
    { question: '范围未定', text: '范围仅限当前租户' }
  );

  await askFollowUp('goal', '确认导出对象');
  reply(last('terminalInject'), '导出配置本身');
  assert.equal(s.replies.goal.followUps.length, 2);
  assert.equal(await askFollowUp('goal', '第三次追问'), false, 'third follow-up must be rejected');
  assert.equal(count('terminalInject'), 3, 'rejected follow-up must not reach the terminal');

  // Re-submitting the main answer replaces the thread: old follow-ups referred to the old reply.
  s.guide.goal = '导出扫描仪配置（修订）';
  await submitGuideStep('goal');
  reply(last('terminalInject'), '理解：修订后的需求');
  assert.deepEqual(s.replies.goal.followUps, []);
  assert.deepEqual(s.replies.goal.ignored, []);
});

test('batch AI auto-fill requests numbered answers and stores them without changing the draft', async () => {
  const s = fresh();
  s.guide.goal = '导出扫描仪配置';
  await submitGuideStep('goal');
  reply(last('terminalInject'), '理解：导出配置\n缺口：范围未定；是否包含明细\n追问：无');
  const originalDraft = s.guide.goal;

  assert.equal(await askAutoFillAll('goal', ['范围未定', '是否包含明细', '范围未定']), true);
  const request = last('terminalInject');
  assert.match(request.text, /一键 AI 自动填充/);
  assert.match(request.text, /1\. 范围未定\n2\. 是否包含明细/);
  assert.match(request.text, /只输出编号列表/);
  reply(request, '1. 当前租户\n2. 包含配置明细');

  assert.deepEqual(s.replies.goal.autoFills.map(({ question, text }) => ({ question, text })), [
    { question: '范围未定', text: '当前租户' },
    { question: '是否包含明细', text: '包含配置明细' },
  ]);
  assert.equal(s.guide.goal, originalDraft, 'AI auto-fill must not write into the left draft');
  assert.equal(s.replies.goal.text, '理解：导出配置\n缺口：范围未定；是否包含明细\n追问：无');
});

test('batch auto-fill rejects replies with no usable numbered answers', async () => {
  const s = fresh();
  s.replies.goal = { text: '理解：目标\n缺口：范围\n追问：无', answer: '', followUps: [], autoFills: [], ignored: [] };
  await askAutoFillAll('goal', ['范围']);
  reply(last('terminalInject'), '无法确定');
  assert.deepEqual(s.replies.goal.autoFills, []);
  assert.match(s.claudeError, /没有返回可用的填充内容/);
  assert.equal(S.analyzing, false);
});

test('draft auto-fill writes the same Q&A block format as batch fill, replacing an existing block', async () => {
  const s = fresh();
  const q = GUIDE_STEPS.find(x => x.key === 'goal').question;
  assert.equal(await askGuideDraft('goal'), true);
  const request = last('terminalInject');
  assert.match(request.text, /AI 代填/);
  assert.match(request.text, /请直接起草/);
  reply(request, '目标：导出扫描仪配置为 JSON，待确认：导出范围');
  assert.equal(s.guide.goal, `问题：${q}\n回答：目标：导出扫描仪配置为 JSON，待确认：导出范围`);
  assert.equal(s.replies?.goal, undefined, 'a drafted answer must not create a reply record');

  // 已有同题问答块：覆盖回答而不是追加重复块。
  await askGuideDraft('goal');
  reply(last('terminalInject'), '目标：导出配置为 YAML');
  assert.equal(s.guide.goal, `问题：${q}\n回答：目标：导出配置为 YAML`);

  // 已有手写草稿（无问答块）：追加一个新问答块。
  s.guide.goal = '已有手写草稿';
  await askGuideDraft('goal');
  reply(last('terminalInject'), '补充：支持批量导出');
  assert.equal(s.guide.goal, `已有手写草稿\n\n问题：${q}\n回答：补充：支持批量导出`);
  assert.equal(S.analyzing, false);
});

test('submitting a step carries un-appended auto-fill suggestions into the prompt', async () => {
  const s = fresh();
  s.guide.goal = '导出扫描仪配置';
  await submitGuideStep('goal');
  reply(last('terminalInject'), '理解：导出\n缺口：范围未定\n追问：无');

  // 批量填充后不点「追加」，重新「问 AI」：填充内容必须随 prompt 一起带上。
  await askAutoFillAll('goal', ['范围未定']);
  reply(last('terminalInject'), '1. 当前租户');
  await submitGuideStep('goal');
  const prompt = last('terminalInject').text;
  assert.match(prompt, /【AI 自动填充的建议回答】/);
  assert.match(prompt, /问题：范围未定\n回答：当前租户/);

  // 已追加进草稿的回答不再重复携带。
  appendQuestionAnswerToGuide('goal', '范围未定', '当前租户');
  cancelAnalysis(); // 结束上一次挂起的「问 AI」请求，否则新提交会被 running 守卫拦下
  await submitGuideStep('goal');
  assert.doesNotMatch(last('terminalInject').text, /【AI 自动填充的建议回答】/);
});

test('main replies open the right drawer; follow-up replies do not force it open', async () => {
  const s = fresh();
  s.guide.goal = '导出扫描仪配置';
  await submitGuideStep('goal');
  reply(last('terminalInject'), '理解：导出扫描仪配置\n缺口：无\n追问：无');
  assert.equal(S.feedbackKey, 'goal', 'a main reply should open the drawer on its own step');

  closeFeedback();
  assert.equal(S.feedbackKey, null);
  assert.equal(openFeedback('goal'), true, 'a step with a reply can be opened from its chip');
  assert.equal(S.feedbackKey, 'goal');
  assert.equal(openFeedback('missing'), false, 'a step without a reply cannot open the drawer');
  assert.equal(S.feedbackKey, 'goal', 'invalid open must not change the current drawer');

  closeFeedback();
  await askFollowUp('goal', '范围呢');
  reply(last('terminalInject'), '范围仅限当前租户');
  assert.equal(S.feedbackKey, null, 'a follow-up reply must not reopen a drawer the user closed');

  const b = fresh('另一个需求');
  assert.equal(S.feedbackKey, null, 'creating a requirement closes the drawer');
  switchSession(s.id);
  assert.equal(openFeedback('goal'), true);
  switchSession(b.id);
  assert.equal(S.feedbackKey, null, 'switching requirements closes the drawer');
});

test('question + answer blocks append to the draft and keep the original answer', () => {
  const s = fresh();
  s.guide.goal = '原始回答';
  assert.equal(appendQuestionAnswerToGuide('goal', '谁有导出权限', '仅管理员'), true);
  assert.equal(s.guide.goal, '原始回答\n\n问题：谁有导出权限\n回答：仅管理员');
  assert.equal(appendQuestionAnswerToGuide('goal', '谁有导出权限', '仅管理员'), false, 'duplicate Q/A must not append twice');
  assert.equal(s.guide.goal, '原始回答\n\n问题：谁有导出权限\n回答：仅管理员');
  assert.equal(appendQuestionAnswerToGuide('goal', '导出范围', '当前租户'), true);
  assert.equal(appendQuestionAnswerToGuide('goal', '谁有导出权限', '管理员 + 审计'), true);
  assert.equal(
    s.guide.goal,
    '原始回答\n\n问题：谁有导出权限\n回答：管理员 + 审计\n\n问题：导出范围\n回答：当前租户',
    'overwriting an answered question replaces its answer and keeps other blocks'
  );
  assert.equal(appendQuestionAnswerToGuide('goal', '问题', '   '), false, 'an empty answer must be rejected');
  assert.equal(appendQuestionAnswerToGuide('missing', '问题', '回答'), false, 'unknown step must be rejected');

  s.guide.goal = '';
  assert.equal(appendQuestionAnswerToGuide('goal', '问题', '回答'), true);
  assert.equal(s.guide.goal, '问题：问题\n回答：回答', 'an empty draft starts with the Q/A block');
});

test('one-click append writes every drafted answer and overwrites recorded ones', () => {
  const s = fresh();
  s.guide.goal = '原始回答';
  assert.equal(appendQuestionAnswersToGuide('goal', [
    { question: 'A', answer: 'a' },
    { question: 'B', answer: 'b' },
  ]), 2);
  assert.equal(s.guide.goal, '原始回答\n\n问题：A\n回答：a\n\n问题：B\n回答：b');
  assert.equal(appendQuestionAnswersToGuide('goal', [
    { question: 'A', answer: 'a2' },
    { question: 'B', answer: 'b' },
    { question: 'C', answer: '   ' },
  ]), 1, 'unchanged or empty answers are skipped');
  assert.equal(s.guide.goal, '原始回答\n\n问题：A\n回答：a2\n\n问题：B\n回答：b');
  assert.equal(appendQuestionAnswersToGuide('goal', []), 0);
  assert.equal(appendQuestionAnswersToGuide('missing', [{ question: 'A', answer: 'a' }]), 0);
});

test('feedback items can be ignored and restored', () => {
  const s = fresh();
  s.replies.goal = { text: '回复', answer: '原始回答', updatedAt: null, followUps: [], ignored: [] };
  assert.equal(ignoreFeedbackItem('goal', '缺口A'), true);
  assert.equal(ignoreFeedbackItem('goal', '缺口A'), true);
  assert.deepEqual(s.replies.goal.ignored, ['缺口A']);
  restoreIgnoredFeedback('goal');
  assert.deepEqual(s.replies.goal.ignored, []);
});

test('empty answers are not submitted; a filled last answer is a discussion, not a digest', async () => {
  const s = fresh();
  assert.equal(await submitGuideStep('goal'), false);
  assert.equal(count('terminalInject'), 0, 'an empty answer must not reach the terminal');
  assert.equal(s.guideStep, 0);
  s.guideStep = 4; s.guide.nonfunc = '导出不能越权';
  await submitGuideStep('nonfunc');
  assert.match(last('terminalInject').text, /导出不能越权/);
  assert.equal(count('terminalAnalyze'), 0);
  assert.equal(s.guideStep, 4);
  assert.match(composeRequirementNotes(s), /【非功能约束】导出不能越权/);
});

for (const delay of [0, 130]) {
  test(`cancel during terminal ${delay ? 'settling' : 'readiness'} prevents later injection`, async () => {
    const s = fresh();
    S.terminal.alive = delay > 0;
    const running = runStage('digest');
    await sleep(delay);
    cancelAnalysis(); ready(); await running;
    assert.equal(count('terminalAnalyze'), 0, 'canceled work must not send after readiness');
    assert.equal(s.status, 'idle');
    assert.equal(s.runningRequestId, null);
  });
}

test('cancel then retry ignores obsolete IPC failure and late results', async () => {
  const s = fresh(); s.guide.goal = '目标';
  const old = deferred(); injectReply = () => old.promise;
  const submitting = submitGuideStep('goal');
  const p1 = last('terminalInject');
  cancelAnalysis();
  assert.deepEqual(last('terminalCancel'), { sessionId: s.claudeId, requestId: p1.requestId });
  injectReply = async () => ({ ok: true });
  await submitGuideStep('goal');
  const p2 = last('terminalInject');
  assert.notEqual(p2.requestId, p1.requestId);
  old.resolve({ ok: false, error: '旧 IPC 错误' }); await submitting;
  reply(p1, '过期回复');
  assert.equal(s.runningRequestId, p2.requestId);
  assert.equal(s.claudeError, '');
  assert.equal(s.replies.goal, undefined);
  reply(p2, '本次回复');
  assert.equal(s.replies.goal.text, '本次回复');
});

test('unknown IDs and wrong result kinds cannot finish or mutate a pending request', async () => {
  const s = fresh(); await runStage('digest'); const p = last('terminalAnalyze');
  onEvent({ type: 'analysis', stage: 'digest', sessionId: 'unknown', requestId: p.requestId, ok: true, data: { goal: '污染' } });
  done({ ...p, requestId: 'obsolete' }, { goal: '污染' });
  done({ ...p, requestId: undefined }, { goal: '污染' });
  reply(p, 'wrong event kind');
  assert.equal(s.profile.goal, '');
  assert.equal(S.analyzing, true);
  done(p, { goal: '正确', acceptance: [], openQuestions: [] });
  assert.equal(s.profile.goal, '正确');
});

for (const action of ['switch', 'create', 'delete', 'reset']) {
  test(`${action} invalidates pending work and ignores its late reply`, async () => {
    const s = fresh('A'); s.guide.goal = 'A 的草稿';
    const b = fresh('B'); switchSession(s.id); ready();
    await submitGuideStep('goal'); const p = last('terminalInject');
    if (action === 'switch') switchSession(b.id);
    if (action === 'create') createRequirement('C');
    if (action === 'delete') deleteRequirement(s.id);
    if (action === 'reset') resetWorkflow();
    reply(p, '不应回填的迟到回复');
    assert.equal(s.runningRequestId, null);
    assert.equal(s.replies?.goal, undefined);
    assert.equal(S.analyzing, false);
    assert.equal(b.profile.goal, '');
    if (action === 'reset') assert.equal(s.guide.goal, '', 'reset clears the discussion draft');
    else assert.equal(s.guide.goal, 'A 的草稿', 'cancel/switch/create/delete must preserve the draft');
  });
}

test('reset clears the whole requirement and starts a fresh Claude session', () => {
  const s = fresh('完整清空');
  const oldClaudeId = s.claudeId;
  s.guide.goal = '目标'; s.guide.flow = '流程'; s.guideStep = 2;
  s.replies.goal = { text: '回复', answer: '目标', updatedAt: null };
  s.profile.goal = '画像目标'; s.profile.acceptance = ['验收'];
  s.openQuestions = ['未决问题']; s.notes = '备注';
  s.stages.bizFlow = { data: { title: '流程' }, confirmed: true, updatedAt: 'x' };
  s.status = 'done';

  resetWorkflow();

  assert.equal(s.stage, 'discuss');
  assert.deepEqual(Object.keys(s.stages), ['dbDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
  assert.equal(s.stages.bizFlow.data, null);
  assert.equal(s.stages.bizFlow.confirmed, false);
  assert.equal(s.guide.goal, '');
  assert.equal(s.guide.flow, '');
  assert.equal(Object.hasOwn(s.guide, 'background'), false);
  assert.equal(Object.hasOwn(s.guide, 'roles'), false);
  assert.deepEqual(s.replies, {});
  assert.equal(s.guideStep, 0);
  assert.equal(s.profile.goal, '');
  assert.deepEqual(s.profile.acceptance, []);
  assert.deepEqual(s.openQuestions, []);
  assert.equal(s.notes, '');
  assert.equal(s.status, 'idle');
  assert.equal(s.runningRequestId, null);
  assert.notEqual(s.claudeId, oldClaudeId, 'a fresh session prevents --resume from restoring the old transcript');
});

test('switching during pending IPC must not advance the destination requirement', async () => {
  const a = fresh('A'); a.guide.goal = 'A回答';
  const b = fresh('B'); switchSession(a.id); ready();
  const pending = deferred(); injectReply = () => pending.promise;
  const submitting = submitGuideStep('goal');
  switchSession(b.id); pending.resolve({ ok: true }); await submitting;
  assert.equal(b.guideStep, 0);
  assert.equal(a.guideStep, 0, 'canceled submission should not advance either session');
});

test('digest empty arrays clear stale items and failures are visible and retryable', async () => {
  const s = fresh(); s.profile.acceptance = ['旧验收']; s.openQuestions = ['旧问题'];
  await runStage('digest');
  done(last('terminalAnalyze'), { goal: '新目标', acceptance: [], openQuestions: [] });
  assert.deepEqual(s.profile.acceptance, []); assert.deepEqual(s.openQuestions, []);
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

test('rejected discussion IPC clears busy and preserves the draft for retry', async () => {
  const s = fresh(); s.guide.goal = '草稿';
  injectReply = async () => { throw new Error('发送失败'); };
  assert.equal(await submitGuideStep('goal'), false);
  assert.equal(s.guideStep, 0); assert.equal(s.guide.goal, '草稿');
  assert.equal(s.status, 'error'); assert.equal(s.runningRequestId, null);
  assert.equal(S.analyzing, false);
});

test('switch immediately saves the selected requirement and its completed reply before reload', async () => {
  const a = fresh('A'); a.guide.goal = '保留 A 的草稿';
  await submitGuideStep('goal'); reply(last('terminalInject'), '保留 A 的已完成回复');
  const b = fresh('B');
  saved = null;
  switchSession(a.id);
  assert.equal(saved?.activeId, a.id, 'switch must send its snapshot before a renderer reload can lose the debounce');
  const row = saved.sessions.find(x => x.id === a.id);
  assert.equal(row.replies.goal.text, '保留 A 的已完成回复');
  assert.equal(row.guide.goal, '保留 A 的草稿');
  assert.equal(saved.sessions.find(x => x.id === b.id).guide.goal, '');
});

test('persisted sessions keep replies/drafts but never keep a live operation token', async () => {
  const s = fresh(); s.guide.goal = '保留草稿';
  await submitGuideStep('goal'); reply(last('terminalInject'), '保留回复');
  await runStage('digest');
  await sleep(400);
  const row = saved.sessions.find(x => x.id === s.id);
  assert.equal(row.status, 'idle');
  assert.ok(!row.runningRequestId, 'request tokens are transient, not resumable work');
  assert.equal(row.replies.goal.text, '保留回复');
  assert.equal(row.guide.goal, '保留草稿');
});

test('usage events update the active session without a tracked request and reset on session transitions', () => {
  const a = fresh('A');
  const b = fresh('B');
  switchSession(a.id);
  const usageA = { contextTokens: 12000, inputTokens: 2000, cacheReadTokens: 9000, cacheCreationTokens: 1000, outputTokens: 300, model: 'claude' };
  onEvent({ type: 'usage', sessionId: a.claudeId, usage: usageA });
  assert.deepEqual(S.contextUsage, usageA, 'usage events have no requestId and must still update the active session');
  onEvent({ type: 'usage', sessionId: b.claudeId, usage: { contextTokens: 99999 } });
  assert.deepEqual(S.contextUsage, usageA, 'usage from an inactive session must not overwrite the active session');
  switchSession(b.id);
  assert.equal(S.contextUsage, null, 'switching requirements must clear previous context usage');
  onEvent({ type: 'usage', sessionId: b.claudeId, usage: { contextTokens: 5000 } });
  resetWorkflow();
  assert.equal(S.contextUsage, null, 'resetting a requirement must clear context usage');
  onEvent({ type: 'usage', sessionId: b.claudeId, usage: { contextTokens: 4000 } });
  deleteRequirement(b.id);
  assert.equal(S.contextUsage, null, 'deleting the active requirement must clear context usage');
});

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

const FULL_GUIDE = { goal: '下单可用券', flow: '下单选券', exceptions: '无券不可用', data: '订单与券', nonfunc: '响应 1s 内' };

test('dbDesign tab and generation are locked until the discussion is complete', async () => {
  const s = fresh();
  assert.equal(s.stage, 'discuss');
  setStage('dbDesign');
  assert.equal(s.stage, 'discuss', 'incomplete discussion cannot enter the tab');
  assert.match(S.toast, /请先完成需求讨论/);
  await runStage('dbDesign');
  assert.equal(last('terminalAnalyze'), undefined, 'generation is blocked at the store level');
  await adjustDbDesign('加个字段');
  assert.equal(last('terminalAnalyze'), undefined, 'adjustment is blocked too (inherits the runStage guard)');

  // 逐步补齐讨论答案：中途仍被拦，全部补齐后放行
  for (const [k, v] of Object.entries(FULL_GUIDE)) {
    s.guide[k] = v;
    setStage('dbDesign');
  }
  assert.equal(s.stage, 'dbDesign', 'entering is allowed once all 5 steps have answers');
  await runStage('dbDesign');
  const p = last('terminalAnalyze');
  assert.equal(p?.stage, 'dbDesign', 'generation request goes through after the gate opens');
  done(p, DB);
  assert.ok(s.stages.dbDesign.data, 'result lands');
});

test('a session with an already-generated design keeps the tab reachable when the discussion is later emptied', async () => {
  const s = fresh();
  Object.assign(s.guide, FULL_GUIDE);
  setStage('dbDesign');
  await runStage('dbDesign');
  const p = last('terminalAnalyze');
  done(p, DB);
  assert.ok(s.stages.dbDesign.data);
  s.guide.nonfunc = '';   // 讨论被清空（例如手动删除答案）
  setStage('dbDesign');
  assert.equal(s.stage, 'dbDesign', 'tab stays reachable when a design already exists');
  await runStage('dbDesign');
  assert.ok(last('terminalAnalyze'), 'regeneration is allowed for an already-generated design');
});

test('dbDesign is the second tab: stage switch, generation payload, result landing and dialect sync', async () => {
  const s = fresh();
  Object.assign(s.guide, FULL_GUIDE);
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
  const s = fresh();
  Object.assign(s.guide, FULL_GUIDE);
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
