<template>
  <header class="title-bar" aria-label="MaiLuo">
    <div class="logo">
      <svg viewBox="0 0 24 24" fill="none" stroke="var(--brand)" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
        <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/>
      </svg>
      <span class="logo-name serif">MaiLuo</span>
    </div>
    <div class="title-bar-right">
      <button type="button" class="title-bar-dev" aria-label="开发者工具" title="开发者工具（F12）" @click="toggleDevTools">
        <svg viewBox="0 0 14 14" aria-hidden="true"><path d="m3 3.5 3.5 3.5L3 10.5M7.5 10.5H11"/></svg>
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
