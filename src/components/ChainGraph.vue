<template>
  <div ref="area" class="graph-container">
    <UnifiedGraphCanvas
      ref="canvas"
      :key="canvasKey"
      :nodes="graph.nodes"
      :links="graph.links"
      :lanes="graph.lanes"
      :height="graphHeight"
      :saved-layout="savedLayout"
      node-key="name"
      @dirty="onDirty"
    />
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import {
  S,
  currentBizFlow,
  currentFunctions,
  currentTasks,
  loadLayout,
  saveLayout as persistLayout,
  clearLayout,
} from '../store.js';
import { buildAllGraph, buildBizFlowGraph, buildFnGraph } from '../chain.js';
import { buildTaskDagGraph } from '../graph-layout.js';
import UnifiedGraphCanvas from './graph/UnifiedGraphCanvas.vue';

const props = defineProps({
  mode: { type: String, default: 'apiFlow' }
});

const area = ref(null);
const canvas = ref(null);
const availW = ref(900);
const savedLayout = ref(null);
const resetNonce = ref(0);
let ro = null;

function syncLayoutState() {
  const saved = loadLayout();
  savedLayout.value = saved ? { ...saved } : null;
  S.layoutDirty = false;
  S.layoutHasSaved = !!saved;
}

watch(
  () => [props.mode, S.currentFn, S.dataRev, S.activeId],
  () => syncLayoutState(),
  { immediate: true }
);

const graph = computed(() => {
  const w = availW.value || 900;
  if (props.mode === 'bizFlow') {
    const g = buildBizFlowGraph(currentBizFlow(), w);
    return { nodes: g.nodes || [], links: g.links || [], lanes: [], height: 360 };
  }
  if (props.mode === 'tasks') {
    const g = buildTaskDagGraph(currentTasks(), w);
    return { nodes: g.nodes || [], links: g.links || [], lanes: g.lanes || [], height: Math.max(360, g.height || 360) };
  }
  const fns = currentFunctions();
  if (!fns.length) return { nodes: [], links: [], lanes: [], height: 320 };
  if (S.currentFn === 'all') {
    const g = buildAllGraph(fns, w);
    return { nodes: g.nodes || [], links: g.links || [], lanes: [], height: Math.max(320, 70 + fns.length * 120) };
  }
  const fn = fns.find(f => f.id === S.currentFn) || fns[0];
  const g = fn ? buildFnGraph(fn) : { nodes: [], links: [] };
  return { nodes: g.nodes || [], links: g.links || [], lanes: [], height: 320 };
});

const graphHeight = computed(() => graph.value.height);
const canvasKey = computed(() => `${props.mode}|${S.currentFn}|${S.dataRev}|${resetNonce.value}`);

function onDirty() {
  S.layoutDirty = true;
}

function saveLayout() {
  const map = canvas.value?.getPositions?.();
  if (!map || !Object.keys(map).length) return;
  persistLayout(map);
  savedLayout.value = { ...map };
  S.layoutDirty = false;
  S.layoutHasSaved = true;
}

function resetLayout() {
  clearLayout();
  savedLayout.value = null;
  S.layoutDirty = false;
  S.layoutHasSaved = false;
  resetNonce.value += 1;
}

defineExpose({ saveLayout, resetLayout });

onMounted(() => {
  if (area.value?.clientWidth) availW.value = area.value.clientWidth;
  if (typeof window !== 'undefined' && window.ResizeObserver && area.value) {
    ro = new ResizeObserver(() => {
      if (S.layoutDirty || S.layoutHasSaved) return;
      const w = area.value?.clientWidth;
      if (w && Math.abs(w - availW.value) > 24) availW.value = w;
    });
    ro.observe(area.value);
  }
});

onBeforeUnmount(() => {
  ro?.disconnect();
});
</script>
