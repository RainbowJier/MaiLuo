<template>
  <div class="toast-stack" role="status" aria-live="polite">
    <TransitionGroup name="toast">
      <div v-for="t in items" :key="t.id" class="toast-item" :class="t.type">
        <span class="toast-icon">{{ ICONS[t.type] }}</span>
        <span class="toast-text">{{ t.text }}</span>
        <button v-if="t.action" type="button" class="toast-action" @click="run(t)">{{ t.action.label }}</button>
        <button type="button" class="toast-close" aria-label="关闭提示" @click="dismiss(t.id)">×</button>
      </div>
    </TransitionGroup>
  </div>
</template>

<script setup>
/**
 * 全局 Toast 堆叠容器：每次 S.toast 变为非空字符串就推入一条提示，
 * 类型（success / error / warning / info）按文案关键字推断，堆叠展示、自动消失、可手动关闭；
 * 带操作时（S.toastAction，如「撤销」）在提示条上给出按钮。
 */
import { ref, watch, onBeforeUnmount } from 'vue';
import { S } from '../store.js';

const ICONS = { success: '✓', error: '!', warning: '!', info: 'i' };
const items = ref([]);
const timers = new Map();
let seq = 0;

function inferType(text) {
  const t = String(text || '');
  if (/失败|错误|异常|不能为空|无法|未连接|未能|未收到|没有返回|超时/.test(t)) return 'error';
  if (/请先|请配置|警告|注意|尚未|未选择|未配置|最多|已忽略/.test(t)) return 'warning';
  if (/^✓|成功|已完成|已保存|已确认|已填入|已追加|已复制|已连接/.test(t)) return 'success';
  return 'info';
}

function push(text, ms = 0, action = null) {
  const id = ++seq;
  const type = inferType(text);
  // 成功类提示自带 ✓ 图标，去掉文案开头重复的「✓ 」，避免视觉上出现「✓ ✓」
  const display = type === 'success' ? String(text).replace(/^✓\s*/, '') : text;
  items.value.push({ id, text: display, type, action: action || null });
  if (items.value.length > 4) {
    const dropped = items.value.shift();
    if (dropped) clear(dropped.id);
  }
  // 尊重调用方传入的更长停留时间（如删除撤销 6s、静默提示 9s），错误至少 6s、常规至少 3.2s
  const base = type === 'error' ? 6000 : 3200;
  arm(id, Math.max(base, Number(ms) || 0));
}
function arm(id, ms) {
  clear(id);
  timers.set(id, setTimeout(() => dismiss(id), ms));
}
function clear(id) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
}
/** 提示条上的操作（如删除后的「撤销」）：先收起提示再执行。 */
function run(t) {
  dismiss(t.id);
  t.action?.run();
}
function dismiss(id) {
  clear(id);
  const i = items.value.findIndex(x => x.id === id);
  if (i >= 0) items.value.splice(i, 1);
}

// 同步监听单调递增的 toastSeq：同 tick 连续多次 showToast（或相同文案）都能逐条入栈，不被批处理合并丢弃。
watch(() => S.toastSeq, () => {
  if (S.toast) push(S.toast, S.toastDuration, S.toastAction);
}, { flush: 'sync' });
onBeforeUnmount(() => timers.forEach((_timer, id) => clear(id)));
</script>
