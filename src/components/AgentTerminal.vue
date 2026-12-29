<template>
  <section id="agent-terminal" class="terminal-drawer" :inert="!S.terminalOpen" :class="{ collapsed: !S.terminalOpen, resizing: resizing }"
           :style="{ height: S.terminalOpen ? 'var(--terminal-target)' : '0px', '--terminal-content-height': 'max(1px, calc(var(--terminal-target) - 41px))' }">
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
      <button type="button" class="td-mini-btn" title="在系统外部终端打开当前 pi 会话" @click.stop="openExternalTerminal">
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2.5 4l4 3.5-4 3.5M8.5 11.5h5"/>
        </svg>
        <span>外部终端</span>
      </button>
      <button type="button" class="td-mini-btn" title="导出脱敏诊断日志" @click.stop="exportDiagnostics">
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M8 2.5v7.5M5 7l3 3 3-3M3 12.5h10"/>
        </svg>
        <span>诊断日志</span>
      </button>
      <span class="td-tip">Pi 原生会话</span>
    </header>
    <div class="td-body">
      <ClaudeTerminal />
    </div>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import { S, activeSession, currentStage, openExternalTerminal, exportDiagnostics } from '../store.js';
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
  const drawer = ev.currentTarget.closest('.terminal-drawer');
  if (drawer.getAnimations().some(animation => animation.transitionProperty === 'height' && animation.playState === 'running')) return;
  stopDrag?.();
  resizing.value = true;
  const startY = ev.clientY;
  const startH = drawer.getBoundingClientRect().height;
  const move = e => {
    const max = Math.max(160, Math.min(Math.round(window.innerHeight * 0.75), window.innerHeight - 200));
    const nextHeight = Math.min(max, Math.max(160, startH + (startY - e.clientY)));
    if (S.terminalHeight > max && Math.abs(nextHeight - startH) < 1) return;
    S.terminalHeight = nextHeight;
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
