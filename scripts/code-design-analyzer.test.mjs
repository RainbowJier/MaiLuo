import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStagePrompt, extractStageJson, normalizeStageContract, STAGE_META } from '../electron/main/analyzer.mjs';
import { STAGE_REGISTRY, getStageJsonSchema, validateStageContract } from '../shared/contracts.mjs';
import { createStageRunner, createStageValidator } from '../daemon/stage-runner.mjs';
import { createMockProvider } from '../daemon/agent-provider.mjs';

const design = { document: '# 实现方案\n使用本地文件处理，无需 API。' };
const db = { dialect: 'mysql', tables: [{ id: 'items', name: 'items', fields: [{ name: 'id', type: 'BIGINT' }] }] };

test('codeDesign prompt covers requirements, database, interfaces and non-API projects', () => {
  const prompt = buildStagePrompt('codeDesign', { requirementDocument: '需求：导入本地文件', dbDesign: db });
  for (const value of ['需求：导入本地文件', 'items', '模块', '数据流', '方法', '路径', '入参', '出参', '错误', '权限', '边界', '不要凭空编造接口', '无 API']) {
    assert.ok(prompt.includes(value), value);
  }
  for (const stage of ['tasks', 'implement']) {
    const withDesign = buildStagePrompt(stage, { codeDesign: design });
    assert.match(withDesign, /已确认的代码设计方案/);
    assert.ok(withDesign.includes(design.document));
    assert.doesNotMatch(buildStagePrompt(stage, {}), /已确认的代码设计方案/);
  }
});

test('codeDesign uses registered schema, extraction and normalization', () => {
  assert.equal(STAGE_META.codeDesign.readOnly, true);
  assert.equal(STAGE_REGISTRY.codeDesign.toolPolicy.mode, 'read-only');
  assert.deepEqual(STAGE_REGISTRY.codeDesign.dependsOn, ['discuss', 'dbDesign']);
  assert.ok(STAGE_REGISTRY.tasks.dependsOn.includes('codeDesign'));
  assert.ok(STAGE_REGISTRY.implement.dependsOn.includes('codeDesign'));
  assert.equal(getStageJsonSchema('codeDesign').properties.document.type, 'string');
  const raw = { document: `  ${design.document}  `, ignored: true };
  assert.deepEqual(normalizeStageContract('codeDesign', raw), design);
  assert.deepEqual(extractStageJson('codeDesign', `说明\n\`\`\`json\n${JSON.stringify(raw)}\n\`\`\``), raw);
  const validate = createStageValidator('codeDesign');
  assert.deepEqual(validate(raw, '').data, design);
  assert.deepEqual(validate(null, JSON.stringify(raw)).data, design);
  for (const invalid of [{}, { document: '' }, { document: '  ' }, { document: 1 }, null]) {
    assert.equal(validateStageContract('codeDesign', invalid).success, false);
    assert.equal(normalizeStageContract('codeDesign', invalid), null);
    assert.equal(validate(invalid, '').ok, false);
  }
});

test('daemon resolves requirement and design revision heads into stage prompts', async () => {
  const heads = {
    discuss: { id: 'rd', version: 1, payload: { document: '需求：本地导入订单' } },
    dbDesign: { id: 'rb', version: 1, payload: db },
    codeDesign: { id: 'rc', version: 1, payload: design },
  };
  const specs = [];
  const provider = createMockProvider(async function* (spec) {
    specs.push(spec);
    const output = specs.length === 1 ? design : specs.length === 2
      ? { summary: '计划', tasks: [{ id: 'T1', title: '导入', files: [], deps: [], apiIds: [], accept: [] }] }
      : { summary: '完成', results: [{ taskId: 'T1', status: 'done', filesChanged: [], notes: '' }], nextSteps: [] };
    yield { type: 'result', subtype: 'success', isError: false, text: JSON.stringify(output) };
  });
  const store = {
    getRequirement: id => ({ id, name: '导入' }),
    getStageHead: (_id, stage) => heads[stage] || null,
    commitRevision: p => ({ id: 'new', version: 1, stage: p.stage, requirementId: p.requirementId }),
  };
  const runner = createStageRunner({ store, provider });
  try {
    for (const stage of ['codeDesign', 'tasks', 'implement']) {
      const run = await runner.startStageRun({ requirementId: 'r1', stage });
      assert.equal((await run.done).status, 'completed');
    }
    assert.ok(specs[0].userPrompt.includes('需求：本地导入订单'));
    assert.ok(specs[0].userPrompt.includes('items'));
    for (const spec of specs.slice(1)) {
      assert.ok(spec.userPrompt.includes(design.document));
      assert.match(spec.userPrompt, /已确认的代码设计/);
    }
  } finally {
    await runner.dispose();
  }
});
