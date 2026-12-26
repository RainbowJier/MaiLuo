<template>
  <div class="app-shell">
    <Sidebar />
    <SchedulePanel v-if="S.scheduleOpen" :key="S.config.root" :root="S.config.root" />
    <div v-show="!S.scheduleOpen" class="main-stack" :class="{ 'terminal-open': S.terminalOpen && hasDrawer }"
         :style="{ '--terminal-h': (S.terminalOpen ? S.terminalHeight : 0) + 'px' }">
      <DetailPanel />
      <AgentTerminal v-if="hasDrawer" />
    </div>
  </div>
  <ConfigModal />
  <ToastStack />
</template>

<script setup>
import { computed, onMounted } from 'vue';
import SchedulePanel from './components/schedule/SchedulePanel.vue';
import Sidebar from './components/Sidebar.vue';
import DetailPanel from './components/DetailPanel.vue';
import AgentTerminal from './components/AgentTerminal.vue';
import ConfigModal from './components/ConfigModal.vue';
import ToastStack from './components/ToastStack.vue';
import { S, activeSession, initApp } from './store.js';

const hasDrawer = computed(() => S.activeId != null && !activeSession()?.freeChat);

onMounted(() => initApp());
</script>
