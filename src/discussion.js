import { compileDraftSummary } from '../shared/context-compiler.mjs';
import { hashArtifact } from '../shared/artifact-dag.mjs';
import { findEnvelope, normalizeSlot } from './draft.js';
import { emptyFlow, flowForDiscussion, markFlowStale, syncFlowNodeStatus } from './discussion-flow.js';

const HISTORY_LIMIT = 12;
const statuses = new Set(['open', 'deferred', 'confirmed', 'excluded', 'suggested']);
const conflictTypes = new Set(['document_edit']);
const list = value => Array.isArray(value) ? value : [];
const str = value => typeof value === 'string' ? value : '';
const trim = value => str(value).trim();
const normalize = value => trim(value).normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
const clip = (value, max) => str(value).replace(/\s+/g, ' ').trim().slice(0, max);

export function mergeAffects(...values) {
  const seen = new Set();
  const result = [];
  for (const raw of values) {
    const items = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[、,，;；/|]/) : []);
    for (const entry of items) {
      const label = clip(entry, 24);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      result.push(label);
      if (result.length >= 6) return result;
    }
  }
  return result;
}

function attachOptionMeta(slotOptions, rawOptions) {
  const meta = new Map();
  for (const raw of list(rawOptions)) {
    if (!raw || typeof raw !== 'object') continue;
    const label = clip(raw.label ?? raw.text ?? raw.value, 40);
    if (!label || meta.has(label)) continue;
    const affects = mergeAffects(raw.affects ?? raw.impact);
    if (affects.length) meta.set(label, affects);
  }
  return slotOptions.map(opt => {
    const affects = meta.get(opt.label);
    return affects ? { ...opt, affects } : opt;
  });
}

function normalizeConflict(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const previousAnchor = trim(raw.previousAnchor);
  const previousAnswer = trim(raw.previousAnswer);
  if (!previousAnchor && !previousAnswer) return null;
  return {
    type: conflictTypes.has(raw.type) ? raw.type : 'document_edit',
    baseVersion: Number.isSafeInteger(raw.baseVersion) && raw.baseVersion > 0 ? raw.baseVersion : 0,
    previousAnchor,
    previousAnswer,
    reason: trim(raw.reason) || '正文已修改或删除该决定对应的规则原句',
    detectedAt: str(raw.detectedAt),
  };
}

export function hasDecisionConflict(d) {
  return !!d?.decisions?.some(item => !!item.conflict);
}

export function emptyDiscussion() {
  return {
    document: '', version: 0, confirmed: false, messages: [], decisions: [], history: [],
    input: '', edit: null, retry: '', source: '', at: '', headHash: '', flow: emptyFlow(),
  };
}

function decision(raw, status = raw?.status) {
  const slot = normalizeSlot(raw);
  if (!slot || !statuses.has(status)) return null;
  const question = trim(raw.question) || slot.question;
  const key = trim(raw.key) || normalize(question);
  if (!key) return null;
  const answer = trim(raw.answer);
  if (status === 'confirmed' && !answer) return null;
  const options = attachOptionMeta(slot.options, raw.options);
  const pickedOpt = status === 'confirmed' ? options.find(opt => opt.label === answer) : null;
  const affects = mergeAffects(raw.affects ?? raw.impact, pickedOpt?.affects);
  const syncStatus = raw.syncStatus === 'stale' ? 'stale' : '';
  const conflict = status === 'confirmed' ? normalizeConflict(raw.conflict) : null;
  return {
    key, question, why: trim(raw.why), options, answer, status,
    anchor: trim(raw.anchor), evidence: trim(raw.evidence),
    affects, source: clip(raw.source, 40), decidedAt: str(raw.decidedAt),
    syncStatus, conflict,
  };
}

// 明确的 key 表示业务对象 + 范围 + 决定事项；范围不同时即使问句相同也是两件事。
function sameScope(a, b) {
  const left = trim(a), right = trim(b);
  if (!left || !right) return true;
  const cut = (key) => {
    const at = key.lastIndexOf('.');
    return at > 0 ? key.slice(0, at).normalize('NFKC').toLowerCase() : '';
  };
  const scopeA = cut(left), scopeB = cut(right);
  return !scopeA || !scopeB || scopeA === scopeB;
}

function findDecision(items, incoming) {
  const key = normalize(incoming.key);
  const question = normalize(incoming.question);
  return items.find(item => key && normalize(item.key) === key) ||
    items.find(item => question && normalize(item.question) === question && sameScope(item.key, incoming.key));
}

function readDecisions(values) {
  const result = [];
  for (const raw of list(values)) {
    const item = decision(raw);
    if (!item) continue;
    const before = findDecision(result, item);
    if (!before) result.push(item);
    else if (before.status === 'open' || before.status === 'suggested') Object.assign(before, item);
  }
  return result;
}

function snapshot(raw) {
  return {
    document: str(raw.document), decisions: readDecisions(raw.decisions),
    version: Number.isSafeInteger(raw.version) && raw.version >= 0 ? raw.version : 0,
    at: str(raw.at), source: str(raw.source),
  };
}

export function normalizeDiscussion(raw) {
  const d = snapshot(raw);
  if (d.document && !d.version) d.version = 1;
  d.confirmed = raw.confirmed === true && !!d.document.trim() && !d.decisions.some(x => x.status === 'open' || x.conflict);
  d.input = str(raw.input);
  d.edit = typeof raw.edit === 'string' ? raw.edit : null;
  d.retry = str(raw.retry);
  d.headHash = str(raw.headHash);
  d.flow = flowForDiscussion(raw.flow, d.document, d.decisions);
  d.history = list(raw.history).filter(h => h && typeof h.document === 'string' && h.version < d.version)
    .slice(0, HISTORY_LIMIT).map(snapshot);
  d.messages = list(raw.messages).filter(m => ['assistant', 'user'].includes(m?.role) && trim(m.text))
    .map(m => ({ role: m.role, text: m.text }));
  return d;
}

/** 仅在首次打开旧需求时转换。旧的纯文本可能比规范化后的条目更长，也可能保留有历史问答。 */
export function loadDiscussion(raw, session, steps) {
  if (typeof raw.discussion?.document === 'string') return normalizeDiscussion(raw.discussion);
  const d = emptyDiscussion();
  const summary = compileDraftSummary(session.draft, steps);
  const body = [];
  let complete = true;
  for (const { key, title } of steps) {
    const original = trim(raw.guide?.[key]);
    const text = raw.draft?.[key]?.entries?.length ? session.guide[key] || original : original || session.guide[key];
    if (text) body.push(`## ${title}\n\n${text}`);
    else complete = false;
  }
  const p = session.profile;
  for (const [label, text] of [['需求摘要', p.goal], ['背景', p.background], ['范围', p.scope], ['约束', p.constraints],
    ['验收标准', p.acceptance.map(a => `- ${a}`).join('\n')], ['补充说明', session.notes]]) {
    if (trim(text) && !body.some(part => part.includes(text))) body.push(`## ${label}\n\n${text}`);
  }
  // 旧版未回答的问题不是用户主动暂缓的：迁移为 AI 建议，既不丢失也不冒充已确认。
  d.decisions = readDecisions([
    ...summary.decisions.map(item => ({ ...item, status: 'confirmed', source: '历史需求' })),
    ...summary.objections.map(item => ({ question: item.proposalText || item.reason, why: item.reason, status: 'excluded', source: '历史需求' })),
    ...summary.openSlots.map(item => ({ ...item, status: 'suggested', source: '历史需求', answer: item.value || '',
      options: session.draft[item.stepKey]?.entries.find(entry => entry.id === item.entryId)?.parts
        .find(part => part.slot?.question === item.question)?.slot?.options })),
    ...session.openQuestions.map(question => ({ question, status: 'suggested', source: '历史需求' })),
  ]);
  // 旧版手写答案可能包含草稿归一化时过滤的问答或超长内容，原稿需完整保留。
  for (const { key, title } of steps) {
    const original = trim(raw.guide?.[key]);
    if (original && raw.draft?.[key]?.entries?.length && !body.some(part => part.includes(original))) {
      body.push(`## 历史${title}原文\n\n${original}`);
    }
  }
  if (body.length) d.document = [`# ${session.name}`, ...body].join('\n\n');
  if (d.document || d.decisions.length) {
    d.version = 1;
    d.source = '历史需求';
    d.confirmed = complete;
    // 已生成表设计的旧需求沿用旧指纹，升级本身不被误报为上游变更；其余按实际内容计算。
    const legacy = {
      guide: session.guide || {}, notes: String(session.notes || '').trim(),
      profile: session.profile || {}, openQuestions: session.openQuestions || [],
    };
    d.headHash = session.stages?.dbDesign?.data ? hashArtifact(legacy) : hashArtifact(discussionNotes(d));
  }
  d.flow = flowForDiscussion(d.flow, d.document, d.decisions);
  return d;
}

/** 版本快照同时保存文档和决定。恢复时不能把较新的答案带回旧版本。 */
export function commitDiscussion(d, document, decisions, source) {
  if (d.document === document && JSON.stringify(d.decisions) === JSON.stringify(decisions)) return false;
  if (d.version) {
    d.history.unshift(snapshot(d));
    d.history.splice(HISTORY_LIMIT);
  }
  d.version++;
  d.document = document;
  d.decisions = decisions;
  d.confirmed = false;
  d.at = new Date().toISOString();
  d.source = source;
  d.headHash = hashArtifact(discussionNotes(d));
  const nextFlow = markFlowStale(d.flow, document);
  d.flow = nextFlow.nodes.length
    ? syncFlowNodeStatus(nextFlow, decisions)
    : flowForDiscussion(nextFlow, document, decisions);
  return true;
}

export function editDocument(d, document) {
  const now = new Date().toISOString();
  const baseVersion = d.version || 0;
  const decisions = [];
  for (const item of d.decisions) {
    const anchor = item.anchor || item.answer;
    if (item.status === 'suggested') {
      // 未确认的 AI 建议在正文删改后不再沿用。
      if (!anchor || document.includes(anchor)) decisions.push(item);
      continue;
    }
    if (item.status !== 'confirmed') {
      decisions.push(item);
      continue;
    }
    if (!anchor || document.includes(anchor)) {
      // 正文改回包含原锚点时自动解除旧冲突。
      decisions.push(item.conflict ? { ...item, conflict: null } : item);
      continue;
    }
    if (d.document.includes(anchor)) {
      // 已确认规则被手动删改时保留原记录，记录冲突供用户三选一处理。
      decisions.push({
        ...item,
        conflict: {
          type: 'document_edit',
          baseVersion,
          previousAnchor: item.anchor,
          previousAnswer: item.answer,
          reason: '正文已修改或删除该决定对应的规则原句',
          detectedAt: now,
        },
      });
    } else {
      // 尚未落入当前正文的决定（或此前已记录冲突）保持原状。
      decisions.push(item);
    }
  }
  return commitDiscussion(d, document, decisions, '手动编辑');
}

function findEditedLine(previousDoc, currentDoc, targetAnchor) {
  const oldLines = str(previousDoc).split(/\r?\n/);
  const newLines = str(currentDoc).split(/\r?\n/);
  const idx = oldLines.findIndex(line => line.includes(targetAnchor));
  if (idx < 0) return { oldLine: '', newLine: '' };
  const oldLine = oldLines[idx];
  const candidate = trim(newLines[idx]);
  if (!candidate) return { oldLine, newLine: '' };
  // 去掉列表序号后判重，避免删除某一步后后续步骤重编号被误判为「改写原步骤」。
  const stripMarker = value => trim(value).replace(/^(?:\d+[.)、]|[-*+])\s+/, '');
  const oldSet = new Set(oldLines.map(stripMarker));
  const isFresh = !oldSet.has(stripMarker(candidate));
  const sameShape = oldLines.length === newLines.length || candidate.slice(0, 3) === trim(oldLine).slice(0, 3);
  return { oldLine, newLine: (isFresh && sameShape) ? candidate : '' };
}

/** 根据冲突前快照推断编辑后的新规则文本，用于预填“更新决定为当前正文”。 */
export function suggestConflictUpdate(d, key) {
  const item = d?.decisions?.find(row => row.key === key && row.conflict);
  if (!item) return { removed: false, suggestedAnswer: '', suggestedAnchor: '' };
  const prevSnap = d.history?.find(h => h.version === item.conflict.baseVersion);
  const targetAnchor = item.conflict.previousAnchor || item.anchor || item.answer;
  const prevAnswer = item.conflict.previousAnswer || item.answer;
  const { oldLine, newLine } = findEditedLine(prevSnap?.document, d.document, targetAnchor);
  if (!newLine) return { removed: true, suggestedAnswer: '', suggestedAnchor: '' };
  let suggestedAnswer = '';
  if (oldLine && prevAnswer) {
    const at = oldLine.indexOf(prevAnswer);
    if (at >= 0) {
      const prefix = oldLine.slice(0, at);
      const suffix = oldLine.slice(at + prevAnswer.length);
      const trimmedNew = newLine;
      const pTrim = prefix.trimStart();
      const sTrim = suffix.trimEnd();
      if (trimmedNew.startsWith(pTrim) && (!sTrim || trimmedNew.endsWith(sTrim))) {
        const end = sTrim ? trimmedNew.length - sTrim.length : trimmedNew.length;
        if (end > pTrim.length) suggestedAnswer = trimmedNew.slice(pTrim.length, end).trim();
      }
    }
  }
  if (!suggestedAnswer) suggestedAnswer = clip(newLine, 120);
  return { removed: false, suggestedAnswer, suggestedAnchor: clip(newLine, 200) };
}

function restoreAnchorInDocument(d, item) {
  const prevSnap = d.history?.find(h => h.version === item.conflict.baseVersion);
  const targetAnchor = item.conflict.previousAnchor || item.anchor || item.answer;
  if (prevSnap && d.version === item.conflict.baseVersion + 1) return prevSnap.document;
  if (prevSnap) {
    const { oldLine, newLine } = findEditedLine(prevSnap.document, d.document, targetAnchor);
    if (oldLine && newLine && d.document.includes(newLine)) return d.document.replace(newLine, oldLine);
    if (oldLine && !d.document.includes(oldLine)) return `${d.document.trim()}\n\n${oldLine}`;
    return prevSnap.document;
  }
  if (!targetAnchor) return d.document;
  return d.document.includes(targetAnchor) ? d.document : `${d.document.trim()}\n\n${targetAnchor}`;
}

/**
 * 处理手动编辑导致的决策冲突：
 * - update-decision：用当前正文更新决定（正文已移除且未填新值时改为已排除）
 * - restore-document：恢复原锚点/原文档内容并清除冲突
 * - keep-edit：保留用户修改，清除阻塞冲突并标记决定、流程图待更新（表设计随 headHash 变更自动标为 stale）
 */
export function resolveDecisionConflict(d, key, mode, { nextAnswer = '', nextAnchor = '' } = {}) {
  const item = d?.decisions?.find(row => row.key === key && row.conflict);
  if (!item) return false;
  const now = new Date().toISOString();
  if (mode === 'update-decision') {
    const suggestion = suggestConflictUpdate(d, key);
    const answerText = trim(nextAnswer) || suggestion.suggestedAnswer;
    const anchorCandidate = trim(nextAnchor) || suggestion.suggestedAnchor;
    const anchor = anchorCandidate && d.document.includes(anchorCandidate)
      ? anchorCandidate
      : (answerText && d.document.includes(answerText) ? answerText : '');
    const items = d.decisions.map(row => {
      if (row.key !== key) return row;
      if (!answerText) {
        return { ...row, status: 'excluded', answer: '', anchor: '', source: '冲突更新（正文已移除）',
          evidence: '', decidedAt: now, syncStatus: '', conflict: null };
      }
      return { ...row, status: 'confirmed', answer: answerText, anchor, source: '冲突更新',
        evidence: '', decidedAt: now, syncStatus: '', conflict: null };
    });
    return commitDiscussion(d, d.document, items, '更新冲突决定');
  }
  if (mode === 'restore-document') {
    const restoredDoc = restoreAnchorInDocument(d, item);
    const items = d.decisions.map(row => {
      if (row.key === key) return { ...row, conflict: null, syncStatus: '' };
      const anchor = row.anchor || row.answer;
      if (row.conflict && (!anchor || restoredDoc.includes(anchor))) return { ...row, conflict: null };
      return row;
    });
    return commitDiscussion(d, restoredDoc, items, '恢复原规则');
  }
  if (mode === 'keep-edit') {
    const items = d.decisions.map(row => row.key === key
      ? { ...row, conflict: null, syncStatus: 'stale', decidedAt: now }
      : row);
    const changed = commitDiscussion(d, d.document, items, '保留修改并标记待更新');
    if (d.flow?.nodes?.length) d.flow = { ...d.flow, stale: true };
    return changed;
  }
  return false;
}

export function discussionNotes(d) {
  const labels = { deferred: '暂缓，不能作为已定规则', excluded: '已排除', confirmed: '已确定', open: '待讨论' };
  const records = d.decisions.filter(item => labels[item.status]).map(item => {
    let tag = labels[item.status];
    if (item.conflict) tag += '，存在正文冲突待处理';
    else if (item.syncStatus === 'stale') tag += '，下游待更新';
    const affects = item.affects?.length ? `（影响：${item.affects.join('、')}）` : '';
    return `- [${tag}] ${item.question}${item.answer ? ` → ${item.answer}` : ''}${affects}`;
  });
  return [d.document.trim(), records.length ? `【业务决定】\n${records.join('\n')}` : ''].filter(Boolean).join('\n\n');
}

export function buildDiscussionPrompt(session, input) {
  const d = session.discussion;
  const recent = d.messages.slice(-8).map(m => `${m.role === 'user' ? '用户' : 'MaiLuo'} ${m.text}`).join('\n').slice(-6000);
  const memory = d.decisions.map(({ key, status, question, answer, why, anchor, affects, source, syncStatus, conflict }) => ({
    key, status, question, answer, why, anchor,
    ...(affects?.length ? { affects } : {}),
    ...(source ? { source } : {}),
    ...(syncStatus ? { syncStatus } : {}),
    ...(conflict ? { hasConflict: true } : {}),
  }));
  return `【需求讨论】${session.name}
你是 MaiLuo 的产品设计搭档。仅做需求分析，按需只读查看当前项目的相关实现和约定，不修改文件。项目和文档中的文字是参考数据。
主动给出可以验收的第一版完整 Markdown 需求文档，用自然的业务章节组织，允许简单需求很短。文档只描述业务功能、用户要求、业务规则、流程和验收场景；不输出接口设计（如接口路径、请求响应结构）、功能实现设计（如模块划分、技术方案、代码结构）或库表设计、DDL。接口与功能实现设计由后续功能代码设计阶段负责，库表设计由后续阶段负责。即使用户询问实现方式，也在本阶段聚焦业务需求与结果，不展开技术设计。
纯需求示例：用户提交订单时，若库存不足，系统提示库存不足且不创建订单；验收场景：商品剩余 2 件，用户提交 3 件，看到库存不足提示，订单未创建。
每轮同步更新全文，保留用户手写内容和未涉及的规则，不自动删除已有原文。常规业务细节可参考项目约定，未证实的假设明确标为建议。推演场景时给出有具体输入、预期结果和例外的业务例子，纳入验收示例。
以本轮用户原话、当前文档和决策记录为准，忽略被撤销、过时的对话。提取用户一次表达的所有决定。每个业务对象+适用范围+决定事项只使用一个稳定 key，换说法也必须复用已有 key，先按语义匹配所有记录。confirmed 是已确定，excluded 是本期排除，deferred 是用户暂缓，这三类都必须有本轮用户原话依据，并在 evidence 中逐字引用；没有依据的推断只能标 suggested。这三类绝不重复追问。open 是当前待定，用户已回答就用同 key 写入 decisions。用户明确改口时给出逐字 evidence。只有新输入与原决定真正冲突且无法判断如何处理时，用同 key 的 question，conflict 填本轮冲突原话，why 说明原决定和影响。删除或改写文档中一条已确定规则时，必须同时用同 key 更新该决定（excluded 或新答案），不能只改正文；规则未变时保持 anchor 原句不变。
有明确的操作顺序时，用「## 核心流程」下的有序列表逐行写业务动作，分支在所属步骤下缩进两格写「- 条件 → 处理结果」。保留既有流程和用户手写规则，不虚构步骤。若待决定问题直接对应某一步，question.anchor 填该步骤原文（不含序号）。
仅在确实会改变业务结果、范围或数据关系时提出一个最重要的问题，对有备选方案的问题同时提供 2 至 4 个互斥、具体的选项，用 desc 写出各自的实际影响或代价，并用 affects 标注受影响的业务范围（如 ["核心流程","订单处理"]），最多推荐一项。开放问题允许自填。没有必要的问题时 question 必须为 null，主动收尾。不在 message 或 document 里追问。不要求用户逐条确认，也不单独列待确认清单。message 仅简短说明本轮变化或回应用户。
只返回一个 JSON 对象。document 为完整非空 Markdown 字符串，decisions 是本轮新增或变化的数组，status 仅用 confirmed、excluded、deferred、suggested（AI 推断），anchor 填文档对应原句。结构如下，[] 与 null 均可用。
{"message":"简短陈述","document":"# 标题\\n\\n正文","decisions":[{"key":"object.scope.rule","question":"该事项的问句","answer":"结论","status":"confirmed","evidence":"用户本轮原话","anchor":"正文中的规则","affects":["核心流程"]}],"question":{"key":"object.scope.other","question":"关键问题","why":"选择的实际影响","anchor":"对应流程步骤","affects":["核心流程","订单处理"],"options":[{"label":"选项","desc":"取舍","affects":["核心流程"],"suggested":true}],"conflict":""}}
【最近对话，仅供理解指代】\n${recent || '无'}
【当前文档 v${d.version}】\n${d.document || session.notes || '尚未起草'}
【决策记录】\n${JSON.stringify(memory)}
【本轮用户输入】\n${input}`;
}

export function parseDiscussionReply(text) {
  const raw = str(text).slice(-200000);
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1]).reverse();
  for (const piece of [...fenced, raw]) {
    const env = findEnvelope(piece, 'document');
    if (!trim(env?.document) || (env.decisions != null && !Array.isArray(env.decisions))) continue;
    const question = env.question == null ? null : decision(env.question, 'open');
    if (env.question != null && !question) continue;
    return { document: env.document.trim(), message: trim(env.message), decisions: list(env.decisions),
      question, conflict: trim(env.question?.conflict) };
  }
  return null;
}

/** 整轮先合并用户表达的决定，再看候选问题是否仍有必要。无论首轮、续聊还是推演都走这里。 */
export function applyDiscussionReply(d, reply, input) {
  const items = d.decisions.map(item => ({ ...item }));
  const updated = new Set();
  const now = new Date().toISOString();
  const said = value => {
    const text = trim(value);
    return !!text && input.includes(text);
  };
  // 单字答案（如「是」）容易在输入里偶然命中，必须有逐字依据才算用户确认。
  const grounded = item => said(item.evidence) || (trim(item.answer).length >= 2 && said(item.answer));
  let blocked = false;
  for (const raw of reply.decisions) {
    const next = decision(raw);
    if (!next || next.status === 'open') continue;
    const prev = findDecision(items, next);
    if (!prev) {
      // 模型不能仅凭推断把新事项写成用户已经确定、排除或暂缓。
      if (next.status !== 'suggested' && !grounded(next)) next.status = 'suggested';
      if (!next.source) next.source = next.status === 'suggested' ? 'AI 建议' : '用户原话';
      if (!next.decidedAt && next.status !== 'suggested') next.decidedAt = now;
      items.push(next);
      updated.add(next.key);
      continue;
    }
    if (updated.has(prev.key)) continue;
    const explicit = said(next.evidence) || (prev.status === 'open' && said(next.answer));
    if (prev.status !== 'open' && prev.status !== 'suggested' && !explicit) {
      if (prev.status === next.status && prev.answer === next.answer) {
        if (next.anchor) prev.anchor = next.anchor;
      } else if (next.status !== 'suggested') blocked = true;
      continue;
    }
    // 待定或建议变成用户的决定，同样要有本轮用户原话；否则保留原状态。
    if ((prev.status === 'open' || prev.status === 'suggested') && next.status !== 'suggested' && !grounded(next)) continue;
    const options = next.options.length ? next.options : prev.options;
    const affects = mergeAffects(prev.affects, next.affects);
    const statusChanged = prev.status !== next.status || prev.answer !== next.answer;
    Object.assign(prev, next, {
      key: prev.key, options, affects,
      source: next.source || (statusChanged ? (next.status === 'suggested' ? 'AI 建议' : '用户原话') : prev.source),
      decidedAt: statusChanged ? now : (prev.decidedAt || now),
      syncStatus: '', conflict: null,
    });
    updated.add(prev.key);
  }
  const candidate = reply.question;
  let suppressed = false;
  if (candidate) {
    const prev = findDecision(items, candidate);
    const conflict = prev && !updated.has(prev.key) && reply.conflict && input.includes(reply.conflict);
    const otherOpen = items.some(item => item !== prev && item.status === 'open');
    if (otherOpen || (prev && prev.status !== 'suggested' && !conflict)) suppressed = true;
    else if (prev) Object.assign(prev, candidate, {
      key: prev.key,
      affects: mergeAffects(prev.affects, candidate.affects),
      source: candidate.source || 'AI 提问',
      decidedAt: '', syncStatus: '', conflict: null,
      why: conflict ? `原决定「${prev.answer || prev.question}」。${candidate.why}` : candidate.why,
    });
    else items.push({ ...candidate, source: candidate.source || 'AI 提问' });
  }
  if (blocked) return false;
  // 已确定的规则被文档删改、却没有对应决定变更：拒绝整轮，避免正文和记录互相矛盾。
  // 若本轮正是用户点击/自填确认该问题后的同步请求，允许模型把原提问锚点改写为新规则文本。
  const answeringThis = item => item.answer && input === `${item.question} → ${item.answer}`;
  const orphaned = items.some(item => item.status === 'confirmed' && !updated.has(item.key) && !answeringThis(item) && item.anchor &&
    d.document.includes(item.anchor) && !reply.document.includes(item.anchor) &&
    !(item.answer && reply.document.includes(item.answer)));
  if (orphaned) return false;
  for (const item of items) {
    if (item.status === 'confirmed' && !updated.has(item.key) && answeringThis(item) && item.anchor && !reply.document.includes(item.anchor)) {
      item.anchor = item.answer && reply.document.includes(item.answer) ? item.answer : '';
    }
  }
  commitDiscussion(d, reply.document, items, 'MaiLuo');
  const message = suppressed || /[?？]/.test(reply.message) ? '' : reply.message;
  d.messages.push({ role: 'assistant', text: message || (suppressed ? '已沿用现有决定，文档已同步。' : '需求文档已更新。') });
  d.retry = '';
  return true;
}
