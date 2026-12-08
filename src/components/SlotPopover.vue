<template>
  <!-- 槽位浮层：问句、原因、单选项与代价、MaiLuo 建议、其他自填。Esc 和点外面关闭由 DraftPane 统一处理。 -->
  <div class="dr-pop" role="dialog" :aria-label="slot.question" :style="{ '--arrow-x': `${arrowX}px` }" @keydown.esc.stop="emit('close')">
    <div class="dr-pop-q">{{ slot.question }}</div>
    <p v-if="slot.why" class="dr-pop-why">{{ slot.why }}</p>
    <div v-if="slot.options.length" class="dr-opts" role="radiogroup" :aria-label="slot.question">
      <label v-for="(opt, i) in slot.options" :key="opt.label" class="dr-opt" :class="{ picked: picked === i }">
        <input v-model="picked" type="radio" name="dr-opt" :value="i" :aria-label="opt.label"
               @change="other = ''" @keydown.enter.prevent="confirm">
        <span class="dr-opt-main">
          <span class="dr-opt-name">{{ opt.label }}<span v-if="opt.suggested" class="dr-sug">MaiLuo 建议</span></span>
          <span v-if="opt.desc" class="dr-opt-desc">{{ opt.desc }}</span>
        </span>
      </label>
    </div>
    <div class="dr-foot">
      <input ref="otherInput" v-model="other" class="dr-input" type="text" placeholder="其他，自己填写…"
             aria-label="其他，自己填写" @input="picked = null" @keydown.enter="onEnter">
      <button type="button" class="btn-primary btn-xs" data-popact="confirm" :disabled="!canConfirm" @click="confirm">确定</button>
      <button type="button" class="btn-ghost btn-xs" data-popact="dismiss" @click="emit('close')">先放着</button>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue';

/** 一个待确认槽位的浮层。answer 是所选选项的名字，或「其他」里自己填的内容。 */
const props = defineProps({
  slot: { type: Object, required: true },
  // 箭头的横向位置（相对浮层左缘），指向句子里的那个方框
  arrowX: { type: Number, default: 20 },
});
const emit = defineEmits(['confirm', 'close']);

const picked = ref(null);
const other = ref('');
const otherInput = ref(null);

// 默认选中 MaiLuo 建议的那一项；没有建议项就先不选，「确定」要等选了一项或自己填了才可用。
// 没有选项只有推断值时，推断值放进「其他」。
watch(() => props.slot, slot => {
  const suggested = slot.options.findIndex(opt => opt.suggested);
  picked.value = suggested < 0 ? null : suggested;
  if (suggested < 0 && !slot.options.length && slot.value) other.value = slot.value;
}, { immediate: true });

const canConfirm = computed(() => !!other.value.trim() || picked.value !== null);

async function confirm() {
  if (!canConfirm.value) return;
  const text = other.value.trim();
  emit('confirm', text || props.slot.options[picked.value].label);
}

/** 「其他」里的回车即确定；输入法组字时的回车是上屏，不算。 */
function onEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void confirm();
}

// 打开后把焦点放进浮层：有选项落在选中的单选上，否则落在「其他」输入框。
nextTick(() => {
  const target = picked.value !== null
    ? otherInput.value?.closest('.dr-pop')?.querySelector('input[type="radio"]:checked')
    : otherInput.value;
  target?.focus();
});
</script>
