<script setup>
/**
 * 库表设计待决问题交互卡片：
 * - 展示每条待决问题、影响说明（why）、推荐项与可点选备选方案（A / B / C…），并支持自定义输入。
 * - 兼容旧版仅含字符串数组的 openQuestions：提供内联自填框和「让 AI 补充选项」快捷入口。
 * - 底部汇总已选决策，支持「填入调整框」或一键「应用到调整设计」。
 */
import { ref, computed, watch } from 'vue';
import {
  resolveOpenQuestionItems, normalizeOpenQuestionDrafts, buildOpenQuestionsAdjustPrompt,
} from '../../db-design.js';

const props = defineProps({
  contract: { type: Object, required: true },
  sessionId: { type: [Number, String], default: null },
  drafts: { type: Object, default: () => ({}) },
  busy: { type: Boolean, default: false },
});
const emit = defineEmits(['fill', 'apply', 'request-options', 'update:drafts']);

const selections = ref({}); // [question] -> { optionIndex: number | null, optionLabel: string, custom: string }
const collapsed = ref(false);

const items = computed(() => resolveOpenQuestionItems(props.contract));
const entryOf = question => selections.value[question] || { optionIndex: null, optionLabel: '', custom: '' };

function draftsEqual(a, b) {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  return ka.every(k => {
    const ea = a[k];
    const eb = b[k];
    return eb
      && ea.optionIndex === eb.optionIndex
      && (ea.optionLabel || '') === (eb.optionLabel || '')
      && (ea.custom || '') === (eb.custom || '');
  });
}

function commitSelections(next) {
  const cleaned = normalizeOpenQuestionDrafts(next, items.value);
  selections.value = cleaned;
  emit('update:drafts', cleaned);
}

function setEntry(question, patch) {
  const prev = entryOf(question);
  const next = { ...selections.value, [question]: { ...prev, ...patch } };
  const merged = next[question];
  if (merged.optionIndex === null && !String(merged.custom || '').trim()) {
    delete next[question];
  }
  commitSelections(next);
}

function selectOption(item, idx) {
  if (props.busy) return;
  const cur = entryOf(item.question);
  if (cur.optionIndex === idx) {
    setEntry(item.question, { optionIndex: null, optionLabel: '' });
  } else {
    setEntry(item.question, { optionIndex: idx, optionLabel: item.options[idx]?.label || '' });
  }
}

function customValueOf(item) {
  const cur = entryOf(item.question);
  return cur.optionIndex != null ? '' : cur.custom;
}

function onCustomInput(item, value) {
  setEntry(item.question, { optionIndex: null, optionLabel: '', custom: value });
}

function answerOf(item) {
  const cur = entryOf(item.question);
  if (cur.optionIndex != null && item.options[cur.optionIndex]) {
    return item.options[cur.optionIndex].label;
  }
  return String(cur.custom || '').trim();
}

const answeredDecisions = computed(() => items.value
  .map(item => ({ question: item.question, answer: answerOf(item) }))
  .filter(d => d.answer));
const answeredCount = computed(() => answeredDecisions.value.length);
const suggestedItems = computed(() => items.value.filter(it => it.options.some(o => o.suggested)));
const missingOptionsCount = computed(() => items.value.filter(it => !it.options.length || it.derived).length);
const allSuggestedSelected = computed(() => suggestedItems.value.length > 0 && suggestedItems.value.every(it => {
  const idx = it.options.findIndex(o => o.suggested);
  return entryOf(it.question).optionIndex === idx;
}));
const summaryPrompt = computed(() => buildOpenQuestionsAdjustPrompt(answeredDecisions.value));

function adoptAllSuggested() {
  if (props.busy) return;
  const next = { ...selections.value };
  for (const item of suggestedItems.value) {
    const idx = item.options.findIndex(o => o.suggested);
    if (idx >= 0) {
      next[item.question] = { optionIndex: idx, optionLabel: item.options[idx]?.label || '', custom: '' };
    }
  }
  commitSelections(next);
}

function clearSelections() {
  commitSelections({});
}

function onFill() {
  if (!summaryPrompt.value) return;
  emit('fill', summaryPrompt.value);
}

function onApply() {
  if (!summaryPrompt.value || props.busy) return;
  emit('apply', summaryPrompt.value);
}

watch(
  () => [props.sessionId, props.drafts, items.value],
  () => {
    const synced = normalizeOpenQuestionDrafts(props.drafts, items.value);
    if (!draftsEqual(selections.value, synced)) {
      selections.value = synced;
    }
  },
  { immediate: true, deep: true },
);

watch(() => props.sessionId, () => {
  collapsed.value = false;
});

defineExpose({ clearSelections });
</script>

<template>
  <div v-if="items.length" class="card db-open-questions" :class="{ 'is-collapsed': collapsed }" role="region" aria-label="待决问题">
    <header class="db-card-head db-open-questions-head">
      <div class="db-oq-head-left">
        <button
          type="button"
          class="db-oq-toggle"
          data-testid="db-oq-toggle"
          :aria-expanded="!collapsed"
          @click="collapsed = !collapsed"
        >
          <svg class="db-oq-chevron" viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg>
          <h3>待决问题</h3>
        </button>
        <span class="lint-pill warning">{{ items.length }} 项待确认</span>
        <span v-if="answeredCount > 0" class="db-oq-progress">已选 {{ answeredCount }} / {{ items.length }}</span>
      </div>
      <div class="db-oq-head-actions">
        <button
          v-if="!collapsed && suggestedItems.length && !allSuggestedSelected"
          type="button"
          class="btn-ghost btn-sm"
          data-testid="db-oq-adopt-suggested"
          :disabled="busy"
          @click="adoptAllSuggested"
        >采纳全部推荐项</button>
        <button
          v-if="missingOptionsCount > 0"
          type="button"
          class="btn-ghost btn-sm"
          data-testid="db-oq-generate-options"
          :disabled="busy"
          title="保持当前表结构不变，让 AI 为待决问题补齐推荐项与备选方案"
          @click="emit('request-options')"
        >让 AI 补充选项</button>
      </div>
    </header>

    <ol v-show="!collapsed" class="db-open-questions-list">
      <li v-for="(item, idx) in items" :key="item.question" class="db-oq-card" :class="{ answered: !!answerOf(item) }" data-testid="db-oq-item">
        <div class="db-oq-title-row">
          <span class="db-oq-num" aria-hidden="true">{{ idx + 1 }}</span>
          <div class="db-oq-title-wrap">
            <p class="db-oq-text">{{ item.question }}</p>
            <p v-if="item.why || item.derived" class="db-oq-why">
              <span v-if="item.why">{{ item.why }}</span>
              <span v-if="item.derived" class="db-oq-derived">{{ item.why ? ' · ' : '' }}自动提取选项 · 可点右上角「让 AI 补充选项」获取推荐与影响说明</span>
            </p>
          </div>
          <span v-if="answerOf(item)" class="db-oq-chosen" :title="answerOf(item)">已选</span>
        </div>

        <div v-if="item.options.length" class="db-oq-options">
          <button
            v-for="(opt, oi) in item.options"
            :key="opt.label"
            type="button"
            class="db-oq-option"
            data-testid="db-oq-option"
            :aria-pressed="entryOf(item.question).optionIndex === oi"
            :disabled="busy"
            @click="selectOption(item, oi)"
          >
            <span class="db-oq-letter">{{ String.fromCharCode(65 + oi) }}</span>
            <span class="db-oq-option-body">
              <span class="db-oq-option-label">
                <span>{{ opt.label }}</span>
                <small v-if="opt.suggested" class="db-oq-badge">推荐</small>
              </span>
              <span v-if="opt.desc" class="db-oq-option-desc">{{ opt.desc }}</span>
            </span>
          </button>
        </div>

        <label class="db-oq-custom">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m3 13 10-10 4 4-10 10H3Zm8-8 4 4"/></svg>
          <input
            type="text"
            data-testid="db-oq-custom-input"
            :value="customValueOf(item)"
            :disabled="busy"
            :aria-label="`自定义方案：${item.question}`"
            :placeholder="item.options.length ? '或填写自己的方案…' : '填写你的决定（也可点击右上角「让 AI 补充选项」）…'"
            @input="onCustomInput(item, $event.target.value)"
          >
        </label>
      </li>
    </ol>

    <footer v-show="!collapsed" class="db-oq-footer">
      <span class="db-muted db-oq-footer-hint">
        {{ answeredCount > 0 ? `已汇总 ${answeredCount} / ${items.length} 项决策，可填入上方输入框微调或直接应用。` : '点选备选方案或填写自定义决定后，可一键汇总到「调整设计」执行。' }}
      </span>
      <div class="db-oq-footer-actions">
        <button v-if="answeredCount > 0" type="button" class="btn-ghost btn-sm" :disabled="busy" @click="clearSelections">清空</button>
        <button type="button" class="btn-ghost btn-sm" data-testid="db-oq-fill" :disabled="answeredCount === 0 || busy" @click="onFill">填入调整框</button>
        <button type="button" class="btn-primary btn-sm" data-testid="db-oq-apply" :disabled="answeredCount === 0 || busy" @click="onApply">应用到调整设计</button>
      </div>
    </footer>
  </div>
</template>
