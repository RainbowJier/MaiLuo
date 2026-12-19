<script setup>
/**
 * 表关联 ER 画布（v1.2 FR-11 ~ FR-13、FR-12a、FR-28）
 * - 内联 SVG：表节点（字段行随节点高度动态展示）+ 贝塞尔连线（基数标签、直接 / 间接线型、箭头指向父表）
 * - 交互：滚轮缩放（以鼠标为中心）、拖动空白平移、拖动表移动、右下角手柄放大 / 缩小、双击表展开 / 收起、
 *   双击空白适应画布、全屏查看（同一容器切为固定浮层，状态不变）、Esc 退出
 * - 布局持久化：节点位置 / 尺寸通过 store 的 layouts（键 "<claudeId>|dbDesign"）静默自动保存
 * 不建物理外键：连线只表达逻辑关联，REF 标记引用字段（详见 src/db-design.js）。
 */
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import {
  ER, clamp, refFieldSet, neighborsOf, autoLayoutDbDesign, nodeRows, autoHeight, sizeLimits,
  DB_STATUS_LABEL, DB_FIELD_CHANGE_LABEL, fieldChangeInfo, tableFieldChanges,
} from '../../db-design.js';
import { S, loadLayout, saveLayoutQuiet, layoutKey, moveDbFieldTo, showToast } from '../../store.js';

const props = defineProps({
  contract: { type: Object, required: true },
  selected: { type: String, default: null },
  highlightedRel: { type: String, default: null },
  changes: { type: Object, default: null },
});
const onlyRelated = defineModel('onlyRelated', { type: Boolean, default: false });
const emit = defineEmits(['select', 'select-rel']);

const body = ref(null);
const layout = ref({});                 // [tableId] -> { x, y, w?, h? }（w/h 存在即表示被手动调整过尺寸）
const zoom = ref(1);
const pan = ref({ x: 0, y: 0 });
const hoverId = ref(null);
const fs = ref(false);
const size = reactive({ W: 900, H: 540 });
const suppressClick = ref(false);
const fieldDrag = ref(null);            // 画布内拖拽字段排序的瞬态状态（仅 moved=true 后赋值）
let ro = null, saveT = null, drag = null, pendingSave = false, saveKey = null, hydrating = false;

function flushPendingLayout(sync = false) {
  clearTimeout(saveT);
  saveT = null;
  if (!pendingSave || !saveKey) return;
  pendingSave = false;
  saveLayoutQuiet(layout.value, saveKey, { sync });
}

/* ---------- 布局：读取已保存布局，缺失的表补位；无布局时自动分层排布 ---------- */
function ensureLayout() {
  const ids = new Set(props.contract.tables.map(t => t.id));
  const saved = loadLayout();
  const base = saved && typeof saved === 'object'
    ? Object.fromEntries(Object.entries(saved).filter(([k, v]) => ids.has(k) && v && Number.isFinite(v.x) && Number.isFinite(v.y)))
    : {};
    const missing = props.contract.tables.filter(t => !base[t.id]);
    if (missing.length) {
      if (!Object.keys(base).length) {
        Object.assign(base, autoLayoutDbDesign(props.contract, {}));
      } else {
        // 已有布局时新表排到最下方，且基于节点实际高度推进，避免多表时纵向溢出
        const maxY = Math.max(...Object.values(base).map(p => p.y + (Number.isFinite(p.h) ? p.h : 0)));
        const minX = Math.min(...Object.values(base).map(p => p.x));
        let y = maxY + 40;
        missing.forEach(t => { base[t.id] = { x: minX, y }; y += autoHeight(t, refFieldSet(props.contract, t.id)) + ER.ROW_GAP; });
      }
    }
  // 载入/切换时的水合赋值不是用户拖拽，不触发自动保存，避免卸载或重置时把旧布局写回
  hydrating = true;
  try { layout.value = base; }
  finally { hydrating = false; }
}
watch(() => [S.activeId, props.contract, props.contract?.tables?.map(t => t.id).join(',')], () => {
  clearDragState();
  flushPendingLayout(false);
  ensureLayout();
  requestAnimationFrame(() => fit());
}, { deep: false });
// 防抖自动保存；flush: 'sync' 配合 hydrating 精确区分用户改动与初始化，键在排入时捕获。
watch(layout, v => {
  if (hydrating) return;
  clearTimeout(saveT);
  pendingSave = true;
  saveKey = layoutKey();
  saveT = setTimeout(() => { pendingSave = false; saveT = null; saveLayoutQuiet(v, saveKey); }, 600);
}, { deep: true, flush: 'sync' });

/* ---------- 节点 / 连线几何 ---------- */
function changeTitle(field, info) {
  const base = `${field.name} · ${field.type}${field.comment ? ` · ${field.comment}` : ''}`;
  const hint = '（可上下拖拽调整顺序）';
  if (!info) return `${base}\n${hint}`;
  const details = info.changes?.length
    ? `（${info.changes.map(c => DB_FIELD_CHANGE_LABEL[c] || c).join(' / ')}）`
    : '';
  return `${base}\n[${info.label}${details}] · ${hint}`;
}
function isDraggingField(tableId, fieldName) {
  return !!(fieldDrag.value?.moved && fieldDrag.value.tableId === tableId && fieldDrag.value.fieldName === fieldName);
}
function fieldDropLineY(node) {
  const fd = fieldDrag.value;
  if (!fd?.moved || fd.tableId !== node.id || fd.toIndex === fd.fromIndex) return null;
  return fd.toIndex < fd.fromIndex
    ? ER.HEAD + fd.toIndex * ER.ROW
    : ER.HEAD + (fd.toIndex + 1) * ER.ROW;
}
function dragGhostRow(node) {
  const fd = fieldDrag.value;
  if (!fd?.moved || fd.tableId !== node.id) return null;
  return node.rows.find(r => r.f.name === fd.fieldName) || null;
}
function clearDragState() {
  drag = null;
  fieldDrag.value = null;
  body.value?.classList.remove('resizing', 'moving', 'panning', 'field-dragging');
}
function buildChangeFooter(tc, shownNames, maxW) {
  const all = [
    ...tc.added.filter(n => !shownNames.has(n)).map(n => ({ kind: 'add', text: `+${n}`, label: `+ ${n}（新增）` })),
    ...tc.modified.filter(m => !shownNames.has(m.name)).map(m => ({
      kind: 'mod',
      text: `~${m.name}`,
      label: `~ ${m.name}（变更${m.changes?.length ? `：${m.changes.map(c => DB_FIELD_CHANGE_LABEL[c] || c).join('/')}` : ''}）`,
    })),
    ...tc.removed.map(n => ({ kind: 'del', text: `−${n}`, label: `− ${n}（已删除）` })),
  ];
  if (!all.length) return null;
  const limit = Math.max(60, maxW - 32);
  const visible = [];
  let used = 0;
  for (let i = 0; i < all.length; i += 1) {
    const item = all[i];
    const est = item.text.length * 5.6 + (visible.length ? 8 : 0);
    const reserve = i < all.length - 1 ? 26 : 0;
    if (visible.length && used + est + reserve > limit) {
      visible.push({ kind: 'more', text: `…+${all.length - i}` });
      break;
    }
    visible.push(item);
    used += est;
  }
  return { items: visible, title: all.map(x => x.label).join('\n') };
}
const nodes = computed(() => props.contract.tables.map(t => {
  const p = layout.value[t.id] || { x: 0, y: 0 };
  const refs = refFieldSet(props.contract, t.id);
  const tc = tableFieldChanges(props.changes, t);
  // 新建整表由表头「新增」统一表达，节点内仅高亮具体变更/新增字段，避免整表铺绿掩盖重点。
  const suppressRowTint = tc.isNewTable || (t.status === 'new' && !tc.modified.length && !tc.removed.length);
  const rowOpts = { preserveOrder: true };
  const sized = Number.isFinite(p.w) && Number.isFinite(p.h);
  const { shown, more } = nodeRows(t, sized ? p.h : null, refs, rowOpts);
  const shownNames = new Set(shown.map(f => f.name));
  const w = sized ? p.w : ER.W;
  const changeFoot = suppressRowTint ? null : buildChangeFooter(tc, shownNames, w);
  const h = sized ? p.h : autoHeight(t, refs, { ...rowOpts, extraLines: changeFoot ? 1 : 0 });
  const statusTxt = DB_STATUS_LABEL[t.status] || '';
  // 宽度 ≥ 260 时字段类型显示完整定义（含长度），否则只显示基础类型；窄节点放不下时隐藏类型，避免与字段名重叠
  const rows = shown.map((f, i) => {
    const type = w >= 260 ? String(f.type) : String(f.type).split('(')[0];
    const fits = f.name.length * 6 + 4 + type.length * 5.7 <= w - 38;
    const k = f.pk ? 'pk' : refs.has(f.name) ? 'ref' : f.unique ? 'uk' : '';
    const change = suppressRowTint ? null : fieldChangeInfo(props.changes, t, f);
    const symbol = change?.kind === 'add' ? '+' : change?.kind === 'mod' ? '~' : '·';
    const keyText = f.pk ? 'PK' : refs.has(f.name) ? 'REF' : f.unique ? 'UK' : symbol;
    const keyCls = k || change?.kind || '';
    return {
      f,
      y: ER.HEAD + i * ER.ROW + 12,
      bgY: ER.HEAD + i * ER.ROW + 1,
      k: keyCls,
      key: keyText,
      type,
      fits,
      change,
      changeKind: change?.kind || '',
      tip: changeTitle(f, change),
    };
  });
  const titleMax = Math.floor((w - 20 - statusTxt.length * 9.5 - 6) / 7.2);
  const title = t.name.length > titleMax && titleMax > 1 ? `${t.name.slice(0, titleMax - 1)}…` : t.name;
  const footY = ER.HEAD + shown.length * ER.ROW + 12;
  const changeFootY = footY + (more > 0 ? 14 : 0);
  const showChangeFoot = !!changeFoot && changeFootY <= h - 4;
  const changedTip = tc.count && !suppressRowTint
    ? ` · 变更字段 ${tc.count}（+${tc.added.length} / ~${tc.modified.length} / −${tc.removed.length}）`
    : '';
  return { id: t.id, t, x: p.x, y: p.y, w, h, sized, rows, more, title, statusTxt, footY, changeFoot: showChangeFoot ? changeFoot : null, changeFootY, changedTip };
}));
const edges = computed(() => {
  const byId = Object.fromEntries(nodes.value.map(n => [n.id, n]));
  const relations = props.contract.relations.filter(r => byId[r.from.table] && byId[r.to.table]);
  const pairGroups = new Map();
  relations.forEach((r, index) => {
    const pair = [r.from.table, r.to.table].sort().join('|');
    const group = pairGroups.get(pair) || [];
    group.push({ relation: r, index });
    pairGroups.set(pair, group);
  });
  const laneOf = r => {
    const pair = [r.from.table, r.to.table].sort().join('|');
    const group = pairGroups.get(pair) || [];
    const index = Math.max(0, group.findIndex(item => item.relation.id === r.id));
    return { index, count: group.length, offset: (index - (group.length - 1) / 2) * 20 };
  };
  const resolveAnchor = (node, columns, fallbackY) => {
    const cols = Array.isArray(columns) ? columns.map(x => String(x || '').trim()).filter(Boolean) : [];
    for (const col of cols) {
      const rowIdx = node.rows.findIndex(row => row.f.name === col);
      if (rowIdx >= 0) {
        return { field: col, y: node.y + ER.HEAD + rowIdx * ER.ROW + ER.ROW / 2, anchored: true, visible: true };
      }
    }
    if (cols.length && node.more > 0) {
      const hiddenCol = cols.find(col => node.t.fields.some(f => f.name === col));
      if (hiddenCol) {
        return {
          field: hiddenCol,
          y: node.y + clamp(node.footY - 3, ER.HEAD + ER.ROW / 2, node.h - 6),
          anchored: true,
          visible: false,
        };
      }
    }
    return { field: '', y: fallbackY, anchored: false, visible: false };
  };
  const portBuckets = new Map();
  const fanPortY = (tableId, field, side, y, anchored) => {
    if (!anchored) return y;
    const key = `${tableId}|${field}|${side}`;
    const n = portBuckets.get(key) || 0;
    portBuckets.set(key, n + 1);
    if (n === 0) return y;
    // 同字段多条连线仅在行内微偏移（±3.5px），避免滑到相邻字段行上
    const step = Math.ceil(n / 2) * 3.5;
    return y + (n % 2 === 1 ? step : -step);
  };
  const neighborsOf = tableId => relations
    .filter(r => r.from.table === tableId || r.to.table === tableId)
    .map(r => r.from.table === tableId ? r.to.table : r.from.table)
    .filter(id => id !== tableId)
    .map(id => byId[id])
    .filter(Boolean);
  const selfLoopSide = node => {
    const neighbors = neighborsOf(node.id);
    const right = neighbors.filter(other => other.x >= node.x + node.w).length;
    const left = neighbors.filter(other => other.x + other.w <= node.x).length;
    if (right > left) return 'left';
    if (left > right) return 'right';
    return node.x >= size.W / 2 ? 'left' : 'right';
  };
  const verticalBusSide = (a, b) => {
    const rightBound = Math.max(a.x + a.w, b.x + b.w);
    const leftBound = Math.min(a.x, b.x);
    const hasRightBlocker = nodes.value.some(n => n.id !== a.id && n.id !== b.id && n.x > rightBound - 8 && n.y < Math.max(a.y + a.h, b.y + b.h) && n.y + n.h > Math.min(a.y, b.y));
    const hasLeftBlocker = nodes.value.some(n => n.id !== a.id && n.id !== b.id && n.x + n.w < leftBound + 8 && n.y < Math.max(a.y + a.h, b.y + b.h) && n.y + n.h > Math.min(a.y, b.y));
    if (hasRightBlocker && !hasLeftBlocker) return 'left';
    return 'right';
  };
  return props.contract.relations.map(r => {
    const c = byId[r.from.table], p = byId[r.to.table];
    if (!c || !p) return null;
    const cx = c.x + c.w / 2, cy = c.y + c.h / 2, px = p.x + p.w / 2, py = p.y + p.h / 2;
    const lane = laneOf(r);
    const fromAnchor = resolveAnchor(c, r.from?.columns, cy + lane.offset);
    const toAnchor = resolveAnchor(p, r.to?.columns, py + lane.offset);
    const fieldAnchored = fromAnchor.anchored || toAnchor.anchored;
    let sx, sy, tx, ty, c1, c2, d, mx, my;
    const farX = Math.abs(px - cx) > (c.w + 220);
    if (r.from.table === r.to.table) {            // 自关联：外侧回环，锚定引用/被引用字段
      const side = selfLoopSide(c);
      const outward = side === 'left' ? -1 : 1;
      sx = side === 'left' ? c.x : c.x + c.w;
      tx = sx;
      sy = fromAnchor.anchored ? fromAnchor.y : c.y + c.h * .30 + lane.offset;
      ty = toAnchor.anchored ? toAnchor.y : c.y + c.h * .70 + lane.offset;
      if (Math.abs(ty - sy) < 4) { sy -= 4; ty += 4; }
      const bend = Math.max(76, c.w * .42) + Math.abs(lane.offset) * .35;
      const rail = sx + outward * bend;
      c1 = [rail, sy];
      c2 = [rail, ty];
    } else if (farX) {                              // 跨多列：从上方绕行，仍水平出入具体字段行
      if (fieldAnchored) {
        const dir = px >= cx ? 1 : -1;
        const fromSide = dir > 0 ? 'right' : 'left';
        const toSide = dir > 0 ? 'left' : 'right';
        sx = dir > 0 ? c.x + c.w : c.x;
        tx = dir > 0 ? p.x : p.x + p.w;
        sy = fanPortY(c.id, fromAnchor.field, fromSide, fromAnchor.y, fromAnchor.anchored);
        ty = fanPortY(p.id, toAnchor.field, toSide, toAnchor.y, toAnchor.anchored);
        const top = Math.min(c.y, p.y) - 44 - Math.abs(lane.offset);
        const lead = 34;
        d = `M${sx} ${sy} C ${sx + dir * lead} ${sy}, ${sx + dir * lead} ${top}, ${sx + dir * lead * 2} ${top} L ${tx - dir * lead * 2} ${top} C ${tx - dir * lead} ${top}, ${tx - dir * lead} ${ty}, ${tx} ${ty}`;
        mx = (sx + tx) / 2;
        my = top;
      } else {
        sx = cx + lane.offset; sy = c.y; tx = px + lane.offset; ty = p.y; const top = Math.min(sy, ty) - 56 - Math.abs(lane.offset); c1 = [sx, top]; c2 = [tx, top];
      }
    } else if (px >= c.x + c.w) {
      sx = c.x + c.w; tx = p.x;
      sy = fanPortY(c.id, fromAnchor.field, 'right', fromAnchor.y, fromAnchor.anchored);
      ty = fanPortY(p.id, toAnchor.field, 'left', toAnchor.y, toAnchor.anchored);
      const dx = Math.max(36, (tx - sx) * .5);
      c1 = [sx + dx, sy]; c2 = [tx - dx, ty];
    } else if (px + p.w <= c.x) {
      sx = c.x; tx = p.x + p.w;
      sy = fanPortY(c.id, fromAnchor.field, 'left', fromAnchor.y, fromAnchor.anchored);
      ty = fanPortY(p.id, toAnchor.field, 'right', toAnchor.y, toAnchor.anchored);
      const dx = Math.max(36, (sx - tx) * .5);
      c1 = [sx - dx, sy]; c2 = [tx + dx, ty];
    } else if (py + p.h <= c.y || py > c.y + c.h) {
      if (fieldAnchored) {
        const side = verticalBusSide(c, p);
        const outward = side === 'right' ? 1 : -1;
        sx = side === 'right' ? c.x + c.w : c.x;
        tx = side === 'right' ? p.x + p.w : p.x;
        sy = fanPortY(c.id, fromAnchor.field, side, fromAnchor.y, fromAnchor.anchored);
        ty = fanPortY(p.id, toAnchor.field, side, toAnchor.y, toAnchor.anchored);
        const rail = (side === 'right' ? Math.max(c.x + c.w, p.x + p.w) : Math.min(c.x, p.x)) + outward * (48 + Math.abs(lane.offset));
        c1 = [rail, sy]; c2 = [rail, ty];
      } else {
        const down = py > c.y + c.h;
        sx = cx + lane.offset; sy = down ? c.y + c.h : c.y; tx = px + lane.offset; ty = down ? p.y : p.y + p.h; const dy = (ty - sy) * .5; c1 = [sx, sy + dy]; c2 = [tx, ty - dy];
      }
    } else {
      sx = c.x; tx = p.x + p.w;
      sy = fanPortY(c.id, fromAnchor.field, 'left', fromAnchor.y, fromAnchor.anchored);
      ty = fanPortY(p.id, toAnchor.field, 'right', toAnchor.y, toAnchor.anchored);
      const dx = Math.max(36, (sx - tx) * .5);
      c1 = [sx - dx, sy - 56 - Math.abs(lane.offset)]; c2 = [tx + dx, ty + 56 + Math.abs(lane.offset)];
    }
    if (!d) {
      d = `M${sx} ${sy} C ${c1[0]} ${c1[1]}, ${c2[0]} ${c2[1]}, ${tx} ${ty}`;
      mx = (sx + 3 * c1[0] + 3 * c2[0] + tx) / 8;
      my = (sy + 3 * c1[1] + 3 * c2[1] + ty) / 8;
    }
    return {
      r, d, mx, my, sx, sy, tx, ty,
      fromField: fromAnchor.field,
      toField: toAnchor.field,
      fromAnchored: fromAnchor.anchored,
      toAnchored: toAnchor.anchored,
    };
  }).filter(Boolean);
});
const highlightedFields = computed(() => {
  const set = new Set();
  edges.value.forEach(e => {
    if (!isHiEdge(e)) return;
    if (e.fromField) set.add(`${e.r.from.table}|${e.fromField}`);
    if (e.toField) set.add(`${e.r.to.table}|${e.toField}`);
  });
  return set;
});
const isHiField = (tableId, fieldName) => highlightedFields.value.has(`${tableId}|${fieldName}`);
const selNeighbors = computed(() => (props.selected ? neighborsOf(props.contract, props.selected) : new Set()));
const hoverNeighbors = computed(() => (hoverId.value ? neighborsOf(props.contract, hoverId.value) : new Set()));
const touches = (r, id) => !!id && (r.from.table === id || r.to.table === id);
const isDimNode = id => (onlyRelated.value && props.selected && id !== props.selected && !selNeighbors.value.has(id))
  || (hoverId.value && id !== hoverId.value && !hoverNeighbors.value.has(id));
const isDimEdge = e => (onlyRelated.value && props.selected && !touches(e.r, props.selected)) || (hoverId.value && !touches(e.r, hoverId.value));
const isHiEdge = e => e.r.id === props.highlightedRel || (onlyRelated.value && touches(e.r, props.selected)) || (hoverId.value && touches(e.r, hoverId.value));
const headPath = w => `M0 12a12 12 0 0 1 12-12h${w - 24}a12 12 0 0 1 12 12v${ER.HEAD - 12}H0z`;
const gripPath = n => `M${n.w - 6} ${n.h - 12}L${n.w - 12} ${n.h - 6}M${n.w - 6} ${n.h - 7.5}L${n.w - 7.5} ${n.h - 6}`;
const transform = computed(() => `translate(${pan.value.x} ${pan.value.y}) scale(${zoom.value})`);
const zoomLabel = computed(() => `${Math.round(zoom.value * 100)}%`);

/* ---------- 缩放 / 平移 / 适应画布 ---------- */
function zoomAt(delta, cx, cy) {
  const z0 = zoom.value, z = Math.min(2.2, Math.max(.35, +(z0 + delta).toFixed(2)));
  if (z === z0) return;
  cx = cx ?? size.W / 2; cy = cy ?? size.H / 2;
  pan.value = { x: cx - ((cx - pan.value.x) / z0) * z, y: cy - ((cy - pan.value.y) / z0) * z };
  zoom.value = z;
}
const zoomBy = delta => zoomAt(delta);
function fit() {
  if (!nodes.value.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  nodes.value.forEach(n => { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); });
  // 实时测量画布尺寸：全屏切换后容器尺寸在本帧才变化，不能依赖 ResizeObserver 异步回写的 size
  const W = body.value?.clientWidth || size.W || 900, H = body.value?.clientHeight || size.H || 540;
  const spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
  const z = +clamp(Math.min(Math.max(1, W - 60) / spanX, Math.max(1, H - 60) / spanY), 0.35, 1.2).toFixed(2);
  zoom.value = z;
  pan.value = { x: (W - (maxX - minX) * z) / 2 - minX * z, y: (H - (maxY - minY) * z) / 2 - minY * z };
}
function resetLayout() {
  const auto = autoLayoutDbDesign(props.contract, {});
  const changed = props.contract.tables.some(t => { const p = layout.value[t.id]; return !p || p.x !== auto[t.id].x || p.y !== auto[t.id].y || p.w != null || p.h != null; });
  layout.value = auto;
  fit();
  showToast(changed ? '已恢复自动布局与表尺寸' : '已是自动布局', 1800);
}
function toggleFullscreen() {
  fs.value = !fs.value;
  requestAnimationFrame(() => fit());
}
function onKeydown(ev) {
  if (ev.key !== 'Escape') return;
  if (drag?.kind === 'field-reorder') {
    ev.preventDefault();
    clearDragState();
    return;
  }
  if (fs.value) {
    fs.value = false;
    requestAnimationFrame(() => fit());
  }
}
function onWindowBlur() {
  if (drag?.kind === 'field-reorder') {
    clearDragState();
    return;
  }
  onMouseUp();
}

/* ---------- 拖拽：手柄缩放 / 节点移动 / 空白平移 ---------- */
function onBodyMouseDown(ev) {
  const h = ev.target.closest('.er-resize');
  if (h) {
    ev.preventDefault();
    const n = nodes.value.find(x => x.id === h.dataset.id); if (!n) return;
    drag = { kind: 'resize', id: n.id, sx: ev.clientX, sy: ev.clientY, w0: n.w, h0: n.h };
    body.value.classList.add('resizing');
    emit('select', n.id);
    return;
  }
  if (ev.button !== 0) return;
  const rowEl = ev.target.closest('.er-field-row');
  if (rowEl) {
    const g = rowEl.closest('.er-node');
    const id = g?.dataset.id;
    const fieldName = rowEl.dataset.field;
    const n = nodes.value.find(x => x.id === id);
    if (n && fieldName && n.t.fields.length >= 2 && n.rows.length >= 2) {
      const fromIndex = n.t.fields.findIndex(f => f.name === fieldName);
      const rowIndex = n.rows.findIndex(r => r.f.name === fieldName);
      if (fromIndex >= 0 && rowIndex >= 0) {
        ev.preventDefault();
        const rect = body.value?.getBoundingClientRect();
        const localY = (ev.clientY - (rect?.top ?? 0) - pan.value.y) / zoom.value - n.y;
        const rowTop = ER.HEAD + rowIndex * ER.ROW;
        drag = {
          kind: 'field-reorder',
          tableId: id,
          fieldName,
          fromIndex,
          rowIndex,
          toIndex: fromIndex,
          rowCount: n.rows.length,
          sx: ev.clientX,
          sy: ev.clientY,
          grabOffsetY: localY - rowTop,
          moved: false,
        };
        if (props.selected !== id) emit('select', id);
        return;
      }
    }
  }
  const g = ev.target.closest('.er-node');
  if (g) {
    const id = g.dataset.id, p = layout.value[id] || { x: 0, y: 0 };
    drag = { kind: 'move', id, sx: ev.clientX, sy: ev.clientY, x0: p.x, y0: p.y, moved: false };
    if (props.selected !== id) emit('select', id);   // 按下即选中，拖动后保持选中
    return;
  }
  if (ev.target.closest('.er-edge')) return;
  drag = { kind: 'pan', sx: ev.clientX, sy: ev.clientY, ox: pan.value.x, oy: pan.value.y };
  body.value.classList.add('panning');
  ev.preventDefault();
}
function onMouseMove(ev) {
  if (!drag) return;
  if (drag.kind === 'field-reorder') {
    const n = nodes.value.find(x => x.id === drag.tableId);
    if (!n) { clearDragState(); return; }
    const dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    if (!drag.moved) { drag.moved = true; body.value?.classList.add('field-dragging'); }
    const rect = body.value?.getBoundingClientRect();
    const localY = (ev.clientY - (rect?.top ?? 0) - pan.value.y) / zoom.value - n.y;
    const slotIdx = clamp(Math.floor((localY - ER.HEAD) / ER.ROW), 0, drag.rowCount - 1);
    const baseOffset = drag.fromIndex - drag.rowIndex;
    drag.toIndex = clamp(baseOffset + slotIdx, 0, n.t.fields.length - 1);
    const minTop = ER.HEAD;
    const maxTop = ER.HEAD + (drag.rowCount - 1) * ER.ROW;
    const clampedTop = clamp(localY - drag.grabOffsetY, minTop, maxTop);
    const ghostOffsetY = clampedTop - (ER.HEAD + drag.rowIndex * ER.ROW);
    fieldDrag.value = {
      tableId: drag.tableId,
      fieldName: drag.fieldName,
      fromIndex: drag.fromIndex,
      toIndex: drag.toIndex,
      ghostOffsetY,
      moved: true,
    };
  } else if (drag.kind === 'resize') {
    const t = props.contract.tables.find(x => x.id === drag.id);
    if (!t) { drag = null; body.value.classList.remove('resizing'); return; }
    const lim = sizeLimits(t);
    const w = Math.round(clamp(drag.w0 + (ev.clientX - drag.sx) / zoom.value, lim.minW, lim.maxW));
    const h = Math.round(clamp(drag.h0 + (ev.clientY - drag.sy) / zoom.value, lim.minH, lim.maxH));
    const prev = layout.value[t.id];
    if (prev && prev.w === w && prev.h === h) return;
    layout.value[t.id] = { x: prev?.x ?? 0, y: prev?.y ?? 0, w, h };
  } else if (drag.kind === 'move') {
    const dx = (ev.clientX - drag.sx) / zoom.value, dy = (ev.clientY - drag.sy) / zoom.value;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;      // 位移 < 3px 视为点击
    if (!drag.moved) { drag.moved = true; body.value.classList.add('moving'); }
    const p = layout.value[drag.id] || {};
    layout.value[drag.id] = { ...p, x: Math.round(drag.x0 + dx), y: Math.round(drag.y0 + dy) };
  } else if (drag.kind === 'pan') {
    pan.value = { x: drag.ox + (ev.clientX - drag.sx), y: drag.oy + (ev.clientY - drag.sy) };
  }
}
function onMouseUp() {
  if (!drag) return;
  const finished = drag;
  clearDragState();
  if (finished.kind === 'field-reorder') {
    if (finished.moved) {
      suppressClick.value = true;
      setTimeout(() => { suppressClick.value = false; }, 0);
      if (finished.toIndex !== finished.fromIndex) {
        moveDbFieldTo(finished.tableId, finished.fieldName, finished.toIndex);
      }
    }
    return;
  }
  if (finished.kind === 'resize' || finished.moved) {
    suppressClick.value = true;
    setTimeout(() => { suppressClick.value = false; }, 0);
  }
}
function onWheel(ev) {
  ev.preventDefault();                                     // 画布上的滚轮一律用于缩放，不再滚动页面
  // 以画布左上角为原点计算鼠标位置（事件可能来自 SVG 子元素，offsetX 不可靠）
  const r = body.value?.getBoundingClientRect();
  const cx = r ? ev.clientX - r.left : size.W / 2, cy = r ? ev.clientY - r.top : size.H / 2;
  const dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY;
  const step = clamp(Math.abs(dy) / 1000, 0.04, 0.15);     // 鼠标一格（±100）≈ 10%，触控板小步增量按比例缩小
  zoomAt(dy < 0 ? step : -step, cx, cy);
}

/* ---------- 点击 / 双击 / 悬停 ---------- */
function onNodeClick(id) { if (!suppressClick.value) emit('select', id); }
function toggleExpand(id) {
  const t = props.contract.tables.find(x => x.id === id); if (!t) return;
  const lim = sizeLimits(t), cur = layout.value[id];
  const base = { x: cur?.x ?? 0, y: cur?.y ?? 0 };
  layout.value[id] = (cur && cur.h >= lim.maxH) ? base : { ...base, w: cur?.w ?? ER.W, h: lim.maxH };
}
function onBodyDblClick(ev) { if (!ev.target.closest('.er-node, .er-edge')) fit(); }
function onBackgroundClick(ev) { if (!ev.target.closest('.er-node, .er-edge') && !suppressClick.value) emit('select-rel', null); }

function onBeforeUnload() { flushPendingLayout(true); }

/* ---------- 生命周期 ---------- */
onMounted(() => {
  ensureLayout();
  const measure = () => { size.W = body.value?.clientWidth || 900; size.H = body.value?.clientHeight || 540; };
  measure();
  requestAnimationFrame(() => { measure(); fit(); });
  if (window.ResizeObserver) {
    ro = new ResizeObserver(() => requestAnimationFrame(measure));
    ro.observe(body.value);
  }
  body.value?.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('beforeunload', onBeforeUnload);
});
onBeforeUnmount(() => {
  flushPendingLayout(false);   // 卸载前把未落盘的用户布局补存（saveLayoutQuiet 会忽略已删/已重置会话）
  ro?.disconnect();
  body.value?.removeEventListener('wheel', onWheel);
  window.removeEventListener('mousemove', onMouseMove);
  window.removeEventListener('mouseup', onMouseUp);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('beforeunload', onBeforeUnload);
  clearDragState();
});
defineExpose({ fit, zoomBy, resetLayout, toggleFullscreen, zoom, isFullscreen: () => fs.value });
</script>

<template>
  <div class="card db-canvas" :class="{ 'db-fs': fs }">
    <div class="db-canvas-head">
      <h3>表关联 <span class="db-muted">ER</span><span v-if="fs" class="db-muted">· 全屏</span></h3>
      <div class="db-legend" aria-label="图例">
        <span><i class="lg-new"></i>新增</span>
        <span><i class="lg-existing"></i>现有</span>
        <span><i class="lg-modified"></i>变更</span>
        <span><i class="lg-f-add"></i>新增字段</span>
        <span><i class="lg-f-mod"></i>变更字段</span>
        <span><i class="lg-f-del"></i>删除字段</span>
        <span><i class="lg-direct"></i>直接关联（引用字段）</span>
        <span><i class="lg-indirect"></i>间接关联（经中间表）</span>
      </div>
      <div class="db-canvas-tools">
        <label class="db-toggle" title="淡化与当前选中表无直接关联的节点与边（FR-13）"><input type="checkbox" v-model="onlyRelated"> 只看关联</label>
        <button type="button" class="btn-ghost btn-sm" title="恢复自动布局：表位置回到分层排布，尺寸回到默认（宽 196 / 最多 5 行字段）" @click="resetLayout">重置布局</button>
        <button type="button" class="btn-icon-small" title="缩小" @click="zoomBy(-0.1)">−</button>
        <span class="db-zoom db-zoom-label">{{ zoomLabel }}</span>
        <button type="button" class="btn-icon-small" title="放大" @click="zoomBy(0.1)">+</button>
        <button type="button" class="btn-icon-small" :class="{ active: fs }" :title="fs ? '退出全屏（Esc）' : '全屏查看表关联（Esc 退出；画布空白处双击适应画布）'" @click="toggleFullscreen">⛶</button>
        <button v-if="fs" type="button" class="btn-ghost btn-sm" @click="toggleFullscreen">✕ 退出全屏</button>
      </div>
    </div>
    <div ref="body" class="db-canvas-body" @mousedown="onBodyMouseDown" @dblclick="onBodyDblClick" @click="onBackgroundClick">
      <svg class="db-er-svg" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="表关联 ER 图" :viewBox="`0 0 ${size.W} ${size.H}`">
        <defs>
          <marker id="erArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 1L10 5L0 9z" class="er-arrow"/></marker>
          <marker id="erArrowHi" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 1L10 5L0 9z" class="er-arrow hi"/></marker>
        </defs>
        <g :transform="transform">
          <g
            v-for="e in edges"
            :key="e.r.id"
            class="er-edge"
            :class="[e.r.kind, { hi: isHiEdge(e), dim: isDimEdge(e) }]"
            :data-rel="e.r.id"
            :data-from-field="e.fromField || null"
            :data-to-field="e.toField || null"
            :data-sx="Math.round(e.sx * 10) / 10"
            :data-sy="Math.round(e.sy * 10) / 10"
            :data-tx="Math.round(e.tx * 10) / 10"
            :data-ty="Math.round(e.ty * 10) / 10"
            @click.stop="emit('select-rel', e.r.id)"
          >
            <path :d="e.d" :marker-end="`url(#${isHiEdge(e) ? 'erArrowHi' : 'erArrow'})`"/>
            <path :d="e.d" stroke="transparent" stroke-width="14" fill="none"/>
            <circle v-if="e.fromAnchored" class="er-port" :cx="e.sx" :cy="e.sy" r="2.8"/>
            <g class="er-edge-label"><rect :x="e.mx - 19" :y="e.my - 9" width="38" height="18" rx="9"/><text :x="e.mx" :y="e.my + 3.5" text-anchor="middle">{{ e.r.cardinality }}</text></g>
          </g>
          <g v-for="n in nodes" :key="n.id" class="er-node" :class="[n.t.status, { selected: n.id === selected, dim: isDimNode(n.id) }]" :data-id="n.id" :transform="`translate(${n.x},${n.y})`"
             @click.stop="onNodeClick(n.id)" @dblclick.stop="toggleExpand(n.id)" @mouseenter="hoverId = n.id" @mouseleave="hoverId = null">
            <rect class="er-box" x="0" y="0" :width="n.w" :height="n.h" rx="12"/>
            <path class="er-head" :d="headPath(n.w)"/>
            <title>{{ n.t.name }} · {{ n.t.fields.length }} 个字段{{ n.changedTip }}{{ n.sized ? ` · ${n.w}×${n.h}` : '' }}</title>
            <text class="er-title" x="10" y="17">{{ n.title }}</text>
            <text class="er-status" :x="n.w - 10" y="17" text-anchor="end">{{ n.statusTxt }}</text>
            <line class="er-divider" x1="0" :y1="ER.HEAD" :x2="n.w" :y2="ER.HEAD"/>
            <template v-for="(r, idx) in n.rows" :key="r.f.name">
              <g
                class="er-field-row"
                :class="[r.changeKind, { 'is-dragging': isDraggingField(n.id, r.f.name), 'rel-hi': isHiField(n.id, r.f.name) }]"
                :data-field="r.f.name"
                :data-index="idx"
                :data-change="r.changeKind || null"
              >
                <title>{{ r.tip }}</title>
                <rect class="er-row-hit" x="2" :y="r.bgY" :width="n.w - 4" :height="ER.ROW" rx="3"/>
                <rect v-if="r.changeKind" class="er-row-bg" :class="r.changeKind" x="3" :y="r.bgY" :width="n.w - 6" :height="ER.ROW - 1" rx="3"/>
                <rect v-if="r.changeKind" class="er-row-bar" :class="r.changeKind" x="3" :y="r.bgY + 1" width="3" :height="ER.ROW - 3" rx="1.5"/>
                <text class="er-key" :class="r.k" x="9" :y="r.y">{{ r.key }}</text>
                <text class="er-field" :class="r.changeKind" x="30" :y="r.y">{{ r.f.name }}</text>
                <text v-if="r.fits" class="er-field-type" :class="r.changeKind" :x="n.w - 8" :y="r.y" text-anchor="end">{{ r.type }}</text>
              </g>
            </template>
            <template v-if="fieldDrag && fieldDrag.moved && fieldDrag.tableId === n.id">
              <g v-if="fieldDropLineY(n) != null" class="er-field-drop-indicator" pointer-events="none">
                <line class="er-drop-line" x1="4" :y1="fieldDropLineY(n)" :x2="n.w - 4" :y2="fieldDropLineY(n)"/>
                <circle class="er-drop-dot" cx="6" :cy="fieldDropLineY(n)" r="2.6"/>
              </g>
              <g v-if="dragGhostRow(n)" class="er-field-ghost" :transform="`translate(0, ${fieldDrag.ghostOffsetY})`" pointer-events="none">
                <rect class="er-ghost-bg" x="3" :y="dragGhostRow(n).bgY" :width="n.w - 6" :height="ER.ROW" rx="4"/>
                <text class="er-key" :class="dragGhostRow(n).k" x="9" :y="dragGhostRow(n).y">{{ dragGhostRow(n).key }}</text>
                <text class="er-field" :class="dragGhostRow(n).changeKind" x="30" :y="dragGhostRow(n).y">{{ dragGhostRow(n).f.name }}</text>
                <text v-if="dragGhostRow(n).fits" class="er-field-type" :class="dragGhostRow(n).changeKind" :x="n.w - 8" :y="dragGhostRow(n).y" text-anchor="end">{{ dragGhostRow(n).type }}</text>
              </g>
            </template>
            <text v-if="n.more > 0" class="er-field-type" x="30" :y="n.footY">+{{ n.more }} 个字段…</text>
            <text v-if="n.changeFoot" class="er-change-foot" x="10" :y="n.changeFootY">
              <title>{{ n.changeFoot.title }}</title>
              <tspan v-for="(item, idx) in n.changeFoot.items" :key="`${item.kind}-${idx}`" :class="`ch-${item.kind}`" :dx="idx ? 5 : 0">{{ item.text }}</tspan>
            </text>
            <g class="er-resize" :data-id="n.id">
              <title>拖拽放大 / 缩小（字段行数随高度变化）</title>
              <rect class="er-resize-bg" :x="n.w - 19" :y="n.h - 19" width="18" height="18" rx="9"/>
              <path class="er-resize-grip" :d="gripPath(n)"/>
            </g>
          </g>
        </g>
        <text class="db-canvas-tip" x="12" :y="size.H - 12">滚轮缩放 · 拖动空白平移 · 拖动表头移动表 · 直接拖拽字段行上下排序 · 右下角 ⌟ 缩放表 · 双击表展开 / 收起 · 双击空白适应</text>
      </svg>
    </div>
  </div>
</template>
