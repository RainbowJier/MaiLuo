/**
 * 讨论回复的解析与展示清洗（纯函数）。
 *
 * 新契约（submitGuideStep 注入的提示词）只有三行：
 *   理解：一句话复述
 *   缺口：关键点1；关键点2；无
 *   追问：问题1；问题2
 *
 * 历史回复可能是任意 Markdown 长文：退回「首行摘要 + 清洗后的正文」，
 * 不把 `##` / `**` 原样暴露给用户，也不使用 v-html。
 */

export const MAX_FEEDBACK_ITEMS = 5;

const SECTION_HEADER = /^(我的理解|理解|缺口|遗漏(?:或矛盾)?|差异|追问|需要确认|待确认)\s*[:：]\s*(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+/;
const FENCE = /^\s*```/;

const EMPTY_WORDS = new Set(['无', '没有', '暂无', '无缺口', '无追问', '无需', 'none', 'n/a', 'na', '-', '—']);

function sectionOf(word) {
  if (/理解/.test(word)) return 'understanding';
  if (/缺口|遗漏|差异/.test(word)) return 'gaps';
  return 'questions';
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
  const out = { structured: false, understanding: '', gaps: [], questions: [], lines: [] };
  if (!raw) return out;

  const push = (section, value) => {
    const items = splitPoints(value);
    if (!items.length) return;
    if (section === 'understanding') {
      out.understanding = [out.understanding, items.join(' ')].filter(Boolean).join(' ');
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
  return out;
}

/** 合并「缺口 + 追问」为一张待确认清单，并按去尾标点后的文本去重。 */
export function pendingFeedbackItems(parsed) {
  const seen = new Set();
  const items = [];
  for (const source of [...(parsed?.gaps || []), ...(parsed?.questions || [])]) {
    const text = String(source || '').trim();
    const key = text.replace(/\s+/g, '').replace(/[。．.!！?？;；:：,，、]+$/g, '').toLowerCase();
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

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 在回答草稿里定位某条问题的问答块（「问题：…\n回答：…」）。 */
export function locateDraftAnswer(draft, question) {
  const text = String(draft || '');
  const q = String(question || '').trim();
  if (!q) return null;
  const head = `问题：${q}\n回答：`;
  const start = text.indexOf(head);
  if (start < 0) return null;
  const valueStart = start + head.length;
  const rest = text.slice(valueStart);
  const gap = rest.indexOf('\n\n');
  const valueEnd = valueStart + (gap < 0 ? rest.length : gap);
  return { answer: text.slice(valueStart, valueEnd).trim(), start: valueStart, end: valueEnd };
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
  const head = `问题：${q}\n回答：`;
  const pattern = new RegExp(`${escapeRegExp(head)}([^\\n\\r]*)`, 'g');
  const matches = [...text.matchAll(pattern)];
  if (!matches.length) return null;

  const previous = matches[0][1].trim();
  let out = text;
  // 从后往前删同题重复块，前面的位置不受影响。
  for (let i = matches.length - 1; i >= 1; i--) {
    out = removeBlock(out, matches[i].index, matches[i].index + matches[i][0].length);
  }
  if (previous !== a) {
    const valueStart = matches[0].index + head.length;
    out = out.slice(0, valueStart) + a + out.slice(valueStart + matches[0][1].length);
  }
  return { text: out, previous };
}
