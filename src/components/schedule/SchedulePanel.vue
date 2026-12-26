<script>
const savedView = { root: '', version: -1, first: '', span: 14, filter: '', query: '' };
</script>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { MAX_DAY, MIN_DAY, addDays, daysBetween, localDay, taskStates, weekStart } from '../../../shared/schedule.mjs';
import { S } from '../../store.js';
import TitleBar from '../TitleBar.vue';
import AppSelect from '../AppSelect.vue';
import ScheduleBar from './ScheduleBar.vue';
import ScheduleProgress from './ScheduleProgress.vue';
import ScheduleEditor from './ScheduleEditor.vue';
import ScheduleExport from './ScheduleExport.vue';
import '../../styles/schedule.css';

const props = defineProps({ root: { type: String, default: '' } });
const projectName = computed(() => props.root.split(/[\\/]/).filter(Boolean).pop() || props.root);
const board = shallowRef(null);
const editor = ref(null);
const error = ref('');
const busy = ref(false);
const today = ref(localDay());
const restore = !!props.root && savedView.root === props.root;
const first = ref(restore && savedView.first ? savedView.first : weekStart(today.value));
const span = ref(restore ? savedView.span : 14);
const version = ref(restore ? savedView.version : -1);
const filter = ref(restore ? savedView.filter : '');
const query = ref(restore ? savedView.query : '');
const viewport = ref(null);
const states = Object.entries(taskStates).map(([value, label]) => ({ value, label }));
const tabs = [{ value: '', label: '全部任务' }, ...states];
const ranges = [{ value: 14, label: '双周' }, { value: 7, label: '单周' }];
const unassigned = { id: 0, name: '未分配', due: null };
const versions = computed(() => [...board.value.versions, unassigned]);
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
const last = computed(() => addDays(first.value, span.value - 1));
const canPrev = computed(() => first.value > MIN_DAY);
const canNext = computed(() => last.value < MAX_DAY);
const dateLabel = day => `${Number(day.slice(5, 7))}月${Number(day.slice(8))}日`;
const days = computed(() => {
  const list = [];
  for (let index = 0; index < span.value; index++) {
    const day = addDays(first.value, index);
    if (index > 0 && day === list[index - 1].day) break;
    const dow = new Date(day).getUTCDay();
    const isToday = day === today.value;
    const due = day === selected.value?.due;
    list.push({
      day, classes: { weekend: dow === 0 || dow === 6, due, today: isToday },
      label: isToday && due ? '今·交付' : isToday ? '今天' : due ? '交付' : '周' + '日一二三四五六'[dow],
      number: day.endsWith('-01') ? dateLabel(day) : Number(day.slice(8)),
    });
  }
  return list;
});
const groups = computed(() => {
  const map = new Map(versions.value.map(v => [v.id, { ...v, tasks: [], done: 0, risk: 0 }]));
  for (const t of board.value.tasks) {
    const group = map.get(t.versionId);
    group.tasks.push(t);
    if (t.status === 'done') group.done++;
    if (group.due && t.status !== 'done' && t.end > group.due) group.risk++;
  }
  return [...map.values()];
});
const inRange = t => t.end >= first.value && t.start <= last.value;
const matching = computed(() => {
  const search = query.value.trim().toLowerCase();
  return groups.value.filter(g => version.value === -1 ? !g.archived : g.id === version.value).map(g => ({
    ...g, matches: g.tasks.filter(t => t.name.toLowerCase().includes(search)),
  }));
});
const counts = computed(() => {
  const result = Object.fromEntries(tabs.map(t => [t.value, 0]));
  for (const g of matching.value) for (const t of g.matches.filter(inRange)) { result[t.status]++; result['']++; }
  return result;
});
const displayed = computed(() => matching.value.map(g => ({
  ...g, rows: g.matches.filter(t => inRange(t) && (!filter.value || t.status === filter.value)),
})).filter(g => g.rows.length || version.value !== -1 || (!g.tasks.length && g.id && !filter.value && !query.value)));

const outside = computed(() => {
  const tasks = matching.value.flatMap(g => g.matches.map(t => ({ ...t, groupName: g.name })))
    .filter(t => !inRange(t) && (!filter.value || t.status === filter.value));
  return {
    earlier: tasks.filter(t => t.end < first.value).sort((a,b) => b.end.localeCompare(a.end))[0],
    later: tasks.filter(t => t.start > last.value).sort((a,b) => a.start.localeCompare(b.start))[0],
  };
});
const moving = ref(null);
const insertion = ref(null);
let stopDrag;
function beginDrag(event, task) {
  if (busy.value || event.button !== 0 || !event.isPrimary || stopDrag) return;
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
    if (value) request({ type: 'reorder', id: task.id, value: { ...value } });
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
onUnmounted(() => stopDrag?.());
function moveByKey(rows, index, step) {
  const target = rows[index + step];
  if (target && !moving.value) request({ type: 'reorder', id: rows[index].id, value: { targetId: target.id, after: step > 0 } });
}
function manageVersion(group) {
  if (busy.value) return;
  const { id, name, due, archived, tasks } = group;
  editor.value = { type: 'versionEdit', id, value: { name, due, archived }, tasks };
}
function setPeriod(day) {
  first.value = weekStart(day);
  viewport.value?.scrollTo(0, 0);
}
function chooseVersion(value, keepPeriod = false) {
  if (value === 'new') {
    editor.value = { type: 'version', value: { name: '', due: last.value } };
    return;
  }
  version.value = value;
  filter.value = query.value = '';
  if (keepPeriod) return;
  const tasks = matching.value.flatMap(g => g.tasks);
  setPeriod(today.value);
  if (tasks.length && !tasks.some(t => t.end >= first.value && t.start <= last.value)) {
    const distance = t => today.value < t.start
      ? daysBetween(today.value, t.start)
      : today.value > t.end ? daysBetween(t.end, today.value) : 0;
    const nearest = tasks.reduce((a, b) => distance(a) <= distance(b) ? a : b);
    setPeriod(today.value > nearest.end ? nearest.end : nearest.start);
  }
}
function openTask(versionId, task) {
  if (busy.value) return;
  const day = today.value >= first.value && today.value <= last.value ? today.value : first.value;
  editor.value = { type: 'task', id: task?.id, value: task ? { ...task } : {
    name: '', versionId, start: day, end: day, status: 'todo', progress: 0, note: '',
  } };
}
function closeEditor() {
  if (busy.value) return;
  editor.value = null;
  if (!error.value.includes('重新加载')) error.value = '';
}
async function request(action) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const data = await window.api.schedule({ ...action, root: props.root, revision: board.value?.revision });
    board.value = data;
    editor.value = null;
    if (action.type === 'version') chooseVersion(data.revision, true);
    if (action.type === 'versionArchive') chooseVersion(action.value ? -1 : action.id, true);
    if (action.type === 'versionDelete') chooseVersion(0, true);
    if (action.type === 'load' && version.value !== -1 && !selected.value) chooseVersion(-1);
    if (action.type === 'task') {
      const t = data.tasks.find(t => t.id === (action.id ?? data.taskSeq));
      if (version.value !== -1) version.value = t.versionId;
      filter.value = query.value = '';
      if (t.end < first.value || t.start > last.value) setPeriod(t.start);
      await nextTick();
      viewport.value?.querySelector(`[data-task="${t.id}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  } catch (e) {
    error.value = (e.message || '无法保存排期').replace(/^Error invoking remote method .*?: (?:\w*Error: )?/, '');
  } finally { busy.value = false; }
}
let timer;
onMounted(() => {
  if (props.root) request({ type: 'load' });
  timer = setInterval(() => { today.value = localDay(); }, 30000);
});
onUnmounted(() => {
  clearInterval(timer);
  Object.assign(savedView, {
    root: props.root, version: version.value, first: first.value,
    span: span.value, filter: filter.value, query: query.value,
  });
});
</script>

<template>
  <main class="detail-panel schedule" data-testid="schedule-panel">
    <TitleBar>
      <button class="btn-icon" title="切换侧栏" :aria-expanded="S.sidebarOpen" @click="S.sidebarOpen = !S.sidebarOpen">
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2" y="3" width="16" height="14" rx="2.5"/><path d="M7.5 3v14"/></svg>
      </button>
      <strong class="sc-title">任务排期</strong>
      <button class="btn-icon" title="关闭排期看板" @click="S.scheduleOpen = false">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l12 12M4 16 16 4"/></svg>
      </button>
    </TitleBar>
    <div v-if="!root" class="sc-empty">
      <h3>请选择项目</h3>
      <p>任务排期保存在项目目录下的 .MaiLuo/schedule.json 中。</p>
      <button class="btn-secondary" data-testid="schedule-config" @click="S.configOpen = true">选择项目</button>
    </div>
    <div v-if="error && !editor" class="sc-error" role="alert">{{ error }} <button class="btn-ghost" @click="request({ type: 'load' })">重新加载</button></div>
    <template v-if="board">
      <div class="sc-tools">
        <h2>{{ dateLabel(first) }} – {{ dateLabel(last) }}</h2>
        <button v-for="dir in [-1, 1]" :key="dir" class="btn-icon" :disabled="dir < 0 ? !canPrev : !canNext" :title="dir < 0 ? '上一个周期' : '下一个周期'" @click="setPeriod(addDays(first, span * dir))">
          <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.6" fill="none"><path :d="dir < 0 ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5'"/></svg>
        </button>
        <button class="btn-secondary" @click="setPeriod(today)">今天</button>
        <AppSelect v-model="span" size="sm" aria-label="时间范围" :options="ranges" @change="setPeriod(first)" />
        <AppSelect class="sc-version" :disabled="busy" size="sm" test-id="schedule-version" aria-label="切换版本" placement="bottom-end" :menu-min-width="200" :model-value="version" :options="versionOptions" @change="chooseVersion" />
        <ScheduleExport :board="board" :project-name="projectName" :version-id="version" :version-name="selected?.name || '全部版本'" :disabled="busy" />
      </div>
      <div class="sc-tabs">
        <button v-for="tab in tabs" :key="tab.value" :aria-pressed="filter === tab.value" @click="filter = tab.value">{{ tab.label }} <span>{{ counts[tab.value] }}</span></button>
        <input v-model="query" type="search" aria-label="搜索任务" placeholder="搜索任务" />
      </div>
      <div ref="viewport" class="sc-viewport">
        <div class="sc-sheet" :style="{ '--days': days.length }">
          <div class="sc-line sc-calendar">
            <div class="sc-name">任务名称<span>状态</span><span>进度</span></div>
            <div class="sc-days">
              <div v-for="d in days" :key="d.day" class="sc-day" :class="d.classes" :title="d.day"><span>{{ d.label }}</span><b>{{ d.number }}</b></div>
            </div>
          </div>
          <section v-for="g in displayed" :key="g.id">
            <div class="sc-release">
              <button v-if="version === -1" :title="g.name" :disabled="busy" @click="chooseVersion(g.id)">{{ g.name }}<span>›</span></button>
              <strong v-else class="sc-release-name" :title="g.name">{{ g.name }}</strong>
              <progress :value="g.done" :max="g.tasks.length || 1" aria-label="完成进度" />
              <span>已完成 {{ g.done }} / {{ g.tasks.length }}</span>
              <span v-if="g.risk" class="sc-risk">{{ g.risk }} 项超出交付日</span>
              <span class="sc-due" :title="g.due">{{ g.due ? `计划交付　${dateLabel(g.due)}` : '待确定版本' }}</span>
              <span v-if="g.archived">已归档</span>
              <button v-else class="sc-add" :disabled="busy" data-testid="schedule-add" @click="openTask(g.id)">＋ 新建任务</button>
              <button v-if="g.id" class="sc-manage" :disabled="busy" title="管理版本" :aria-label="`管理版本 ${g.name}`" data-testid="schedule-manage" @click="manageVersion(g)">
                <svg width="18" height="16" viewBox="0 0 18 16" fill="currentColor" aria-hidden="true"><circle v-for="x in [3,9,15]" :key="x" :cx="x" cy="8" r="1.3"/></svg>
              </button>
            </div>
            <div v-if="!g.rows.length" class="sc-version-empty">
              {{ g.tasks.length ? '当前筛选或日期范围内没有任务' : '当前版本暂无任务' }}
            </div>
            <div v-for="(t, index) in g.rows" :key="t.id" class="sc-line sc-task" :data-task="t.id"
                 :class="[t.status, { selected: editor?.type === 'task' && editor.id === t.id, moving: moving === t.id },
                          insertion?.targetId === t.id && (insertion.after ? 'insert-after' : 'insert-before')]">
              <div class="sc-name">
                <button class="sc-grip" title="拖动排序，或按 ↑ ↓ 调整位置" :aria-label="`调整${t.name}的顺序`"
                        :disabled="busy || g.rows.length < 2" @pointerdown="beginDrag($event, t)"
                        @keydown.up.prevent="moveByKey(g.rows, index, -1)" @keydown.down.prevent="moveByKey(g.rows, index, 1)">
                  <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor" aria-hidden="true">
                    <circle v-for="n in 6" :key="n" :cx="n % 2 ? 4.5 : 9.5" :cy="4 + Math.floor((n - 1) / 2) * 5" r="1.25" />
                  </svg>
                </button>
                <button class="sc-edit" :title="t.name" @click="openTask(g.id, t)"><small>T{{ t.id }}</small><span>{{ t.name }}</span></button>
                <AppSelect class="sc-status" size="sm" :aria-label="`${t.name}，修改状态`" :model-value="t.status" :options="states" :disabled="busy" @change="request({ type: 'status', id: t.id, value: $event })" />
                <ScheduleProgress :task="t" :busy="busy" @save="request({ type: 'progress', id: t.id, value: $event })" />
              </div>
              <div class="sc-days">
                <div v-for="(d, i) in days" :key="d.day" class="sc-day" :class="d.classes" :style="{ gridArea: `1 / ${i + 1}` }" />
                <ScheduleBar :task="t" :first="first" :last="days[days.length - 1].day" :today="today" :due="g.due" :busy="busy"
                             @edit="openTask(g.id, t)" @save="request({ type: 'dates', id: t.id, value: $event })" />
              </div>
            </div>
          </section>
        </div>
        <div v-if="!counts[filter] && !displayed.length" class="sc-empty">
          <h3>{{ board.tasks.length ? '当前范围内没有匹配的任务' : '还没有排期任务' }}</h3>
          <p v-if="!board.tasks.length">可以直接创建任务，也可以先在版本下拉框中新建版本。</p>
          <button v-if="version === -1" class="btn-secondary" data-testid="schedule-empty-add" @click="openTask(0)">＋ 新建任务</button>
        </div>
      </div>
      <div v-if="outside.earlier || outside.later" class="sc-jump">
        <button v-if="outside.earlier" class="btn-ghost" @click="setPeriod(outside.earlier.end)">‹ 更早的任务{{ version === -1 ? ` · ${outside.earlier.groupName}` : '' }} · {{ outside.earlier.end }}</button>
        <button v-if="outside.later" class="btn-ghost" @click="setPeriod(outside.later.start)">后续任务{{ version === -1 ? ` · ${outside.later.groupName}` : '' }} · {{ outside.later.start }} ›</button>
      </div>
      <footer class="sc-legend">
        <span v-for="s in states" :key="s.value" :class="s.value">{{ s.label }}</span>
        <span class="sc-project" :title="root">{{ projectName }}</span>
        <time>{{ today }}</time>
      </footer>
      <ScheduleEditor v-if="editor" :editor="editor" :versions="versions" :busy="busy" :error="error" @close="closeEditor" @save="request" @reload="request({ type: 'load' })" />
    </template>
  </main>
</template>
