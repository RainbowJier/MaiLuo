import test from 'node:test';
import assert from 'node:assert/strict';
import {
  relationsOf, neighborsOf, refFieldSet, dbDesignStats, topoOrderTables, buildDdl, diffDbDesign, diffCount, changeMark,
  buildDesignMarkdown, highlightDdl, nodeRows, autoHeight, sizeLimits, autoLayoutDbDesign, makeField, makeTable, nextId
} from '../src/db-design.js';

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
  const t = makeTable({ id: 't_1' }, ['t_1', 't_2']);
  assert.equal(t.id, 't_1_1', 'duplicate ids get a suffix');
  assert.equal(makeTable({ name: 't_refund' }).id, 't_refund', 'id defaults to the table name');
  assert.equal(t.fields[0].pk, true);
  assert.equal(t.status, 'new');
});
