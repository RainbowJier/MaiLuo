import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalizeSessions, normalizeStages, WORKFLOW_STAGES, createEmptyStages, GUIDE_KEYS, createEmptyGuide } from '../src/session-key.js';
import { MAX_DRAFT_ENTRIES, DRAFT_LOG_LIMIT, createEmptyDraft } from '../src/draft.js';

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

test('every session gets a full draft with all four steps, and guide mirrors it', () => {
  const res = canonicalizeSessions([{ id: 1, isRequirement: true, name: '新需求', stages: createEmptyStages() }], { activeId: 1 });
  const s = res.sessions[0];
  assert.deepEqual(Object.keys(s.draft), GUIDE_KEYS);
  assert.deepEqual(s.draft, createEmptyDraft(GUIDE_KEYS));
  assert.deepEqual(s.guide, createEmptyGuide());
  assert.deepEqual(Object.keys(s.guide), GUIDE_KEYS, 'legacy reply and question-draft fields are no longer loaded');
  assert.equal(s.runningDraft, null);
  assert.equal(s.draftFailure, null);
  assert.equal('replies' in s, false);
  assert.equal('questionDrafts' in s, false);
  assert.equal('guideTextDrafts' in s, false);
});

test('reload preserves the draft, proposals and revision log, but clears in-flight operation state', () => {
  const res = canonicalizeSessions([{
    id: 1, isRequirement: true, name: '重载回归', claudeId: 'reload-session',
    stage: 'discuss', status: 'running', runningStage: 'discuss',
    runningRequestId: 'old-request', runningGuideKey: 'goal',
    runningDraft: { key: 'goal', mode: 'continue' }, draftFailure: { key: 'goal', mode: 'continue', message: '失败' },
    draft: { goal: {
      version: 4,
      entries: [
        { id: 'e1', origin: 'me', confirmed: true, parts: [{ text: '建设部门管理' }] },
        { id: 'e2', origin: 'ai', confirmed: false, parts: [{ text: '默认展开到 ' }, { slot: { question: '展开几层？', value: '第 1 层', options: [{ label: '第 1 层', suggested: true }], answer: '第 1 层' } }, { text: '。' }] },
      ],
      proposals: { e1: { parts: [{ text: '建设可折叠的部门管理' }], reason: '说清楚一点', at: '2026-12-08T01:00:00.000Z' } },
      objections: [{ reason: '不要停用', proposalText: '提供停用', at: '2026-12-08T00:30:00.000Z' }],
      log: [{ v: 4, at: '2026-12-08T01:00:00.000Z', text: '你确认了第 2 条' }],
    } },
    notes: '保留备注', guideStep: 2, stages: createEmptyStages(),
  }], { activeId: 1 });
  const s = res.sessions[0];
  assert.equal(res.activeId, 1);
  assert.equal(s.status, 'idle');
  assert.equal(s.runningStage, null);
  assert.ok(!s.runningRequestId && !s.runningGuideKey, 'reload must never resume an in-flight request');
  assert.equal(s.runningDraft, null);
  assert.equal(s.draftFailure, null, 'a failure shown before quitting is not restored');
  assert.equal(s.guideStep, 2);
  assert.equal(s.notes, '保留备注');
  assert.equal(s.draft.goal.version, 4);
  assert.equal(s.draft.goal.entries[1].parts[1].slot.answer, '第 1 层');
  assert.equal(s.draft.goal.proposals.e1.parts[0].text, '建设可折叠的部门管理');
  assert.equal(s.draft.goal.objections[0].reason, '不要停用');
  assert.equal(s.draft.goal.log[0].v, 4);
  assert.equal(s.guide.goal, '1. 建设部门管理\n2. 默认展开到第 1 层。', 'guide is rebuilt from the draft, numbered one entry per line');
});

test('reload drops malformed draft entries without losing valid ones', () => {
  const res = canonicalizeSessions([{
    id: 1, isRequirement: true, name: '草稿归一化',
    draft: {
      goal: { version: 3, entries: [
        { id: 'e1', origin: 'me', parts: [{ text: '第一条' }] },
        { id: 'e2', parts: [] }, '不是条目', null, { id: 'e5', parts: [{ text: '第二条' }, { slot: { question: '哪些情况？', options: [] } }] },
        { parts: ['没有 id 的条目'] }, { id: 'e1', parts: ['id 重复的条目'] },
      ] },
      background: { entries: [{ id: 'e1', parts: ['不属于引导步骤'] }] },
    },
    // 已经存过草稿的会话不再从旧文字里导入条目
    guide: { flow: '旧版手写的回答' },
  }]);
  const s = res.sessions[0];
  assert.deepEqual(s.draft.goal.entries.map(e => [e.id, e.parts[0].text]), [['e1', '第一条'], ['e5', '第二条'], ['e3', '没有 id 的条目'], ['e4', 'id 重复的条目']], 'entries without an id or with a duplicate id get a fresh id instead of being dropped');
  assert.equal('background' in s.draft, false);
  assert.equal(s.draft.goal.entries[1].parts[1].slot.question, '哪些情况？', 'a slot keeps its question even when the model forgot options');
  assert.equal(s.draft.goal.entries[1].parts[1].slot.answer, null);
  assert.equal(s.draft.flow.entries.length, 0);
  assert.equal(s.guide.flow, '');
  assert.equal(s.guide.goal, '1. 第一条\n2. 第二条待确认（哪些情况？）\n3. 没有 id 的条目\n4. id 重复的条目');
});

test('reload caps entries and the revision log per step', () => {
  const res = canonicalizeSessions([{
    id: 1, isRequirement: true,
    draft: { goal: {
      entries: Array.from({ length: MAX_DRAFT_ENTRIES + 4 }, (_, i) => ({ id: `e${i}`, origin: 'me', parts: [`第 ${i} 条`] })),
      log: Array.from({ length: DRAFT_LOG_LIMIT + 10 }, (_, i) => ({ v: i + 1, text: `第 ${i + 1} 版` })),
    } },
  }]);
  assert.equal(res.sessions[0].draft.goal.entries.length, MAX_DRAFT_ENTRIES);
  assert.equal(res.sessions[0].draft.goal.log.length, DRAFT_LOG_LIMIT);
});

test('a session from before drafts existed keeps the answers the user typed as first entries and drops old Q&A blocks', () => {
  const legacy = {
    id: 1, isRequirement: true, guide: { goal: '建设部门管理\n问题：有员工能否删除\n回答：不能\n  | 续行\n\n部门名称唯一' },
    guideTextDrafts: { goal: '未保存的旧草稿', flow: 123 },
    replies: { goal: { text: '旧回复', answer: 'x', followUps: [], autoFills: [], ignored: [] } },
    questionDrafts: { goal: { 'q:范围': { question: '范围', editing: true, value: '未确认的编辑' } } },
  };
  const s = canonicalizeSessions([legacy]).sessions[0];
  assert.deepEqual(s.draft.goal.entries.map(e => [e.id, e.origin, e.confirmed, e.parts[0].text]),
    [['e1', 'me', true, '建设部门管理'], ['e2', 'me', true, '部门名称唯一']]);
  assert.equal(s.draft.goal.version, 1);
  assert.equal(s.draft.goal.log[0].text, '由你之前写下的回答整理而来');
  assert.equal(s.guide.goal, '1. 建设部门管理\n2. 部门名称唯一', 'the old Q&A blocks and unsaved text are not carried over');
  const again = canonicalizeSessions([JSON.parse(JSON.stringify(s))]).sessions[0];
  assert.deepEqual(again.draft, s.draft, 'reloading again keeps the seeded draft unchanged');
  assert.equal(again.guide.goal, s.guide.goal);
});

test('legacy free text above the entry cap is cut once, when the draft is first built', () => {
  const lines = Array.from({ length: MAX_DRAFT_ENTRIES + 3 }, (_, i) => `旧回答 ${i + 1}`);
  const s = canonicalizeSessions([{ id: 2, isRequirement: true, guide: { goal: lines.join('\n') } }]).sessions[0];
  assert.equal(s.draft.goal.entries.length, MAX_DRAFT_ENTRIES);
  const again = canonicalizeSessions([JSON.parse(JSON.stringify(s))]).sessions[0];
  assert.equal(again.draft.goal.entries.length, MAX_DRAFT_ENTRIES, 'a reload changes nothing');
  assert.deepEqual(again.draft.goal.entries.map(e => e.id), s.draft.goal.entries.map(e => e.id));
  assert.deepEqual(again.draft.goal.entries.map(e => e.parts[0].text), s.draft.goal.entries.map(e => e.parts[0].text));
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
  assert.deepEqual(WORKFLOW_STAGES, ['discuss', 'dbDesign', 'codeDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']);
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
    goal: '1. 目标回答', flow: '1. 主流程回答', exceptions: '1. 异常回答', nonfunc: '1. 约束回答',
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

test('normalizeStages preserves history (with lineage), lineage, manual, source, filters malformed entries, caps at 10, and keeps empty slots strict', () => {
  const validHistory = Array.from({ length: 12 }, (_, i) => ({
    version: i === 1 ? 'bad-ver' : i + 1,
    at: `2026-12-0${(i % 9) + 1}T00:00:00.000Z`,
    source: i % 2 === 0 ? 'ai' : 'manual',
    data: { tables: [{ id: `t_${i}` }] },
    lineage: i === 2 ? { upstream: 'invalid' } : { upstream: { discuss: { version: i + 1, hash: `h_${i}` } } },
  }));
  const mixedHistory = [
    null,
    'not-an-object',
    ['array-entry'],
    { version: 99, data: null },
    { version: 98, data: ['array-data'] },
    ...validHistory,
  ];

  const normalized = normalizeStages({
    dbDesign: {
      data: { tables: [{ id: 't_cur' }] },
      confirmed: true,
      updatedAt: '2026-12-11T00:00:00.000Z',
      manual: true,
      source: ' manual ',
      lineage: { upstream: { discuss: { version: 5, hash: 'cur_hash' } }, codebaseCommit: 'abc123' },
      history: mixedHistory,
    },
    bizFlow: {
      data: null,
      confirmed: true,
      manual: true,
      source: 'ai',
      lineage: { upstream: { discuss: { version: 1, hash: 'ignored' } } },
      history: [{ version: 1, data: { nodes: [] } }],
    },
  });

  const db = normalized.dbDesign;
  assert.equal(db.confirmed, true);
  assert.equal(db.manual, true);
  assert.equal(db.source, 'manual');
  assert.deepEqual(db.lineage, {
    upstream: { discuss: { version: 5, hash: 'cur_hash' } },
    codebaseCommit: 'abc123',
  });
  assert.equal(db.history.length, 10, 'history must be capped at MAX_STAGE_HISTORY (10) after filtering malformed items');
  assert.equal(db.history[0].version, 1);
  assert.deepEqual(db.history[0].lineage, { upstream: { discuss: { version: 1, hash: 'h_0' } } });
  assert.equal(db.history[1].version, 2, 'invalid history item version falls back to sequential 1-based index');
  assert.equal('lineage' in db.history[2], false, 'malformed history item lineage is dropped');

  for (const emptyKey of ['bizFlow', 'apiFlow', 'tasks', 'implement']) {
    const slot = normalized[emptyKey];
    assert.deepEqual(Object.keys(slot).sort(), ['confirmed', 'data', 'updatedAt']);
    assert.deepEqual(slot, { data: null, confirmed: false, updatedAt: null });
  }
});

test('canonicalizeSessions preserves stage metadata and daemonRequirementId across reload and mergeTwo duplicate claudeId merge', () => {
  const weak = {
    id: 10,
    isRequirement: true,
    name: '旧名称',
    claudeId: 'dup-cid',
    daemonRequirementId: '  req-old  ',
    stage: 'discuss',
    stages: createEmptyStages(),
  };
  const winner = {
    id: 11,
    isRequirement: true,
    name: '新名称',
    claudeId: 'dup-cid',
    daemonRequirementId: '  req-winner  ',
    stage: 'dbDesign',
    status: 'running',
    stages: {
      ...createEmptyStages(),
      dbDesign: {
        data: { dialect: 'mysql', tables: [{ id: 't_order' }], relations: [] },
        confirmed: true,
        updatedAt: '2026-12-11T02:00:00.000Z',
        manual: true,
        source: 'manual',
        lineage: { upstream: { discuss: { version: 3, hash: 'hash_v3' } } },
        history: [
          { bad: true },
          {
            version: 1,
            at: '2026-12-10T01:00:00.000Z',
            source: 'ai',
            data: { dialect: 'mysql', tables: [{ id: 't_old' }], relations: [] },
            lineage: { upstream: { discuss: { version: 1, hash: 'hash_v1' } } },
          },
        ],
      },
      bizFlow: { data: null, confirmed: true, manual: true, source: 'ai', history: [{ version: 1, data: {} }] },
    },
  };

  const mergedRes = canonicalizeSessions([weak, winner], { root: 'D:/p', activeId: 11 });
  assert.equal(mergedRes.sessions.length, 1);
  assert.equal(mergedRes.activeId, 10);
  const merged = mergedRes.sessions[0];
  assert.equal(merged.id, 10);
  assert.equal(merged.name, '新名称');
  assert.equal(merged.status, 'idle');
  assert.equal(merged.stage, 'dbDesign');
  assert.equal(merged.daemonRequirementId, 'req-winner');
  assert.equal(merged.stages.dbDesign.manual, true);
  assert.equal(merged.stages.dbDesign.source, 'manual');
  assert.deepEqual(merged.stages.dbDesign.lineage, { upstream: { discuss: { version: 3, hash: 'hash_v3' } } });
  assert.equal(merged.stages.dbDesign.history.length, 1);
  assert.deepEqual(merged.stages.dbDesign.history[0].lineage, { upstream: { discuss: { version: 1, hash: 'hash_v1' } } });
  assert.deepEqual(merged.stages.bizFlow, { data: null, confirmed: false, updatedAt: null });

  // Reloading the serialized merged session preserves all metadata identically
  const reloaded = canonicalizeSessions([JSON.parse(JSON.stringify(merged))], { root: 'D:/p', activeId: 10 }).sessions[0];
  assert.equal(reloaded.daemonRequirementId, 'req-winner');
  assert.equal(reloaded.stages.dbDesign.manual, true);
  assert.equal(reloaded.stages.dbDesign.source, 'manual');
  assert.deepEqual(reloaded.stages.dbDesign.lineage, merged.stages.dbDesign.lineage);
  assert.deepEqual(reloaded.stages.dbDesign.history, merged.stages.dbDesign.history);
  assert.deepEqual(reloaded.stages.bizFlow, { data: null, confirmed: false, updatedAt: null });

  // If winning duplicate lacks daemonRequirementId, fallback preserves the other duplicate's daemonRequirementId
  const winnerNoDaemon = { ...winner, daemonRequirementId: '' };
  const fallbackRes = canonicalizeSessions([weak, winnerNoDaemon], { root: 'D:/p', activeId: 11 });
  assert.equal(fallbackRes.sessions[0].daemonRequirementId, 'req-old');
});

test('normalizeStageSlot preserves valid openQuestionDrafts and drops empty or malformed entries', () => {
  const res = canonicalizeSessions([{
    id: 20,
    isRequirement: true,
    name: '草稿恢复测试',
    claudeId: 'cid-oq-draft',
    stage: 'dbDesign',
    stages: {
      dbDesign: {
        data: { dialect: 'mysql', summary: '测试', tables: [], relations: [], openQuestions: ['Q1', 'Q2'] },
        confirmed: false,
        updatedAt: '2026-12-19T00:00:00.000Z',
        openQuestionDrafts: {
          Q1: { optionIndex: 1, optionLabel: '选项B', custom: '应忽略' },
          Q2: { optionIndex: null, optionLabel: '应清空', custom: '自定义方案' },
          Q3: { optionIndex: null, optionLabel: '', custom: '   ' },
          Q4: 'invalid',
        },
      },
    },
  }], { root: 'D:/p', activeId: 20 });
  assert.deepEqual(res.sessions[0].stages.dbDesign.openQuestionDrafts, {
    Q1: { optionIndex: 1, optionLabel: '选项B', custom: '' },
    Q2: { optionIndex: null, optionLabel: '', custom: '自定义方案' },
  });
});
