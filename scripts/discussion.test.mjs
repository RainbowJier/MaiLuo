import {
  addFlowNode, createFlowFromMarkdown, decisionForFlowNode, readBusinessFlow, syncFlowNodeStatus, updateFlowNode,
} from '../src/discussion-flow.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  emptyDiscussion, normalizeDiscussion, loadDiscussion, commitDiscussion, editDocument,
  discussionNotes, buildDiscussionPrompt, parseDiscussionReply, applyDiscussionReply,
  resolveDecisionConflict, suggestConflictUpdate, hasDecisionConflict,
} from '../src/discussion.js';
import { canonicalizeSessions, GUIDE_STEPS, isDiscussionComplete } from '../src/session-key.js';

const question = { key: 'order.coupon.limit', question: '单笔订单最多用几张券？', why: '影响优惠金额', options: ['3 张', '5 张'] };
const turn = (doc, decisions = [], next = null, message = '已整理。') => ({ document: doc, message, decisions, question: next });
const answer = { ...question, answer: '3 张', status: 'confirmed', anchor: '单笔订单最多使用 3 张券。' };

function apply(d, payload, input = '') {
  const parsed = parseDiscussionReply(JSON.stringify(payload));
  assert.ok(parsed);
  return applyDiscussionReply(d, parsed, input);
}

test('先合并用户决定，同一业务 key 的换问法不重复询问', () => {
  const d = emptyDiscussion();
  assert.equal(apply(d, turn('# 订单\n\n单笔订单最多使用 3 张券。', [answer]), '单笔订单最多使用 3 张券。'), true);
  const version = d.version;
  assert.equal(apply(d, turn(d.document, [], { ...question, question: '每单最多叠加几张优惠券？' }), '再看一遍'), true);
  assert.equal(d.version, version);
  assert.equal(d.decisions.length, 1);
  assert.equal(d.decisions[0].answer, '3 张');
  assert.equal(d.decisions[0].status, 'confirmed');
  assert.equal(d.messages.at(-1).text, '已沿用现有决定，文档已同步。');
});

test('模型不能自行更改用户决定，但用户明确改口可以更新', () => {
  const d = emptyDiscussion();
  apply(d, turn('# 订单\n\n单笔订单最多使用 3 张券。', [answer]), answer.anchor);
  const changed = { ...answer, answer: '5 张', anchor: '最多使用 5 张券', evidence: '改成 5 张' };
  assert.equal(apply(d, turn('# 订单\n\n最多使用 5 张券', [changed]), '再检查一下'), false);
  assert.equal(d.decisions[0].answer, '3 张');
  assert.match(d.document, /3 张/);
  assert.equal(apply(d, turn('# 订单\n\n最多使用 5 张券', [changed]), '把上限改成 5 张'), true);
  assert.equal(d.decisions[0].answer, '5 张');
});

test('仅真实冲突才能重新打开已确定的同一决策', () => {
  const d = emptyDiscussion();
  apply(d, turn('# 订单\n\n最多使用 3 张券', [answer]), '最多使用 3 张券');
  const conflicting = { ...question, conflict: '改成 5 张', why: '新要求与旧上限不同' };
  apply(d, turn(d.document, [], conflicting), '现在改成 5 张');
  assert.equal(d.decisions[0].status, 'open');
  assert.match(d.decisions[0].why, /3 张/);
  assert.equal(d.decisions.length, 1);
});

test('暂缓和排除的事项在后续轮次不再反复打扰', () => {
  for (const status of ['deferred', 'excluded']) {
    const d = emptyDiscussion();
    const evidence = status === 'deferred' ? '先放着' : '不做退款';
    apply(d, turn('# 订单', [{ ...question, status, evidence }]), evidence);
    apply(d, turn('# 订单', [], question), '继续');
    assert.equal(d.decisions[0].status, status);
    assert.equal(d.decisions.length, 1);
    assert.ok(!d.decisions.some(item => item.status === 'open'));
  }
});

test('没有用户依据的推断只能作为建议，不能冒充已确认', () => {
  const d = emptyDiscussion();
  apply(d, turn('# 优惠券\n\n每笔订单最多使用 3 张券。', [answer]), '做一个优惠券功能');
  assert.equal(d.decisions[0].status, 'suggested');
  apply(d, turn(d.document, [{ ...answer, evidence: '最多 3 张' }]), '最多 3 张');
  assert.equal(d.decisions[0].status, 'confirmed');
});

test('不同业务范围可以各自保留一个同名问题', () => {
  const d = emptyDiscussion();
  apply(d, turn('# 订单\n\n订单需要审核。', [{
    key: 'order.review', question: '是否需要审核？', answer: '需要', status: 'confirmed', evidence: '订单需要审核',
  }]), '订单需要审核');
  apply(d, turn(d.document, [], { key: 'refund.review', question: '是否需要审核？', options: ['需要', '不需要'] }), '退款也需要审核');
  assert.equal(d.decisions.length, 2);
  assert.equal(d.decisions.find(item => item.key === 'refund.review').status, 'open');
});

test('正文删改已锚定的确定规则却不同步决定时拒绝整轮', () => {
  const d = emptyDiscussion();
  const anchored = { ...answer, anchor: '每笔订单最多使用 3 张券。' };
  apply(d, turn('# 优惠券\n\n每笔订单最多使用 3 张券。', [anchored]), '每笔订单最多使用 3 张券。');
  const version = d.version;
  assert.equal(apply(d, turn('# 优惠券\n\n每笔订单最多使用 5 张券。', [], null, '已检查'), '再检查一下'), false);
  assert.equal(d.version, version);
  assert.match(d.document, /3 张/);
});

test('快照保存决策，手动删改确定内容时保留决定并记录正文冲突', () => {
  const d = emptyDiscussion();
  apply(d, turn('# 订单\n\n单笔订单最多使用 3 张券。', [answer]), '单笔订单最多使用 3 张券。');
  editDocument(d, '# 订单\n\n单笔订单最多使用 5 张券。');
  assert.equal(d.decisions.length, 1);
  assert.equal(d.decisions[0].status, 'confirmed');
  assert.equal(hasDecisionConflict(d), true);
  assert.equal(d.decisions[0].conflict.previousAnswer, '3 张');
  assert.equal(d.decisions[0].conflict.previousAnchor, answer.anchor);
  assert.equal(isDiscussionComplete({ discussion: { ...d, confirmed: true } }), false);
  assert.equal(d.history[0].decisions[0].answer, '3 张');
  assert.equal(d.confirmed, false);
  const snap = d.history[0];
  commitDiscussion(d, snap.document, snap.decisions, '恢复');
  assert.equal(d.decisions[0].answer, '3 张');
  assert.equal(hasDecisionConflict(d), false);
  assert.match(d.history[0].document, /5 张/);
});

test('选项影响面、来源和冲突三选一处理保持决策-文档-流程闭环', () => {
  const rich = {
    key: 'order.stock.policy',
    question: '下单后库存怎么处理？',
    why: '影响超卖与超时释放',
    anchor: '处理订单库存',
    affects: ['核心流程'],
    options: [
      { label: '下单预占', desc: '保留 15 分钟', affects: ['库存表', '超时分支'], suggested: true },
      { label: '直接扣减', desc: '取消需回补', affects: ['库存表'] },
    ],
  };
  const doc = '# 订单\n\n## 核心流程\n1. 提交订单\n2. 处理订单库存\n3. 等待支付';
  const d = emptyDiscussion();
  apply(d, turn(doc, [{ ...rich, answer: '下单预占', status: 'confirmed', evidence: '下单预占' }]), '下单预占');
  assert.deepEqual(d.decisions[0].affects, ['核心流程', '库存表', '超时分支']);
  assert.equal(d.decisions[0].source, '用户原话');
  assert.ok(d.decisions[0].decidedAt);
  assert.match(discussionNotes(d), /影响：核心流程、库存表、超时分支/);
  const prompt = buildDiscussionPrompt({ name: '订单', discussion: d }, '继续');
  assert.match(prompt, /"affects":\["核心流程","库存表","超时分支"\]/);
  assert.equal(d.flow.nodes.find(n => n.label === '处理订单库存').questionKey, rich.key);
  assert.equal(d.flow.nodes.find(n => n.label === '处理订单库存').status, 'confirmed');

  // 分支 1：手动修改锚点 → 更新决定为当前正文（自动提取替换内容）
  const dUpdate = normalizeDiscussion(JSON.parse(JSON.stringify(d)));
  editDocument(dUpdate, doc.replace('处理订单库存', '下单时直接扣减库存'));
  assert.equal(hasDecisionConflict(dUpdate), true);
  assert.equal(dUpdate.flow.nodes.find(n => n.label === '处理订单库存').status, 'conflict');
  const suggestion = suggestConflictUpdate(dUpdate, rich.key);
  assert.equal(suggestion.removed, false);
  assert.equal(resolveDecisionConflict(dUpdate, rich.key, 'update-decision', { nextAnswer: '下单时直接扣减库存', nextAnchor: '2. 下单时直接扣减库存' }), true);
  assert.equal(hasDecisionConflict(dUpdate), false);
  assert.equal(dUpdate.decisions[0].answer, '下单时直接扣减库存');
  assert.equal(dUpdate.decisions[0].source, '冲突更新');
  assert.equal(dUpdate.decisions[0].evidence, '');

  // 分支 1b：锚点整行删除且未填新值 → 标为已排除
  const dRemove = normalizeDiscussion(JSON.parse(JSON.stringify(d)));
  editDocument(dRemove, '# 订单\n\n## 核心流程\n1. 提交订单\n2. 等待支付');
  assert.equal(hasDecisionConflict(dRemove), true);
  assert.equal(suggestConflictUpdate(dRemove, rich.key).removed, true);
  assert.equal(resolveDecisionConflict(dRemove, rich.key, 'update-decision'), true);
  assert.equal(dRemove.decisions[0].status, 'excluded');
  assert.equal(dRemove.decisions[0].conflict, null);

  // 分支 2：恢复原文档内容
  const dRestore = normalizeDiscussion(JSON.parse(JSON.stringify(d)));
  editDocument(dRestore, doc.replace('处理订单库存', '付款后再扣库存'));
  assert.equal(dRestore.flow.stale, true);
  assert.equal(resolveDecisionConflict(dRestore, rich.key, 'restore-document'), true);
  assert.equal(dRestore.document, doc);
  assert.equal(hasDecisionConflict(dRestore), false);
  assert.equal(dRestore.flow.stale, false);

  // 分支 3：保留修改并标记下游待更新
  const dKeep = normalizeDiscussion(JSON.parse(JSON.stringify(d)));
  editDocument(dKeep, doc.replace('处理订单库存', '付款后再扣库存'));
  const hashBefore = dKeep.headHash;
  assert.equal(resolveDecisionConflict(dKeep, rich.key, 'keep-edit'), true);
  assert.equal(hasDecisionConflict(dKeep), false);
  assert.equal(dKeep.decisions[0].syncStatus, 'stale');
  assert.equal(dKeep.flow.stale, true);
  assert.equal(dKeep.flow.nodes.find(n => n.label === '处理订单库存').status, 'stale');
  assert.notEqual(dKeep.headHash, hashBefore);
  assert.match(discussionNotes(dKeep), /下游待更新/);
});

test('流程节点按 questionKey 和长锚点关联决策，短词不误匹配', () => {
  const flow = createFlowFromMarkdown('## 核心流程\n1. 支付\n2. 处理订单库存\n3. 完成');
  const decisions = [
    { key: 'short.pay', question: '支付方式？', status: 'open', anchor: '付' },
    { key: 'order.stock', question: '库存策略？', status: 'open', anchor: '处理订单库存' },
  ];
  assert.equal(decisionForFlowNode(flow.nodes[0], decisions), null);
  assert.equal(decisionForFlowNode(flow.nodes[1], decisions).key, 'order.stock');
  const moved = updateFlowNode(flow, flow.nodes[1].id, { x: 180, y: 240 });
  const synced = syncFlowNodeStatus(moved, decisions);
  assert.equal(synced.nodes[1].questionKey, 'order.stock');
  assert.equal(synced.nodes[1].status, 'open');
  assert.equal(synced.nodes[1].x, 180);
  assert.equal(synced.nodes[1].y, 240);
});

test('回答问题后的首轮同步允许模型改写原提问锚点', () => {
  const d = emptyDiscussion();
  const q = { key: 'order.stock', question: '库存怎么处理？', options: ['下单预占'], anchor: '处理订单库存' };
  apply(d, turn('# 订单\n\n## 核心流程\n1. 提交订单\n2. 处理订单库存\n3. 支付', [], q), '做一个下单流程');
  const picked = d.decisions.map(row => ({ ...row, status: 'confirmed', answer: '下单预占', source: '选择选项' }));
  commitDiscussion(d, d.document, picked, '业务决定');
  assert.equal(apply(d, turn('# 订单\n\n## 核心流程\n1. 提交订单\n2. 预占库存\n3. 支付', []), '库存怎么处理？ → 下单预占'), true);
  assert.equal(d.decisions[0].status, 'confirmed');
  assert.equal(d.decisions[0].anchor, '');
});

test('重新加载保留未发送输入、未保存编辑、消息和版本历史', () => {
  const d = emptyDiscussion();
  apply(d, turn('# 文档', [answer]), '单笔订单最多使用 3 张券。');
  d.input = '未发送';
  d.edit = '# 未保存';
  const restored = normalizeDiscussion(JSON.parse(JSON.stringify(d)));
  assert.equal(restored.input, d.input);
  assert.equal(restored.edit, d.edit);
  assert.deepEqual(restored.messages, d.messages);
  assert.deepEqual(restored.decisions, d.decisions);
  assert.equal(isDiscussionComplete({ discussion: { ...restored, confirmed: true } }), false);
  assert.equal(isDiscussionComplete({ discussion: { ...restored, edit: null, confirmed: true, retry: '未完成' } }), false);
});

test('旧四步的原始全文、已答问题与否决意见迁移后重载不重复追加', () => {
  const long = '老需求。'.repeat(300);
  const raw = { id: 1, isRequirement: true, name: '老需求',
    guide: { goal: long, flow: '流程', exceptions: '边界', nonfunc: '约束' },
    notes: '旧备注', profile: { background: '背景' }, openQuestions: ['未来如何扩展？'] };
  const first = canonicalizeSessions([raw]).sessions[0];
  assert.ok(first.discussion.document.includes(long));
  assert.match(first.discussion.document, /旧备注/);
  assert.equal(first.discussion.confirmed, true);
  assert.equal(first.discussion.decisions[0].status, 'suggested');
  const second = canonicalizeSessions([first]).sessions[0];
  assert.deepEqual(second.discussion, first.discussion);
  assert.equal(isDiscussionComplete(second), true);
});

test('旧草稿的问答与未确认槽位迁移为结构化决定', () => {
  const raw = { id: 1, isRequirement: true, name: '旧草稿', draft: { goal: { entries: [
    { id: 'e1', confirmed: true, parts: [{ text: '上限' }, { slot: { question: '最多几张？', answer: '3 张', options: ['3 张'] } }] },
    { id: 'e2', confirmed: false, parts: [{ text: '退款' }, { slot: { question: '多久退款？', options: ['7 天'] } }] },
  ], objections: [{ reason: '不能直接删除', proposalText: '物理删除' }] } } };
  const s = canonicalizeSessions([raw]).sessions[0];
  assert.equal(s.discussion.decisions.find(item => item.question === '最多几张？').answer, '3 张');
  assert.equal(s.discussion.decisions.find(item => item.question === '多久退款？').status, 'suggested');
  assert.equal(s.discussion.decisions.find(item => item.question === '物理删除').status, 'excluded');
  assert.equal(s.discussion.confirmed, false);
});

test('提示词和下游上下文包含完整当前文档及不同状态的决定', () => {
  const d = emptyDiscussion();
  apply(d, turn('# 优惠券\n\n最多使用 3 张券。', [answer, { ...question, key: 'return.rule', question: '是否支持退券？', status: 'deferred', evidence: '退券先不做' }]), '最多使用 3 张券，退券先不做');
  d.messages.push({ role: 'user', text: '下单可以叠加' });
  const prompt = buildDiscussionPrompt({ name: '优惠券', discussion: d }, '继续');
  assert.match(prompt, /单笔订单最多用几张券/);
  assert.match(prompt, /## 核心流程/);
  assert.match(prompt, /2 至 4 个/);
  assert.match(prompt, /"status":"confirmed"/);
  assert.match(prompt, /"status":"deferred"/);
  assert.match(prompt, /【本轮用户输入】\n继续/);
  assert.match(discussionNotes(d), /已确定/);
  assert.match(discussionNotes(d), /暂缓，不能作为已定规则/);
});

test('需求讨论限定业务内容，同时保留已有含设计的原文', () => {
  const d = emptyDiscussion();
  d.document = '# 旧文档\n\n用户提交订单。\n\n接口设计：POST /orders';
  const prompt = buildDiscussionPrompt({ name: '订单', discussion: d }, '继续');
  assert.match(prompt, /业务功能、用户要求、业务规则、流程和验收场景/);
  assert.match(prompt, /不输出接口设计.*功能实现设计.*库表设计、DDL/);
  assert.match(prompt, /接口与功能实现设计由后续功能代码设计阶段负责/);
  assert.match(prompt, /纯需求示例：.*库存不足.*验收场景/);
  assert.match(prompt, /不自动删除已有原文/);
  assert.ok(prompt.includes(d.document));
});

test('按名称起草引导聚焦业务需求并将设计留给后续阶段', () => {
  const component = readFileSync(new URL('../src/components/DiscussWorkbench.vue', import.meta.url), 'utf8');
  const seed = component.match(/function seed\(\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(seed);
  assert.match(seed, /业务功能、用户要求、流程和验收场景/);
  assert.match(seed, /接口和功能实现设计留到功能代码设计阶段/);
  assert.match(seed, /不输出库表设计或 DDL/);
});

test('仅接受有完整非空文档和有效关键问题的 JSON 信封', () => {
  assert.equal(parseDiscussionReply('这里没有 JSON'), null);
  assert.equal(parseDiscussionReply('{"document":"  "}'), null);
  assert.equal(parseDiscussionReply('{"document":"内容","question":{}}'), null);
  assert.equal(parseDiscussionReply('{"document":"内容","decisions":{}}'), null);
  const parsed = parseDiscussionReply('说明：```json\n' + JSON.stringify(turn('# 需求', [], question)) + '\n```');
  assert.equal(parsed.document, '# 需求');
  assert.equal(parsed.question.question, question.question);
});

test('核心流程只取所在章节的动作和所属分支，略过代码示例', () => {
  const doc = ['# 订单', '~~~md', '## 核心流程', '1. 示例', '2. 示例', '~~~', '## 2. 核心流程',
    '1. 提交', '2. 校验', '  - 缺货 → 提示补货', '  - 失效：返回购物车', '3. 支付', '## 限制', '1. 每人一次'].join('\r\n');
  assert.deepEqual(readBusinessFlow(doc), [
    { label: '提交', branches: [] },
    { label: '校验', branches: [{ condition: '缺货', result: '提示补货' }, { condition: '失效', result: '返回购物车' }] },
    { label: '支付', branches: [] },
  ]);
});

test('分支独立排布，拖拽和插入步骤保留手动坐标及文档变更提示', () => {
  const initial = createFlowFromMarkdown('## 核心流程\n1. 校验\n  - 缺货 → 补货\n  - 失效 → 返回\n2. 支付');
  const [first, a, b, last] = initial.nodes;
  assert.ok(a.y < b.y && b.y < last.y);
  const moved = updateFlowNode({ ...initial, stale: true }, first.id, { x: 0, y: 0 });
  assert.equal(moved.stale, true);
  assert.deepEqual(moved.edges, initial.edges);
  const inserted = addFlowNode(moved, { afterId: first.id });
  assert.equal(inserted.nodes[1].x, 0);
  assert.equal(inserted.nodes[1].y, 112);
  const more = addFlowNode(inserted, { afterId: first.id });
  assert.notEqual(more.nodes[1].x, inserted.nodes[1].x);
  assert.deepEqual(more.nodes.filter(n => n.id !== more.nodes[1].id), inserted.nodes);
});

test('箭头流程可绘制，散文、普通清单和单步不自动补全', () => {
  assert.deepEqual(readBusinessFlow('## 主流程\n申请 -> 审核 → 通过').map(s => s.label), ['申请', '审核', '通过']);
  for (const text of ['## 核心流程\n用户登录', '1. 姓名\n2. 地址', '## 主流程\n1. 提交申请']) {
    assert.deepEqual(readBusinessFlow(text), []);
  }
});
