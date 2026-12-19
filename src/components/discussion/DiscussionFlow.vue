<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { FLOW_NODE_WIDTH as nodeWidth, addFlowNode, decisionForFlowNode, removeFlowNode, updateFlowNode } from '../../discussion-flow.js';

const props = defineProps({
  flow: { type: Object, required: true },
  question: Object,
  choice: Object,
  decisions: { type: Array, default: () => [] },
  hasDocument: Boolean,
});
const emit = defineEmits(['update', 'show-question', 'open-decision', 'sync', 'edit']);
const canvas = ref(null);
const expanded = ref(false);
const selected = ref(null);
const editing = ref(null);
const draft = ref('');
const zoom = ref(1);
const pan = ref({ x: 0, y: 0 });
const gesture = ref(null);
const heights = ref(new Map());
const nodes = computed(() => props.flow.nodes);
const branches = computed(() => nodes.value.filter(n => n.type === 'branch').length);
const scaleText = computed(() => Math.round(zoom.value * 100) + '%');
const transform = computed(() => 'translate(' + pan.value.x + 'px,' + pan.value.y + 'px) scale(' + zoom.value + ')');
let autoFit = true;
let observer;

// 节点与连线共用画布坐标。移动期间只更新预览，松手时再写入会话。
function decisionState(decision) {
  if (!decision) return null;
  if (decision.conflict) return { key: 'conflict', label: '正文冲突' };
  if (decision.syncStatus === 'stale') return { key: 'stale', label: '待更新' };
  const labels = {
    open: '待决定',
    confirmed: '已确认',
    deferred: '已暂缓',
    excluded: '已排除',
    suggested: 'AI 建议',
  };
  return { key: decision.status, label: labels[decision.status] || '已关联' };
}
function decisionTip(decision) {
  if (!decision) return '';
  const parts = [decision.question];
  if (decision.answer) parts.push(`结论：${decision.answer}`);
  if (decision.affects?.length) parts.push(`影响：${decision.affects.join('、')}`);
  if (decision.conflict) parts.push('正文已修改，点击处理冲突');
  else if (decision.syncStatus === 'stale') parts.push('正文已调整，点击复核');
  return parts.join('\n');
}
const previewAffects = computed(() => props.choice?.affects?.length ? props.choice.affects : (props.question?.affects || []));
const boxes = computed(() => {
  const drag = gesture.value;
  let number = 0;
  return nodes.value.map(node => {
    const pos = drag?.nodeId === node.id ? drag : node;
    const decision = decisionForFlowNode(node, props.decisions);
    const state = decisionState(decision);
    return { ...node, x: pos.x, y: pos.y, h: heights.value.get(node.id) || 56,
      number: node.type === 'branch' ? '↳' : ++number, decision, state };
  });
});
const nodeMap = computed(() => new Map(boxes.value.map(node => [node.id, node])));
const bounds = computed(() => {
  const left = Math.min(...boxes.value.map(n => n.x));
  const top = Math.min(...boxes.value.map(n => n.y));
  const right = Math.max(...boxes.value.map(n => n.x + nodeWidth));
  const bottom = Math.max(...boxes.value.map(n => n.y + n.h));
  return { left, top, width: right - left, height: bottom - top };
});

function measure() {
  if (!canvas.value) return;
  const elements = canvas.value.querySelectorAll('.dc-flow-edit-node');
  heights.value = new Map(Array.from(elements, el => [el.dataset.nodeId, el.offsetHeight]));
  if (autoFit) fitView();
}
function centerView(scale) {
  const el = canvas.value;
  if (!el || !nodes.value.length) return;
  const b = bounds.value;
  zoom.value = scale;
  pan.value = {
    x: (el.clientWidth - b.width * scale) / 2 - b.left * scale,
    y: (el.clientHeight - b.height * scale) / 2 - b.top * scale,
  };
}
function fitView() {
  const el = canvas.value;
  if (!el || !nodes.value.length || !el.clientHeight) return;
  autoFit = true;
  const b = bounds.value;
  centerView(Math.max(.01, Math.min(1, (el.clientWidth - 32) / b.width, (el.clientHeight - 32) / b.height)));
}
function toggleExpanded() {
  cancelGesture();
  expanded.value = !expanded.value;
  autoFit = true;
  nextTick(fitView);
}
function resetView() {
  autoFit = false;
  centerView(1);
}
function zoomBy(delta, event) {
  if (!canvas.value || gesture.value) return;
  const rect = canvas.value.getBoundingClientRect();
  const x = event ? event.clientX - rect.left : rect.width / 2;
  const y = event ? event.clientY - rect.top : rect.height / 2;
  const next = Math.min(2.4, Math.max(Math.min(.25, zoom.value), +(zoom.value + delta).toFixed(2)));
  if (next === zoom.value) return;
  autoFit = false;
  const ratio = next / zoom.value;
  pan.value = { x: x - (x - pan.value.x) * ratio, y: y - (y - pan.value.y) * ratio };
  zoom.value = next;
}
function onWheel(event) {
  if (event.deltaY) zoomBy(event.deltaY < 0 ? .1 : -.1, event);
}

// 用按下时的偏移量计算位移，避免点在卡片边缘时跳到中心。
function start(event, node = null) {
  if (event.button !== 0 || gesture.value || event.target.closest('input,button')) return;
  if (editing.value) saveEdit();
  event.preventDefault();
  selected.value = node?.id ?? null;
  const { x, y } = node || pan.value;
  event.currentTarget.setPointerCapture(event.pointerId);
  gesture.value = { pointer: event.pointerId, nodeId: node?.id,
    startX: event.clientX, startY: event.clientY, originX: x, originY: y, x, y, moved: false };
}
function move(event) {
  const g = gesture.value;
  if (!g || event.pointerId !== g.pointer) return;
  const dx = event.clientX - g.startX, dy = event.clientY - g.startY;
  if (!g.moved && Math.hypot(dx, dy) < 3) return;
  g.moved = true;
  autoFit = false;
  if (g.nodeId) {
    g.x = Math.round(g.originX + dx / zoom.value);
    g.y = Math.round(g.originY + dy / zoom.value);
  } else {
    pan.value = { x: g.originX + dx, y: g.originY + dy };
  }
}
function finish(event) {
  const g = gesture.value;
  if (!g || event.pointerId !== g.pointer) return;
  if (event.type === 'pointerup') move(event);
  if (event.type === 'pointerup' && g.nodeId && g.moved) {
    emit('update', updateFlowNode(props.flow, g.nodeId, { x: g.x, y: g.y }));
  }
  gesture.value = null;
}
function cancelGesture() { gesture.value = null; }
function onEscape(event) {
  if (event.key === 'Escape' && expanded.value && !event.defaultPrevented) toggleExpanded();
}

function beginEdit(node) {
  selected.value = editing.value = node.id;
  draft.value = node.label;
  nextTick(() => {
    const input = canvas.value?.querySelector('input');
    input?.focus({ preventScroll: true });
    input?.select();
  });
}
function saveEdit() {
  const id = editing.value;
  editing.value = null;
  if (id && draft.value.trim() && draft.value.trim() !== nodeMap.value.get(id)?.label)
    emit('update', updateFlowNode(props.flow, id, { label: draft.value }));
}
function addAfter() {
  const afterId = selected.value || nodes.value.findLast(n => n.type !== 'branch')?.id;
  const next = addFlowNode(props.flow, { afterId, label: '新步骤' });
  const added = next.nodes.find(n => !nodeMap.value.has(n.id));
  if (!added) return;
  selected.value = added.id;
  emit('update', next);
  nextTick(() => {
    if (!canvas.value || autoFit) return;
    const x = added.x * zoom.value + pan.value.x, y = added.y * zoom.value + pan.value.y;
    if (x < 0 || y < 0 || x + nodeWidth * zoom.value > canvas.value.clientWidth || y + 56 * zoom.value > canvas.value.clientHeight) {
      pan.value = { x: canvas.value.clientWidth / 2 - (added.x + nodeWidth / 2) * zoom.value,
        y: canvas.value.clientHeight / 2 - (added.y + 28) * zoom.value };
    }
  });
}
function removeSelected() {
  if (!selected.value) return;
  emit('update', removeFlowNode(props.flow, selected.value));
  selected.value = null;
}

function edgePath(edge) {
  const a = nodeMap.value.get(edge.from), b = nodeMap.value.get(edge.to);
  if (!a || !b) return '';
  const ax = a.x + nodeWidth / 2, ay = a.y + a.h / 2;
  const bx = b.x + nodeWidth / 2, by = b.y + b.h / 2;
  if (Math.abs(bx - ax) >= nodeWidth && (edge.type === 'exception' || Math.abs(by - ay) < (a.h + b.h) / 2)) {
    const sign = Math.sign(bx - ax), mid = (ax + bx) / 2;
    return ['M', ax + sign * nodeWidth / 2, ay, 'C', mid, ay, mid, by, bx - sign * nodeWidth / 2, by].join(' ');
  }
  const sign = by >= ay ? 1 : -1;
  const y1 = ay + sign * a.h / 2, y2 = by - sign * b.h / 2, mid = (y1 + y2) / 2;
  return ['M', ax, y1, 'C', ax, mid, bx, mid, bx, y2].join(' ');
}

watch(canvas, (el, old) => {
  if (old) observer?.unobserve(old);
  if (el) { autoFit = true; observer?.observe(el); measure(); }
}, { flush: 'post' });
watch(nodes, current => {
  const id = gesture.value?.nodeId;
  if (id && !current.some(n => n.id === id)) cancelGesture();
  measure();
}, { flush: 'post' });
watch(() => props.decisions.map(d => `${d.key}:${d.status}:${d.syncStatus}:${d.conflict ? 1 : 0}:${d.anchor}`).join('|'), () => {
  nextTick(measure);
});
onMounted(() => {
  observer = new ResizeObserver(measure);
  if (canvas.value) observer.observe(canvas.value);
  measure();
  window.addEventListener('blur', cancelGesture);
  window.addEventListener('keydown', onEscape);
});
onBeforeUnmount(() => {
  observer.disconnect();
  window.removeEventListener('blur', cancelGesture);
  window.removeEventListener('keydown', onEscape);
});
</script>

<template>
  <section class="dc-flow" :class="{ expanded }" data-testid="discussion-flow" aria-label="核心业务流程">
    <div class="dc-flow-toolbar">
      <div class="dc-flow-count">{{ nodes.length }} 个节点 · {{ branches }} 个分支
        <span v-if="flow.stale" class="dc-flow-stale">文档已变更</span>
        <button v-if="flow.stale && hasDocument" type="button" class="dc-tool dc-flow-sync" data-testid="flow-sync" @click="emit('sync')">同步文档流程</button>
      </div>
      <div class="dc-flow-tools">
        <button v-if="nodes.length || expanded" type="button" class="dc-tool" data-testid="flow-expand"
                :aria-expanded="expanded" @click="toggleExpanded">
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path :d="expanded ? 'M3 8h5V3m9 9h-5v5M3 17l5-5m4-4 5-5' : 'M3 8V3h5m9 9v5h-5M3 3l5 5m4 4 5 5'"/>
          </svg>{{ expanded ? '收起画布' : '展开画布' }}
        </button>
        <button type="button" class="dc-tool" data-testid="flow-add" @click="addAfter">＋ 添加节点</button>
        <button type="button" class="dc-tool" data-testid="flow-remove" :disabled="!selected" @click="removeSelected">删除节点</button>
      </div>
    </div>
    <div v-if="nodes.length" ref="canvas" class="dc-flow-canvas" :class="{ panning: gesture?.moved }"
         :style="{ backgroundPosition: pan.x + 'px ' + pan.y + 'px' }"
         @pointerdown="start($event)" @pointermove="move" @pointerup="finish"
         @pointercancel="finish" @lostpointercapture="finish" @wheel.prevent="onWheel"
         @dblclick.self="fitView">
      <div class="dc-flow-stage" :style="{ transform, '--node-w': nodeWidth + 'px' }">
        <svg class="dc-flow-edges" aria-hidden="true">
          <defs>
            <marker id="flow-arrow" markerWidth="7" markerHeight="7" refX="7" refY="3.5" orient="auto">
              <path d="M0 0 7 3.5 0 7Z" />
            </marker>
            <marker id="flow-branch-arrow" markerWidth="7" markerHeight="7" refX="7" refY="3.5" orient="auto">
              <path d="M0 0 7 3.5 0 7Z" />
            </marker>
          </defs>
          <path v-for="edge in flow.edges" :key="edge.id" :d="edgePath(edge)" :class="'is-' + edge.type"
                :marker-end="edge.type === 'exception' ? 'url(#flow-branch-arrow)' : 'url(#flow-arrow)'" />
        </svg>
        <article v-for="node in boxes" :key="node.id" :data-node-id="node.id" :title="node.label"
                 class="dc-flow-edit-node" :class="[{ selected: selected === node.id }, 'is-' + node.type, node.state ? 'has-' + node.state.key : '']"
                 :style="{ transform: 'translate(' + node.x + 'px,' + node.y + 'px)' }"
                 @pointerdown.stop="start($event, node)" @dblclick.stop="beginEdit(node)">
          <span class="dc-step-no">{{ node.number }}</span>
          <input v-if="editing === node.id" v-model="draft" maxlength="120" data-testid="flow-node-input" aria-label="节点名称"
                 @keydown.enter="!$event.isComposing && saveEdit()" @keydown.esc.stop="editing = null"
                 @blur="saveEdit" @dblclick.stop />
          <strong v-else>{{ node.label }}</strong>
          <button v-if="selected === node.id && editing !== node.id" type="button" class="dc-flow-edit-button"
                  title="编辑节点" @dblclick.stop @click.stop="beginEdit(node)">✎</button>
          <small v-if="node.condition" :title="node.condition">{{ node.condition }}</small>
          <button v-if="node.state" type="button" class="dc-flow-badge" :class="'is-' + node.state.key"
                  :title="decisionTip(node.decision)" @dblclick.stop @click.stop="emit('open-decision', node.decision)">
            {{ node.state.label }}
          </button>
        </article>
      </div>
    </div>
    <div v-else class="dc-flow-help">
      <h3>文档里还没有可绘制的流程</h3>
      <p>先在「核心流程」章节列出至少两个步骤，或直接添加第一个节点。</p>
      <button type="button" class="btn-secondary" @click="addAfter">添加第一个节点</button>
      <button type="button" class="btn-secondary" @click="emit('edit')">编辑需求文档</button>
    </div>
    <div v-if="nodes.length" class="dc-flow-controls" role="group" aria-label="画布视图">
      <span class="dc-flow-hint">拖动空白平移 · 滚轮缩放{{ expanded ? ' · Esc 收起' : '' }}</span>
      <button type="button" class="dc-tool" data-testid="flow-zoom-out" aria-label="缩小" :disabled="zoom <= .25" @click="zoomBy(-.1)">−</button>
      <button type="button" class="dc-tool dc-flow-zoom" data-testid="flow-reset-view" title="重置视图至 100%" @click="resetView">{{ scaleText }}</button>
      <button type="button" class="dc-tool" data-testid="flow-zoom-in" aria-label="放大" :disabled="zoom >= 2.4" @click="zoomBy(.1)">＋</button>
      <button type="button" class="dc-tool" data-testid="flow-fit" title="适应画布（双击空白处）" @click="fitView">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7V3h4m6 0h4v4m0 6v4h-4M7 17H3v-4"/></svg>适应画布
      </button>
    </div>
    <button v-if="question && !expanded" type="button" class="dc-flow-decision" data-testid="flow-question" @click="emit('show-question')">
      <span class="dc-kicker">{{ choice ? '方案预览 · 尚未提交' : '待决定' }}
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 10H4m5-5-5 5 5 5"/></svg>
      </span>
      <strong>{{ question.question }}</strong>
      <span>{{ choice ? [choice.label, choice.desc].filter(Boolean).join(' · ') : question.why }}</span>
      <span v-if="previewAffects.length" class="dc-flow-preview-affects">影响：{{ previewAffects.join('、') }}</span>
    </button>
  </section>
</template>
