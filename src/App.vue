<template>
  <div class="app-shell">
    <TitleBar />
    <Sidebar />
    <div class="main-stack" :class="{ 'terminal-open': S.terminalOpen }">
      <DetailPanel />
      <AgentTerminal />
    </div>
  </div>
  <ConfigModal />
  <ToastStack />
</template>

<script setup>
import { onMounted } from 'vue';
import TitleBar from './components/TitleBar.vue';
import Sidebar from './components/Sidebar.vue';
import DetailPanel from './components/DetailPanel.vue';
import AgentTerminal from './components/AgentTerminal.vue';
import ConfigModal from './components/ConfigModal.vue';
import ToastStack from './components/ToastStack.vue';
import { S, initApp } from './store.js';

onMounted(() => initApp());
</script>
