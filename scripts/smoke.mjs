/**
 * 冒烟检查：验证五阶段提示词组装、JSON 契约抽取与归一化可正常运行。
 * 用法：npm run smoke
 */
import assert from 'node:assert/strict';
import { buildStagePrompt, extractStageJson, normalizeStageContract } from '../electron/main/analyzer.mjs';

const bizPrompt = buildStagePrompt('bizFlow', { requirementName: '订单创建与库存扣减', backendRel: 'backend' });
assert.ok(bizPrompt.includes('订单创建与库存扣减'));

const bizRaw = '```json\n{"title":"下单","actors":["用户"],"nodes":[{"id":"n1","label":"提交订单","type":"start"}],"edges":[]}\n```';
const bizData = normalizeStageContract('bizFlow', extractStageJson('bizFlow', bizRaw));
assert.equal(bizData?.nodes.length, 1);

const apiPrompt = buildStagePrompt('apiFlow', { requirementName: '订单创建', bizFlow: bizData, backendRel: 'backend' });
assert.ok(apiPrompt.includes('"functions"'));

const tasksPrompt = buildStagePrompt('tasks', { bizFlow: bizData, apiFlow: { functions: [{ id: 'create', name: '下单' }] } });
assert.ok(tasksPrompt.includes('"tasks"'));

const implPrompt = buildStagePrompt('implement', { tasks: { tasks: [{ id: 'T1', title: '实现接口', files: ['OrderController.java'] }] } });
assert.ok(implPrompt.includes('Agent') || implPrompt.includes('子代理'));

console.log('[smoke] ✓ 五阶段工作流契约链路检查通过');
