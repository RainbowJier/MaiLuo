<script>
const LEFT_WIDTH_KEY = 'mailuo:schedule:leftWidth';
const MIN_LEFT_WIDTH = 260;
const MAX_LEFT_WIDTH = 720;
function loadLeftWidth() {
  try {
    const raw = window.localStorage.getItem(LEFT_WIDTH_KEY);
    const num = Number(raw);
    return Number.isFinite(num) && num >= MIN_LEFT_WIDTH && num <= MAX_LEFT_WIDTH ? Math.round(num) : null;
  } catch {
    return null;
  }
}
const savedView = { root: '', version: -1, first: '', span: 14, filter: '', person: '', query: '', groupBy: 'version', sortBy: 'manual', leftWidth: null };
</script>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { MAX_DAY, MIN_DAY, addDays, calendarDay, changeSchedule, daysBetween, localDay, workdaysBetween, taskStates, weekStart } from '../../../shared/schedule.mjs';
import { S, showToast } from '../../store.js';
import { useDelayedBusy, useSpinnerTurn } from '../../ui/waiting.js';
import { useSlidingIndicator } from '../../ui/sliding-indicator.js';
import TitleBar from '../TitleBar.vue';
import AppSelect from '../AppSelect.vue';
import ScheduleBar from './ScheduleBar.vue';
import ScheduleProgress from './ScheduleProgress.vue';
import ScheduleEditor from './ScheduleEditor.vue';
import ScheduleExport from './ScheduleExport.vue';
import ScheduleAiImport from './ScheduleAiImport.vue';
import '../../styles/schedule.css';

const props = defineProps({ root: { type: String, default: '' } });
const projectName = computed(() => props.root.split(/[\\/]/).filter(Boolean).pop() || props.root);
const board = shallowRef(null);
const lastConfirmedBoard = shallowRef(null);
const editor = ref(null);
const aiImportOpen = ref(false);
const error = ref('');
const busy = ref(false);
const initialLoading = ref(false);
const showSkeleton = useDelayedBusy(initialLoading, { delayMs: 300, minShowMs: 500 });
const { spinning: reloadSpinning, start: startReloadSpin, stop: stopReloadSpin } = useSpinnerTurn({ turnMs: 640 });
const freshLoad = ref(false);
const shakingTaskId = ref(null);
const failedRow = ref(null);
const dragRange = ref(null);
let shakeTimer = null;
let writeChain = Promise.resolve();

const today = ref(localDay());
const restore = !!props.root && savedView.root === props.root;
const first = ref(restore && savedView.first ? savedView.first : weekStart(today.value));
const span = ref(restore ? savedView.span : 14);
const version = ref(restore ? savedView.version : -1);
const filter = ref(restore ? savedView.filter : '');
const person = ref(restore ? savedView.person : '');
const query = ref(restore ? savedView.query : '');
const groupBy = ref(restore ? savedView.groupBy : 'version');
const sortBy = ref(restore ? savedView.sortBy : 'manual');
const leftWidth = ref(savedView.leftWidth ?? loadLeftWidth());
const viewportWidth = ref(0);
const viewport = ref(null);
const tabsRef = ref(null);

const MAX_ALL_DAYS = 180;
const states = Object.entries(taskStates).map(([value, label]) => ({ value, label }));
const tabs = [{ value: '', label: '全部任务' }, ...states];
const ranges = [
  { value: 14, label: '双周' },
  { value: 7, label: '单周' },
  { value: 'all', label: '全部时间' },
];
const groupOptions = [
  { value: 'version', label: '按版本' },
  { value: 'status', label: '按状态' },
  { value: 'week', label: '按周' },
  { value: 'none', label: '不分组' },
];
const sortOptions = [
  { value: 'manual', label: '手动顺序' },
  { value: 'start-asc', label: '开始日期 ↑' },
  { value: 'end-asc', label: '结束日期 ↑' },
  { value: 'status', label: '状态优先' },
  { value: 'progress-desc', label: '进度 ↓' },
  { value: 'name-asc', label: '名称 A–Z' },
];
const statusOrder = ['late', 'doing', 'todo', 'done'];
const statusRank = { late: 0, doing: 1, todo: 2, done: 3 };
const isAllSpan = computed(() => span.value === 'all');
const canManualSort = computed(() => groupBy.value === 'version' && sortBy.value === 'manual');
const unassigned = { id: 0, name: '未分配', due: null };
const versions = computed(() => board.value ? [...board.value.versions, unassigned] : []);
const versionMap = computed(() => new Map(versions.value.map(v => [v.id, v])));
const versionOptions = computed(() => {
  const active = groups.value.filter(g => !g.archived);
  const archived = groups.value.filter(g => g.archived);
  return [
    { value: -1, label: '全部版本', desc: `${active.reduce((count, g) => count + g.tasks.length, 0)} 项` },
    ...[...active, ...archived].map(g => ({ value: g.id, label: (g.archived ? '已归档 · ' : '') + g.name, desc: `${g.tasks.length} 项` })),
    { value: 'new', label: '＋ 新建版本' },
  ];
});
const selected = computed(() => versions.value.find(v => v.id === version.value));
const groups = computed(() => {
  if (!board.value) return [];
  const map = new Map(versions.value.map(v => [v.id, { ...v, tasks: [], done: 0, risk: 0 }]));
  for (const t of board.value.tasks) {
    const group = map.get(t.versionId);
    group.tasks.push(t);
    if (t.status === 'done') group.done++;
    if (group.due && t.status !== 'done' && t.end > group.due) group.risk++;
  }
  return [...map.values()];
});
const scopedGroups = computed(() => groups.value.filter(g => version.value === -1 ? !g.archived : g.id === version.value));
// 人员选项不随搜索、状态和日期变化，避免筛选后丢失切换入口。
const people = computed(() => {
  const names = new Set();
  for (const group of scopedGroups.value) {
    for (const task of group.tasks) if (task.assignee) names.add(task.assignee);
  }
  return [
    { value: '', label: '全部人员' },
    { value: 'unassigned', label: '未指派' },
    ...[...names].sort((a, b) => a.localeCompare(b, 'zh-CN')).map(name => ({ value: `person:${name}`, label: name })),
  ];
});
watch(people, options => {
  if (board.value && !options.some(option => option.value === person.value)) person.value = '';
});
const selectedName = computed(() => person.value.startsWith('person:') ? person.value.slice(7) : '');
const matchesPerson = task => !person.value || (task.assignee || '') === selectedName.value;
const matching = computed(() => {
  const search = query.value.trim().toLowerCase();
  return scopedGroups.value.map(g => ({
    ...g, matches: g.tasks.filter(t => matchesPerson(t) && (
      !search || t.name.toLowerCase().includes(search) || (t.assignee || '未指派').toLowerCase().includes(search)
    )),
  }));
});
const allBounds = computed(() => {
  const filteredTasks = matching.value.flatMap(g => g.matches.filter(t => !filter.value || t.status === filter.value));
  const source = filteredTasks.length ? filteredTasks : matching.value.flatMap(g => g.tasks);
  if (!source.length) {
    const start = weekStart(today.value);
    return { start, end: addDays(start, 13), clipped: false };
  }
  let min = source[0].start;
  let max = source[0].end;
  for (const t of source) {
    if (t.start < min) min = t.start;
    if (t.end > max) max = t.end;
  }
  const due = selected.value?.due;
  if (due && daysBetween(min, due) < MAX_ALL_DAYS && daysBetween(due, max) < MAX_ALL_DAYS) {
    if (due < min) min = due;
    if (due > max) max = due;
  }
  const start = weekStart(min);
  let end = addDays(weekStart(max), 6);
  let clipped = false;
  if (daysBetween(start, end) + 1 > MAX_ALL_DAYS) {
    end = addDays(start, MAX_ALL_DAYS - 1);
    clipped = true;
  }
  return { start, end, clipped };
});
const viewFirst = computed(() => isAllSpan.value ? allBounds.value.start : first.value);
const viewLast = computed(() => isAllSpan.value ? allBounds.value.end : addDays(first.value, Number(span.value) - 1));
const canPrev = computed(() => !isAllSpan.value && viewFirst.value > MIN_DAY);
const canNext = computed(() => !isAllSpan.value && viewLast.value < MAX_DAY);
const dateLabel = day => `${Number(day.slice(5, 7))}月${Number(day.slice(8))}日`;
const fullDateLabel = day => `${day.slice(0, 4)}年${dateLabel(day)}`;
const rangeHeading = computed(() => {
  const sameYear = viewFirst.value.slice(0, 4) === viewLast.value.slice(0, 4);
  return sameYear
    ? `${dateLabel(viewFirst.value)} – ${dateLabel(viewLast.value)}`
    : `${fullDateLabel(viewFirst.value)} – ${fullDateLabel(viewLast.value)}`;
});
const calendarDays = computed(() => {
  const count = daysBetween(viewFirst.value, viewLast.value) + 1;
  return Array.from({ length: count }, (_, i) => calendarDay(addDays(viewFirst.value, i)));
});
const estimated = computed(() => calendarDays.value.some(d => !d.known));
const days = computed(() => {
  const list = [];
  const drag = dragRange.value;
  const count = Math.max(1, Math.min(MAX_ALL_DAYS, daysBetween(viewFirst.value, viewLast.value) + 1));
  const compactMonth = isAllSpan.value && count > 21;
  for (let index = 0; index < count; index++) {
    const day = addDays(viewFirst.value, index);
    if (index > 0 && day === list[index - 1].day) break;
    const dow = new Date(day).getUTCDay();
    const { rest, holiday, makeup, known } = calendarDays.value[index];
    const kind = holiday ? `${holiday}放假` : makeup ? '调休补班' : rest ? '周末休息' : '工作日';
    const isToday = day === today.value;
    const due = day === selected.value?.due;
    const inDrag = !!(drag && day >= drag.start && day <= drag.end);
    list.push({
      day, holiday, badge: makeup ? '班' : rest ? '休' : '',
      description: `${day} 周${'日一二三四五六'[dow]} · ${kind}${known ? '' : '（仅按周末估算）'}${due ? ' · 交付' : ''}`,
      classes: {
        rest, holiday: !!holiday, makeup,
        due,
        today: isToday,
        'in-drag': inDrag,
        'week-start': isAllSpan.value && dow === 1 && index > 0,
      },
      label: isToday && due ? '今·交付' : isToday ? '今天' : due ? '交付' : '周' + '日一二三四五六'[dow],
      number: day.endsWith('-01')
        ? (compactMonth ? `${Number(day.slice(5, 7))}/1` : dateLabel(day))
        : Number(day.slice(8)),
    });
  }
  return list;
});
const inRange = t => t.end >= viewFirst.value && t.start <= viewLast.value;
function sortTasks(list) {
  if (sortBy.value === 'manual') return list;
  const copy = [...list];
  if (sortBy.value === 'start-asc') {
    return copy.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end) || a.id - b.id);
  }
  if (sortBy.value === 'end-asc') {
    return copy.sort((a, b) => a.end.localeCompare(b.end) || a.start.localeCompare(b.start) || a.id - b.id);
  }
  if (sortBy.value === 'status') {
    return copy.sort((a, b) => (statusRank[a.status] - statusRank[b.status]) || a.start.localeCompare(b.start) || a.id - b.id);
  }
  if (sortBy.value === 'progress-desc') {
    return copy.sort((a, b) => (b.progress - a.progress) || a.start.localeCompare(b.start) || a.id - b.id);
  }
  if (sortBy.value === 'name-asc') {
    return copy.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
  }
  return copy;
}
const counts = computed(() => {
  const result = Object.fromEntries(tabs.map(t => [t.value, 0]));
  for (const g of matching.value) for (const t of g.matches.filter(inRange)) { result[t.status]++; result['']++; }
  return result;
});
const displayed = computed(() => {
  if (groupBy.value === 'version') {
    return matching.value.map(g => ({
      ...g,
      key: `v:${g.id}`,
      kind: 'version',
      rows: sortTasks(g.matches.filter(t => inRange(t) && (!filter.value || t.status === filter.value))),
    })).filter(g => g.rows.length || version.value !== -1 || (!g.tasks.length && g.id && !person.value && !filter.value && !query.value));
  }
  const visible = matching.value.flatMap(g => g.matches.filter(t => inRange(t) && (!filter.value || t.status === filter.value)));
  if (!visible.length) return [];
  if (groupBy.value === 'none') {
    const done = visible.filter(t => t.status === 'done').length;
    return [{
      key: 'all',
      id: version.value === -1 ? 0 : version.value,
      kind: 'none',
      name: '全部任务',
      due: null,
      archived: false,
      tasks: visible,
      rows: sortTasks(visible),
      done,
      risk: 0,
    }];
  }
  if (groupBy.value === 'status') {
    return statusOrder
      .map(status => {
        const list = visible.filter(t => t.status === status);
        return {
          key: `s:${status}`,
          id: version.value === -1 ? 0 : version.value,
          kind: 'status',
          status,
          name: taskStates[status],
          due: null,
          archived: false,
          tasks: list,
          rows: sortTasks(list),
          done: status === 'done' ? list.length : 0,
          risk: 0,
        };
      })
      .filter(g => g.rows.length);
  }
  // 按周分组：以任务开始日期所属自然周归桶，按时间先后排列。
  const currentWeek = weekStart(today.value);
  const buckets = new Map();
  for (const t of visible) {
    const wk = weekStart(t.start);
    if (!buckets.has(wk)) buckets.set(wk, []);
    buckets.get(wk).push(t);
  }
  return [...buckets.keys()].sort((a, b) => a.localeCompare(b)).map(wk => {
    const list = buckets.get(wk);
    const weekEnd = addDays(wk, 6);
    const sameYear = wk.slice(0, 4) === weekEnd.slice(0, 4);
    const label = sameYear ? `${dateLabel(wk)} – ${dateLabel(weekEnd)}` : `${fullDateLabel(wk)} – ${fullDateLabel(weekEnd)}`;
    return {
      key: `w:${wk}`,
      id: version.value === -1 ? 0 : version.value,
      kind: 'week',
      week: wk,
      isCurrentWeek: wk === currentWeek,
      name: label,
      due: null,
      archived: false,
      tasks: list,
      rows: sortTasks(list),
      done: list.filter(t => t.status === 'done').length,
      risk: 0,
    };
  });
});

const outside = computed(() => {
  const tasks = matching.value.flatMap(g => g.matches.map(t => ({ ...t, groupName: g.name })))
    .filter(t => !inRange(t) && (!filter.value || t.status === filter.value));
  return {
    earlier: tasks.filter(t => t.end < viewFirst.value).sort((a,b) => b.end.localeCompare(a.end))[0],
    later: tasks.filter(t => t.start > viewLast.value).sort((a,b) => a.start.localeCompare(b.start))[0],
  };
});

const { indicatorStyle: tabIndicatorStyle, indicatorReady: tabIndicatorReady } = useSlidingIndicator(
  tabsRef,
  'button[aria-pressed="true"]',
  () => [filter.value, !!board.value, counts.value[''], version.value, person.value, span.value, groupBy.value, sortBy.value],
);

const effectiveLeftWidth = computed(() => {
  if (leftWidth.value == null) return null;
  return clampLeftWidth(leftWidth.value);
});
const sheetStyle = computed(() => {
  const style = { '--days': days.value.length };
  if (effectiveLeftWidth.value != null) {
    style['--sc-left'] = `${effectiveLeftWidth.value}px`;
  }
  return style;
});
// 每行复用同一组背景，避免为每个任务重复创建整套日期节点。
const trackStyle = computed(() => {
  const count = calendarDays.value.length;
  const layers = [];
  const markers = [[today.value, 'color-mix(in srgb, var(--accent-soft) 58%, transparent)'], [selected.value?.due, 'var(--amber-soft)']];
  for (const [date, color] of markers) {
    if (!date || date < viewFirst.value || date > viewLast.value) continue;
    const index = daysBetween(viewFirst.value, date);
    const start = index * 100 / count;
    const end = (index + 1) * 100 / count;
    if (date === today.value) {
      const center = (start + end) / 2;
      layers.push(`linear-gradient(to right, transparent ${center}%, color-mix(in srgb, var(--accent) 45%, transparent) ${center}% calc(${center}% + 1px), transparent 0)`);
    }
    layers.push(`linear-gradient(to right, transparent ${start}%, ${color} ${start}% ${end}%, transparent 0)`);
  }
  const stops = [];
  let previous;
  calendarDays.value.forEach(({ holiday, makeup, rest }, index) => {
    const color = holiday ? 'var(--sc-holiday)' : makeup ? 'var(--sc-makeup)' : rest ? 'var(--sc-rest)' : 'transparent';
    if (color !== previous) {
      const edge = `${index * 100 / count}%`;
      if (previous) stops.push(`${previous} ${edge}`);
      stops.push(`${color} ${edge}`);
      previous = color;
    }
  });
  stops.push(`${previous} 100%`);
  layers.push(`linear-gradient(to right, ${stops.join(', ')})`);
  return { '--sc-markers': layers.join(', ') };
});
const moving = ref(null);
const insertion = ref(null);
let stopDrag;
let stopResize;
let vpObserver;
function persistLeftWidth(value) {
  savedView.leftWidth = value;
  try {
    if (value == null) window.localStorage.removeItem(LEFT_WIDTH_KEY);
    else window.localStorage.setItem(LEFT_WIDTH_KEY, String(value));
  } catch { /* ignore storage errors */ }
}
function clampLeftWidth(value) {
  const vpWidth = viewportWidth.value || viewport.value?.clientWidth || 1000;
  const maxAllowed = Math.min(MAX_LEFT_WIDTH, Math.max(MIN_LEFT_WIDTH, Math.floor(vpWidth * 0.68)));
  return Math.round(Math.max(MIN_LEFT_WIDTH, Math.min(maxAllowed, value)));
}
function resetLeftWidth() {
  leftWidth.value = null;
  persistLeftWidth(null);
}
function resizeByKey(event) {
  if (event.key === 'Home') {
    event.preventDefault();
    const next = MIN_LEFT_WIDTH;
    leftWidth.value = next;
    persistLeftWidth(next);
    return;
  }
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  const current = effectiveLeftWidth.value ?? (viewport.value?.querySelector('.sc-calendar .sc-name')?.offsetWidth || 320);
  const step = event.shiftKey ? 48 : 16;
  const next = clampLeftWidth(current + (event.key === 'ArrowRight' ? step : -step));
  leftWidth.value = next;
  persistLeftWidth(next);
}
function beginColResize(event) {
  if (event.button !== 0 || !event.isPrimary || stopResize) return;
  event.preventDefault();
  event.stopPropagation();
  const handle = event.currentTarget;
  const sheet = handle.closest('.sc-sheet');
  const startWidth = handle.closest('.sc-name').offsetWidth;
  const { clientX: startX, pointerId } = event;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const guide = sheet.querySelector('.sc-resize-guide');
  const bounds = viewport.value.getBoundingClientRect();
  const edge = handle.getBoundingClientRect().right - 3;
  Object.assign(guide.style, {
    top: `${bounds.top}px`, left: `${edge}px`, height: `${viewport.value.clientHeight}px`, transform: 'translateX(0)',
  });
  handle.setPointerCapture(pointerId);
  sheet.dataset.resizing = '';

  // 只移动独立指示线，避免高刷新率下每帧重新布局全部任务和日期格。
  const widthAt = x => clampLeftWidth(startWidth + x - startX);
  function move(e) {
    if (e.pointerId !== pointerId) return;
    guide.style.transform = `translateX(${widthAt(e.clientX) - startWidth}px)`;
  }
  function finish(e) {
    if (e?.pointerId != null && e.pointerId !== pointerId) return;
    listeners.abort();
    delete sheet.dataset.resizing;
    stopResize = null;
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    if (e?.type !== 'pointerup' || e.clientX === startX) return;
    const width = widthAt(e.clientX);
    if (width === startWidth) return;
    leftWidth.value = width;
    persistLeftWidth(width);
  }
  stopResize = finish;
  window.addEventListener('pointermove', move, options);
  window.addEventListener('pointerup', finish, options);
  window.addEventListener('pointercancel', finish, options);
  window.addEventListener('blur', finish, options);
  window.addEventListener('resize', finish, options);
  window.addEventListener('keydown', e => { if (e.key === 'Escape') finish(); }, options);
}
watch(viewport, el => {
  vpObserver?.disconnect();
  vpObserver = null;
  if (!el) return;
  viewportWidth.value = el.clientWidth;
  if (typeof ResizeObserver === 'function') {
    vpObserver = new ResizeObserver(() => {
      viewportWidth.value = el.clientWidth;
    });
    vpObserver.observe(el);
  }
});
function beginDrag(event, task) {
  if (!canManualSort.value || busy.value || event.button !== 0 || !event.isPrimary || stopDrag) return;
  const handle = event.currentTarget;
  const container = viewport.value;
  const group = handle.closest('section');
  const pointer = event.pointerId;
  let x = event.clientX, y = event.clientY, frame;
  try { handle.setPointerCapture(pointer); } catch { /* synthetic or inactive pointer */ }

  function locate() {
    insertion.value = null;
    const row = document.elementFromPoint(x, y)?.closest('.sc-task');
    if (!row || !group.contains(row) || Number(row.dataset.task) === task.id) return;
    const rect = row.getBoundingClientRect();
    const after = y >= rect.top + rect.height / 2;
    const neighbor = after ? row.nextElementSibling : row.previousElementSibling;
    if (neighbor?.dataset.task === String(task.id)) return;
    insertion.value = { targetId: Number(row.dataset.task), after };
  }
  function scroll() {
    const rect = container.getBoundingClientRect();
    const top = container.querySelector('.sc-calendar').getBoundingClientRect().bottom;
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      const delta = y < top + 24 ? -8 : y > rect.bottom - 24 ? 8 : 0;
      if (delta) { container.scrollTop += delta; locate(); }
    }
    frame = requestAnimationFrame(scroll);
  }
  function move(e) {
    if (e.pointerId !== pointer) return;
    x = e.clientX; y = e.clientY;
    if (!moving.value) {
      if (Math.abs(y - event.clientY) < 4) return;
      moving.value = task.id;
      frame = requestAnimationFrame(scroll);
    }
    locate();
  }
  function drop(e) {
    if (e.pointerId !== pointer) return;
    move(e);
    const value = insertion.value;
    cancel();
    if (value) optimisticRequest({ type: 'reorder', id: task.id, value: { ...value } });
  }
  function escape(e) { if (e.key === 'Escape') cancel(); }
  function cancel() {
    cancelAnimationFrame(frame);
    window.removeEventListener('blur', cancel);
    window.removeEventListener('keydown', escape);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', drop);
    window.removeEventListener('pointercancel', cancel);
    handle.removeEventListener('lostpointercapture', cancel);
    try {
      if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    } catch { /* ignore */ }
    moving.value = insertion.value = null;
    stopDrag = null;
  }
  stopDrag = cancel;
  window.addEventListener('blur', cancel);
  window.addEventListener('keydown', escape);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', drop);
  window.addEventListener('pointercancel', cancel);
  handle.addEventListener('lostpointercapture', cancel);
}

function moveByKey(rows, index, step) {
  if (!canManualSort.value) return;
  const target = rows[index + step];
  if (target && !moving.value) optimisticRequest({ type: 'reorder', id: rows[index].id, value: { targetId: target.id, after: step > 0 } });
}
function manageVersion(group) {
  if (busy.value) return;
  const { id, name, due, archived, tasks } = group;
  editor.value = { type: 'versionEdit', id, value: { name, due, archived }, tasks };
}
function scrollToDay(day, align = 'start') {
  const el = viewport.value;
  if (!el) return;
  const cell = el.querySelector(`.sc-calendar .sc-day[data-day="${day}"]`);
  if (!cell) return;
  const leftWidth = el.querySelector('.sc-calendar .sc-name')?.offsetWidth || 320;
  const cellLeft = cell.offsetLeft - leftWidth;
  if (align === 'center') {
    const visibleW = Math.max(0, el.clientWidth - leftWidth);
    el.scrollLeft = Math.max(0, cellLeft - visibleW / 2 + cell.offsetWidth / 2);
  } else {
    el.scrollLeft = Math.max(0, cellLeft);
  }
}
function setPeriod(day, { exitAll = false } = {}) {
  if (isAllSpan.value) {
    if (exitAll) {
      span.value = 14;
      first.value = weekStart(day);
      viewport.value?.scrollTo(0, 0);
    } else {
      nextTick(() => scrollToDay(day));
    }
    return;
  }
  first.value = weekStart(day);
  viewport.value?.scrollTo(0, 0);
}
function goToday() {
  if (!isAllSpan.value) {
    setPeriod(today.value);
    return;
  }
  if (today.value >= viewFirst.value && today.value <= viewLast.value) {
    scrollToDay(today.value, 'center');
  } else {
    span.value = 14;
    setPeriod(today.value);
  }
}
function changeSpan(value) {
  if (value === 'all') {
    nextTick(() => {
      if (today.value >= viewFirst.value && today.value <= viewLast.value && days.value.length > 21) {
        scrollToDay(today.value, 'center');
      } else {
        viewport.value?.scrollTo(0, 0);
      }
    });
    return;
  }
  const tasks = matching.value.flatMap(g => g.matches);
  if (tasks.length && !tasks.some(t => t.end >= first.value && t.start <= addDays(first.value, Number(value) - 1))) {
    const target = (today.value >= viewFirst.value && today.value <= viewLast.value) ? today.value : tasks[0].start;
    first.value = weekStart(target);
  }
  viewport.value?.scrollTo(0, 0);
}
function chooseVersion(value, keepPeriod = false) {
  if (value === 'new') {
    editor.value = { type: 'version', value: { name: '', due: viewLast.value } };
    return;
  }
  version.value = value;
  filter.value = query.value = '';
  if (keepPeriod || isAllSpan.value) {
    if (!keepPeriod && isAllSpan.value) nextTick(() => viewport.value?.scrollTo(0, 0));
    return;
  }
  const tasks = matching.value.flatMap(g => g.matches);
  setPeriod(today.value);
  if (tasks.length && !tasks.some(t => t.end >= viewFirst.value && t.start <= viewLast.value)) {
    const distance = t => today.value < t.start
      ? daysBetween(today.value, t.start)
      : today.value > t.end ? daysBetween(t.end, today.value) : 0;
    const nearest = tasks.reduce((a, b) => distance(a) <= distance(b) ? a : b);
    setPeriod(today.value > nearest.end ? nearest.end : nearest.start);
  }
}
const collapsed = ref(new Set());
watch([version, groupBy, person, query, filter, span, first], () => collapsed.value.clear());
function toggleGroup(key) {
  if (collapsed.value.has(key)) collapsed.value.delete(key);
  else collapsed.value.add(key);
}
function createTask(group, date) {
  if (busy.value || selected.value?.archived || group?.archived) return;
  const inView = today.value >= viewFirst.value && today.value <= viewLast.value;
  const start = date ?? (group?.week && !group.isCurrentWeek ? group.week : inView ? today.value : viewFirst.value);
  const status = group?.status || filter.value || 'todo';
  const versionId = group?.id ?? selected.value?.id ?? 0;
  editor.value = { type: 'task', value: {
    name: '', assignee: selectedName.value, versionId, start, end: start, status, progress: status === 'done' ? 100 : 0, note: '',
  } };
}
function editTask(task) {
  if (!busy.value) editor.value = { type: 'task', id: task.id, value: { ...task } };
}
async function revealTask(task) {
  if (!inRange(task)) setPeriod(task.start, { exitAll: true });
  const group = displayed.value.find(g => g.rows.some(row => row.id === task.id));
  if (group) collapsed.value.delete(group.key);
  await nextTick();
  const row = viewport.value?.querySelector(`[data-task="${task.id}"]`);
  if (!row) return;
  row.querySelector('.sc-edit')?.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (isAllSpan.value) scrollToDay(task.start, 'center');
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    for (const cell of row.children) {
      cell.animate([{ backgroundColor: 'var(--accent-soft)' }, { backgroundColor: 'var(--accent-soft)', offset: 0.35 }, {}], { duration: 1400 });
    }
  }
}
function closeEditor() {
  if (busy.value) return;
  editor.value = null;
  if (!error.value.includes('重新加载')) error.value = '';
}

function cleanError(e) {
  return (e?.message || '无法保存排期').replace(/^Error invoking remote method .*?: (?:\w*Error: )?/, '');
}

function triggerShake(taskId) {
  clearTimeout(shakeTimer);
  shakingTaskId.value = null;
  requestAnimationFrame(() => {
    shakingTaskId.value = taskId;
    shakeTimer = setTimeout(() => { shakingTaskId.value = null; }, 380);
  });
}

/**
 * 乐观更新（状态/进度/改期/排序）：
 * 0ms 本地立即呈现结果，后台串行落盘；失败时原地回滚、整行 6px 微抖并提供就地重试。
 */
function optimisticRequest(action) {
  if (!board.value || busy.value) return;
  const prevBoard = board.value;
  const sendRevision = prevBoard.revision;
  let optimistic;
  try {
    optimistic = changeSchedule(prevBoard, { ...action, revision: sendRevision });
  } catch (e) {
    error.value = cleanError(e);
    triggerShake(action.id);
    return;
  }
  error.value = '';
  if (failedRow.value?.id === action.id) failedRow.value = null;
  board.value = optimistic;
  freshLoad.value = false;

  writeChain = writeChain.then(async () => {
    try {
      const synced = await window.api.schedule({ ...action, root: props.root, revision: sendRevision });
      lastConfirmedBoard.value = synced;
      if (synced.revision >= (board.value?.revision ?? 0)) board.value = synced;
    } catch (e) {
      const msg = cleanError(e);
      board.value = lastConfirmedBoard.value || prevBoard;
      triggerShake(action.id);
      failedRow.value = { id: action.id, action, message: msg };
      error.value = msg;
    }
  });
}

function retryFailedRow() {
  const failed = failedRow.value;
  if (!failed) return;
  failedRow.value = null;
  if (failed.message.includes('重新加载')) {
    void request({ type: 'load' });
  } else {
    optimisticRequest(failed.action);
  }
}

async function request(action) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  failedRow.value = null;
  const isInitial = action.type === 'load' && !board.value;
  if (isInitial) initialLoading.value = true;
  if (action.type === 'load' && board.value) startReloadSpin();
  try {
    await writeChain;
    const data = await window.api.schedule({ ...action, root: props.root, revision: board.value?.revision });
    lastConfirmedBoard.value = data;
    board.value = data;
    editor.value = null;
    if (isInitial) freshLoad.value = true;
    if (action.type === 'version') chooseVersion(data.revision, true);
    if (action.type === 'versionArchive') chooseVersion(action.value ? -1 : action.id, true);
    if (action.type === 'versionDelete') chooseVersion(0, true);
    if (action.type === 'load' && version.value !== -1 && !selected.value) chooseVersion(-1);
    if (action.type === 'task') {
      const t = data.tasks.find(t => t.id === (action.id ?? data.taskSeq));
      if (version.value !== -1) version.value = t.versionId;
      filter.value = query.value = '';
      if (!matchesPerson(t)) person.value = '';
      freshLoad.value = false;
      await revealTask(t);
    }
  } catch (e) {
    error.value = cleanError(e);
  } finally {
    busy.value = false;
    initialLoading.value = false;
    stopReloadSpin();
  }
}

async function commitAiImport({ payload, warnings = [], onSuccess, onFailure }) {
  if (busy.value || !board.value) return;
  busy.value = true;
  error.value = '';
  failedRow.value = null;
  try {
    await writeChain;
    const prevTaskSeq = board.value?.taskSeq ?? 0;
    const prevVersionCount = board.value?.versions?.length ?? 0;
    const data = await window.api.schedule({
      type: 'importBatch',
      root: props.root,
      revision: board.value?.revision,
      value: payload,
    });
    lastConfirmedBoard.value = data;
    board.value = data;
    freshLoad.value = true;
    aiImportOpen.value = false;
    onSuccess?.();

    const addedTasks = data.tasks.filter(t => t.id > prevTaskSeq);
    const addedVersions = data.versions.slice(prevVersionCount);
    const targetVersions = [...new Set(addedTasks.map(t => t.versionId))];
    if (version.value !== -1 && (targetVersions.length > 1 || (targetVersions.length === 1 && targetVersions[0] !== version.value))) {
      version.value = targetVersions.length === 1 ? targetVersions[0] : -1;
    }
    filter.value = query.value = '';
    if (addedTasks.some(t => !matchesPerson(t))) person.value = '';
    if (addedTasks.length) await revealTask(addedTasks[0]);

    let message;
    if (addedVersions.length) {
      const names = addedVersions.map(v => v.name).slice(0, 3).join('、') + (addedVersions.length > 3 ? ' 等' : '');
      message = `已导入 ${addedTasks.length} 项任务，新建 ${addedVersions.length} 个版本（${names}）`;
    } else if (targetVersions.length === 1) {
      const targetName = targetVersions[0] === 0
        ? '未分配'
        : (data.versions.find(v => v.id === targetVersions[0])?.name || '对应版本');
      message = `已导入 ${addedTasks.length} 项任务到「${targetName}」`;
    } else {
      message = `已导入 ${addedTasks.length} 项任务到对应版本`;
    }
    if (warnings.length) message += ` · ${warnings[0]}`;
    showToast(message, warnings.length ? 4600 : 3200, null, 'success');
  } catch (e) {
    const msg = cleanError(e);
    if (onFailure) onFailure(msg);
    else error.value = msg;
  } finally {
    busy.value = false;
  }
}

let timer;
onMounted(() => {
  if (props.root) request({ type: 'load' });
  timer = setInterval(() => { today.value = localDay(); }, 30000);
});
onUnmounted(() => {
  stopDrag?.();
  stopResize?.();
  vpObserver?.disconnect();
  vpObserver = null;
  clearInterval(timer);
  clearTimeout(shakeTimer);
  Object.assign(savedView, {
    root: props.root, version: version.value, first: first.value,
    span: span.value, filter: filter.value, person: person.value, query: query.value,
    groupBy: groupBy.value, sortBy: sortBy.value, leftWidth: leftWidth.value,
  });
});
</script>

<template>
  <main class="detail-panel schedule" data-testid="schedule-panel">
    <TitleBar>
      <button class="btn-icon menu-btn" title="切换侧栏 (Ctrl+\)" :aria-expanded="S.sidebarOpen" @click="S.sidebarOpen = !S.sidebarOpen">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="2" y="3" width="16" height="14" rx="2.5"/><path d="M7.5 3v14"/></svg>
      </button>
      <div class="crumb">
        <span v-if="projectName" class="crumb-proj" :title="root">{{ projectName }}</span>
        <span v-if="projectName" class="crumb-sep" aria-hidden="true">/</span>
        <strong class="crumb-title sc-title">任务排期</strong>
        <span class="crumb-tag">项目排期</span>
      </div>
      <div class="detail-actions">
        <button v-if="board && !selected?.archived" class="btn-primary sc-create" data-testid="schedule-create"
                :disabled="busy" aria-haspopup="dialog" @click="createTask()">
          <i class="sc-plus" aria-hidden="true" />新建任务
        </button>
        <button v-if="board" class="btn-icon" title="重新加载排期" aria-label="重新加载排期" :disabled="busy" @click="request({ type: 'load' })">
          <svg :class="{ 'spin-icon': reloadSpinning }" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M16.5 8A6.5 6.5 0 1 0 17 12" /><path d="M17 4v4h-4" />
          </svg>
        </button>
        <button class="btn-icon" title="关闭排期看板" aria-label="关闭排期看板" @click="S.scheduleOpen = false">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l12 12M4 16 16 4"/></svg>
        </button>
      </div>
    </TitleBar>
    <div v-if="!root" class="sc-empty">
      <svg class="sc-empty-svg" viewBox="0 0 120 84" fill="none" aria-hidden="true">
        <rect x="14" y="16" width="92" height="54" rx="8" stroke="var(--border)" stroke-width="1.5" />
        <path d="M14 32h92M46 32v38" stroke="var(--border)" stroke-width="1.2" />
        <rect x="54" y="42" width="32" height="8" rx="4" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.2" />
        <rect x="64" y="56" width="24" height="8" rx="4" fill="var(--bg-hover)" />
      </svg>
      <h3>请选择项目</h3>
      <p>任务排期保存在项目目录下的 .MaiLuo/schedule.json 中。</p>
      <button class="btn-primary" data-testid="schedule-config" @click="S.configOpen = true">选择项目</button>
    </div>
    <div v-if="error && !editor" class="sc-error" role="alert">
      <span>{{ error }}</span>
      <button v-if="failedRow" class="btn-secondary btn-sm" @click="retryFailedRow">{{ failedRow.message.includes('重新加载') ? '重新加载' : '重试' }}</button>
      <button v-else class="btn-secondary btn-sm" @click="request({ type: 'load' })">重新加载</button>
    </div>

    <!-- 300ms 延迟结构骨架屏：避免首屏白屏和快加载闪屏 -->
    <div v-if="!board && showSkeleton" class="sc-skeleton" aria-busy="true" aria-label="正在加载排期看板">
      <div class="sc-sk-bar"><span class="sk-line w35" /><span class="sk-line w20" /></div>
      <div class="sc-sk-head"><span class="sk-line w25" /><span class="sk-line w60" /></div>
      <div v-for="n in 5" :key="n" class="sc-sk-row">
        <span class="sk-line" :style="{ width: `${48 + (n * 11) % 36}%` }" />
        <span class="sk-line sc-sk-pill" :style="{ width: `${18 + (n * 13) % 34}%`, marginLeft: `${(n * 9) % 32}%` }" />
      </div>
    </div>

    <template v-else-if="board">
      <div class="sc-tools">
        <h2 :title="rangeHeading">
          <span class="sc-range-full">{{ rangeHeading }}</span>
          <span class="sc-range-short">{{ viewFirst.slice(5).replace('-', '/') }} – {{ viewLast.slice(5).replace('-', '/') }}</span>
        </h2>
        <small v-if="isAllSpan" class="sc-span-meta">共 {{ days.length }} 天<template v-if="allBounds.clipped"> · 已截取前 {{ MAX_ALL_DAYS }} 天</template></small>
        <button v-for="dir in isAllSpan ? [] : [-1, 1]" :key="dir" class="btn-icon" :disabled="dir < 0 ? !canPrev : !canNext" :title="dir < 0 ? '上一个周期' : '下一个周期'" @click="setPeriod(addDays(viewFirst, Number(span) * dir))">
          <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.6" fill="none"><path :d="dir < 0 ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5'"/></svg>
        </button>
        <button class="btn-secondary" @click="goToday">今天</button>
        <AppSelect v-model="span" size="sm" test-id="schedule-span" aria-label="时间范围" :options="ranges" @change="changeSpan" />
        <AppSelect class="sc-version" :disabled="busy" size="sm" test-id="schedule-version" aria-label="切换版本" placement="bottom-end" :menu-min-width="200" :model-value="version" :options="versionOptions" @change="chooseVersion" />
        <button type="button" class="btn-secondary sc-ai-btn" data-testid="schedule-ai-open"
                :disabled="busy" title="粘贴计划、会议纪要或任务清单，由 AI 自动分析并归入对应版本"
                @click="aiImportOpen = true">
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M10 2.5 11.7 8.3 17.5 10l-5.8 1.7L10 17.5l-1.7-5.8L2.5 10l5.8-1.7L10 2.5Z" />
          </svg>
          AI 导入
        </button>
        <ScheduleExport :board="board" :project-name="projectName" :version-id="version" :version-name="selected?.name || '全部版本'" :disabled="busy" />
      </div>
      <div ref="tabsRef" class="sc-tabs">
        <span class="sc-tabs-indicator" :class="{ 'is-ready': tabIndicatorReady }" :style="tabIndicatorStyle" aria-hidden="true" />
        <button v-for="tab in tabs" :key="tab.value" :aria-pressed="filter === tab.value" @click="filter = tab.value">{{ tab.label }} <span>{{ counts[tab.value] }}</span></button>
        <div class="sc-tabs-right">
          <AppSelect v-model="person" size="sm" test-id="schedule-person" aria-label="按分配人筛选"
                     class="sc-person" :class="{ filtered: person }" :menu-min-width="160" :options="people" />
          <AppSelect v-model="groupBy" size="sm" test-id="schedule-group" aria-label="分组方式" :menu-min-width="112" :options="groupOptions" />
          <AppSelect v-model="sortBy" size="sm" test-id="schedule-sort" aria-label="排序方式" :menu-min-width="124" :options="sortOptions" />
          <input v-model="query" type="search" aria-label="搜索任务或分配人" placeholder="任务或分配人" />
        </div>
      </div>
      <div ref="viewport" class="sc-viewport">
        <div class="sc-sheet" :class="{ 'is-all': isAllSpan, 'is-dense': isAllSpan && days.length > 21, 'is-auto-order': !canManualSort }" :style="sheetStyle">
          <div class="sc-resize-guide" aria-hidden="true" />
          <div class="sc-line sc-calendar">
            <div class="sc-name">
              <span class="sc-h-name">任务名称</span>
              <div class="sc-name-resizer" data-testid="schedule-name-resizer" role="separator"
                   aria-orientation="vertical" aria-label="调整任务名称列宽度"
                   :aria-valuemin="MIN_LEFT_WIDTH" :aria-valuemax="MAX_LEFT_WIDTH"
                   :aria-valuenow="effectiveLeftWidth ?? 320" tabindex="0"
                   title="左右拖动调整任务名称列宽，双击恢复默认"
                   @dragstart.prevent @pointerdown="beginColResize" @dblclick.prevent="resetLeftWidth"
                   @keydown="resizeByKey" />
              <span class="sc-h-status">状态</span>
              <span class="sc-h-progress">进度</span>
            </div>
            <div class="sc-days">
              <button v-for="d in days" :key="d.day" class="sc-day" :class="d.classes" :data-day="d.day"
                      :disabled="busy || selected?.archived" :title="selected?.archived ? d.description : `${d.description} · 新建任务`"
                      :aria-label="selected?.archived ? d.description : `${d.description}，新建任务`" @click="createTask(null, d.day)">
                <span>{{ d.label }}</span><b>{{ d.number }}</b>
                <small v-if="d.badge" aria-hidden="true">{{ d.badge }}</small>
              </button>
            </div>
          </div>
          <section v-for="g in displayed" :key="g.key">
            <div class="sc-release">
              <div class="sc-release-inner">
                <button v-if="g.rows.length" class="sc-fold" :aria-expanded="!collapsed.has(g.key)"
                        :aria-label="`${collapsed.has(g.key) ? '展开' : '收起'}${g.name}`" @click="toggleGroup(g.key)">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
                </button>
                <button v-if="g.kind === 'version' && version === -1" class="sc-release-link" :title="g.name" :disabled="busy" @click="chooseVersion(g.id)">{{ g.name }}<span>›</span></button>
                <strong v-else class="sc-release-name" :class="{ 'has-dot': g.kind === 'status' }" :title="g.name">
                  <i v-if="g.kind === 'status'" class="sc-group-dot" :class="g.status" aria-hidden="true" />
                  {{ g.name }}
                  <em v-if="g.isCurrentWeek" class="sc-week-badge">本周</em>
                </strong>
                <progress v-if="g.kind === 'status'" :value="g.rows.length" :max="counts[filter] || 1" aria-label="任务占比" />
                <progress v-else :value="g.done" :max="g.tasks.length || 1" aria-label="完成进度" />
                <span v-if="g.kind === 'status'">{{ g.rows.length }} 项</span>
                <span v-else>已完成 {{ g.done }} / {{ g.tasks.length }}</span>
                <span v-if="g.risk" class="sc-risk">{{ g.risk }} 项超出交付日</span>
                <span class="sc-due" :title="g.due">
                  <template v-if="g.kind === 'version'">{{ g.due ? `计划交付　${dateLabel(g.due)}` : '待确定版本' }}</template>
                  <template v-else-if="g.kind === 'week'">按周自动分组</template>
                  <template v-else-if="g.kind === 'status'">按状态自动分组</template>
                  <template v-else>平铺视图</template>
                </span>
                <span v-if="g.archived || selected?.archived">已归档</span>
                <button v-else class="sc-add" :disabled="busy" data-testid="schedule-add" aria-haspopup="dialog"
                        :title="`在「${g.name}」中新建任务`" @click="createTask(g)">
                  <i class="sc-plus" aria-hidden="true" />新建任务
                </button>
                <button v-if="g.kind === 'version' && g.id" class="sc-manage" :disabled="busy" title="管理版本" :aria-label="`管理版本 ${g.name}`" data-testid="schedule-manage" @click="manageVersion(g)">
                  <svg width="18" height="16" viewBox="0 0 18 16" fill="currentColor" aria-hidden="true"><circle v-for="x in [3,9,15]" :key="x" :cx="x" cy="8" r="1.3"/></svg>
                </button>
              </div>
            </div>
            <div v-if="!g.rows.length" class="sc-version-empty">
              {{ g.tasks.length ? '当前筛选或日期范围内没有任务' : '当前版本暂无任务' }}
            </div>
            <TransitionGroup v-if="!collapsed.has(g.key)" name="list-flip" tag="div">
              <div v-for="(t, index) in g.rows" :key="t.id" class="sc-line sc-task" :data-task="t.id"
                   :style="freshLoad ? { '--stagger-i': index } : undefined"
                   :class="[
                     t.status,
                     {
                       selected: editor?.type === 'task' && editor.id === t.id,
                       moving: moving === t.id,
                       'is-shaking': shakingTaskId === t.id,
                       'stagger-in': freshLoad,
                     },
                     insertion?.targetId === t.id && (insertion.after ? 'insert-after' : 'insert-before')
                   ]">
                <div class="sc-name">
                  <button class="sc-grip" :title="canManualSort ? '拖动排序，或按 ↑ ↓ 调整位置' : '切回「按版本 + 手动顺序」可拖动排序'" :aria-label="`调整${t.name}的顺序`"
                          :disabled="!canManualSort || busy || g.rows.length < 2" @pointerdown="beginDrag($event, t)"
                          @keydown.up.prevent="moveByKey(g.rows, index, -1)" @keydown.down.prevent="moveByKey(g.rows, index, 1)">
                    <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor" aria-hidden="true">
                      <circle v-for="n in 6" :key="n" :cx="n % 2 ? 4.5 : 9.5" :cy="4 + Math.floor((n - 1) / 2) * 5" r="1.25" />
                    </svg>
                  </button>
                  <button class="sc-edit" :title="`${t.name} · ${t.assignee || '未指派'} · ${versionMap.get(t.versionId)?.name || '未分配'}`" @click="editTask(t)">
                    <small>T{{ t.id }}</small>
                    <span>{{ t.name }}</span>
                    <em class="sc-assignee" :title="t.assignee || '未指派'">
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
                        <circle cx="8" cy="5" r="2.7" /><path d="M3 14a5 5 0 0 1 10 0" />
                      </svg>
                      {{ t.assignee || '未指派' }}
                      <i v-if="t.images?.length" class="sc-image-count" :title="`${t.images.length} 张图片`" :aria-label="`${t.images.length} 张图片`">
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
                          <rect x="1.5" y="2" width="13" height="12" rx="2" /><circle cx="5.5" cy="6" r="1" /><path d="m2 12 4-3 2 2 3-4 3 4" />
                        </svg>{{ t.images.length }}
                      </i>
                    </em>
                    <em v-if="groupBy !== 'version' && version === -1" class="sc-task-ver">{{ versionMap.get(t.versionId)?.name || '未分配' }}</em>
                  </button>
                  <button v-if="failedRow?.id === t.id" type="button" class="sc-row-retry" title="保存失败，点击重试" @click.stop="retryFailedRow">重试</button>
                  <div class="sc-name-resizer is-row" aria-hidden="true" title="左右拖动调整任务名称列宽，双击恢复默认"
                       @dragstart.prevent @pointerdown="beginColResize" @dblclick.prevent="resetLeftWidth" />
                  <AppSelect class="sc-status" size="sm" :aria-label="`${t.name}，修改状态`" :model-value="t.status" :options="states" :disabled="busy" @change="optimisticRequest({ type: 'status', id: t.id, value: $event })" />
                  <ScheduleProgress :task="t" :busy="busy" @save="optimisticRequest({ type: 'progress', id: t.id, value: $event })" />
                </div>
                <div class="sc-days" :style="trackStyle">
                  <ScheduleBar :task="t" :first="viewFirst" :last="days[days.length - 1].day" :today="today" :due="g.kind === 'version' ? g.due : versionMap.get(t.versionId)?.due" :busy="busy"
                               @edit="editTask(t)" @preview="dragRange = $event" @save="optimisticRequest({ type: 'dates', id: t.id, value: $event })" />
                </div>
              </div>
            </TransitionGroup>
          </section>
        </div>
        <div v-if="!counts[filter] && !displayed.length" class="sc-empty">
          <svg class="sc-empty-svg" viewBox="0 0 120 84" fill="none" aria-hidden="true">
            <rect x="14" y="16" width="92" height="54" rx="8" stroke="var(--border)" stroke-width="1.5" />
            <path d="M14 32h92M46 32v38" stroke="var(--border)" stroke-width="1.2" />
            <rect x="54" y="42" width="32" height="8" rx="4" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.2" />
            <rect x="64" y="56" width="24" height="8" rx="4" fill="var(--bg-hover)" />
          </svg>
          <h3>{{ board.tasks.length ? '当前范围内没有匹配的任务' : '还没有排期任务' }}</h3>
          <p v-if="!board.tasks.length">可以直接创建任务、在版本下拉框中新建版本，或粘贴计划由 AI 一键导入。</p>
          <div v-if="version === -1" class="sc-empty-actions">
            <button class="btn-primary sc-create" data-testid="schedule-empty-add" :disabled="busy" @click="createTask()"><i class="sc-plus" aria-hidden="true" />新建任务</button>
            <button class="btn-secondary" data-testid="schedule-empty-ai" @click="aiImportOpen = true">AI 一键导入</button>
          </div>
        </div>
      </div>
      <div v-if="outside.earlier || outside.later" class="sc-jump">
        <button v-if="outside.earlier" class="btn-ghost" @click="setPeriod(outside.earlier.end, { exitAll: true })">‹ 更早的任务{{ version === -1 ? ` · ${outside.earlier.groupName}` : '' }} · {{ outside.earlier.end }}</button>
        <button v-if="outside.later" class="btn-ghost" @click="setPeriod(outside.later.start, { exitAll: true })">后续任务{{ version === -1 ? ` · ${outside.later.groupName}` : '' }} · {{ outside.later.start }} ›</button>
      </div>
      <footer class="sc-legend">
        <span v-for="s in states" :key="s.value" :class="s.value">{{ s.label }}</span>
        <span class="sc-project" :title="root">{{ projectName }}</span>
        <strong class="sc-working-days">{{ workdaysBetween(viewFirst, viewLast) }} 个工作日</strong>
        <small v-if="estimated" class="sc-risk">未收录年份仅按周末估算</small>
        <time>北京时间 {{ today }}</time>
      </footer>
      <ScheduleEditor :root="root" :editor="editor" :versions="versions" :busy="busy" :error="error" @close="closeEditor" @save="request" @reload="request({ type: 'load' })" />
      <ScheduleAiImport
        :open="aiImportOpen"
        :root="root"
        :board="board"
        :active-version-id="version"
        :today="today"
        :period="{ first: viewFirst, last: viewLast }"
        :committing="busy"
        @close="aiImportOpen = false"
        @commit="commitAiImport"
      />
    </template>
  </main>
</template>
