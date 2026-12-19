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
export const FILL_OPEN_QUESTION_OPTIONS_PROMPT = '请保持当前 tables 和 relations 原样不变，仅为现有 openQuestions 中的每个待决问题补充 openQuestionOptions（包含 why 影响说明，以及 2~4 个可点选选项 options，每项含 label、desc 和唯一推荐项 suggested: true）。';
export const DB_EDIT_KEYS = ['comment', 'type', 'nullable', 'default']; // FR-19：允许手动修改的字段属性
export const DB_DIFF_KEYS = [...DB_EDIT_KEYS, 'unique'];
export const DB_FIELD_CHANGE_LABEL = { comment: '注释', type: '类型', nullable: '可空', default: '默认值', unique: '唯一' };
const FIELD_CHANGE_KIND = { added: 'add', add: 'add', new: 'add', modified: 'mod', mod: 'mod', changed: 'mod' };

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

export const PG_TYPES = {
  'BIGINT UNSIGNED': 'BIGINT',
  'INT UNSIGNED': 'BIGINT',
  'INTEGER UNSIGNED': 'BIGINT',
  'SMALLINT UNSIGNED': 'INTEGER',
  'TINYINT UNSIGNED': 'SMALLINT',
  'MEDIUMINT UNSIGNED': 'INTEGER',
  TINYINT: 'SMALLINT',
  SMALLINT: 'SMALLINT',
  MEDIUMINT: 'INTEGER',
  INT: 'INTEGER',
  INTEGER: 'INTEGER',
  BIGINT: 'BIGINT',
  DATETIME: 'TIMESTAMP',
  TIMESTAMP: 'TIMESTAMP',
  JSON: 'JSONB',
  BOOLEAN: 'BOOLEAN',
  BOOL: 'BOOLEAN',
  TEXT: 'TEXT',
  TINYTEXT: 'TEXT',
  MEDIUMTEXT: 'TEXT',
  LONGTEXT: 'TEXT',
  DOUBLE: 'DOUBLE PRECISION',
  FLOAT: 'REAL',
  BLOB: 'BYTEA',
  MEDIUMBLOB: 'BYTEA',
  LONGBLOB: 'BYTEA'
};

const DANGEROUS_SQL_TYPE_RE = /;|--|\/\*|\*\/|\b(?:FOREIGN\s+KEY|REFERENCES|DROP|DELETE|INSERT|UPDATE|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|UNION|SELECT|CONSTRAINT)\b/i;

/** 清洗字段 SQL 类型，防止恶意类型声明注入额外 DDL 子句 */
export function sanitizeSqlType(rawType, dialect = 'mysql') {
  const fallback = dialect === 'postgresql' ? 'TEXT' : 'VARCHAR(255)';
  const cleaned = String(rawType ?? '').replace(/\0/g, '').replace(/\r?\n|\r/g, ' ').trim();
  if (!cleaned) return fallback;
  if (/[;\\]|--|\/\*|\*\//.test(cleaned)) return fallback;

  const allowEnumQuotes = /^(?:ENUM|SET)\s*\(/i.test(cleaned);
  let depth = 0;
  let inQuote = false;
  let unquoted = '';
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuote) {
      if (ch === "'") {
        if (cleaned[i + 1] === "'") { i++; continue; }
        inQuote = false;
      }
      continue;
    }
    if (ch === "'") {
      if (!allowEnumQuotes || depth <= 0) return fallback;
      inQuote = true;
      continue;
    }
    if (ch === '(') {
      depth++;
      unquoted += ch;
    } else if (ch === ')') {
      depth--;
      if (depth < 0) return fallback;
      unquoted += ch;
    } else if (ch === ',' && depth === 0) {
      return fallback;
    } else {
      unquoted += ch;
    }
  }
  if (inQuote || depth !== 0) return fallback;
  if (DANGEROUS_SQL_TYPE_RE.test(unquoted)) return fallback;
  if (!/^[A-Za-z][A-Za-z0-9_(),\s[\]]*$/.test(unquoted)) return fallback;
  return cleaned;
}

/** 按方言安全包裹标识符（去除控制字符并双写定界引号） */
export function quoteIdent(id, pg = false) {
  const isPg = pg === true || pg === 'postgresql';
  const clean = String(id ?? '').replace(/[\r\n\0]/g, '');
  if (isPg) return `"${clean.replace(/"/g, '""')}"`;
  return `\`${clean.replace(/`/g, '``')}\``;
}

/** 将通用/MySQL 字段类型映射为 PostgreSQL 类型 */
export function mapPgType(rawType) {
  const raw = sanitizeSqlType(rawType, 'postgresql');
  const norm = raw.replace(/\s+/g, ' ').toUpperCase();
  if (PG_TYPES[norm]) return PG_TYPES[norm];
  if (/^BIGINT\s*\(\d+\)(?:\s+UNSIGNED)?$/.test(norm)) return 'BIGINT';
  if (/^(?:INT|INTEGER)\s*\(\d+\)\s+UNSIGNED$/.test(norm)) return 'BIGINT';
  if (/^(?:INT|INTEGER)\s*\(\d+\)$/.test(norm)) return 'INTEGER';
  if (/^SMALLINT\s*\(\d+\)\s+UNSIGNED$/.test(norm)) return 'INTEGER';
  if (/^SMALLINT\s*\(\d+\)$/.test(norm)) return 'SMALLINT';
  if (/^TINYINT\s*\(\d+\)(?:\s+UNSIGNED)?$/.test(norm)) return 'SMALLINT';
  if (/^MEDIUMINT\s*\(\d+\)(?:\s+UNSIGNED)?$/.test(norm)) return 'INTEGER';
  const dtMatch = norm.match(/^DATETIME\s*(\(\d+\))$/);
  if (dtMatch) return `TIMESTAMP${dtMatch[1]}`;
  if (/^DOUBLE\s*\(\d+\s*,\s*\d+\)$/.test(norm)) return 'DOUBLE PRECISION';
  if (/^FLOAT\s*\(\d+\s*,\s*\d+\)$/.test(norm)) return 'REAL';
  if (/^BIT\s*\(\s*1\s*\)$/.test(norm)) return 'BOOLEAN';
  return raw;
}

export function sqlQuote(s, dialect = 'mysql') {
  const cleaned = String(s ?? '').replace(/\0/g, '').replace(/\r?\n|\r/g, ' ');
  if (dialect === 'postgresql') return cleaned.replace(/'/g, "''");
  return cleaned.replace(/\\/g, '\\\\').replace(/'/g, "''");
}
const sqlLine = s => String(s ?? '').replace(/\0/g, '').replace(/\r?\n|\r/g, ' ');

const SQL_LITERAL_KW = new Set([
  'NULL', 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'LOCALTIME', 'LOCALTIMESTAMP', 'USER', 'CURRENT_USER'
]);
const STRING_COL_RE = /^(?:N?VAR)?CHAR\b|TEXT\b|CLOB\b/i;
const SAFE_ZERO_ARG_FN_RE = /^(?:NOW|UUID|GEN_RANDOM_UUID|UUID_GENERATE_V4|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|LOCALTIME|LOCALTIMESTAMP|UNIX_TIMESTAMP|SYS_GUID|JSON_OBJECT|JSON_ARRAY)\s*\(\s*\)$/i;
const SAFE_PREC_FN_RE = /^(?:CURRENT_TIMESTAMP|NOW|LOCALTIME|LOCALTIMESTAMP|CURRENT_TIME)\s*\(\s*\d\s*\)$/i;
const SAFE_NEXTVAL_FN_RE = /^NEXT_?VAL\s*\(\s*(?:'[A-Za-z0-9_."$-]+'(?:\s*::\s*regclass)?|[A-Za-z_][A-Za-z0-9_.]*)\s*\)$/i;
const NUMERIC_LITERAL_RE = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const VALID_PG_CAST_TYPE_RE = /^(?:double\s+precision|character\s+varying(?:\s*\(\s*\d+\s*\))?|time(?:stamp)?(?:\s*\(\s*\d+\s*\))?\s+with(?:out)?\s+time\s+zone|[A-Za-z_][A-Za-z0-9_]*(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)(?:\s*\[\s*\])*$/i;
const FORBIDDEN_CAST_TYPE_KW_RE = /^(?:NOT|NULL|DEFAULT|PRIMARY|UNIQUE|CHECK|ON|OR|AND|AS|IN|IS)$/i;
const FORBIDDEN_UNQUOTED_EXPR_RE = /[;\r\n\0]|--|\/\*|\*\//;

function hasBalancedParens(s) {
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuote) {
      if (ch === "'") {
        if (s[i + 1] === "'") { i++; continue; }
        inQuote = false;
      }
      continue;
    }
    if (ch === "'") { inQuote = true; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return !inQuote && depth === 0;
}

function isSingleWrappedParens(s) {
  if (s.length < 2 || s[0] !== '(' || s[s.length - 1] !== ')') return false;
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuote) {
      if (ch === "'") {
        if (s[i + 1] === "'") { i++; continue; }
        inQuote = false;
      }
      continue;
    }
    if (ch === "'") { inQuote = true; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && i < s.length - 1) return false;
    }
  }
  return !inQuote && depth === 0;
}

function isSafeSqlFunction(expr) {
  return SAFE_ZERO_ARG_FN_RE.test(expr) || SAFE_PREC_FN_RE.test(expr) || SAFE_NEXTVAL_FN_RE.test(expr);
}

function isSafePgCast(expr) {
  const idx = expr.lastIndexOf('::');
  if (idx <= 0) return false;
  const lhs = expr.slice(0, idx).trim();
  const rhs = expr.slice(idx + 2).trim();
  if (!lhs || !rhs) return false;
  if (!VALID_PG_CAST_TYPE_RE.test(rhs) || DANGEROUS_SQL_TYPE_RE.test(rhs) || FORBIDDEN_CAST_TYPE_KW_RE.test(rhs)) {
    return false;
  }
  if (/^'(?:''|[^'])*'$/.test(lhs)) return true;
  if (/^ARRAY\s*\[\s*\]$/i.test(lhs)) return true;
  if (NUMERIC_LITERAL_RE.test(lhs)) return true;
  if (/^(?:NULL|TRUE|FALSE)$/i.test(lhs)) return true;
  if (isSafeSqlFunction(lhs)) return true;
  return false;
}

/**
 * 格式化 SQL DEFAULT 值：
 * - 仅对白名单内的安全 SQL 关键字/函数、严格校验的 PostgreSQL 类型转换与数值字面量输出无引号表达式
 * - 拒绝任何含 `;`/`--`/`/*`/`*\/`/换行或括号不平衡的未加引号表达式
 * - 对普通字符串字面量（含字符列上的 `(默认)` 等）及已包裹的单引号字面量按方言安全转义
 */
export function formatSqlDefault(val, type = '', dialect = 'mysql') {
  if (val === null || val === undefined) return '';
  const typeStr = String(type ?? '').trim();
  const isPg = dialect === 'postgresql';
  const isStringCol = STRING_COL_RE.test(typeStr);
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    if (isPg && /^BOOL/i.test(typeStr)) return val ? 'TRUE' : 'FALSE';
    return String(val);
  }
  const raw = String(val).replace(/\0/g, '').trim();
  if (!raw) return '';
  // 已用单引号包裹的字面量：按目标方言重新转义（确保 MySQL 尾随反斜杠不会转义闭引号）
  if (/^'(?:''|[^'])*'$/.test(raw)) {
    const inner = raw.slice(1, -1).replace(/''/g, "'");
    return `'${sqlQuote(inner, dialect)}'`;
  }
  // 仅当不含危险字符且括号平衡时，才允许匹配无引号 SQL 表达式
  if (!FORBIDDEN_UNQUOTED_EXPR_RE.test(raw) && hasBalancedParens(raw)) {
    const upper = raw.toUpperCase();
    if (SQL_LITERAL_KW.has(upper)) return upper;
    // CURRENT_TIMESTAMP 及 MySQL ON UPDATE 子句
    const ctMatch = raw.match(/^(CURRENT_TIMESTAMP(?:\(\s*\d?\s*\))?)(?:\s+ON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\(\s*\d?\s*\))?)?$/i);
    if (ctMatch) return isPg ? ctMatch[1].replace(/\s+/g, '').toUpperCase() : raw.replace(/\s+/g, ' ');
    // 白名单内的安全 SQL 函数调用
    if (isSafeSqlFunction(raw)) return raw;
    // 严格语法的 PostgreSQL 类型转换表达式（'...'::type / ARRAY[]::type / 0::int）
    if (isPg && isSafePgCast(raw)) return raw;
    // 安全括号包裹表达式：字符列上普通文本如 (默认)/(无) 一律加引号，仅允许括号包裹的安全函数或非字符列数值/布尔
    if (isSingleWrappedParens(raw)) {
      const inner = raw.slice(1, -1).trim();
      if (isSafeSqlFunction(inner)) return raw;
      if (!isStringCol && (NUMERIC_LITERAL_RE.test(inner) || SQL_LITERAL_KW.has(inner.toUpperCase()))) {
        return raw;
      }
    }
    // 数值字面量（排除带前导零的编码字符串如 001，以及字符型字段）
    if (NUMERIC_LITERAL_RE.test(raw) && !isStringCol) {
      if (isPg && /^BOOL/i.test(typeStr)) return Number(raw) ? 'TRUE' : 'FALSE';
      return raw;
    }
  }
  return `'${sqlQuote(raw, dialect)}'`;
}

function buildRefMap(c) {
  const refMap = {};
  arr(c?.relations).filter(r => r.kind !== 'indirect').forEach(r => {
    const toCols = arr(r.to?.columns);
    arr(r.from?.columns).forEach((col, i) => {
      refMap[`${r.from.table}.${col}`] = `${r.to.table}.${toCols[i] || toCols.join(', ')}`;
    });
  });
  return refMap;
}

function formatColComment(f, t, refMap, dialect = 'mysql') {
  const base = sqlQuote(f.comment, dialect);
  const ref = refMap[`${t.id}.${f.name}`] || refMap[`${t.name}.${f.name}`];
  return ref ? `${base}（引用 ${sqlQuote(ref, dialect)}）` : base;
}

function effectiveTableIndexes(t) {
  const fields = arr(t.fields);
  const fieldNames = new Set(fields.map(f => f.name));
  const explicit = arr(t.indexes)
    .map(ix => ({ ...ix, columns: arr(ix.columns).filter(col => fieldNames.has(col)), unique: !!ix.unique }))
    .filter(ix => ix.columns.length);
  const coveredUniqueCols = new Set(
    explicit.filter(ix => ix.unique && ix.columns.length === 1).map(ix => ix.columns[0])
  );
  const fieldUniques = fields
    .filter(f => f.unique && !f.pk && !coveredUniqueCols.has(f.name))
    .map(f => ({ name: `uk_${t.name}_${f.name}`, columns: [f.name], unique: true }));
  return { explicit, fieldUniques, all: [...explicit, ...fieldUniques] };
}

function buildCreateTableLines(t, refMap, dialect) {
  const pg = dialect === 'postgresql';
  const q = id => quoteIdent(id, pg);
  const lines = [];
  const fields = arr(t.fields);
  const pkFields = fields.filter(f => f.pk);
  const compositePk = pkFields.length > 1;
  const { explicit, fieldUniques, all } = effectiveTableIndexes(t);
  lines.push('-- ------------------------------------------------------------');
  lines.push(`-- ${sqlLine(t.comment || t.name)}${t.status && t.status !== 'existing' ? `（${DB_STATUS_LABEL[t.status] || ''}）` : ''}`);
  lines.push('-- ------------------------------------------------------------');
  if (pg) {
    lines.push(`CREATE TABLE ${q(t.name)} (`);
    fields.forEach(f => {
      const mappedType = mapPgType(f.type);
      const type = (f.pk && f.autoIncrement) ? 'BIGSERIAL' : mappedType;
      const nullability = f.pk
        ? (compositePk ? 'NOT NULL' : 'PRIMARY KEY')
        : (f.nullable && !f.unique ? 'NULL' : 'NOT NULL');
      const parts = [`  ${q(f.name)} ${type}`, nullability];
      const def = formatSqlDefault(f.default, mappedType, 'postgresql');
      if (def) parts.push(`DEFAULT ${def}`);
      lines.push(`${parts.join(' ')},`);
    });
    if (compositePk) lines.push(`  PRIMARY KEY (${pkFields.map(f => q(f.name)).join(', ')}),`);
    [...explicit.filter(ix => ix.unique), ...fieldUniques].forEach(ix => {
      lines.push(`  CONSTRAINT ${q(ix.name)} UNIQUE (${ix.columns.map(q).join(', ')}),`);
    });
    lines[lines.length - 1] = lines[lines.length - 1].replace(/,\s*$/, '');
    lines.push(');');
    lines.push(`COMMENT ON TABLE ${q(t.name)} IS '${sqlQuote(t.comment, 'postgresql')}';`);
    fields.forEach(f => {
      const cm = formatColComment(f, t, refMap, 'postgresql');
      if (cm) lines.push(`COMMENT ON COLUMN ${q(t.name)}.${q(f.name)} IS '${cm}';`);
    });
    explicit.filter(ix => !ix.unique).forEach(ix => {
      lines.push(`CREATE INDEX ${q(ix.name)} ON ${q(t.name)} (${ix.columns.map(q).join(', ')});`);
    });
  } else {
    lines.push(`CREATE TABLE ${q(t.name)} (`);
    fields.forEach(f => {
      const safeType = sanitizeSqlType(f.type, 'mysql');
      const parts = [`  ${q(f.name)} ${safeType}`, (f.pk || f.unique) ? 'NOT NULL' : (f.nullable ? 'NULL' : 'NOT NULL')];
      if (f.autoIncrement) parts.push('AUTO_INCREMENT');
      const def = formatSqlDefault(f.default, safeType, 'mysql');
      if (def) parts.push(`DEFAULT ${def}`);
      parts.push(`COMMENT '${formatColComment(f, t, refMap, 'mysql')}'`);
      lines.push(`${parts.join(' ')},`);
    });
    const pks = pkFields.map(f => q(f.name));
    if (pks.length) lines.push(`  PRIMARY KEY (${pks.join(', ')}),`);
    all.forEach(ix => {
      lines.push(`  ${ix.unique ? 'UNIQUE KEY' : 'KEY'} ${q(ix.name)} (${ix.columns.map(q).join(', ')}),`);
    });
    lines[lines.length - 1] = lines[lines.length - 1].replace(/,\s*$/, '');
    lines.push(`) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='${sqlQuote(t.comment, 'mysql')}';`);
  }
  return lines;
}

/**
 * 生成建表 DDL。dialect: 'mysql' | 'postgresql'；tableId 给定时只生成该表；title 用于文件头注释。
 * 不输出物理外键：引用关系写在字段注释里（「引用 表.字段」）。
 */
export function buildDdl(c, dialect, tableId = null, opts = {}) {
  const tables = arr(c?.tables);
  const ordered = tableId ? tables.filter(t => t.id === tableId) : topoOrderTables(tables, c?.relations);
  const st = dbDesignStats(c);
  const lines = [];
  lines.push('-- ============================================================');
  lines.push(`-- MaiLuo 库表设计 · ${sqlLine(opts.title || c?.summary || '未命名需求')} · ${DIALECT_LABEL[dialect] || dialect}`);
  lines.push(`-- 共 ${st.tables} 张表 / ${st.fields} 个字段 / ${st.relations} 条关联（DDL 由前端按契约生成，含手动修改）`);
  lines.push('-- 表之间不建物理外键（项目规范）：引用关系标注在字段注释中，一致性由应用层保证');
  lines.push('-- ============================================================');
  lines.push('');
  const refMap = buildRefMap(c);
  ordered.forEach(t => {
    lines.push(...buildCreateTableLines(t, refMap, dialect));
    lines.push('');
  });
  if (!tableId && arr(c?.openQuestions).length) {
    lines.push('-- 待决问题（来自 AI，需在确认前澄清）：');
    c.openQuestions.forEach(qst => lines.push(`-- · ${sqlLine(qst)}`));
    lines.push('');
  }
  return lines.join('\n');
}

function normTypeForDialect(rawType, dialect) {
  const s = dialect === 'postgresql' ? mapPgType(rawType) : sanitizeSqlType(rawType, 'mysql');
  return s.replace(/\s+/g, ' ').replace(/\s*\(\s*/g, '(').replace(/\s*,\s*/g, ',').replace(/\s*\)\s*/g, ')').toUpperCase();
}

function isFieldNullable(f) {
  return !(f.pk || f.unique) && f.nullable !== false;
}

/**
 * 生成增量迁移 DDL 脚本：对比上一版契约（或现有库表快照 ExistingSchemaSnapshot）与新版契约。
 * 遵循项目规范：不生成物理外键。
 */
export function buildMigrationDdl(prevOrBaseline, next, dialect = 'mysql', opts = {}) {
  const pg = dialect === 'postgresql';
  const q = id => quoteIdent(id, pg);
  const prevTables = arr(prevOrBaseline?.tables);
  const nextTables = arr(next?.tables);
  const hasPrev = prevOrBaseline != null && Array.isArray(prevOrBaseline.tables);
  const prevMap = new Map(prevTables.map(t => [String(t.name || t.id || '').toLowerCase(), t]));
  const orderedNext = topoOrderTables(nextTables, next?.relations);
  const refMap = buildRefMap(next);
  const body = [];

  for (const nt of orderedNext) {
    const key = String(nt.name || nt.id || '').toLowerCase();
    const pt = prevMap.get(key);

    if (!pt) {
      if (nt.status === 'existing') continue;
      if (!hasPrev && nt.status === 'modified') {
        body.push(`-- 表 ${sqlLine(nt.name)} 标记为变更，但缺少基线结构，请核对增量变更`);
        body.push('');
        continue;
      }
      body.push(...buildCreateTableLines(nt, refMap, dialect));
      body.push('');
      continue;
    }

    const stmts = [];
    const pfMap = new Map(arr(pt.fields).map(f => [String(f.name || '').toLowerCase(), f]));
    const nfMap = new Map(arr(nt.fields).map(f => [String(f.name || '').toLowerCase(), f]));

    // 预计算索引增删（含字段级 unique 隐式索引）：先删旧索引，变更列后再建新索引
    const prevIdx = effectiveTableIndexes(pt).all;
    const nextIdx = effectiveTableIndexes(nt).all;
    const idxSig = ix => `${ix.unique ? 'U' : 'I'}:${ix.columns.map(c => c.toLowerCase()).join(',')}`;
    const prevByName = new Map(prevIdx.map(ix => [String(ix.name || '').toLowerCase(), ix]));
    const nextByName = new Map(nextIdx.map(ix => [String(ix.name || '').toLowerCase(), ix]));
    const prevSigs = new Set(prevIdx.map(idxSig));
    const nextSigs = new Set(nextIdx.map(idxSig));

    const dropIdxStmts = [];
    const createIdxStmts = [];
    for (const pix of prevIdx) {
      const pName = String(pix.name || '').toLowerCase();
      const nix = nextByName.get(pName);
      const removed = !nix && !nextSigs.has(idxSig(pix));
      const changed = nix && idxSig(pix) !== idxSig(nix);
      if (removed || changed) {
        if (pg) {
          if (pix.unique) {
            dropIdxStmts.push(`ALTER TABLE ${q(nt.name)} DROP CONSTRAINT IF EXISTS ${q(pix.name)};`);
          }
          dropIdxStmts.push(`DROP INDEX IF EXISTS ${q(pix.name)};`);
        } else {
          dropIdxStmts.push(`DROP INDEX ${q(pix.name)} ON ${q(nt.name)};`);
        }
      }
    }
    for (const nix of nextIdx) {
      const nName = String(nix.name || '').toLowerCase();
      const pix = prevByName.get(nName);
      const added = !pix && !prevSigs.has(idxSig(nix));
      const changed = pix && idxSig(pix) !== idxSig(nix);
      if (added || changed) {
        createIdxStmts.push(`CREATE ${nix.unique ? 'UNIQUE ' : ''}INDEX ${q(nix.name)} ON ${q(nt.name)} (${nix.columns.map(q).join(', ')});`);
      }
    }

    // 1. 删除旧/变更索引
    stmts.push(...dropIdxStmts);

    // 2. 新增字段
    const nextPkCount = arr(nt.fields).filter(f => f.pk).length;
    for (const nf of arr(nt.fields)) {
      const fKey = String(nf.name || '').toLowerCase();
      if (pfMap.has(fKey)) continue;
      const nullable = isFieldNullable(nf);
      const addSinglePk = !!nf.pk && nextPkCount === 1;
      if (pg) {
        const mappedType = mapPgType(nf.type);
        const type = (nf.pk && nf.autoIncrement) ? 'BIGSERIAL' : mappedType;
        const def = formatSqlDefault(nf.default, mappedType, dialect);
        const parts = [`ALTER TABLE ${q(nt.name)} ADD COLUMN ${q(nf.name)} ${type}`];
        if (addSinglePk) parts.push('PRIMARY KEY');
        else parts.push(nullable ? 'NULL' : 'NOT NULL');
        if (def) parts.push(`DEFAULT ${def}`);
        stmts.push(`${parts.join(' ')};`);
        const cm = formatColComment(nf, nt, refMap, dialect);
        if (cm) stmts.push(`COMMENT ON COLUMN ${q(nt.name)}.${q(nf.name)} IS '${cm}';`);
      } else {
        const safeType = sanitizeSqlType(nf.type, 'mysql');
        const def = formatSqlDefault(nf.default, safeType, dialect);
        const parts = [`ALTER TABLE ${q(nt.name)} ADD COLUMN ${q(nf.name)} ${safeType}`, nullable ? 'NULL' : 'NOT NULL'];
        if (nf.autoIncrement) parts.push('AUTO_INCREMENT');
        if (addSinglePk) parts.push('PRIMARY KEY');
        if (def) parts.push(`DEFAULT ${def}`);
        const cm = formatColComment(nf, nt, refMap, dialect);
        if (cm) parts.push(`COMMENT '${cm}'`);
        stmts.push(`${parts.join(' ')};`);
      }
    }

    // 3. 修改字段
    for (const nf of arr(nt.fields)) {
      const fKey = String(nf.name || '').toLowerCase();
      const pf = pfMap.get(fKey);
      if (!pf) continue;
      const safeType = pg ? mapPgType(nf.type) : sanitizeSqlType(nf.type, 'mysql');
      const typeChanged = normTypeForDialect(pf.type, dialect) !== normTypeForDialect(nf.type, dialect);
      const nullChanged = isFieldNullable(pf) !== isFieldNullable(nf);
      const prevDef = pf.default !== undefined ? formatSqlDefault(pf.default, pf.type, dialect) : null;
      const nextDef = formatSqlDefault(nf.default, safeType, dialect);
      // 当基线 pf.default 为 undefined（如 ExistingSchemaSnapshot）时，仅在新默认值显式非空时输出 SET DEFAULT，不误发 DROP DEFAULT
      const defChanged = prevDef !== null ? prevDef !== nextDef : nextDef !== '';
      const nextColComment = sqlQuote(nf.comment, dialect);
      const commentChanged = pf.comment !== undefined
        ? sqlQuote(pf.comment, dialect) !== nextColComment
        : nextColComment !== '';
      const autoIncChanged = !pg && (pf.autoIncrement !== undefined
        ? !!pf.autoIncrement !== !!nf.autoIncrement
        : nf.autoIncrement === true);

      if (!typeChanged && !nullChanged && !defChanged && !commentChanged && !autoIncChanged) continue;

      if (pg) {
        if (typeChanged) {
          stmts.push(`ALTER TABLE ${q(nt.name)} ALTER COLUMN ${q(nf.name)} TYPE ${safeType};`);
        }
        if (nullChanged) {
          stmts.push(`ALTER TABLE ${q(nt.name)} ALTER COLUMN ${q(nf.name)} ${isFieldNullable(nf) ? 'DROP NOT NULL' : 'SET NOT NULL'};`);
        }
        if (defChanged) {
          if (nextDef) stmts.push(`ALTER TABLE ${q(nt.name)} ALTER COLUMN ${q(nf.name)} SET DEFAULT ${nextDef};`);
          else stmts.push(`ALTER TABLE ${q(nt.name)} ALTER COLUMN ${q(nf.name)} DROP DEFAULT;`);
        }
        if (commentChanged) {
          const cm = formatColComment(nf, nt, refMap, dialect);
          stmts.push(`COMMENT ON COLUMN ${q(nt.name)}.${q(nf.name)} IS '${cm}';`);
        }
      } else {
        const parts = [`ALTER TABLE ${q(nt.name)} MODIFY COLUMN ${q(nf.name)} ${safeType}`, isFieldNullable(nf) ? 'NULL' : 'NOT NULL'];
        if (nf.autoIncrement) parts.push('AUTO_INCREMENT');
        if (nextDef) parts.push(`DEFAULT ${nextDef}`);
        const cm = formatColComment(nf, nt, refMap, dialect);
        if (cm) parts.push(`COMMENT '${cm}'`);
        stmts.push(`${parts.join(' ')};`);
      }
    }

    // 4. 删除字段
    if (opts.dropColumns !== false) {
      for (const pf of arr(pt.fields)) {
        const fKey = String(pf.name || '').toLowerCase();
        if (nfMap.has(fKey)) continue;
        stmts.push(`ALTER TABLE ${q(nt.name)} DROP COLUMN ${q(pf.name)};`);
      }
    }

    // 5. 表注释变更（支持清空已有注释以及补齐基线缺失注释）
    const nextTableComment = sqlQuote(nt.comment, dialect);
    const tableCommentChanged = pt.comment !== undefined
      ? sqlQuote(pt.comment, dialect) !== nextTableComment
      : nextTableComment !== '';
    if (tableCommentChanged) {
      if (pg) stmts.push(`COMMENT ON TABLE ${q(nt.name)} IS '${nextTableComment}';`);
      else stmts.push(`ALTER TABLE ${q(nt.name)} COMMENT = '${nextTableComment}';`);
    }

    // 6. 新建/重建索引
    stmts.push(...createIdxStmts);

    if (stmts.length) {
      body.push('-- ------------------------------------------------------------');
      body.push(`-- 变更表：${sqlLine(nt.name)}${nt.comment ? `（${sqlLine(nt.comment)}）` : ''}`);
      body.push('-- ------------------------------------------------------------');
      body.push(...stmts);
      body.push('');
    }
  }

  const header = [
    '-- ============================================================',
    `-- MaiLuo 增量迁移脚本 · ${sqlLine(opts.title || next?.summary || '未命名需求')} · ${DIALECT_LABEL[dialect] || dialect}`,
    '-- 表之间不建物理外键（项目规范）：引用关系由应用层保证',
    '-- ============================================================',
    ''
  ];
  if (!body.length) return [...header, '-- 无结构变更', ''].join('\n');
  return [...header, ...body].join('\n');
}

/** 生成 Flyway 迁移脚本文件名：VYYYYMMDDHHMMSS__<sanitized_slug>.sql */
export function flywayMigrationName(slug, date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date(date);
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  const pad2 = n => String(n).padStart(2, '0');
  const stamp = [
    valid.getFullYear(),
    pad2(valid.getMonth() + 1),
    pad2(valid.getDate()),
    pad2(valid.getHours()),
    pad2(valid.getMinutes()),
    pad2(valid.getSeconds())
  ].join('');
  const clean = String(slug ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'migration';
  return `V${stamp}__${clean}.sql`;
}

const SNAKE_CASE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const FK_CLAUSE_RE = /\bFOREIGN\s+KEY\b|\bREFERENCES\b/i;
const PG_INCOMPAT_TYPE_RE = /\b(?:TINYINT|DATETIME|UNSIGNED|AUTO_INCREMENT|LONGTEXT|MEDIUMTEXT|TINYTEXT|MEDIUMINT|LONGBLOB|MEDIUMBLOB|BLOB)\b|\bENUM\s*\(/i;
const MYSQL_INCOMPAT_TYPE_RE = /\b(?:BIGSERIAL|SMALLSERIAL|SERIAL|JSONB|TIMESTAMPTZ|BYTEA|UUID|INET|CIDR|TSVECTOR)\b|\[\s*\]/i;

/**
 * 静态设计规范检查（8 条规则）。
 * 返回 [{ severity: 'error' | 'warning' | 'info', rule, tableId?, field?, message }]
 */
export function lintDbDesign(contract, opts = {}) {
  const findings = [];
  if (!contract || typeof contract !== 'object') return findings;
  const dialect = opts.dialect || contract.dialect || 'mysql';
  const tables = arr(contract.tables);
  const relations = arr(contract.relations);
  const tableById = new Map();
  tables.forEach(t => {
    const id = t.id || t.name;
    if (id) tableById.set(id, t);
    if (t.name && !tableById.has(t.name)) tableById.set(t.name, t);
  });

  // 1. no-physical-fk (contract-level & relation-level)
  if (arr(contract.foreignKeys).length) {
    findings.push({ severity: 'error', rule: 'no-physical-fk', message: '契约中包含物理外键定义（foreignKeys），项目规范禁止物理外键' });
  }
  relations.forEach(r => {
    if (r?.physical || r?.physicalFk || r?.foreignKey || FK_CLAUSE_RE.test(String(r?.constraint || ''))) {
      findings.push({
        severity: 'error',
        rule: 'no-physical-fk',
        tableId: r?.from?.table,
        message: `关联 ${r?.id || ''} 声明了物理外键约束，项目规范禁止物理外键`
      });
    }
  });

  tables.forEach(t => {
    const tid = t.id || t.name;
    const tName = t.name || tid || '';
    const fields = arr(t.fields);
    const fieldSet = new Set(fields.map(f => f.name));

    // 1. no-physical-fk (table-level)
    if (t.foreignKey || arr(t.foreignKeys).length || FK_CLAUSE_RE.test(String(t.ddl || '')) || FK_CLAUSE_RE.test(String(t.rawSql || ''))) {
      findings.push({ severity: 'error', rule: 'no-physical-fk', tableId: tid, message: `表 ${tName} 包含物理外键定义，项目规范禁止物理外键` });
    }
    arr(t.constraints).forEach(con => {
      const txt = typeof con === 'string' ? con : JSON.stringify(con);
      if (FK_CLAUSE_RE.test(txt)) {
        findings.push({ severity: 'error', rule: 'no-physical-fk', tableId: tid, message: `表 ${tName} 的约束包含 FOREIGN KEY / REFERENCES，项目规范禁止物理外键` });
      }
    });

    // 2. table-primary-key
    if (!fields.some(f => f.pk)) {
      findings.push({ severity: 'error', rule: 'table-primary-key', tableId: tid, message: `表 ${tName} 缺少主键字段（至少需要一个 pk: true 字段）` });
    }

    // 6. naming-convention (table)
    if (tName && !SNAKE_CASE_RE.test(tName)) {
      findings.push({ severity: 'warning', rule: 'naming-convention', tableId: tid, message: `表名 ${tName} 不符合 snake_case 命名规范` });
    }

    // 7. missing-comment (table)
    if (!String(t.comment || '').trim()) {
      findings.push({ severity: 'info', rule: 'missing-comment', tableId: tid, message: `表 ${tName} 缺少表注释` });
    }

    fields.forEach(f => {
      const fName = f.name || '';
      const rawType = String(f.type || '');
      const rawDef = String(f.default ?? '');

      // 1. no-physical-fk (field-level)
      if (f.foreignKey || f.references || f.fk || FK_CLAUSE_RE.test(rawType) || FK_CLAUSE_RE.test(rawDef)) {
        findings.push({ severity: 'error', rule: 'no-physical-fk', tableId: tid, field: fName, message: `字段 ${tName}.${fName} 包含物理外键属性或 REFERENCES 子句` });
      }

      // 6. naming-convention (field)
      if (fName && !SNAKE_CASE_RE.test(fName)) {
        findings.push({ severity: 'warning', rule: 'naming-convention', tableId: tid, field: fName, message: `字段 ${tName}.${fName} 不符合 snake_case 命名规范` });
      }

      // 7. missing-comment (field)
      if (!String(f.comment || '').trim()) {
        findings.push({ severity: 'info', rule: 'missing-comment', tableId: tid, field: fName, message: `字段 ${tName}.${fName} 缺少注释` });
      }

      // 8. dialect-type-compat
      if (dialect === 'postgresql') {
        const m = rawType.match(PG_INCOMPAT_TYPE_RE);
        if (m) {
          findings.push({ severity: 'warning', rule: 'dialect-type-compat', tableId: tid, field: fName, message: `字段 ${tName}.${fName} 的类型 "${rawType}" 包含 MySQL 专有语法 "${m[0]}"，在 PostgreSQL 中不兼容` });
        } else if (/\bON\s+UPDATE\s+CURRENT_TIMESTAMP\b/i.test(rawDef)) {
          findings.push({ severity: 'warning', rule: 'dialect-type-compat', tableId: tid, field: fName, message: `字段 ${tName}.${fName} 的默认值包含 MySQL 专有 ON UPDATE CURRENT_TIMESTAMP，在 PostgreSQL 中不兼容` });
        }
      } else if (dialect === 'mysql') {
        const m = rawType.match(MYSQL_INCOMPAT_TYPE_RE);
        if (m) {
          findings.push({ severity: 'warning', rule: 'dialect-type-compat', tableId: tid, field: fName, message: `字段 ${tName}.${fName} 的类型 "${rawType}" 包含 PostgreSQL 专有语法 "${m[0]}"，在 MySQL 中不兼容` });
        } else if (/::[A-Za-z_]|gen_random_uuid\s*\(/i.test(rawDef)) {
          findings.push({ severity: 'warning', rule: 'dialect-type-compat', tableId: tid, field: fName, message: `字段 ${tName}.${fName} 的默认值包含 PostgreSQL 专有表达式，在 MySQL 中不兼容` });
        }
      }
    });

    // 3. dangling-index-column (同时检查索引上是否混入物理外键属性)
    arr(t.indexes).forEach(ix => {
      if (ix?.foreignKey || ix?.references) {
        findings.push({ severity: 'error', rule: 'no-physical-fk', tableId: tid, message: `表 ${tName} 的索引 ${ix.name || '(未命名)'} 包含物理外键属性` });
      }
      arr(ix.columns).forEach(col => {
        if (!fieldSet.has(col)) {
          findings.push({
            severity: 'error',
            rule: 'dangling-index-column',
            tableId: tid,
            field: col,
            message: `表 ${tName} 的索引 ${ix.name || '(未命名)'} 引用了不存在的字段 ${col}`
          });
        }
      });
    });
  });

  // 4. dangling-relation-ref & 5. missing-ref-index
  relations.forEach(r => {
    const fromId = r?.from?.table;
    const toId = r?.to?.table;
    const fromTable = tableById.get(fromId);
    const toTable = tableById.get(toId);
    const fromCols = arr(r?.from?.columns).filter(Boolean);
    const toCols = arr(r?.to?.columns).filter(Boolean);
    let fromValid = true;

    if (!fromTable) {
      fromValid = false;
      findings.push({ severity: 'error', rule: 'dangling-relation-ref', tableId: fromId, message: `关联 ${r?.id || ''} 引用了不存在的子表 ${fromId}` });
    } else {
      const fs = new Set(arr(fromTable.fields).map(f => f.name));
      fromCols.forEach(col => {
        if (!fs.has(col)) {
          fromValid = false;
          findings.push({ severity: 'error', rule: 'dangling-relation-ref', tableId: fromTable.id || fromTable.name, field: col, message: `关联 ${r?.id || ''} 引用了子表 ${fromTable.name} 不存在的字段 ${col}` });
        }
      });
    }

    if (!toTable) {
      findings.push({ severity: 'error', rule: 'dangling-relation-ref', tableId: toId, message: `关联 ${r?.id || ''} 引用了不存在的父表 ${toId}` });
    } else {
      const ts = new Set(arr(toTable.fields).map(f => f.name));
      toCols.forEach(col => {
        if (!ts.has(col)) {
          findings.push({ severity: 'error', rule: 'dangling-relation-ref', tableId: toTable.id || toTable.name, field: col, message: `关联 ${r?.id || ''} 引用了父表 ${toTable.name} 不存在的字段 ${col}` });
        }
      });
    }

    // 5. missing-ref-index (only for direct relations with valid child columns)
    if (r?.kind === 'direct' && fromValid && fromTable && fromCols.length) {
      const pkCols = arr(fromTable.fields).filter(f => f.pk).map(f => f.name);
      const candidates = [
        pkCols,
        ...arr(fromTable.indexes).map(ix => arr(ix.columns)),
        ...arr(fromTable.fields).filter(f => f.unique).map(f => [f.name])
      ].filter(seq => seq.length >= fromCols.length);
      const covered = candidates.some(seq => fromCols.every((c, i) => seq[i] === c));
      if (!covered) {
        findings.push({
          severity: 'warning',
          rule: 'missing-ref-index',
          tableId: fromTable.id || fromTable.name,
          field: fromCols.join(', '),
          message: `表 ${fromTable.name} 的关联字段 (${fromCols.join(', ')}) 未被任何索引或主键作为前导列覆盖`
        });
      }
    }
  });

  return findings;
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
      const ch = DB_DIFF_KEYS.filter(k => (
        k === 'unique'
          ? Boolean(af[n][k]) !== Boolean(bf[n][k])
          : String(af[n][k]) !== String(bf[n][k])
      ));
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

/** 规范化字段自身携带的变更标记（added/modified） */
export function normalizeFieldChange(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return FIELD_CHANGE_KIND[val] === 'add' ? 'added' : FIELD_CHANGE_KIND[val] === 'mod' ? 'modified' : '';
}

/**
 * 合并 diff 摘要与字段级 change 元数据，返回某字段的变更详情：
 * { kind: 'add'|'mod'|'del', label: '新增'|'变更'|'已删除', changes: string[] } | null
 */
export function fieldChangeInfo(diff, table, fieldOrName) {
  if (!table) return null;
  const fieldObj = typeof fieldOrName === 'object' && fieldOrName ? fieldOrName : null;
  const name = fieldObj ? fieldObj.name : String(fieldOrName || '');
  if (!name) return null;
  if (diff) {
    if (arr(diff.addedTables).includes(table.id)) {
      return { kind: 'add', label: '新增', changes: [] };
    }
    const m = arr(diff.modifiedTables).find(x => x.id === table.id);
    if (m) {
      if (arr(m.addedFields).includes(name)) return { kind: 'add', label: '新增', changes: [] };
      if (arr(m.removedFields).includes(name)) return { kind: 'del', label: '已删除', changes: [] };
      const mod = arr(m.modifiedFields).find(x => x.name === name);
      if (mod) return { kind: 'mod', label: '变更', changes: arr(mod.changes) };
    }
  }
  const f = fieldObj || arr(table.fields).find(x => x.name === name);
  const rawKind = FIELD_CHANGE_KIND[String(f?.change ?? '').trim().toLowerCase()];
  if (rawKind === 'add') return { kind: 'add', label: '新增', changes: [] };
  if (rawKind === 'mod') return { kind: 'mod', label: '变更', changes: [] };
  return null;
}

/** 汇总单张表的字段级变更（优先使用 diff 摘要，并补充字段自身 change 标记） */
export function tableFieldChanges(diff, table) {
  const empty = { isNewTable: false, added: [], modified: [], removed: [], count: 0 };
  if (!table) return empty;
  const isNewTable = !!(diff && arr(diff.addedTables).includes(table.id));
  const m = diff ? arr(diff.modifiedTables).find(x => x.id === table.id) : null;
  const added = [];
  const addedSet = new Set();
  const modified = [];
  const modMap = new Map();
  const removed = m ? [...arr(m.removedFields)] : [];
  const removedSet = new Set(removed);
  if (m) {
    arr(m.addedFields).forEach(n => { if (!addedSet.has(n)) { addedSet.add(n); added.push(n); } });
    arr(m.modifiedFields).forEach(item => {
      if (!item?.name || addedSet.has(item.name) || modMap.has(item.name)) return;
      const rec = { name: item.name, changes: arr(item.changes) };
      modMap.set(item.name, rec);
      modified.push(rec);
    });
  }
  if (!isNewTable) {
    arr(table.fields).forEach(f => {
      if (!f?.name || removedSet.has(f.name) || addedSet.has(f.name) || modMap.has(f.name)) return;
      const k = FIELD_CHANGE_KIND[String(f.change ?? '').trim().toLowerCase()];
      if (k === 'add') { addedSet.add(f.name); added.push(f.name); }
      else if (k === 'mod') { const rec = { name: f.name, changes: [] }; modMap.set(f.name, rec); modified.push(rec); }
    });
  }
  return { isNewTable, added, modified, removed, count: added.length + modified.length + removed.length };
}

const EXISTING_COMMENT_SUFFIX_RE = /[（(]\s*现有\s*[）)]\s*$/;
const INT_DISPLAY_WIDTH_RE = /^(BIGINT|INT|INTEGER|SMALLINT|TINYINT|MEDIUMINT)\s*\(\s*\d+\s*\)/;
const SQL_DEFAULT_KW_RE = /^(CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|LOCALTIME|LOCALTIMESTAMP|TRUE|FALSE)(?:\s*\(\s*\d+\s*\))?$/i;

function normSchemaType(raw) {
  const s = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  const noWidth = s.replace(INT_DISPLAY_WIDTH_RE, '$1');
  return noWidth.replace(/^INTEGER\b/, 'INT').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\s*,\s*/g, ',');
}

function normSchemaDefault(raw) {
  let s = String(raw ?? '').trim();
  if (!s || /^null$/i.test(s)) return '';
  s = s.replace(/\s+ON\s+UPDATE\s+[\s\S]*$/i, '').trim();
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    s = s.slice(1, -1).replace(/''/g, "'").trim();
  }
  s = s.replace(/\s+/g, ' ');
  if (!s || /^null$/i.test(s)) return '';
  return SQL_DEFAULT_KW_RE.test(s) ? s.toUpperCase() : s;
}

function normSchemaComment(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\s+/g, ' ');
  const markedExisting = EXISTING_COMMENT_SUFFIX_RE.test(trimmed);
  const text = trimmed.replace(EXISTING_COMMENT_SUFFIX_RE, '').trim();
  return { text, markedExisting };
}

function uniqueColSet(table) {
  const set = new Set();
  arr(table?.fields).forEach(f => {
    if (f?.name && (f.pk || f.unique)) set.add(String(f.name).trim().toLowerCase());
  });
  arr(table?.indexes).forEach(ix => {
    if (ix?.unique && Array.isArray(ix.columns) && ix.columns.length === 1 && ix.columns[0]) {
      set.add(String(ix.columns[0]).trim().toLowerCase());
    }
  });
  return set;
}

/**
 * 对比工作区现有库表（workspaceIndex.existingSchema）与当前设计契约：
 * 仅报告双方都存在的表内的字段增删改，忽略未涉及的现有表和新建表，
 * 并容忍 SQL/实体解析与 AI 输出之间的格式差异（如 NULL、ON UPDATE、索引唯一性、（现有）尾注）。
 */
export function diffDbDesignAgainstSchema(existingSchema, contract) {
  const out = { addedTables: [], removedTables: [], modifiedTables: [], addedRelations: [], removedRelations: [] };
  const baseTables = arr(existingSchema?.tables);
  const nextTables = arr(contract?.tables);
  if (!baseTables.length || !nextTables.length) return out;

  const byName = new Map();
  for (const bt of baseTables) {
    const key = String(bt?.name || '').trim().toLowerCase();
    if (key && !byName.has(key)) byName.set(key, bt);
  }
  for (const nt of nextTables) {
    if (!nt || typeof nt !== 'object') continue;
    const nameKey = String(nt.name || '').trim().toLowerCase();
    const idKey = String(nt.id || '').trim().toLowerCase().replace(/^t_/, '');
    const bt = byName.get(nameKey) || (idKey ? byName.get(idKey) : null);
    if (!bt) continue;

    const baseFields = arr(bt.fields).filter(f => f?.name);
    const nextFields = arr(nt.fields).filter(f => f?.name);
    const bfMap = new Map(baseFields.map(f => [String(f.name).trim().toLowerCase(), f]));
    const nfMap = new Map(nextFields.map(f => [String(f.name).trim().toLowerCase(), f]));
    const bUnique = uniqueColSet(bt);
    const nUnique = uniqueColSet(nt);

    const m = { id: nt.id, addedFields: [], removedFields: [], modifiedFields: [] };
    for (const nf of nextFields) {
      const k = String(nf.name).trim().toLowerCase();
      const bf = bfMap.get(k);
      if (!bf) {
        m.addedFields.push(nf.name);
        continue;
      }
      const changes = [];
      if (normSchemaType(bf.type) !== normSchemaType(nf.type)) changes.push('type');
      const bNull = bf.pk ? false : bf.nullable !== false;
      const nNull = nf.pk ? false : nf.nullable !== false;
      if (bNull !== nNull) changes.push('nullable');
      if (normSchemaDefault(bf.default) !== normSchemaDefault(nf.default)) changes.push('default');
      if (bUnique.has(k) !== nUnique.has(k)) changes.push('unique');
      const bc = normSchemaComment(bf.comment);
      const nc = normSchemaComment(nf.comment);
      if (bc.text !== nc.text && !(nc.markedExisting && !changes.length)) {
        changes.push('comment');
      }
      if (changes.length) m.modifiedFields.push({ name: nf.name, changes });
    }
    for (const bf of baseFields) {
      const k = String(bf.name).trim().toLowerCase();
      if (!nfMap.has(k)) m.removedFields.push(bf.name);
    }
    if (m.addedFields.length || m.removedFields.length || m.modifiedFields.length) {
      out.modifiedTables.push(m);
    }
  }
  return out;
}

/** 合并基线差异（如现有库表对比）与会话差异（如手动编辑/AI 调整），会话差异优先级更高。 */
export function mergeDbDiffs(baseDiff, overlayDiff) {
  const hasBase = !!(baseDiff && diffCount(baseDiff) > 0);
  const hasOverlay = !!(overlayDiff && diffCount(overlayDiff) > 0);
  if (!hasBase && !hasOverlay) return null;
  if (!hasBase) return overlayDiff;
  if (!hasOverlay) return baseDiff;

  const addedTables = [...new Set([...arr(baseDiff.addedTables), ...arr(overlayDiff.addedTables)])];
  const addedTableSet = new Set(addedTables);
  const removedTables = [...new Set([...arr(baseDiff.removedTables), ...arr(overlayDiff.removedTables)])]
    .filter(id => !addedTableSet.has(id));
  const addedRelations = [...new Set([...arr(baseDiff.addedRelations), ...arr(overlayDiff.addedRelations)])];
  const removedRelations = [...new Set([...arr(baseDiff.removedRelations), ...arr(overlayDiff.removedRelations)])];

  const map = new Map();
  const ensure = id => {
    if (!map.has(id)) {
      map.set(id, { id, added: new Set(), removed: new Set(), modified: new Map(), comment: undefined });
    }
    return map.get(id);
  };
  for (const m of arr(baseDiff.modifiedTables)) {
    if (!m?.id || addedTableSet.has(m.id)) continue;
    const rec = ensure(m.id);
    arr(m.addedFields).forEach(n => rec.added.add(n));
    arr(m.removedFields).forEach(n => { if (!rec.added.has(n)) rec.removed.add(n); });
    arr(m.modifiedFields).forEach(f => {
      if (f?.name && !rec.added.has(f.name) && !rec.removed.has(f.name)) {
        rec.modified.set(f.name, { name: f.name, changes: [...arr(f.changes)] });
      }
    });
    if (m.comment != null) rec.comment = m.comment;
  }
  for (const m of arr(overlayDiff.modifiedTables)) {
    if (!m?.id || addedTableSet.has(m.id)) continue;
    const rec = ensure(m.id);
    arr(m.addedFields).forEach(n => {
      rec.added.add(n);
      rec.removed.delete(n);
      rec.modified.delete(n);
    });
    arr(m.removedFields).forEach(n => {
      rec.added.delete(n);
      rec.modified.delete(n);
      rec.removed.add(n);
    });
    arr(m.modifiedFields).forEach(f => {
      if (!f?.name) return;
      rec.removed.delete(f.name);
      // 若该字段在基线对比中本来就是新增字段，保留「新增」标记，避免手动微调注释把它降级为「变更」。
      if (rec.added.has(f.name)) return;
      rec.modified.set(f.name, { name: f.name, changes: [...arr(f.changes)] });
    });
    if (m.comment != null) rec.comment = m.comment;
  }

  const modifiedTables = [];
  for (const rec of map.values()) {
    const out = {
      id: rec.id,
      addedFields: [...rec.added],
      removedFields: [...rec.removed],
      modifiedFields: [...rec.modified.values()],
    };
    if (rec.comment != null) out.comment = rec.comment;
    if (out.addedFields.length || out.removedFields.length || out.modifiedFields.length || out.comment != null) {
      modifiedTables.push(out);
    }
  }
  return { addedTables, removedTables, modifiedTables, addedRelations, removedRelations };
}

/** 规范化单条待决问题的备选选项（去重、最多 6 项、最多 1 个推荐项） */
function normalizeOpenQuestionOptionList(list) {
  const seen = new Set();
  let hasSuggested = false;
  return arr(list).map(item => {
    if (typeof item === 'string') {
      const label = item.trim();
      if (!label || seen.has(label)) return null;
      seen.add(label);
      return { label, desc: '', suggested: false };
    }
    if (!item || typeof item !== 'object') return null;
    const label = String(item.label ?? item.text ?? item.title ?? '').trim();
    if (!label || seen.has(label)) return null;
    seen.add(label);
    const wantsSuggested = !!(item.suggested || item.recommended);
    const suggested = wantsSuggested && !hasSuggested;
    if (suggested) hasSuggested = true;
    return {
      label,
      desc: String(item.desc ?? item.description ?? item.reason ?? '').trim(),
      suggested,
    };
  }).filter(Boolean).slice(0, 6);
}

/** 合并 openQuestions 与可选的 openQuestionOptions，保留原有顺序并兼容旧数据 */
function cleanOptionText(text) {
  return String(text ?? '')
    .trim()
    .replace(/^[，,；;、:\s：]+/, '')
    .replace(/[？?。！!；;，,\s]+$/, '')
    .trim();
}

function findTopLevelMatch(text, re) {
  const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  const matches = [];
  let m;
  while ((m = globalRe.exec(text)) !== null) {
    let d = 0;
    for (let i = 0; i < m.index; i += 1) {
      const ch = text[i];
      if (ch === '(' || ch === '（') d += 1;
      else if (ch === ')' || ch === '）') d = Math.max(0, d - 1);
    }
    if (d === 0) matches.push({ index: m.index, length: m[0].length, groups: m });
  }
  return matches;
}

function splitTrailingNote(raw) {
  const text = cleanOptionText(raw);
  if (!text) return { label: '', desc: '' };
  const last = text[text.length - 1];
  if (last !== ')' && last !== '）') return { label: text, desc: '' };
  const openCh = last === '）' ? '（' : '(';
  let depth = 0;
  let openIdx = -1;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === last) depth += 1;
    else if (ch === openCh) {
      depth -= 1;
      if (depth === 0) { openIdx = i; break; }
    }
  }
  if (openIdx <= 1) return { label: text, desc: '' };
  const label = cleanOptionText(text.slice(0, openIdx));
  const desc = cleanOptionText(text.slice(openIdx + 1, -1));
  if (!label || !desc) return { label: text, desc: '' };
  return { label, desc };
}

/**
 * 针对缺少 AI 结构化 openQuestionOptions 的旧版纯文本待决问题，
 * 从中文二选一（…还是…）或是否问句（…是否…）确定性提取可点选选项，
 * 不伪造 suggested 推荐标记，供界面直接提供按钮。
 */
export function deriveOpenQuestionOptions(question) {
  const q = cleanOptionText(question);
  if (!q) return [];

  // 1. 优先识别顶层「还是 / 抑或」（或含「是否」时的「，或者」）二选一问句
  let splitMatches = findTopLevelMatch(q, /(?:[，,；;\s]*)(?:还是|抑或)/);
  if (!splitMatches.length && /是否/.test(q)) {
    splitMatches = findTopLevelMatch(q, /(?:[，,；;]\s*)或者/);
  }
  if (splitMatches.length) {
    const cut = splitMatches[splitMatches.length - 1];
    const leftRaw = cleanOptionText(q.slice(0, cut.index));
    const rightRaw = cleanOptionText(q.slice(cut.index + cut.length));
    const prefMatches = findTopLevelMatch(leftRaw, /是否(?:需要|要)?|是(?:先|直接)?/);
    let optARaw = leftRaw;
    if (prefMatches.length) {
      const pm = prefMatches[prefMatches.length - 1];
      const tail = cleanOptionText(leftRaw.slice(pm.index + pm.length));
      if (tail) optARaw = tail;
    }
    const a = splitTrailingNote(optARaw);
    const b = splitTrailingNote(rightRaw);
    if (a.label && b.label && a.label !== b.label && a.label.length <= 80 && b.label.length <= 80) {
      return [
        { label: a.label, desc: a.desc, suggested: false },
        { label: b.label, desc: b.desc, suggested: false },
      ];
    }
  }

  // 2. 识别顶层「是否…」是非问句
  const ynMatches = findTopLevelMatch(q, /是否(需要|要|允许|保留|支持|启用|单独|将|把)?/);
  if (ynMatches.length) {
    const ym = ynMatches[ynMatches.length - 1];
    const verb = ym.groups[1] || '';
    const rest = splitTrailingNote(q.slice(ym.index + ym.length));
    if (rest.label && rest.label.length <= 80) {
      if (verb === '需要' || verb === '要') {
        const fullDesc = rest.desc ? `${rest.label}（${rest.desc}）` : rest.label;
        return [
          { label: '需要', desc: fullDesc, suggested: false },
          { label: '不需要', desc: '暂不增加该项', suggested: false },
        ];
      }
      if (verb === '将' || verb === '把') {
        return [
          { label: `${verb}${rest.label}`, desc: rest.desc, suggested: false },
          { label: '保持现状', desc: '暂不调整当前设计', suggested: false },
        ];
      }
      const pos = `${verb}${rest.label}`;
      return [
        { label: pos, desc: rest.desc, suggested: false },
        { label: `不${pos}`, desc: '', suggested: false },
      ];
    }
  }

  return [];
}

export function resolveOpenQuestionItems(c) {
  const byQuestion = new Map();
  const questions = [];
  const seen = new Set();
  const pushQuestion = q => {
    const text = String(q ?? '').trim();
    if (!text || seen.has(text)) return '';
    seen.add(text);
    questions.push(text);
    return text;
  };
  for (const item of arr(c?.openQuestionOptions)) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.question ?? item.text ?? '').trim();
    if (!key) continue;
    const why = String(item.why ?? item.reason ?? '').trim();
    const options = normalizeOpenQuestionOptionList(item.options ?? item.choices);
    if (!byQuestion.has(key)) byQuestion.set(key, { question: key, why, options });
  }
  for (const entry of arr(c?.openQuestions)) {
    if (typeof entry === 'string') {
      pushQuestion(entry);
    } else if (entry && typeof entry === 'object') {
      const q = pushQuestion(entry.question ?? entry.text ?? '');
      if (q && !byQuestion.has(q)) {
        byQuestion.set(q, {
          question: q,
          why: String(entry.why ?? entry.reason ?? '').trim(),
          options: normalizeOpenQuestionOptionList(entry.options ?? entry.choices),
        });
      }
    }
  }
  for (const key of byQuestion.keys()) pushQuestion(key);
  return questions.map(q => {
    const existing = byQuestion.get(q) || { question: q, why: '', options: [] };
    if (existing.options.length) return existing;
    const derived = deriveOpenQuestionOptions(q);
    return derived.length ? { ...existing, options: derived, derived: true } : existing;
  });
}

/** 规范化并裁剪待决问题草稿：仅保留仍存在于当前问题列表且非空的选项/自定义文本 */
export function normalizeOpenQuestionDrafts(raw, items) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(items) || !items.length) return {};
  const out = {};
  for (const item of items) {
    const q = item?.question;
    if (!q) continue;
    const entry = raw[q];
    if (!entry || typeof entry !== 'object') continue;
    const options = Array.isArray(item.options) ? item.options : [];
    let optionIndex = null;
    let optionLabel = '';
    const rawLabel = typeof entry.optionLabel === 'string' ? entry.optionLabel.trim() : '';
    if (rawLabel && options.length) {
      const byLabel = options.findIndex(o => String(o?.label ?? '').trim() === rawLabel);
      if (byLabel >= 0) {
        optionIndex = byLabel;
        optionLabel = String(options[byLabel].label ?? '');
      }
    }
    if (optionIndex === null && Number.isInteger(entry.optionIndex) && entry.optionIndex >= 0 && entry.optionIndex < options.length) {
      optionIndex = entry.optionIndex;
      optionLabel = String(options[optionIndex].label ?? '');
    }
    const custom = optionIndex === null && typeof entry.custom === 'string' ? entry.custom : '';
    if (optionIndex === null && !custom.trim()) continue;
    out[q] = { optionIndex, optionLabel, custom };
  }
  return out;
}

/** 将用户在待决问题中点选/填写的决策汇总为「调整设计」指令 */
export function buildOpenQuestionsAdjustPrompt(decisions) {
  const list = arr(decisions)
    .map(d => ({ q: String(d?.question || '').trim(), a: String(d?.answer || '').trim() }))
    .filter(d => d.q && d.a);
  if (!list.length) return '';
  const items = list.map((d, i) => `${i + 1}. ${d.q} → ${d.a}`).join('；');
  return `请按以下已确认的待决问题决策调整表设计（同步更新字段、索引、注释与关联；不影响表结构则保持原样），并从 openQuestions 和 openQuestionOptions 中移除已解决的问题：${items}`;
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

const DDL_TOKEN_RE = /(--.*)|('(?:\\.|''|[^'\\])*'|'(?:''|[^'])*')|(`(?:``|[^`])*`|"(?:""|[^"])*")|\b(CREATE|ALTER|TABLE|ADD|DROP|MODIFY|COLUMN|TYPE|SET|IF|EXISTS|PRIMARY|KEY|UNIQUE|CONSTRAINT|ON|NULL|NOT|DEFAULT|AUTO_INCREMENT|COMMENT|ENGINE|CHARSET|IS|INDEX|BIGSERIAL|SMALLSERIAL|SERIAL)\b|\b(BIGINT|UNSIGNED|TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|DECIMAL|NUMERIC|DOUBLE|PRECISION|FLOAT|REAL|VARCHAR|CHAR|DATETIME|TIMESTAMP|TIMESTAMPTZ|TEXT|MEDIUMTEXT|LONGTEXT|BOOLEAN|JSON|JSONB|BYTEA|UUID)\b|\b(\d+)\b/g;

/** DDL 语法着色（单遍词法切分，逐 token HTML 转义，彻底避免 `&#39;` 被数字着色破坏且保持 XSS 安全） */
export function highlightDdl(sql) {
  return String(sql ?? '').split('\n').map(line => {
    DDL_TOKEN_RE.lastIndex = 0;
    let html = '';
    let last = 0;
    let m;
    while ((m = DDL_TOKEN_RE.exec(line)) !== null) {
      if (m.index > last) html += escapeHtml(line.slice(last, m.index));
      const [full, cm, str, ident, kw, ty, num] = m;
      if (cm !== undefined) html += `<span class="cm">${escapeHtml(cm)}</span>`;
      else if (str !== undefined) html += `<span class="str">${escapeHtml(str)}</span>`;
      else if (ident !== undefined) html += escapeHtml(ident);
      else if (kw !== undefined) html += `<span class="kw">${escapeHtml(kw)}</span>`;
      else if (ty !== undefined) html += `<span class="ty">${escapeHtml(ty)}</span>`;
      else if (num !== undefined) html += `<span class="num">${escapeHtml(num)}</span>`;
      else html += escapeHtml(full);
      last = m.index + full.length;
    }
    if (last < line.length) html += escapeHtml(line.slice(last));
    return `<span class="ddl-line">${html || ' '}</span>`;
  }).join('\n');
}

/* ---------------- ER 节点尺寸与自动布局 ---------------- */

/** 节点内展示的字段行（默认 PK / REF / UK 优先；preserveOrder 为真时保持 table.fields 顺序）；h 给定时按高度动态计算行数 */
export function nodeRows(t, h = null, refs = new Set(), opts = {}) {
  const fields = arr(t.fields);
  const keyFirst = f => (f.pk ? 0 : refs.has(f.name) ? 1 : f.unique ? 2 : 3);
  let maxRows = ER.MAX_ROWS;
  if (h != null) {
    const fit = Math.floor((h - ER.HEAD - 6) / ER.ROW);
    maxRows = fields.length > fit ? Math.max(1, fit - 1) : fit;
  }
  const ordered = opts?.preserveOrder ? fields : [...fields].sort((a, b) => keyFirst(a) - keyFirst(b));
  const shown = ordered.slice(0, Math.max(0, maxRows));
  return { shown, more: Math.max(0, fields.length - shown.length) };
}

export function autoHeight(t, refs = new Set(), opts = {}) {
  const { shown, more } = nodeRows(t, null, refs, opts);
  const extraLines = Number(opts?.extraLines) > 0 ? Number(opts.extraLines) : 0;
  return ER.HEAD + shown.length * ER.ROW + (more > 0 ? 14 : 0) + extraLines * 14 + 6;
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
  const change = normalizeFieldChange(partial.change);
  return {
    name: String(partial.name || 'new_field'),
    type: String(partial.type || 'VARCHAR(64)'),
    nullable: partial.nullable == null ? !pk : !!partial.nullable,
    default: partial.default == null ? '' : String(partial.default),
    pk,
    autoIncrement: !!partial.autoIncrement,
    unique: !!partial.unique,
    comment: String(partial.comment || ''),
    ...(change ? { change } : {}),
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
