/**
 * Deterministic context compiler for MaiLuo workflow stages.
 *
 * Extracts structured decisions from discussion drafts, compiles compact summaries
 * of upstream stage contracts (including database and code designs for downstream
 * stages and `existingSchema` for `dbDesign`), and enforces a
 * deterministic character/token budget by section priority.
 */

import { STAGE_REGISTRY } from './contracts.mjs';

const DEFAULT_STEPS = [
  { key: 'goal', title: '需求目标' },
  { key: 'flow', title: '主流程场景' },
  { key: 'exceptions', title: '异常与边界' },
  { key: 'nonfunc', title: '非功能约束' },
];

const DB_DIALECT_LABEL = {
  mysql: 'MySQL 8.0',
  postgresql: 'PostgreSQL 16',
};

const DB_STATUS_LABEL = {
  new: '新增',
  existing: '复用现有',
  modified: '改造现有',
};

const SEP = '\n\n';
const TRUNC_MARKER = '\n…[已截断]';

/* ---------------- Helpers ---------------- */

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const joinsWithSpace = (a, b) => /[A-Za-z0-9)%]$/.test(a) && /^[A-Za-z0-9(]/.test(b);
const joinText = (a, b) => (joinsWithSpace(a, b) ? `${a} ${b}` : a + b);

function isOpenSlot(slot) {
  return !slot || typeof slot.answer !== 'string' || !slot.answer.trim();
}

function renderEntryParts(parts) {
  let out = '';
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!part) continue;
    let piece = '';
    if (typeof part === 'string') {
      piece = part;
    } else if (typeof part.text === 'string') {
      piece = part.text;
    } else if (isObject(part.slot)) {
      const slot = part.slot;
      if (!isOpenSlot(slot)) piece = slot.answer.trim();
      else if (slot.value) piece = `${slot.value}（待确认）`;
      else piece = `待确认（${slot.question || '未命名决策'}）`;
    }
    if (piece) out = out ? joinText(out, piece) : piece;
  }
  return out.trim();
}

function unwrapStageData(stages, key) {
  const slot = stages?.[key];
  if (!isObject(slot)) return null;
  if (Object.hasOwn(slot, 'data')) {
    return isObject(slot.data) ? slot.data : null;
  }
  return slot;
}

function clipWithMarker(text, maxLen, marker = TRUNC_MARKER) {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= marker.length) return text.slice(0, maxLen);
  return text.slice(0, maxLen - marker.length).trimEnd() + marker;
}

/**
 * Deterministic token estimator calibrated for mixed CJK and ASCII/code text.
 */
export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const nonCjk = text.length - cjk;
  return Math.ceil(cjk * 0.7 + nonCjk * 0.25);
}

/* ---------------- 1. Structured Draft Summary Compiler ---------------- */

/**
 * Extract structured decisions from discussion drafts:
 * confirmed entries, slot decisions (`question + why + answer`), open slots,
 * and rejected rewrite `objections`, plus a rich rendered text representation.
 */
export function compileDraftSummary(draft, steps) {
  if (!isObject(draft)) {
    return {
      sections: [],
      confirmedEntries: [],
      pendingEntries: [],
      decisions: [],
      openSlots: [],
      objections: [],
      text: '',
    };
  }

  const baseSteps = Array.isArray(steps) && steps.length > 0 ? steps : DEFAULT_STEPS;
  const stepList = [...baseSteps];
  const knownKeys = new Set(stepList.map(st => st.key));
  for (const extraKey of Object.keys(draft)) {
    if (!knownKeys.has(extraKey)) {
      stepList.push({ key: extraKey, title: extraKey });
      knownKeys.add(extraKey);
    }
  }

  const sections = [];
  const confirmedEntries = [];
  const pendingEntries = [];
  const decisions = [];
  const openSlots = [];
  const objections = [];

  for (const stepDef of stepList) {
    const stepData = draft[stepDef.key];
    if (!isObject(stepData)) continue;

    const rawEntries = Array.isArray(stepData.entries) ? stepData.entries : [];
    const proposals = isObject(stepData.proposals) ? stepData.proposals : {};
    const stepEntries = [];

    for (const entry of rawEntries) {
      if (!isObject(entry)) continue;
      const parts = Array.isArray(entry.parts) ? entry.parts : [];
      const text = renderEntryParts(parts);
      if (!text) continue;

      const entryDecisions = [];
      const entryOpenSlots = [];

      for (const part of parts) {
        if (!isObject(part?.slot)) continue;
        const slot = part.slot;
        const question = String(slot.question || '').trim();
        const why = String(slot.why || '').trim();
        const inferredValue = String(slot.value || '').trim();
        if (!isOpenSlot(slot)) {
          const answer = slot.answer.trim();
          const matchedOpt = (Array.isArray(slot.options) ? slot.options : [])
            .find(opt => isObject(opt) && String(opt.label || '').trim() === answer);
          const chosenDesc = matchedOpt ? String(matchedOpt.desc || '').trim() : '';
          const dec = {
            stepKey: stepDef.key,
            stepTitle: stepDef.title || stepDef.key,
            entryId: String(entry.id || ''),
            question,
            why,
            answer,
            inferredValue,
            chosenDesc,
          };
          entryDecisions.push(dec);
          decisions.push(dec);
        } else {
          const open = {
            stepKey: stepDef.key,
            stepTitle: stepDef.title || stepDef.key,
            entryId: String(entry.id || ''),
            question,
            why,
            value: inferredValue,
          };
          entryOpenSlots.push(open);
          openSlots.push(open);
        }
      }

      const hasProposal = !!(entry.id && proposals[entry.id]);
      const origin = entry.origin === 'me' ? 'me' : 'ai';
      const confirmed = !hasProposal && (origin === 'me' || (entry.confirmed === true && entryOpenSlots.length === 0));

      const item = {
        id: String(entry.id || ''),
        stepKey: stepDef.key,
        stepTitle: stepDef.title || stepDef.key,
        origin,
        confirmed,
        text,
        decisions: entryDecisions,
        openSlots: entryOpenSlots,
      };
      stepEntries.push(item);
      if (confirmed) confirmedEntries.push(item);
      else pendingEntries.push(item);
    }

    if (stepEntries.length > 0) {
      sections.push({
        key: stepDef.key,
        title: stepDef.title || stepDef.key,
        entries: stepEntries,
      });
    }

    for (const objItem of Array.isArray(stepData.objections) ? stepData.objections : []) {
      if (!isObject(objItem)) continue;
      const reason = String(objItem.reason || '').trim();
      if (!reason) continue;
      objections.push({
        stepKey: stepDef.key,
        stepTitle: stepDef.title || stepDef.key,
        entryId: String(objItem.entryId || ''),
        reason,
        proposalText: String(objItem.proposalText || '').trim(),
      });
    }
  }

  // Render deterministic rich text with decision rationales and rejected objections.
  const lines = [];
  if (sections.length > 0) {
    lines.push('【需求讨论决策摘要】');
    for (const sec of sections) {
      lines.push(`### ${sec.title}`);
      sec.entries.forEach((entry, idx) => {
        const badge = entry.confirmed ? '[已确认]' : '[待确认]';
        lines.push(`${idx + 1}. ${badge} ${entry.text}`);
        for (const dec of entry.decisions) {
          const rationale = [
            dec.why ? `原因：${dec.why}` : '',
            dec.chosenDesc ? `说明：${dec.chosenDesc}` : '',
          ].filter(Boolean).join('；');
          lines.push(`   - 决策：${dec.question} → 已选「${dec.answer}」${rationale ? `（${rationale}）` : ''}`);
        }
        for (const open of entry.openSlots) {
          const hint = open.value ? `；AI推断：${open.value}` : '';
          const whyPart = open.why ? `；原因：${open.why}` : '';
          lines.push(`   - 待定：${open.question}${hint}${whyPart}`);
        }
      });
    }
  }

  if (objections.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('【已否决方案与约束（严禁重复或违背）】');
    for (const item of objections) {
      const rejected = item.proposalText ? `（被否决内容：${item.proposalText}）` : '';
      lines.push(`- [${item.stepTitle}] ${item.reason}${rejected}`);
    }
  }

  return {
    sections,
    confirmedEntries,
    pendingEntries,
    decisions,
    openSlots,
    objections,
    text: lines.join('\n'),
  };
}

/* ---------------- 2. Compact Upstream Artifact Formatters ---------------- */

function formatProfile(profile) {
  if (!isObject(profile)) return '';
  const lines = [];
  if (String(profile.goal || '').trim()) lines.push(`- 目标：${String(profile.goal).trim()}`);
  if (String(profile.background || '').trim()) lines.push(`- 背景：${String(profile.background).trim()}`);
  if (String(profile.scope || '').trim()) lines.push(`- 范围：${String(profile.scope).trim()}`);
  if (String(profile.constraints || '').trim()) lines.push(`- 约束：${String(profile.constraints).trim()}`);
  const acceptance = (Array.isArray(profile.acceptance) ? profile.acceptance : [])
    .map(x => String(x ?? '').trim())
    .filter(Boolean);
  if (acceptance.length) {
    lines.push('- 验收标准：');
    acceptance.forEach((a, i) => lines.push(`  ${i + 1}. ${a}`));
  }
  if (!lines.length) return '';
  return `【需求画像】\n${lines.join('\n')}`;
}

/**
 * Compact, high-signal summary of ExistingSchemaSnapshot for `dbDesign`.
 */
export function formatExistingSchema(existingSchema) {
  if (!existingSchema) return '';
  if (typeof existingSchema === 'string') {
    const trimmed = existingSchema.trim();
    return trimmed ? `【项目现有库表快照（ExistingSchemaSnapshot）】\n${trimmed}` : '';
  }
  if (!isObject(existingSchema)) return '';

  const tables = Array.isArray(existingSchema.tables) ? existingSchema.tables : [];
  const sourcesSet = new Set((Array.isArray(existingSchema.sources) ? existingSchema.sources : [])
    .map(x => String(x ?? '').trim())
    .filter(Boolean));
  for (const t of tables) {
    if (!isObject(t)) continue;
    for (const key of ['sourceFile', 'file', 'source']) {
      const v = t[key];
      if (typeof v === 'string' && v.trim()) {
        sourcesSet.add(v.trim());
      }
    }
    if (Array.isArray(t.sourceFiles)) {
      for (const sf of t.sourceFiles) {
        if (typeof sf === 'string' && sf.trim()) {
          sourcesSet.add(sf.trim());
        }
      }
    }
  }
  const sources = [...sourcesSet];

  if (tables.length === 0 && sources.length === 0) return '';

  const metaParts = [];
  if (existingSchema.dialect) metaParts.push(`检测方言：${existingSchema.dialect}`);
  if (sources.length) metaParts.push(`来源：${sources.slice(0, 8).join(', ')}${sources.length > 8 ? ` 等 ${sources.length} 个文件` : ''}`);
  if (existingSchema.hash) metaParts.push(`基线哈希：${String(existingSchema.hash).slice(0, 12)}`);

  const lines = [
    '【项目现有库表快照（请优先复用 existing 或在其上 modified，禁止凭空重复建表）】',
  ];
  if (metaParts.length) lines.push(metaParts.join(' | '));

  for (const t of tables) {
    if (!isObject(t) || !t.name) continue;
    const headerExtras = [];
    if (t.comment) headerExtras.push(t.comment);
    if (t.file || t.source) headerExtras.push([t.source, t.file].filter(Boolean).join(':'));
    lines.push(`- ${t.name}${headerExtras.length ? `（${headerExtras.join(' · ')}）` : ''}`);

    const rawFields = Array.isArray(t.fields) ? t.fields : (Array.isArray(t.columns) ? t.columns : []);
    if (rawFields.length) {
      const fDesc = rawFields.map(f => {
        if (typeof f === 'string') return f;
        if (!isObject(f) || !f.name) return '';
        const flags = [];
        if (f.pk || f.primaryKey) flags.push('PK');
        if (f.autoIncrement) flags.push('AI');
        if (f.unique) flags.push('UQ');
        if (f.nullable === false && !f.pk && !f.primaryKey) flags.push('NOT NULL');
        if (f.default != null && f.default !== '') flags.push(`DEF=${f.default}`);
        const flagStr = flags.length ? `[${flags.join(',')}]` : '';
        const cmt = f.comment ? `(${f.comment})` : '';
        return `${f.name}:${f.type || '?'}${flagStr}${cmt}`;
      }).filter(Boolean);
      if (fDesc.length) lines.push(`  字段：${fDesc.join(', ')}`);
    }

    const rawIndexes = Array.isArray(t.indexes) ? t.indexes : [];
    if (rawIndexes.length) {
      const ixDesc = rawIndexes.map(ix => {
        if (!isObject(ix)) return '';
        const cols = Array.isArray(ix.columns) ? ix.columns.join(',') : '';
        return `${ix.unique ? 'UNIQUE ' : ''}${ix.name || 'idx'}(${cols})`;
      }).filter(Boolean);
      if (ixDesc.length) lines.push(`  索引：${ixDesc.join('; ')}`);
    }
  }

  return lines.join('\n');
}

/**
 * Compact, high-signal summary of `dbDesign` contract for downstream stages
 * (`bizFlow`, `apiFlow`, `tasks`, `implement`).
 */
export function formatDbDesignSummary(dbDesign) {
  if (!isObject(dbDesign) || !Array.isArray(dbDesign.tables) || dbDesign.tables.length === 0) {
    return '';
  }

  const dialect = dbDesign.dialect || 'mysql';
  const dialectLabel = DB_DIALECT_LABEL[dialect] || dialect;
  const lines = [
    `【已确认的数据库表设计（方言：${dialect} / ${dialectLabel}；严禁物理外键，关联由应用层维护）】`,
  ];
  if (dbDesign.summary) lines.push(`摘要：${dbDesign.summary}`);

  lines.push(`表结构（共 ${dbDesign.tables.length} 张）：`);
  for (const t of dbDesign.tables) {
    if (!isObject(t)) continue;
    const statusLabel = DB_STATUS_LABEL[t.status] || t.status || 'new';
    const idNote = t.id && t.id !== t.name ? ` id=${t.id}` : '';
    const titleBits = [t.comment, `状态:${statusLabel}`, t.purpose].filter(Boolean).join('；');
    lines.push(`- ${t.name || t.id}${idNote}${titleBits ? `（${titleBits}）` : ''}`);

    const fields = Array.isArray(t.fields) ? t.fields : [];
    if (fields.length) {
      const fList = fields.map(f => {
        if (!isObject(f) || !f.name) return '';
        const tags = [];
        if (f.pk) tags.push('PK');
        if (f.autoIncrement) tags.push('AI');
        if (f.unique) tags.push('UQ');
        tags.push(f.nullable && !f.pk ? 'NULL' : 'NOT NULL');
        if (f.default != null && f.default !== '') tags.push(`DEF=${f.default}`);
        const cmt = f.comment ? ` "${f.comment}"` : '';
        return `${f.name} ${f.type || ''}[${tags.join(',')}]${cmt}`.trim();
      }).filter(Boolean);
      lines.push(`  字段：${fList.join('; ')}`);
    }

    const indexes = Array.isArray(t.indexes) ? t.indexes : [];
    if (indexes.length) {
      const ixList = indexes.map(ix => {
        if (!isObject(ix)) return '';
        const cols = Array.isArray(ix.columns) ? ix.columns.join(',') : '';
        return `${ix.unique ? 'UNIQUE ' : ''}${ix.name}(${cols})`;
      }).filter(Boolean);
      if (ixList.length) lines.push(`  索引：${ixList.join('; ')}`);
    }
  }

  const relations = Array.isArray(dbDesign.relations) ? dbDesign.relations : [];
  if (relations.length) {
    lines.push(`逻辑关联（共 ${relations.length} 条，无物理外键）：`);
    for (const r of relations) {
      if (!isObject(r)) continue;
      const fromTable = r.from?.table || '?';
      const toTable = r.to?.table || '?';
      const fromCols = Array.isArray(r.from?.columns) && r.from.columns.length ? `(${r.from.columns.join(',')})` : '';
      const toCols = Array.isArray(r.to?.columns) && r.to.columns.length ? `(${r.to.columns.join(',')})` : '';
      const desc = r.desc ? `：${r.desc}` : '';
      lines.push(`- ${fromTable}${fromCols} --[${r.cardinality || 'N:1'}, ${r.kind || 'direct'}, onDelete:${r.onDelete || 'none'}]--> ${toTable}${toCols}${desc}`);
    }
  }

  const oq = (Array.isArray(dbDesign.openQuestions) ? dbDesign.openQuestions : [])
    .map(x => String(x ?? '').trim())
    .filter(Boolean);
  if (oq.length) {
    lines.push(`表设计待决问题：${oq.join('；')}`);
  }

  return lines.join('\n');
}

function formatCodeDesign(codeDesign) {
  const document = codeDesign?.document;
  return typeof document === 'string' && document.trim()
    ? `【已确认的代码设计方案（任务拆分与实现以此为准）】\n${document.trim()}`
    : '';
}

function formatBizFlowSummary(bizFlow) {
  if (!isObject(bizFlow) || !Array.isArray(bizFlow.nodes) || bizFlow.nodes.length === 0) return '';
  const lines = [`【已确认的业务流程】${bizFlow.title || ''}`.trim()];
  if (bizFlow.summary) lines.push(`摘要：${bizFlow.summary}`);
  if (Array.isArray(bizFlow.actors) && bizFlow.actors.length) {
    lines.push(`参与角色：${bizFlow.actors.join('、')}`);
  }
  lines.push('流程节点：');
  for (const n of bizFlow.nodes) {
    if (!isObject(n)) continue;
    const actor = n.actor ? `@${n.actor} ` : '';
    const desc = n.desc ? ` — ${n.desc}` : '';
    lines.push(`- [${n.id}|${n.type || 'step'}] ${actor}${n.label || ''}${desc}`);
  }
  const edges = Array.isArray(bizFlow.edges) ? bizFlow.edges : [];
  if (edges.length) {
    lines.push('流转边：');
    for (const e of edges) {
      if (!isObject(e)) continue;
      const lbl = e.label ? `(${e.label})` : '';
      lines.push(`- ${e.from} --[${e.kind || 'normal'}]${lbl}--> ${e.to}`);
    }
  }
  return lines.join('\n');
}

function formatApiFlowSummary(apiFlow) {
  if (!isObject(apiFlow) || !Array.isArray(apiFlow.functions) || apiFlow.functions.length === 0) return '';
  const lines = [`【已确认的接口流程图】${apiFlow.file ? `（${apiFlow.file}）` : ''}`];
  for (const fn of apiFlow.functions) {
    if (!isObject(fn)) continue;
    const method = String(fn.method || 'get').toUpperCase();
    lines.push(`- [${fn.id}] ${method} ${fn.url || '/'} — ${fn.name || ''}${fn.desc ? `（${fn.desc}）` : ''}`);
    const front = Array.isArray(fn.front) ? fn.front : [];
    if (front.length) {
      lines.push(`  前端链路：${front.map(s => `${s.t}:${s.n}(${s.s})`).join(' -> ')}`);
    }
    if (isObject(fn.params)) {
      const pGroups = ['path', 'query', 'body']
        .map(g => {
          const list = Array.isArray(fn.params[g]) ? fn.params[g] : [];
          if (!list.length) return '';
          return `${g}[${list.map(p => `${p.name}:${p.type || ''}${p.req ? '*' : ''}`).join(', ')}]`;
        })
        .filter(Boolean);
      if (pGroups.length) lines.push(`  参数：${pGroups.join(' | ')}`);
    }
    const logic = Array.isArray(fn.logic) ? fn.logic : [];
    if (logic.length) {
      lines.push(`  后端逻辑：${logic.map(l => {
        const flags = [l.branch ? 'branch' : '', l.tx ? `tx:${l.tx}` : ''].filter(Boolean).join(',');
        return `${l.t}:${l.n}${l.where ? `@${l.where}` : ''}${flags ? `[${flags}]` : ''}`;
      }).join(' -> ')}`);
    }
  }
  return lines.join('\n');
}

function formatTasksSummary(tasks) {
  if (!isObject(tasks) || !Array.isArray(tasks.tasks) || tasks.tasks.length === 0) return '';
  const lines = ['【已确认的并行任务清单】'];
  if (tasks.summary) lines.push(`策略：${tasks.summary}`);
  for (const t of tasks.tasks) {
    if (!isObject(t)) continue;
    const deps = Array.isArray(t.deps) && t.deps.length ? ` deps=[${t.deps.join(',')}]` : ' deps=[]';
    const apis = Array.isArray(t.apiIds) && t.apiIds.length ? ` apis=[${t.apiIds.join(',')}]` : '';
    lines.push(`- [${t.id}] ${t.title || ''}${deps}${apis}`);
    if (Array.isArray(t.files) && t.files.length) lines.push(`  文件：${t.files.join(', ')}`);
    if (t.desc) lines.push(`  要求：${t.desc}`);
    if (Array.isArray(t.accept) && t.accept.length) lines.push(`  验收：${t.accept.join('；')}`);
  }
  return lines.join('\n');
}

/* ---------------- 3. Stage Prompts (System + Task Instructions) ---------------- */

function buildSystemPrompt(stage, { dbDialect }) {
  const dialect = DB_DIALECT_LABEL[dbDialect] ? dbDialect : 'mysql';
  switch (stage) {
    case 'discuss':
      return [
        '你是资深需求分析师，负责将需求拆解为清晰、无歧义的陈述句条目。',
        '规则：只输出符合 DraftReplySchema 的 JSON（{ entries, summary }）；不分析代码实现；需要用户决策处留槽位并给出选项及代价。',
      ].join('\n');
    case 'digest':
      return [
        '你是需求分析专家。保持只读且不修改任何文件。',
        '将需求讨论中已明确的内容提炼为结构化需求画像 JSON（goal / background / scope / constraints / acceptance / openQuestions），未决内容放入 openQuestions，严禁编造。',
      ].join('\n');
    case 'dbDesign':
      return [
        `你是资深数据库架构师。保持只读（仅可使用只读检索工具，严禁修改任何文件）。目标方言：${dialect}（${DB_DIALECT_LABEL[dialect]}）。`,
        '强约束：1) 表之间严禁物理外键（禁止输出 foreignKey / FOREIGN KEY / CONSTRAINT），一律用普通字段 + 索引 + 逻辑 relations 表达；2) 优先复用或改造项目现有表（existing / modified），避免重复建表；3) 表名与字段名使用小写 snake_case 合法 SQL 标识符；4) 仅输出符合 DbDesignSchema 的 JSON。',
      ].join('\n');
    case 'codeDesign':
      return [
        '你是资深软件架构师。结合已确认的需求讨论、数据库设计和项目现有代码，制定可执行的完整功能设计与接口设计方案。保持只读（仅可使用只读检索工具），严禁修改任何文件。',
        '仅输出符合 { "document": string } 的 JSON 对象，document 为非空的完整 Markdown 设计文档。基于需求和项目事实设计，未确认事项标为待确认，禁止编造。',
      ].join('\n');
    case 'bizFlow':
      return [
        '你是资深系统架构与业务流程分析专家。保持只读，严禁修改任何文件。',
        '结合已确认的需求决策与数据库表设计契约，输出端到端业务流程 JSON（title / summary / actors / nodes / edges），确保流程步骤与核心数据实体状态一致。',
      ].join('\n');
    case 'apiFlow':
      return [
        '你是全栈架构与代码链路分析专家。保持只读，严禁修改任何文件。',
        '结合已确认的数据库表设计契约与业务流程，梳理或设计完整前后端接口链路 JSON（file / functions），后端按业务逻辑点拆解并准确对应库表读写与事务边界。',
      ].join('\n');
    case 'tasks':
      return [
        '你是技术负责人。保持只读，严禁修改任何文件。',
        '基于已确认的需求文档、数据库表设计与代码设计方案（如已有业务流程或接口链路亦一并参考），将开发工作拆分为可并行实现的工程任务 JSON（summary / tasks），并行任务的 files 必须互不重叠，依赖关系通过 deps 明确标注。',
      ].join('\n');
    case 'implement':
      return [
        '你是高级全栈实现工程师，进入功能实现阶段（受限写入模式）。',
        '严格依据已确认的代码设计方案、数据库表设计（严禁物理外键）与并行任务清单落地代码；如有接口契约，亦应遵循。禁止破坏性命令，完成后输出符合 ImplementSchema 的 JSON 汇总（summary / results / nextSteps）。',
      ].join('\n');
    default:
      throw new Error(`Unsupported stage: ${String(stage)}`);
  }
}

function buildTaskInstruction(stage, { dbDialect, dbAdjust, tasksAdjust }) {
  const dialect = DB_DIALECT_LABEL[dbDialect] ? dbDialect : 'mysql';
  switch (stage) {
    case 'discuss':
      return '【输出任务】输出单一 JSON 对象：{ "entries": [...], "summary": "..." }。';
    case 'digest':
      return '【输出任务】仅基于已确认讨论内容提炼需求画像，输出单一 JSON 代码块：{ "goal", "background", "scope", "constraints", "acceptance", "openQuestions" }。';
    case 'dbDesign':
      return dbAdjust
        ? `【输出任务】在当前表设计基础上按调整指令做最小改动，输出完整的 ${dialect} 表设计 JSON（{ "dialect": "${dialect}", "summary", "tables", "relations", "openQuestions", "openQuestionOptions" }；严禁出现 foreignKey 字段）。`
        : `【输出任务】结合需求决策与现有库表快照，输出完整的 ${dialect} 数据库表设计 JSON（{ "dialect": "${dialect}", "summary", "tables", "relations", "openQuestions", "openQuestionOptions" }；严禁出现 foreignKey 字段）。`;
    case 'codeDesign':
      return [
        '【输出任务】输出单一 JSON 对象 { "document": "完整 Markdown 代码设计文档" }，document 必须为非空字符串。',
        '功能设计覆盖需求范围、实现方案、现有代码的复用与修改范围、模块职责、端到端数据流、业务规则、边界与异常、数据一致性和待确认事项，并与已确认的数据库设计保持一致。',
        '接口设计仅覆盖需求或现有代码确实需要的接口，区分已有、修改和拟新增接口，说明方法、路径、入参、出参、错误处理与权限。无接口项目明确说明不适用，禁止虚构接口；不要假定项目必须有前后端或数据库。',
      ].join('\n');
    case 'bizFlow':
      return '【输出任务】输出端到端业务流程 JSON（{ "title", "summary", "actors", "nodes", "edges" }），流程节点需覆盖核心库表实体的关键状态流转与异常分支。';
    case 'apiFlow':
      return '【输出任务】输出前后端接口节点流程图 JSON（{ "file", "functions": [...] }），数据读写步骤需与已确认数据库表设计的表名、字段、索引及逻辑关联保持一致。';
    case 'tasks':
      return tasksAdjust
        ? '【输出任务】在当前任务清单基础上按调整指令做最小改动，输出完整的工程任务清单 JSON（{ "summary", "tasks": [...] }），确保并行任务文件路径互不重叠且 deps 无环。'
        : '【输出任务】输出可并行执行的工程任务清单 JSON（{ "summary", "tasks": [...] }），按需求和代码设计安排适用的建表/迁移、后端服务、前端页面等任务，勿凭空增加接口或项目中不需要的部分，并确保并行任务文件路径互不重叠且 deps 无环。';
    case 'implement':
      return '【输出任务】严格按任务清单、代码设计方案与数据库表设计实现代码，并遵循已有接口契约，运行验证后输出实现汇总 JSON（{ "summary", "results": [...], "nextSteps": [...] }）。';
    default:
      throw new Error(`Unsupported stage: ${String(stage)}`);
  }
}

/* ---------------- 4. Priority-Based Budget Trimming ---------------- */

function totalSectionsLength(list) {
  if (list.length === 0) return 0;
  return list.reduce((sum, item) => sum + item.content.length, 0) + SEP.length * (list.length - 1);
}

function enforceBudget(systemPrompt, rawSections, maxChars) {
  const budget = Math.max(0, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 48000);
  const truncatedSet = new Set();

  let finalSystem = systemPrompt;
  if (finalSystem.length > budget) {
    finalSystem = clipWithMarker(finalSystem, budget, TRUNC_MARKER);
    truncatedSet.add('systemPrompt');
  }

  const userBudget = Math.max(0, budget - finalSystem.length);
  const active = rawSections
    .filter(sec => sec && typeof sec.content === 'string' && sec.content.trim().length > 0)
    .map((sec, idx) => ({
      id: sec.id,
      priority: sec.priority,
      minKeep: sec.minKeep ?? 120,
      content: sec.content.trim(),
      idx,
    }));

  if (totalSectionsLength(active) > userBudget) {
    const pass1Order = [...active].sort(
      (a, b) => (b.priority - a.priority) || (b.content.length - a.content.length) || (b.idx - a.idx)
    );

    // Pass 1: drop lower-priority sections (priority >= 3) if trimming isn't enough; soft-trim priority <= 2.
    for (const sec of pass1Order) {
      const excess = totalSectionsLength(active) - userBudget;
      if (excess <= 0) break;

      const minKeep = Math.min(sec.minKeep, sec.content.length);
      const minTruncLen = Math.min(sec.content.length, minKeep + TRUNC_MARKER.length);
      const canTrim = Math.max(0, sec.content.length - minTruncLen);

      if (excess <= canTrim && sec.content.length - excess > TRUNC_MARKER.length) {
        sec.content = clipWithMarker(sec.content, sec.content.length - excess, TRUNC_MARKER);
        truncatedSet.add(sec.id);
        break;
      }

      if (sec.priority >= 3) {
        const pos = active.indexOf(sec);
        if (pos >= 0) active.splice(pos, 1);
        truncatedSet.add(sec.id);
      } else if (canTrim > 0) {
        sec.content = clipWithMarker(sec.content, minTruncLen, TRUNC_MARKER);
        truncatedSet.add(sec.id);
      }
    }

    // Pass 2: strict hard-cap enforcement if still over budget.
    if (totalSectionsLength(active) > userBudget) {
      const pass2Order = [...active].sort(
        (a, b) => (b.priority - a.priority) || (b.content.length - a.content.length) || (b.idx - a.idx)
      );
      for (const sec of pass2Order) {
        const excess = totalSectionsLength(active) - userBudget;
        if (excess <= 0) break;

        if (sec.content.length > excess + TRUNC_MARKER.length) {
          sec.content = clipWithMarker(sec.content, sec.content.length - excess, TRUNC_MARKER);
          truncatedSet.add(sec.id);
          break;
        } else if (active.length > 1) {
          const pos = active.indexOf(sec);
          if (pos >= 0) active.splice(pos, 1);
          truncatedSet.add(sec.id);
        } else {
          sec.content = clipWithMarker(sec.content, userBudget, TRUNC_MARKER);
          truncatedSet.add(sec.id);
          break;
        }
      }
    }
  }

  const userPrompt = active.map(s => s.content).join(SEP);
  return {
    systemPrompt: finalSystem,
    userPrompt,
    truncatedSections: [...truncatedSet],
  };
}

/* ---------------- 5. Main Entry: compileStageContext ---------------- */

/**
 * Deterministically compile `{ systemPrompt, userPrompt, estimatedTokens, truncatedSections }`
 * for a given workflow stage, honoring upstream DAG contracts and `maxChars` budget.
 */
export function compileStageContext({
  stage,
  requirementName = '',
  notes = '',
  draft = null,
  steps = null,
  profile = null,
  stages = {},
  existingSchema = null,
  dbDialect = 'mysql',
  dbAdjust = '',
  tasksAdjust = '',
  frontendRel = '',
  backendRel = '',
  entryRel = '',
  maxChars = 48000,
} = {}) {
  if (!Object.hasOwn(STAGE_REGISTRY, stage)) {
    throw new Error(`Unsupported stage: ${String(stage)}`);
  }

  const dialect = DB_DIALECT_LABEL[dbDialect] ? dbDialect : 'mysql';
  const metaLines = [];
  if (String(requirementName || '').trim()) metaLines.push(`【需求名称】${String(requirementName).trim()}`);
  if (stage === 'dbDesign') metaLines.push(`【目标方言】${dialect}（${DB_DIALECT_LABEL[dialect]}）`);
  if (String(frontendRel || '').trim()) metaLines.push(`【前端目录】${String(frontendRel).trim()}`);
  if (String(backendRel || '').trim()) metaLines.push(`【后端目录】${String(backendRel).trim()}`);
  if (stage === 'apiFlow' && String(entryRel || '').trim()) metaLines.push(`【参考入口文件】${String(entryRel).trim()}`);
  const metaText = metaLines.join('\n');

  const notesText = String(notes || '').trim() ? `【补充说明】\n${String(notes).trim()}` : '';
  const draftSummary = compileDraftSummary(draft, steps);
  const draftText = draftSummary.text;
  // 画像缺失时回退到已提交的 digest 产物，保证画像信息不因参数形态差异而丢失
  const effectiveProfile = (profile && typeof profile === 'object' && !Array.isArray(profile))
    ? profile
    : unwrapStageData(stages, 'digest');
  const profileText = formatProfile(effectiveProfile);

  const dbDesignData = unwrapStageData(stages, 'dbDesign');
  const codeDesignData = unwrapStageData(stages, 'codeDesign');
  const bizFlowData = unwrapStageData(stages, 'bizFlow');
  const apiFlowData = unwrapStageData(stages, 'apiFlow');
  const tasksData = unwrapStageData(stages, 'tasks');

  const dbDesignText = formatDbDesignSummary(dbDesignData);
  const codeDesignText = formatCodeDesign(codeDesignData);
  const bizFlowText = formatBizFlowSummary(bizFlowData);
  const apiFlowText = formatApiFlowSummary(apiFlowData);
  const tasksText = formatTasksSummary(tasksData);
  const existingSchemaText = formatExistingSchema(existingSchema);
  const adjustText = String(dbAdjust || '').trim()
    ? `【调整模式指令】\n${String(dbAdjust).trim()}`
    : '';
  const tasksAdjustText = String(tasksAdjust || '').trim()
    ? `【任务调整指令】\n${String(tasksAdjust).trim()}`
    : '';

  const taskInstruction = buildTaskInstruction(stage, { dbDialect: dialect, dbAdjust, tasksAdjust });

  // Priority levels: 1 = critical (keep last), 2 = core upstream contract, 3 = supporting, 4 = background (trim/drop first)
  const sections = [];
  const push = (id, priority, content, minKeep = 120) => {
    if (content && content.trim()) sections.push({ id, priority, content, minKeep });
  };

  push('requirementMeta', 1, metaText, 60);

  switch (stage) {
    case 'discuss':
      push('draftDecisions', 2, draftText, 200);
      push('notes', 3, notesText, 120);
      push('profile', 4, profileText, 120);
      break;

    case 'digest':
      push('draftDecisions', 2, draftText, 240);
      push('notes', 3, notesText, 120);
      push('profile', 4, profileText, 120);
      break;

    case 'dbDesign':
      if (adjustText) push('dbAdjust', 1, adjustText, 80);
      if (adjustText && dbDesignText) push('currentDbDesign', 2, dbDesignText, 240);
      push('draftDecisions', 2, draftText, 220);
      push('profile', 2, profileText, 160);
      push('existingSchema', 3, existingSchemaText, 200);
      push('notes', 4, notesText, 100);
      break;

    case 'codeDesign':
      if (codeDesignText) push('currentCodeDesign', 3, '【已有设计草稿，核对后保留适用的约定】' + codeDesignData.document, 220);
      push('draftDecisions', 2, draftText, 220);
      push('dbDesign', 2, dbDesignText, 240);
      push('profile', 3, profileText, 160);
      push('notes', 4, notesText, 100);
      break;

    case 'bizFlow':
      push('dbDesign', 2, dbDesignText, 240);
      push('profile', 2, profileText, 160);
      push('draftDecisions', 3, draftText, 180);
      push('notes', 4, notesText, 100);
      break;

    case 'apiFlow':
      push('dbDesign', 2, dbDesignText, 240);
      push('bizFlow', 2, bizFlowText, 220);
      push('profile', 3, profileText, 140);
      push('draftDecisions', 3, draftText, 160);
      push('notes', 4, notesText, 100);
      break;

    case 'tasks':
      if (tasksAdjustText) push('tasksAdjust', 1, tasksAdjustText, 80);
      if (tasksAdjustText && tasksText) push('currentTasks', 2, tasksText, 240);
      push('codeDesign', 2, codeDesignText, 240);
      push('dbDesign', 2, dbDesignText, 220);
      push('draftDecisions', 2, draftText, 200);
      push('apiFlow', 3, apiFlowText, 200);
      push('bizFlow', 3, bizFlowText, 160);
      push('profile', 3, profileText, 120);
      push('notes', 4, notesText, 100);
      break;

    case 'implement':
      push('tasks', 2, tasksText, 240);
      push('codeDesign', 2, codeDesignText, 240);
      push('apiFlow', 2, apiFlowText, 220);
      push('dbDesign', 2, dbDesignText, 220);
      push('profile', 3, profileText, 120);
      push('bizFlow', 4, bizFlowText, 120);
      push('draftDecisions', 4, draftText, 120);
      push('notes', 4, notesText, 100);
      break;
  }

  push('taskInstruction', 1, taskInstruction, 80);

  const rawSystemPrompt = buildSystemPrompt(stage, { dbDialect: dialect });
  const { systemPrompt, userPrompt, truncatedSections } = enforceBudget(rawSystemPrompt, sections, maxChars);
  const estimatedTokens = estimateTokens(systemPrompt) + estimateTokens(userPrompt);

  return {
    systemPrompt,
    userPrompt,
    estimatedTokens,
    truncatedSections,
  };
}
