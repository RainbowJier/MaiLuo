/**
 * 数据库表设计（v1.2 阶段 `dbDesign`）的纯函数工具：
 * 关系推导、统计、DDL / Markdown 生成、变更摘要、ER 节点尺寸与自动布局。
 *
 * 契约形状（由 electron/main/analyzer.mjs 的 normalizeDbDesign 保证）：
 *   { dialect, summary, tables: [{ id, name, comment, purpose, status, fields: [{ name, type, nullable, default, pk, autoIncrement, unique, comment }], indexes: [{ name, columns, unique }] }],
 *     relations: [{ id, from: { table, columns }, to: { table, columns }, cardinality, kind: 'direct'|'indirect', onDelete, desc }], openQuestions }
 * from = 持有引用字段的子表，to = 被引用的父表。项目规范：表之间不建物理外键。
 * 本模块不依赖 Vue / Electron，可在 node:test 中直接导入。
 */

export const DB_DIALECTS = [
  { value: 'mysql', label: 'MySQL 8.0' },
  { value: 'postgresql', label: 'PostgreSQL 16' }
];
export const DIALECT_LABEL = Object.fromEntries(DB_DIALECTS.map(d => [d.value, d.label]));
export const DB_STATUS_LABEL = { new: '新增', existing: '现有', modified: '变更' };
export const KIND_LABEL = { direct: '直接关联', indirect: '间接关联' };
export const ON_DELETE_LABEL = { restrict: '限制删除', cascade: '级联删除', set_null: '置空引用', none: '不处理' };
export const DB_EDIT_KEYS = ['comment', 'type', 'nullable', 'default']; // FR-19：允许手动修改的字段属性

/* ER 节点几何常量 */
export const ER = { W: 196, HEAD: 26, ROW: 17, MAX_ROWS: 5, MIN_W: 150, MAX_W: 440, COL_GAP: 96, ROW_GAP: 36 };
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const escapeHtml = s => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const arr = a => (Array.isArray(a) ? a : []);

/* ---------------- 关系推导 ---------------- */

export function tableOf(c, id) {
  return arr(c?.tables).find(t => t.id === id) || null;
}

/** 返回某表的出边（本表引用他表）与入边（被他表引用） */
export function relationsOf(c, tableId) {
  const rs = arr(c?.relations);
  return { outgoing: rs.filter(r => r.from.table === tableId), incoming: rs.filter(r => r.to.table === tableId) };
}

/** 邻居表 id 集合（含出入边，不含自身） */
export function neighborsOf(c, tableId) {
  const set = new Set();
  arr(c?.relations).forEach(r => {
    if (r.from.table === tableId) set.add(r.to.table);
    if (r.to.table === tableId) set.add(r.from.table);
  });
  set.delete(tableId);
  return set;
}

/** FR-17：REF（引用字段）集合由 relations 推导，不在字段上重复存储 */
export function refFieldSet(c, tableId) {
  const set = new Set();
  arr(c?.relations).forEach(r => { if (r.from.table === tableId) arr(r.from.columns).forEach(col => set.add(col)); });
  return set;
}

export function dbDesignStats(c) {
  const tables = arr(c?.tables);
  return {
    tables: tables.length,
    fields: tables.reduce((n, t) => n + arr(t.fields).length, 0),
    relations: arr(c?.relations).length,
    newTables: tables.filter(t => t.status === 'new').length,
    existingTables: tables.filter(t => t.status !== 'new').length
  };
}

/** FR-24：按引用依赖排序（被引用表先建，便于阅读；不建物理外键，顺序无强制约束）；indirect 关联不参与；环路回退原顺序 */
export function topoOrderTables(tables, relations) {
  tables = arr(tables);
  const ids = tables.map(t => t.id);
  const indeg = Object.fromEntries(ids.map(id => [id, 0]));
  const children = Object.fromEntries(ids.map(id => [id, []]));
  arr(relations)
    .filter(r => r.kind === 'direct' && r.from.table !== r.to.table && ids.includes(r.from.table) && ids.includes(r.to.table))
    .forEach(r => { indeg[r.from.table] += 1; children[r.to.table].push(r.from.table); });
  const queue = tables.filter(t => indeg[t.id] === 0).map(t => t.id);
  const out = [];
  const seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    children[id].forEach(ch => { indeg[ch] -= 1; if (indeg[ch] === 0) queue.push(ch); });
  }
  tables.forEach(t => { if (!seen.has(t.id)) out.push(t.id); }); // 环路：剩余按原顺序追加
  return out.map(id => tables.find(t => t.id === id));
}

/* ---------------- DDL / Markdown ---------------- */

const PG_TYPES = { 'BIGINT UNSIGNED': 'BIGINT', TINYINT: 'SMALLINT', DATETIME: 'TIMESTAMP', INT: 'INTEGER', TEXT: 'TEXT' };

/**
 * 生成建表 DDL。dialect: 'mysql' | 'postgresql'；tableId 给定时只生成该表；title 用于文件头注释。
 * 不输出物理外键：引用关系写在字段注释里（「引用 表.字段」）。
 */
export function buildDdl(c, dialect, tableId = null, opts = {}) {
  const tables = arr(c?.tables);
  const ordered = tableId ? tables.filter(t => t.id === tableId) : topoOrderTables(tables, c?.relations);
  const st = dbDesignStats(c);
  const pg = dialect === 'postgresql';
  const q = id => (pg ? `"${id}"` : `\`${id}\``);
  const sq = s => String(s ?? '').replace(/'/g, "''");
  const lines = [];
  lines.push('-- ============================================================');
  lines.push(`-- MaiLuo 库表设计 · ${opts.title || c?.summary || '未命名需求'} · ${DIALECT_LABEL[dialect] || dialect}`);
  lines.push(`-- 共 ${st.tables} 张表 / ${st.fields} 个字段 / ${st.relations} 条关联（DDL 由前端按契约生成，含手动修改）`);
  lines.push('-- 表之间不建物理外键（项目规范）：引用关系标注在字段注释中，一致性由应用层保证');
  lines.push('-- ============================================================');
  lines.push('');
  // 引用字段映射：`表.字段` → `被引用表.字段`，用于字段注释
  const refMap = {};
  arr(c?.relations).filter(r => r.kind !== 'indirect').forEach(r => {
    const toCols = arr(r.to.columns);
    arr(r.from.columns).forEach((col, i) => { refMap[`${r.from.table}.${col}`] = `${r.to.table}.${toCols[i] || toCols.join(', ')}`; });
  });
  const colComment = (f, t) => {
    const base = sq(f.comment);
    const ref = refMap[`${t.id}.${f.name}`];
    return ref ? `${base}（引用 ${ref}）` : base;
  };
  ordered.forEach(t => {
    lines.push('-- ------------------------------------------------------------');
    lines.push(`-- ${t.comment || t.name}${t.status && t.status !== 'existing' ? `（${DB_STATUS_LABEL[t.status] || ''}）` : ''}`);
    lines.push('-- ------------------------------------------------------------');
    const fieldNames = new Set(arr(t.fields).map(f => f.name));
    const indexes = arr(t.indexes).map(ix => ({ ...ix, columns: arr(ix.columns).filter(col => fieldNames.has(col)) })).filter(ix => ix.columns.length);
    if (pg) {
      lines.push(`CREATE TABLE ${q(t.name)} (`);
      arr(t.fields).forEach(f => {
        let type = PG_TYPES[String(f.type).toUpperCase()] || f.type;
        if (f.pk && f.autoIncrement) type = 'BIGSERIAL';
        const parts = [`  ${q(f.name)} ${type}`, f.pk ? 'PRIMARY KEY' : (f.nullable && !f.unique ? 'NULL' : 'NOT NULL')];
        if (f.default != null && f.default !== '') parts.push(`DEFAULT ${f.default}`);
        lines.push(`${parts.join(' ')},`);
      });
      indexes.forEach(ix => { if (!ix.unique) return; lines.push(`  CONSTRAINT ${q(ix.name)} UNIQUE (${ix.columns.map(q).join(', ')}),`); });
      lines[lines.length - 1] = lines[lines.length - 1].replace(/,\s*$/, '');
      lines.push(');');
      lines.push(`COMMENT ON TABLE ${q(t.name)} IS '${sq(t.comment)}';`);
      arr(t.fields).forEach(f => { const cm = colComment(f, t); if (cm) lines.push(`COMMENT ON COLUMN ${q(t.name)}.${q(f.name)} IS '${cm}';`); });
      indexes.filter(ix => !ix.unique).forEach(ix => { lines.push(`CREATE INDEX ${q(ix.name)} ON ${q(t.name)} (${ix.columns.map(q).join(', ')});`); });
    } else {
      lines.push(`CREATE TABLE ${q(t.name)} (`);
      arr(t.fields).forEach(f => {
        const parts = [`  ${q(f.name)} ${f.type}`, (f.pk || f.unique) ? 'NOT NULL' : (f.nullable ? 'NULL' : 'NOT NULL')];
        if (f.autoIncrement) parts.push('AUTO_INCREMENT');
        if (f.default != null && f.default !== '') parts.push(`DEFAULT ${f.default}`);
        parts.push(`COMMENT '${colComment(f, t)}'`);
        lines.push(`${parts.join(' ')},`);
      });
      const pks = arr(t.fields).filter(f => f.pk).map(f => q(f.name));
      if (pks.length) lines.push(`  PRIMARY KEY (${pks.join(', ')}),`);
      indexes.forEach(ix => { lines.push(`  ${ix.unique ? 'UNIQUE KEY' : 'KEY'} ${q(ix.name)} (${ix.columns.map(q).join(', ')}),`); });
      lines[lines.length - 1] = lines[lines.length - 1].replace(/,\s*$/, '');
      lines.push(`) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='${sq(t.comment)}';`);
    }
    lines.push('');
  });
  if (!tableId && arr(c?.openQuestions).length) {
    lines.push('-- 待决问题（来自 AI，需在确认前澄清）：');
    c.openQuestions.forEach(qst => lines.push(`-- · ${qst}`));
    lines.push('');
  }
  return lines.join('\n');
}

/** FR-22：两次契约之间的变更摘要（新增 / 删除表，字段增删改，关联增删） */
export function diffDbDesign(prev, next) {
  const out = { addedTables: [], removedTables: [], modifiedTables: [], addedRelations: [], removedRelations: [] };
  if (!prev || !next || !Array.isArray(prev.tables) || !Array.isArray(next.tables)) return out;
  const pt = Object.fromEntries(prev.tables.map(t => [t.id, t]));
  const nt = Object.fromEntries(next.tables.map(t => [t.id, t]));
  Object.keys(nt).filter(id => !pt[id]).forEach(id => out.addedTables.push(id));
  Object.keys(pt).filter(id => !nt[id]).forEach(id => out.removedTables.push(id));
  Object.keys(nt).filter(id => pt[id]).forEach(id => {
    const a = pt[id], b = nt[id];
    const m = { id, addedFields: [], removedFields: [], modifiedFields: [] };
    if (a.comment !== b.comment) m.comment = b.comment;
    const af = Object.fromEntries(arr(a.fields).map(f => [f.name, f]));
    const bf = Object.fromEntries(arr(b.fields).map(f => [f.name, f]));
    Object.keys(bf).filter(n => !af[n]).forEach(n => m.addedFields.push(n));
    Object.keys(af).filter(n => !bf[n]).forEach(n => m.removedFields.push(n));
    Object.keys(bf).filter(n => af[n]).forEach(n => {
      const ch = DB_EDIT_KEYS.filter(k => String(af[n][k]) !== String(bf[n][k]));
      if (ch.length) m.modifiedFields.push({ name: n, changes: ch });
    });
    if (m.addedFields.length || m.removedFields.length || m.modifiedFields.length || m.comment != null) out.modifiedTables.push(m);
  });
  const pr = new Set(arr(prev.relations).map(r => r.id)), nr = new Set(arr(next.relations).map(r => r.id));
  nr.forEach(id => { if (!pr.has(id)) out.addedRelations.push(id); });
  pr.forEach(id => { if (!nr.has(id)) out.removedRelations.push(id); });
  return out;
}

export function diffCount(d) {
  if (!d) return 0;
  return d.addedTables.length + d.removedTables.length
    + d.modifiedTables.reduce((n, m) => n + m.addedFields.length + m.removedFields.length + m.modifiedFields.length + (m.comment != null ? 1 : 0), 0)
    + d.addedRelations.length + d.removedRelations.length;
}

/** 某表（或其某字段）的变更标记：'add' | 'del' | 'mod' | '' */
export function changeMark(diff, tableId, fieldName) {
  if (!diff) return '';
  if (!fieldName) {
    if (diff.addedTables.includes(tableId)) return 'add';
    if (diff.removedTables.includes(tableId)) return 'del';
  }
  const m = diff.modifiedTables.find(x => x.id === tableId);
  if (!m) return '';
  if (!fieldName) return '';
  if (m.addedFields.includes(fieldName)) return 'add';
  if (m.removedFields.includes(fieldName)) return 'del';
  return m.modifiedFields.some(f => f.name === fieldName) ? 'mod' : '';
}

/** FR-25：Markdown 设计文档 */
export function buildDesignMarkdown(c, dialect, title = '') {
  const out = [`# 库表设计 · ${title || c?.summary || '未命名需求'}`, '', `- 方言：${DIALECT_LABEL[dialect] || dialect}`, `- 概要：${c?.summary || ''}`, '', '## 表清单', '', '| 表名 | 注释 | 状态 | 字段数 |', '| --- | --- | --- | --- |'];
  arr(c?.tables).forEach(t => out.push(`| ${t.name} | ${t.comment || ''} | ${DB_STATUS_LABEL[t.status] || ''} | ${arr(t.fields).length} |`));
  arr(c?.tables).forEach(t => {
    out.push('', `## ${t.name} · ${t.comment || ''}`, '', t.purpose ? `> ${t.purpose}` : '', '', '| 字段 | 类型 | 可空 | 默认 | 键 | 注释 |', '| --- | --- | --- | --- | --- | --- |');
    arr(t.fields).forEach(f => {
      const keys = [f.pk && 'PK', f.unique && 'UK', f.autoIncrement && 'AI'].filter(Boolean).join(' ');
      out.push(`| ${f.name} | ${f.type} | ${f.nullable ? '是' : '否'} | ${f.default ?? ''} | ${keys} | ${f.comment || ''} |`);
    });
    const names = new Set(arr(t.fields).map(f => f.name));
    const idx = arr(t.indexes).map(ix => ({ ...ix, columns: arr(ix.columns).filter(col => names.has(col)) })).filter(ix => ix.columns.length);
    if (idx.length) out.push('', `索引：${idx.map(ix => `${ix.name}(${ix.columns.join(', ')})${ix.unique ? ' UNIQUE' : ''}`).join('；')}`);
  });
  out.push('', '## 表关联（不建物理外键，一致性由应用层保证）', '', '| 子表.字段 | 父表.字段 | 基数 | 关联方式 | 删除策略（应用层） | 说明 |', '| --- | --- | --- | --- | --- | --- |');
  arr(c?.relations).forEach(r => out.push(`| ${arr(r.from.columns).length ? `${r.from.table}.${r.from.columns.join(', ')}` : `${r.from.table}（无引用字段）`} | ${arr(r.to.columns).length ? `${r.to.table}.${r.to.columns.join(', ')}` : r.to.table} | ${r.cardinality} | ${KIND_LABEL[r.kind] || r.kind} | ${ON_DELETE_LABEL[r.onDelete] || '—'} | ${r.desc || ''} |`));
  if (arr(c?.openQuestions).length) { out.push('', '## 待决问题', ''); c.openQuestions.forEach(q => out.push(`- ${q}`)); }
  return out.join('\n');
}

/** DDL 语法着色（返回 HTML 片段；先转义再着色，字符串 / 注释整体包裹） */
export function highlightDdl(sql) {
  const kw = /\b(CREATE|TABLE|PRIMARY|KEY|UNIQUE|CONSTRAINT|ON|NULL|NOT|DEFAULT|AUTO_INCREMENT|COMMENT|ENGINE|CHARSET|IS|INDEX|BIGSERIAL|SERIAL)\b/g;
  const ty = /\b(BIGINT|UNSIGNED|TINYINT|SMALLINT|INT|INTEGER|DECIMAL|VARCHAR|DATETIME|TIMESTAMP|TEXT|BOOLEAN|JSON)\b/g;
  const code = raw => escapeHtml(raw).replace(kw, '<span class="kw">$1</span>').replace(ty, '<span class="ty">$1</span>').replace(/\b\d+\b/g, '<span class="num">$&</span>');
  return String(sql ?? '').split('\n').map(line => {
    const parts = line.split(/('(?:[^']|'')*'|--.*$)/g).filter(p => p !== '');
    const html = parts.map(p => (p.startsWith("'") ? `<span class="str">${escapeHtml(p)}</span>` : p.startsWith('--') ? `<span class="cm">${escapeHtml(p)}</span>` : code(p))).join('');
    return `<span class="ddl-line">${html || ' '}</span>`;
  }).join('\n');
}

/* ---------------- ER 节点尺寸与自动布局 ---------------- */

/** 节点内展示的字段行（PK / REF / UK 优先），h 给定时按高度动态计算行数；refs 为该表的引用字段集合 */
export function nodeRows(t, h = null, refs = new Set()) {
  const fields = arr(t.fields);
  const keyFirst = f => (f.pk ? 0 : refs.has(f.name) ? 1 : f.unique ? 2 : 3);
  let maxRows = ER.MAX_ROWS;
  if (h != null) {
    const fit = Math.floor((h - ER.HEAD - 6) / ER.ROW);
    maxRows = fields.length > fit ? Math.max(1, fit - 1) : fit;
  }
  const shown = [...fields].sort((a, b) => keyFirst(a) - keyFirst(b)).slice(0, Math.max(0, maxRows));
  return { shown, more: Math.max(0, fields.length - shown.length) };
}

export function autoHeight(t, refs = new Set()) {
  const { shown, more } = nodeRows(t, null, refs);
  return ER.HEAD + shown.length * ER.ROW + (more > 0 ? 14 : 0) + 6;
}

/** 节点尺寸范围：宽度 150~440；高度 1 行 ~ 全部字段行 */
export function sizeLimits(t) {
  const fields = arr(t.fields);
  const minH = ER.HEAD + ER.ROW + 6 + (fields.length > 1 ? ER.ROW : 0);
  const maxH = ER.HEAD + fields.length * ER.ROW + 6;
  return { minW: ER.MIN_W, maxW: ER.MAX_W, minH, maxH };
}

/**
 * 自动布局：按引用深度分层（被引用表在左，子表在右；无关联的表放在最后一层），
 * 同层纵向堆叠。返回 { [tableId]: { x, y } }，坐标为 ER 内容坐标。
 */
export function autoLayoutDbDesign(c, sizes = {}) {
  const tables = arr(c?.tables);
  const ids = tables.map(t => t.id);
  const relations = arr(c?.relations).filter(r => r.kind === 'direct' && r.from.table !== r.to.table && ids.includes(r.from.table) && ids.includes(r.to.table));
  const depth = Object.fromEntries(ids.map(id => [id, 0]));
  // 最长路径分层（Kahn），环路保持 0
  const indeg = Object.fromEntries(ids.map(id => [id, 0]));
  const children = Object.fromEntries(ids.map(id => [id, []]));
  relations.forEach(r => { indeg[r.from.table] += 1; children[r.to.table].push(r.from.table); });
  const queue = tables.filter(t => indeg[t.id] === 0).map(t => t.id);
  const seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    children[id].forEach(ch => {
      depth[ch] = Math.max(depth[ch], depth[id] + 1);
      indeg[ch] -= 1;
      if (indeg[ch] === 0) queue.push(ch);
    });
  }
  const layers = [];
  ids.forEach(id => { (layers[depth[id]] ||= []).push(id); });
  const layerW = layers.map(layer => Math.max(...layer.map(id => sizes[id]?.w || ER.W)));
  const layerX = [];
  layers.forEach((_, li) => { layerX[li] = li === 0 ? 0 : layerX[li - 1] + layerW[li - 1] + ER.COL_GAP; });
  const pos = {};
  layers.forEach((layer, li) => {
    let y = 0;
    layer.forEach(id => {
      const t = tables.find(x => x.id === id);
      const h = sizes[id]?.h || autoHeight(t, refFieldSet(c, id));
      pos[id] = { x: layerX[li], y };
      y += h + ER.ROW_GAP;
    });
  });
  return pos;
}

/* ---------------- 手动编辑的工厂 ---------------- */

export function nextId(prefix, usedIds) {
  let n = 1;
  const used = new Set(usedIds);
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

export function makeField(partial = {}) {
  const pk = !!partial.pk;
  return {
    name: String(partial.name || 'new_field'),
    type: String(partial.type || 'VARCHAR(64)'),
    nullable: partial.nullable == null ? !pk : !!partial.nullable,
    default: partial.default == null ? '' : String(partial.default),
    pk,
    autoIncrement: !!partial.autoIncrement,
    unique: !!partial.unique,
    comment: String(partial.comment || '')
  };
}

export function makeTable(partial = {}, usedIds = []) {
  const used = new Set(usedIds);
  let id = String(partial.id || partial.name || '').trim() || nextId('t_', used);
  if (used.has(id)) id = nextId(`${id}_`, used);
  return {
    id,
    name: String(partial.name || 'new_table'),
    comment: String(partial.comment || '新表'),
    purpose: String(partial.purpose || ''),
    status: partial.status || 'new',
    fields: [makeField({ name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, comment: '主键' })],
    indexes: []
  };
}
