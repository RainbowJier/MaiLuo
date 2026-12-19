/**
 * 需求草稿（纯函数，与 Vue 和运行环境无关，可单测）。
 *
 * 需求讨论的每一步是一份「需求草稿」：若干条编号的结论，AI 拿不准的地方在句子里留一个槽位。
 * 这里只放四类东西：草稿的结构与归一化、把草稿读成一句话/一段文字、AI 回复的解析、提示词的拼装。
 * 落盘与请求在 store.js；步骤定义（GUIDE_STEPS）在 session-key.js，由调用方传进来，避免互相引用。
 *
 * 结构：
 *   draft[key] = { version, entries, proposals, objections, log }
 *   entry      = { id, origin: 'me' | 'ai', confirmed, parts }
 *   part       = { text } | { slot }
 *   slot       = { question, why?, value?, options: [{ label, desc?, suggested? }], answer }
 *                answer 是用户确认的值；为空就是「待确认」，value 是 AI 的推断值。
 */

export const MAX_DRAFT_ENTRIES = 12;      // 一步的条目上限，也是一次回复的条目上限
export const MAX_SLOTS_PER_ENTRY = 3;
export const MAX_SLOT_OPTIONS = 5;
export const MAX_ENTRY_CHARS = 400;
export const DRAFT_LOG_LIMIT = 30;

export const TAG_LABEL = {
  me: '来自你的回答',
  ai: 'AI 推断',
  wait: '待确认',
  new: 'AI 新增 · 待确认',
  revise: 'AI 改写 · 待你确认',
  done: '已确认',
};

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** 截到 max 字；真截了就留一个省略号，读的人知道这句话没写完（已经有省略号就不再叠一个）。 */
const clipCut = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  return head.endsWith('…') ? head : `${head}…`;
};
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

export function isOpen(slot) {
  return !slot || typeof slot.answer !== 'string' || !slot.answer.trim();
}

/* ---------------- 归一化 ---------------- */

/** 槽位：必须有问句；选项去重、限长；推荐项只认模型标出的或与推断值同名的那一项。 */
export function normalizeSlot(raw) {
  if (!isObject(raw)) return null;
  const question = clip(raw.question ?? raw.label ?? raw.title, 80);
  if (!question) return null;
  const seen = new Set();
  const options = (Array.isArray(raw.options) ? raw.options : []).map(opt => {
    const o = isObject(opt) ? opt : { label: opt };
    const label = clip(o.label ?? o.text ?? o.value, 40);
    if (!label || seen.has(label)) return null;
    seen.add(label);
    const out = { label };
    const desc = clip(o.desc ?? o.description ?? o.why, 80);
    if (desc) out.desc = desc;
    if (o.suggested === true || o.recommended === true) out.suggested = true;
    return out;
  }).filter(Boolean).slice(0, MAX_SLOT_OPTIONS);
  const value = clip(raw.value ?? raw.current, 40);
  const answer = clip(raw.answer, 200);
  const slot = { question, options, answer: answer || null };
  const why = clip(raw.why ?? raw.reason, 160);
  if (why) slot.why = why;
  if (value) slot.value = value;
  if (!slot.options.some(o => o.suggested)) {
    const pick = slot.options.find(o => o.label === value);
    if (pick) pick.suggested = true;
  }
  return slot;
}

/** 相邻的两段文字之间要不要补空格：中文直接相连，两边都是西文或数字时补一个空格。 */
export const joinsWithSpace = (a, b) => /[A-Za-z0-9)%]$/.test(a) && /^[A-Za-z0-9(]/.test(b);
const joinText = (a, b) => (joinsWithSpace(a, b) ? `${a} ${b}` : a + b);

/** 句子片段：文字可以是字符串或 { text }，对象按槽位读；相邻的文字合并，槽位限数；什么都没有时返回空数组。 */
export function normalizeParts(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const parts = [];
  let slots = 0;
  const asText = item => {
    if (typeof item === 'string') return item;
    if (isObject(item) && item.slot == null && item.question == null && typeof item.text === 'string') return item.text;
    return null;
  };
  for (const item of list.slice(0, 16)) {
    const source = asText(item);
    if (source != null) {
      const text = clip(source, MAX_ENTRY_CHARS);
      if (!text) continue;
      const last = parts.at(-1);
      if (last && last.text != null) last.text = clipCut(joinText(last.text, text), MAX_ENTRY_CHARS);
      else parts.push({ text });
    } else if (isObject(item)) {
      if (slots >= MAX_SLOTS_PER_ENTRY) continue;
      const slot = normalizeSlot(item.slot ?? item);
      if (!slot) continue;
      parts.push({ slot });
      slots += 1;
    }
  }
  return parts;
}

/** 条目：可以是字符串、{ text }、{ parts }。origin 默认按 AI 写的算，confirmed 只有显式为 true 才算。 */
export function normalizeEntry(raw, origin = 'ai') {
  let parts = [];
  let confirmed = false;
  if (typeof raw === 'string') {
    parts = normalizeParts([raw]);
  } else if (isObject(raw)) {
    parts = normalizeParts(raw.parts ?? raw.text);
    confirmed = raw.confirmed === true;
  }
  // 整条不超过 MAX_ENTRY_CHARS：按片段累计，超出的文字截掉并补一个省略号（读起来知道是被截的）；
  // 槽位保留，它只是句子里的一个空。已经截过的再归一化一次不会多出第二个省略号。
  const total = parts.reduce((n, part) => n + (part.text?.length || 0), 0);
  if (total > MAX_ENTRY_CHARS) {
    let budget = MAX_ENTRY_CHARS - 1;
    const kept = [];
    for (const part of parts) {
      if (part.text == null) { kept.push(part); continue; }
      if (budget <= 0) continue;
      const text = part.text.slice(0, budget);
      budget -= text.length;
      if (text) kept.push({ text });
    }
    const lastText = kept.findLastIndex(part => part.text != null);
    if (lastText < 0) kept.push({ text: '…' });
    else if (!kept[lastText].text.endsWith('…')) kept[lastText] = { text: `${kept[lastText].text}…` };
    parts = kept;
  }
  const hasContent = parts.some(p => p.text != null ? !!p.text : !!(p.slot.answer || p.slot.value || p.slot.question));
  if (!parts.length || !hasContent) return null;
  return { origin, confirmed, parts };
}

export function createEmptyStep() {
  return { version: 0, entries: [], proposals: {}, objections: [], log: [] };
}

function normalizeStep(raw) {
  const step = createEmptyStep();
  if (!isObject(raw)) return step;
  step.version = Math.max(0, Math.min(9999, Number(raw.version) || 0));
  const ids = new Set();
  step.entries = (Array.isArray(raw.entries) ? raw.entries : []).slice(0, MAX_DRAFT_ENTRIES).map(item => {
    if (!isObject(item)) return null;
    const entry = normalizeEntry(item, item.origin === 'me' ? 'me' : 'ai');
    if (!entry) return null;
    // id 缺失或重复时补一个，条目本身不丢。
    let id = clip(item.id, 40);
    if (!id || ids.has(id)) {
      let n = ids.size + 1;
      while (ids.has(`e${n}`)) n += 1;
      id = `e${n}`;
    }
    ids.add(id);
    return { id, ...entry };
  }).filter(Boolean);
  if (isObject(raw.proposals)) {
    for (const [id, prop] of Object.entries(raw.proposals)) {
      if (!ids.has(id) || !isObject(prop)) continue;
      const parts = normalizeParts(prop.parts);
      if (parts.length) step.proposals[id] = { parts, reason: clip(prop.reason, 200), at: clip(prop.at, 40) };
    }
  }
  step.objections = (Array.isArray(raw.objections) ? raw.objections : []).slice(0, DRAFT_LOG_LIMIT).map(item => ({
    entryId: clip(item?.entryId, 40),
    reason: clip(item?.reason, 200),
    proposalText: clip(item?.proposalText ?? entryText({ parts: normalizeParts(item?.parts) }), MAX_ENTRY_CHARS),
    at: clip(item?.at, 40),
  })).filter(item => item.reason);
  step.log = (Array.isArray(raw.log) ? raw.log : []).slice(0, DRAFT_LOG_LIMIT).map(item => ({
    v: Math.max(0, Number(item?.v) || 0),
    at: clip(item?.at, 40),
    text: clip(item?.text, 160),
  })).filter(item => item.text);
  return step;
}

/**
 * 整份草稿。raw 是落盘的 draft；legacyGuide 是旧版手写的步骤文字（按步骤键）。
 * 没有任何已存的草稿时，用旧文字里用户自己写的几行当第一批条目（旧问答块丢弃），
 * 这样步骤条不会出现「2/4 已有内容」而草稿是空的。
 */
export function normalizeDraft(raw, { keys, legacyGuide = null } = {}) {
  const draft = {};
  const stored = isObject(raw) && keys.some(key => isObject(raw[key]));
  for (const key of keys) draft[key] = stored && isObject(raw[key]) ? normalizeStep(raw[key]) : createEmptyStep();
  if (stored || !legacyGuide) return draft;
  for (const key of keys) {
    const entries = entriesFromText(legacyGuide[key], 'me', { dropQA: true }).slice(0, MAX_DRAFT_ENTRIES);
    if (!entries.length) continue;
    draft[key].entries = entries.map((entry, i) => ({ ...entry, id: `e${i + 1}` }));
    draft[key].version = 1;
    draft[key].log = [{ v: 1, at: '', text: '由你之前写下的回答整理而来' }];
  }
  return draft;
}

export function createEmptyDraft(keys) {
  return normalizeDraft(null, { keys });
}

/** 一段文字拆成条目：一行一条，去掉列表符号；dropQA 用于旧文字，跳过「问题：/回答：」问答块及其续行。 */
export function entriesFromText(text, origin = 'me', { dropQA = false } = {}) {
  return String(text || '').split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:[-*•·]|\d+[.)、])\s*/, '').trim())
    .filter(line => line && !(dropQA && /^(?:问题|回答)\s*[:：]|^\|/.test(line)))
    .map(line => ({ id: '', origin, confirmed: origin === 'me', parts: normalizeParts([line]) }))
    .filter(entry => entry.parts.length);
}

/* ---------------- 读取 ---------------- */

/** 槽位在句子里的读法：确认值 > 推断值 > 空。 */
export function slotText(slot) {
  if (!isOpen(slot)) return slot.answer;
  return slot?.value || '';
}

/** 把一条读成一句话；markOpen 时没确认的槽位写成「推断值（待确认）」，没有推断值写「待确认」。 */
export function entryText(entry, { markOpen = false } = {}) {
  let out = '';
  for (const part of entry?.parts || []) {
    let piece = '';
    if (part.text != null) piece = part.text;
    else if (!isOpen(part.slot)) piece = part.slot.answer;
    else if (!part.slot.value) piece = markOpen ? `待确认（${part.slot.question}）` : '';
    else piece = markOpen ? `${part.slot.value}（待确认）` : part.slot.value;
    if (piece) out = out ? joinText(out, piece) : piece;
  }
  return out;
}

/** 一步草稿的纯文本：一条一行，带序号。guide[key] 存的就是它。 */
export function draftText(step) {
  return (step?.entries || []).map((entry, i) => `${i + 1}. ${entryText(entry, { markOpen: true })}`).join('\n');
}

export function openSlots(entry) {
  return (entry?.parts || []).filter(part => part.slot && isOpen(part.slot)).map(part => part.slot);
}

/**
 * 条目标签由状态算出：自己写的；有一条改写建议等着认可；有空槽（有推断值/没有）；AI 写的还没认可；其余已确认。
 * step 是这一步的草稿，用来查这一条有没有待处理的改写建议。
 */
export function entryTag(entry, step = null) {
  if (step?.proposals?.[entry.id]) return { kind: 'revise', label: TAG_LABEL.revise };
  if (entry.origin === 'me') return { kind: 'me', label: TAG_LABEL.me };
  const opens = openSlots(entry);
  if (opens.length) return opens.some(slot => slot.value)
    ? { kind: 'ai', label: TAG_LABEL.ai }
    : { kind: 'wait', label: TAG_LABEL.wait };
  if (!entry.confirmed) return { kind: 'new', label: TAG_LABEL.new };
  return { kind: 'done', label: TAG_LABEL.done };
}

/** 还需要用户处理的条目：有待确认的方框、AI 写的还没认可，或有一条改写建议等着认可或还原。 */
export function isPending(entry, step = null) {
  if (step?.proposals?.[entry.id]) return true;
  return entry.origin !== 'me' && (!!openSlots(entry).length || !entry.confirmed);
}

export function pendingEntries(step) {
  return (step?.entries || []).filter(entry => isPending(entry, step));
}

export function pendingCount(draft) {
  return Object.values(draft || {}).reduce((n, step) => n + pendingEntries(step).length, 0);
}

export function stepCountLabel(step) {
  const total = step?.entries?.length || 0;
  if (!total) return '未起草';
  const pending = pendingEntries(step).length;
  return pending ? `${total} 条 · 待确认 ${pending}` : `${total} 条`;
}

/** 每一步都有草稿，并且没有待用户处理的条目。 */
export function isDraftFinalized(draft) {
  const steps = Object.values(draft || {});
  return steps.length > 0 && steps.every(step => step.entries.length > 0 && !pendingEntries(step).length);
}
/** 记一版：版本号加一，修订记录最新在前。 */
export function logStep(step, text, at = new Date().toISOString()) {
  step.version = (Number(step.version) || 0) + 1;
  step.log = [{ v: step.version, at, text }, ...(step.log || [])].slice(0, DRAFT_LOG_LIMIT);
}

/** 一步内不重复的条目 id。 */
export function newEntryId(step) {
  const used = new Set((step?.entries || []).map(entry => entry.id));
  let n = used.size + 1;
  while (used.has(`e${n}`)) n += 1;
  return `e${n}`;
}

/* ---------------- 去重 ---------------- */

const STRIP_FOR_COMPARE = /[\s。．.!！?？;；:：,，、"'“”‘’（）()【】\[\]]/g;

function bigrams(text) {
  const out = new Set();
  for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2));
  return [...out];
}

/** 两条是不是同一句话：去掉标点空白后相同，或字符二元组 Dice 相似度不低于 0.85（换个说法重复也算）。 */
export function sameText(a, b) {
  const na = String(a || '').toLowerCase().replace(STRIP_FOR_COMPARE, '');
  const nb = String(b || '').toLowerCase().replace(STRIP_FOR_COMPARE, '');
  if (!na || !nb) return false;
  if (na === nb) return true;
  const A = bigrams(na), B = new Set(bigrams(nb));
  if (!A.length || !B.size) return false;
  return (2 * A.filter(x => B.has(x)).length) / (A.length + B.size) >= 0.85;
}

/* ---------------- AI 回复 ---------------- */

function tryParse(text) {
  try { return JSON.parse(text); } catch { /* 去掉多余的逗号再试一次 */ }
  try { return JSON.parse(text.replace(/,\s*([}\]])/g, '$1')); } catch { return null; }
}

/** 找出带指定字段的 JSON 信封，忽略字符串里的括号。旧版 entries 也允许直接返回数组。 */
export function findEnvelope(source, field = 'entries') {
  const text = String(source || '');
  if (field === 'entries' && text.trim().startsWith('[')) {
    const list = tryParse(text.trim());
    if (Array.isArray(list)) return { entries: list, summary: '' };
  }
  // 只认带 entries 的对象：模型在正文里提到的其它 JSON 片段不能顶掉真正的信封。
  // 用总字符扫描预算代替死限次数，既容忍前文有很多代码花括号，又保证大段残缺输出不退化成平方级扫描。
  let budget = 2_000_000;
  for (let start = text.indexOf('{'); start >= 0 && budget > 0; start = text.indexOf('{', start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i += 1) {
      if (--budget <= 0) return null;
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}' && --depth === 0) {
        const obj = tryParse(text.slice(start, i + 1));
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          if (Object.hasOwn(obj, field)) return obj;
          // 已完整解析的非信封对象：跳过其内部嵌套花括号，避免重复扫描
          start = i;
        }
        break;
      }
    }
  }
  return null;
}

/**
 * 解析 AI 的草稿回复。模型可能把 JSON 包在代码围栏里，或前后带说明文字，都能认。
 * 条目和选项允许只写字符串；条数、槽位数、选项数在这里截到上限。
 * entries 为空数组是有效的「没有要补充的」；给了条目却一条都不可用，按没解析出来处理。
 * @returns {{ entries: { origin: string, confirmed: boolean, parts: object[] }[], summary: string } | null}
 *          找不到带 entries 的 JSON 时返回 null，调用方按「没有返回可解析的草稿」处理。
 */
export function parseDraftReply(text) {
  // 模型长输出时最终 JSON 信封在尾部：取末尾 200 KB，既不丢最终回复，又避免同步扫描卡住界面。
  const raw = String(text || '').slice(-200_000);
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1]).reverse();
  for (const source of [...fenced, raw]) {
    const env = findEnvelope(source);
    if (!env) continue;
    const list = Array.isArray(env.entries) ? env.entries : isObject(env.entries) ? Object.values(env.entries) : null;
    if (!list) continue;
    const entries = list.slice(0, MAX_DRAFT_ENTRIES).map(item => normalizeEntry(item, 'ai')).filter(Boolean);
    if (list.length && !entries.length) continue;
    return { entries, summary: clip(env.summary ?? env.note ?? env.message, 120) };
  }
  return null;
}

/* ---------------- 提示词 ---------------- */

const MODE_LABEL = { seed: '起草', continue: '续写', rewrite: '改写' };

const REPLY_FORMAT = `{
  "entries": [
    "没有要确认的地方，就直接写一句结论",
    { "parts": [ "句子的前半 ",
      { "question": "需要用户决定什么？", "why": "为什么需要现在决定",
        "value": "你的推断", "options": [ { "label": "选项名", "desc": "代价或说明", "suggested": true }, "也可以只写选项名" ] },
      "句子的后半" ] }
  ],
  "summary": "一句话说明这次写了什么"
}`;

const RULES = `规则：
- 每一条都是一个结论或规则，用陈述句写；不写问句，不写「问题：」「回答：」。
- 一条规则只出现一次：上面草稿里已有的内容（包括其它步骤）不要再写，换个说法重复也不算新内容。
- 先写下你的判断和具体建议，不要只罗列可能性。
- 确实需要用户决定、而你拿不准的地方，就在句子对应的那个位置留一个槽位；槽位给 2 到 4 个选项，写清每个选项的代价，把你推荐的一项标 "suggested": true，并把当前推断写进 "value"。
- 一条不超过 60 个字；不分析代码实现，不给技术方案。`;

/** 四步草稿全文 + 用户否决过的改写。每次请求都带上，AI 不再只看得到当前这一步。 */
export function draftContext({ steps, draft }) {
  const titleOf = key => steps.find(s => s.key === key)?.title || key;
  const lines = ['【四步草稿】'];
  for (const step of steps) {
    const cur = draft?.[step.key];
    lines.push(`【${step.title}】`);
    if (!cur?.entries?.length) { lines.push('（未起草）'); continue; }
    cur.entries.forEach((entry, i) => {
      const tag = entryTag(entry, cur);
      const proposal = cur.proposals?.[entry.id];
      // 有改写建议还没处理时，把建议也带上：续写不要再重复这条建议。
      const note = proposal
        ? `（${TAG_LABEL.revise}，建议改为：${entryText({ parts: proposal.parts }, { markOpen: true })}）`
        : isPending(entry, cur) ? `（${tag.label}）` : '';
      lines.push(`${i + 1}. ${entryText(entry, { markOpen: true })}${note}`);
    });
  }
  const objections = Object.entries(draft || {}).flatMap(([key, step]) =>
    (step?.objections || []).map(item => `- ${titleOf(key)}：${item.reason}（被否决的改写：${item.proposalText}）`));
  if (objections.length) {
    lines.push('', '【用户否决过的改写】（用户认为这样改不对，原因如下，不要再这样写）', ...objections);
  }
  return lines.join('\n');
}

/**
 * 拼装三种请求的提示词：seed（步骤为空时起草）、continue（只补没有的）、rewrite（改写用户指出的一条）。
 * @param {{ steps: { key: string, title: string, question: string }[], draft: object, key: string, mode: string,
 *           name: string, notes?: string, entry?: object, entryNo?: number, reason?: string }} p
 */
export function buildDraftPrompt({ steps, draft, key, mode, name, notes = '', entry = null, entryNo = 0, reason = '' }) {
  const step = steps.find(s => s.key === key);
  if (!step || !MODE_LABEL[mode]) return '';
  const head = [`【需求草稿 · ${step.title} · ${MODE_LABEL[mode]}】`, `需求：${name || '（未命名）'}`];
  if (String(notes || '').trim()) head.push('', `【补充说明】${String(notes).trim()}`);

  let task = '';
  if (mode === 'seed') {
    task = `这一步要回答的问题是：${step.question}\n这一步还没有草稿。请起草「${step.title}」的需求草稿，3 到 6 条。`;
  } else if (mode === 'continue') {
    task = `这一步现有的草稿见上面。只补充「${step.title}」里还没有的结论，最多 3 条；确实没有要补的就输出 { "entries": [], "summary": "没有要补充的" }。`;
  } else {
    task = [`我认为「${step.title}」第 ${entryNo} 条不对。`, `原条目：${entryText(entry)}`, `哪里不对：${reason}`,
      '请只改写这一条，entries 里只放改写后的这一条；保留原来已经确认过的槽位答案；出现新的、需要我决定的地方可以留槽位。'].join('\n');
  }
  return [...head, '', draftContext({ steps, draft }), '', task, '', RULES, '',
    '只输出下面这样的一个 JSON 对象，不要输出其它文字：', REPLY_FORMAT].join('\n');
}
