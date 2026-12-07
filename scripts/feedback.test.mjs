import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFeedback, feedbackSummary, pendingFeedbackItems, visibleFeedbackItems,
  cleanFeedbackLine, locateDraftAnswer, rewriteDraftAnswer, parseNumberedAnswers,
  mergeAutoFillRecords, MAX_FEEDBACK_ITEMS, questionKey, draftQuestionAnswers, confirmedQuestionAnswers, draftFreeText, serializeDraftAnswer, replaceDraftFreeText, removeDraftAnswer,
  quickAnswerOptions,
} from '../src/feedback.js';

test('structured replies split understanding, inline gaps and questions', () => {
  const parsed = parseFeedback([
    '理解：把扫描仪配置导出成 Excel。',
    '缺口：导出范围未定；密码与租户信息需脱敏；是否包含扫描文件列表。',
    '追问：导出的是配置本身还是扫描文件清单？；需要按租户拆分吗？',
  ].join('\n'));
  assert.equal(parsed.structured, true);
  assert.equal(parsed.understanding, '把扫描仪配置导出成 Excel。');
  assert.deepEqual(parsed.gaps, ['导出范围未定', '密码与租户信息需脱敏', '是否包含扫描文件列表。']);
  assert.deepEqual(parsed.questions, ['导出的是配置本身还是扫描文件清单？', '需要按租户拆分吗？']);
  assert.equal(feedbackSummary(parsed), '5 个待确认');
  assert.deepEqual(pendingFeedbackItems(parsed), [
    '导出范围未定', '密码与租户信息需脱敏', '是否包含扫描文件列表。',
    '导出的是配置本身还是扫描文件清单？', '需要按租户拆分吗？',
  ]);
});

test('「无」is not counted as a gap or question', () => {
  const parsed = parseFeedback('理解：导出配置\n缺口：无\n追问：无');
  assert.equal(parsed.structured, true);
  assert.deepEqual(parsed.gaps, []);
  assert.deepEqual(parsed.questions, []);
  assert.equal(feedbackSummary(parsed), '0 个待确认');
});

test('gaps and questions merge into 待确认 and drop punctuation-only duplicates', () => {
  const parsed = parseFeedback([
    '理解：导出扫描仪配置',
    '缺口：谁有导出权限。；导出范围',
    '追问：谁有导出权限；导出列',
  ].join('\n'));
  assert.deepEqual(pendingFeedbackItems(parsed), ['谁有导出权限。', '导出范围', '导出列']);
  assert.equal(feedbackSummary(parsed), '3 个待确认');
});

test('multi-line items under a section are collected and capped', () => {
  const lines = ['理解：一句话', '缺口：'];
  for (let i = 0; i < 8; i++) lines.push(`- 缺口条目 ${i}`);
  const parsed = parseFeedback(lines.join('\n'));
  assert.equal(parsed.gaps.length, MAX_FEEDBACK_ITEMS);
  assert.equal(parsed.gaps[0], '缺口条目 0');
});

test('legacy markdown replies fall back to a cleaned first-line summary', () => {
  const parsed = parseFeedback([
    '## 我理解的需求',
    '',
    '在扫描仪接入模块里增加 **导出 Excel** 功能，使用 `GET /platform/scanner/config/get`。',
    '',
    '## 遗漏或矛盾',
    '1. **导出对象有歧义**，需要确认。',
  ].join('\n'));
  assert.equal(parsed.structured, false);
  assert.equal(parsed.understanding, '在扫描仪接入模块里增加 导出 Excel 功能，使用 GET /platform/scanner/config/get。');
  assert.deepEqual(parsed.gaps, []);
  const texts = parsed.lines.map(l => l.text);
  assert.ok(texts.includes('我理解的需求'), 'heading kept as text');
  assert.ok(texts.includes('在扫描仪接入模块里增加 导出 Excel 功能，使用 GET /platform/scanner/config/get。'), 'bold and code markers stripped');
  assert.ok(texts.includes('导出对象有歧义，需要确认。'), 'ordered-list marker stripped');
  assert.equal(parsed.lines.find(l => l.text === '我理解的需求').heading, true);
  assert.equal(feedbackSummary(parsed), '自由回复');
});

test('a plain 问题： line in a legacy reply does not switch it to structured', () => {
  const parsed = parseFeedback('## 结论\n\n问题：需要确认导出范围。\n这是正文。');
  assert.equal(parsed.structured, false);
  assert.equal(parsed.questions.length, 0);
  assert.ok(parsed.lines.some(l => l.text === '问题：需要确认导出范围。'));
});

test('answered draft blocks are located and overwritten in place', () => {
  const draft = '原始回答\n\n问题：谁有导出权限\n回答：仅管理员\n\n问题：导出范围\n回答：当前租户';
  assert.equal(locateDraftAnswer(draft, '谁有导出权限')?.answer, '仅管理员');
  assert.equal(locateDraftAnswer(draft, '不存在的问题'), null);
  assert.equal(rewriteDraftAnswer(draft, '不存在的问题', '回答'), null);

  const next = rewriteDraftAnswer(draft, '谁有导出权限', '管理员 + 审计');
  assert.equal(next.previous, '仅管理员');
  assert.equal(next.text, '原始回答\n\n问题：谁有导出权限\n回答：管理员 + 审计\n\n问题：导出范围\n回答：当前租户');
});

test('an unchanged answer reports the existing block without rewriting the draft', () => {
  const draft = '问题：导出范围\n回答：当前租户';
  assert.deepEqual(rewriteDraftAnswer(draft, '导出范围', '当前租户'), { text: draft, previous: '当前租户' });
});

test('overwriting also drops duplicate blocks left by the old append behavior', () => {
  const draft = '问题：导出范围\n回答：旧值\n\n问题：导出范围\n回答：另一个旧值';
  assert.deepEqual(rewriteDraftAnswer(draft, '导出范围', '新值'), {
    text: '问题：导出范围\n回答：新值',
    previous: '旧值',
  });
});

test('questions with regex characters still match their own block', () => {
  const draft = '问题：导出（Excel）？\n回答：是';
  assert.equal(rewriteDraftAnswer(draft, '导出（Excel）？', '否').text, '问题：导出（Excel）？\n回答：否');
});

test('historical multiline answers are extracted and normalized without losing free text', () => {
  const draft = '原始需求说明\n\n问题：导出范围？\n回答：当前租户\n包含子组织\n\n普通备注\n\n问题：权限\n回答：管理员';
  assert.equal(questionKey(' 导出 范围。'), questionKey('导出范围？'));
  assert.deepEqual(confirmedQuestionAnswers(draft).map(({ question, answer }) => ({ question, answer })), [
    { question: '导出范围？', answer: '当前租户\n包含子组织' },
    { question: '权限', answer: '管理员' },
  ]);
  assert.equal(draftQuestionAnswers(draft).length, 2);
  assert.equal(draftFreeText(draft), '原始需求说明\n\n普通备注');
  const changed = rewriteDraftAnswer(draft, '导出范围', '本组织\n不含子组织');
  assert.ok(changed.text.includes('回答：本组织\n不含子组织\n\n普通备注'));
  assert.ok(!changed.text.includes('包含子组织'));
  assert.ok(changed.text.endsWith('问题：权限\n回答：管理员'));
});

test('overwriting adjacent question blocks preserves their separating newline', () => {
  const draft = '问题：A\n回答：a\n问题：B\n回答：b';
  const next = rewriteDraftAnswer(draft, 'A', 'new').text;
  assert.equal(next, '问题：A\n回答：new\n问题：B\n回答：b');
  assert.equal(locateDraftAnswer(next, 'B')?.answer, 'b');
});

test('paragraph answers round-trip through explicit continuation lines', () => {
  const answer = '第一段\n\n第二段\n问题：这只是答案内的说明\n回答：不是新问题';
  const draft = `原始说明\n\n问题：范围\n回答：${serializeDraftAnswer(answer)}\n\n普通备注`;
  assert.equal(locateDraftAnswer(draft, '范围')?.answer, answer);
  assert.equal(draftQuestionAnswers(draft).length, 1);
  const updated = rewriteDraftAnswer(draft, '范围', '新答案\n\n新段落').text;
  assert.equal(locateDraftAnswer(updated, '范围')?.answer, '新答案\n\n新段落');
  assert.equal(draftFreeText(updated), '原始说明\n\n普通备注');
  assert.ok(!updated.includes('第二段'));
});

test('editing the base answer leaves structured question blocks unchanged', () => {
  const block = `问题：范围\n回答：${serializeDraftAnswer('第一段\n\n第二段')}`;
  const draft = `原始说明\n\n${block}\n\n补充说明`;
  const next = replaceDraftFreeText(draft, '修改后的基础说明');
  assert.equal(draftFreeText(next), '修改后的基础说明');
  assert.equal(locateDraftAnswer(next, '范围')?.answer, '第一段\n\n第二段');
  assert.ok(next.endsWith(block));
});

test('same-value updates still remove normalized duplicate question blocks', () => {
  const draft = '问题：范围？\n回答：当前租户\n\n问题：范围。\n回答：重复旧答案';
  assert.equal(rewriteDraftAnswer(draft, '范围', '当前租户').text, '问题：范围？\n回答：当前租户');
});

test('ignored items are filtered by exact text', () => {
  const items = ['A', 'B', 'C'];
  assert.deepEqual(visibleFeedbackItems(items, ['B']), ['A', 'C']);
  assert.deepEqual(visibleFeedbackItems(items, []), items);
  assert.deepEqual(visibleFeedbackItems(items, ['B', 'B']), ['A', 'C']);
});

test('numbered AI answers map to questions and skip invalid entries', () => {
  assert.deepEqual(parseNumberedAnswers([
    '1. 当前租户',
    '2、待补充',
    '3) 文件名和大小',
    '3. 重复答案',
    '4. 越界',
  ].join('\n'), ['导出范围', '脱敏规则', '导出内容']), [
    { question: '导出范围', text: '当前租户' },
    { question: '导出内容', text: '文件名和大小' },
  ]);
  assert.deepEqual(parseNumberedAnswers('1. 回答：当前租户', ['导出范围']), [
    { question: '导出范围', text: '当前租户' },
  ]);
});

test('auto-fill records prefer the newer value across old and new storage', () => {
  const records = mergeAutoFillRecords({
    followUps: [{ question: '范围', text: '旧值', updatedAt: '2026-01-01T00:00:00.000Z' }],
    autoFills: [
      { question: '范围', text: '新值', updatedAt: '2026-01-02T00:00:00.000Z' },
      { question: '权限', text: '管理员' },
    ],
  });
  assert.deepEqual(records.map(({ question, text }) => ({ question, text })), [
    { question: '范围', text: '新值' },
    { question: '权限', text: '管理员' },
  ]);
});

test('cleanFeedbackLine strips inline markdown without touching ordinary punctuation', () => {
  assert.equal(cleanFeedbackLine('**重点**：`code` 与 [链接](https://x)'), '重点：code 与 链接');
  assert.equal(cleanFeedbackLine('正常的一句话，不需要改动。'), '正常的一句话，不需要改动。');
});

test('removing a question block keeps the surrounding free text and sibling blocks', () => {
  const draft = '导出配置\n\n问题：范围？\n回答：当前租户\n\n问题：格式？\n回答：Excel';
  assert.deepEqual(removeDraftAnswer(draft, '范围'), { text: '导出配置\n\n问题：格式？\n回答：Excel', previous: '当前租户' });
  assert.deepEqual(removeDraftAnswer(draft, '格式？'), { text: '导出配置\n\n问题：范围？\n回答：当前租户', previous: 'Excel' });
  // 只剩这一块时基础回答可以为空；多行答案整块删除；重复的同题块一起清掉。
  assert.equal(removeDraftAnswer('问题：范围？\n回答：当前租户', '范围？').text, '');
  assert.equal(removeDraftAnswer('正文\n\n问题：范围？\n回答：第一行\n第二行\n\n问题：其它？\n回答：无', '范围？').text, '正文\n\n问题：其它？\n回答：无');
  assert.equal(removeDraftAnswer('问题：范围？\n回答：旧\n\n问题：范围？\n回答：新', '范围？').text, '');
  assert.equal(removeDraftAnswer(draft, '不存在？'), null);
  assert.equal(removeDraftAnswer(draft, ''), null);
});

test('four-line replies carry quick answer options aligned with their questions', () => {
  const parsed = parseFeedback([
    '理解：下单叠加优惠券',
    '缺口：范围未定',
    '追问：最低应付金额？；能否叠加会员券？',
    '候选：0.01 元/1 元/与现有规则保持一致；可以/不可以',
  ].join('\n'));
  assert.deepEqual(parsed.candidates, [
    ['0.01 元', '1 元', '与现有规则保持一致'],
    ['可以', '不可以'],
  ]);
  assert.deepEqual(quickAnswerOptions(parsed), {
    'q:最低应付金额': ['0.01 元', '1 元', '与现有规则保持一致'],
    'q:能否叠加会员券': ['可以', '不可以'],
  });
  // 旧的三行回复没有候选：不报错、不产生选项。
  assert.deepEqual(quickAnswerOptions(parseFeedback('理解：A\n缺口：无\n追问：范围？')), {});
  // 「候选：无」以及组数与问题数不一致时安全降级。
  assert.deepEqual(quickAnswerOptions(parseFeedback('理解：A\n缺口：无\n追问：无\n候选：无')), {});
  const extra = parseFeedback('理解：A\n缺口：无\n追问：范围？\n候选：当前租户/全部；多余的一组');
  assert.deepEqual(quickAnswerOptions(extra), { 'q:范围': ['当前租户', '全部'] });
  // 每问最多保留 3 个选项。
  const capped = parseFeedback('理解：A\n缺口：无\n追问：范围？\n候选：a/b/c/d');
  assert.deepEqual(capped.candidates[0], ['a', 'b', 'c']);
});
