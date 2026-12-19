import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrompt, extractJson, extractJsonWith, normalizeContract,
  buildStagePrompt, extractStageJson, normalizeStageContract
} from '../electron/main/analyzer.mjs';

const CONTRACT = { file: 'Order.vue', functions: [{ id: 'list', name: '查询', method: 'get', url: '/api/list', front: [], logic: [] }] };
const json = JSON.stringify(CONTRACT);

test('buildPrompt names the entry file, the backend root, and the read-only rule', () => {
  const prompt = buildPrompt('frontend/src/views/Order.vue', 'backend');
  assert.ok(prompt.includes('frontend/src/views/Order.vue'));
  assert.ok(prompt.includes('backend'));
  assert.match(prompt, /"functions"/);
});

test('extractJson reads a fenced json block', () => {
  assert.deepEqual(extractJson('分析完成：\n```json\n' + json + '\n```\n以上。'), CONTRACT);
  assert.deepEqual(extractJson('```\n' + json + '\n```'), CONTRACT, 'language tag is optional');
  assert.deepEqual(extractJson('```JSON\n' + json + '\n```'), CONTRACT, 'language tag is case-insensitive');
});

test('extractJson reads bare JSON that follows prose with stray braces and quotes', () => {
  assert.deepEqual(extractJson('请求参数放在 body { year, statuses }，方法为 "POST"。\n' + json), CONTRACT);
  assert.deepEqual(extractJson('先看 {id} 对应的接口：\n' + json + '\n以上。'), CONTRACT);
  assert.deepEqual(extractJson('参数 { year 不填时取当前年度。\n' + json), CONTRACT, 'an unclosed brace in prose must not swallow the contract');
  assert.deepEqual(extractJson('示例 {"a":1} 不是契约。\n' + json), CONTRACT, 'an earlier small object is skipped');
  assert.deepEqual(extractJson(json), CONTRACT, 'no prose at all');
});

test('extractJson tolerates trailing commas and prefers the last valid block', () => {
  const sloppy = '{"file":"Order.vue","functions":[{"id":"list","front":[],"logic":[],},],}';
  assert.deepEqual(extractJson(sloppy), { file: 'Order.vue', functions: [{ id: 'list', front: [], logic: [] }] });
  const two = '```json\n{"hello":1}\n```\n说明\n```json\n' + json + '\n```';
  assert.deepEqual(extractJson(two), CONTRACT);
});

test('extractJson returns null when there is no contract', () => {
  assert.equal(extractJson(''), null);
  assert.equal(extractJson('没有 JSON 的回复'), null);
  assert.equal(extractJson('{"functions":[]}'), null, 'an empty contract is not a result');
  assert.equal(extractJson('{"functions":"x"}'), null);
  assert.deepEqual(extractJson('先给个空壳 {"functions":[]}，正式结果：\n' + json), CONTRACT,
    'an empty skeleton must not shadow the real contract');
  assert.equal(extractJson(json.slice(0, json.length - 12)), null);
});

test('extractJson stays fast on pathological unbalanced input', () => {
  const t0 = Date.now();
  assert.equal(extractJson('{'.repeat(300_000)), null);
  assert.equal(extractJson('{"a":'.repeat(100_000)), null);
  assert.deepEqual(extractJson('{x}'.repeat(100_000) + json), CONTRACT, 'bounded scanning still finds the contract after noise');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `must not block the main process (took ${elapsed}ms)`);
});

test('normalizeContract fills defaults for a well-formed contract', () => {
  const data = normalizeContract(CONTRACT);
  assert.equal(data.file, 'Order.vue');
  assert.deepEqual(data.functions[0], {
    id: 'list', name: '查询', method: 'get', url: '/api/list', desc: '',
    tag: ['success', '链路完整'], front: [], params: { path: [], query: [], body: [] },
    logic: [], branchText: [], clsCount: 0
  });
});

test('normalizeContract never throws on null / non-object elements', () => {
  const data = normalizeContract({ functions: [
    { id: 'a', front: [null, 'x', 3], logic: [null], params: null, tag: 'x', branchText: [null, 1] },
    null,
    { name: '新增', method: 'POST', url: '/a', clsCount: 'n' }
  ] });
  assert.equal(data.functions.length, 3);
  assert.deepEqual(data.functions[0].front, [
    { t: 'vue', n: '', s: '' }, { t: 'vue', n: '', s: '' }, { t: 'vue', n: '', s: '' }
  ]);
  assert.deepEqual(data.functions[0].logic, [{ t: 'logic', n: '', where: '', branch: false, tx: null }]);
  assert.deepEqual(data.functions[0].params, { path: [], query: [], body: [] });
  assert.deepEqual(data.functions[0].tag, ['success', '链路完整']);
  assert.deepEqual(data.functions[0].branchText, ['null', '1']);
  assert.equal(data.functions[1].id, 'fn1');
  assert.equal(data.functions[1].name, '功能2');
  assert.equal(data.functions[2].method, 'post', 'an upper-case verb must not silently become get');
  assert.equal(normalizeContract({ functions: [{ id: 'a', method: 'FETCH' }] }).functions[0].method, 'get');
  assert.equal(data.functions[2].clsCount, 0);
  assert.equal(normalizeContract(null), null);
  assert.equal(normalizeContract('text'), null);
  assert.equal(normalizeContract({ functions: [] }), null);
});

test('normalizeContract makes duplicate function ids unique', () => {
  const data = normalizeContract({ functions: [{ id: 'list' }, { id: 'list' }, { id: 'list_2' }, {}] });
  assert.deepEqual(data.functions.map(f => f.id), ['list', 'list_2', 'list_2_2', 'fn3']);
});

test('multi-stage prompt builders and extractors cover bizFlow, tasks, and implement', () => {
  const bizPrompt = buildStagePrompt('bizFlow', { requirementName: '下单退款', notes: '支持部分退款' });
  assert.match(bizPrompt, /下单退款/);
  assert.match(bizPrompt, /支持部分退款/);
  assert.match(bizPrompt, /"nodes"/);

  const rawBiz = {
    title: '退款流程',
    actors: ['用户', null, '订单服务'],
    nodes: [{ id: 's', label: '发起退款', type: 'start' }, { id: 's', label: '审核', type: 'weird' }],
    edges: [{ from: 's', to: 's_2', label: '提交', kind: 'normal' }, { from: 'missing', to: 's', kind: 'loop' }]
  };
  const bizExtracted = extractStageJson('bizFlow', '```json\n' + JSON.stringify(rawBiz) + '\n```');
  const bizNorm = normalizeStageContract('bizFlow', bizExtracted);
  assert.equal(bizNorm.nodes[1].id, 's_2');
  assert.equal(bizNorm.nodes[1].type, 'step');
  assert.deepEqual(bizNorm.actors, ['用户', '订单服务']);
  assert.equal(bizNorm.edges.length, 1, 'edges pointing to unknown nodes are dropped');

  const tasksPrompt = buildStagePrompt('tasks', { bizFlow: bizNorm, apiFlow: CONTRACT });
  assert.match(tasksPrompt, /退款流程/);
  assert.match(tasksPrompt, /"tasks"/);
  const rawTasks = { summary: '2个任务', tasks: [{ id: 'T1', title: '后端', files: ['a.java'], deps: [] }, null] };
  const tasksNorm = normalizeStageContract('tasks', extractStageJson('tasks', JSON.stringify(rawTasks)));
  assert.equal(tasksNorm.tasks.length, 2);
  assert.equal(tasksNorm.tasks[1].id, 'T2');

  const implPrompt = buildStagePrompt('implement', { tasks: tasksNorm, apiFlow: CONTRACT });
  assert.match(implPrompt, /按依赖顺序实现/);
  assert.match(implPrompt, /"results"/);
  const implNorm = normalizeStageContract('implement', extractStageJson('implement', JSON.stringify({
    summary: 'done',
    results: [{ taskId: 'T1', status: 'done', filesChanged: ['a.java'], notes: 'ok' }, { status: 'unknown' }],
    nextSteps: ['npm test']
  })));
  assert.equal(implNorm.results[1].status, 'done');
  assert.deepEqual(implNorm.nextSteps, ['npm test']);

  assert.throws(() => buildStagePrompt('discuss', {}), /不支持的工作流阶段/);
});

test('digest stage summarizes the discussion into a structured profile', () => {
  const prompt = buildStagePrompt('digest', { notes: '【需求目标】下单可用券' });
  assert.match(prompt, /需求画像/);
  assert.match(prompt, /【需求目标】下单可用券/);
  assert.match(prompt, /openQuestions/);

  const norm = normalizeStageContract('digest', extractStageJson('digest',
    '讨论要点如下\n```json\n{"goal":"下单","background":"","scope":"不含退款","constraints":"","acceptance":["可下单"],"openQuestions":["支持部分退款吗？"]}\n```'));
  assert.equal(norm.goal, '下单');
  assert.equal(norm.scope, '不含退款');
  assert.deepEqual(norm.acceptance, ['可下单']);
  assert.deepEqual(norm.openQuestions, ['支持部分退款吗？']);
  assert.equal(normalizeStageContract('digest', { goal: ' ', acceptance: [], openQuestions: [] }), null,
    'an entirely empty digest is not a result');
});

/* ---------------- v1.2：数据库表设计（dbDesign） ---------------- */

const DB_RAW = {
  dialect: 'PostgreSQL',
  summary: '下单叠加优惠券',
  tables: [
    { id: 't_order', name: 't_order', comment: '订单', purpose: '', status: 'existing',
      fields: [
        { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true },
        { name: 'user_id', type: 'BIGINT', nullable: false, comment: '用户', foreignKey: 't_user.id' },
        { name: '', type: 'INT' }
      ],
      indexes: [{ name: 'idx_user', columns: ['user_id', 'ghost_col'], unique: true }, { name: 'idx_user', columns: [], unique: false }] },
    { id: 't_order', name: 't_order_item', status: 'weird',
      fields: [{ name: 'id', type: 'BIGINT', pk: true }, { name: 'order_id', type: 'BIGINT' }, { name: 'order_id', type: 'BIGINT' }],
      indexes: [] },
    { id: 't_user', name: 't_user', fields: [] }
  ],
  relations: [
    { id: 'a', from: { table: 't_order', columns: ['user_id'] }, to: { table: 't_user', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'set_null' },
    { id: 'b', from: 't_order', to: 't_order_item' },
    { id: 'c', from: { table: 't_order', columns: ['nope'] }, to: { table: 't_ghost', columns: ['id'] } },
    { id: 'a', from: { table: 't_order', columns: ['x'] }, to: { table: 't_order' }, cardinality: 'N:M', desc: '自关联' }
  ],
  openQuestions: ['是否需要软删除？']
};

test('dbDesign prompt names the target dialect, the no-physical-FK rule and the adjust instruction', () => {
  const prompt = buildStagePrompt('dbDesign', { requirementName: '下单叠加优惠券', frontendRel: 'frontend', backendRel: 'backend', dbDialect: 'postgresql' });
  assert.ok(prompt.includes('下单叠加优惠券'));
  assert.ok(prompt.includes('PostgreSQL 16'));
  assert.ok(prompt.includes('不建物理外键'));
  assert.match(prompt, /"tables"/);
  assert.ok(!prompt.includes('调整模式'), 'plain generation is not adjust mode');

  const adjust = buildStagePrompt('dbDesign', { requirementName: '下单', dbDesign: { tables: [{ id: 't_order', fields: [] }] }, dbAdjust: '增加退款表' });
  assert.ok(adjust.includes('【调整模式】') && adjust.includes('增加退款表') && adjust.includes('t_order'));
  assert.ok(adjust.includes('"mysql"'), 'unknown or missing dialect falls back to mysql');
});

test('dbDesign contract is extracted and normalized: no foreign keys, defaults, dangling refs dropped, ids deduped', () => {
  const text = '设计如下：\n```json\n' + JSON.stringify(DB_RAW) + '\n```\n完毕';
  const data = normalizeStageContract('dbDesign', extractStageJson('dbDesign', text));
  assert.ok(data, 'contract extracted');
  assert.equal(data.dialect, 'postgresql');
  assert.deepEqual(data.openQuestions, ['是否需要软删除？']);
  assert.equal(data.tables.length, 3);
  const [order, item, user] = data.tables;
  assert.equal(order.fields.length, 2, 'field without a name is dropped');
  assert.equal(order.fields[0].nullable, false, 'primary key is never nullable');
  assert.equal(order.fields[1].nullable, false);
  assert.equal(order.fields[1].default, '');
  assert.ok(!('foreignKey' in order.fields[1]), 'physical foreign-key hints are not carried into the contract');
  assert.deepEqual(order.indexes, [{ name: 'idx_user', columns: ['user_id'], unique: true }], 'unknown columns and empty indexes are dropped');
  assert.equal(item.id, 't_order_2', 'duplicate table ids are suffixed');
  assert.equal(item.status, 'new', 'unknown status falls back to new');
  assert.deepEqual(item.fields.map(f => f.name), ['id', 'order_id', 'order_id_2']);
  assert.deepEqual(user.fields, [{ name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: false, comment: '主键' }]);
  assert.deepEqual(data.relations, [
    { id: 'a', from: { table: 't_order', columns: ['user_id'] }, to: { table: 't_user', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'set_null', desc: '' },
    { id: 'b', from: { table: 't_order', columns: [] }, to: { table: 't_order_2', columns: [] }, cardinality: 'N:1', kind: 'indirect', onDelete: 'none', desc: '' },
    { id: 'a_2', from: { table: 't_order', columns: [] }, to: { table: 't_order', columns: [] }, cardinality: 'N:M', kind: 'indirect', onDelete: 'none', desc: '自关联' }
  ]);
  assert.equal(normalizeStageContract('dbDesign', { tables: [] }), null);
  assert.equal(extractStageJson('dbDesign', '```json\n{"nodes":[]}\n```'), null, 'other contracts are not mistaken for a table design');
});

test('extractJsonWith bare JSON returns the last valid contract rather than the first', () => {
  const first = { file: 'Draft.vue', functions: [{ id: 'old', name: '旧版', method: 'get', url: '/api/old', front: [], logic: [] }] };
  const second = { file: 'Final.vue', functions: [{ id: 'final', name: '终版', method: 'post', url: '/api/final', front: [], logic: [] }] };
  const prose = `初稿如下：\n${JSON.stringify(first)}\n修订后的最终版本：\n${JSON.stringify(second)}\n完成。`;
  assert.deepEqual(extractJson(prose), second);

  const nested = extractJsonWith(
    '先说 {"goal":"draft"} 再说 {"goal":"final","meta":{"scope":"inner"}}',
    (p) => !!p && typeof p === 'object' && typeof p.goal === 'string'
  );
  assert.deepEqual(nested, { goal: 'final', meta: { scope: 'inner' } });
});

test('buildApiFlowPrompt JSON-escapes quotes in requirementName inside the example JSON schema', () => {
  const prompt = buildStagePrompt('apiFlow', { requirementName: '订单"叠加"优惠券\\测试' });
  assert.ok(prompt.includes('"file": "订单\\"叠加\\"优惠券\\\\测试"'), 'quotes and backslashes must be valid JSON');
});

test('normalizeDbDesign coerces non-string field type and comment values safely', () => {
  const normalized = normalizeStageContract('dbDesign', {
    dialect: 'mysql',
    tables: [
      {
        id: 't_coerce',
        name: 't_coerce',
        fields: [
          { name: 'amount', type: 12345, comment: 0 },
          { name: 'note', type: null, comment: { nested: true } },
          { name: 'empty_comment', type: 'TEXT', comment: null },
        ],
      },
    ],
  });
  assert.ok(normalized);
  const [amount, note, emptyComment] = normalized.tables[0].fields;
  assert.equal(typeof amount.type, 'string');
  assert.equal(amount.type, '12345');
  assert.equal(amount.comment, '0');
  assert.equal(note.type, 'VARCHAR(64)');
  assert.equal(typeof note.comment, 'string');
  assert.equal(emptyComment.comment, '');
  assert.equal('change' in amount, false);
});

test('normalizeDbDesign keeps valid field change hints and drops unknown ones', () => {
  const normalized = normalizeStageContract('dbDesign', {
    dialect: 'mysql',
    tables: [
      {
        id: 't_order',
        name: 't_order',
        status: 'modified',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true },
          { name: 'refund_status', type: 'TINYINT', change: 'added' },
          { name: 'coupon_count', type: 'INT', change: 'mod' },
          { name: 'remark', type: 'VARCHAR(64)', change: 'unknown' },
        ],
      },
    ],
  });
  const [id, refundStatus, couponCount, remark] = normalized.tables[0].fields;
  assert.equal('change' in id, false);
  assert.equal(refundStatus.change, 'added');
  assert.equal(couponCount.change, 'modified');
  assert.equal('change' in remark, false);
});

test('normalizeDbDesign normalizes openQuestionOptions from parallel or inline shapes and enforces one suggested option', () => {
  const emptyOpt = normalizeStageContract('dbDesign', {
    dialect: 'mysql',
    tables: [{ id: 't_user', name: 't_user', fields: [{ name: 'id', type: 'BIGINT', pk: true }] }],
    openQuestions: ['是否保留软删除'],
  });
  assert.equal('openQuestionOptions' in emptyOpt, false);
  assert.deepEqual(emptyOpt.openQuestions, ['是否保留软删除']);

  const normalized = normalizeStageContract('dbDesign', {
    dialect: 'mysql',
    tables: [{ id: 't_order', name: 't_order', fields: [{ name: 'id', type: 'BIGINT', pk: true }] }],
    openQuestions: [
      '优惠券是否允许跨订单累加',
      {
        question: '退款后是否回收积分',
        why: '影响积分流水与订单表联动',
        options: [
          { label: '按实付比例扣回', desc: '账务准确', recommended: true },
          { label: '不扣回', desc: '实现简单', suggested: true },
        ],
      },
    ],
    openQuestionOptions: [
      {
        question: '优惠券是否允许跨订单累加',
        why: '影响优惠核销模型',
        options: [
          { label: '不允许累加', desc: '单笔封顶，逻辑简单', suggested: true },
          { label: '允许叠加', desc: '需记录分摊明细' },
          { label: '不允许累加', desc: '重复项应过滤' },
        ],
      },
    ],
  });
  assert.deepEqual(normalized.openQuestions, ['优惠券是否允许跨订单累加', '退款后是否回收积分']);
  assert.equal(normalized.openQuestionOptions.length, 2);
  assert.deepEqual(normalized.openQuestionOptions[0].options, [
    { label: '不允许累加', desc: '单笔封顶，逻辑简单', suggested: true },
    { label: '允许叠加', desc: '需记录分摊明细', suggested: false },
  ]);
  assert.deepEqual(normalized.openQuestionOptions[1].options, [
    { label: '按实付比例扣回', desc: '账务准确', suggested: true },
    { label: '不扣回', desc: '实现简单', suggested: false },
  ]);
});
