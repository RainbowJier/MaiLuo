import test from 'node:test';
import assert from 'node:assert/strict';

import {
  s,
  STAGE_REGISTRY,
  STAGE_ORDER,
  DraftReplySchema,
  DigestSchema,
  DbDesignSchema,
  BizFlowSchema,
  ApiFlowSchema,
  TasksSchema,
  ImplementSchema,
  validateStageContract,
  getStageJsonSchema,
  formatValidationErrors,
} from '../shared/contracts.mjs';

import {
  ARTIFACT_DAG,
  canonicalJson,
  hashArtifact,
  createLineage,
  computeStageStaleness,
  downstreamStagesOf,
  upstreamStagesOf,
} from '../shared/artifact-dag.mjs';

import {
  compileDraftSummary,
  compileStageContext,
  formatDbDesignSummary,
  formatExistingSchema,
  estimateTokens,
} from '../shared/context-compiler.mjs';

/* ---------------- Shared Test Fixtures ---------------- */

const VALID_DB_DESIGN = {
  dialect: 'mysql',
  summary: '下单叠加优惠券库表设计',
  tables: [
    {
      id: 't_order',
      name: 't_order',
      comment: '订单主表',
      purpose: '记录用户订单',
      status: 'modified',
      fields: [
        { name: 'id', type: 'BIGINT', nullable: false, default: null, pk: true, autoIncrement: true, unique: false, comment: '主键' },
        { name: 'user_id', type: 'BIGINT', nullable: false, default: null, pk: false, autoIncrement: false, unique: false, comment: '用户ID' },
        { name: 'total_amount', type: 'DECIMAL(10,2)', nullable: false, default: '0.00', pk: false, autoIncrement: false, unique: false, comment: '订单总额' },
        { name: 'created_at', type: 'DATETIME', nullable: false, default: 'CURRENT_TIMESTAMP', pk: false, autoIncrement: false, unique: false, comment: '创建时间' },
      ],
      indexes: [
        { name: 'idx_order_user', columns: ['user_id'], unique: false },
      ],
    },
    {
      id: 't_order_coupon',
      name: 't_order_coupon',
      comment: '订单用券明细',
      purpose: '记录订单与优惠券多对一关系',
      status: 'new',
      fields: [
        { name: 'id', type: 'BIGINT', nullable: false, default: null, pk: true, autoIncrement: true, unique: false, comment: '主键' },
        { name: 'order_id', type: 'BIGINT', nullable: false, default: null, pk: false, autoIncrement: false, unique: false, comment: '引用 t_order.id' },
        { name: 'coupon_code', type: 'VARCHAR(64)', nullable: false, default: '', pk: false, autoIncrement: false, unique: true, comment: '券码' },
      ],
      indexes: [
        { name: 'idx_oc_order', columns: ['order_id'], unique: false },
        { name: 'uk_coupon_code', columns: ['coupon_code'], unique: true },
      ],
    },
  ],
  relations: [
    {
      id: 'rel_order_coupon_order',
      from: { table: 't_order_coupon', columns: ['order_id'] },
      to: { table: 't_order', columns: ['id'] },
      cardinality: 'N:1',
      kind: 'direct',
      onDelete: 'restrict',
      desc: '订单与用券记录一对多',
    },
    {
      id: 'rel_order_self',
      from: { table: 't_order', columns: [] },
      to: { table: 't_order', columns: [] },
      cardinality: 'N:M',
      kind: 'indirect',
      onDelete: 'none',
      desc: '拆单关联',
    },
  ],
  openQuestions: ['是否保留已取消订单的用券记录？'],
};

const VALID_BIZ_FLOW = {
  title: '下单用券业务流程',
  summary: '用户选品、叠加优惠券并完成下单支付',
  actors: ['用户', '订单服务', '优惠券服务'],
  nodes: [
    { id: 'start', label: '提交订单请求', type: 'start', actor: '用户', desc: '选择商品与优惠券' },
    { id: 'check', label: '校验券叠加规则', type: 'decision', actor: '优惠券服务', desc: '仅允许平台券+店铺券' },
    { id: 'create', label: '写入订单与用券明细', type: 'step', actor: '订单服务', desc: '写入 t_order 与 t_order_coupon' },
    { id: 'end', label: '下单完成', type: 'end', actor: '订单服务', desc: '返回订单号' },
  ],
  edges: [
    { from: 'start', to: 'check', label: '', kind: 'normal' },
    { from: 'check', to: 'create', label: '校验通过', kind: 'branch' },
    { from: 'create', to: 'end', label: '', kind: 'normal' },
  ],
};

const VALID_API_FLOW = {
  file: '下单叠加优惠券',
  functions: [
    {
      id: 'create_order',
      name: '创建订单',
      method: 'post',
      url: '/api/orders',
      desc: '校验优惠券并创建订单',
      tag: ['warning', '含分支·事务'],
      front: [
        { t: 'vue', n: 'handleSubmit()', s: 'src/views/Checkout.vue · 42' },
        { t: 'api', n: 'createOrder(dto)', s: 'src/api/order.js · 15' },
        { t: 'http', n: 'POST /api/orders', s: 'body: skuId, couponCodes' },
      ],
      params: {
        path: [],
        query: [],
        body: [
          { name: 'skuId', type: 'long', req: true, desc: '商品ID' },
          { name: 'couponCodes', type: 'string[]', req: false, desc: '券码列表' },
        ],
      },
      logic: [
        { t: 'check', n: '校验券不可同类型叠加', where: 'OrderService.create() · 55', branch: true, tx: null },
        { t: 'data', n: '写入 t_order 与 t_order_coupon', where: 'OrderMapper.insert() · 88', branch: false, tx: 'begin' },
      ],
      branchText: ['✓ 券规则通过 → 写入订单', '✗ 叠加冲突 → 400'],
      clsCount: 2,
    },
  ],
};

const VALID_TASKS = {
  summary: '先建表与实体，再并行开发接口与前端页面',
  tasks: [
    {
      id: 'T1',
      title: '新增迁移脚本与实体',
      desc: '创建 t_order_coupon 建表脚本（无物理外键）',
      files: ['backend/sql/V2__order_coupon.sql', 'backend/src/entity/OrderCoupon.java'],
      deps: [],
      apiIds: ['create_order'],
      accept: ['迁移脚本在 MySQL 8.0 执行成功', '不包含 FOREIGN KEY 语句'],
    },
    {
      id: 'T2',
      title: '实现下单服务接口',
      desc: '实现 POST /api/orders 优惠券叠加校验与事务落库',
      files: ['backend/src/service/OrderService.java'],
      deps: ['T1'],
      apiIds: ['create_order'],
      accept: ['单测覆盖叠加冲突与正常下单'],
    },
  ],
};

const VALID_IMPLEMENT = {
  summary: '全部任务完成并通过构建验证',
  results: [
    { taskId: 'T1', status: 'done', filesChanged: ['backend/sql/V2__order_coupon.sql'], notes: '建表完成' },
    { taskId: 'T2', status: 'done', filesChanged: ['backend/src/service/OrderService.java'], notes: '单测通过' },
  ],
  nextSteps: ['在预发环境执行回滚演练'],
};

const SAMPLE_STEPS = [
  { key: 'goal', title: '需求目标', question: '解决什么问题？' },
  { key: 'flow', title: '主流程场景', question: '主流程怎么走？' },
  { key: 'exceptions', title: '异常与边界', question: '异常怎么处理？' },
  { key: 'nonfunc', title: '非功能约束', question: '非功能约束？' },
];

const SAMPLE_DRAFT = {
  goal: {
    version: 2,
    entries: [
      {
        id: 'e1',
        origin: 'ai',
        confirmed: true,
        parts: [
          { text: '下单支持叠加优惠券，叠加策略为' },
          {
            slot: {
              question: '允许哪些类型的优惠券叠加？',
              why: '决定资金分摊模型和用券明细表结构',
              value: '平台券+店铺券',
              options: [
                { label: '平台券+店铺券', desc: '每类最多一张，核算清晰', suggested: true },
                { label: '任意多张', desc: '核算复杂且易出现负金额' },
              ],
              answer: '平台券+店铺券',
            },
          },
          { text: '。' },
        ],
      },
      {
        id: 'e2',
        origin: 'me',
        confirmed: true,
        parts: [{ text: '下单金额最低为 0.01 元，不可为负数。' }],
      },
    ],
    proposals: {},
    objections: [
      {
        entryId: 'e2',
        reason: '严禁修改商品原价字段来体现优惠',
        proposalText: '直接扣减 SKU 标价实现满减效果',
        at: '2026-12-11T01:00:00Z',
      },
    ],
    log: [],
  },
  flow: {
    version: 1,
    entries: [
      {
        id: 'e1',
        origin: 'ai',
        confirmed: false,
        parts: [
          { text: '支付超时后自动释放锁定库存，超时时间' },
          {
            slot: {
              question: '未支付订单多久关闭？',
              why: '影响库存周转率',
              value: '15分钟',
              options: [{ label: '15分钟' }, { label: '30分钟' }],
              answer: null,
            },
          },
        ],
      },
    ],
    proposals: {},
    objections: [],
    log: [],
  },
  exceptions: { version: 0, entries: [], proposals: {}, objections: [], log: [] },
  nonfunc: { version: 0, entries: [], proposals: {}, objections: [], log: [] },
};

const SAMPLE_EXISTING_SCHEMA = {
  dialect: 'mysql',
  hash: 'abcdef1234567890',
  sources: ['backend/sql/V1__init.sql', 'backend/src/entity/Order.java'],
  tables: [
    {
      name: 't_order',
      source: 'sql',
      file: 'backend/sql/V1__init.sql',
      comment: '订单主表',
      fields: [
        { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, comment: '主键' },
        { name: 'user_id', type: 'BIGINT', nullable: false, comment: '用户ID' },
        { name: 'total_amount', type: 'DECIMAL(10,2)', nullable: false, default: '0.00' },
      ],
      indexes: [{ name: 'idx_order_user', columns: ['user_id'], unique: false }],
    },
    {
      name: 't_user',
      source: 'jpa',
      file: 'backend/src/entity/User.java',
      comment: '用户表',
      columns: [
        { name: 'id', type: 'BIGINT', primaryKey: true, nullable: false },
        { name: 'nickname', type: 'VARCHAR(64)', nullable: false },
      ],
    },
  ],
};

/* ========================================================================
 * 1. Schema Engine Tests
 * ======================================================================== */

test('schema engine validates primitives, bounds, regex, modifiers, defaults, and immutability', () => {
  const baseStr = s.string().min(2).max(5).regex(/^[a-z]+$/g);
  const optStr = baseStr.optional();
  const nullStr = baseStr.nullable();
  const defStr = baseStr.default('abc');

  // Immutability: baseStr must still reject undefined and null
  assert.equal(baseStr.safeParse(undefined).success, false);
  assert.equal(baseStr.safeParse(null).success, false);
  // Stateful /g regex must pass repeatedly
  assert.deepEqual(baseStr.safeParse('abc'), { success: true, data: 'abc' });
  assert.deepEqual(baseStr.safeParse('abc'), { success: true, data: 'abc' });
  assert.equal(baseStr.safeParse('a').success, false);
  assert.equal(baseStr.safeParse('abcdef').success, false);
  assert.equal(baseStr.safeParse('ABC').success, false);

  assert.deepEqual(optStr.safeParse(undefined), { success: true, data: undefined });
  assert.equal(optStr.safeParse(null).success, false);
  assert.deepEqual(nullStr.safeParse(null), { success: true, data: null });
  assert.deepEqual(defStr.safeParse(undefined), { success: true, data: 'abc' });

  // Numbers reject NaN / Infinity and respect min/max
  const num = s.number().min(0).max(10);
  assert.deepEqual(num.safeParse(5), { success: true, data: 5 });
  assert.equal(num.safeParse(-1).success, false);
  assert.equal(num.safeParse(11).success, false);
  assert.equal(num.safeParse(NaN).success, false);
  assert.equal(num.safeParse(Infinity).success, false);
  assert.equal(num.safeParse('5').success, false);

  // Booleans, enums, records, unions
  assert.deepEqual(s.boolean().safeParse(false), { success: true, data: false });
  assert.equal(s.boolean().safeParse('false').success, false);

  const role = s.enum(['admin', 'user']);
  assert.deepEqual(role.safeParse('admin'), { success: true, data: 'admin' });
  assert.equal(role.safeParse('guest').success, false);

  const rec = s.record(s.number().min(1));
  assert.deepEqual(rec.safeParse({ a: 1, b: 2 }), { success: true, data: { a: 1, b: 2 } });
  const badRec = rec.safeParse({ a: 1, b: 0 });
  assert.equal(badRec.success, false);
  assert.equal(badRec.errors[0].path, 'b');

  const u = s.union([s.string().min(1), s.number()]);
  assert.deepEqual(u.safeParse('ok'), { success: true, data: 'ok' });
  assert.deepEqual(u.safeParse(42), { success: true, data: 42 });
  assert.equal(u.safeParse(false).success, false);

  // Default array is cloned per parse so callers cannot share mutation
  const objWithDef = s.object({ tags: s.array(s.string()).default([]) });
  const p1 = objWithDef.parse({});
  const p2 = objWithDef.parse({});
  p1.tags.push('mutated');
  assert.deepEqual(p2.tags, []);
});

test('schema engine reports accurate nested error paths and formats errors cleanly', () => {
  const schema = s.object({
    user: s.object({
      name: s.string().min(1),
      scores: s.array(s.number().min(0).max(100)).min(1),
    }),
  }).refine(v => v.user.scores[0] >= 10, { message: 'first score too low', path: ['user', 'scores', 0] });

  const bad1 = schema.safeParse({ user: { name: '', scores: [50, 150] } });
  assert.equal(bad1.success, false);
  const paths1 = bad1.errors.map(e => e.path);
  assert.ok(paths1.includes('user.name'));
  assert.ok(paths1.includes('user.scores[1]'));
  assert.ok(bad1.errors.every(e => typeof e.message === 'string' && typeof e.expected === 'string'));
  assert.match(formatValidationErrors(bad1.errors), /user\.scores\[1\]/);

  const bad2 = schema.safeParse({ user: { name: 'Alice', scores: [5] } });
  assert.equal(bad2.success, false);
  assert.equal(bad2.errors[0].path, 'user.scores[0]');
  assert.match(bad2.errors[0].message, /first score too low/);

  assert.throws(() => schema.parse({ user: { name: 'Alice', scores: [5] } }), err => Array.isArray(err.errors));
});

test('schema engine toJsonSchema produces valid JSON Schema draft-07 / 2020-12', () => {
  const complex = s.object({
    id: s.string().min(1).max(32).regex(/^[a-z0-9_]+$/).describe('Unique id'),
    count: s.number().min(0).max(99).default(1),
    mode: s.enum(['fast', 'safe']).nullable().default(null),
    note: s.string().nullable().optional(),
    items: s.array(s.string()).min(1).max(10),
    meta: s.record(s.union([s.string(), s.boolean()])).optional(),
  });

  const js = complex.toJsonSchema();
  assert.equal(js.type, 'object');
  assert.equal(js.additionalProperties, false);
  assert.deepEqual(js.required, ['id', 'items']);
  assert.deepEqual(js.properties.id, {
    type: 'string',
    minLength: 1,
    maxLength: 32,
    pattern: '^[a-z0-9_]+$',
    description: 'Unique id',
  });
  assert.deepEqual(js.properties.count, { type: 'number', minimum: 0, maximum: 99, default: 1 });
  assert.deepEqual(js.properties.mode, {
    anyOf: [{ type: 'string', enum: ['fast', 'safe'] }, { type: 'null' }],
    default: null,
  });
  assert.deepEqual(js.properties.note, { type: ['string', 'null'] });
  assert.deepEqual(js.properties.items, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 });
  assert.deepEqual(js.properties.meta, {
    type: 'object',
    additionalProperties: { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
  });
});

/* ========================================================================
 * 2. STAGE_REGISTRY & Stage Contract Validation Tests
 * ======================================================================== */

test('STAGE_REGISTRY is complete, ordered, matches ARTIFACT_DAG, and enforces toolPolicy', () => {
  const expectedOrder = ['discuss', 'digest', 'dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement'];
  assert.deepEqual(STAGE_ORDER, expectedOrder);
  assert.deepEqual(Object.keys(STAGE_REGISTRY), expectedOrder);

  for (const [idx, key] of expectedOrder.entries()) {
    const entry = STAGE_REGISTRY[key];
    assert.equal(entry.key, key);
    assert.equal(entry.order, idx);
    assert.equal(typeof entry.label, 'string');
    assert.equal(typeof entry.readOnly, 'boolean');
    assert.equal(typeof entry.hasContract, 'boolean');
    assert.equal(typeof entry.timeoutMs, 'number');
    assert.equal(typeof entry.maxTurns, 'number');
    assert.equal(typeof entry.hintKey, 'string');
    assert.ok(entry.schema);
    assert.ok(entry.jsonSchema && entry.jsonSchema.type === 'object');
    assert.deepEqual([...entry.dependsOn], [...ARTIFACT_DAG[key]]);
  }

  // Tool policies
  assert.deepEqual(STAGE_REGISTRY.discuss.toolPolicy, { mode: 'none' });
  assert.deepEqual(STAGE_REGISTRY.digest.toolPolicy, { mode: 'none' });
  for (const stage of ['dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks']) {
    assert.deepEqual(STAGE_REGISTRY[stage].toolPolicy, {
      mode: 'read-only',
      allowedTools: ['Read', 'Glob', 'Grep'],
    });
    assert.equal(STAGE_REGISTRY[stage].readOnly, true);
  }
  assert.deepEqual(STAGE_REGISTRY.implement.toolPolicy, { mode: 'scoped-write' });
  assert.equal(STAGE_REGISTRY.implement.readOnly, false);

  // getStageJsonSchema clones so external mutation does not corrupt registry
  const js = getStageJsonSchema('dbDesign');
  assert.equal(js.type, 'object');
  assert.ok(js.properties.tables);
  js.type = 'mutated';
  assert.equal(getStageJsonSchema('dbDesign').type, 'object');
  assert.equal(getStageJsonSchema('nonexistent'), null);

  // Recursively verify every stage's generated JSON Schema is valid draft-07 / 2020-12
  const validTypes = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);
  function assertValidJsonSchemaNode(node, path) {
    assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${path} must be schema object`);
    if (node.type !== undefined) {
      if (Array.isArray(node.type)) {
        assert.ok(node.type.length > 0 && node.type.every(t => validTypes.has(t)), `${path}.type array invalid`);
      } else {
        assert.ok(validTypes.has(node.type), `${path}.type "${node.type}" invalid`);
      }
    }
    if (node.enum !== undefined) {
      assert.ok(Array.isArray(node.enum) && node.enum.length > 0, `${path}.enum must be non-empty`);
    }
    if (node.properties !== undefined) {
      for (const [k, v] of Object.entries(node.properties)) {
        assertValidJsonSchemaNode(v, `${path}.properties.${k}`);
      }
    }
    if (node.required !== undefined) {
      assert.ok(Array.isArray(node.required), `${path}.required must be array`);
      for (const reqKey of node.required) {
        assert.ok(Object.hasOwn(node.properties || {}, reqKey), `${path}.required "${reqKey}" missing from properties`);
      }
    }
    if (node.items !== undefined) {
      assertValidJsonSchemaNode(node.items, `${path}.items`);
    }
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
      assertValidJsonSchemaNode(node.additionalProperties, `${path}.additionalProperties`);
    }
    if (node.anyOf !== undefined) {
      assert.ok(Array.isArray(node.anyOf) && node.anyOf.length > 0, `${path}.anyOf must be non-empty`);
      node.anyOf.forEach((m, i) => assertValidJsonSchemaNode(m, `${path}.anyOf[${i}]`));
    }
  }
  for (const stage of STAGE_ORDER) {
    const schema = getStageJsonSchema(stage);
    assert.deepEqual(JSON.parse(JSON.stringify(schema)), schema, `${stage} JSON Schema must round-trip cleanly`);
    assertValidJsonSchemaNode(schema, stage);
  }
});

test('DraftReplySchema, DigestSchema, BizFlowSchema, ApiFlowSchema, TasksSchema, ImplementSchema validate properly', () => {
  // DraftReplySchema: raw & normalized forms
  assert.equal(validateStageContract('discuss', {
    entries: [
      '下单支持优惠券叠加',
      { parts: ['超市满减按', { question: '计算顺序？', why: '影响金额', value: '先满减后折扣', options: ['先满减后折扣', { label: '先折扣后满减', desc: '折扣力度更大' }] }] },
    ],
    summary: '起草 2 条',
  }).success, true);
  assert.equal(DraftReplySchema.safeParse({ entries: [], summary: '没有要补充的' }).success, true);
  assert.equal(DraftReplySchema.safeParse({ entries: [123] }).success, false);

  // DigestSchema
  assert.equal(validateStageContract('digest', {
    goal: '支持下单叠券',
    background: '',
    scope: '仅限自营商品',
    constraints: '',
    acceptance: ['并发下单不超卖'],
    openQuestions: [],
  }).success, true);
  assert.equal(DigestSchema.safeParse({ goal: '  ', acceptance: [], openQuestions: [] }).success, false);

  // BizFlowSchema
  assert.equal(validateStageContract('bizFlow', VALID_BIZ_FLOW).success, true);
  const badBiz = BizFlowSchema.safeParse({
    ...VALID_BIZ_FLOW,
    edges: [{ from: 'start', to: 'ghost_node', label: '', kind: 'normal' }],
  });
  assert.equal(badBiz.success, false);
  assert.equal(badBiz.errors[0].path, 'edges[0].to');

  // ApiFlowSchema
  assert.equal(validateStageContract('apiFlow', VALID_API_FLOW).success, true);
  const badApi = ApiFlowSchema.safeParse({
    ...VALID_API_FLOW,
    functions: [{ ...VALID_API_FLOW.functions[0], method: 'options', tag: ['error', 'bad'] }],
  });
  assert.equal(badApi.success, false);
  assert.ok(badApi.errors.some(e => e.path === 'functions[0].method'));
  assert.ok(badApi.errors.some(e => e.path === 'functions[0].tag[0]'));

  // TasksSchema: valid, dangling dep, self dep, cycle
  assert.equal(validateStageContract('tasks', VALID_TASKS).success, true);
  const badDep = TasksSchema.safeParse({
    summary: 'bad',
    tasks: [{ id: 'T1', title: 'Task 1', deps: ['T99'] }],
  });
  assert.equal(badDep.success, false);
  assert.equal(badDep.errors[0].path, 'tasks[0].deps[0]');

  const cycleTasks = TasksSchema.safeParse({
    summary: 'cycle',
    tasks: [
      { id: 'T1', title: 'Task 1', deps: ['T2'] },
      { id: 'T2', title: 'Task 2', deps: ['T1'] },
    ],
  });
  assert.equal(cycleTasks.success, false);
  assert.ok(cycleTasks.errors.some(e => /circular/i.test(e.message)));

  // ImplementSchema
  assert.equal(validateStageContract('implement', VALID_IMPLEMENT).success, true);
  assert.equal(ImplementSchema.safeParse({ summary: 'x', results: [] }).success, false);
  assert.equal(ImplementSchema.safeParse({ summary: 'x', results: [{ taskId: 'T1', status: 'skipped' }] }).success, false);

  // Unknown stage
  const unknown = validateStageContract('mystery', {});
  assert.equal(unknown.success, false);
  assert.match(unknown.errors[0].message, /Unknown stage/);
});

test('DbDesignSchema enforces dialect, identifiers, index/relation refs, and strictly rejects physical foreignKey', () => {
  // Valid mysql & postgresql contracts pass
  assert.equal(validateStageContract('dbDesign', VALID_DB_DESIGN).success, true);
  assert.equal(validateStageContract('dbDesign', { ...VALID_DB_DESIGN, dialect: 'postgresql' }).success, true);

  // Invalid dialect
  const badDialect = DbDesignSchema.safeParse({ ...VALID_DB_DESIGN, dialect: 'sqlite' });
  assert.equal(badDialect.success, false);
  assert.equal(badDialect.errors[0].path, 'dialect');

  // Empty tables
  const emptyTables = DbDesignSchema.safeParse({ ...VALID_DB_DESIGN, tables: [] });
  assert.equal(emptyTables.success, false);
  assert.equal(emptyTables.errors[0].path, 'tables');

  // Invalid SQL field identifier
  const badIdent = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [
      {
        ...VALID_DB_DESIGN.tables[0],
        fields: [{ name: '123-bad col', type: 'BIGINT', pk: true }],
        indexes: [],
      },
    ],
    relations: [],
  });
  assert.equal(badIdent.success, false);
  assert.equal(badIdent.errors[0].path, 'tables[0].fields[0].name');

  // Dangling index column
  const badIndex = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [
      {
        ...VALID_DB_DESIGN.tables[0],
        indexes: [{ name: 'idx_bad', columns: ['user_id', 'ghost_col'], unique: false }],
      },
      VALID_DB_DESIGN.tables[1],
    ],
  });
  assert.equal(badIndex.success, false);
  assert.equal(badIndex.errors[0].path, 'tables[0].indexes[0].columns[1]');
  assert.match(badIndex.errors[0].message, /ghost_col/);

  // Dangling relation table
  const badRelTable = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    relations: [
      {
        id: 'rel_bad_tbl',
        from: { table: 't_order_coupon', columns: ['order_id'] },
        to: { table: 't_nonexistent', columns: ['id'] },
        cardinality: 'N:1',
        kind: 'direct',
        onDelete: 'restrict',
      },
    ],
  });
  assert.equal(badRelTable.success, false);
  assert.equal(badRelTable.errors[0].path, 'relations[0].to.table');

  // Dangling relation column
  const badRelCol = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    relations: [
      {
        id: 'rel_bad_col',
        from: { table: 't_order_coupon', columns: ['missing_order_id'] },
        to: { table: 't_order', columns: ['id'] },
        cardinality: 'N:1',
        kind: 'direct',
        onDelete: 'restrict',
      },
    ],
  });
  assert.equal(badRelCol.success, false);
  assert.equal(badRelCol.errors[0].path, 'relations[0].from.columns[0]');

  // Direct relation cannot have empty columns
  const emptyDirectCols = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    relations: [
      {
        id: 'rel_empty_direct',
        from: { table: 't_order_coupon', columns: [] },
        to: { table: 't_order', columns: ['id'] },
        cardinality: 'N:1',
        kind: 'direct',
        onDelete: 'restrict',
      },
    ],
  });
  assert.equal(emptyDirectCols.success, false);
  assert.equal(emptyDirectCols.errors[0].path, 'relations[0].from.columns');

  // Physical foreignKey rejected on field, table, relation, and root (even if null)
  const fkOnField = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [
      VALID_DB_DESIGN.tables[0],
      {
        ...VALID_DB_DESIGN.tables[1],
        fields: [
          VALID_DB_DESIGN.tables[1].fields[0],
          { ...VALID_DB_DESIGN.tables[1].fields[1], foreignKey: 't_order.id' },
          VALID_DB_DESIGN.tables[1].fields[2],
        ],
      },
    ],
  });
  assert.equal(fkOnField.success, false);
  assert.equal(fkOnField.errors[0].path, 'tables[1].fields[1].foreignKey');
  assert.match(fkOnField.errors[0].message, /foreignKey/);

  const fkNullOnField = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [
      {
        ...VALID_DB_DESIGN.tables[0],
        fields: [{ ...VALID_DB_DESIGN.tables[0].fields[0], foreignKey: null }],
        indexes: [],
      },
    ],
    relations: [],
  });
  assert.equal(fkNullOnField.success, false);
  assert.equal(fkNullOnField.errors[0].path, 'tables[0].fields[0].foreignKey');

  const fkOnRelation = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    relations: [{ ...VALID_DB_DESIGN.relations[0], foreignKey: true }],
  });
  assert.equal(fkOnRelation.success, false);
  assert.equal(fkOnRelation.errors[0].path, 'relations[0].foreignKey');

  const fkOnTable = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [{ ...VALID_DB_DESIGN.tables[0], foreignKeys: ['fk_user'] }, VALID_DB_DESIGN.tables[1]],
  });
  assert.equal(fkOnTable.success, false);
  assert.equal(fkOnTable.errors[0].path, 'tables[0].foreignKeys');
});

/* ========================================================================
 * 3. Artifact DAG, Hashing, Lineage, Staleness, and Topology Tests
 * ======================================================================== */

test('hashArtifact is deterministic across key orderings and distinguishes array order', () => {
  const a = { z: 1, a: { c: 3, b: 2, omitted: undefined }, arr: [{ y: 2, x: 1 }, -0] };
  const b = { a: { b: 2, c: 3 }, arr: [{ x: 1, y: 2 }, 0], z: 1 };
  const c = { a: { b: 2, c: 3 }, arr: [0, { x: 1, y: 2 }], z: 1 };

  assert.equal(canonicalJson(a), canonicalJson(b));
  const ha = hashArtifact(a);
  const hb = hashArtifact(b);
  const hc = hashArtifact(c);

  assert.match(ha, /^[0-9a-f]{64}$/);
  assert.equal(ha, hb);
  assert.notEqual(ha, hc);

  // Circular reference throws clearly
  const circ = {};
  circ.self = circ;
  assert.throws(() => hashArtifact(circ), TypeError);
});

test('ARTIFACT_DAG and downstreamStagesOf / upstreamStagesOf return exact topological closures', () => {
  assert.deepEqual(ARTIFACT_DAG.discuss, []);
  assert.deepEqual(ARTIFACT_DAG.digest, ['discuss']);
  assert.deepEqual(ARTIFACT_DAG.dbDesign, ['discuss']);
  assert.deepEqual(ARTIFACT_DAG.bizFlow, ['discuss', 'dbDesign']);
  assert.deepEqual(ARTIFACT_DAG.apiFlow, ['discuss', 'dbDesign', 'bizFlow']);
  assert.deepEqual(ARTIFACT_DAG.codeDesign, ['discuss', 'dbDesign']);
  assert.deepEqual(ARTIFACT_DAG.tasks, ['discuss', 'dbDesign', 'codeDesign']);
  assert.deepEqual(ARTIFACT_DAG.implement, ['discuss', 'dbDesign', 'codeDesign', 'tasks']);

  assert.deepEqual(downstreamStagesOf('discuss'), ['digest', 'dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
  assert.deepEqual(downstreamStagesOf('digest'), []);
  assert.deepEqual(downstreamStagesOf('dbDesign'), ['codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
  assert.deepEqual(downstreamStagesOf('codeDesign'), ['tasks', 'implement']);
  assert.deepEqual(downstreamStagesOf('bizFlow'), ['apiFlow']);
  assert.deepEqual(downstreamStagesOf('apiFlow'), []);
  assert.deepEqual(downstreamStagesOf('tasks'), ['implement']);
  assert.deepEqual(downstreamStagesOf('implement'), []);
  assert.deepEqual(downstreamStagesOf('unknown'), []);

  // Verify topological invariant: for every stage in downstream list, none of its upstream deps appear after it
  const down = downstreamStagesOf('discuss');
  for (let i = 0; i < down.length; i++) {
    for (const dep of ARTIFACT_DAG[down[i]]) {
      const depIdx = down.indexOf(dep);
      if (depIdx >= 0) assert.ok(depIdx < i, `${dep} must precede ${down[i]}`);
    }
  }

  assert.deepEqual(upstreamStagesOf('implement'), ['discuss', 'dbDesign', 'codeDesign', 'tasks']);
});

test('createLineage and computeStageStaleness detect missing, fresh, and stale transitions accurately', () => {
  const discussH1 = hashArtifact({ v: 1 });
  const discussH2 = hashArtifact({ v: 2 });
  const dbH1 = hashArtifact(VALID_DB_DESIGN);
  const dbH2 = hashArtifact({ ...VALID_DB_DESIGN, summary: 'modified summary' });

  const headsV1 = {
    discuss: { revisionId: 'rev_d1', version: 1, hash: discussH1 },
    dbDesign: { revisionId: 'rev_db1', version: 1, hash: dbH1 },
    // Unrelated downstream stage should NOT leak into bizFlow lineage
    tasks: { revisionId: 'rev_t1', version: 1, hash: 'ignored' },
  };

  // Missing stage slot
  assert.deepEqual(computeStageStaleness('bizFlow', null, headsV1), { status: 'missing', reasons: [] });
  assert.deepEqual(computeStageStaleness('bizFlow', { data: null, confirmed: false }, headsV1), { status: 'missing', reasons: [] });

  // Create lineage for bizFlow (depends on discuss & dbDesign only)
  const lineage = createLineage('bizFlow', headsV1, {
    codebaseCommit: 'abc1234',
    schemaBaselineHash: 'base999',
  });
  assert.deepEqual(Object.keys(lineage.upstream), ['discuss', 'dbDesign']);
  assert.equal(lineage.codebaseCommit, 'abc1234');
  assert.equal(lineage.schemaBaselineHash, 'base999');

  const bizRecord = { data: VALID_BIZ_FLOW, confirmed: true, lineage };

  // Fresh when heads match
  assert.deepEqual(computeStageStaleness('bizFlow', bizRecord, headsV1), { status: 'fresh', reasons: [] });

  // Content-addressed stability: version bumped but identical hash stays fresh
  const sameContentHeads = {
    discuss: { revisionId: 'rev_d1b', version: 2, hash: discussH1 },
    dbDesign: { revisionId: 'rev_db1', version: 1, hash: dbH1 },
  };
  assert.deepEqual(computeStageStaleness('bizFlow', bizRecord, sameContentHeads), { status: 'fresh', reasons: [] });

  // Stale when dbDesign hash changes
  const headsDbChanged = {
    discuss: headsV1.discuss,
    dbDesign: { revisionId: 'rev_db2', version: 2, hash: dbH2 },
  };
  const staleDb = computeStageStaleness('bizFlow', bizRecord, headsDbChanged);
  assert.equal(staleDb.status, 'stale');
  assert.deepEqual(staleDb.reasons, [
    {
      upstreamStage: 'dbDesign',
      fromVersion: 1,
      toVersion: 2,
      fromHash: dbH1,
      toHash: dbH2,
    },
  ]);

  // Stale with multiple upstream changes
  const headsBothChanged = {
    discuss: { revisionId: 'rev_d2', version: 3, hash: discussH2 },
    dbDesign: { revisionId: 'rev_db2', version: 2, hash: dbH2 },
  };
  const staleBoth = computeStageStaleness('bizFlow', bizRecord, headsBothChanged);
  assert.equal(staleBoth.status, 'stale');
  assert.equal(staleBoth.reasons.length, 2);
  assert.deepEqual(staleBoth.reasons.map(r => r.upstreamStage), ['discuss', 'dbDesign']);

  // Stale when an upstream head disappears or newly appears
  const headsMissingDb = { discuss: headsV1.discuss };
  const staleRemoved = computeStageStaleness('bizFlow', bizRecord, headsMissingDb);
  assert.equal(staleRemoved.status, 'stale');
  assert.equal(staleRemoved.reasons[0].toHash, null);
  assert.equal(staleRemoved.reasons[0].toVersion, null);

  // Stage created without dbDesign becomes stale once dbDesign appears
  const partialLineage = createLineage('bizFlow', { discuss: headsV1.discuss });
  const partialRec = { data: VALID_BIZ_FLOW, lineage: partialLineage };
  const staleNewUp = computeStageStaleness('bizFlow', partialRec, headsV1);
  assert.equal(staleNewUp.status, 'stale');
  assert.equal(staleNewUp.reasons[0].upstreamStage, 'dbDesign');
  assert.equal(staleNewUp.reasons[0].fromHash, null);
  assert.equal(staleNewUp.reasons[0].toHash, dbH1);
});

/* ========================================================================
 * 4. Context Compiler Tests
 * ======================================================================== */

test('compileDraftSummary extracts confirmed entries, slot rationale (question+why+answer), open slots, and objections', () => {
  const summary = compileDraftSummary(SAMPLE_DRAFT, SAMPLE_STEPS);

  assert.equal(summary.confirmedEntries.length, 2);
  assert.equal(summary.pendingEntries.length, 1);

  assert.equal(summary.decisions.length, 1);
  assert.equal(summary.decisions[0].question, '允许哪些类型的优惠券叠加？');
  assert.equal(summary.decisions[0].why, '决定资金分摊模型和用券明细表结构');
  assert.equal(summary.decisions[0].answer, '平台券+店铺券');
  assert.equal(summary.decisions[0].chosenDesc, '每类最多一张，核算清晰');

  assert.equal(summary.openSlots.length, 1);
  assert.equal(summary.openSlots[0].question, '未支付订单多久关闭？');
  assert.equal(summary.openSlots[0].value, '15分钟');

  assert.equal(summary.objections.length, 1);
  assert.equal(summary.objections[0].reason, '严禁修改商品原价字段来体现优惠');
  assert.equal(summary.objections[0].proposalText, '直接扣减 SKU 标价实现满减效果');

  // Rendered text carries structured rationale, not just flat sentences
  assert.ok(summary.text.includes('允许哪些类型的优惠券叠加？'));
  assert.ok(summary.text.includes('决定资金分摊模型和用券明细表结构'));
  assert.ok(summary.text.includes('平台券+店铺券'));
  assert.ok(summary.text.includes('严禁修改商品原价字段来体现优惠'));
  assert.ok(summary.text.includes('直接扣减 SKU 标价实现满减效果'));

  // Empty draft returns clean empty structure
  const empty = compileDraftSummary(null, SAMPLE_STEPS);
  assert.equal(empty.text, '');
  assert.deepEqual(empty.decisions, []);
  assert.deepEqual(empty.objections, []);
});

test('compileStageContext feeds existingSchema into dbDesign and dbDesign into bizFlow, apiFlow, tasks, and implement', () => {
  // 1. dbDesign receives existingSchema + draft decisions + dialect + adjust instructions
  const dbCtx = compileStageContext({
    stage: 'dbDesign',
    requirementName: '下单叠加优惠券',
    notes: '高并发场景需关注索引设计',
    draft: SAMPLE_DRAFT,
    steps: SAMPLE_STEPS,
    existingSchema: SAMPLE_EXISTING_SCHEMA,
    dbDialect: 'postgresql',
    dbAdjust: '在 t_order_coupon 上增加 discount_amount 字段',
    stages: { dbDesign: { data: VALID_DB_DESIGN, confirmed: true } },
  });

  assert.ok(dbCtx.systemPrompt.includes('PostgreSQL 16'));
  assert.ok(dbCtx.systemPrompt.includes('严禁物理外键'));
  assert.ok(dbCtx.userPrompt.includes('t_user'));
  assert.ok(dbCtx.userPrompt.includes('backend/sql/V1__init.sql'));
  assert.ok(dbCtx.userPrompt.includes('允许哪些类型的优惠券叠加？'));
  assert.ok(dbCtx.userPrompt.includes('严禁修改商品原价字段来体现优惠'));
  assert.ok(dbCtx.userPrompt.includes('在 t_order_coupon 上增加 discount_amount 字段'));
  assert.deepEqual(dbCtx.truncatedSections, []);
  assert.ok(dbCtx.estimatedTokens > 0);

  // Determinism check
  const dbCtx2 = compileStageContext({
    stage: 'dbDesign',
    requirementName: '下单叠加优惠券',
    notes: '高并发场景需关注索引设计',
    draft: SAMPLE_DRAFT,
    steps: SAMPLE_STEPS,
    existingSchema: SAMPLE_EXISTING_SCHEMA,
    dbDialect: 'postgresql',
    dbAdjust: '在 t_order_coupon 上增加 discount_amount 字段',
    stages: { dbDesign: { data: VALID_DB_DESIGN, confirmed: true } },
  });
  assert.deepEqual(dbCtx, dbCtx2);

  // 2. Downstream stages explicitly receive compact dbDesign summary (tables, fields, relations)
  const fullStages = {
    dbDesign: { data: VALID_DB_DESIGN, confirmed: true },
    bizFlow: { data: VALID_BIZ_FLOW, confirmed: true },
    apiFlow: { data: VALID_API_FLOW, confirmed: true },
    tasks: { data: VALID_TASKS, confirmed: true },
  };

  for (const stage of ['bizFlow', 'apiFlow', 'tasks', 'implement']) {
    const ctx = compileStageContext({
      stage,
      requirementName: '下单叠加优惠券',
      draft: SAMPLE_DRAFT,
      steps: SAMPLE_STEPS,
      stages: fullStages,
    });
    assert.ok(ctx.userPrompt.includes('t_order_coupon'), `${stage} must include dbDesign table name`);
    assert.ok(ctx.userPrompt.includes('coupon_code'), `${stage} must include dbDesign field name`);
    assert.ok(ctx.userPrompt.includes('t_order_coupon(order_id) --[N:1, direct, onDelete:restrict]--> t_order(id)'), `${stage} must include dbDesign logical relation`);
    assert.deepEqual(ctx.truncatedSections, []);
  }

  // Also works when stages passes raw contract objects (without { data } wrapper)
  const rawStageCtx = compileStageContext({
    stage: 'apiFlow',
    requirementName: '下单叠加优惠券',
    stages: { dbDesign: VALID_DB_DESIGN, bizFlow: VALID_BIZ_FLOW },
  });
  assert.ok(rawStageCtx.userPrompt.includes('t_order_coupon'));
  assert.ok(rawStageCtx.userPrompt.includes('校验券叠加规则'));
});

test('compileStageContext enforces maxChars budget by trimming lower-priority sections first', () => {
  const hugeNotes = '背景补充说明：' + '这是一段非常冗长的历史会议记录。'.repeat(400);
  const fullStages = {
    dbDesign: { data: VALID_DB_DESIGN, confirmed: true },
    bizFlow: { data: VALID_BIZ_FLOW, confirmed: true },
    apiFlow: { data: VALID_API_FLOW, confirmed: true },
    tasks: { data: VALID_TASKS, confirmed: true },
  };

  const budget = 2200;
  const ctx = compileStageContext({
    stage: 'apiFlow',
    requirementName: '下单叠加优惠券',
    notes: hugeNotes,
    draft: SAMPLE_DRAFT,
    steps: SAMPLE_STEPS,
    profile: { goal: '支持叠券下单', scope: '自营商品', acceptance: ['无超卖'] },
    stages: fullStages,
    maxChars: budget,
  });

  // Strict budget enforcement
  assert.ok(
    ctx.systemPrompt.length + ctx.userPrompt.length <= budget,
    `total length ${ctx.systemPrompt.length + ctx.userPrompt.length} must be <= ${budget}`
  );
  // Lowest priority section (`notes`, priority 4) was shed first
  assert.ok(ctx.truncatedSections.includes('notes'), 'notes must be recorded in truncatedSections');
  // Higher priority core sections (`requirementMeta`, `dbDesign`, `bizFlow`) survive intact
  assert.ok(ctx.userPrompt.includes('下单叠加优惠券'), 'priority-1 requirementMeta must be preserved');
  assert.ok(ctx.userPrompt.includes('t_order_coupon'), 'priority-2 dbDesign must be preserved');
  assert.ok(ctx.userPrompt.includes('校验券叠加规则'), 'priority-2 bizFlow must be preserved');
  assert.ok(!ctx.truncatedSections.includes('dbDesign'), 'dbDesign should not be truncated before lower-priority notes');

  // Extreme tight budget still never exceeds maxChars
  const tinyBudget = 600;
  const tinyCtx = compileStageContext({
    stage: 'tasks',
    requirementName: '下单叠加优惠券',
    notes: hugeNotes,
    draft: SAMPLE_DRAFT,
    steps: SAMPLE_STEPS,
    stages: fullStages,
    maxChars: tinyBudget,
  });
  assert.ok(tinyCtx.systemPrompt.length + tinyCtx.userPrompt.length <= tinyBudget);
  assert.ok(tinyCtx.truncatedSections.length > 0);

  // Helper formatters & token estimator sanity
  assert.ok(formatDbDesignSummary(VALID_DB_DESIGN).includes('t_order_coupon'));
  assert.ok(formatExistingSchema(SAMPLE_EXISTING_SCHEMA).includes('t_user'));
  assert.ok(estimateTokens('你好世界hello') > 0);
  assert.throws(() => compileStageContext({ stage: 'invalidStage' }), /Unsupported stage/);
});

test('DbDesignSchema rejects FK keys on indexes and case-insensitive duplicate table names', () => {
  // 1. 索引上携带物理外键描述键（references / foreignKey 等）必须整体拒绝
  const idxFk = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [
      {
        ...VALID_DB_DESIGN.tables[0],
        indexes: [{ name: 'idx_bad_fk', columns: ['user_id'], unique: false, references: 't_user' }],
      },
      VALID_DB_DESIGN.tables[1],
    ],
  });
  assert.equal(idxFk.success, false);
  assert.ok(
    idxFk.errors.some(e => e.path === 'tables[0].indexes[0].references'),
    'index-level "references" must be rejected with a precise path'
  );

  const idxConstraint = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [
      {
        ...VALID_DB_DESIGN.tables[0],
        indexes: [{ name: 'idx_bad_fk2', columns: ['user_id'], unique: false, foreign_key: 't_user.id' }],
      },
      VALID_DB_DESIGN.tables[1],
    ],
  });
  assert.equal(idxConstraint.success, false);
  assert.ok(
    idxConstraint.errors.some(e => e.path === 'tables[0].indexes[0].foreign_key'),
    'index-level "foreign_key" must be rejected with a precise path'
  );

  // 2. 表名大小写折叠后重复必须拒绝（MySQL/PG 标识符折叠语义）
  const dupTables = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    tables: [
      VALID_DB_DESIGN.tables[0],
      { ...VALID_DB_DESIGN.tables[1], id: 't_order_dup', name: 'T_ORDER' },
    ],
  });
  assert.equal(dupTables.success, false);
  assert.ok(
    dupTables.errors.some(e => /duplicate table name/i.test(e.message)),
    'case-insensitive duplicate table name must be reported'
  );

  // 3. openQuestionOptions 可选结构化校验
  const withOpts = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    openQuestions: ['优惠券是否允许跨订单累加'],
    openQuestionOptions: [
      {
        question: '优惠券是否允许跨订单累加',
        why: '影响分摊与核销',
        options: [
          { label: '不允许累加', desc: '逻辑清晰', suggested: true },
          { label: '允许叠加', desc: '需增加分摊明细表' },
        ],
      },
    ],
  });
  assert.equal(withOpts.success, true);
  const badOpts = DbDesignSchema.safeParse({
    ...VALID_DB_DESIGN,
    openQuestionOptions: [{ question: '问题', options: [{ label: '' }] }],
  });
  assert.equal(badOpts.success, false);
});
