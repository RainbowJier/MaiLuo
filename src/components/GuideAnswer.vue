<template>
  <div class="qa-base" @keydown.stop>
    <textarea v-if="editing" ref="input" v-model="buffer" class="wb-area" rows="5"
              :aria-label="label" :placeholder="placeholder" @input="remember" @blur="save()"
              @keydown.esc="onEscape" @keydown.enter="onEnter"></textarea>
    <template v-else>
      <button v-if="value" type="button" class="wb-read" :aria-label="`编辑${label}回答`" @click="edit">{{ value }}</button>
      <button v-else type="button" class="wb-read wb-read-empty" :aria-label="`填写${label}回答`" @click="edit">填写回答…</button>
      <div v-if="value" class="wb-read-actions">
        <button type="button" class="btn-ghost btn-xs" @click="edit">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5l2 2L5 13l-2.7.7.7-2.7z"/></svg>
          编辑回答
        </button>
        <span class="wb-read-hint">已保存 · 只读回看</span>
      </div>
    </template>
    <span v-if="notice" class="qa-status" role="status">{{ notice }}</span>
    <span v-else-if="saved" class="qa-status" role="status">已保存</span>
    <span v-else-if="editing" class="wb-tip"><kbd>Ctrl+Enter</kbd> 保存并跳到下一个未答 · <kbd>Esc</kbd> 还原 · 失焦自动保存</span>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { activeSession, persistSessions, saveGuideText } from '../store.js';
import { draftFreeText } from '../feedback.js';
/** 讨论工作台里「基础回答」节点的正文：未答时直接可写，已答时只读回看，点击后原位编辑。 */
const props = defineProps({ stepKey: String, label: String, placeholder: String, startEditing: Boolean, autofocus: Boolean });
const emit = defineEmits(['saved']);
const owner = activeSession(), ownerId = owner?.claudeId;
const valid = () => activeSession() === owner && owner?.claudeId === ownerId;
const draftText = () => owner?.guideTextDrafts?.[props.stepKey];
const value = computed(() => draftFreeText(owner?.guide?.[props.stepKey]));
const buffer = ref(draftText() ?? value.value);
// 刷新前留在输入框里的内容要重新打开；尚未回答的节点选中即可直接填写。
const editing = ref(draftText() !== undefined || (!!props.startEditing && !value.value));
const saved = ref(false), notice = ref(''), input = ref(null);
let timer;
function remember() {
  if (!valid()) return;
  editing.value = true;
  owner.guideTextDrafts ||= {};
  owner.guideTextDrafts[props.stepKey] = buffer.value;
  persistSessions();
}
async function edit() {
  if (!valid()) return;
  buffer.value = draftText() ?? value.value;
  editing.value = true;
  await nextTick(); input.value?.focus();
}
/** 把输入框里的内容落盘；空内容不会删除已保存的回答。 */
function commit() {
  if (!editing.value) return false;
  editing.value = false;
  notice.value = '';
  if (!valid()) return false;
  const empty = !buffer.value.trim();
  const ok = saveGuideText(props.stepKey, buffer.value, owner, ownerId);
  if (empty && value.value) notice.value = '已保留原答案，清空不会删除内容';
  if (owner.guideTextDrafts) delete owner.guideTextDrafts[props.stepKey];
  buffer.value = value.value;
  persistSessions();
  return ok;
}
function save({ jump = false } = {}) {
  const ok = commit();
  if (ok) {
    saved.value = true; clearTimeout(timer); timer = setTimeout(() => { saved.value = false; }, 1500);
  }
  emit('saved', { jump });
}
function revert() {
  if (!valid()) return;
  if (owner.guideTextDrafts) delete owner.guideTextDrafts[props.stepKey];
  buffer.value = value.value; editing.value = false; notice.value = ''; persistSessions();
}
function onEscape(event) {
  if (event.isComposing) return;
  event.preventDefault(); revert();
}
function onEnter(event) {
  if (!event.isComposing && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save({ jump: true }); }
}
watch(value, text => { if (!editing.value) buffer.value = text; });
onMounted(() => { if (editing.value && props.autofocus) input.value?.focus(); });
// 切换节点、步骤或需求前先把正在编辑的内容保存下来。
onBeforeUnmount(() => { clearTimeout(timer); commit(); });
defineExpose({ commit, save, edit });
</script>
