<script setup>
/**
 * 统一交互式 SVG 图画布（零外部图表依赖，自动适配浅色/暗色主题令牌）。
 *
 * 支持两种节点形态：
 * 1. 卡片节点（具备 w/h，来自 graph-layout.js 如任务 DAG / 泳道图）
 * 2. 圆形链路节点（具备 symbolSize，兼容 chain.js 的 apiFlow / bizFlow 图数据）
 *
 * 交互：
 * - 画布空白处拖拽平移、滚轮以鼠标为中心缩放、右上角缩放与适应工具条、双击空白适应画布
 * - 拖拽单个节点调整位置，触发 `dirty` 事件，并通过 `getPositions()` 供外部持久化
 * - 悬停节点高亮关联边与邻接节点，浮层提示严格以纯文本行渲染（绝不使用 v-html）
 */
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { routeEdgePath } from '../../graph-layout.js';

let instanceSeq = 0;

const props = defineProps({
  nodes: { type: Array, default: () => [] },
  links: { type: Array, default: () => [] },
  height: { type: [Number, String], default: 360 },
  savedLayout: { type: Object, default: null },
  nodeKey: { type: String, default: 'name' },
  lanes: { type: Array, default: () => [] },
});

const emit = defineEmits(['select', 'dirty']);

const uid = `ugc_${++instanceSeq}`;
const viewportRef = ref(null);
const size = reactive({ W: 900, H: 360 });
const zoom = ref(1);
const pan = ref({ x: 0, y: 0 });
const positions = ref({});
const hoverNodeKey = ref(null);
const hoverEdgeIdx = ref(null);
const selectedKey = ref(null);
const tooltip = reactive({ show: false, x: 0, y: 0, title: '', lines: [] });
const dragMode = ref(''); // '' | 'pan' | 'move'

let ro = null;
let drag = null;
let suppressClick = false;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round1 = v => Math.round(Number(v || 0) * 10) / 10;

const containerHeight = computed(() => (
  typeof props.height === 'number' ? `${props.height}px` : String(props.height || '360px')
));

function keyOf(node, fallback = 0) {
  const k = node?.[props.nodeKey] ?? node?.name ?? node?.id;
  return k != null && String(k) !== '' ? String(k) : `node_${fallback}`;
}

function srcKeyOf(link) {
  const v = link?.source ?? link?.from;
  return v != null ? String(v) : '';
}

function dstKeyOf(link) {
  const v = link?.target ?? link?.to;
  return v != null ? String(v) : '';
}

/**
 * 将历史遗留的转义文本安全解码为纯文本行（绝不注入 HTML；Vue `{{ line }}` 只写文本节点）。
 * 注意 `&amp;` 必须最后解码，防止双重转义还原出真实标签。
 */
function decodeSafeText(raw) {
  return String(raw ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function toPlainLines(raw) {
  if (Array.isArray(raw)) {
    return raw.flatMap(item => toPlainLines(item));
  }
  return String(raw ?? '')
    .split(/<br\s*\/?>|\r?\n/gi)
    .map(line => decodeSafeText(line).trim())
    .filter(Boolean);
}

/** 将 chain.js 里的亮色硬编码色值映射为随明暗主题自适应的 CSS 变量 */
function adaptLabelColor(color) {
  if (!color) return 'var(--text-primary)';
  const c = String(color).toUpperCase();
  if (c === '#1F1E1D' || c === '#000000' || c === '#000') return 'var(--text-primary)';
  if (c === '#83827D' || c === '#85837D') return 'var(--text-secondary)';
  if (c === '#C15F3C') return 'var(--accent-dark)';
  if (c === '#B54A35') return 'var(--red)';
  return color;
}

function adaptFillColor(color) {
  if (!color) return 'var(--accent)';
  const c = String(color).toUpperCase();
  if (c === '#FFFFFF' || c === '#FFF') return 'var(--bg-card)';
  return color;
}

function initPositions() {
  const next = {};
  const saved = props.savedLayout && typeof props.savedLayout === 'object' ? props.savedLayout : null;
  (props.nodes || []).forEach((n, idx) => {
    const k = keyOf(n, idx);
    const s = saved?.[k];
    if (s && Number.isFinite(s.x) && Number.isFinite(s.y)) {
      next[k] = { x: s.x, y: s.y };
    } else {
      next[k] = { x: Number(n?.x) || 0, y: Number(n?.y) || 0 };
    }
  });
  positions.value = next;
}

watch(
  () => [props.nodes, props.savedLayout, props.nodeKey],
  () => {
    initPositions();
    nextTick(() => requestAnimationFrame(() => { measure(); fit(); }));
  },
  { immediate: true, deep: false }
);

const renderedNodes = computed(() => (props.nodes || []).map((raw, idx) => {
  const k = keyOf(raw, idx);
  const pos = positions.value[k] || { x: Number(raw?.x) || 0, y: Number(raw?.y) || 0 };
  const isCard = Number.isFinite(raw?.w) && raw.w > 0 && Number.isFinite(raw?.h) && raw.h > 0;
  const r = isCard ? 0 : Math.max(14, (Number(raw?.symbolSize) || 40) / 2);
  const labelText = raw?.label && typeof raw.label === 'object'
    ? String(raw.label.formatter ?? raw.short ?? raw.name ?? k)
    : String(raw?.short ?? raw?.label ?? raw?.name ?? k);
  const labelLines = labelText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const labelPos = raw?.label?.position === 'top' ? 'top' : 'bottom';
  const fill = adaptFillColor(raw?.itemStyle?.color || raw?.color);
  const stroke = raw?.itemStyle?.borderColor || (raw?.isCritical ? 'var(--accent)' : 'var(--bg-card)');
  const strokeWidth = Number(raw?.itemStyle?.borderWidth) || (fill === 'var(--bg-card)' ? 2.5 : 2);
  const labelColor = adaptLabelColor(raw?.label?.color);
  const fontSize = Number(raw?.label?.fontSize) || 11;

  return {
    key: k,
    raw,
    x: pos.x,
    y: pos.y,
    isCard,
    w: isCard ? raw.w : r * 2,
    h: isCard ? raw.h : r * 2,
    r,
    fill,
    stroke,
    strokeWidth,
    labelLines: labelLines.length ? labelLines : [k],
    labelPos,
    labelColor,
    fontSize,
    title: labelText.replace(/\r?\n+/g, ' '),
    subtitle: String(raw?.subtitle || ''),
    badge: String(raw?.badge || ''),
    isCritical: !!raw?.isCritical,
    accent: raw?.accent || (raw?.isCritical ? 'var(--accent)' : 'var(--blue)'),
  };
}));

const nodeMap = computed(() => {
  const map = new Map();
  for (const n of renderedNodes.value) map.set(n.key, n);
  return map;
});

function classifyLink(link) {
  const color = String(link?.lineStyle?.color || '').toUpperCase();
  const curve = Number(link?.lineStyle?.curveness || 0);
  if (link?.isLoop === true || link?.kind === 'loop' || curve >= 0.3) return 'loop';
  if (link?.kind === 'err' || color === '#C96A54' || color === '#B54A35') return 'err';
  if (link?.isCritical === true || link?.kind === 'critical') return 'critical';
  if (link?.kind === 'branch' || link?.lineStyle?.type === 'dashed' || color === '#B08034') return 'branch';
  return 'normal';
}

function linkLabelOf(link) {
  if (link?.label && typeof link.label === 'object' && link.label.show === false) return '';
  if (link?.value != null && String(link.value).trim()) return String(link.value).trim();
  if (typeof link?.label === 'string' && link.label.trim()) return link.label.trim();
  return '';
}

function routeCircleEdge(src, dst, kind, curveness = 0.08) {
  const same = src.key === dst.key;
  if (same) {
    const r = src.r;
    const p0 = { x: round1(src.x + r * 0.5), y: round1(src.y - r) };
    const p3 = { x: round1(src.x - r * 0.5), y: round1(src.y - r) };
    const p1 = { x: round1(src.x + r * 1.9), y: round1(src.y - r - 52) };
    const p2 = { x: round1(src.x - r * 1.9), y: round1(src.y - r - 52) };
    return {
      d: `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${p3.x} ${p3.y}`,
      labelX: round1((p0.x + 3 * p1.x + 3 * p2.x + p3.x) / 8),
      labelY: round1((p0.y + 3 * p1.y + 3 * p2.y + p3.y) / 8),
    };
  }
  if (kind === 'loop' || dst.x < src.x - 16) {
    const sx = round1(src.x);
    const sy = round1(src.y + src.r + 2);
    const tx = round1(dst.x);
    const ty = round1(dst.y + dst.r + 5);
    const arch = Math.min(132, Math.max(54, 48 + Math.abs(tx - sx) * 0.16));
    const baseY = Math.max(sy, ty) + arch;
    const p0 = { x: sx, y: sy };
    const p1 = { x: sx, y: round1(baseY) };
    const p2 = { x: tx, y: round1(baseY) };
    const p3 = { x: tx, y: ty };
    return {
      d: `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${p3.x} ${p3.y}`,
      labelX: round1((p0.x + 3 * p1.x + 3 * p2.x + p3.x) / 8),
      labelY: round1((p0.y + 3 * p1.y + 3 * p2.y + p3.y) / 8),
    };
  }
  const dx = dst.x - src.x;
  const dy = dst.y - src.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  const sx = round1(src.x + ux * (src.r + 2));
  const sy = round1(src.y + uy * (src.r + 2));
  const tx = round1(dst.x - ux * (dst.r + 6));
  const ty = round1(dst.y - uy * (dst.r + 6));
  const bend = clamp(Number(curveness) || 0.08, 0, 0.35) * Math.min(dist, 240);
  const mx = (sx + tx) / 2 - uy * bend;
  const my = (sy + ty) / 2 + ux * bend;
  return {
    d: `M ${sx} ${sy} Q ${round1(mx)} ${round1(my)} ${tx} ${ty}`,
    labelX: round1((sx + 2 * mx + tx) / 4),
    labelY: round1((sy + 2 * my + ty) / 4),
  };
}

const renderedEdges = computed(() => {
  const byKey = nodeMap.value;
  return (props.links || []).map((raw, idx) => {
    const sKey = srcKeyOf(raw);
    const tKey = dstKeyOf(raw);
    const src = byKey.get(sKey);
    const dst = byKey.get(tKey);
    if (!src || !dst) return null;
    const kind = classifyLink(raw);
    const isLoop = kind === 'loop';
    let geom;
    if (src.isCard && dst.isCard) {
      geom = routeEdgePath(
        { id: sKey, x: src.x, y: src.y, w: src.w, h: src.h },
        { id: tKey, x: dst.x, y: dst.y, w: dst.w, h: dst.h },
        isLoop,
        { archOffset: raw.archOffset || 0 }
      );
    } else {
      geom = routeCircleEdge(src, dst, kind, raw?.lineStyle?.curveness ?? 0.08);
    }
    const label = linkLabelOf(raw);
    return {
      idx,
      key: `${sKey}->${tKey}:${idx}`,
      raw,
      source: sKey,
      target: tKey,
      kind,
      dashed: isLoop || kind === 'branch' || kind === 'err' || raw?.lineStyle?.type === 'dashed',
      d: geom.d,
      label,
      labelX: geom.labelX,
      labelY: geom.labelY,
      labelW: Math.max(36, Math.min(140, label.length * 9 + 16)),
    };
  }).filter(Boolean);
});

const neighborSet = computed(() => {
  const focus = hoverNodeKey.value;
  if (!focus) return null;
  const set = new Set([focus]);
  for (const e of renderedEdges.value) {
    if (e.source === focus) set.add(e.target);
    if (e.target === focus) set.add(e.source);
  }
  return set;
});

function isNodeDim(k) {
  return !!(neighborSet.value && !neighborSet.value.has(k));
}

function isEdgeHi(e) {
  if (hoverEdgeIdx.value === e.idx) return true;
  const focus = hoverNodeKey.value;
  return !!(focus && (e.source === focus || e.target === focus));
}

function isEdgeDim(e) {
  if (hoverEdgeIdx.value != null) return hoverEdgeIdx.value !== e.idx;
  const focus = hoverNodeKey.value;
  return !!(focus && e.source !== focus && e.target !== focus);
}

function markerForEdge(e) {
  if (isEdgeHi(e)) return `url(#${uid}-arrow-hi)`;
  return `url(#${uid}-arrow-${e.kind})`;
}

const transform = computed(() => `translate(${pan.value.x} ${pan.value.y}) scale(${zoom.value})`);
const zoomLabel = computed(() => `${Math.round(zoom.value * 100)}%`);

/* ---------- 缩放 / 平移 / 适应画布 ---------- */
function measure() {
  if (!viewportRef.value) return;
  const w = viewportRef.value.clientWidth;
  const h = viewportRef.value.clientHeight;
  if (w > 0) size.W = w;
  if (h > 0) size.H = h;
}

function zoomAt(delta, cx, cy) {
  const z0 = zoom.value;
  const z = +clamp(z0 + delta, 0.3, 2.5).toFixed(2);
  if (z === z0) return;
  const px = cx ?? size.W / 2;
  const py = cy ?? size.H / 2;
  pan.value = {
    x: px - ((px - pan.value.x) / z0) * z,
    y: py - ((py - pan.value.y) / z0) * z,
  };
  zoom.value = z;
}

function zoomBy(delta) {
  zoomAt(delta);
}

function fit() {
  const list = renderedNodes.value;
  if (!list.length) {
    zoom.value = 1;
    pan.value = { x: 0, y: 0 };
    return;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of list) {
    if (n.isCard) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + n.h);
    } else {
      minX = Math.min(minX, n.x - n.r - 48);
      maxX = Math.max(maxX, n.x + n.r + 48);
      minY = Math.min(minY, n.y - n.r - (n.labelPos === 'top' ? 32 : 12));
      maxY = Math.max(maxY, n.y + n.r + (n.labelPos === 'bottom' ? 36 : 16));
    }
  }
  for (const lane of props.lanes || []) {
    minY = Math.min(minY, lane.y);
    maxY = Math.max(maxY, lane.y + lane.height);
  }
  const W = viewportRef.value?.clientWidth || size.W || 900;
  const H = viewportRef.value?.clientHeight || size.H || 360;
  const pad = 36;
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const z = +clamp(Math.min(Math.max(1, W - pad * 2) / spanX, Math.max(1, H - pad * 2) / spanY), 0.35, 1.25).toFixed(2);
  zoom.value = z;
  pan.value = {
    x: round1((W - spanX * z) / 2 - minX * z),
    y: round1((H - spanY * z) / 2 - minY * z),
  };
}

function resetView() {
  fit();
}

/* ---------- 安全纯文本浮层提示 ---------- */
function placeTooltip(ev) {
  const rect = viewportRef.value?.getBoundingClientRect();
  if (!rect) return;
  const relX = ev.clientX - rect.left;
  const relY = ev.clientY - rect.top;
  tooltip.x = clamp(relX + 14, 10, Math.max(10, rect.width - 260));
  tooltip.y = clamp(relY + 14, 10, Math.max(10, rect.height - 110));
}

function showNodeTip(n, ev) {
  hoverNodeKey.value = n.key;
  hoverEdgeIdx.value = null;
  const lines = [];
  if (n.raw?.tip) lines.push(...toPlainLines(n.raw.tip));
  else {
    if (n.raw?.actor) lines.push(`角色：${decodeSafeText(n.raw.actor)}`);
    if (n.raw?.desc) lines.push(...toPlainLines(n.raw.desc));
    if (Array.isArray(n.raw?.files) && n.raw.files.length) {
      lines.push(`文件：${n.raw.files.join(', ')}`);
    }
  }
  tooltip.title = decodeSafeText(n.raw?.name || n.title || n.key);
  tooltip.lines = lines;
  tooltip.show = true;
  placeTooltip(ev);
}

function showEdgeTip(e, ev) {
  hoverEdgeIdx.value = e.idx;
  const srcName = nodeMap.value.get(e.source)?.title || e.source;
  const dstName = nodeMap.value.get(e.target)?.title || e.target;
  tooltip.title = `${decodeSafeText(srcName)} → ${decodeSafeText(dstName)}`;
  tooltip.lines = e.label ? [decodeSafeText(e.label)] : [];
  tooltip.show = true;
  placeTooltip(ev);
}

function hideTip() {
  hoverNodeKey.value = null;
  hoverEdgeIdx.value = null;
  tooltip.show = false;
}

/* ---------- 拖拽节点 / 平移画布 / 滚轮缩放 ---------- */
function onViewportMouseDown(ev) {
  if (ev.button !== 0) return;
  const nodeEl = ev.target.closest?.('[data-node-key]');
  if (nodeEl) {
    const k = nodeEl.getAttribute('data-node-key');
    const cur = positions.value[k];
    if (!cur) return;
    ev.stopPropagation();
    drag = { kind: 'move', key: k, sx: ev.clientX, sy: ev.clientY, x0: cur.x, y0: cur.y, moved: false };
    return;
  }
  drag = { kind: 'pan', sx: ev.clientX, sy: ev.clientY, ox: pan.value.x, oy: pan.value.y, moved: false };
  dragMode.value = 'pan';
}

function onWindowMouseMove(ev) {
  if (!drag) return;
  if (drag.kind === 'move') {
    const dx = (ev.clientX - drag.sx) / zoom.value;
    const dy = (ev.clientY - drag.sy) / zoom.value;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    if (!drag.moved) {
      drag.moved = true;
      dragMode.value = 'move';
      tooltip.show = false;
    }
    positions.value = {
      ...positions.value,
      [drag.key]: { x: round1(drag.x0 + dx), y: round1(drag.y0 + dy) },
    };
  } else if (drag.kind === 'pan') {
    const dx = ev.clientX - drag.sx;
    const dy = ev.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) >= 3) drag.moved = true;
    pan.value = { x: round1(drag.ox + dx), y: round1(drag.oy + dy) };
  }
}

function onWindowMouseUp() {
  if (!drag) return;
  const finished = drag;
  drag = null;
  dragMode.value = '';
  if (finished.moved) {
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    if (finished.kind === 'move') {
      emit('dirty', getPositions());
    }
  }
}

function onWheel(ev) {
  ev.preventDefault();
  const rect = viewportRef.value?.getBoundingClientRect();
  const cx = rect ? ev.clientX - rect.left : size.W / 2;
  const cy = rect ? ev.clientY - rect.top : size.H / 2;
  const dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY;
  const step = clamp(Math.abs(dy) / 1000, 0.04, 0.16);
  zoomAt(dy < 0 ? step : -step, cx, cy);
}

function onNodeClick(n) {
  if (suppressClick) return;
  selectedKey.value = n.key;
  emit('select', n.raw, n.key);
}

function onViewportDblClick(ev) {
  if (!ev.target.closest?.('[data-node-key]')) fit();
}

function getPositions() {
  const out = {};
  for (const [k, p] of Object.entries(positions.value)) {
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      out[k] = { x: round1(p.x), y: round1(p.y) };
    }
  }
  return out;
}

onMounted(() => {
  measure();
  requestAnimationFrame(() => { measure(); fit(); });
  if (typeof window !== 'undefined' && window.ResizeObserver && viewportRef.value) {
    ro = new ResizeObserver(() => requestAnimationFrame(measure));
    ro.observe(viewportRef.value);
  }
  viewportRef.value?.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('mousemove', onWindowMouseMove);
  window.addEventListener('mouseup', onWindowMouseUp);
  window.addEventListener('blur', onWindowMouseUp);
});

onBeforeUnmount(() => {
  ro?.disconnect();
  viewportRef.value?.removeEventListener('wheel', onWheel);
  window.removeEventListener('mousemove', onWindowMouseMove);
  window.removeEventListener('mouseup', onWindowMouseUp);
  window.removeEventListener('blur', onWindowMouseUp);
});

defineExpose({ getPositions, fit, zoomBy, resetView });
</script>

<template>
  <div class="ugc-root" :style="{ height: containerHeight }">
    <div class="ugc-toolbar" role="toolbar" aria-label="画布缩放控制">
      <button type="button" class="ugc-btn" title="缩小" aria-label="缩小" @click="zoomBy(-0.15)">−</button>
      <span class="ugc-zoom">{{ zoomLabel }}</span>
      <button type="button" class="ugc-btn" title="放大" aria-label="放大" @click="zoomBy(0.15)">+</button>
      <button type="button" class="ugc-btn ugc-btn-fit" title="适应画布" @click="fit">适应</button>
    </div>

    <div
      ref="viewportRef"
      class="ugc-viewport"
      :class="{ panning: dragMode === 'pan', moving: dragMode === 'move' }"
      @mousedown="onViewportMouseDown"
      @dblclick="onViewportDblClick"
      @mouseleave="hideTip"
    >
      <div v-if="!renderedNodes.length" class="ugc-empty">暂无图数据</div>

      <svg
        v-else
        class="ugc-svg"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-label="流程与链路图"
        :viewBox="`0 0 ${size.W} ${size.H}`"
      >
        <defs>
          <marker :id="`${uid}-arrow-normal`" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" class="ugc-marker-normal" />
          </marker>
          <marker :id="`${uid}-arrow-branch`" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" class="ugc-marker-branch" />
          </marker>
          <marker :id="`${uid}-arrow-loop`" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" class="ugc-marker-loop" />
          </marker>
          <marker :id="`${uid}-arrow-err`" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" class="ugc-marker-err" />
          </marker>
          <marker :id="`${uid}-arrow-critical`" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" class="ugc-marker-critical" />
          </marker>
          <marker :id="`${uid}-arrow-hi`" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" class="ugc-marker-hi" />
          </marker>
        </defs>

        <g :transform="transform">
          <!-- 泳道背景带（仅当传入 lanes 时渲染） -->
          <g v-for="(lane, li) in lanes" :key="`${lane.actor}_${li}`" class="ugc-lane">
            <rect
              class="ugc-lane-bg"
              :class="{ alt: li % 2 === 1 }"
              x="0"
              :y="lane.y"
              :width="Math.max(size.W, 1400)"
              :height="lane.height"
              rx="8"
            />
            <text class="ugc-lane-label" x="14" :y="lane.y + lane.height / 2 + 4">{{ lane.actor }}</text>
          </g>

          <!-- 连线层 -->
          <g
            v-for="e in renderedEdges"
            :key="e.key"
            class="ugc-edge"
            :class="[e.kind, { dashed: e.dashed, hi: isEdgeHi(e), dim: isEdgeDim(e) }]"
            @mouseenter="showEdgeTip(e, $event)"
            @mousemove="placeTooltip($event)"
            @mouseleave="hideTip"
          >
            <path class="ugc-edge-path" :d="e.d" :marker-end="markerForEdge(e)" />
            <path class="ugc-edge-hit" :d="e.d" />
            <g v-if="e.label" class="ugc-edge-label">
              <rect
                :x="e.labelX - e.labelW / 2"
                :y="e.labelY - 10"
                :width="e.labelW"
                height="20"
                rx="10"
              />
              <text :x="e.labelX" :y="e.labelY + 3.5" text-anchor="middle">{{ e.label }}</text>
            </g>
          </g>

          <!-- 节点层 -->
          <g
            v-for="n in renderedNodes"
            :key="n.key"
            class="ugc-node"
            :class="{
              card: n.isCard,
              critical: n.isCritical,
              selected: selectedKey === n.key,
              hovered: hoverNodeKey === n.key,
              dim: isNodeDim(n.key),
            }"
            :data-node-key="n.key"
            :transform="`translate(${n.x}, ${n.y})`"
            @click.stop="onNodeClick(n)"
            @mouseenter="showNodeTip(n, $event)"
            @mousemove="placeTooltip($event)"
            @mouseleave="hideTip"
          >
            <!-- 卡片节点（如任务 DAG / 泳道图） -->
            <template v-if="n.isCard">
              <rect class="ugc-card-box" x="0" y="0" :width="n.w" :height="n.h" rx="10" />
              <rect class="ugc-card-bar" x="0" y="0" width="4" :height="n.h" rx="2" :style="{ fill: n.accent }" />
              <text class="ugc-card-id" x="12" y="18">{{ n.raw?.id || n.key }}</text>
              <g v-if="n.badge" class="ugc-card-badge">
                <rect :x="n.w - 58" y="6" width="50" height="16" rx="8" />
                <text :x="n.w - 33" y="17" text-anchor="middle">{{ n.badge }}</text>
              </g>
              <text class="ugc-card-title" x="12" y="37">{{ n.title }}</text>
              <text v-if="n.subtitle" class="ugc-card-sub" x="12" y="53">{{ n.subtitle }}</text>
            </template>

            <!-- 圆形节点（兼容 chain.js 的接口链路 / 业务流程图） -->
            <template v-else>
              <circle
                class="ugc-circle-ring"
                cx="0"
                cy="0"
                :r="n.r + 4"
              />
              <circle
                class="ugc-circle"
                cx="0"
                cy="0"
                :r="n.r"
                :style="{ fill: n.fill, stroke: n.stroke, strokeWidth: `${n.strokeWidth}px` }"
              />
              <text
                v-for="(line, li) in n.labelLines"
                :key="li"
                class="ugc-circle-label"
                x="0"
                :y="n.labelPos === 'top'
                  ? -(n.r + 8 + (n.labelLines.length - 1 - li) * 14)
                  : (n.r + 15 + li * 14)"
                text-anchor="middle"
                :style="{ fill: n.labelColor, fontSize: `${n.fontSize}px` }"
              >{{ line }}</text>
            </template>
          </g>
        </g>

        <text class="ugc-hint" x="12" :y="Math.max(20, size.H - 10)">
          滚轮缩放 · 拖动空白平移 · 拖动节点调整位置 · 双击空白适应画布
        </text>
      </svg>

      <!-- 安全纯文本浮层提示（禁止使用 v-html） -->
      <div
        v-if="tooltip.show"
        class="ugc-tooltip"
        role="tooltip"
        :style="{ left: `${tooltip.x}px`, top: `${tooltip.y}px` }"
      >
        <div class="ugc-tooltip-title">{{ tooltip.title }}</div>
        <div v-for="(line, i) in tooltip.lines" :key="i" class="ugc-tooltip-line">{{ line }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ugc-root {
  position: relative;
  width: 100%;
  min-height: 240px;
  border-radius: var(--radius-panel, 12px);
  border: 1px solid var(--border-soft, var(--border));
  background-color: var(--bg-card-2, var(--bg-main));
  background-image: radial-gradient(var(--border) 1px, transparent 1px);
  background-size: 18px 18px;
  overflow: hidden;
}

.ugc-toolbar {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 4;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border-radius: var(--radius-control, 10px);
  background: var(--bg-card);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-soft);
}

.ugc-btn {
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  transition: background var(--dur-fast, 140ms) var(--ease-out, ease), color var(--dur-fast, 140ms) var(--ease-out, ease), border-color var(--dur-fast, 140ms) var(--ease-out, ease);
}

.ugc-btn:hover {
  background: var(--bg-hover);
  color: var(--accent-dark);
  border-color: var(--border);
}

.ugc-btn-fit {
  font-size: 11.5px;
  padding: 0 8px;
}

.ugc-zoom {
  min-width: 40px;
  text-align: center;
  font-size: 11px;
  font-family: 'Cascadia Code', Consolas, monospace;
  color: var(--text-secondary);
  user-select: none;
}

.ugc-viewport {
  position: relative;
  width: 100%;
  height: 100%;
  cursor: grab;
  user-select: none;
}

.ugc-viewport.panning,
.ugc-viewport.moving {
  cursor: grabbing;
}

.ugc-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}

.ugc-empty {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  color: var(--text-secondary);
}

/* 泳道背景 */
.ugc-lane-bg {
  fill: var(--bg-card);
  fill-opacity: 0.45;
  stroke: var(--border-soft, var(--border));
  stroke-width: 1;
}

.ugc-lane-bg.alt {
  fill: var(--bg-hover);
  fill-opacity: 0.35;
}

.ugc-lane-label {
  font-size: 12px;
  font-weight: 600;
  fill: var(--text-secondary);
  pointer-events: none;
}

/* 箭头与边样式 */
.ugc-marker-normal { fill: var(--text-secondary); }
.ugc-marker-branch { fill: var(--amber); }
.ugc-marker-loop { fill: var(--blue); }
.ugc-marker-err { fill: var(--red); }
.ugc-marker-critical { fill: var(--accent); }
.ugc-marker-hi { fill: var(--accent); }

.ugc-edge {
  cursor: pointer;
  transition: opacity var(--dur-fast, 140ms) var(--ease-out, ease);
}

.ugc-edge-path {
  fill: none;
  stroke: var(--text-secondary);
  stroke-width: 1.7;
  stroke-linecap: round;
  transition: stroke var(--dur-fast, 140ms) var(--ease-out, ease), stroke-width var(--dur-fast, 140ms) var(--ease-out, ease);
}

.ugc-edge-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 14;
}

.ugc-edge.branch .ugc-edge-path { stroke: var(--amber); }
.ugc-edge.loop .ugc-edge-path { stroke: var(--blue); }
.ugc-edge.err .ugc-edge-path { stroke: var(--red); }
.ugc-edge.critical .ugc-edge-path { stroke: var(--accent); stroke-width: 2.4; }
.ugc-edge.dashed .ugc-edge-path { stroke-dasharray: 6 4; }
.ugc-edge.hi .ugc-edge-path { stroke: var(--accent); stroke-width: 2.8; }
.ugc-edge.dim { opacity: 0.16; }

.ugc-edge-label rect {
  fill: var(--bg-card);
  stroke: var(--border);
  stroke-width: 1;
}

.ugc-edge-label text {
  font-size: 10px;
  font-weight: 600;
  fill: var(--text-secondary);
  font-family: 'Cascadia Code', Consolas, monospace;
}

.ugc-edge.branch .ugc-edge-label text { fill: var(--amber); }
.ugc-edge.loop .ugc-edge-label text { fill: var(--blue); }
.ugc-edge.err .ugc-edge-label text { fill: var(--red); }
.ugc-edge.hi .ugc-edge-label rect { stroke: var(--accent); }
.ugc-edge.hi .ugc-edge-label text { fill: var(--accent-dark); }

/* 节点样式 */
.ugc-node {
  cursor: grab;
  transition: opacity var(--dur-fast, 140ms) var(--ease-out, ease);
}

.ugc-viewport.moving .ugc-node {
  cursor: grabbing;
}

.ugc-node.dim {
  opacity: 0.22;
}

.ugc-circle-ring {
  fill: none;
  stroke: var(--accent);
  stroke-width: 2;
  opacity: 0;
  transition: opacity var(--dur-fast, 140ms) var(--ease-out, ease);
}

.ugc-node.hovered .ugc-circle-ring,
.ugc-node.selected .ugc-circle-ring {
  opacity: 0.65;
}

.ugc-circle {
  filter: drop-shadow(0 2px 5px rgba(0, 0, 0, 0.12));
}

.ugc-circle-label {
  font-family: 'Cascadia Code', Consolas, monospace;
  font-weight: 500;
  pointer-events: none;
}

/* 卡片节点 */
.ugc-card-box {
  fill: var(--bg-card);
  stroke: var(--border);
  stroke-width: 1.4;
  filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.08));
  transition: stroke var(--dur-fast, 140ms) var(--ease-out, ease), stroke-width var(--dur-fast, 140ms) var(--ease-out, ease);
}

.ugc-node.critical .ugc-card-box {
  stroke: var(--accent);
  stroke-width: 1.8;
}

.ugc-node.hovered .ugc-card-box,
.ugc-node.selected .ugc-card-box {
  stroke: var(--accent);
  stroke-width: 2.2;
}

.ugc-card-id {
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 10.5px;
  font-weight: 700;
  fill: var(--text-secondary);
  pointer-events: none;
}

.ugc-card-title {
  font-size: 12px;
  font-weight: 600;
  fill: var(--text-primary);
  pointer-events: none;
}

.ugc-card-sub {
  font-size: 10.5px;
  fill: var(--text-secondary);
  pointer-events: none;
}

.ugc-card-badge rect {
  fill: var(--accent-soft);
}

.ugc-card-badge text {
  font-size: 9.5px;
  font-weight: 700;
  fill: var(--accent-dark);
  pointer-events: none;
}

.ugc-hint {
  font-size: 11px;
  fill: var(--text-secondary);
  pointer-events: none;
  opacity: 0.85;
}

.ugc-tooltip {
  position: absolute;
  z-index: 6;
  max-width: 260px;
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-panel);
  color: var(--text-primary);
  font-size: 12px;
  line-height: 1.5;
  pointer-events: none;
  overflow-wrap: anywhere;
}

.ugc-tooltip-title {
  font-weight: 700;
  margin-bottom: 2px;
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 11.5px;
}

.ugc-tooltip-line {
  color: var(--text-secondary);
  font-size: 11.5px;
}
</style>
