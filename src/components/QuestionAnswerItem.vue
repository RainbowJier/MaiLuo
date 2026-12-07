<template>
  <div class="qa-item" :data-question="question" @keydown.stop>
    <textarea v-if="editing" ref="input" v-model="buffer" class="wb-area" rows="4"
              :aria-label="`回答：${question}`" placeholder="用一两句话回答，写不完可以换行…"
              @input="remember" @blur="save()" @keydown.esc="onEscape" @keydown.enter="onEnter"></textarea>
    <template v-else>
      <button v-if="displayAnswer" type="button" class="wb-read" :aria-label="`编辑回答：${question}`" @click="edit">{{ displayAnswer }}</button>
      <button v-else type="button" class="wb-read wb-read-empty" :aria-label="`填写回答：${question}`" @click="edit">填写回答…</button>
      <div v-if="displayAnswer" class="wb-read-actions">
        <button type="button" class="btn-ghost btn-xs" :disabled="busy" @click="edit">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5l2 2L5 13l-2.7.7.7-2.7z"/></svg>
          编辑回答
        </button>
        <button type="button" class="btn-secondary btn-xs" :disabled="!canAsk" title="让 AI 就当前问题重新回答并给建议" @click="ask">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v2.7h-2.7"/></svg>
          重新问答
        </button>
        <span class="wb-read-hint">已保存 · 只读回看</span>
        <button type="button" class="btn-ghost btn-xs wb-delete" :disabled="busy" title="删除这条问答（可撤销）" @click="remove">删除</button>
      </div>
    </template>
    <span v-if="busy" class="qa-status" role="status">正在重新回答…</span>
    <span v-else-if="notice" class="qa-status" role="status">{{ notice }}</span>
    <span v-else-if="saved" class="qa-status" role="status">已保存</span>
    <span v-else-if="hasManualDraft && !editing" class="qa-status">有未保存的修改 · 点击答案继续编辑</span>
    <span v-else-if="editing" class="wb-tip"><kbd>Ctrl+Enter</kbd> 保存并跳到下一个未答 · <kbd>Esc</kbd> 还原 · 失焦自动保存</span>
    <div v-if="showOptions" class="wb-chips" role="group" :aria-label="`快捷回答：${question}`">
      <button v-for="option in options" :key="option" type="button" class="wb-chip-option" @click="useOption(option)">{{ option }}</button>
    </div>
    <div v-if="!displayAnswer && !busy && draft.candidate === undefined" class="wb-row-actions">
      <button type="button" class="btn-ghost btn-xs wb-delete" title="删除这条追问（可撤销）" @click="remove">删除这条追问</button>
    </div>
    <div v-if="draft.candidate !== undefined && !editing" class="qa-suggestion">
      <span class="qa-suggestion-label">AI 建议 · 采用或保留原答案</span>
      <p>{{ draft.candidate }}</p>
      <div class="qa-suggestion-actions">
        <button type="button" class="btn-primary btn-xs" :disabled="!validOwner()" @click="adopt">采用</button>
        <button type="button" class="btn-secondary btn-xs" @click="keep">保留原答案</button>
        <button type="button" class="btn-ghost btn-xs wb-delete" title="删除这条问答（可撤销）" @click="remove">删除</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  S, activeSession, questionDraft, editQuestionAnswer, keepQuestionAnswer, saveQuestionEdit, cancelQuestionEdit,
  askQuestionAgain, appendQuestionAnswerToGuide, removeQuestionNode,
} from '../store.js';
import { locateDraftAnswer, questionKey } from '../feedback.js';
/** 讨论工作台里一条「问答」节点的正文：回答只在这里展示和修改，AI 重新回答的结果只作为一份建议。 */
const props = defineProps({
  stepKey: { type: String, required: true }, question: { type: String, required: true }, autofocus: Boolean,
  options: { type: Array, default: () => [] },
});
const emit = defineEmits(['saved']);
const owner = activeSession();
const ownerId = owner?.claudeId;
const input = ref(null);
const validOwner = () => activeSession() === owner && owner?.claudeId === ownerId;
const recorded = computed(() => locateDraftAnswer(owner?.guide?.[props.stepKey], props.question)?.answer || '');
const draft = computed(() => validOwner() ? questionDraft(props.stepKey, props.question) : { value: recorded.value });
const hasManualDraft = computed(() => !!draft.value.editing && draft.value.value !== recorded.value && draft.value.value !== draft.value.candidate);
const displayAnswer = computed(() => hasManualDraft.value ? draft.value.value : recorded.value);
const busy = computed(() => validOwner() && S.analyzing && owner?.runningGuideKey === props.stepKey && owner?.runningQuestionKey === questionKey(props.question));
const canAsk = computed(() => validOwner() && !S.analyzing && !!S.config.root && (!owner.projectRoot || owner.projectRoot === S.config.root));
const buffer = ref(displayAnswer.value);
// 尚未回答的节点选中即可直接填写；有待确认的 AI 建议时先让用户在建议上做选择。
const editing = ref(hasManualDraft.value || (!recorded.value && !(draft.value.candidate !== undefined && !hasManualDraft.value)));
// 快捷回答只在「还没回答、也没有待确认建议」时出现；点选只是填入输入框，不直接写入回答。
const showOptions = computed(() => !busy.value && !recorded.value && draft.value.candidate === undefined && props.options.length > 0);
const saved = ref(false), notice = ref('');
let timer;
async function enterEdit() {
  if (!validOwner()) return;
  buffer.value = displayAnswer.value;
  editing.value = true;
  await nextTick();
  input.value?.focus();
}
const edit = enterEdit;
function remember() { if (validOwner()) editQuestionAnswer(props.stepKey, props.question, buffer.value); }
/** 把输入框里的内容落盘；空内容不会删除已确认的回答。 */
function commit() {
  if (!editing.value) return false;
  // 空内容且没有可回看的答案或建议时保持输入框打开：失焦时布局不跳动，
  // 输入框下方的「删除这条追问」等按钮不会在按下与松开之间移位。
  if (!buffer.value.trim() && !recorded.value && draft.value.candidate === undefined) return false;
  editing.value = false;
  notice.value = '';
  if (!validOwner()) return false;
  const empty = !buffer.value.trim();
  const ok = saveQuestionEdit(props.stepKey, props.question, buffer.value, owner, ownerId);
  if (empty && recorded.value) notice.value = '已保留原答案，清空不会删除内容';
  buffer.value = '';
  return ok;
}
function save({ jump = false } = {}) {
  const ok = commit();
  if (ok) {
    saved.value = true; clearTimeout(timer); timer = setTimeout(() => { saved.value = false; }, 1800);
  }
  emit('saved', { jump });
}
function revert() {
  editing.value = false;
  notice.value = '';
  if (validOwner()) cancelQuestionEdit(props.stepKey, props.question, owner, ownerId);
  buffer.value = '';
}
function onEscape(event) {
  if (event.isComposing) return;
  event.preventDefault(); revert();
}
function onEnter(event) {
  if (!event.isComposing && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save({ jump: true }); }
}
function ask() { askQuestionAgain(props.stepKey, props.question); }
/** 点选快捷回答：把选项填进输入框并记为草稿，仍需保存（失焦或 Ctrl+Enter）才写入。 */
async function useOption(text) {
  if (!validOwner()) return;
  buffer.value = String(text || '');
  editing.value = true;
  remember();
  await nextTick();
  input.value?.focus();
}
function remove() {
  if (validOwner()) removeQuestionNode(props.stepKey, props.question, { owner, claudeId: ownerId });
}
function adopt() {
  if (validOwner() && draft.value.candidate !== undefined)
    appendQuestionAnswerToGuide(props.stepKey, props.question, draft.value.candidate, { silent: true, owner, claudeId: ownerId });
}
async function keep() {
  if (!validOwner()) return;
  keepQuestionAnswer(props.stepKey, props.question);
  // 保留原答案后如果这条仍未回答，直接进入填写。
  if (!locateDraftAnswer(owner.guide?.[props.stepKey], props.question)?.answer) await enterEdit();
}
watch(() => S.questionFocus, async target => {
  if (!target || target.sessionId !== ownerId || target.key !== props.stepKey || target.question !== questionKey(props.question)) return;
  await nextTick();
  if (S.questionFocus !== target || !validOwner()) return;
  S.questionFocus = null;
  await enterEdit();
}, { immediate: true });
onMounted(() => { if (editing.value && props.autofocus) input.value?.focus(); });
// 切换节点、步骤或需求前先把正在编辑的内容保存下来。
onBeforeUnmount(() => { clearTimeout(timer); commit(); });
defineExpose({ commit, save, edit });
</script>
