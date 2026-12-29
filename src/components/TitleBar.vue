<template>
  <header class="detail-header" aria-label="详情工具栏">
    <slot />
    <div class="title-bar-right">
      <button v-if="!S.scheduleOpen && !S.serverOpen && activeSession() && !activeSession().freeChat" type="button" class="title-tool terminal-toggle"
              aria-controls="agent-terminal" :aria-expanded="S.terminalOpen" :title="S.terminalOpen ? '隐藏终端' : '显示终端'"
              aria-label="终端" @click="S.terminalOpen = !S.terminalOpen">
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="2" y="3" width="16" height="14" rx="2.5"/><path d="m5.5 7 3 3-3 3m5 0h4"/>
        </svg>
      </button>
      <button type="button" class="title-tool title-bar-dev" aria-label="开发者工具" title="开发者工具（F12）" @click="toggleDevTools">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 5.5 1.5 10 6 14.5M14 5.5l4.5 4.5-4.5 4.5M12 3 8 17"/></svg>
      </button>
      <div class="window-controls" role="group" aria-label="窗口控制">
        <button type="button" class="window-control" aria-label="最小化" title="最小化" @click="minimize">
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1 6h10"/></svg>
        </button>
        <button type="button" class="window-control" :aria-label="maximized ? '还原' : '最大化'" :title="maximized ? '还原' : '最大化'" @click="maximize">
          <svg v-if="maximized" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 3.5v-2h7v7h-2M1.5 3.5h7v7h-7z"/></svg>
          <svg v-else viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9"/></svg>
        </button>
        <button type="button" class="window-control window-control-close" aria-label="关闭" title="关闭" @click="close">
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m1.5 1.5 9 9m0-9-9 9"/></svg>
        </button>
      </div>
    </div>
  </header>
</template>

<script setup>
import { onMounted, onBeforeUnmount, ref } from 'vue';
import { S, activeSession } from '../store.js';

const maximized = ref(false);
let unsubscribe;
let disposed = false;

function minimize() { return window.api?.windowMinimize?.(); }
function maximize() { return window.api?.windowMaximize?.(); }
function close() { return window.api?.windowClose?.(); }
function toggleDevTools() { return window.api?.windowToggleDevTools?.(); }

onMounted(async () => {
  // 系统双击标题栏、贴靠和还原也会改变状态，不能只在按钮点击后切换图标。
  unsubscribe = window.api?.onWindowState?.((state) => { maximized.value = state.maximized; });
  const initial = await window.api?.windowIsMaximized?.();
  if (!disposed) maximized.value = !!initial;
});
onBeforeUnmount(() => {
  disposed = true;
  unsubscribe?.();
});
</script>
