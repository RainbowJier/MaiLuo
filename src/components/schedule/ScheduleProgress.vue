<script setup>
import { computed, onBeforeUnmount, ref, useId } from 'vue';
import { taskStates, withProgress } from '../../../shared/schedule.mjs';

const props = defineProps({ task: { type: Object, required: true }, busy: Boolean });
const emit = defineEmits(['save']);
const menuId = useId();
const trigger = ref(null);
const menu = ref(null);
const draft = ref(props.task.progress);
const valid = computed(() => Number.isInteger(draft.value) && draft.value >= 0 && draft.value <= 100);
const preview = computed(() => {
  if (!valid.value) return '请输入 0 到 100 的整数';
  return `状态 · ${taskStates[withProgress(props.task, draft.value).status]}`;
});

function beforeToggle(event) {
  const panel = menu.value;
  if (event.newState !== 'open') {
    removeListeners();
    if (panel) panel.style.visibility = '';
    return;
  }
  window.addEventListener('resize', positionMenu);
  window.addEventListener('scroll', positionMenu, true);
  draft.value = props.task.progress;
  if (panel) panel.style.visibility = 'hidden';
  requestAnimationFrame(positionMenu);
}

function removeListeners() {
  window.removeEventListener('resize', positionMenu);
  window.removeEventListener('scroll', positionMenu, true);
}
onBeforeUnmount(removeListeners);

function positionMenu() {
  const panel = menu.value;
  if (!panel?.matches(':popover-open')) return;
  const rect = trigger.value.getBoundingClientRect();
  const viewport = trigger.value.closest('.sc-viewport');
  const vpRect = viewport.getBoundingClientRect();
  const calBottom = viewport.querySelector('.sc-calendar').getBoundingClientRect().bottom;
  if (rect.bottom < calBottom || rect.top > vpRect.bottom || rect.right < vpRect.left || rect.left > vpRect.right) {
    panel.hidePopover();
    return;
  }
  const placeBelow = rect.bottom + panel.offsetHeight + 14 <= window.innerHeight;
  const top = placeBelow ? rect.bottom + 6 : rect.top - panel.offsetHeight - 6;
  panel.style.transformOrigin = placeBelow ? 'top left' : 'bottom left';
  panel.style.left = `${Math.max(8, Math.min(rect.left - 14, window.innerWidth - panel.offsetWidth - 8))}px`;
  panel.style.top = `${Math.max(8, top)}px`;
  panel.style.visibility = 'visible';
}

function save() {
  if (props.busy || !valid.value) return;
  menu.value.hidePopover();
  if (draft.value !== props.task.progress) emit('save', draft.value);
}
</script>

<template>
  <button ref="trigger" type="button" class="percent" data-testid="schedule-progress"
          :popovertarget="menuId" :disabled="busy" :aria-label="`修改${task.name}的进度，当前 ${task.progress}%`"
          @click.stop>{{ task.progress }}%</button>
  <form :id="menuId" ref="menu" popover="auto" aria-label="修改进度" @beforetoggle="beforeToggle"
        @click.stop @keydown.esc.stop.prevent="menu.hidePopover()" @submit.prevent="save">
    <div class="row">
      <strong>完成进度</strong>
      <input v-model.number="draft" type="number" min="0" max="100" step="1" required autofocus
             aria-label="进度百分比" data-testid="schedule-percent" />%
    </div>
    <input :value="valid ? draft : task.progress" type="range" min="0" max="100" step="1" aria-label="调整进度"
           @input="draft = Number($event.target.value)" />
    <div class="row presets">
      <button v-for="n in [0, 25, 50, 75, 100]" :key="n" type="button" @click="draft = n">{{ n }}%</button>
    </div>
    <div class="row">
      <small aria-live="polite">{{ preview }}</small>
      <button class="btn-primary" type="submit" data-testid="schedule-progress-save" :disabled="busy || !valid">保存</button>
    </div>
  </form>
</template>

<style scoped>
.percent, .presets button {
  border: 0; border-radius: 6px; background: transparent; color: var(--text-secondary); cursor: pointer;
  padding: 6px; font-size: 12px; font-variant-numeric: tabular-nums;
}
.percent { flex: none; width: 50px; padding-inline: 5px; font-size: 13px; text-align: right; color: var(--text-primary); }
.percent:disabled { opacity: .5; cursor: default; }
.percent:enabled:is(:hover, :focus-visible), .presets button:is(:hover, :focus-visible) {
  background: var(--accent-soft); color: var(--accent-dark);
}
form {
  position: fixed; inset: auto; margin: 0; width: 275px; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px);
  padding: 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--bg-card);
  color: var(--text-primary); box-shadow: var(--shadow-panel); font-size: 14px;
  animation: progressPop 200ms var(--ease-out);
}
@keyframes progressPop { from { opacity: 0; transform: scale(0.96) translateY(-4px); } }
.row { display: flex; align-items: center; gap: 8px; }
input[type=number] {
  margin-left: auto; width: 72px; padding: 7px 8px; border: 1px solid var(--border); border-radius: 7px;
  background: var(--bg-main); color: inherit; font: inherit; outline-color: var(--accent);
}
input[type=range] { width: 100%; padding: 0; margin: 18px 0 4px; accent-color: var(--accent); cursor: pointer; }
.presets { justify-content: space-between; gap: 1px; margin-bottom: 14px; }
small { color: var(--text-secondary); font-size: 12px; }
.btn-primary { margin-left: auto; padding: 8px 16px; font-size: 13px; }
</style>
