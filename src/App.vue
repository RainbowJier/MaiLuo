<template>
  <div class="app-shell">
    <Sidebar />
    <SchedulePanel v-if="S.scheduleOpen" class="canvas-frame" :key="S.config.root" :root="S.config.root" />
    <ServerPanel v-show="S.serverOpen" class="canvas-frame" :active="S.serverOpen" @close="S.serverOpen = false" />
    <div v-show="!S.scheduleOpen && !S.serverOpen" class="main-stack canvas-frame" :class="{ 'terminal-open': S.terminalOpen && hasDrawer }"
         :style="{ '--terminal-target': `min(${S.terminalHeight}px, max(160px, min(75vh, calc(100vh - 200px))))`, '--terminal-h': S.terminalOpen ? 'var(--terminal-target)' : '0px' }">
      <DetailPanel />
      <AgentTerminal v-if="hasDrawer" />
    </div>
  </div>
  <ConfigModal />
  <ConfirmDialog />
  <CommandPalette />
  <ToastStack />
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted } from 'vue';
import SchedulePanel from './components/schedule/SchedulePanel.vue';
import ServerPanel from './components/ServerPanel.vue';
import Sidebar from './components/Sidebar.vue';
import DetailPanel from './components/DetailPanel.vue';
import AgentTerminal from './components/AgentTerminal.vue';
import ConfigModal from './components/ConfigModal.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';
import CommandPalette from './components/CommandPalette.vue';
import ToastStack from './components/ToastStack.vue';
import { S, activeSession, initApp } from './store.js';

const hasDrawer = computed(() => S.activeId != null && !activeSession()?.freeChat);

function onGlobalShortcut(ev) {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
  if (ev.key === '\\') {
    ev.preventDefault();
    S.sidebarOpen = !S.sidebarOpen;
  } else if (ev.key === '`' && !S.scheduleOpen && !S.serverOpen && hasDrawer.value) {
    ev.preventDefault();
    S.terminalOpen = !S.terminalOpen;
  }
}

onMounted(() => {
  initApp();
  window.addEventListener('keydown', onGlobalShortcut);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalShortcut);
});
</script>
