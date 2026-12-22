/**
 * 功能代码设计的纯数据工具。设计产物为 { document: string }，可直接编辑。
 * 旧文档提取只复制明确命名的 ATX 标题章节，不删除或改写需求原文。
 */

const text = value => typeof value === 'string' ? value : '';

/** 创建独立的、可编辑的代码设计产物。 */
export function createCodeDesign(markdown = '') {
  return { document: text(markdown) };
}

/** 返回当前编辑内容，不额外添加标题或占位内容。 */
export function buildCodeDesignMarkdown(design) {
  return text(design?.document);
}

function designKind(title) {
  const normalized = title
    .replace(/\s+#+\s*$/, '')
    .replace(/^\s*(?:(?:第[一二三四五六七八九十百\d]+[章节部分]\s*)|(?:[一二三四五六七八九十百]+[、.．]\s*)|(?:\d+(?:[.．]\d+)*[、.．]?\s+))/, '')
    .trim();
  if (/^(?:建议接口|接口建议|接口清单|接口契约|接口设计|接口详细设计|API\s*(?:设计|接口|清单))$/i.test(normalized)) return 'interface';
  if (/^(?:功能设计|功能详细设计|代码设计|功能代码设计|功能实现方案|技术实现方案|技术设计|建议的数据关系|数据库设计|数据表设计)$/i.test(normalized)) return 'function';
  return null;
}

// 只识别独立标题，不将代码块、缩进代码、引用或 HTML 注释里的示例当作章节。
function headingsOf(source) {
  const headings = [];
  const lines = source.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) || [];
  let offset = 0;
  let fence = null;
  let comment = false;
  for (const line of lines) {
    if (!line) continue;
    const content = line.replace(/(?:\r\n|\r|\n)$/, '');
    if (fence) {
      const closing = content.match(/^ {0,3}(`+|~+)[ \t]*$/);
      if (closing && closing[1][0] === fence.char && closing[1].length >= fence.length) fence = null;
      offset += line.length;
      continue;
    }
    if (comment) {
      if (content.includes('-->')) comment = false;
      offset += line.length;
      continue;
    }
    const opening = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (opening && !(opening[1][0] === '`' && opening[2].includes('`'))) {
      fence = { char: opening[1][0], length: opening[1].length };
      offset += line.length;
      continue;
    }
    const heading = content.match(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/);
    if (heading) headings.push({ start: offset, bodyStart: offset + line.length, level: heading[1].length, title: heading[2], kind: designKind(heading[2]) });
    const commentStart = content.indexOf('<!--');
    if (commentStart !== -1 && content.indexOf('-->', commentStart + 4) === -1) comment = true;
    offset += line.length;
  }
  return headings;
}

function hasSectionContent(body) {
  // 标题和常见占位文字不代表已有设计；其他内容原样保留，不猜测其语义。
  return body.split(/\r\n|\r|\n/).some(line => {
    const value = line.trim();
    if (!value || /^#{1,6}(?:\s+|$)/.test(value)) return false;
    if (/^(?:[-*+]\s*)?(?:暂无|无|待补充|待完善|待设计|TODO|TBD)[。.!！\s]*$/i.test(value)) return false;
    return true;
  });
}

/**
 * 返回 { requirementMarkdown, design, sections, hasContent }。
 * sections 中的 start/end 是原字符串的 UTF-16 偏移，markdown 是精确原文。
 * 仅提取明确标题的完整子树；嵌套设计标题不会重复提取。空章节也保留在 sections。
 * 原需求始终原样返回，调用方可安全比较或选择如何处理迁移。
 */
export function extractCodeDesign(requirementMarkdown = '') {
  const source = text(requirementMarkdown);
  const headings = headingsOf(source);
  const sections = [];
  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i];
    if (!heading.kind || (sections.length && heading.start < sections[sections.length - 1].end)) continue;
    let end = source.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= heading.level) { end = headings[j].start; break; }
    }
    // 含业务需求子章节的混合章节不能整体当成设计复制；其独立设计子章节仍可识别。
    const mixed = headings.slice(i + 1).some(child => child.start < end &&
      /^(?:[\d.、\s]+)?(?:(?:业务)?功能需求|需求概述|功能范围|业务规则|核心流程|验收标准|验收示例)$/.test(child.title.trim()));
    if (mixed) continue;
    sections.push({
      kind: heading.kind,
      title: heading.title,
      start: heading.start,
      end,
      markdown: source.slice(heading.start, end),
      hasContent: hasSectionContent(source.slice(heading.bodyStart, end)),
    });
  }
  const populated = sections.filter(section => section.hasContent);
  let requirements = source;
  for (const part of [...populated].reverse()) requirements = requirements.slice(0, part.start) + requirements.slice(part.end);
  return {
    requirementMarkdown: source,
    requirements: populated.length ? requirements.trim() : source,
    design: createCodeDesign(populated.map(section => section.markdown).join('\n\n')),
    sections,
    hasContent: populated.length > 0,
  };
}
