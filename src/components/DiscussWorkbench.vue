<template>
  <div class="dr">
    <aside class="dr-side" aria-label="需求草稿的步骤">
      <div class="dr-side-head">
        <svg class="dr-side-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5h-7v11h7zM5.5 6h4M5.5 9h4" /></svg>
        <span class="dr-side-title">需求草稿</span>
        <span class="dr-count" data-pending>{{ pendingBadge }}</span>
      </div>

      <div class="dr-filter">
        <div class="dr-seg" role="group" aria-label="筛选草稿条目">
          <button type="button" data-filter="all" :aria-pressed="filter === 'all'" @click="filter = 'all'">全部</button>
          <button type="button" data-filter="open" :aria-pressed="filter === 'open'" @click="filter = 'open'">只看待确认</button>
        </div>
      </div>

      <nav class="dr-steps">
        <button v-for="st in steps" :key="`${session.claudeId}:${st.key}`" type="button" class="dr-step"
                :class="{ running: st.running, 'has-error': st.failed }" :data-step="st.key"
                :aria-current="st.key === curKey ? 'true' : 'false'" @click="select(st.key)">
          <span class="dr-stepno">{{ st.index + 1 }}</span>
          <span class="dr-step-name">{{ st.title }}</span>
          <span class="dr-step-count">{{ st.count }}</span>
        </button>
      </nav>

      <div class="dr-side-foot">
        <div class="dr-legend" aria-label="来源图例">
          <span class="dr-tag is-me">来自你的回答</span>
          <span class="dr-tag is-done">已确认</span>
          <span class="dr-tag is-ai">AI 推断</span>
        </div>
        <div class="dr-prog">
          <span class="dr-prog-segs" aria-hidden="true"><i v-for="st in steps" :key="st.key" :class="{ on: st.drafted }"></i></span>
          <span class="dr-prog-label">{{ draftedCount }} / {{ steps.length }} 步</span>
        </div>
        <button type="button" class="btn-primary dr-digest" :disabled="!canDigest" :title="digestTitle" @click="runStage('digest')">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l1.5 4.1 4.1 1.5-4.1 1.5L8 13l-1.5-4.1-4.1-1.5 4.1-1.5z" /></svg>
          提炼画像
        </button>
        <p class="dr-hint" :class="{ ok: finalized }">{{ digestHint }}</p>
        <div class="dr-fixed">
          <button type="button" class="dr-docbtn" :class="{ active: view === 'notes' }" data-view="notes" @click="view = 'notes'">
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5h-7v11h7zM5.5 6h4M5.5 9h4" /></svg>
            <span class="dr-docbtn-label">需求备注</span>
          </button>
          <button v-if="hasProfile" type="button" class="dr-docbtn" :class="{ active: view === 'profile' }" data-view="profile" @click="view = 'profile'">
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l1.5 4.1 4.1 1.5-4.1 1.5L8 13l-1.5-4.1-4.1-1.5 4.1-1.5z" /></svg>
            <span class="dr-docbtn-label">需求画像</span>
          </button>
        </div>
      </div>
    </aside>

    <section class="dr-main">
      <DraftPane v-if="view === 'step'" :key="`${session.id}:${session.claudeId}:${curKey}`" :step-key="curKey" :filter="filter" />

      <div v-else-if="view === 'profile'" class="dr-doc-scroll">
        <div class="dr-doc-card">
          <div class="dr-doc-head">
            <span class="dr-crumb"><b>AI 提炼</b> / 需求画像</span>
            <h2 class="dr-doc-title">需求画像</h2>
            <p class="dr-doc-why">由 AI 回顾四步草稿提炼，可随讨论更新。</p>
          </div>
          <dl class="dr-profile">
            <div v-for="row in profileRows" :key="row.k"><dt>{{ row.k }}</dt><dd>{{ row.v }}</dd></div>
          </dl>
          <div v-if="profile.acceptance.length" class="dr-sub">
            <span class="dr-sub-title">验收标准</span>
            <ul><li v-for="(a, i) in profile.acceptance" :key="i">{{ a }}</li></ul>
          </div>
          <div v-if="openQuestions.length" class="dr-sub">
            <span class="dr-sub-title oq">未决问题</span>
            <ul><li v-for="(q, i) in openQuestions" :key="i">{{ q }}</li></ul>
          </div>
        </div>
      </div>

      <div v-else class="dr-doc-scroll">
        <div class="dr-doc-card dr-notes">
          <div class="dr-doc-head">
            <span class="dr-crumb"><b>补充信息</b> / 需求备注</span>
            <h2 class="dr-doc-title">需求备注</h2>
            <p class="dr-doc-why">其它约束、偏好或参考资料，会随「提炼画像」指令一起带给 AI。</p>
          </div>
          <textarea v-model="session.notes" class="dr-area" rows="9" aria-label="自由备注"
                    placeholder="例如：必须兼容现有 Vue2 页面；参考竞品 A 的领券流程…" @input="persistSessions()"></textarea>
        </div>
      </div>

      <p v-if="session.claudeError" class="dr-claude-error" role="alert">{{ session.claudeError }}</p>
    </section>
  </div>
</template>

<script setup>
/**
 * 需求讨论工作台：左栏是四步草稿的清单（条数、待确认数、提炼画像），右栏是选中的一步草稿（DraftPane），
 * 或需求备注 / 需求画像。每一步是一份由 MaiLuo 起草、用户定稿的需求草稿。
 */
import { computed, ref, watch } from 'vue';
import { S, activeSession, runStage, persistSessions, selectDraftStep, digestBlockReason, requestBlockReason } from '../store.js';
import { GUIDE_STEPS, createEmptyProfile } from '../session-key.js';
import { pendingCount, stepCountLabel } from '../draft.js';
import DraftPane from './DraftPane.vue';

const session = computed(() => activeSession());
const curIdx = computed(() => Math.max(0, Math.min(GUIDE_STEPS.length - 1, Number(session.value?.guideStep) || 0)));
const curKey = computed(() => GUIDE_STEPS[curIdx.value].key);
const openQuestions = computed(() => session.value?.openQuestions || []);
const profile = computed(() => session.value?.profile || createEmptyProfile());
const hasProfile = computed(() => {
  const p = profile.value;
  return !!(p.goal || p.background || p.scope || p.constraints || p.acceptance.length || openQuestions.value.length);
});
const profileRows = computed(() => {
  const p = profile.value;
  return [
    { k: '目标', v: p.goal }, { k: '背景', v: p.background },
    { k: '范围', v: p.scope }, { k: '约束', v: p.constraints }
  ].filter(r => r.v);
});

/** 正在进行的草稿请求；提炼画像、表设计等其它请求不体现在步骤清单上。 */
const runningDraft = computed(() => (S.analyzing ? session.value?.runningDraft : null));

/** 每一步的派生状态：有没有草稿、条数与待确认数、是否正在等 MaiLuo、是否有出错条。 */
const steps = computed(() => GUIDE_STEPS.map((st, index) => {
  const step = session.value?.draft?.[st.key];
  return {
    ...st, index,
    drafted: !!step?.entries?.length,
    count: stepCountLabel(step),
    running: runningDraft.value?.key === st.key,
    failed: session.value?.draftFailure?.key === st.key,
  };
}));
const draftedCount = computed(() => steps.value.filter(st => st.drafted).length);
const pendingTotal = computed(() => pendingCount(session.value?.draft));
const pendingBadge = computed(() => {
  if (pendingTotal.value) return `待确认 ${pendingTotal.value}`;
  const empty = steps.value.length - draftedCount.value;
  return empty ? `${empty} 步未起草` : '已全部定稿';
});

/* 提炼画像：四步草稿全部定稿后才解锁。提示、按钮和 store 里的门禁都读 digestBlockReason，不会各说各的。 */
const runWhy = computed(() => requestBlockReason(session.value));
const canRun = computed(() => !runWhy.value);
const digestWhy = computed(() => digestBlockReason(session.value));
const finalized = computed(() => !digestWhy.value);
const canDigest = computed(() => canRun.value && finalized.value);
const digestTitle = computed(() => {
  if (finalized.value) return runWhy.value || '让 MaiLuo 回顾四步草稿，回填结构化画像';
  return '4 个步骤都定稿后解锁';
});
const digestHint = computed(() => {
  if (finalized.value) return runWhy.value || '四步草稿已全部定稿，可提炼画像';
  return `4 个步骤都定稿后解锁 · ${digestWhy.value}`;
});

const view = ref('step');
const filter = ref('all');

// 切换需求或清空重置（claudeId 变更）后回到草稿视图、不限筛选；画像被清空时不留在空白画像页。
watch(() => [session.value?.id, session.value?.claudeId], () => { view.value = 'step'; filter.value = 'all'; });
watch(hasProfile, (ok) => { if (!ok && view.value === 'profile') view.value = 'step'; });

function select(key) {
  view.value = 'step';
  if (key !== curKey.value) selectDraftStep(key);
}
</script>
