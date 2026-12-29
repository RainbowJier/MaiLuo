<template>
  <div class="toast-stack" role="status" aria-live="polite">
    <TransitionGroup name="toast">
      <div v-for="t in items" :key="t.id" class="toast-item" :class="[t.type, { 'has-action': !!t.action }]"
           @mouseenter="pause(t)" @mouseleave="resume(t)">
        <span class="toast-icon" aria-hidden="true">
          <svg v-if="t.type === 'loading'" class="spin-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
          </svg>
          <svg v-else-if="t.type === 'success'" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="m3.5 8.5 3 3 6-6.5" />
          </svg>
          <svg v-else-if="t.type === 'error' || t.type === 'warning'" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M8 4.2v4.3M8 11.4v.2" />
          </svg>
          <svg v-else width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M8 7.4v4.2M8 4.5v.2" />
          </svg>
        </span>
        <span class="toast-text">{{ t.text }}</span>
        <button v-if="t.action" type="button" class="toast-action" @click="run(t)">{{ t.action.label }}</button>
        <button type="button" class="toast-close" aria-label="关闭提示" @click="dismiss(t.id)">×</button>
      </div>
    </TransitionGroup>
  </div>
</template>

<script setup>
/**
 * 全局 Toast 堆叠容器：支持显式类型、进度型 Toast 原地态变（loading → success/error）、
 * 悬停暂停计时以及操作按钮（如撤销/重试）。
 */
import { ref, watch, onBeforeUnmount } from 'vue';
import { S } from '../store.js';

const items = ref([]);
const timers = new Map();
const remaining = new Map();
const armedAt = new Map();
let seq = 0;

function inferType(text) {
  const t = String(text || '');
  if (/失败|错误|异常|不能为空|无法|未连接|未能|未收到|没有返回|超时/.test(t)) return 'error';
  if (/请先|请配置|警告|注意|尚未|未选择|未配置|最多|已忽略/.test(t)) return 'warning';
  if (/^✓|成功|已完成|已保存|已确认|已填入|已追加|已复制|已连接|已导出/.test(t)) return 'success';
  return 'info';
}

function formatDisplay(text, type) {
  return type === 'success' ? String(text || '').replace(/^✓\s*/, '') : String(text || '');
}

function durationFor(type, ms) {
  if (type === 'loading') return 0;
  const base = type === 'error' ? 6000 : 3200;
  return Math.max(base, Number(ms) || 0);
}

function push({ id, text, type: rawType, duration, action }) {
  const key = id || `auto-${++seq}`;
  const type = rawType || inferType(text);
  const display = formatDisplay(text, type);
  if (!id && !action && type !== 'error') {
    for (let i = items.value.length - 1; i >= 0; i--) {
      const prev = items.value[i];
      if (!prev.action && prev.type !== 'error' && String(prev.id).startsWith('auto-')) {
        clear(prev.id);
        items.value.splice(i, 1);
      }
    }
  }
  items.value.push({ id: key, text: display, type, action: action || null });
  if (items.value.length > 4) {
    const dropped = items.value.shift();
    if (dropped) clear(dropped.id);
  }
  const ms = durationFor(type, duration);
  if (ms > 0) arm(key, ms);
}

function update({ id, text, type: rawType, duration, action }) {
  const existing = items.value.find(item => item.id === id);
  if (!existing) {
    push({ id, text, type: rawType, duration, action });
    return;
  }
  const type = rawType || inferType(text);
  existing.type = type;
  existing.text = formatDisplay(text, type);
  existing.action = action || null;
  const ms = durationFor(type, duration);
  if (ms > 0) arm(existing.id, ms);
  else clear(existing.id);
}

function arm(id, ms) {
  clear(id);
  remaining.set(id, ms);
  armedAt.set(id, Date.now());
  timers.set(id, setTimeout(() => dismiss(id), ms));
}

function pause(t) {
  const timer = timers.get(t.id);
  if (!timer) return;
  clearTimeout(timer);
  timers.delete(t.id);
  const elapsed = Date.now() - (armedAt.get(t.id) || Date.now());
  remaining.set(t.id, Math.max(800, (remaining.get(t.id) || 2000) - elapsed));
}

function resume(t) {
  if (t.type === 'loading' || timers.has(t.id)) return;
  const left = remaining.get(t.id);
  if (left > 0) arm(t.id, left);
}

function clear(id) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
  remaining.delete(id);
  armedAt.delete(id);
}

function run(t) {
  dismiss(t.id);
  t.action?.run();
}

function dismiss(id) {
  clear(id);
  const i = items.value.findIndex(x => x.id === id);
  if (i >= 0) items.value.splice(i, 1);
}

watch(() => S.toastSeq, () => {
  const ev = S.toastEvent;
  if (ev?.op === 'update') {
    update(ev);
  } else if (ev?.op === 'push' && ev.text) {
    push(ev);
  } else if (S.toast) {
    push({ text: S.toast, duration: S.toastDuration, action: S.toastAction });
  }
}, { flush: 'sync' });

onBeforeUnmount(() => [...timers.keys()].forEach(clear));
</script>
