/**
 * 讨论回复的解析与展示清洗（纯函数）。
 *
 * 新契约（submitGuideStep 注入的提示词）只有四行：
 *   理解：一句话复述
 *   缺口：关键点1；关键点2；无
 *   追问：问题1；问题2
 *   候选：问题1的选项A/选项B；问题2的选项A/选项B（可选，旧回复没有这一行）
 *
 * 历史回复可能是任意 Markdown 长文：退回「首行摘要 + 清洗后的正文」，
 * 不把 `##` / `**` 原样暴露给用户，也不使用 v-html。
 */

export const MAX_FEEDBACK_ITEMS = 5;

const SECTION_HEADER = /^(我的理解|理解|缺口|遗漏(?:或矛盾)?|差异|追问|需要确认|待确认|候选(?:答案)?|快捷回答|可选答案)\s*[:：]\s*(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+/;
const FENCE = /^\s*```/;

const EMPTY_WORDS = new Set(['无', '没有', '暂无', '无缺口', '无追问', '无需', 'none', 'n/a', 'na', '-', '—']);

const MAX_QUICK_ANSWERS = 3;

function sectionOf(word) {
  if (/理解/.test(word)) return 'understanding';
  if (/缺口|遗漏|差异/.test(word)) return 'gaps';
  if (/追问|需要确认|待确认/.test(word)) return 'questions';
  return 'candidates';
}

function isNoise(value) {
  const clean = String(value || '').replace(/[。.!！?？\s]/g, '').toLowerCase();
  return !clean || EMPTY_WORDS.has(clean);
}

/** 去掉 Markdown 标记，只留可读文本（不解析 HTML）。 */
export function cleanFeedbackLine(line) {
  return String(line ?? '')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*(?:[-*•·]|\d+[.)、])\s+/, '')
    .trim();
}

function splitPoints(value) {
  return String(value || '')
    .split(/[;；]/)
    .map(cleanFeedbackLine)
    .filter(v => v && !isNoise(v));
}

/**
 * @returns {{ structured: boolean, understanding: string, gaps: string[], questions: string[], lines: {heading:boolean,text:string}[] }}
 */
export function parseFeedback(text) {
  const raw = String(text || '').trim();
  const out = { structured: false, understanding: '', gaps: [], questions: [], candidates: [], lines: [] };
  if (!raw) return out;

  const push = (section, value) => {
    const items = splitPoints(value);
    if (!items.length) return;
    if (section === 'understanding') {
      out.understanding = [out.understanding, items.join(' ')].filter(Boolean).join(' ');
      return;
    }
    if (section === 'candidates') {
      // 每组对应一个追问：组内用「/」分隔选项，组间用「；」。
      for (const item of items) {
        out.candidates.push(item.split(/[/／|｜]/).map(cleanFeedbackLine)
          .filter(v => v && !isNoise(v)).slice(0, MAX_QUICK_ANSWERS));
      }
      return;
    }
    const list = section === 'gaps' ? out.gaps : out.questions;
    for (const item of items) if (!list.includes(item)) list.push(item);
  };

  let section = null;
  for (const source of raw.split(/\r?\n/)) {
    if (FENCE.test(source)) continue;
    const line = cleanFeedbackLine(source);
    if (!line) {
      out.lines.push({ heading: false, text: '' });
      continue;
    }

    const m = line.match(SECTION_HEADER);
    if (m) {
      out.structured = true;
      section = sectionOf(m[1]);
      if (m[2].trim()) push(section, m[2]);
      out.lines.push({ heading: false, text: line });
      continue;
    }

    if (HEADING.test(source)) {
      // 历史长文里的普通小标题：结束当前段，不把无关内容吞进「缺口」。
      section = null;
      out.lines.push({ heading: true, text: line });
      continue;
    }

    if (section) push(section, line);
    out.lines.push({ heading: false, text: line });
  }

  if (!out.structured) {
    // 优先取第一段正文，避免折叠摘要只剩一个「## 我理解的需求」小标题。
    const first = out.lines.find(l => l.text && !l.heading) || out.lines.find(l => l.text);
    out.understanding = first ? first.text : '';
  }
  out.gaps = out.gaps.slice(0, MAX_FEEDBACK_ITEMS);
  out.questions = out.questions.slice(0, MAX_FEEDBACK_ITEMS);
  // 候选按下标与追问对齐；多出来的组忽略，缺的组补空数组。
  out.candidates = out.candidates.slice(0, out.questions.length);
  while (out.candidates.length < out.questions.length) out.candidates.push([]);
  return out;
}

/** 题目只归一空白和尾标点，不做语义合并；前缀避免对象键与原型属性冲突。 */
export function questionKey(question) {
  const key = String(question || '').trim().replace(/\s+/g, '').replace(/[。．.!！?？;；:：,，、]+$/g, '').toLowerCase();
  return key ? `q:${key}` : '';
}

/** 按追问顺序取快捷候选答案；旧的三行回复没有候选，返回空表。 */
export function quickAnswerOptions(parsed) {
  const map = {};
  (parsed?.questions || []).forEach((question, index) => {
    const options = (parsed?.candidates?.[index] || []).filter(Boolean);
    const key = questionKey(question);
    if (key && options.length) map[key] = options;
  });
  return map;
}

/** 合并「缺口 + 追问」为一张待确认清单，并按去尾标点后的文本去重。 */
export function pendingFeedbackItems(parsed) {
  const seen = new Set();
  const items = [];
  for (const source of [...(parsed?.gaps || []), ...(parsed?.questions || [])]) {
    const text = String(source || '').trim();
    const key = questionKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push(text);
  }
  return items;
}

/** 折叠状态的摘要：结构化回复给待确认数量，历史长文标「自由回复」。 */
export function feedbackSummary(parsed) {
  if (!parsed?.structured) return parsed?.understanding ? '自由回复' : '';
  return `${pendingFeedbackItems(parsed).length} 个待确认`;
}

/** 过滤用户点过「忽略」的条目。 */
export function visibleFeedbackItems(items, ignored) {
  const hide = new Set((ignored || []).map(x => String(x ?? '').trim()).filter(Boolean));
  return (items || []).filter(x => !hide.has(x));
}

/** 新答案遇到空段落或问答标记时，用显式续行保存，避免与草稿块分隔混淆。 */
export function serializeDraftAnswer(answer) {
  const text = String(answer || '').replace(/\r\n/g, '\n').trim();
  const lines = text.split('\n');
  const needsContinuation = /\n[ \t]*\n/.test(text) || lines.some(line => /^问题[：:]|^  \|/.test(line));
  return needsContinuation ? lines.map((line, i) => i ? `  | ${line}` : line).join('\n') : text;
}

/** 提取草稿中的问答块；显式续行可保留空段落，普通空行仍分隔自由文本。 */
export function draftQuestionAnswers(draft) {
  const text = String(draft || '');
  const pattern = /^问题[：:]([^\r\n]+)\r?\n回答[：:]/gm;
  const heads = [...text.matchAll(pattern)];
  return heads.map((head, i) => {
    const start = head.index;
    const valueStart = start + head[0].length;
    const next = heads[i + 1]?.index ?? text.length;
    const rest = text.slice(valueStart, next);
    const gap = /\r?\n[ \t]*\r?\n/.exec(rest);
    const value = rest.slice(0, gap ? gap.index : rest.length).replace(/[\r\n]+$/, '');
    const end = valueStart + value.length;
    const answer = value.replace(/\r\n/g, '\n').split('\n')
      .map((line, index) => index && line.startsWith('  | ') ? line.slice(4) : line).join('\n').trim();
    return { question: head[1].trim(), answer,
      start, valueStart, end, key: questionKey(head[1]) };
  }).filter(row => row.key);
}

/** 卡片展示同题的首个有效答案，与覆盖行为保持一致。 */
export function confirmedQuestionAnswers(draft) {
  const seen = new Set();
  return draftQuestionAnswers(draft).filter(row => {
    if (!row.answer || seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  });
}

/** 从预览里移除结构化问答，保留用户原先的自由文本。 */
export function draftFreeText(draft) {
  let text = String(draft || '');
  const blocks = draftQuestionAnswers(text);
  for (const block of blocks.reverse()) text = removeBlock(text, block.start, block.end);
  return text.trim();
}

/** 基础回答单独编辑时，结构化问答块原样保留，不把它们重复放进编辑框。 */
export function replaceDraftFreeText(draft, value) {
  const source = String(draft || '');
  const blocks = draftQuestionAnswers(source).map(row => source.slice(row.start, row.end));
  return [String(value || '').trim(), ...blocks].filter(Boolean).join('\n\n');
}

/** 在回答草稿里定位某条问题的问答块，容忍空白和尾标点差异。 */
export function locateDraftAnswer(draft, question) {
  const key = questionKey(question);
  const row = key && draftQuestionAnswers(draft).find(item => item.key === key);
  return row ? { answer: row.answer, start: row.valueStart, end: row.end } : null;
}

/** 删掉一个问答块；连带清掉与相邻块之间的空行，避免留下多余空白。 */
function removeBlock(text, start, end) {
  if (start >= 2 && text.slice(start - 2, start) === '\n\n') start -= 2;
  else if (text.slice(end, end + 2) === '\n\n') end += 2;
  return text.slice(0, start) + text.slice(end);
}

/** 把「1. 回答」编号列表按序号映射回问题；缺失、空值或「待补充」跳过。 */
export function parseNumberedAnswers(text, questions) {
  const list = (Array.isArray(questions) ? questions : []).map(q => String(q || '').trim()).filter(Boolean);
  const out = [];
  if (!list.length) return out;
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d{1,2})\s*[.、)）]\s*(.+?)\s*$/);
    if (!m) continue;
    const idx = Number(m[1]) - 1;
    if (idx < 0 || idx >= list.length || seen.has(idx)) continue;
    let value = cleanFeedbackLine(m[2]).replace(/^(?:回答|答)\s*[:：]\s*/, '');
    const question = list[idx];
    if (value.startsWith(question)) {
      const suffix = value.slice(question.length);
      const answer = suffix.replace(/^\s*[:：,，;；—-]+\s*/, '');
      if (answer !== suffix) value = answer;
    }
    if (!value || /^待补充[。.]?$/.test(value) || isNoise(value)) continue;
    seen.add(idx);
    out.push({ question, text: value });
  }
  return out;
}

/** 合并批量填充与单条填充记录；同一问题以时间更晚的一条为准。 */
export function mergeAutoFillRecords(reply) {
  const time = f => Date.parse(f?.updatedAt || '') || 0;
  const map = new Map();
  for (const f of [...(reply?.autoFills || []), ...(reply?.followUps || [])]) {
    const question = String(f?.question || '').trim();
    const text = String(f?.text || '').trim();
    if (!question || !text) continue;
    const prev = map.get(question);
    if (!prev || time(f) >= time(prev)) map.set(question, { ...f, question, text });
  }
  return [...map.values()];
}

/**
 * 把草稿里某条问题的回答改写为新值。
 * 有问答块时覆盖第一块，并清掉旧版本重复追加留下的同题块；没有则返回 null 交给调用方追加。
 * @returns {{ text: string, previous: string } | null}
 */
export function rewriteDraftAnswer(draft, question, answer) {
  const text = String(draft || '');
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (!text || !q || !a) return null;
  const key = questionKey(question);
  const matches = draftQuestionAnswers(text).filter(row => row.key === key);
  if (!matches.length) return null;

  const first = matches[0];
  let out = text;
  // 从后往前删同题重复块，多行答案一起删除，不触碰其他正文。
  for (let i = matches.length - 1; i >= 1; i--) {
    out = removeBlock(out, matches[i].start, matches[i].end);
  }
  out = out.slice(0, first.valueStart) + serializeDraftAnswer(a) + out.slice(first.end);
  return { text: out, previous: first.answer };
}

/** 从回答草稿里删掉某条问题的全部问答块，其余正文原样保留；没有对应块时返回 null。 */
export function removeDraftAnswer(draft, question) {
  const text = String(draft || '');
  const key = questionKey(question);
  const matches = key ? draftQuestionAnswers(text).filter(row => row.key === key) : [];
  if (!matches.length) return null;
  let out = text;
  for (let i = matches.length - 1; i >= 0; i -= 1) out = removeBlock(out, matches[i].start, matches[i].end);
  return { text: out.trim(), previous: matches[0].answer };
}
