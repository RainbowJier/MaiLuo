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
    followUps: [], autoFills: [], ignored: [],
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
    goal: { text: '有效回复', answer: '回答', updatedAt: null, followUps: [], autoFills: [], ignored: [] },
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

test('question edits and candidates survive reload independently of main feedback', () => {
  const s = canonicalizeSessions([{
    id: 1, isRequirement: true, guide: { goal: '问题：范围？\n回答：旧答案' },
    questionDrafts: { goal: {
      legacyKey: { question: '范围。', value: '未确认编辑\n第二行', candidate: '新的建议', editing: true },
      discarded: { question: '权限', editing: false },
      invalid: { value: 123 },
    }, unknown: { x: { question: '不属于任何步骤', value: '忽略' } } },
  }]).sessions[0];
  assert.deepEqual(s.questionDrafts, { goal: {
    'q:范围': { question: '范围。', value: '未确认编辑\n第二行', candidate: '新的建议', editing: true },
    'q:权限': { question: '权限', editing: false },
  } });
  assert.equal(s.guide.goal, '问题：范围？\n回答：旧答案');
});

test('inline base-text edits survive reload without replacing confirmed questions', () => {
  const s = canonicalizeSessions([{
    id: 1, isRequirement: true, guide: { goal: '基础回答\n\n问题：范围\n回答：已保存' },
    guideTextDrafts: { goal: '尚未离开编辑框的新内容', unknown: '忽略', flow: 123 },
  }]).sessions[0];
  assert.deepEqual(s.guideTextDrafts, { goal: '尚未离开编辑框的新内容' });
  assert.equal(s.guide.goal, '基础回答\n\n问题：范围\n回答：已保存');
});

test('legacy fill records migrate once, but discarded or confirmed suggestions never return', () => {
  const legacy = {
    id: 1, isRequirement: true,
    guide: { goal: '问题：范围\n回答：已确认' },
    replies: { goal: { text: '主回复', autoFills: [
      { question: '范围？', text: '已确认' }, { question: '权限', text: '建议管理员' },
    ] } },
  };
  const migrated = canonicalizeSessions([legacy]).sessions[0];
  assert.deepEqual(migrated.questionDrafts, { goal: {
    'q:权限': { question: '权限', value: '建议管理员', candidate: '建议管理员', editing: true },
  } });
  assert.deepEqual(canonicalizeSessions([{ ...legacy, questionDrafts: {} }]).sessions[0].questionDrafts, {});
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
  assert.deepEqual(WORKFLOW_STAGES, ['discuss', 'dbDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
});

test('canonicalizeSessions migrates removed interview steps without losing historical context', () => {
  const legacy = {
    id: 1,
    isRequirement: true,
    name: '旧版需求',
    guide: {
      goal: '目标回答',
      background: '历史背景',
      roles: '历史角色回答',
      flow: '主流程回答',
      exceptions: '异常回答',
      data: '数据回答',
      nonfunc: '约束回答',
    },
    profile: { goal: '画像目标', background: '已有画像背景', scope: '范围', constraints: '约束', acceptance: ['验收'] },
    replies: {
      background: {
        text: '背景 AI 回复',
        followUps: [{ question: '背景追问', text: '背景补充' }],
        autoFills: [{ question: '背景自动问', text: '背景自动答' }],
      },
      roles: { text: '角色 AI 回复', followUps: [], autoFills: [] },
    },
    notes: '已有备注',
    guideStep: 2,
  };

  const migrated = canonicalizeSessions([legacy]).sessions[0];

  assert.deepEqual(migrated.guide, {
    goal: '目标回答', flow: '主流程回答', exceptions: '异常回答', nonfunc: '约束回答',
  });
  assert.equal(migrated.profile.background, '已有画像背景\n\n访谈补充：历史背景');
  assert.equal(migrated.guideStep, 1, 'legacy roles step should continue at the new flow step');
  assert.match(migrated.notes, /已有备注/);
  assert.match(migrated.notes, /【历史角色与职责回答】\n历史角色回答/);
  assert.match(migrated.notes, /【历史业务背景的 AI 回复】\n背景 AI 回复/);
  assert.match(migrated.notes, /问题：背景追问\n回答：背景补充/);
  assert.match(migrated.notes, /问题：背景自动问\n回答：背景自动答/);
  assert.match(migrated.notes, /【历史角色与职责的 AI 回复】\n角色 AI 回复/);

  // 删除「数据与接口」后，旧回答迁移到备注而不是留在引导步骤里。
  assert.match(migrated.notes, /【历史数据与接口回答】/);

  const reloaded = canonicalizeSessions([migrated]).sessions[0];
  assert.equal(reloaded.notes, migrated.notes, 'migration must be idempotent after persistence');
  assert.deepEqual(reloaded.guide, migrated.guide);
});

test('canonicalizeSessions maps every legacy guide index to the next current step', () => {
  const expected = [0, 1, 1, 1, 2, 3, 3];
  for (const [legacyIndex, currentIndex] of expected.entries()) {
    const migrated = canonicalizeSessions([{
      id: legacyIndex + 1,
      isRequirement: true,
      guide: { background: 'old background' },
      guideStep: legacyIndex,
    }]).sessions[0];
    assert.equal(migrated.guideStep, currentIndex, `legacy guideStep ${legacyIndex} should map to ${currentIndex}`);
  }
});
