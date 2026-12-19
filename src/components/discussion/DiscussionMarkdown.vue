<script>
import { h } from 'vue';

// 仅生成固定的排版节点。HTML、链接和图片地址保留为文本，不加载资源或触发导航。
function inline(text) {
  const result = [];
  const tokens = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*]+)\*/g;
  let start = 0;
  for (const token of text.matchAll(tokens)) {
    if (token.index > start) result.push(text.slice(start, token.index));
    const [, code, bold, strong, del, em] = token;
    result.push(h(code ? 'code' : del ? 'del' : em ? 'em' : 'strong', code || bold || strong || del || em));
    start = token.index + token[0].length;
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}

const linesOf = text => text.replace(/\r\n?/g, '\n').split('\n');
const cellsOf = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
const listItem = /^(\s*)([-+*]|\d+[.)])\s+(.+)$/;

function renderBlocks(text, previous) {
  const lines = linesOf(text);
  // 按内容和出现次数比较，插入或移动段落不会误标后面的所有行。
  const counts = new Map();
  if (previous.trim()) {
    for (const line of linesOf(previous)) counts.set(line, (counts.get(line) || 0) + 1);
  }
  const compare = counts.size > 0;
  const marks = lines.map(line => {
    if (!compare) return null;
    const count = counts.get(line) || 0;
    if (count) counts.set(line, count - 1);
    return count ? null : { class: 'dc-changed', 'data-changed': '' };
  });
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const mark = marks[i];
    const line = lines[i++];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fence = /^(```|~~~)/.exec(trimmed);
    if (fence) {
      const code = [];
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) {
        code.push(h('span', marks[i], lines[i] + '\n'));
        i++;
      }
      i++;
      blocks.push(h('pre', h('code', code)));
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      blocks.push(h(`h${heading[1].length}`, mark, inline(heading[2])));
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(h('hr', mark));
      continue;
    }
    if (trimmed.includes('|') && lines[i]?.includes('|') && cellsOf(lines[i]).every(cell => /^:?-{2,}:?$/.test(cell))) {
      const row = (value, tag, attrs) => h('tr', attrs, cellsOf(value).map(cell => h(tag, inline(cell))));
      const rows = [];
      i++;
      while (lines[i]?.includes('|')) {
        rows.push(row(lines[i], 'td', marks[i]));
        i++;
      }
      blocks.push(h('div', { class: 'dc-table' }, h('table', [h('thead', [row(line, 'th', mark)]), h('tbody', rows)])));
      continue;
    }
    let item = listItem.exec(line);
    if (item) {
      const numbered = /^\d/.test(item[2]);
      const attrs = numbered ? { start: parseInt(item[2], 10) } : null;
      const items = [];
      i--;
      while (item && /^\d/.test(item[2]) === numbered) {
        const depth = Math.min(6, Math.floor(item[1].replace(/\t/g, '  ').length / 2));
        items.push(h('li', { ...marks[i], style: { marginLeft: `${depth * 1.25}em` } }, inline(item[3])));
        item = listItem.exec(lines[++i] || '');
      }
      blocks.push(h(numbered ? 'ol' : 'ul', attrs, items));
      continue;
    }
    blocks.push(trimmed.startsWith('>')
      ? h('blockquote', mark, inline(trimmed.slice(1).trim()))
      : h('p', mark, inline(trimmed)));
  }
  return blocks;
}

export default {
  props: { text: { type: String, required: true }, previous: { type: String, default: '' } },
  setup(props) {
    return () => h('div', { class: 'dc-markdown' }, renderBlocks(props.text, props.previous));
  },
};
</script>
