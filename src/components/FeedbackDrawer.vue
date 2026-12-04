<template>
  <aside class="feedback-drawer" role="dialog" aria-label="AI 回复">
    <header class="fd-head">
      <div class="fd-head-text">
        <span class="fd-kicker">AI 回复</span>
        <strong class="fd-title">{{ step?.title || '需求讨论' }}</strong>
      </div>
      <button type="button" class="fd-close" title="关闭 (Esc)" aria-label="关闭 AI 回复" @click="closeFeedback()">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
          <path d="M4 4l8 8M12 4l-8 8"/>
        </svg>
      </button>
    </header>

    <div class="fd-meta">
      <span class="iv-feedback-meta">{{ summary }}</span>
      <span v-if="stale" class="iv-feedback-stale">草稿已修改</span>
      <span v-if="ignoredCount" class="fd-ignored">已忽略 {{ ignoredCount }} 条</span>
    </div>
    <!-- 确认进度（对齐 UI 图 FR-15）：已追加到草稿的待确认项占比 -->
    <div v-if="pendingTotal" class="fd-progress">
      <div class="fd-progress-track"><div class="fd-progress-fill" :style="{ width: progressPct + '%' }"></div></div>
      <span class="fd-progress-label">已确认 {{ confirmedCount }} / {{ pendingTotal }}</span>
    </div>

    <div ref="bodyEl" class="fd-body">
      <template v-if="parsed.structured">
        <p v-if="parsed.understanding" class="iv-feedback-understanding">{{ parsed.understanding }}</p>

        <div v-if="pending.length" class="iv-points">
          <span class="iv-points-title q">待确认</span>
          <div v-for="item in pending" :key="item" class="iv-point" :class="{ 'is-answered': recordedAnswer(item) }">
            <div class="iv-point-main">
              <span class="iv-point-text">{{ item }}</span>
              <span v-if="recordedAnswer(item)" class="iv-point-answered"
                    title="左侧回答草稿里已经写过这条回答，可修改后覆盖">已回答</span>
              <span class="iv-point-actions">
                <button type="button" :disabled="!canFollowUp"
                        :title="canFollowUp ? '让 AI 为这一条生成回答并自动填入输入框' : `每步最多自动填充 ${MAX_FOLLOW_UPS} 次`"
                        @click="followUp(item)">AI 自动填充</button>
                <button type="button" @click="ignoreItem(item)">忽略</button>
              </span>
            </div>
            <form class="iv-answer-form" @submit.prevent="submitAnswer(item)">
              <input v-model="drafts[item]" class="iv-answer-input" type="text"
                     :aria-label="`回答：${item}`"
                     :placeholder="recordedAnswer(item) ? '修改后回车覆盖左侧草稿里的回答' : '写下你的回答，回车追加到左侧草稿'" />
              <button type="submit" class="iv-answer-send" :disabled="!canSend(item)">
                {{ recordedAnswer(item) ? '覆盖' : '追加' }}
              </button>
            </form>
          </div>
        </div>

        <p v-if="!pending.length" class="iv-feedback-empty">没有待确认项。</p>
      </template>

      <template v-else>
        <p v-for="(line, i) in legacyLines" :key="i" class="iv-feedback-line"
           :class="{ 'is-heading': line.heading }">{{ line.text }}</p>
      </template>

      <div v-if="fillRecords.length" class="iv-thread">
        <span class="iv-points-title">AI 自动填充记录</span>
        <div v-for="(f, i) in fillRecords" :key="`${f.question}-${i}`" class="iv-thread-item">
          <p class="iv-thread-q">问：{{ f.question }}</p>
          <p class="iv-thread-a">{{ f.text }}</p>
        </div>
      </div>

      <div v-if="S.analyzing && session.runningGuideKey === activeKey" class="sk-card iv-skeleton" role="status" aria-label="正在等待这一步的 AI 回复">
        <div class="sk-line w95"></div><div class="sk-line w75"></div><div class="sk-line w55"></div>
        <span class="sk-caption">Claude 正在思考…</span>
      </div>
    </div>

    <footer class="fd-foot">
      <span class="fd-hint">AI 结果先填入输入框，确认后再追加到草稿</span>
      <button v-if="ignoredCount" type="button" class="iv-restore" @click="restoreIgnored()">
        恢复已忽略的 {{ ignoredCount }} 条
      </button>
      <button type="button" class="fd-ai-all" :disabled="!canAutoFillAll"
              :title="canAutoFillAll ? '让 AI 一次回答全部待确认项，并填入输入框' : autoFillAllTitle"
              @click="autoFillAll">
        一键 AI 自动填充{{ pending.length ? ` (${pending.length})` : '' }}
      </button>
      <button type="button" class="fd-apply-all" :disabled="!pendingAnswers.length"
              :title="pendingAnswers.length ? '把写好的回答一次写入左侧草稿' : '先在问题下写回答'"
              @click="applyAll">
        一键追加{{ pendingAnswers.length ? ` (${pendingAnswers.length})` : '' }}
      </button>
    </footer>
  </aside>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  S, activeSession, closeFeedback, askFollowUp, askAutoFillAll, appendQuestionAnswerToGuide,
  appendQuestionAnswersToGuide, ignoreFeedbackItem, restoreIgnoredFeedback
} from '../store.js';
import { GUIDE_STEPS, MAX_FOLLOW_UPS } from '../session-key.js';
import {
  parseFeedback, feedbackSummary, pendingFeedbackItems, visibleFeedbackItems, locateDraftAnswer,
  mergeAutoFillRecords
} from '../feedback.js';

const props = defineProps({ stepKey: { type: String, required: true } });
/** 关闭动画期间父组件会先把 stepKey 置空：保留最后一个有效 key，避免抽屉内容提前消失。 */
const activeKey = ref(String(props.stepKey || ''));
watch(() => props.stepKey, (key) => { if (key) activeKey.value = key; });

const session = computed(() => activeSession());
const step = computed(() => GUIDE_STEPS.find(x => x.key === activeKey.value) || null);
const reply = computed(() => session.value?.replies?.[activeKey.value] || null);
const parsed = computed(() => parseFeedback(reply.value?.text || ''));
const pending = computed(() => visibleFeedbackItems(pendingFeedbackItems(parsed.value), reply.value?.ignored));
/** 左侧草稿里已经写下的回答：标注「已回答」，并把答案回填到输入框供修改覆盖。 */
const recorded = computed(() => {
  const draft = session.value?.guide?.[activeKey.value] || '';
  const map = {};
  for (const item of pending.value) {
    const found = locateDraftAnswer(draft, item);
    if (found?.answer) map[item] = found.answer;
  }
  return map;
});
const recordedAnswer = item => recorded.value[item] || '';
const canSend = item => {
  const value = String(drafts[item] || '').trim();
  return !!value && value !== recordedAnswer(item);
};
const legacyLines = computed(() => parsed.value.lines.filter(l => l.text));
/** 确认进度：分母 = 当前可见待确认项 + 已在草稿中找到答案的项；分子 = 已找到答案的项。仅用于 UI 展示。 */
const confirmedCount = computed(() => Object.keys(recorded.value).length);
const pendingTotal = computed(() => pending.value.length);
const progressPct = computed(() => pendingTotal.value ? Math.round(confirmedCount.value / pendingTotal.value * 100) : 0);
const ignoredCount = computed(() => (Array.isArray(reply.value?.ignored) ? reply.value.ignored.length : 0));
const stale = computed(() =>
  !!reply.value && reply.value.answer !== String(session.value?.guide?.[activeKey.value] || '').trim());
const fillRecords = computed(() => mergeAutoFillRecords(reply.value));
const canFollowUp = computed(() => !S.analyzing && (reply.value?.followUps?.length || 0) < MAX_FOLLOW_UPS);
const canAutoFillAll = computed(() => !S.analyzing && pending.value.length > 0);
const autoFillAllTitle = computed(() => {
  if (S.analyzing) return '正在等待当前 AI 请求完成';
  return pending.value.length ? '让 AI 一次回答全部待确认项，并填入输入框' : '没有待确认项';
});
const summary = computed(() => {
  const base = feedbackSummary(parsed.value);
  const rounds = fillRecords.value.length;
  return rounds ? `${base} · 已自动填充 ${rounds} 条` : base;
});

const bodyEl = ref(null);
const drafts = reactive({});
const seeded = {};
watch(
  () => [activeKey.value, reply.value?.text],
  () => { nextTick(() => { if (bodyEl.value) bodyEl.value.scrollTop = 0; }); }
);
watch(activeKey, () => {
  for (const key of Object.keys(drafts)) delete drafts[key];
  for (const key of Object.keys(seeded)) delete seeded[key];
});
/** 草稿里已有回答时回填输入框；用户正在编辑的条目不被外部变化覆盖。 */
function seedDrafts() {
  for (const [item, value] of Object.entries(recorded.value)) {
    if (drafts[item] === undefined || drafts[item] === seeded[item]) {
      drafts[item] = value;
      seeded[item] = value;
    }
  }
}
watch([activeKey, recorded], seedDrafts, { immediate: true });

/** 追问回复回来后自动填进对应问题的输入框，回车即可追加或覆盖。 */
watch(
  () => [activeKey.value, fillRecords.value.map(f => `${f.question}\u0000${f.text}`).join('\u0001')],
  () => {
    for (const f of fillRecords.value) {
      const text = String(f.text || '').replace(/\s*\n+\s*/g, ' ').trim();
      if (!text || !pending.value.includes(f.question)) continue;
      drafts[f.question] = text;
    }
  },
  { immediate: true }
);

/** 输入框里已写、且与草稿不同的回答：一键追加的处理范围。 */
const pendingAnswers = computed(() => pending.value
  .map(question => ({ question, answer: String(drafts[question] || '').trim() }))
  .filter(x => x.answer && x.answer !== recordedAnswer(x.question)));

/** 每条缺口/追问下的现场回答草稿：回车后把「问题 + 回答」追加进左侧回答。 */
function submitAnswer(item) {
  const text = String(drafts[item] || '').trim();
  if (!text) return;
  if (appendQuestionAnswerToGuide(activeKey.value, item, text)) delete drafts[item];
}

/** 一次性把所有写好的回答写入草稿。 */
function applyAll() {
  const entries = pendingAnswers.value;
  if (!entries.length) return;
  if (!appendQuestionAnswersToGuide(activeKey.value, entries)) return;
  for (const { question } of entries) delete drafts[question];
}

function followUp(item) { askFollowUp(activeKey.value, item); }
function autoFillAll() { askAutoFillAll(activeKey.value, pending.value); }
function ignoreItem(item) { ignoreFeedbackItem(activeKey.value, item); }
function restoreIgnored() { restoreIgnoredFeedback(activeKey.value); }

function onKeydown(event) {
  if (event.key !== 'Escape') return;
  const t = event.target;
  // 终端里的 Esc 属于 Claude Code；输入框里的 Esc 留给用户撤销。
  if (t instanceof Element && (t.closest('.terminal-drawer') || t.closest('textarea') || t.closest('input'))) return;
  closeFeedback();
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>
