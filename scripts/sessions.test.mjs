import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalizeSessions, WORKFLOW_STAGES, createEmptyStages } from '../src/session-key.js';

test('canonicalizeSessions drops legacy component-only sessions and normalizes requirements', () => {
  const list = [
    { id: 1, name: 'Order.vue', file: 'frontend/src/views/Order.vue', projectRoot: 'D:/p' },
    {
      id: 2, isRequirement: true, name: '下单流程', claudeId: 'uuid-1', projectRoot: 'D:/p',
      stage: 'bizFlow', status: 'running',
      stages: { bizFlow: { data: { nodes: [{ id: 'a' }] }, confirmed: true } }
    },
    {
      id: 3, isRequirement: true, name: '支付流程', claudeId: 'uuid-2', projectRoot: 'D:/p',
      stage: 'unknown-stage', status: 'done'
    }
  ];
  const res = canonicalizeSessions(list, { root: 'D:/p', activeId: 1 });
  assert.equal(res.sessions.length, 2, 'legacy Vue component session must be dropped');
  assert.equal(res.sessions[0].id, 2);
  assert.equal(res.sessions[0].status, 'idle', 'running status must never survive restart');
  assert.equal(res.sessions[0].stages.bizFlow.confirmed, true);
  assert.equal(res.sessions[1].stage, 'discuss', 'invalid stage falls back to discuss');
  assert.equal(res.activeId, 2, 'dropped activeId falls back to first remaining requirement');
});

test('reload preserves completed replies and drafts, but clears in-flight operation state', () => {
  const res = canonicalizeSessions([{
    id: 1, isRequirement: true, name: '重载回归', claudeId: 'reload-session',
    stage: 'discuss', status: 'running', runningStage: 'discuss',
    runningRequestId: 'old-request', runningGuideKey: 'goal',
    guide: { goal: '尚未提交的新草稿' }, guideStep: 2,
    replies: { goal: { text: '上次已完成的回复', answer: '上次提交的答案', updatedAt: '2026-11-28T02:00:00.000Z' } },
    notes: '保留备注', stages: createEmptyStages(),
  }], { activeId: 1 });
  const s = res.sessions[0];
  assert.equal(res.activeId, 1);
  assert.equal(s.status, 'idle');
  assert.equal(s.runningStage, null);
  assert.ok(!s.runningRequestId && !s.runningGuideKey, 'reload must never resume an in-flight request');
  assert.equal(s.guide.goal, '尚未提交的新草稿');
  assert.equal(s.guideStep, 2);
  assert.equal(s.notes, '保留备注');
  assert.deepEqual(s.replies.goal, {
    text: '上次已完成的回复', answer: '上次提交的答案', updatedAt: '2026-11-28T02:00:00.000Z',
    followUps: [], ignored: [],
  });
});

test('reload ignores malformed or unknown reply entries without dropping valid replies', () => {
  const res = canonicalizeSessions([{
    id: 1, isRequirement: true, name: '回复归一化',
    replies: {
      goal: { text: '  有效回复  ', answer: '回答' },
      background: { text: '   ' }, roles: null, flow: { text: 123 },
      exceptions: [], data: 'bad', unknown: { text: '不属于引导步骤' },
    },
  }]);
  assert.deepEqual(res.sessions[0].replies, {
    goal: { text: '有效回复', answer: '回答', updatedAt: null, followUps: [], ignored: [] },
  });
});

test('follow-up threads are normalized, capped and deduplicated on reload', () => {
  const res = canonicalizeSessions([{
    id: 1, isRequirement: true, name: '追问归一',
    replies: {
      goal: {
        text: '主回复', answer: '回答', updatedAt: 't',
        followUps: [
          { question: 'Q1', text: ' A1 ' },
          { question: 'Q2', text: 'A2', updatedAt: 't2' },
          { question: 'Q3', text: 'A3' },
          { question: 'Q4', text: '   ' },
        ],
        ignored: ['缺口A', '缺口A', '  ', null],
      },
    },
  }]);
  const reply = res.sessions[0].replies.goal;
  assert.equal(reply.followUps.length, 2, 'only the latest two follow-ups survive reload');
  assert.deepEqual(reply.followUps.map(f => f.text), ['A2', 'A3']);
  assert.deepEqual(reply.ignored, ['缺口A']);
});

test('canonicalizeSessions deduplicates by claudeId and keeps the richer workflow state', () => {
  const s1 = { id: 10, isRequirement: true, name: '需求A', claudeId: 'same-uuid', stage: 'discuss', stages: createEmptyStages() };
  const s2 = {
    id: 11, isRequirement: true, name: '需求A-更新', claudeId: 'same-uuid', stage: 'apiFlow',
    stages: { ...createEmptyStages(), bizFlow: { data: { nodes: [] }, confirmed: true } }
  };
  const res = canonicalizeSessions([s1, s2], { root: 'D:/p', activeId: 11 });
  assert.equal(res.sessions.length, 1);
  assert.equal(res.sessions[0].id, 10);
  // 未开放的阶段（apiFlow）被收敛回需求讨论；数据槽位保留
  assert.equal(res.sessions[0].stage, 'discuss');
  assert.equal(res.activeId, 10, 'activeId remapped to surviving duplicate');
  assert.deepEqual(WORKFLOW_STAGES, ['discuss', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
});
