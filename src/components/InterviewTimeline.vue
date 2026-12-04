<template>
  <div class="interview">
    <div class="iv-bar">
      <span class="iv-bar-label">已填写</span>
      <span class="iv-blocks" aria-label="各步骤填写情况">
        <i v-for="(st, i) in GUIDE_STEPS" :key="st.key"
           :class="{ on: isDone(st.key), cur: i === curIdx }"
           :title="`${st.title}：${isDone(st.key) ? '已填写' : '未填写'}`"></i>
      </span>
      <span class="iv-bar-num">{{ answeredCount }} / {{ GUIDE_STEPS.length }}</span>
      <span class="iv-bar-spacer"></span>
      <span v-if="S.analyzing" class="iv-busy" role="status">{{ busyLabel }}</span>
      <button v-if="S.analyzing" class="btn-ghost iv-cancel" @click="cancelAnalysis">取消等待</button>
      <button class="btn-primary iv-digest" :disabled="!canRun"
              title="独立操作：让 AI 回顾全部讨论并回填结构化画像" @click="runStage('digest')">
        ✨ AI 提炼画像
      </button>
    </div>

    <div class="iv-list">
      <section v-for="(st, i) in GUIDE_STEPS" :key="st.key" class="iv-card"
               :style="{ 'animation-delay': `${Math.min(i, 6) * 40}ms` }"
               :class="[{ active: i === curIdx, done: i !== curIdx && isDone(st.key), pending: i !== curIdx && !isDone(st.key), 'has-feedback': !!replyFor(st.key) }, 'state-' + cardState(st.key, i)]"
               :role="i === curIdx ? undefined : 'button'"
               :tabindex="i === curIdx ? undefined : 0"
               :aria-label="i === curIdx ? undefined : `编辑${st.title}`"
               @click="i !== curIdx && gotoGuideStep(i)" @keydown="navigateCard($event, i)">
        <header class="iv-card-head">
          <span class="iv-badge" :class="{ ok: isDone(st.key) && i !== curIdx, todo: !isDone(st.key) && i !== curIdx }">
            {{ isDone(st.key) && i !== curIdx ? '✓' : i + 1 }}
          </span>
          <strong class="iv-title">{{ st.title }}</strong>
          <span v-if="i === curIdx" class="iv-flag cur-flag">当前</span>
          <span v-else-if="isDone(st.key)" class="iv-edit">已填写 · 点击修改</span>
          <span v-else class="iv-pending-q">{{ st.question }}</span>
          <span class="iv-state-pill" :class="'state-' + cardState(st.key, i)">{{ stateLabel(st.key, i) }}</span>
        </header>

        <template v-if="i === curIdx">
          <p class="iv-question">{{ st.question }}</p>
          <textarea v-model="guide[st.key]" class="iv-input" rows="5" :aria-label="st.title"
                    :placeholder="st.placeholder" @input="persistSessions()"></textarea>
          <p class="iv-hint">草稿自动保存。点「AI 提问」让 Claude 确认理解并指出缺口；等待期间可以继续填写。</p>
          <div class="iv-actions">
            <button class="btn-ghost" :disabled="curIdx === 0" @click.stop="gotoGuideStep(curIdx - 1)">← 上一步</button>
            <span class="iv-actions-spacer"></span>
            <button class="btn-ghost" :disabled="!isDone(st.key) || isLastStep" @click.stop="nextStep">下一步 →</button>
            <button class="btn-primary btn-ask-ai" :disabled="!canRun || !isDone(st.key)"
                    title="把这条回答发给 Claude，确认理解并指出缺口" @click.stop="submitStep">✦ AI 提问</button>
            <button class="btn-ghost" :disabled="!canAutoFill" :title="autoFillTitle" @click.stop="autoFillCurrent">
              ✨ AI 自动填充{{ curPending.length ? ` (${curPending.length})` : '' }}
            </button>
          </div>
        </template>
        <div v-if="session.runningGuideKey === st.key && S.analyzing" class="sk-card iv-skeleton" role="status" aria-label="正在等待本问题的 AI 回复">
          <div class="sk-line w95"></div><div class="sk-line w80"></div><div class="sk-line w60"></div>
          <span class="sk-caption">Claude 正在阅读这条回答并准备追问…</span>
        </div>

        <footer v-if="replyFor(st.key)" class="iv-card-foot">
          <button type="button" class="iv-feedback-chip"
                :class="{ active: S.feedbackKey === st.key }"
                :title="`在右侧查看「${st.title}」的 AI 回复`"
                @click.stop="openFeedback(st.key)">
            <span class="iv-feedback-label">AI 回复</span>
            <span class="iv-feedback-meta">{{ summaryFor(st.key) }}</span>
            <span v-if="replyIsStale(st.key)" class="iv-feedback-stale">草稿已修改</span>
            <span class="iv-feedback-open">{{ S.feedbackKey === st.key ? '查看中' : '查看 →' }}</span>
          </button>
        </footer>
      </section>
    </div>

    <section v-if="hasProfile" class="iv-card profile" :class="{ in: profileRevealed }">
      <header class="iv-card-head profile-head">
        <span class="iv-badge ai">AI</span>
        <strong class="iv-title">需求画像</strong>
        <span class="iv-flag profile-flag">AI 提炼 · 可随讨论更新</span>
      </header>
      <dl class="iv-profile">
        <div v-for="row in profileRows" :key="row.k">
          <dt>{{ row.k }}</dt><dd>{{ row.v }}</dd>
        </div>
      </dl>
      <div v-if="profile.acceptance.length" class="iv-sub">
        <span class="iv-sub-title">验收标准</span>
        <ul><li v-for="(a, i) in profile.acceptance" :key="i">{{ a }}</li></ul>
      </div>
      <div v-if="openQuestions.length" class="iv-sub">
        <span class="iv-sub-title oq">未决问题</span>
        <ul><li v-for="(q, i) in openQuestions" :key="i">{{ q }}</li></ul>
      </div>
    </section>

    <details class="iv-notes">
      <summary>自由备注（可选，随提炼画像指令附带）</summary>
      <textarea v-model="session.notes" class="iv-input" rows="3"
                placeholder="其它约束、偏好或参考资料…" @input="persistSessions()"></textarea>
    </details>
    <p v-if="session.claudeError" class="iv-error" role="alert">{{ session.claudeError }}</p>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue';
import {
  S, activeSession, runStage, submitGuideStep, gotoGuideStep, nextGuideStep, persistSessions, cancelAnalysis,
  openFeedback, askAutoFillAll, askGuideDraft
} from '../store.js';
import { GUIDE_STEPS, createEmptyGuide, createEmptyProfile } from '../session-key.js';
import {
  parseFeedback, feedbackSummary, pendingFeedbackItems, visibleFeedbackItems, mergeAutoFillRecords
} from '../feedback.js';

const session = computed(() => activeSession());
const guide = computed(() => session.value?.guide || createEmptyGuide());
const curIdx = computed(() => Math.max(0, Math.min(GUIDE_STEPS.length - 1, Number(session.value?.guideStep) || 0)));
const isLastStep = computed(() => curIdx.value === GUIDE_STEPS.length - 1);
const answeredCount = computed(() => GUIDE_STEPS.filter(st => isDone(st.key)).length);
const openQuestions = computed(() => session.value?.openQuestions || []);
/* 画像卡片进场动效（FR-16）：首次出现时以弹性缩放呈现 */
const profileRevealed = ref(false);
const busyLabel = computed(() => {
  if (session.value?.runningStage === 'digest') return '正在提炼画像…';
  const step = GUIDE_STEPS.find(st => st.key === session.value?.runningGuideKey);
  return step ? `等待「${step.title}」回复…` : '等待 AI 回复…';
});
const profile = computed(() => session.value?.profile || createEmptyProfile());
const hasProfile = computed(() => {
  const p = profile.value;
  return !!(p.goal || p.background || p.scope || p.constraints || p.acceptance.length || openQuestions.value.length);
});
watch(hasProfile, (val) => { if (val) profileRevealed.value = true; }, { immediate: true });
const profileRows = computed(() => {
  const p = profile.value;
  return [
    { k: '目标', v: p.goal }, { k: '背景', v: p.background },
    { k: '范围', v: p.scope }, { k: '约束', v: p.constraints }
  ].filter(r => r.v);
});
const canRun = computed(() => {
  const s = session.value;
  return !S.analyzing && !!s && !!S.config.root && (!s.projectRoot || s.projectRoot === S.config.root);
});
function isDone(key) { return !!String(guide.value[key] || '').trim(); }
function replyFor(key) { return session.value?.replies?.[key]; }
/** 四态卡片状态（对齐 UI 图）：填写中 > 待确认反馈 > 已完成 > 未开始 */
function cardState(key, i) {
  if (i === curIdx.value) return 'filling';
  const reply = replyFor(key);
  if (reply) {
    const pending = visibleFeedbackItems(pendingFeedbackItems(parseFeedback(reply.text || '')), reply.ignored);
    if (pending.length) return 'feedback';
  }
  return isDone(key) ? 'done' : 'notstarted';
}
function stateLabel(key, i) {
  const s = cardState(key, i);
  return s === 'filling' ? '填写中' : s === 'feedback' ? '待确认' : s === 'done' ? '已完成' : '未开始';
}
function replyIsStale(key) { return replyFor(key)?.answer !== String(guide.value[key] || '').trim(); }
function navigateCard(event, i) {
  if (i === curIdx.value || event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
  event.preventDefault();
  gotoGuideStep(i);
}
async function submitStep() { await submitGuideStep(GUIDE_STEPS[curIdx.value].key); }
function nextStep() {
  const st = GUIDE_STEPS[curIdx.value];
  if (st) nextGuideStep(st.key);
}

/* ---- AI 自动填充：与右侧抽屉「一键 AI 自动填充」同一条链路，入口前移到时间线 ---- */
const curKey = computed(() => GUIDE_STEPS[curIdx.value]?.key || '');
const curReply = computed(() => (curKey.value ? session.value?.replies?.[curKey.value] : null) || null);
const curPending = computed(() => {
  const reply = curReply.value;
  if (!reply) return [];
  return visibleFeedbackItems(pendingFeedbackItems(parseFeedback(reply.text || '')), reply.ignored);
});
/** batch：有待确认项走批量填充；draft：为空让 AI 起草、非空无待确认项让 AI 补充。 */
const autoFillMode = computed(() => (curReply.value && curPending.value.length ? 'batch' : 'draft'));
const canAutoFill = computed(() => canRun.value);
const autoFillTitle = computed(() => {
  if (autoFillMode.value === 'batch') return `让 AI 一次回答这 ${curPending.value.length} 条待确认项，并填入输入框`;
  const draft = String(session.value?.guide?.[curKey.value] || '').trim();
  return draft ? '没有待确认项：让 AI 结合讨论补充这一步的回答' : '草稿为空：让 AI 直接给出这一步的回答内容';
});
async function autoFillCurrent() {
  if (!curKey.value) return;
  if (autoFillMode.value === 'batch') await askAutoFillAll(curKey.value, curPending.value);
  else await askGuideDraft(curKey.value);
}

/* ---- AI 回复入口：内容在右侧 FeedbackDrawer 中展示 ---- */
function summaryFor(key) {
  const base = feedbackSummary(parseFeedback(replyFor(key)?.text || ''));
  const reply = replyFor(key);
  const rounds = mergeAutoFillRecords(reply).length;
  return rounds ? `${base} · 已自动填充 ${rounds} 条` : base;
}
</script>
