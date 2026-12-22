import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodeDesign, buildCodeDesignMarkdown, extractCodeDesign } from '../src/code-design.js';

test('copies explicit design sections and preserves the complete original requirement', () => {
  const source = '# 订单需求\r\n\r\n## 功能需求\r\n用户可以创建订单。\r\n\r\n## 2. 接口设计\r\n### 创建订单\r\nPOST /orders\r\n\r\n## 功能设计\r\n校验库存后创建订单。\r\n\r\n## 验收标准\r\n创建成功。\r\n';
  const result = extractCodeDesign(source);
  assert.equal(result.requirementMarkdown, source);
  assert.equal(result.hasContent, true);
  assert.deepEqual(result.sections.map(s => s.kind), ['interface', 'function']);
  for (const section of result.sections) assert.equal(source.slice(section.start, section.end), section.markdown);
  const markdown = buildCodeDesignMarkdown(result.design);
  assert.match(markdown, /POST \/orders/);
  assert.match(markdown, /校验库存后创建订单/);
  assert.doesNotMatch(markdown, /用户可以创建订单|验收标准/);
});

test('distinguishes empty design from meaningful text and keeps empty section evidence', () => {
  for (const input of ['', '## 功能需求\n可查询订单', '## 接口设计\n\n### 创建\n待补充\n## 功能设计\n- 暂无\n']) {
    const result = extractCodeDesign(input);
    assert.equal(result.requirementMarkdown, input);
    assert.equal(result.hasContent, false);
    assert.equal(result.design.document, '');
  }
  assert.equal(extractCodeDesign('## 接口设计\n无\n').sections.length, 1);
  assert.equal(extractCodeDesign('## 接口设计\n无须认证\n').hasContent, true);
});

test('ignores headings in fenced examples, comments, quotations and indented code', () => {
  const source = '```md\n## 接口设计\nPOST /fake\n```\n<!--\n## 功能设计\n伪内容\n-->\n> ## 接口设计\n    ## 功能设计\n## 业务功能需求\n用户可下单\n';
  const result = extractCodeDesign(source);
  assert.equal(result.hasContent, false);
  assert.deepEqual(result.sections, []);
  assert.equal(result.requirementMarkdown, source);
});

test('handles nested and repeated sections without duplicate extraction', () => {
  const source = '# 需求\n## 功能代码设计\n总说明\n### 接口设计\nGET /a\n## API 设计\nGET /b\n## API 设计\nGET /c';
  const result = extractCodeDesign(source);
  assert.equal(result.sections.length, 3);
  assert.equal((result.design.document.match(/GET \/a/g) || []).length, 1);
  assert.match(result.design.document, /GET \/b/);
  assert.match(result.design.document, /GET \/c/);
});

test('does not copy a mixed design section containing business requirements', () => {
  const source = '## 功能设计\n### 功能需求\n客户可以退款\n### 接口设计\nPOST /refunds\n## 后续\n保留';
  const result = extractCodeDesign(source);
  assert.equal(result.requirementMarkdown, source);
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0].kind, 'interface');
  assert.doesNotMatch(result.design.document, /客户可以退款/);
  assert.match(result.design.document, /POST \/refunds/);
});

test('produces independent editable data and deterministic results', () => {
  const source = '## 接口设计\nGET /orders\n';
  const first = extractCodeDesign(source);
  const again = extractCodeDesign(source);
  assert.deepEqual(first, again);
  first.design.document += '\n用户编辑';
  assert.equal(again.design.document.includes('用户编辑'), false);
  assert.equal(buildCodeDesignMarkdown(first.design), first.design.document);
  assert.deepEqual(createCodeDesign(), { document: '' });
  assert.equal(buildCodeDesignMarkdown(null), '');
  assert.deepEqual(extractCodeDesign(null), extractCodeDesign(''));
});
