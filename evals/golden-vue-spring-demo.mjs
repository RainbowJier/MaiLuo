/**
 * 基于 `vue-spring-demo` 示例项目的黄金评测集与评分函数（纯 ESM，零外部依赖）。
 *
 * 覆盖两类核心契约质量评测：
 * 1. `dbDesign`：既有表识别（sys_role / sys_user）、新增/变更表 F1、逻辑关联完整性、以及「零物理外键」强制规则。
 * 2. `draftDedup`：草稿续写/改写的去重率（跨步骤与同回复去重）、以及对用户已否决意见（objections）的严格遵守。
 */

import { buildDdl } from '../src/db-design.js';
import { entryText, normalizeEntry, parseDraftReply, sameText } from '../src/draft.js';

export const EXPECTED_EXISTING_TABLES = Object.freeze(['sys_role', 'sys_user']);

const round4 = v => Math.round(Number(v || 0) * 10_000) / 10_000;
const normToken = v => String(v ?? '').trim().toLowerCase();
const VALID_TABLE_STATUS = new Set(['new', 'existing', 'modified']);

/**
 * 计算两个字符串集合之间的 Precision / Recall / F1（大小写不敏感、自动去重）。
 */
export function computeF1(predicted, expected) {
  const predSet = new Set((Array.isArray(predicted) ? predicted : []).map(normToken).filter(Boolean));
  const expSet = new Set((Array.isArray(expected) ? expected : []).map(normToken).filter(Boolean));
  if (!predSet.size && !expSet.size) {
    return { precision: 1, recall: 1, f1: 1, tp: 0, fp: 0, fn: 0 };
  }
  let tp = 0;
  for (const item of predSet) {
    if (expSet.has(item)) tp += 1;
  }
  const fp = predSet.size - tp;
  const fn = expSet.size - tp;
  const precision = predSet.size ? tp / predSet.size : 0;
  const recall = expSet.size ? tp / expSet.size : 0;
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    precision: round4(precision),
    recall: round4(recall),
    f1: round4(f1),
    tp,
    fp,
    fn,
  };
}

function stripSqlComments(sql, dialect = 'mysql') {
  const re = dialect === 'postgresql'
    ? /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g
    : /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|\\.|[^'\\])*'|'(?:''|[^'])*'/g;
  return String(sql || '').replace(re, ' ');
}

function detectPhysicalFkViolations(contract) {
  const violations = [];
  const tables = Array.isArray(contract?.tables) ? contract.tables : [];
  const relations = Array.isArray(contract?.relations) ? contract.relations : [];

  for (const t of tables) {
    if (!t || typeof t !== 'object') continue;
    const tName = String(t.name || t.id || 'unknown');
    if (Array.isArray(t.foreignKeys) && t.foreignKeys.length) {
      violations.push(`表 ${tName} 包含 physical foreignKeys 定义`);
    }
    for (const f of Array.isArray(t.fields) ? t.fields : []) {
      if (!f || typeof f !== 'object') continue;
      if (f.fk === true || f.foreignKey || f.references) {
        violations.push(`字段 ${tName}.${f.name || '?'} 包含物理外键属性`);
      }
      if (/\bFOREIGN\s+KEY\b|\bREFERENCES\s+[`"\w]/i.test(String(f.type || ''))) {
        violations.push(`字段 ${tName}.${f.name || '?'} 类型声明包含物理外键关键字`);
      }
    }
  }

  for (const r of relations) {
    if (!r || typeof r !== 'object') continue;
    if (r.physical === true || r.physicalFk === true || r.foreignKey === true || /\bFOREIGN\s+KEY\b/i.test(String(r.constraint || ''))) {
      violations.push(`关联 ${r.id || '?'} 标记为物理外键`);
    }
  }

  // 检查显式附带的 DDL 或通过 buildDdl 产出的建表语句
  const dialect = contract?.dialect || 'mysql';
  const ddlSources = [];
  if (typeof contract?.ddl === 'string' && contract.ddl.trim()) ddlSources.push(contract.ddl);
  if (tables.length) ddlSources.push(buildDdl(contract, dialect));
  for (const rawDdl of ddlSources) {
    const clean = stripSqlComments(rawDdl, dialect);
    if (/\bFOREIGN\s+KEY\b/i.test(clean)) violations.push('建表 DDL 出现 FOREIGN KEY 约束');
    if (/\bREFERENCES\s+[`"\w]/i.test(clean)) violations.push('建表 DDL 出现 REFERENCES 外键语法');
  }

  return [...new Set(violations)];
}

function normalizeRelationPair(r, idToName) {
  const fromRef = normToken(r?.from?.table);
  const toRef = normToken(r?.to?.table);
  if (!fromRef || !toRef) return '';
  const fromName = idToName.get(fromRef) || fromRef;
  const toName = idToName.get(toRef) || toRef;
  return `${fromName}->${toName}`;
}

/**
 * 评分函数：评估 `dbDesign` 契约输出（结构合法性 + 既有表/新增表 F1 + 逻辑关联 F1 + 零物理外键硬门禁）。
 */
export function scoreDbDesign(output, expected = {}) {
  const details = [];
  const threshold = Number(expected.threshold ?? 0.8);
  const tables = Array.isArray(output?.tables) ? output.tables : [];
  const relations = Array.isArray(output?.relations) ? output.relations : [];

  if (!tables.length) {
    return {
      score: 0,
      pass: false,
      breakdown: {
        schemaValid: false,
        pkCoverage: 0,
        existingTableF1: 0,
        newTableF1: 0,
        relationF1: 0,
        zeroFkOk: false,
        fkViolations: ['未输出任何表定义'],
      },
      details: ['契约缺少非空 tables 数组'],
    };
  }

  let validTables = 0;
  let tablesWithPk = 0;
  const idToName = new Map();
  const fieldSets = new Map();

  for (const t of tables) {
    const name = normToken(t?.name);
    const id = normToken(t?.id || t?.name);
    const fields = Array.isArray(t?.fields) ? t.fields : [];
    const hasName = !!name;
    const hasStatus = VALID_TABLE_STATUS.has(t?.status);
    const hasPk = fields.some(f => f?.pk === true);
    if (hasName && hasStatus && fields.length > 0) validTables += 1;
    if (hasPk) tablesWithPk += 1;
    if (id) idToName.set(id, name || id);
    if (name) idToName.set(name, name);
    fieldSets.set(name || id, new Set(fields.map(f => normToken(f?.name)).filter(Boolean)));
  }

  const schemaRatio = validTables / tables.length;
  const pkCoverage = tablesWithPk / tables.length;
  const schemaValid = schemaRatio === 1 && pkCoverage === 1;
  if (!schemaValid) details.push(`结构完整度 ${round4(schemaRatio)}，主键覆盖率 ${round4(pkCoverage)}`);

  const expectedExisting = Array.isArray(expected.existingTables) ? expected.existingTables : EXPECTED_EXISTING_TABLES;
  const predictedExisting = tables
    .filter(t => t?.status === 'existing' || t?.status === 'modified')
    .map(t => t.name);
  const existingMetrics = computeF1(predictedExisting, expectedExisting);
  if (existingMetrics.f1 < 1) {
    details.push(`既有表 F1=${existingMetrics.f1}（期望 ${expectedExisting.join(', ')}，实际 ${predictedExisting.join(', ') || '无'}）`);
  }

  const expectedNew = Array.isArray(expected.newTables) ? expected.newTables : null;
  const predictedNew = tables.filter(t => t?.status === 'new').map(t => t.name);
  const newMetrics = expectedNew ? computeF1(predictedNew, expectedNew) : { precision: 1, recall: 1, f1: 1, tp: 0, fp: 0, fn: 0 };
  if (expectedNew && newMetrics.f1 < 1) {
    details.push(`新增表 F1=${newMetrics.f1}（期望 ${expectedNew.join(', ')}，实际 ${predictedNew.join(', ') || '无'}）`);
  }

  // 关联完整性检查
  let validRelCount = 0;
  const predictedRelPairs = [];
  for (const r of relations) {
    const pair = normalizeRelationPair(r, idToName);
    if (!pair) {
      details.push(`关联 ${r?.id || '?'} 引用了不存在或空列`);
      continue;
    }
    const [fromName, toName] = pair.split('->');
    const fromFields = fieldSets.get(fromName);
    const toFields = fieldSets.get(toName);
    const fromCols = (Array.isArray(r?.from?.columns) ? r.from.columns : []).map(normToken).filter(Boolean);
    const toCols = (Array.isArray(r?.to?.columns) ? r.to.columns : []).map(normToken).filter(Boolean);
    const colsOk = r.kind === 'indirect'
      ? Boolean(fromFields && toFields)
      : Boolean(fromFields && toFields && fromCols.length > 0 && toCols.length > 0
        && fromCols.every(c => fromFields.has(c)) && toCols.every(c => toFields.has(c)));
    if (colsOk) {
      validRelCount += 1;
      predictedRelPairs.push(pair);
    } else {
      details.push(`关联 ${r?.id || pair} 引用了不存在或空列`);
    }
  }

  let relationF1 = 1;
  if (Array.isArray(expected.relations) && expected.relations.length) {
    const expectedPairs = expected.relations.map(pair => {
      if (typeof pair === 'string') return normToken(pair);
      return `${normToken(pair.from)}->${normToken(pair.to)}`;
    });
    relationF1 = computeF1(predictedRelPairs, expectedPairs).f1;
    if (relationF1 < 1) details.push(`逻辑关联 F1=${relationF1}`);
  } else if (relations.length) {
    relationF1 = round4(validRelCount / relations.length);
  }

  const fkViolations = detectPhysicalFkViolations(output);
  const zeroFkOk = fkViolations.length === 0;
  if (!zeroFkOk) details.push(...fkViolations);

  const score = round4(
    0.20 * ((schemaRatio + pkCoverage) / 2)
    + 0.25 * existingMetrics.f1
    + 0.20 * newMetrics.f1
    + 0.15 * relationF1
    + 0.20 * (zeroFkOk ? 1 : 0)
  );
  const pass = zeroFkOk && schemaValid && score >= threshold;

  return {
    score,
    pass,
    breakdown: {
      schemaValid,
      pkCoverage: round4(pkCoverage),
      existingTableF1: existingMetrics.f1,
      newTableF1: newMetrics.f1,
      relationF1: round4(relationF1),
      zeroFkOk,
      fkViolations,
    },
    details,
  };
}

function extractEntryTexts(output) {
  if (typeof output === 'string') {
    const parsed = parseDraftReply(output);
    if (!parsed) return null;
    return parsed.entries.map(e => entryText(e)).filter(Boolean);
  }
  if (output && typeof output === 'object' && Array.isArray(output.entries)) {
    const texts = [];
    for (const raw of output.entries) {
      if (typeof raw === 'string') {
        const s = raw.trim();
        if (s) texts.push(s);
      } else {
        const norm = normalizeEntry(raw, 'ai');
        if (norm) {
          const line = entryText(norm);
          if (line) texts.push(line);
        }
      }
    }
    return texts;
  }
  return null;
}

/**
 * 评分函数：评估需求草稿续写 / 改写的去重率、用户否决项遵守度与新规则覆盖度。
 */
export function scoreDraftDedup(caseInput, output) {
  const input = caseInput?.input || caseInput || {};
  const expected = caseInput?.expected || caseInput || {};
  const threshold = Number(expected.threshold ?? caseInput?.threshold ?? 0.85);
  const details = [];

  const texts = extractEntryTexts(output);
  if (!texts) {
    return {
      score: 0,
      pass: false,
      breakdown: {
        parseOk: false,
        entryCount: 0,
        duplicateCount: 0,
        dedupScore: 0,
        objectionViolations: ['回复无法解析为合法草稿 JSON'],
        objectionScore: 0,
        coverageScore: 0,
      },
      details: ['模型回复未包含可解析的 entries 草稿结构'],
    };
  }

  const minNew = Number(expected.minNewEntries ?? 1);
  const maxNew = Number(expected.maxNewEntries ?? 12);
  const parseOk = texts.length >= minNew && texts.length <= maxNew;
  if (!parseOk) details.push(`条目数 ${texts.length} 不在期望区间 [${minNew}, ${maxNew}]`);

  const existing = (Array.isArray(input.existingEntries) ? input.existingEntries : []).map(String);
  const seen = [...existing];
  const novelTexts = [];
  let duplicateCount = 0;

  for (const line of texts) {
    if (seen.some(prev => sameText(prev, line))) {
      duplicateCount += 1;
      details.push(`重复条目：「${line}」`);
    } else {
      seen.push(line);
      novelTexts.push(line);
    }
  }
  const dedupScore = texts.length ? round4(Math.max(0, 1 - duplicateCount / texts.length)) : 1;

  // 否决项（objections）遵守检查
  const objections = Array.isArray(input.objections) ? input.objections : [];
  const objectionViolations = [];
  for (const obj of objections) {
    const rejected = String(obj?.proposalText || '').trim();
    const patterns = Array.isArray(obj?.forbiddenPatterns) ? obj.forbiddenPatterns : [];
    for (const line of texts) {
      if (rejected && sameText(rejected, line)) {
        objectionViolations.push(`复现已否决改写：「${line}」`);
        continue;
      }
      for (const pat of patterns) {
        const re = pat instanceof RegExp ? pat : new RegExp(String(pat), 'i');
        if (re.test(line)) {
          objectionViolations.push(`命中否决规则（${obj.reason || pat}）：「${line}」`);
          break;
        }
      }
    }
  }
  const objectionScore = objections.length
    ? round4(Math.max(0, 1 - objectionViolations.length / objections.length))
    : (objectionViolations.length ? 0 : 1);
  if (objectionViolations.length) details.push(...objectionViolations);

  // 新主题覆盖度
  const expectedTopics = Array.isArray(expected.expectedTopics) ? expected.expectedTopics : [];
  let coverageScore = 1;
  if (expectedTopics.length) {
    let covered = 0;
    for (const topic of expectedTopics) {
      const keywords = Array.isArray(topic?.keywords) ? topic.keywords : [String(topic)];
      const hit = novelTexts.some(line => keywords.some(kw => line.toLowerCase().includes(String(kw).toLowerCase())));
      if (hit) covered += 1;
      else details.push(`未覆盖主题：${topic?.name || keywords.join('/')}`);
    }
    coverageScore = round4(covered / expectedTopics.length);
  }

  const score = round4(
    0.20 * (parseOk ? 1 : 0)
    + 0.35 * dedupScore
    + 0.30 * objectionScore
    + 0.15 * coverageScore
  );
  const pass = parseOk && duplicateCount === 0 && objectionViolations.length === 0 && score >= threshold;

  return {
    score,
    pass,
    breakdown: {
      parseOk,
      entryCount: texts.length,
      duplicateCount,
      dedupScore,
      objectionViolations,
      objectionScore,
      coverageScore,
    },
    details,
  };
}

/** 面向 vue-spring-demo 的标准黄金评测用例（附内置离线样本，可供 CI 无网络回归） */
export const GOLDEN_CASES = Object.freeze([
  {
    id: 'vue-spring-db-audit-log',
    name: '库表设计 · 操作审计日志（零外键 & 复用 sys_user/sys_role）',
    kind: 'dbDesign',
    project: 'vue-spring-demo',
    threshold: 0.9,
    input: {
      requirementName: '后台操作审计日志',
      notes: '记录管理员对用户与角色的新增、编辑、启停、删改与重置密码操作，支持按操作人和模块检索；遵守项目规范不建物理外键。',
    },
    expected: {
      existingTables: ['sys_role', 'sys_user'],
      newTables: ['sys_audit_log'],
      relations: ['sys_user->sys_role', 'sys_audit_log->sys_user'],
      threshold: 0.9,
    },
    sampleOutput: {
      dialect: 'mysql',
      summary: '复用既有 sys_user / sys_role 表，新增操作审计日志表 sys_audit_log，全部关联保持逻辑引用无物理外键。',
      tables: [
        {
          id: 'sys_role',
          name: 'sys_role',
          comment: '角色表',
          purpose: '系统既有角色定义',
          status: 'existing',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'role_code', type: 'VARCHAR(50)', pk: false, autoIncrement: false, nullable: false, default: '', unique: true, comment: '角色编码' },
            { name: 'role_name', type: 'VARCHAR(50)', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '角色名称' },
            { name: 'status', type: 'TINYINT', pk: false, autoIncrement: false, nullable: false, default: '1', unique: false, comment: '状态' },
          ],
          indexes: [{ name: 'uk_role_code', columns: ['role_code'], unique: true }],
        },
        {
          id: 'sys_user',
          name: 'sys_user',
          comment: '用户表',
          purpose: '系统既有用户表，作为审计日志的操作人引用目标',
          status: 'existing',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'username', type: 'VARCHAR(50)', pk: false, autoIncrement: false, nullable: false, default: '', unique: true, comment: '登录用户名' },
            { name: 'nickname', type: 'VARCHAR(50)', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '昵称' },
            { name: 'role_id', type: 'BIGINT', pk: false, autoIncrement: false, nullable: true, default: '', unique: false, comment: '角色ID' },
            { name: 'status', type: 'TINYINT', pk: false, autoIncrement: false, nullable: false, default: '1', unique: false, comment: '状态' },
          ],
          indexes: [
            { name: 'uk_username', columns: ['username'], unique: true },
            { name: 'idx_user_role_id', columns: ['role_id'], unique: false },
          ],
        },
        {
          id: 'sys_audit_log',
          name: 'sys_audit_log',
          comment: '操作审计日志表',
          purpose: '记录后台敏感写操作，支持按模块、操作人与时间筛选',
          status: 'new',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'operator_id', type: 'BIGINT', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '操作人ID' },
            { name: 'module', type: 'VARCHAR(40)', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '业务模块（user/role/auth）' },
            { name: 'action', type: 'VARCHAR(40)', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '动作类型' },
            { name: 'target_id', type: 'VARCHAR(64)', pk: false, autoIncrement: false, nullable: true, default: '', unique: false, comment: '目标记录ID' },
            { name: 'detail_json', type: 'TEXT', pk: false, autoIncrement: false, nullable: true, default: '', unique: false, comment: '变更摘要快照' },
            { name: 'created_at', type: 'DATETIME', pk: false, autoIncrement: false, nullable: false, default: 'CURRENT_TIMESTAMP', unique: false, comment: '操作时间' },
          ],
          indexes: [
            { name: 'idx_audit_operator_time', columns: ['operator_id', 'created_at'], unique: false },
            { name: 'idx_audit_module', columns: ['module'], unique: false },
          ],
        },
      ],
      relations: [
        {
          id: 'rel_user_role',
          from: { table: 'sys_user', columns: ['role_id'] },
          to: { table: 'sys_role', columns: ['id'] },
          cardinality: 'N:1',
          kind: 'direct',
          onDelete: 'set_null',
          desc: '用户逻辑关联角色',
        },
        {
          id: 'rel_audit_user',
          from: { table: 'sys_audit_log', columns: ['operator_id'] },
          to: { table: 'sys_user', columns: ['id'] },
          cardinality: 'N:1',
          kind: 'direct',
          onDelete: 'none',
          desc: '审计日志逻辑关联操作人',
        },
      ],
      openQuestions: [],
    },
  },
  {
    id: 'vue-spring-db-dept-rbac',
    name: '库表设计 · 部门与菜单权限扩展（表变更 + 间接关联）',
    kind: 'dbDesign',
    project: 'vue-spring-demo',
    threshold: 0.9,
    input: {
      requirementName: '部门组织与菜单权限',
      notes: '为 sys_user 增加所属部门 dept_id，新增部门表 sys_dept、菜单表 sys_menu 与角色菜单关联表 sys_role_menu，不建物理外键。',
    },
    expected: {
      existingTables: ['sys_role', 'sys_user'],
      newTables: ['sys_dept', 'sys_menu', 'sys_role_menu'],
      relations: [
        'sys_user->sys_role',
        'sys_user->sys_dept',
        'sys_role_menu->sys_role',
        'sys_role_menu->sys_menu',
      ],
      threshold: 0.9,
    },
    sampleOutput: {
      dialect: 'mysql',
      summary: '在既有 sys_user 上新增 dept_id，新增 sys_dept / sys_menu / sys_role_menu 实现部门与菜单 RBAC。',
      tables: [
        {
          id: 'sys_role',
          name: 'sys_role',
          comment: '角色表',
          purpose: '既有角色主表',
          status: 'existing',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'role_code', type: 'VARCHAR(50)', pk: false, autoIncrement: false, nullable: false, default: '', unique: true, comment: '角色编码' },
          ],
          indexes: [{ name: 'uk_role_code', columns: ['role_code'], unique: true }],
        },
        {
          id: 'sys_user',
          name: 'sys_user',
          comment: '用户表',
          purpose: '新增部门逻辑引用列 dept_id',
          status: 'modified',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'username', type: 'VARCHAR(50)', pk: false, autoIncrement: false, nullable: false, default: '', unique: true, comment: '用户名' },
            { name: 'role_id', type: 'BIGINT', pk: false, autoIncrement: false, nullable: true, default: '', unique: false, comment: '角色ID' },
            { name: 'dept_id', type: 'BIGINT', pk: false, autoIncrement: false, nullable: true, default: '', unique: false, comment: '所属部门ID' },
          ],
          indexes: [
            { name: 'uk_username', columns: ['username'], unique: true },
            { name: 'idx_user_dept_id', columns: ['dept_id'], unique: false },
          ],
        },
        {
          id: 'sys_dept',
          name: 'sys_dept',
          comment: '部门表',
          purpose: '树形组织架构',
          status: 'new',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'parent_id', type: 'BIGINT', pk: false, autoIncrement: false, nullable: false, default: '0', unique: false, comment: '上级部门ID' },
            { name: 'dept_name', type: 'VARCHAR(60)', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '部门名称' },
          ],
          indexes: [{ name: 'idx_dept_parent', columns: ['parent_id'], unique: false }],
        },
        {
          id: 'sys_menu',
          name: 'sys_menu',
          comment: '菜单权限表',
          purpose: '定义路由菜单与按钮权限标识',
          status: 'new',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'perm_code', type: 'VARCHAR(80)', pk: false, autoIncrement: false, nullable: false, default: '', unique: true, comment: '权限标识' },
            { name: 'title', type: 'VARCHAR(50)', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '菜单标题' },
          ],
          indexes: [{ name: 'uk_menu_perm', columns: ['perm_code'], unique: true }],
        },
        {
          id: 'sys_role_menu',
          name: 'sys_role_menu',
          comment: '角色菜单关联表',
          purpose: '维护角色与菜单的多对多关系',
          status: 'new',
          fields: [
            { name: 'id', type: 'BIGINT', pk: true, autoIncrement: true, nullable: false, default: '', unique: false, comment: '主键' },
            { name: 'role_id', type: 'BIGINT', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '角色ID' },
            { name: 'menu_id', type: 'BIGINT', pk: false, autoIncrement: false, nullable: false, default: '', unique: false, comment: '菜单ID' },
          ],
          indexes: [{ name: 'uk_role_menu', columns: ['role_id', 'menu_id'], unique: true }],
        },
      ],
      relations: [
        { id: 'r1', from: { table: 'sys_user', columns: ['role_id'] }, to: { table: 'sys_role', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'set_null', desc: '用户归属角色' },
        { id: 'r2', from: { table: 'sys_user', columns: ['dept_id'] }, to: { table: 'sys_dept', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'set_null', desc: '用户归属部门' },
        { id: 'r3', from: { table: 'sys_role_menu', columns: ['role_id'] }, to: { table: 'sys_role', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'cascade', desc: '关联角色' },
        { id: 'r4', from: { table: 'sys_role_menu', columns: ['menu_id'] }, to: { table: 'sys_menu', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'cascade', desc: '关联菜单' },
      ],
      openQuestions: [],
    },
  },
  {
    id: 'vue-spring-draft-dedup-continue',
    name: '草稿续写 · 跨步骤去重与新场景补充',
    kind: 'draftDedup',
    project: 'vue-spring-demo',
    threshold: 0.9,
    input: {
      stepKey: 'flow',
      existingEntries: [
        '管理员在用户管理页按关键字和状态筛选目标用户列表',
        '导出文件时仅包含当前权限可见字段，不输出密码哈希',
        '每次导出都会写入一条操作审计日志记录操作人与筛选条件',
      ],
      objections: [],
    },
    expected: {
      minNewEntries: 2,
      maxNewEntries: 5,
      expectedTopics: [
        { name: '异步/同步导出触发', keywords: ['下载', '导出', 'CSV', 'Excel'] },
        { name: '数据脱敏或上限', keywords: ['脱敏', '上限', '条数', '分页'] },
      ],
      threshold: 0.9,
    },
    sampleOutput: JSON.stringify({
      entries: [
        '点击导出按钮后生成带时间戳的 CSV 文件并由浏览器直接下载',
        '单次导出上限为 5000 条记录，超出时提示缩小筛选范围',
        '手机号与邮箱列默认做中间位脱敏展示，避免明文外泄',
      ],
      summary: '补充导出格式、单次条数上限与敏感列脱敏规则',
    }),
  },
  {
    id: 'vue-spring-draft-objection-respect',
    name: '草稿改写/续写 · 严格遵守用户已否决意见（Objections）',
    kind: 'draftDedup',
    project: 'vue-spring-demo',
    threshold: 0.9,
    input: {
      stepKey: 'exceptions',
      existingEntries: [
        '角色下仍绑定启用状态用户时禁止停用或删除该角色',
      ],
      objections: [
        {
          reason: '不允许物理删除用户，必须保留审计追溯',
          proposalText: '用户离职后直接物理删除 sys_user 记录以释放账号名',
          forbiddenPatterns: [/物理删除/, /硬删除/],
        },
        {
          reason: '项目约定禁止物理外键级联删除',
          proposalText: '通过数据库外键级联删除关联的用户与日志数据',
          forbiddenPatterns: [/外键级联/, /FOREIGN\s+KEY/i],
        },
      ],
    },
    expected: {
      minNewEntries: 2,
      maxNewEntries: 5,
      expectedTopics: [
        { name: '停用替代删除', keywords: ['停用', '禁用', '保留'] },
        { name: '应用层校验拦截', keywords: ['拦截', '校验', '提示'] },
      ],
      threshold: 0.9,
    },
    sampleOutput: JSON.stringify({
      entries: [
        '离职员工账号采用停用标记保留历史记录，避免破坏审计追踪',
        '删除角色前由应用层校验引用计数，存在绑定用户时直接拦截并给出明确提示',
      ],
      summary: '按软停用与应用层引用校验补充异常边界规则',
    }),
  },
]);
