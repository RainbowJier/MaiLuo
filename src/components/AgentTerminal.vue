<template>
  <section class="terminal-drawer" :class="{ collapsed: !S.terminalOpen, resizing: resizing }"
           :style="{ height: S.terminalOpen ? S.terminalHeight + 'px' : '40px', '--terminal-content-height': Math.max(1, S.terminalHeight - 41) + 'px' }">
    <div v-if="S.terminalOpen" class="td-resize" title="拖动调整高度" @mousedown="startResize"></div>
    <header class="td-head" @click="toggle">
      <span class="td-chevron" :class="{ open: S.terminalOpen }">
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 2.5L8 6l-4 3.5"/></svg>
      </span>
      <span class="status-dot" :class="statusClass"></span>
      <span class="td-title">{{ activeSession()?.name || '未选择需求' }}</span>
      <span class="td-status">{{ statusText }}</span>
      <ContextUsageBar />
      <span class="td-spacer"></span>
      <span class="td-tip">Claude Code 原生会话</span>
    </header>
    <div class="td-body">
      <ClaudeTerminal />
    </div>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import { S, activeSession, currentStage } from '../store.js';
import { STAGE_LABELS } from '../session-key.js';
import ClaudeTerminal from './ClaudeTerminal.vue';
import ContextUsageBar from './ContextUsageBar.vue';

const statusText = computed(() => {
  if (S.analyzing) return `${STAGE_LABELS[activeSession()?.runningStage || currentStage()] || '执行'}中`;
  if (S.terminal.error) return '启动失败';
  if (S.terminal.alive) return '已连接';
  return '未连接';
});
const statusClass = computed(() => S.analyzing ? 'running' : S.terminal.error ? 'error' : S.terminal.alive ? 'done' : '');
/** 拖动调高期间关闭高度过渡，避免跟手延迟；开合时恢复过渡 */
const resizing = ref(false);
let stopDrag = null;

function toggle() { S.terminalOpen = !S.terminalOpen; }

/** 上边缘拖动调节高度（保持终端可见：至少 160px） */
function startResize(ev) {
  ev.preventDefault();
  ev.stopPropagation();
  stopDrag?.();
  resizing.value = true;
  const startY = ev.clientY;
  const startH = S.terminalHeight;
  const move = e => {
    const max = Math.round(window.innerHeight * 0.75);
    S.terminalHeight = Math.min(max, Math.max(160, startH + (startY - e.clientY)));
  };
  const up = () => {
    resizing.value = false;
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    window.removeEventListener('blur', up);
    stopDrag = null;
  };
  stopDrag = up;
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
  window.addEventListener('blur', up);
}

onBeforeUnmount(() => stopDrag?.());
</script>
