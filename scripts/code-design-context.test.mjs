import test from 'node:test';
import assert from 'node:assert/strict';
import { compileStageContext } from '../shared/context-compiler.mjs';

const draft = {
  goal: { entries: [{ id: 'goal-1', origin: 'me', parts: ['支持离线整理笔记'] }] },
};
const dbDesign = {
  dialect: 'mysql',
  tables: [{ name: 'notes', status: 'existing', fields: [{ name: 'title', type: 'VARCHAR(100)' }] }],
};
const document = '# 功能设计\n复用本地笔记模块。\n\n# 接口设计\n无 API，接口设计不适用。';

test('codeDesign 编译需求和数据库上下文并要求完整、基于事实的 Markdown 设计', () => {
  const { systemPrompt, userPrompt } = compileStageContext({
    stage: 'codeDesign',
    requirementName: '笔记整理',
    draft,
    stages: { dbDesign: { data: dbDesign } },
    frontendRel: 'src',
  });
  assert.match(systemPrompt, /只读/);
  assert.match(systemPrompt, /document/);
  for (const text of ['笔记整理', '支持离线整理笔记', 'notes', 'title', 'src', '功能设计', '接口设计', '方法', '路径', '入参', '出参', '错误处理', '权限', '待确认', '无接口项目明确说明不适用', '禁止虚构接口']) {
    assert.ok(userPrompt.includes(text), `缺少 ${text}`);
  }
  assert.match(userPrompt, /Markdown/);
});

test('tasks 和 implement 注入原始或包装后的完整设计文档', () => {
  for (const stage of ['tasks', 'implement']) {
    for (const value of [{ document }, { data: { document } }]) {
      const { userPrompt } = compileStageContext({ stage, stages: { codeDesign: value, dbDesign } });
      assert.ok(userPrompt.includes(document));
      assert.match(userPrompt, /任务拆分与实现以此为准/);
      assert.match(userPrompt, /notes/);
    }
  }
});

test('缺失、空白或无效代码设计不会注入空章节，其他阶段不注入设计', () => {
  for (const value of [undefined, null, {}, { document: '  ' }, { document: 123 }, { data: null }]) {
    for (const stage of ['tasks', 'implement']) {
      const { userPrompt } = compileStageContext({ stage, stages: { codeDesign: value } });
      assert.ok(!userPrompt.includes('【已确认的代码设计方案'));
    }
  }
  const { userPrompt } = compileStageContext({ stage: 'dbDesign', stages: { codeDesign: { document } } });
  assert.ok(!userPrompt.includes(document));
});

test('设计文档参与确定性预算裁剪并报告截断', () => {
  for (const stage of ['tasks', 'implement']) {
    const args = { stage, maxChars: 1600, stages: { codeDesign: { document: '# 功能设计\n' + '设计细节'.repeat(2000) } } };
    const first = compileStageContext(args);
    assert.deepEqual(first, compileStageContext(args));
    assert.ok(first.systemPrompt.length + first.userPrompt.length <= args.maxChars);
    assert.ok(first.truncatedSections.includes('codeDesign'));
    assert.match(first.userPrompt, /已截断/);
  }
});
