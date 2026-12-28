<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { addDays, daysBetween, workdaysBetween } from '../../../shared/schedule.mjs';

const props = defineProps({ task: Object, first: String, last: String, today: String, due: String, busy: Boolean });
const emit = defineEmits(['edit', 'save', 'preview']);
const preview = ref(null);
const dates = computed(() => preview.value || props.task);
const length = computed(() => workdaysBetween(dates.value.start, dates.value.end));
const overdue = computed(() => props.due ? daysBetween(props.due, dates.value.end) : 0);
const span = computed(() => daysBetween(props.first, props.last) + 1);
const range = computed(() => {
  const from = Math.max(0, Math.min(span.value - 1, daysBetween(props.first, dates.value.start)));
  const to = Math.max(from + 1, Math.min(span.value, daysBetween(props.first, dates.value.end) + 1));
  return { gridColumn: `${from + 1} / ${to + 1}`, '--progress': props.task.progress + '%' };
});
const label = computed(() => {
  if (preview.value) return `${length.value} 天`;
  if (!length.value && props.task.status === 'todo') return '休';
  if (props.task.status === 'done') return '✓';
  if (props.task.status === 'late') {
    const days = daysBetween(props.task.end, props.today);
    const singleDay = props.task.start === props.task.end || props.task.end === props.first || props.task.start === props.last;
    if (span.value >= 14 && singleDay) return '延期';
    return days > 0 ? `延期 ${days} 天` : '已延期';
  }
  return `${length.value} 天`;
});
const tip = ref(null);
let stop;
let suppressClick = false;
function edit(event) {
  if (!event.detail || !suppressClick) emit('edit');
}
function begin(event) {
  if (props.busy || event.button !== 0 || !event.isPrimary || stop) return;
  suppressClick = false;
  const bar = event.currentTarget;
  const track = bar.parentElement;
  const width = track.getBoundingClientRect().width / span.value;
  const edge = event.target.dataset.edge;
  const { start, end } = props.task;
  const pointer = event.pointerId;
  try { bar.setPointerCapture(pointer); } catch { /* synthetic or inactive pointer */ }

  function move(e) {
    if (e.pointerId !== pointer) return;
    const dx = e.clientX - event.clientX;
    if (!preview.value && Math.abs(dx) < 4) return;
    suppressClick = true;
    const delta = Math.round(dx / width);
    const duration = daysBetween(start, end);
    const next = { start, end };
    if (edge === 'start') {
      const minDelta = daysBetween(start, props.first);
      const maxDelta = Math.min(duration, daysBetween(start, props.last));
      next.start = addDays(start, Math.max(minDelta, Math.min(maxDelta, delta)));
    } else if (edge === 'end') {
      const minDelta = Math.max(-duration, daysBetween(end, props.first));
      const maxDelta = daysBetween(end, props.last);
      next.end = addDays(end, Math.min(maxDelta, Math.max(minDelta, delta)));
    } else {
      // 跨周期任务允许部分留在视图外，保留自然日跨度，工作日数随日期重算。
      const shift = Math.max(daysBetween(end, props.first), Math.min(delta, daysBetween(start, props.last)));
      next.start = addDays(start, shift);
      next.end = addDays(end, shift);
    }
    preview.value = next;
    emit('preview', { start: next.start, end: next.end });
    const barRect = bar.getBoundingClientRect();
    const flipBelow = barRect.top < 64;
    tip.value = {
      left: `${Math.min(window.innerWidth - 180, Math.max(180, e.clientX))}px`,
      top: `${flipBelow ? barRect.bottom + 9 : barRect.top - 9}px`,
      transform: flipBelow ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
    };
  }
  function cancel() {
    suppressClick = true;
    finish();
  }
  function escape(e) { if (e.key === 'Escape') cancel(); }
  function finish() {
    listeners.abort();
    try {
      if (bar.hasPointerCapture(pointer)) bar.releasePointerCapture(pointer);
    } catch { /* ignore */ }
    preview.value = null;
    emit('preview', null);
    stop = null;
  }
  function drop(e) {
    if (e.pointerId !== pointer) return;
    move(e);
    const value = preview.value && { ...preview.value };
    finish();
    if (value && (value.start !== start || value.end !== end)) emit('save', value);
  }
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  stop = cancel;
  window.addEventListener('pointermove', move, options);
  window.addEventListener('pointerup', drop, options);
  window.addEventListener('pointercancel', cancel, options);
  window.addEventListener('blur', cancel, options);
  window.addEventListener('resize', cancel, options);
  window.addEventListener('keydown', escape, options);
  bar.addEventListener('lostpointercapture', cancel, options);
  track.closest('.sc-viewport').addEventListener('scroll', cancel, options);
}
watch([() => props.first, () => props.last, () => props.task, () => props.busy], () => stop?.());
onBeforeUnmount(() => stop?.());
</script>

<template>
  <button class="sc-bar" :class="{ dragging: preview }" :style="range" :disabled="busy"
          :data-start="task.start" :data-end="task.end"
          :aria-label="`${task.name}，${task.start} 至 ${task.end}，点击编辑或拖动改期`"
          :title="preview ? '' : `${task.name} · ${task.start} 至 ${task.end} · ${length} 个工作日`"
          @pointerdown="begin" @click="edit">
    <i v-if="task.start >= first" data-edge="start" aria-hidden="true"></i>
    {{ label }}
    <i v-if="task.end <= last" data-edge="end" aria-hidden="true"></i>
  </button>
  <Teleport to="body">
    <div v-if="preview" class="sc-date-tip" :style="tip">
      {{ preview.start }} 至 {{ preview.end }} · {{ length }} 个工作日
      <span v-if="overdue > 0">超出交付日 {{ overdue }} 天</span>
    </div>
  </Teleport>
</template>
