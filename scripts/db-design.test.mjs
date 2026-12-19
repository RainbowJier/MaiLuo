import test from 'node:test';
import assert from 'node:assert/strict';
import {
  relationsOf, neighborsOf, refFieldSet, dbDesignStats, topoOrderTables, buildDdl, diffDbDesign, diffCount, changeMark,
  fieldChangeInfo, tableFieldChanges, diffDbDesignAgainstSchema, mergeDbDiffs,
  deriveOpenQuestionOptions, resolveOpenQuestionItems, normalizeOpenQuestionDrafts, buildOpenQuestionsAdjustPrompt,
  buildDesignMarkdown, highlightDdl, nodeRows, autoHeight, sizeLimits, autoLayoutDbDesign, makeField, makeTable, nextId,
  PG_TYPES, mapPgType, formatSqlDefault, buildMigrationDdl, flywayMigrationName, lintDbDesign,
  quoteIdent, sqlQuote, sanitizeSqlType
} from '../src/db-design.js';
import { GOLDEN_CASES, scoreDbDesign } from '../evals/golden-vue-spring-demo.mjs';
import { createDefaultLiveEvaluator, runEvalSuite } from '../evals/runner.mjs';
import { createMockProvider } from '../daemon/agent-provider.mjs';

const C = {
  dialect: 'mysql',
  summary: '下单叠加优惠券',
  tables: [
    { id: 't_sku', name: 't_sku', comment: '商品', purpose: '', status: 'existing', fields: [
      { name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: false, comment: '主键' },
      { name: 'sku_name', type: 'VARCHAR(64)', nullable: false, default: '', pk: false, autoIncrement: false, unique: false, comment: '商品名 <script>' } ], indexes: [] },
    { id: 't_order', name: 't_order', comment: '订单', purpose: '', status: 'modified', fields: [
      { name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: false, comment: '主键' },
      { name: 'sku_id', type: 'BIGINT', nullable: false, default: '', pk: false, autoIncrement: false, unique: false, comment: '商品' },
      { name: 'status', type: 'TINYINT', nullable: true, default: '0', pk: false, autoIncrement: false, unique: true, comment: "it's status" },
      { name: 'coupon_count', type: 'INT', nullable: true, default: '', pk: false, autoIncrement: false, unique: false, comment: '' } ],
      indexes: [{ name: 'uk_status', columns: ['status'], unique: true }, { name: 'idx_sku', columns: ['sku_id', 'ghost'], unique: false }] },
    { id: 't_refund', name: 't_refund', comment: '退款', purpose: '', status: 'new', fields: [], indexes: [] }
  ],
  relations: [
    { id: 'rel_order_sku', from: { table: 't_order', columns: ['sku_id'] }, to: { table: 't_sku', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '' },
    { id: 'rel_self', from: { table: 't_order', columns: [] }, to: { table: 't_order', columns: [] }, cardinality: 'N:M', kind: 'indirect', onDelete: 'none', desc: '自关联' }
  ],
  openQuestions: ['退款是否单独建表？']
};

test('relations, neighbours and ref fields are derived from the contract', () => {
  const r = relationsOf(C, 't_order');
  assert.deepEqual(r.outgoing.map(x => x.id), ['rel_order_sku', 'rel_self']);
  assert.deepEqual(r.incoming.map(x => x.id), ['rel_self']);
  assert.deepEqual([...neighborsOf(C, 't_order')], ['t_sku']);
  assert.deepEqual([...refFieldSet(C, 't_order')], ['sku_id']);
  assert.deepEqual([...refFieldSet(C, 't_sku')], []);
  assert.deepEqual(dbDesignStats(C), { tables: 3, fields: 6, relations: 2, newTables: 1, existingTables: 2 });
});

test('topological order puts referenced tables first and keeps cycles in original order', () => {
  assert.deepEqual(topoOrderTables(C.tables, C.relations).map(t => t.id), ['t_sku', 't_refund', 't_order']);
  const cyc = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const rel = [{ from: { table: 'a' }, to: { table: 'b' }, kind: 'direct' }, { from: { table: 'b' }, to: { table: 'a' }, kind: 'direct' }];
  assert.deepEqual(topoOrderTables(cyc, rel).map(t => t.id), ['c', 'a', 'b']);
});

test('MySQL DDL has no physical foreign keys, marks refs in comments and orders parents first', () => {
  const ddl = buildDdl(C, 'mysql', null, { title: '下单叠加优惠券' });
  assert.ok(ddl.includes('-- MaiLuo 库表设计 · 下单叠加优惠券 · MySQL 8.0'));
  assert.ok(!/FOREIGN\s+KEY|CONSTRAINT/i.test(ddl), 'no physical foreign key');
  assert.ok(ddl.includes("COMMENT '商品（引用 t_sku.id）'"), 'reference is documented in the column comment');
  assert.ok(ddl.indexOf('CREATE TABLE `t_sku`') < ddl.indexOf('CREATE TABLE `t_order`'));
  assert.ok(ddl.includes('`id` BIGINT NOT NULL AUTO_INCREMENT COMMENT'));
  assert.ok(ddl.includes("COMMENT 'it''s status'"), 'quotes in comments are escaped');
  assert.ok(ddl.includes('UNIQUE KEY `uk_status` (`status`),') && ddl.includes('KEY `idx_sku` (`sku_id`)'), 'ghost index columns are dropped');
  assert.ok(ddl.includes('`status` TINYINT NOT NULL DEFAULT 0'), 'unique columns are NOT NULL');
  assert.ok(ddl.includes('-- 待决问题') && ddl.includes('-- · 退款是否单独建表？'));
  assert.ok(!/\),\s*\n\)/.test(ddl), 'no trailing comma before the closing paren');
  const single = buildDdl(C, 'mysql', 't_sku');
  assert.ok(single.includes('CREATE TABLE `t_sku`') && !single.includes('CREATE TABLE `t_order`'));
  assert.ok(!single.includes('-- 待决问题'));
});

test('PostgreSQL DDL uses serial keys, COMMENT ON and separate indexes', () => {
  const ddl = buildDdl(C, 'postgresql');
  assert.ok(ddl.includes('"id" BIGSERIAL PRIMARY KEY,'));
  assert.ok(ddl.includes('COMMENT ON TABLE "t_order" IS \'订单\';'));
  assert.ok(ddl.includes('COMMENT ON COLUMN "t_order"."sku_id" IS \'商品（引用 t_sku.id）\';'));
  assert.ok(ddl.includes('CONSTRAINT "uk_status" UNIQUE ("status")\n);'), 'unique index is an inline constraint without trailing comma');
  assert.ok(ddl.includes('CREATE INDEX "idx_sku" ON "t_order" ("sku_id");'));
  assert.ok(!/FOREIGN\s+KEY|CONSTRAINT "idx_/i.test(ddl));
  assert.ok(ddl.includes('"status" SMALLINT NOT NULL DEFAULT 0'), 'types are mapped to PostgreSQL');
});

test('diff summarises added/removed tables, field changes and relations', () => {
  const next = {
    tables: [
      { id: 't_sku', comment: '商品', fields: [{ name: 'id', type: 'BIGINT', nullable: false, default: '', comment: '主键' }] },
      { id: 't_order', comment: '订单主表', fields: [
        { name: 'id', type: 'BIGINT', nullable: false, default: '', comment: '主键' },
        { name: 'sku_id', type: 'BIGINT', nullable: true, default: '', comment: '商品' },
        { name: 'refund_id', type: 'BIGINT', nullable: true, default: '', comment: '' } ] },
      { id: 't_pay', comment: '支付', fields: [] }
    ],
    relations: [{ id: 'rel_order_sku' }, { id: 'rel_pay_order' }]
  };
  const d = diffDbDesign(C, next);
  assert.deepEqual(d.addedTables, ['t_pay']);
  assert.deepEqual(d.removedTables, ['t_refund']);
  assert.deepEqual(d.modifiedTables, [
    { id: 't_sku', addedFields: [], removedFields: ['sku_name'], modifiedFields: [] },
    { id: 't_order', addedFields: ['refund_id'], removedFields: ['status', 'coupon_count'], modifiedFields: [{ name: 'sku_id', changes: ['nullable'] }], comment: '订单主表' }
  ]);
  assert.deepEqual(d.addedRelations, ['rel_pay_order']);
  assert.deepEqual(d.removedRelations, ['rel_self']);
  assert.equal(diffCount(d), 10);
  assert.equal(changeMark(d, 't_pay'), 'add');
  assert.equal(changeMark(d, 't_order', 'refund_id'), 'add');
  assert.equal(changeMark(d, 't_order', 'sku_id'), 'mod');
  assert.equal(changeMark(d, 't_order', 'id'), '');
  assert.equal(changeMark(d, 't_sku', 'id'), '');
  assert.equal(changeMark(null, 't_sku'), '');
  assert.equal(diffCount(diffDbDesign(null, C)), 0);
});

test('markdown export lists tables, fields, indexes and relations', () => {
  const md = buildDesignMarkdown(C, 'postgresql', '下单叠加优惠券');
  assert.ok(md.startsWith('# 库表设计 · 下单叠加优惠券\n\n- 方言：PostgreSQL 16'));
  assert.ok(md.includes('| t_order | 订单 | 变更 | 4 |'));
  assert.ok(md.includes('| sku_id | BIGINT | 否 |  |  | 商品 |'));
  assert.ok(md.includes('索引：uk_status(status) UNIQUE；idx_sku(sku_id)'));
  assert.ok(md.includes('| t_order（无引用字段） | t_order | N:M | 间接关联 | 不处理 | 自关联 |'));
  assert.ok(md.includes('- 退款是否单独建表？'));
});

test('DDL highlighting escapes HTML and keeps strings/comments intact', () => {
  const html = highlightDdl(buildDdl(C, 'mysql'));
  assert.ok(!html.includes('<script>'), 'raw html from comments is escaped');
  assert.equal(html.split('\n').length, buildDdl(C, 'mysql').split('\n').length, 'line structure is preserved');
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<span class="kw">CREATE</span> <span class="kw">TABLE</span> `t_sku` ('));
  assert.ok(html.includes('<span class="cm">-- MaiLuo 库表设计'));
  assert.ok(html.includes('<span class="str">&#39;商品（引用 t_sku.id）&#39;</span>'), 'string literal is wrapped as a whole');
  assert.equal((html.match(/class="ddl-line"/g) || []).length, buildDdl(C, 'mysql').split('\n').length);
  assert.equal(highlightDdl(''), '<span class="ddl-line"> </span>');
});

test('ER node rows, heights, limits and auto layout', () => {
  const t = C.tables[1];
  const rows = nodeRows(t, null, refFieldSet(C, 't_order'));
  assert.deepEqual(rows.shown.map(f => f.name), ['id', 'sku_id', 'status', 'coupon_count']);
  assert.equal(rows.more, 0);
  assert.equal(autoHeight(t, refFieldSet(C, 't_order')), 26 + 4 * 17 + 6);
  const wide = C.tables[0];
  assert.deepEqual(sizeLimits(wide), { minW: 150, maxW: 440, minH: 26 + 17 + 6 + 17, maxH: 26 + 2 * 17 + 6 });
  const shrunk = nodeRows(t, 26 + 17 + 6, new Set());
  assert.equal(shrunk.shown.length, 1);
  assert.equal(shrunk.more, 3);
  const pos = autoLayoutDbDesign(C);
  assert.ok(pos.t_sku.x < pos.t_order.x, 'referenced table sits left of its child');
  assert.equal(pos.t_sku.x, pos.t_refund.x, 'unrelated and root tables share the first column');
  assert.ok(pos.t_refund.y > pos.t_sku.y);
  const sized = autoLayoutDbDesign(C, { t_sku: { w: 300, h: 200 } });
  assert.ok(sized.t_order.x >= 300, 'column width follows the widest node');
});

test('manual edit factories produce contract-shaped objects', () => {
  assert.equal(nextId('t_', ['t_1', 't_2']), 't_3');
  assert.deepEqual(makeField({ name: 'qty', type: 'INT' }), { name: 'qty', type: 'INT', nullable: true, default: '', pk: false, autoIncrement: false, unique: false, comment: '' });
  assert.equal(makeField({ pk: true }).nullable, false);
  assert.equal('change' in makeField({ name: 'qty', type: 'INT' }), false);
  assert.equal(makeField({ name: 'flag', type: 'TINYINT', change: 'added' }).change, 'added');
  assert.equal('change' in makeField({ name: 'bad', type: 'INT', change: 'unknown' }), false);
  const t = makeTable({ id: 't_1' }, ['t_1', 't_2']);
  assert.equal(t.id, 't_1_1', 'duplicate ids get a suffix');
  assert.equal(makeTable({ name: 't_refund' }).id, 't_refund', 'id defaults to the table name');
  assert.equal(t.fields[0].pk, true);
  assert.equal(t.status, 'new');
});

test('field change helpers merge diff metadata, diff unique flags, and preserve explicit field order', () => {
  const before = structuredClone(C);
  const after = structuredClone(C);
  const order = after.tables.find(t => t.id === 't_order');
  order.fields[2].unique = false;
  order.fields[3].default = '1';
  order.fields[3].comment = '已用优惠券数量';
  order.fields.push(makeField({ name: 'refund_status', type: 'TINYINT', default: '0' }));
  const removed = structuredClone(before);
  removed.tables.find(t => t.id === 't_order').fields.pop();

  const diff = diffDbDesign(before, after);
  const mod = diff.modifiedTables.find(m => m.id === 't_order');
  assert.deepEqual(mod.addedFields, ['refund_status']);
  assert.deepEqual(mod.modifiedFields, [
    { name: 'status', changes: ['unique'] },
    { name: 'coupon_count', changes: ['comment', 'default'] },
  ]);
  assert.deepEqual(fieldChangeInfo(diff, order, 'refund_status'), { kind: 'add', label: '新增', changes: [] });
  assert.deepEqual(fieldChangeInfo(diff, order, 'status'), { kind: 'mod', label: '变更', changes: ['unique'] });
  assert.equal(fieldChangeInfo(diff, order, 'id'), null);

  const fallbackTable = {
    id: 't_legacy',
    name: 't_legacy',
    status: 'modified',
    fields: [
      makeField({ name: 'id', type: 'BIGINT', pk: true }),
      makeField({ name: 'extra_col', type: 'VARCHAR(32)', change: 'added' }),
      makeField({ name: 'status', type: 'TINYINT', change: 'modified' }),
    ],
  };
  assert.deepEqual(fieldChangeInfo(null, fallbackTable, 'extra_col'), { kind: 'add', label: '新增', changes: [] });
  assert.deepEqual(fieldChangeInfo(null, fallbackTable, 'status'), { kind: 'mod', label: '变更', changes: [] });
  assert.deepEqual(tableFieldChanges(null, fallbackTable), {
    isNewTable: false,
    added: ['extra_col'],
    modified: [{ name: 'status', changes: [] }],
    removed: [],
    count: 2,
  });
  const remDiff = diffDbDesign(before, removed);
  assert.deepEqual(tableFieldChanges(remDiff, removed.tables.find(t => t.id === 't_order')).removed, ['coupon_count']);

  // Diff takes precedence over stale field.change metadata; new tables stay grouped as added.
  const mergedOrder = structuredClone(order);
  mergedOrder.fields.find(f => f.name === 'status').change = 'added';
  assert.equal(fieldChangeInfo(diff, mergedOrder, 'status').kind, 'mod');
  assert.equal(tableFieldChanges(diff, mergedOrder).added.includes('status'), false);
  const newDiff = diffDbDesign(
    { dialect: 'mysql', tables: [], relations: [] },
    { dialect: 'mysql', tables: [fallbackTable], relations: [] },
  );
  assert.equal(tableFieldChanges(newDiff, fallbackTable).isNewTable, true);

  // Explicit ordering keeps moved plain fields ahead of key/ref fields when preserveOrder is enabled.
  const reordered = structuredClone(C.tables[1]);
  const [coupon] = reordered.fields.splice(3, 1);
  reordered.fields.splice(1, 0, coupon);
  const refs = refFieldSet(C, 't_order');
  assert.deepEqual(nodeRows(reordered, null, refs, { preserveOrder: true }).shown.map(f => f.name),
    ['id', 'coupon_count', 'sku_id', 'status']);
  assert.equal(autoHeight(reordered, refs, { extraLines: 1 }), autoHeight(reordered, refs) + 14);
});

test('diffDbDesignAgainstSchema ignores SQL formatting noise and mergeDbDiffs preserves added fields', () => {
  const existingSchema = {
    tables: [
      {
        name: 'sys_role',
        fields: [{ name: 'id', type: 'BIGINT', pk: true, nullable: false }],
        indexes: [],
      },
      {
        name: 'sys_user',
        fields: [
          { name: 'id', type: 'BIGINT(20)', pk: true, nullable: false, autoIncrement: true, comment: '主键' },
          { name: 'username', type: 'VARCHAR(50)', pk: false, nullable: false, comment: '登录用户名' },
          { name: 'email', type: 'VARCHAR(100)', pk: false, nullable: true, default: 'NULL', comment: '邮箱' },
          { name: 'role_id', type: 'BIGINT', pk: false, nullable: true, default: 'NULL', comment: '角色 ID，逻辑关联 sys_role.id' },
          { name: 'status', type: 'TINYINT(4)', pk: false, nullable: false, default: '1', comment: '状态' },
          { name: 'updated_at', type: 'DATETIME', pk: false, nullable: false, default: 'CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', comment: '更新时间' },
        ],
        indexes: [{ name: 'uk_username', columns: ['username'], unique: true }],
      },
    ],
  };
  const contract = {
    dialect: 'mysql',
    tables: [
      {
        id: 't_sys_department',
        name: 'sys_department',
        status: 'new',
        fields: [makeField({ name: 'id', type: 'BIGINT', pk: true })],
        indexes: [],
      },
      {
        id: 't_sys_user',
        name: 'sys_user',
        status: 'modified',
        fields: [
          makeField({ name: 'id', type: 'BIGINT', pk: true, nullable: false, unique: true, comment: '主键（现有）' }),
          makeField({ name: 'username', type: 'VARCHAR(50)', nullable: false, unique: true, comment: '登录用户名（现有）' }),
          makeField({ name: 'email', type: 'VARCHAR(100)', nullable: true, default: '', comment: '邮箱（现有）' }),
          makeField({ name: 'role_id', type: 'BIGINT', nullable: true, default: '', comment: '角色 ID，引用 sys_role.id（现有）' }),
          makeField({ name: 'dept_id', type: 'BIGINT', nullable: true, default: '', comment: '部门 ID' }),
          makeField({ name: 'status', type: 'TINYINT', nullable: false, default: '1', comment: '状态（现有）' }),
          makeField({ name: 'updated_at', type: 'DATETIME', nullable: false, default: 'CURRENT_TIMESTAMP', comment: '更新时间（现有）' }),
        ],
        indexes: [],
      },
    ],
    relations: [],
  };

  const schemaDiff = diffDbDesignAgainstSchema(existingSchema, contract);
  assert.deepEqual(schemaDiff.addedTables, []);
  assert.deepEqual(schemaDiff.removedTables, []);
  assert.deepEqual(schemaDiff.modifiedTables, [
    { id: 't_sys_user', addedFields: ['dept_id'], removedFields: [], modifiedFields: [] },
  ]);

  // Editing dept_id comment keeps its 'added' classification while surfacing status changes too.
  const sessionDiff = {
    addedTables: [],
    removedTables: [],
    modifiedTables: [
      {
        id: 't_sys_user',
        addedFields: [],
        removedFields: [],
        modifiedFields: [
          { name: 'dept_id', changes: ['comment'] },
          { name: 'status', changes: ['default'] },
        ],
      },
    ],
    addedRelations: [],
    removedRelations: [],
  };
  const merged = mergeDbDiffs(schemaDiff, sessionDiff);
  assert.deepEqual(merged.modifiedTables, [
    {
      id: 't_sys_user',
      addedFields: ['dept_id'],
      removedFields: [],
      modifiedFields: [{ name: 'status', changes: ['default'] }],
    },
  ]);
});

test('PostgreSQL composite primary key emits table-level PRIMARY KEY without inline PRIMARY KEY', () => {
  const contract = {
    dialect: 'postgresql',
    summary: '租户订单关联',
    tables: [{
      id: 't_tenant_order',
      name: 't_tenant_order',
      comment: '租户订单',
      status: 'new',
      fields: [
        { name: 'tenant_id', type: 'BIGINT UNSIGNED', nullable: false, default: '', pk: true, autoIncrement: false, unique: false, comment: '租户ID' },
        { name: 'order_id', type: 'INT UNSIGNED', nullable: false, default: '', pk: true, autoIncrement: false, unique: false, comment: '订单ID' },
        { name: 'payload', type: 'JSON', nullable: true, default: '', pk: false, autoIncrement: false, unique: false, comment: '扩展内容' }
      ],
      indexes: []
    }],
    relations: []
  };
  const ddl = buildDdl(contract, 'postgresql');
  assert.ok(ddl.includes('"tenant_id" BIGINT NOT NULL,'));
  assert.ok(ddl.includes('"order_id" BIGINT NOT NULL,'));
  assert.ok(!ddl.includes('"tenant_id" BIGINT PRIMARY KEY'));
  assert.ok(!ddl.includes('"order_id" BIGINT PRIMARY KEY'));
  assert.ok(ddl.includes('  PRIMARY KEY ("tenant_id", "order_id")\n);'));
  assert.ok(ddl.includes('"payload" JSONB NULL,'));
});

test('field-level unique emits UNIQUE constraint/key unless covered by single-column unique index', () => {
  const contract = {
    dialect: 'mysql',
    summary: '用户唯一约束',
    tables: [{
      id: 't_user',
      name: 't_user',
      comment: '用户表',
      status: 'new',
      fields: [
        { name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: true, comment: '主键' },
        { name: 'email', type: 'VARCHAR(128)', nullable: false, default: '', pk: false, autoIncrement: false, unique: true, comment: '邮箱' },
        { name: 'phone', type: 'VARCHAR(20)', nullable: false, default: '', pk: false, autoIncrement: false, unique: true, comment: '手机号' }
      ],
      indexes: [
        { name: 'uk_phone', columns: ['phone'], unique: true }
      ]
    }],
    relations: []
  };
  const mysqlDdl = buildDdl(contract, 'mysql');
  assert.ok(mysqlDdl.includes('UNIQUE KEY `uk_t_user_email` (`email`)'));
  assert.ok(mysqlDdl.includes('UNIQUE KEY `uk_phone` (`phone`)'));
  assert.ok(!mysqlDdl.includes('uk_t_user_phone'), 'already covered by single-column unique index');
  assert.ok(!mysqlDdl.includes('uk_t_user_id'), 'PK field does not emit redundant unique key');
  assert.ok(!/\bCONSTRAINT\b/i.test(mysqlDdl));

  const pgDdl = buildDdl(contract, 'postgresql');
  assert.ok(pgDdl.includes('CONSTRAINT "uk_t_user_email" UNIQUE ("email")'));
  assert.ok(pgDdl.includes('CONSTRAINT "uk_phone" UNIQUE ("phone")'));
  assert.ok(!pgDdl.includes('uk_t_user_phone'));
  assert.ok(!pgDdl.includes('uk_t_user_id'));
});

test('PG_TYPES mapping, formatSqlDefault, and comment newline escaping', () => {
  for (const k of ['BIGINT UNSIGNED', 'INT UNSIGNED', 'TINYINT', 'SMALLINT', 'INT', 'INTEGER', 'DATETIME', 'TIMESTAMP', 'JSON', 'BOOLEAN', 'TEXT', 'LONGTEXT', 'MEDIUMTEXT', 'DOUBLE', 'FLOAT']) {
    assert.ok(PG_TYPES[k], `PG_TYPES covers ${k}`);
  }
  assert.equal(mapPgType('INT UNSIGNED'), 'BIGINT');
  assert.equal(mapPgType('LONGTEXT'), 'TEXT');
  assert.equal(mapPgType('MEDIUMTEXT'), 'TEXT');
  assert.equal(mapPgType('DOUBLE'), 'DOUBLE PRECISION');
  assert.equal(mapPgType('FLOAT'), 'REAL');
  assert.equal(mapPgType('DATETIME(3)'), 'TIMESTAMP(3)');

  assert.equal(formatSqlDefault('0', 'TINYINT', 'mysql'), '0');
  assert.equal(formatSqlDefault(-3.14, 'DECIMAL(10,2)', 'postgresql'), '-3.14');
  assert.equal(formatSqlDefault('CURRENT_TIMESTAMP', 'DATETIME', 'mysql'), 'CURRENT_TIMESTAMP');
  assert.equal(formatSqlDefault('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', 'DATETIME', 'postgresql'), 'CURRENT_TIMESTAMP');
  assert.equal(formatSqlDefault('NOW()', 'TIMESTAMP', 'postgresql'), 'NOW()');
  assert.equal(formatSqlDefault('NULL', 'VARCHAR(64)', 'mysql'), 'NULL');
  assert.equal(formatSqlDefault('TRUE', 'BOOLEAN', 'postgresql'), 'TRUE');
  assert.equal(formatSqlDefault('FALSE', 'BOOLEAN', 'postgresql'), 'FALSE');
  assert.equal(formatSqlDefault('pending', 'VARCHAR(32)', 'mysql'), "'pending'");
  assert.equal(formatSqlDefault("it's\nready", 'VARCHAR(32)', 'postgresql'), "'it''s ready'");
  assert.equal(formatSqlDefault("'already'", 'VARCHAR(32)', 'mysql'), "'already'");
  assert.equal(formatSqlDefault('001', 'VARCHAR(16)', 'mysql'), "'001'");

  const ddl = buildDdl({
    dialect: 'mysql',
    summary: '多行注释测试',
    tables: [{
      id: 't_note',
      name: 't_note',
      comment: "表注释\n第二行'引号",
      status: 'new',
      fields: [
        { name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: false, comment: '主键' },
        { name: 'state', type: 'VARCHAR(16)', nullable: false, default: 'draft', pk: false, autoIncrement: false, unique: false, comment: "第一行\n第二行'值" }
      ],
      indexes: []
    }],
    relations: []
  }, 'mysql');
  assert.ok(ddl.includes("DEFAULT 'draft'"));
  assert.ok(ddl.includes("COMMENT '第一行 第二行''值'"));
  assert.ok(ddl.includes("COMMENT='表注释 第二行''引号'"));
});

test('buildMigrationDdl generates executable MySQL and PostgreSQL incremental migrations', () => {
  const baseline = {
    tables: [
      {
        name: 't_user',
        comment: '用户表',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, autoIncrement: true, comment: '主键' },
          { name: 'nickname', type: 'VARCHAR(50)', pk: false, nullable: true, default: '', comment: '昵称' },
          { name: 'legacy_col', type: 'INT', pk: false, nullable: true, default: '0', comment: '废弃字段' }
        ],
        indexes: [
          { name: 'idx_legacy', columns: ['legacy_col'], unique: false }
        ]
      }
    ]
  };
  const next = {
    dialect: 'mysql',
    summary: '用户扩展与积分表',
    tables: [
      {
        id: 't_user',
        name: 't_user',
        comment: '用户主表',
        status: 'modified',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, autoIncrement: true, default: '', unique: false, comment: '主键' },
          { name: 'nickname', type: 'VARCHAR(100)', pk: false, nullable: false, default: 'guest', unique: false, comment: '用户昵称' },
          { name: 'email', type: 'VARCHAR(128)', pk: false, nullable: false, default: '', unique: true, comment: '邮箱' }
        ],
        indexes: [
          { name: 'idx_nickname', columns: ['nickname'], unique: false }
        ]
      },
      {
        id: 't_points',
        name: 't_points',
        comment: '积分流水',
        status: 'new',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, autoIncrement: true, default: '', unique: false, comment: '主键' },
          { name: 'user_id', type: 'BIGINT', pk: false, nullable: false, default: '', unique: false, comment: '用户ID' }
        ],
        indexes: [{ name: 'idx_points_user', columns: ['user_id'], unique: false }]
      }
    ],
    relations: [
      { id: 'r1', from: { table: 't_points', columns: ['user_id'] }, to: { table: 't_user', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '' }
    ]
  };

  const mysqlMig = buildMigrationDdl(baseline, next, 'mysql', { title: '用户积分' });
  assert.ok(!/FOREIGN\s+KEY/i.test(mysqlMig), 'no physical FK in migration');
  assert.ok(mysqlMig.includes('DROP INDEX `idx_legacy` ON `t_user`;'));
  assert.ok(mysqlMig.includes("ALTER TABLE `t_user` ADD COLUMN `email` VARCHAR(128) NOT NULL COMMENT '邮箱';"));
  assert.ok(mysqlMig.includes("ALTER TABLE `t_user` MODIFY COLUMN `nickname` VARCHAR(100) NOT NULL DEFAULT 'guest' COMMENT '用户昵称';"));
  assert.ok(mysqlMig.includes('ALTER TABLE `t_user` DROP COLUMN `legacy_col`;'));
  assert.ok(mysqlMig.includes('CREATE INDEX `idx_nickname` ON `t_user` (`nickname`);'));
  assert.ok(mysqlMig.includes('CREATE UNIQUE INDEX `uk_t_user_email` ON `t_user` (`email`);'));
  assert.ok(mysqlMig.includes('CREATE TABLE `t_points` ('));
  assert.ok(mysqlMig.indexOf('DROP INDEX `idx_legacy`') < mysqlMig.indexOf('DROP COLUMN `legacy_col`'));

  const pgMig = buildMigrationDdl(baseline, next, 'postgresql', { title: '用户积分' });
  assert.ok(!/FOREIGN\s+KEY/i.test(pgMig));
  assert.ok(pgMig.includes('DROP INDEX IF EXISTS "idx_legacy";'));
  assert.ok(pgMig.includes('ALTER TABLE "t_user" ADD COLUMN "email" VARCHAR(128) NOT NULL;'));
  assert.ok(pgMig.includes('ALTER TABLE "t_user" ALTER COLUMN "nickname" TYPE VARCHAR(100);'));
  assert.ok(pgMig.includes('ALTER TABLE "t_user" ALTER COLUMN "nickname" SET NOT NULL;'));
  assert.ok(pgMig.includes("ALTER TABLE \"t_user\" ALTER COLUMN \"nickname\" SET DEFAULT 'guest';"));
  assert.ok(pgMig.includes('ALTER TABLE "t_user" DROP COLUMN "legacy_col";'));
  assert.ok(pgMig.includes('CREATE INDEX "idx_nickname" ON "t_user" ("nickname");'));
  assert.ok(pgMig.includes('CREATE UNIQUE INDEX "uk_t_user_email" ON "t_user" ("email");'));
  assert.ok(pgMig.includes('CREATE TABLE "t_points" ('));

  const sameMig = buildMigrationDdl(next, next, 'mysql');
  assert.ok(sameMig.includes('-- 无结构变更'));
});

test('flywayMigrationName produces valid Flyway versioned filenames', () => {
  const dt = new Date(2026, 4, 9, 8, 5, 3);
  assert.equal(flywayMigrationName('add coupon table!', dt), 'V20260509080503__add_coupon_table.sql');
  assert.equal(flywayMigrationName('addOrderCoupon', dt), 'V20260509080503__add_order_coupon.sql');
  assert.equal(flywayMigrationName('新增优惠券表', dt), 'V20260509080503__migration.sql');
  assert.match(flywayMigrationName('init_schema'), /^V\d{14}__init_schema\.sql$/);
});

test('lintDbDesign enforces all 8 static rules with expected severities', () => {
  const badPgContract = {
    dialect: 'postgresql',
    tables: [
      {
        id: 'UserOrder',
        name: 'UserOrder', // 6. naming-convention (table)
        comment: '', // 7. missing-comment (table)
        fields: [
          // 2. table-primary-key (no pk: true)
          { name: 'orderId', type: 'BIGINT AUTO_INCREMENT', nullable: false, default: '', pk: false, unique: false, comment: '' }, // 6, 7, 8
          { name: 'user_id', type: 'BIGINT', nullable: false, default: '', pk: false, unique: false, comment: '用户', foreignKey: 't_user.id' }, // 1. no-physical-fk
          { name: 'created_at', type: 'DATETIME', nullable: false, default: '', pk: false, unique: false, comment: '创建时间' }, // 8. dialect-type-compat
          { name: 'flag', type: 'TINYINT', nullable: false, default: '0', pk: false, unique: false, comment: '标记' } // 8. dialect-type-compat
        ],
        indexes: [
          { name: 'idx_bad', columns: ['nonexistent_col'], unique: false }, // 3. dangling-index-column
          { name: 'idx_wrong_order', columns: ['flag', 'user_id'], unique: false } // user_id is NOT leading col
        ]
      },
      {
        id: 't_user',
        name: 't_user',
        comment: '用户表',
        fields: [
          { name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, unique: false, comment: '主键' }
        ],
        indexes: []
      }
    ],
    relations: [
      // 5. missing-ref-index (user_id is second col in idx_wrong_order, not leading)
      { id: 'r_valid', from: { table: 'UserOrder', columns: ['user_id'] }, to: { table: 't_user', columns: ['id'] }, kind: 'direct' },
      // 4. dangling-relation-ref (missing table & missing column)
      { id: 'r_dangling', from: { table: 'UserOrder', columns: ['ghost_col'] }, to: { table: 't_missing', columns: ['id'] }, kind: 'direct' }
    ]
  };

  const findings = lintDbDesign(badPgContract);
  const byRule = rule => findings.filter(f => f.rule === rule);

  assert.ok(byRule('no-physical-fk').some(f => f.severity === 'error' && f.field === 'user_id'));
  assert.ok(byRule('table-primary-key').some(f => f.severity === 'error' && f.tableId === 'UserOrder'));
  assert.ok(byRule('dangling-index-column').some(f => f.severity === 'error' && f.field === 'nonexistent_col'));
  assert.ok(byRule('dangling-relation-ref').some(f => f.severity === 'error' && f.field === 'ghost_col'));
  assert.ok(byRule('dangling-relation-ref').some(f => f.severity === 'error' && f.tableId === 't_missing'));
  assert.ok(byRule('missing-ref-index').some(f => f.severity === 'warning' && f.tableId === 'UserOrder' && f.field === 'user_id'));
  assert.ok(byRule('naming-convention').some(f => f.severity === 'warning' && f.tableId === 'UserOrder' && !f.field));
  assert.ok(byRule('naming-convention').some(f => f.severity === 'warning' && f.field === 'orderId'));
  assert.ok(byRule('missing-comment').some(f => f.severity === 'info' && f.tableId === 'UserOrder' && !f.field));
  assert.ok(byRule('missing-comment').some(f => f.severity === 'info' && f.field === 'orderId'));
  assert.ok(byRule('dialect-type-compat').some(f => f.severity === 'warning' && f.field === 'orderId'));
  assert.ok(byRule('dialect-type-compat').some(f => f.severity === 'warning' && f.field === 'created_at'));
  assert.ok(byRule('dialect-type-compat').some(f => f.severity === 'warning' && f.field === 'flag'));

  // MySQL dialect compat checks SERIAL / JSONB
  const badMysql = {
    dialect: 'mysql',
    tables: [{
      id: 't_log',
      name: 't_log',
      comment: '日志表',
      fields: [
        { name: 'id', type: 'BIGSERIAL', pk: true, nullable: false, comment: '主键' },
        { name: 'meta', type: 'JSONB', pk: false, nullable: true, comment: '元数据' }
      ],
      indexes: []
    }],
    relations: []
  };
  const mysqlFindings = lintDbDesign(badMysql);
  assert.equal(mysqlFindings.filter(f => f.rule === 'dialect-type-compat').length, 2);

  // Clean contract passes with zero findings
  const clean = {
    dialect: 'mysql',
    tables: [
      {
        id: 't_parent',
        name: 't_parent',
        comment: '父表',
        fields: [{ name: 'id', type: 'BIGINT', pk: true, nullable: false, comment: '主键' }],
        indexes: []
      },
      {
        id: 't_child',
        name: 't_child',
        comment: '子表',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, comment: '主键' },
          { name: 'parent_id', type: 'BIGINT', pk: false, nullable: false, comment: '父表ID（逻辑关联，不建物理外键）' }
        ],
        indexes: [{ name: 'idx_parent_id', columns: ['parent_id', 'id'], unique: false }]
      }
    ],
    relations: [
      { id: 'r1', from: { table: 't_child', columns: ['parent_id'] }, to: { table: 't_parent', columns: ['id'] }, kind: 'direct' }
    ]
  };
  assert.deepEqual(lintDbDesign(clean), []);
});

test('quoteIdent escapes backticks, double quotes, newlines, and NUL bytes in buildDdl and buildMigrationDdl', () => {
  assert.equal(quoteIdent('a`b\nc\rd\0', false), '`a``bcd`');
  assert.equal(quoteIdent('a"b\nc\rd\0', true), '"a""bcd"');

  const weird = {
    dialect: 'mysql',
    summary: '标识符转义',
    tables: [{
      id: 't1',
      name: 't`evil\n"name',
      comment: '测试表',
      status: 'new',
      fields: [
        { name: 'id', type: 'BIGINT', pk: true, nullable: false, autoIncrement: true, default: '', unique: false, comment: '主键' },
        { name: 'col`a"b\r\n', type: 'VARCHAR(32)', pk: false, nullable: false, default: '', unique: false, comment: '字段' }
      ],
      indexes: [{ name: 'idx`1"\n', columns: ['col`a"b\r\n'], unique: false }]
    }],
    relations: []
  };

  const mysqlDdl = buildDdl(weird, 'mysql');
  assert.ok(mysqlDdl.includes('CREATE TABLE `t``evil"name` ('));
  assert.ok(mysqlDdl.includes('  `col``a"b` VARCHAR(32) NOT NULL'));
  assert.ok(mysqlDdl.includes('KEY `idx``1"` (`col``a"b`)'));
  assert.ok(!mysqlDdl.includes('t`evil\n'));

  const pgDdl = buildDdl(weird, 'postgresql');
  assert.ok(pgDdl.includes('CREATE TABLE "t`evil""name" ('));
  assert.ok(pgDdl.includes('  "col`a""b" VARCHAR(32) NOT NULL'));
  assert.ok(pgDdl.includes('CREATE INDEX "idx`1""" ON "t`evil""name" ("col`a""b");'));

  const base = {
    tables: [{
      name: 't`evil\n"name',
      comment: '旧注释',
      fields: [{ name: 'id', type: 'BIGINT', pk: true, nullable: false, autoIncrement: true, comment: '主键' }],
      indexes: []
    }]
  };
  const mysqlMig = buildMigrationDdl(base, weird, 'mysql');
  assert.ok(mysqlMig.includes('ALTER TABLE `t``evil"name` ADD COLUMN `col``a"b` VARCHAR(32) NOT NULL'));
  assert.ok(mysqlMig.includes('CREATE INDEX `idx``1"` ON `t``evil"name` (`col``a"b`);'));

  const pgMig = buildMigrationDdl(base, weird, 'postgresql');
  assert.ok(pgMig.includes('ALTER TABLE "t`evil""name" ADD COLUMN "col`a""b" VARCHAR(32) NOT NULL;'));
  assert.ok(pgMig.includes('CREATE INDEX "idx`1""" ON "t`evil""name" ("col`a""b");'));
});

test('dialect-aware sqlQuote escapes backslashes in MySQL while preserving single backslashes in PostgreSQL', () => {
  assert.equal(sqlQuote('C:\\logs\\', 'mysql'), 'C:\\\\logs\\\\');
  assert.equal(sqlQuote('C:\\logs\\', 'postgresql'), 'C:\\logs\\');
  assert.equal(sqlQuote("C:\\it's\\dir\\", 'mysql'), "C:\\\\it''s\\\\dir\\\\");
  assert.equal(sqlQuote("C:\\it's\\dir\\", 'postgresql'), "C:\\it''s\\dir\\");

  assert.equal(formatSqlDefault('C:\\logs\\', 'VARCHAR(255)', 'mysql'), "'C:\\\\logs\\\\'");
  assert.equal(formatSqlDefault('C:\\logs\\', 'VARCHAR(255)', 'postgresql'), "'C:\\logs\\'");
  assert.equal(formatSqlDefault("'C:\\logs\\'", 'VARCHAR(255)', 'mysql'), "'C:\\\\logs\\\\'");
  assert.equal(formatSqlDefault("'C:\\logs\\'", 'VARCHAR(255)', 'postgresql'), "'C:\\logs\\'");

  const contract = {
    dialect: 'mysql',
    summary: '反斜杠路径',
    tables: [{
      id: 't_cfg',
      name: 't_cfg',
      comment: '路径 C:\\logs\\',
      status: 'new',
      fields: [
        { name: 'id', type: 'BIGINT', pk: true, nullable: false, autoIncrement: true, default: '', unique: false, comment: '主键' },
        { name: 'log_dir', type: 'VARCHAR(255)', pk: false, nullable: false, default: 'C:\\logs\\', unique: false, comment: '目录 C:\\logs\\' }
      ],
      indexes: []
    }],
    relations: []
  };

  const mysqlDdl = buildDdl(contract, 'mysql');
  assert.ok(mysqlDdl.includes("DEFAULT 'C:\\\\logs\\\\' COMMENT '目录 C:\\\\logs\\\\'"));
  assert.ok(mysqlDdl.includes("COMMENT='路径 C:\\\\logs\\\\';"));

  const pgDdl = buildDdl(contract, 'postgresql');
  assert.ok(pgDdl.includes("DEFAULT 'C:\\logs\\'"));
  assert.ok(pgDdl.includes("COMMENT ON TABLE \"t_cfg\" IS '路径 C:\\logs\\';"));
  assert.ok(pgDdl.includes("COMMENT ON COLUMN \"t_cfg\".\"log_dir\" IS '目录 C:\\logs\\';"));
});

test('formatSqlDefault rejects SQL injection payloads, quotes parenthesized strings on VARCHAR, and allows allowlisted defaults', () => {
  // SQL injection payloads must NEVER be emitted unquoted
  assert.equal(formatSqlDefault('foo() REFERENCES users(id)', 'BIGINT', 'mysql'), "'foo() REFERENCES users(id)'");
  assert.equal(formatSqlDefault('(0) NOT NULL, x INT', 'INT', 'mysql'), "'(0) NOT NULL, x INT'");
  assert.equal(formatSqlDefault('(0) NOT NULL, x VARCHAR(1)', 'INT', 'mysql'), "'(0) NOT NULL, x VARCHAR(1)'");
  assert.equal(formatSqlDefault('NOW(); DROP TABLE users', 'DATETIME', 'mysql'), "'NOW(); DROP TABLE users'");
  assert.equal(formatSqlDefault('NOW() -- comment', 'DATETIME', 'postgresql'), "'NOW() -- comment'");
  assert.equal(formatSqlDefault('NOW() /* evil */', 'DATETIME', 'postgresql'), "'NOW() /* evil */'");
  assert.equal(formatSqlDefault("'x'::int REFERENCES users(id)", 'INT', 'postgresql'), "'''x''::int REFERENCES users(id)'");
  assert.equal(formatSqlDefault('((0)', 'INT', 'mysql'), "'((0)'");

  // Parenthesized text on string columns must be quoted
  assert.equal(formatSqlDefault('(默认)', 'VARCHAR(64)', 'mysql'), "'(默认)'");
  assert.equal(formatSqlDefault('(无)', 'TEXT', 'postgresql'), "'(无)'");
  assert.equal(formatSqlDefault('(0)', 'CHAR(8)', 'mysql'), "'(0)'");

  // Allowlisted safe SQL expressions & strict PG casts
  assert.equal(formatSqlDefault('GEN_RANDOM_UUID()', 'UUID', 'postgresql'), 'GEN_RANDOM_UUID()');
  assert.equal(formatSqlDefault('UUID_GENERATE_V4()', 'UUID', 'postgresql'), 'UUID_GENERATE_V4()');
  assert.equal(formatSqlDefault('UUID()', 'CHAR(36)', 'mysql'), 'UUID()');
  assert.equal(formatSqlDefault('CURRENT_TIMESTAMP(3)', 'DATETIME(3)', 'mysql'), 'CURRENT_TIMESTAMP(3)');
  assert.equal(formatSqlDefault('CURRENT_TIMESTAMP()', 'TIMESTAMP', 'postgresql'), 'CURRENT_TIMESTAMP()');
  assert.equal(formatSqlDefault('UNIX_TIMESTAMP()', 'BIGINT', 'mysql'), 'UNIX_TIMESTAMP()');
  assert.equal(formatSqlDefault('SYS_GUID()', 'VARCHAR(32)', 'mysql'), 'SYS_GUID()');
  assert.equal(formatSqlDefault("NEXTVAL('sys_user_id_seq'::regclass)", 'BIGINT', 'postgresql'), "NEXTVAL('sys_user_id_seq'::regclass)");
  assert.equal(formatSqlDefault("NEXT_VAL('order_seq')", 'BIGINT', 'mysql'), "NEXT_VAL('order_seq')");
  assert.equal(formatSqlDefault("'{}'::jsonb", 'JSONB', 'postgresql'), "'{}'::jsonb");
  assert.equal(formatSqlDefault('ARRAY[]::text[]', 'TEXT[]', 'postgresql'), 'ARRAY[]::text[]');
  assert.equal(formatSqlDefault('0::int', 'INTEGER', 'postgresql'), '0::int');
  assert.equal(formatSqlDefault('(0)', 'INT', 'mysql'), '(0)');
});

test('sanitizeSqlType blocks hostile SQL clauses while preserving valid SQL types', () => {
  // Valid types across MySQL & PostgreSQL
  for (const valid of [
    'VARCHAR(64)',
    'DECIMAL(10,2)',
    'BIGINT UNSIGNED',
    "ENUM('a','b')",
    'TIMESTAMP WITH TIME ZONE',
    'INT[]',
    'JSONB',
    'DOUBLE PRECISION',
    'CHARACTER VARYING(128)'
  ]) {
    assert.equal(sanitizeSqlType(valid, 'mysql'), valid);
    assert.equal(sanitizeSqlType(valid, 'postgresql'), valid);
  }

  // Hostile payloads fall back safely
  for (const hostile of [
    'BIGINT REFERENCES users(id)',
    'BIGINT FOREIGN KEY (id) REFERENCES users(id)',
    'VARCHAR(64); DROP TABLE users; --',
    'INT /* injected */',
    'INT -- comment',
    'INT DELETE FROM users',
    'INT INSERT INTO users VALUES (1)',
    'INT UPDATE users SET a=1',
    'INT, injected_col TEXT',
    'VARCHAR(64'
  ]) {
    assert.equal(sanitizeSqlType(hostile, 'mysql'), 'VARCHAR(255)', `mysql blocks: ${hostile}`);
    assert.equal(sanitizeSqlType(hostile, 'postgresql'), 'TEXT', `pg blocks: ${hostile}`);
  }

  // End-to-end buildDdl never emits injected clauses from f.type
  const evilContract = {
    dialect: 'mysql',
    summary: '恶意类型测试',
    tables: [{
      id: 't_x',
      name: 't_x',
      comment: '测试',
      status: 'new',
      fields: [
        { name: 'id', type: 'BIGINT', pk: true, nullable: false, autoIncrement: true, default: '', unique: false, comment: '主键' },
        { name: 'uid', type: 'BIGINT REFERENCES sys_user(id); DROP TABLE sys_user', pk: false, nullable: false, default: '', unique: false, comment: '用户' }
      ],
      indexes: []
    }],
    relations: []
  };
  const ddlMy = buildDdl(evilContract, 'mysql');
  assert.ok(ddlMy.includes('`uid` VARCHAR(255) NOT NULL'));
  assert.ok(!/REFERENCES|DROP\s+TABLE/i.test(ddlMy));

  const ddlPg = buildDdl(evilContract, 'postgresql');
  assert.ok(ddlPg.includes('"uid" TEXT NOT NULL'));
  assert.ok(!/REFERENCES|DROP\s+TABLE/i.test(ddlPg));
});

test('buildMigrationDdl handles PG unique constraints, undefined baseline attrs, single-PK ADD COLUMN, and clearing table comments', () => {
  const baseline = {
    tables: [{
      name: 't_account',
      comment: '原账户表',
      fields: [
        { name: 'username', type: 'VARCHAR(64)', pk: false, nullable: false, unique: true }, // default, comment, autoIncrement all undefined
        { name: 'code', type: 'VARCHAR(32)', pk: false, nullable: false, unique: false }, // default undefined -> stays empty, must NOT emit DROP DEFAULT
        { name: 'seq_no', type: 'BIGINT', pk: false, nullable: false } // autoIncrement undefined -> becomes true in MySQL
      ],
      indexes: [
        { name: 'uk_username', columns: ['username'], unique: true },
        { name: 'uk_code_old', columns: ['code'], unique: true },
        { name: 'idx_code', columns: ['code'], unique: false }
      ]
    }]
  };

  const next = {
    dialect: 'postgresql',
    summary: '迁移边界验证',
    tables: [{
      id: 't_account',
      name: 't_account',
      comment: '', // cleared from '原账户表'
      status: 'modified',
      fields: [
        { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
        { name: 'username', type: 'VARCHAR(64)', pk: false, autoIncrement: false, nullable: false, default: 'anon', unique: false, comment: '登录名' },
        { name: 'code', type: 'VARCHAR(32)', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '' },
        { name: 'seq_no', type: 'BIGINT', pk: false, autoIncrement: true, nullable: false, default: '', unique: false, comment: '' }
      ],
      indexes: [
        { name: 'uk_username', columns: ['username', 'code'], unique: true } // modified unique index
      ]
    }],
    relations: []
  };

  const pgMig = buildMigrationDdl(baseline, next, 'postgresql');
  // Dropped and modified unique constraints emit BOTH DROP CONSTRAINT IF EXISTS and DROP INDEX IF EXISTS
  assert.ok(pgMig.includes('ALTER TABLE "t_account" DROP CONSTRAINT IF EXISTS "uk_username";'));
  assert.ok(pgMig.includes('DROP INDEX IF EXISTS "uk_username";'));
  assert.ok(pgMig.includes('ALTER TABLE "t_account" DROP CONSTRAINT IF EXISTS "uk_code_old";'));
  assert.ok(pgMig.includes('DROP INDEX IF EXISTS "uk_code_old";'));
  // Non-unique index emits only DROP INDEX IF EXISTS (not DROP CONSTRAINT)
  assert.ok(pgMig.includes('DROP INDEX IF EXISTS "idx_code";'));
  assert.ok(!pgMig.includes('DROP CONSTRAINT IF EXISTS "idx_code"'));
  // Single PK ADD COLUMN includes PRIMARY KEY
  assert.ok(pgMig.includes('ALTER TABLE "t_account" ADD COLUMN "id" BIGSERIAL PRIMARY KEY;'));
  // Undefined baseline default/comment -> emits SET DEFAULT and COMMENT ON COLUMN when explicitly set
  assert.ok(pgMig.includes("ALTER TABLE \"t_account\" ALTER COLUMN \"username\" SET DEFAULT 'anon';"));
  assert.ok(pgMig.includes("COMMENT ON COLUMN \"t_account\".\"username\" IS '登录名';"));
  // Undefined baseline default + empty next default -> must NOT emit DROP DEFAULT
  assert.ok(!pgMig.includes('ALTER COLUMN "code" DROP DEFAULT'));
  // Clearing table comment emits empty COMMENT ON TABLE
  assert.ok(pgMig.includes("COMMENT ON TABLE \"t_account\" IS '';"));

  const mysqlMig = buildMigrationDdl(baseline, next, 'mysql');
  assert.ok(mysqlMig.includes('ALTER TABLE `t_account` ADD COLUMN `id` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT \'主键\';'));
  assert.ok(mysqlMig.includes("ALTER TABLE `t_account` MODIFY COLUMN `username` VARCHAR(64) NOT NULL DEFAULT 'anon' COMMENT '登录名';"));
  assert.ok(mysqlMig.includes('ALTER TABLE `t_account` MODIFY COLUMN `seq_no` BIGINT NOT NULL AUTO_INCREMENT;'));
  assert.ok(mysqlMig.includes("ALTER TABLE `t_account` COMMENT = '';"));
});

test('highlightDdl preserves HTML entities like &#39; without numeric corruption and escapes XSS payloads', () => {
  const sql = [
    "-- don't break <script>alert(1)</script>",
    "CREATE TABLE `t_1` (`key` VARCHAR(64) DEFAULT 'it''s <img onerror=alert(1)>' COMMENT 'C:\\\\logs\\\\');",
    "unclosed ' <script>alert(2)</script> 42"
  ].join('\n');
  const html = highlightDdl(sql);

  assert.ok(!html.includes('<script>'), 'script tags are escaped');
  assert.ok(!html.includes('<img'), 'img tags are escaped');
  assert.ok(!html.includes('&#<span class="num">39</span>;'), '&#39; entity is never corrupted by number highlighting');
  assert.ok(html.includes('&#39;'), 'single quotes remain valid &#39; entities');
  assert.ok(html.includes('&lt;script&gt;alert(<span class="num">2</span>)&lt;/script&gt;'));
  assert.ok(html.includes('<span class="num">42</span>'));
  assert.ok(html.includes('`key` <span class="ty">VARCHAR</span>(<span class="num">64</span>)'), 'quoted identifiers are not highlighted as keywords');
});

test('lintDbDesign flags physicalFk: true on relations', () => {
  const contract = {
    dialect: 'mysql',
    tables: [
      { id: 't_a', name: 't_a', comment: 'A表', fields: [{ name: 'id', type: 'BIGINT', pk: true, nullable: false, comment: '主键' }], indexes: [] },
      {
        id: 't_b', name: 't_b', comment: 'B表',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, comment: '主键' },
          { name: 'a_id', type: 'BIGINT', pk: false, nullable: false, comment: 'A的ID' }
        ],
        indexes: [{ name: 'idx_a_id', columns: ['a_id'], unique: false }]
      }
    ],
    relations: [
      { id: 'r_fk', from: { table: 't_b', columns: ['a_id'] }, to: { table: 't_a', columns: ['id'] }, kind: 'direct', physicalFk: true }
    ]
  };
  const findings = lintDbDesign(contract);
  assert.ok(findings.some(f => f.rule === 'no-physical-fk' && f.severity === 'error' && f.tableId === 't_b'));
});

test('scoreDbDesign penalizes dangling relation columns with expected.relations and ignores FK words inside SQL string comments', () => {
  const baseCase = GOLDEN_CASES.find(c => c.id === 'vue-spring-db-audit-log');

  // 1. Dangling relation column must penalize relationF1 even when expected.relations is configured
  const danglingOut = structuredClone(baseCase.sampleOutput);
  danglingOut.relations[1].from.columns = ['nonexistent_operator_id'];
  const danglingScore = scoreDbDesign(danglingOut, baseCase.expected);
  assert.ok(danglingScore.breakdown.relationF1 < 1, 'dangling column reduces relationF1');
  assert.ok(danglingScore.details.some(d => d.includes('引用了不存在或空列')));

  // 2. r.physical === true must fail the zero-FK gate
  const physicalRelOut = structuredClone(baseCase.sampleOutput);
  physicalRelOut.relations[0].physical = true;
  const physicalScore = scoreDbDesign(physicalRelOut, baseCase.expected);
  assert.equal(physicalScore.pass, false);
  assert.equal(physicalScore.breakdown.zeroFkOk, false);

  // 3. Comments mentioning "FOREIGN KEY" or "REFERENCES sys_user(id)" must NOT false-positive
  const commentMentionOut = structuredClone(baseCase.sampleOutput);
  commentMentionOut.tables[2].fields[1].comment = '操作人ID（逻辑关联，no FOREIGN KEY, logically REFERENCES sys_user(id)）';
  commentMentionOut.tables[2].comment = '审计表（严禁 FOREIGN KEY）';
  const commentScore = scoreDbDesign(commentMentionOut, baseCase.expected);
  assert.equal(commentScore.breakdown.zeroFkOk, true);
  assert.deepEqual(commentScore.breakdown.fkViolations, []);
  assert.equal(commentScore.pass, true);
});

test('evals createDefaultLiveEvaluator checks CLI health and validates dbDesign contracts', async () => {
  const unhealthyProvider = createMockProvider([], {
    health: { ok: false, error: 'spawn pi ENOENT' },
  });
  const failingEval = createDefaultLiveEvaluator({ provider: unhealthyProvider });
  const failReport = await runEvalSuite({
    mode: 'live',
    cases: [GOLDEN_CASES[0]],
    evaluator: failingEval,
  });
  assert.equal(failReport.failed, 1);
  assert.match(failReport.results[0].details[0], /Pi CLI is unavailable/i);
  assert.match(failReport.results[0].details[0], /--offline/);

  const dbCase = GOLDEN_CASES.find(c => c.id === 'vue-spring-db-audit-log');
  let capturedSpec = null;
  const healthyProvider = createMockProvider(
    (spec) => {
      capturedSpec = spec;
      return { structuredOutput: dbCase.sampleOutput };
    },
    { health: { ok: true, version: '2.0.0' } }
  );
  const liveEval = createDefaultLiveEvaluator({ provider: healthyProvider });
  const okReport = await runEvalSuite({
    mode: 'live',
    cases: [dbCase],
    evaluator: liveEval,
  });
  assert.equal(okReport.failed, 0);
  assert.equal(okReport.passed, 1);
  assert.ok(capturedSpec?.cwd?.endsWith('vue-spring-demo'));
  assert.ok(capturedSpec?.userPrompt?.includes('sys_user'));
});

test('resolveOpenQuestionItems merges legacy strings with structured options and builds adjust prompt', () => {
  const items = resolveOpenQuestionItems({
    openQuestions: ['是否保留软删除', 'dept_id 是否允许为空', '请说明部门编码规则'],
    openQuestionOptions: [
      {
        question: 'dept_id 是否允许为空',
        why: '影响历史数据迁移',
        options: [
          { label: '短期允许为空', desc: '兼容存量用户', recommended: true },
          { label: '立即 NOT NULL', desc: '需先回填默认部门', suggested: true },
        ],
      },
    ],
  });
  assert.equal(items.length, 3);
  assert.equal(items[0].question, '是否保留软删除');
  assert.equal(items[0].derived, true);
  assert.deepEqual(items[0].options.map(o => o.label), ['保留软删除', '不保留软删除']);
  assert.equal(items[0].options.some(o => o.suggested), false);
  assert.equal(items[1].why, '影响历史数据迁移');
  assert.equal(items[1].derived, undefined);
  assert.equal(items[1].options[0].suggested, true);
  assert.equal(items[1].options[1].suggested, false);
  assert.deepEqual(items[2], { question: '请说明部门编码规则', why: '', options: [] });

  const prompt = buildOpenQuestionsAdjustPrompt([
    { question: '是否保留软删除', answer: '保留 deleted_at' },
    { question: '忽略空答案', answer: '   ' },
    { question: 'dept_id 是否允许为空', answer: '短期允许为空' },
  ]);
  assert.ok(prompt.includes('1. 是否保留软删除 → 保留 deleted_at'));
  assert.ok(prompt.includes('2. dept_id 是否允许为空 → 短期允许为空'));
  assert.ok(!prompt.includes('忽略空答案'));
  assert.ok(!prompt.includes('\n'), 'adjust prompt stays single-line for input compatibility');
});

test('deriveOpenQuestionOptions extracts crisp A/B buttons from legacy Chinese questions without fabricating suggested', () => {
  const q1 = deriveOpenQuestionOptions('种子用户（data.sql 中的 12 个用户）是否需要归属某个默认部门（如新增种子部门「总部」并回填 dept_id），还是保持 dept_id 为 NULL？');
  assert.deepEqual(q1, [
    { label: '归属某个默认部门', desc: '如新增种子部门「总部」并回填 dept_id', suggested: false },
    { label: '保持 dept_id 为 NULL', desc: '', suggested: false },
  ]);

  const q2 = deriveOpenQuestionOptions('同一上级部门下部门名称唯一（建议规则）是否需要数据库层用 (parent_id, dept_name) 唯一索引兜底（MySQL 中 parent_id 为 NULL 时唯一索引不生效，实际仍需应用层校验），还是完全交给应用层？');
  assert.deepEqual(q2, [
    { label: '数据库层用 (parent_id, dept_name) 唯一索引兜底', desc: 'MySQL 中 parent_id 为 NULL 时唯一索引不生效，实际仍需应用层校验', suggested: false },
    { label: '完全交给应用层', desc: '', suggested: false },
  ]);

  const q3 = deriveOpenQuestionOptions('迁移完成后是否将 sys_user.dept_id 收紧为 NOT NULL（MySQL 需先回填历史数据），还是长期保持可空？');
  assert.deepEqual(q3, [
    { label: '将 sys_user.dept_id 收紧为 NOT NULL', desc: 'MySQL 需先回填历史数据', suggested: false },
    { label: '长期保持可空', desc: '', suggested: false },
  ]);

  const q4 = deriveOpenQuestionOptions('部门表是否需要内置不可删除的根/内置部门（类似 sys_role 的内置 admin 保护规则）？');
  assert.deepEqual(q4, [
    { label: '需要', desc: '内置不可删除的根/内置部门（类似 sys_role 的内置 admin 保护规则）', suggested: false },
    { label: '不需要', desc: '暂不增加该项', suggested: false },
  ]);

  assert.deepEqual(deriveOpenQuestionOptions('退款是否单独建表？').map(o => o.label), ['单独建表', '不单独建表']);
  assert.deepEqual(deriveOpenQuestionOptions('请补充编码规则'), []);
});

test('normalizeOpenQuestionDrafts prunes resolved questions, matches reordered labels, and drops empty entries', () => {
  const items = [
    {
      question: 'dept_id 是否允许为空',
      why: '',
      options: [
        { label: '立即 NOT NULL', desc: '', suggested: false },
        { label: '短期允许为空', desc: '', suggested: true },
      ],
    },
    {
      question: '编码规则',
      why: '',
      options: [],
    },
  ];
  const normalized = normalizeOpenQuestionDrafts({
    'dept_id 是否允许为空': { optionIndex: 0, optionLabel: '短期允许为空', custom: '' },
    '编码规则': { optionIndex: 99, optionLabel: '', custom: '按部门层级自增' },
    '已解决的问题': { optionIndex: 0, optionLabel: '任意', custom: '' },
  }, items);
  assert.deepEqual(normalized, {
    'dept_id 是否允许为空': { optionIndex: 1, optionLabel: '短期允许为空', custom: '' },
    '编码规则': { optionIndex: null, optionLabel: '', custom: '按部门层级自增' },
  });
  assert.deepEqual(normalizeOpenQuestionDrafts({
    '编码规则': { optionIndex: null, optionLabel: '', custom: '   ' },
  }, items), {});
});
