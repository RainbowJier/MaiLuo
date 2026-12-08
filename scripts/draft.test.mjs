import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DRAFT_ENTRIES, normalizeSlot, normalizeParts, normalizeEntry, normalizeDraft, createEmptyDraft,
  entriesFromText, entryText, draftText, entryTag, isPending, pendingCount, stepCountLabel, isDraftFinalized,
  sameText, parseDraftReply, buildDraftPrompt, draftContext, logStep, newEntryId, openSlots,
} from '../src/draft.js';

const KEYS = ['goal', 'flow', 'exceptions', 'nonfunc'];
const STEPS = [
  { key: 'goal', title: '需求目标', question: '要解决什么问题？' },
  { key: 'flow', title: '主流程场景', question: '流程怎么走？' },
  { key: 'exceptions', title: '异常与边界', question: '哪些情况会失败？' },
  { key: 'nonfunc', title: '非功能约束', question: '有什么约束？' },
];
const slot = (question, extra = {}) => normalizeSlot({ question, options: ['甲', '乙'], ...extra });

const entry = (parts, extra = {}) => ({ id: 'e1', origin: 'ai', confirmed: false, parts: normalizeParts(parts), ...extra });

test('a slot needs a question; options accept strings or objects, are deduped and capped', () => {
  assert.equal(normalizeSlot(null), null);
  assert.equal(normalizeSlot({ options: ['甲'] }), null, 'a slot without a question is dropped');
  const s = normalizeSlot({
    question: ' 默认展开几层？ ', why: '树很深会变慢',
    options: ['只展开第 1 层', { label: '展开到第 2 层', desc: '数据更多' }, '只展开第 1 层', '', ...Array.from({ length: 6 }, (_, i) => `多余${i}`)],
    value: '只展开第 1 层',
  });
  assert.equal(s.question, '默认展开几层？');
  assert.equal(s.why, '树很深会变慢');
  assert.deepEqual(s.options.map(o => o.label), ['只展开第 1 层', '展开到第 2 层', '多余0', '多余1', '多余2'], 'max 5 options, duplicates removed');
  assert.equal(s.options[1].desc, '数据更多');
  assert.equal(s.answer, null, 'not confirmed yet');
  assert.equal(s.value, '只展开第 1 层');
  assert.deepEqual(s.options.filter(o => o.suggested).map(o => o.label), ['只展开第 1 层'], 'the option matching the inferred value is the suggestion');
});

test('a suggested option is only what the model flags or what matches the inferred value', () => {
  const flagged = normalizeSlot({ question: 'Q', options: [{ label: 'A', suggested: true }, 'B', { label: 'C', recommended: true }] });
  assert.deepEqual(flagged.options.filter(o => o.suggested).map(o => o.label), ['A', 'C']);
  const none = normalizeSlot({ question: 'Q', options: ['A', 'B'] });
  assert.equal(none.options.some(o => o.suggested), false, 'no default suggestion when the model gave none');
  const confirmed = normalizeSlot({ question: 'Q', options: ['A', 'B'], answer: ' 其他写法 ' });
  assert.equal(confirmed.answer, '其他写法');
});

test('parts merge adjacent text and cap slots', () => {
  const parts = normalizeParts(['部门树', ' 默认展开到 ', { question: '展开几层？', options: ['1', '2'] }, '，按 ',
    { question: '排序？', options: ['时间'] }, { question: '第三？', options: ['x'] }, { question: '第四？', options: ['y'] }, '。', '']);
  assert.equal(parts.length, 6, 'two merged text runs + three slots + trailing text; the 4th slot and empty text are dropped');
  assert.equal(parts[0].text, '部门树默认展开到');
  assert.equal(normalizeParts(['expand to', 'level 2'])[0].text, 'expand to level 2', 'latin words keep a space when merged');
  assert.equal(parts.at(-1).text, '。');
  assert.equal(parts.filter(p => p.slot).length, 3);
  assert.deepEqual(normalizeParts(null), []);
  assert.deepEqual(normalizeParts(['', '   ']), []);
});

test('entries can be strings, { text } or { parts }; entries without content are dropped', () => {
  assert.deepEqual(normalizeEntry('一句结论'), { origin: 'ai', confirmed: false, parts: [{ text: '一句结论' }] });
  assert.equal(normalizeEntry({ text: '另一句' }).parts[0].text, '另一句');
  assert.equal(normalizeEntry({ parts: ['a', { question: 'Q', options: ['x'] }] }).parts.length, 2);
  assert.deepEqual(normalizeEntry({ origin: 'me', confirmed: true, parts: [{ text: '存过的片段' }] }, 'me'),
    { origin: 'me', confirmed: true, parts: [{ text: '存过的片段' }] }, 'stored text parts ({ text }) survive reload');
  assert.equal(normalizeEntry({ parts: [], confirmed: true }), null);
  assert.equal(normalizeEntry({ parts: ['   '] }), null);
  assert.equal(normalizeEntry(null), null);
  assert.equal(normalizeEntry(42), null);
  assert.equal(normalizeEntry({ text: 'x', confirmed: 'yes' }).confirmed, false, 'confirmed must be an explicit true');
});

test('free text becomes one entry per line without list markers; old Q&A blocks can be skipped', () => {
  const own = entriesFromText('建设部门管理\n1. 支持多级子部门\n- 删除要确认\n\n', 'me');
  assert.deepEqual(own.map(e => e.parts[0].text), ['建设部门管理', '支持多级子部门', '删除要确认']);
  assert.ok(own.every(e => e.origin === 'me' && e.confirmed === true));
  const legacy = entriesFromText('建设部门管理\n问题：有员工能否删除\n回答：不能\n  | 续行\n部门名称唯一', 'me', { dropQA: true });
  assert.deepEqual(legacy.map(e => e.parts[0].text), ['建设部门管理', '部门名称唯一']);
  assert.deepEqual(entriesFromText('  \n\n'), []);
});

test('an entry reads as one sentence; open slots are marked only when asked', () => {
  const e = entry(['部门树默认展开到 ', slot('展开几层？', { value: '第 1 层' }), '。']);
  assert.equal(entryText(e), '部门树默认展开到第 1 层。');
  assert.equal(entryText(e, { markOpen: true }), '部门树默认展开到第 1 层（待确认）。');
  assert.equal(entryText(entry(['还带有 ', slot('哪些字段？'), '。']), { markOpen: true }), '还带有待确认（哪些字段？）。');
  const confirmed = entry(['按 ', { ...slot('排序？', { value: '时间' }), answer: '名称' }, '。']);
  assert.equal(entryText(confirmed), '按名称。', 'a confirmed slot reads as its answer');
  assert.equal(draftText({ entries: [e, confirmed] }), '1. 部门树默认展开到第 1 层（待确认）。\n2. 按名称。');
  assert.equal(draftText({ entries: [] }), '');
});

test('tags follow state: mine, inferred, waiting, AI-added, confirmed', () => {
  assert.equal(entryTag(entry(['x'], { origin: 'me' })).kind, 'me');
  assert.equal(entryTag(entry(['x'], { origin: 'me', confirmed: false })).label, '来自你的回答');
  assert.equal(entryTag(entry(['x ', slot('Q', { value: '推断' })])).kind, 'ai');
  assert.equal(entryTag(entry(['x ', slot('Q', { value: '推断' })])).label, 'AI 推断');
  assert.equal(entryTag(entry(['x ', slot('Q')])).kind, 'wait');
  assert.equal(entryTag(entry(['x'])).kind, 'new', 'AI-written without slots is not confirmed until the user says so');
  assert.equal(entryTag(entry(['x'], { confirmed: true })).kind, 'done');
  assert.equal(entryTag(entry(['x ', { ...slot('Q'), answer: '甲' }])).kind, 'new', 'answering every slot is not enough; the entry is confirmed by the caller');
  // 这一条有一条改写建议等着认可或还原：标签跟着变，不管原文是谁写的。
  const mine = entry(['自己写的'], { origin: 'me', confirmed: true });
  const step = { entries: [mine], proposals: { e1: { parts: [{ text: '改写后的' }], reason: 'r', at: 'x' } } };
  assert.deepEqual(entryTag(mine, step), { kind: 'revise', label: 'AI 改写 · 待你确认' });
  assert.equal(entryTag(mine).kind, 'me', 'without the step the tag only reflects the entry itself');
});

test('pending entries are open slots, unconfirmed AI entries or entries awaiting a rewrite; finalization needs every step drafted', () => {
  assert.equal(isPending(entry(['x'], { origin: 'me' })), false);
  assert.equal(isPending(entry(['x'])), true);
  assert.equal(isPending(entry(['x'], { confirmed: true })), false);
  assert.equal(isPending(entry(['x ', slot('Q')], { confirmed: true })), true, 'an open slot keeps an entry pending');
  const mine = entry(['自己写的'], { origin: 'me' });
  const proposed = { entries: [mine], proposals: { e1: { parts: [{ text: '改写后的' }], reason: 'r', at: 'x' } } };
  assert.equal(isPending(mine, proposed), true, 'a rewrite waiting for a decision keeps the entry pending, even one the user wrote');
  assert.equal(stepCountLabel(proposed), '1 条 · 待确认 1');
  const draft = createEmptyDraft(KEYS);
  assert.equal(isDraftFinalized(draft), false);
  draft.goal.entries = [entry(['a'], { origin: 'me' })];
  draft.flow.entries = [entry(['b'], { confirmed: true })];
  draft.exceptions.entries = [entry(['c ', slot('Q')])];
  draft.nonfunc.entries = [entry(['d'], { origin: 'me' }), entry(['e'])];
  assert.equal(pendingCount(draft), 2);
  assert.equal(stepCountLabel(draft.goal), '1 条');
  assert.equal(stepCountLabel(draft.exceptions), '1 条 · 待确认 1');
  assert.equal(stepCountLabel(draft.nonfunc), '2 条 · 待确认 1');
  assert.equal(stepCountLabel(createEmptyDraft(KEYS).goal), '未起草');
  assert.equal(isDraftFinalized(draft), false);
  draft.exceptions.entries[0].parts[1].slot.answer = '甲';
  draft.nonfunc.entries[1].confirmed = true;
  draft.exceptions.entries[0].confirmed = true;
  assert.equal(isDraftFinalized(draft), true);
  assert.equal(openSlots(draft.exceptions.entries[0]).length, 0);
});

test('a repeated sentence is recognized across punctuation and spacing; different rules are kept apart', () => {
  assert.equal(sameText('删除后不保留历史数据。', '删除后不保留历史数据'), true);
  assert.equal(sameText('删除前需要二次确认。', '删除前需要 二次 确认'), true);
  assert.equal(sameText('删除后不保留历史数据', '删除后不保留历史数据记录'), true, 'near-verbatim repeats are caught');
  assert.equal(sameText('有员工的部门不能删除', '同级部门名称不能重复'), false);
  assert.equal(sameText('删除需要二次确认', '修改需要二次确认'), false, 'rules that differ in their key word are different');
  assert.equal(sameText('批量删除失败时整批回滚', '批量删除失败时逐个跳过'), false);
  assert.equal(sameText('删除后保留历史数据', '删除后不保留历史数据'), false, 'a missing 不 is a different rule');
  assert.equal(sameText('删除后不保留历史数据', '删除后不保留历史资料'), false, 'when in doubt the entry is kept');
  // 换个说法的重复靠提示词规则和全量上下文拦，这里只拦近乎原样的重复。
  assert.equal(sameText('删了的历史数据也不要保留', '删除后不保留历史数据'), false);
  assert.equal(sameText('', 'x'), false);
});

test('draft replies parse from plain JSON, code fences, prose, bare arrays and loose shapes', () => {
  const reply = { entries: ['部门树支持按名称搜索。',
    { parts: ['部门树默认展开到 ', { question: '展开几层？', value: '第 1 层', options: [{ label: '只展开第 1 层', desc: '最快', suggested: true }, '第 2 层'] }, '。'] }],
    summary: '新增一条' };
  const plain = parseDraftReply(JSON.stringify(reply));
  assert.equal(plain.entries.length, 2);
  assert.equal(plain.summary, '新增一条');
  assert.equal(plain.entries[0].parts[0].text, '部门树支持按名称搜索。');
  assert.equal(plain.entries[1].parts[1].slot.options.length, 2);
  assert.equal(plain.entries[1].parts[1].slot.answer, null);
  assert.deepEqual(parseDraftReply('```json\n' + JSON.stringify(reply, null, 2) + '\n```'), plain);
  assert.deepEqual(parseDraftReply('好的，草稿如下：\n' + JSON.stringify(reply) + '\n以上。'), plain);
  assert.deepEqual(parseDraftReply("I can't output JSON, but here: " + JSON.stringify(reply)), plain, 'braces inside prose strings do not confuse the scan');
  assert.equal(parseDraftReply('[ "只有一句" ]').entries[0].parts[0].text, '只有一句');
  assert.equal(parseDraftReply('{"entries": {"a": "甲", "b": "乙"}}').entries.length, 2, 'entries may be an object');
  assert.equal(parseDraftReply('{"entries": ["甲",], "summary": "x",}').entries.length, 1, 'trailing commas are tolerated');
  assert.equal(parseDraftReply('{"entries": [{"text": "部门树"}]}').entries[0].parts[0].text, '部门树', 'an entry may be { text }');
});

test('a JSON snippet in the prose does not hide the real envelope after it', () => {
  const reply = JSON.stringify({ entries: ['真正的条目'] });
  assert.equal(parseDraftReply('先说明一下：{"note": "草稿如下"} 然后：\n' + reply).entries[0].parts[0].text, '真正的条目');
  assert.equal(parseDraftReply('```json\n{"note": "不是信封"}\n```\n' + reply).entries[0].parts[0].text, '真正的条目',
    'a non-envelope fence does not stop the scan');
  // 前文超过 200KB 或带大量非信封花括号时，末尾的真正 JSON 仍可解析
  const noisyPrefix = '说明 {a:1} '.repeat(26_000);
  assert.equal(parseDraftReply(`${noisyPrefix}\n${reply}`).entries[0].parts[0].text, '真正的条目',
    'tail slicing keeps the final envelope even after oversized prose');
});

test('an entry is capped at 400 characters across all its text parts', () => {
  const long = normalizeEntry({ parts: ['甲'.repeat(300), '乙'.repeat(300)] });
  const text = long.parts.map(part => part.text || '').join('');
  assert.equal(text.length, 400);
  assert.ok(text.startsWith('甲'.repeat(300)), 'the earlier part is kept whole');
  assert.ok(text.endsWith('…'), 'a cut entry says it was cut');
  assert.deepEqual(normalizeEntry({ parts: long.parts }), long, 'normalizing again changes nothing');
});

test('an empty entries list is a valid "nothing to add" reply; unusable text is not', () => {
  const empty = parseDraftReply('{"entries": [], "summary": "没有要补充的"}');
  assert.deepEqual(empty, { entries: [], summary: '没有要补充的' });
  for (const bad of ['', '   ', '好的，我已经完成了。', '{ "entries": "不是数组" }', '{ "note": "没有 entries" }',
    '{"entries": [42, null]}', '{"entries": ["", "   "], "summary": "x"}', '{"text": "部门树", "value": "x"}', '```json\n{ "entries": [\n```']) {
    assert.equal(parseDraftReply(bad), null, `must be unusable: ${JSON.stringify(bad)}`);
  }
});

test('reply entries are capped and slots inside them are capped too', () => {
  const many = { entries: Array.from({ length: MAX_DRAFT_ENTRIES + 5 }, (_, i) => `第 ${i} 条`) };
  assert.equal(parseDraftReply(JSON.stringify(many)).entries.length, MAX_DRAFT_ENTRIES);
  const slots = { entries: [{ parts: Array.from({ length: 5 }, (_, i) => ({ question: `Q${i}`, options: ['x'] })) }] };
  assert.equal(openSlots(parseDraftReply(JSON.stringify(slots)).entries[0]).length, 3);
});

test('normalizeDraft rebuilds every step, drops malformed entries and keeps proposals, objections and the log', () => {
  const draft = createEmptyDraft(KEYS);
  assert.deepEqual(Object.keys(draft), KEYS);
  assert.ok(KEYS.every(k => draft[k].entries.length === 0 && draft[k].version === 0));
  draft.goal.entries = [{ id: 'e1', origin: 'ai', confirmed: true, parts: [{ text: '规则一' }] }, { id: 'e1', origin: 'ai', parts: [{ text: 'id 重复但保留' }] }];
  draft.goal.proposals = { e1: { parts: [{ text: '改写后的规则一' }], reason: '太绝对', at: 't1' }, e404: { parts: [{ text: '条目已删除' }] }, bad: 'x' };
  draft.goal.objections = [{ reason: '停用还是要的', proposalText: '不提供停用', at: 't0' }, { proposalText: '没有原因' }];
  draft.goal.log = [{ v: 2, at: 't2', text: '你确认了规则一' }, { v: 1, at: 't1', text: 'MaiLuo 起草' }, { text: '' }];
  draft.goal.version = 2;
  draft.flow.entries = [{ id: 'e9', origin: 'me', parts: [{ text: '我写的' }] }, { id: 'e10', parts: [] }, '不是对象', { id: 'e11', parts: ['字符串片段'] }];
  const loaded = normalizeDraft(JSON.parse(JSON.stringify(draft)), { keys: KEYS });
  assert.deepEqual(loaded.goal.entries.map(e => e.id), ['e1', 'e2'], 'a duplicate id gets a new one instead of losing the entry');
  assert.equal(loaded.goal.entries[0].confirmed, true);
  assert.deepEqual(Object.keys(loaded.goal.proposals), ['e1'], 'proposals for missing entries are dropped');
  assert.equal(loaded.goal.proposals.e1.parts[0].text, '改写后的规则一');
  assert.equal(loaded.goal.objections.length, 1);
  assert.equal(loaded.goal.log.length, 2);
  assert.equal(loaded.goal.version, 2);
  assert.deepEqual(loaded.flow.entries.map(e => [e.id, e.origin, e.parts[0].text]), [['e9', 'me', '我写的'], ['e11', 'ai', '字符串片段']]);
  assert.equal(loaded.exceptions.entries.length, 0);
});

test('without a stored draft, the old free-text answers become the first entries', () => {
  const draft = normalizeDraft(null, { keys: KEYS, legacyGuide: { goal: '建设部门管理\n问题：能否删除\n回答：不能', flow: '   ' } });
  assert.deepEqual(draft.goal.entries.map(e => [e.id, e.origin, e.confirmed, e.parts[0].text]), [['e1', 'me', true, '建设部门管理']]);
  assert.equal(draft.goal.version, 1);
  assert.equal(draft.goal.log[0].text, '由你之前写下的回答整理而来');
  assert.equal(draft.flow.entries.length, 0);
  const stored = normalizeDraft({ goal: { entries: [{ id: 'e1', parts: ['已存的草稿'] }] } }, { keys: KEYS, legacyGuide: { flow: '旧文字不该再进来' } });
  assert.equal(stored.flow.entries.length, 0, 'legacy text is only used when no draft was ever stored');
});

test('every change records a version; ids never collide', () => {
  const step = createEmptyDraft(KEYS).goal;
  logStep(step, 'MaiLuo 起草');
  logStep(step, '你确认了第 1 条', '2026-12-08T00:00:00.000Z');
  assert.equal(step.version, 2);
  assert.deepEqual(step.log.map(l => [l.v, l.text]), [[2, '你确认了第 1 条'], [1, 'MaiLuo 起草']]);
  assert.equal(step.log[0].at, '2026-12-08T00:00:00.000Z');
  step.entries = [{ id: 'e1' }, { id: 'e3' }];
  assert.equal(newEntryId(step), 'e4');
  step.entries = [{ id: 'e2' }, { id: 'e3' }, { id: 'e4' }];
  assert.equal(newEntryId(step), 'e5', 'skips ids that are already used');
});

/* ---------------- 提示词 ---------------- */

const draft = () => {
  const d = createEmptyDraft(KEYS);
  d.goal.entries = [entry(['建设部门管理'], { origin: 'me' }), entry(['默认展开到 ', slot('展开几层？', { value: '第 1 层' }), '。'], { id: 'e2' })];
  d.goal.objections = [{ reason: '停用还是要的', proposalText: '不提供停用', at: '' }];
  d.flow.entries = [entry(['新增、修改、删除部门'], { id: 'e1', origin: 'me' })];
  return d;
};
const base = { steps: STEPS, draft: draft(), key: 'exceptions', name: '部门管理', notes: '要兼容旧页面' };

test('every request carries all four steps and the objections the user has raised', () => {
  const context = draftContext({ steps: STEPS, draft: base.draft });
  assert.match(context, /【四步草稿】/);
  assert.match(context, /【需求目标】\n1\. 建设部门管理\n2\. 默认展开到第 1 层（待确认）。（AI 推断）/);
  assert.match(context, /【主流程场景】\n1\. 新增、修改、删除部门/);
  assert.match(context, /【异常与边界】\n（未起草）/);
  assert.match(context, /【非功能约束】\n（未起草）/);
  assert.match(context, /【用户否决过的改写】[\s\S]*- 需求目标：停用还是要的/);
  // 还没处理的改写建议也带上：续写不要再重复这条建议。
  base.draft.flow.proposals.e1 = { parts: [{ text: '新增、修改、删除、停用部门' }], reason: '停用也要', at: 'x' };
  assert.match(draftContext({ steps: STEPS, draft: base.draft }), /【主流程场景】\n1\. 新增、修改、删除部门（AI 改写 · 待你确认，建议改为：新增、修改、删除、停用部门）/);
});

test('seed, continue and rewrite prompts each state their own task on top of the shared rules', () => {
  const seed = buildDraftPrompt({ ...base, mode: 'seed' });
  assert.match(seed, /【需求草稿 · 异常与边界 · 起草】/);
  assert.match(seed, /需求：部门管理/);
  assert.match(seed, /【补充说明】要兼容旧页面/);
  assert.match(seed, /这一步要回答的问题是：哪些情况会失败？/);
  assert.match(seed, /还没有草稿[\s\S]*3 到 6 条/);
  assert.match(seed, /【四步草稿】/);
  assert.match(seed, /一条规则只出现一次/);
  assert.match(seed, /不写问句/);
  assert.match(seed, /"suggested": true/);
  assert.match(seed, /只输出下面这样的一个 JSON 对象/);
  assert.doesNotMatch(seed, /undefined/);

  const more = buildDraftPrompt({ ...base, key: 'goal', mode: 'continue' });
  assert.match(more, /【需求草稿 · 需求目标 · 续写】/);
  assert.match(more, /只补充「需求目标」里还没有的结论，最多 3 条/);
  assert.match(more, /\{ "entries": \[\], "summary": "没有要补充的" \}/);

  const rewrite = buildDraftPrompt({ ...base, key: 'goal', mode: 'rewrite', entry: base.draft.goal.entries[1], entryNo: 2, reason: '默认应该全部展开' });
  assert.match(rewrite, /【需求草稿 · 需求目标 · 改写】/);
  assert.match(rewrite, /第 2 条不对/);
  assert.match(rewrite, /原条目：默认展开到第 1 层。/);
  assert.match(rewrite, /哪里不对：默认应该全部展开/);
  assert.match(rewrite, /entries 里只放改写后的这一条/);

  assert.equal(buildDraftPrompt({ ...base, mode: 'unknown' }), '');
  assert.equal(buildDraftPrompt({ ...base, key: 'nope', mode: 'seed' }), '');
  assert.equal(buildDraftPrompt({ ...base, mode: 'seed', name: '', notes: '' }).includes('【补充说明】'), false);
});
