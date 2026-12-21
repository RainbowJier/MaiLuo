import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRequirements, applyRequirementFix } from '../src/requirement-check.js';

// Based on the req-12 department document; sales-east deliberately conflicts.
const document = `# 部门管理需求文档
## 业务规则
### 部门基础规则
- 部门编码不能为空，建议使用 2 至 30 位小写字母、数字或下划线，并以字母开头
## 验收示例
### 新增下级部门
输入
- 部门编码为 \`sales-east\`
预期结果
- 创建成功
例外
- 部门编码为 \`bad-code\` → 创建失败
### 拒绝不合法编码
输入
- 部门编码为 \`bad-code\`
预期结果
- 创建失败
`;

test('detects the req-12 conflict, locates both pieces of evidence and preserves negative examples', () => {
  const findings = checkRequirements(document);
  assert.equal(findings.length, 1);
  const [finding] = findings;
  assert.equal(finding.field, '部门编码');
  assert.equal(finding.value, 'sales-east');
  assert.equal(finding.rule.line, 4);
  assert.match(finding.rule.section, /部门基础规则/);
  assert.match(finding.example.section, /新增下级部门/);
  assert.equal(document.slice(finding.example.start, finding.example.end), 'sales-east');
  assert.equal(finding.replacement, 'sales_east');
  assert.match(finding.relaxedRule, /连字符/);
  const fixed = applyRequirementFix(document, document, finding, 'example', finding.replacement);
  assert.match(fixed, /bad-code/);
  assert.equal(checkRequirements(fixed).length, 0);
  const relaxed = applyRequirementFix(document, document, finding, 'rule', finding.relaxedRule);
  assert.equal(checkRequirements(relaxed).length, 0);
});

test('recognizes the compact acceptance example used by the UI regression', () => {
  const text = '# 部门管理\n\n## 3. 业务规则\n部门编码仅允许小写字母、数字、下划线。\n\n## 9. 验收示例\n部门编码为 `sales-east`，创建成功。';
  const [finding] = checkRequirements(text);
  assert.equal(finding.value, 'sales-east');
  assert.equal(finding.replacement, 'sales_east');
  assert.equal(checkRequirements(text.replace('创建成功', '创建失败')).length, 0);
  assert.equal(checkRequirements(text.replace('创建成功', '无法创建成功')).length, 0);
  assert.equal(checkRequirements(applyRequirementFix(text, text, finding, 'example', finding.replacement)).length, 0);
});

test('rejects stale previews and restricts changes to the selected range', () => {
  const finding = checkRequirements(document)[0];
  assert.equal(applyRequirementFix(document + '\n其他编辑', document, finding, 'example', 'sales_east'), null);
  assert.equal(applyRequirementFix(document, document, finding, 'example', 'a\nb'), null);
  assert.equal(applyRequirementFix(document, document, finding, 'rule', 'a\nb'), null);
  assert.equal(applyRequirementFix(document, document, finding, 'unknown', 'x'), null);
  const updated = applyRequirementFix(document, document, finding, 'example', 'custom_code');
  assert.equal(updated, document.replace('sales-east', 'custom_code'));
});

test('checks length, case and initial letter for other explicit field rules', () => {
  const source = `## 规则\n- 商品代码必须由大写字母和数字组成，长度 3 至 5 位，并以字母开头\n## 验收用例\n### 创建商品\n#### 输入\n- 商品代码：\`1abcde\`\n#### 预期结果\n- 保存成功\n`;
  const [finding] = checkRequirements(source);
  assert.equal(finding.field, '商品代码');
  assert.deepEqual(finding.problems, ['超过 5 位', '未以字母开头', '包含规则未允许的字符']);
  assert.equal(finding.replacement, '');
  assert.equal(finding.relaxedRule, '');
});

test('does not infer conflicts from unrelated fields, failure cases, code fences or ambiguous character rules', () => {
  const text = `## 规则\n- 部门编码使用小写字母、数字或下划线，可包含中文\n- 订单编号建议最多 4 个字符\n## 验收场景\n### 例子\n输入\n- 部门编码为 \`sales-east\`\n- 商品编号为 \`123456\`\n预期结果\n- 创建成功\n### 负例\n输入\n- 订单编号为 \`123456\`\n预期结果\n- 创建失败\n\`\`\`\n- 订单编号为 \`123456\`\n\`\`\`\n`;
  assert.deepEqual(checkRequirements(text), []);
});

test('handles quoted values and does not inspect a partial unsupported value', () => {
  const quoted = document.replace('`sales-east`', '“sales-east”');
  assert.equal(checkRequirements(quoted)[0].value, 'sales-east');
  assert.equal(checkRequirements(document.replace('`sales-east`', '`sales-east@east`')).length, 0);
});

test('confirmation checks current text, and fixes use the existing versioned save path', async () => {
  globalThis.window = { api: { saveSessions: async () => true } };
  const { S, createRequirement, activeSession, saveDiscussionDocument, confirmDiscussion } = await import('../src/store.js');
  S.config.root = 'test';
  createRequirement('需求检查');
  assert.equal(saveDiscussionDocument(document), true);
  const session = activeSession();
  const originalVersion = session.discussion.version;
  const [finding] = checkRequirements(document);
  assert.equal(confirmDiscussion(), false);
  assert.equal(confirmDiscussion({ document: 'outdated', ignored: [finding.id] }), false);
  const fixed = applyRequirementFix(document, document, finding, 'example', finding.replacement);
  assert.equal(saveDiscussionDocument(fixed), true);
  assert.equal(session.discussion.version, originalVersion + 1);
  assert.equal(session.discussion.history[0].document, document.trim());
  assert.equal(confirmDiscussion(), true);
  assert.equal(session.discussion.confirmed, true);
  assert.equal(session.stage, 'dbDesign');
  createRequirement('暂时忽略');
  saveDiscussionDocument(document);
  assert.equal(confirmDiscussion({ document: document.trim(), ignored: [finding.id] }), true);
});

test('keeps CRLF offsets and only checks acceptance inputs', () => {
  const text = document.replace(/\n/g, '\r\n').replace('例外\r\n', '- 部门编码为 `north-west`\r\n例外\r\n');
  const findings = checkRequirements(text);
  assert.equal(findings.length, 1); // only inputs before the result belong to the input phase
  assert.equal(text.slice(findings[0].example.start, findings[0].example.end), 'sales-east');
  assert.equal(checkRequirements(document.replace('sales-east', 'sales_east')).length, 0);
});
