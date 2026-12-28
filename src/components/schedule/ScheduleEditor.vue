<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import {
  MAX_DAY, MIN_DAY, calendarDay, daysBetween, taskStates, validDay, withProgress, withStatus, workdaysBetween,
} from '../../../shared/schedule.mjs';
import { askConfirm, confirmState } from '../../ui/confirm.js';
import { useDelayedBusy } from '../../ui/waiting.js';
import ScheduleImages from './ScheduleImages.vue';
import AppSelect from '../AppSelect.vue';

const props = defineProps({ root: String, editor: Object, versions: Array, busy: Boolean, error: String });
const emit = defineEmits(['close', 'save', 'reload']);

const nameInput = ref(null);
const draft = ref({});
const imagePicker = ref(null);
const pendingImages = shallowRef(null);
const processingImages = ref(false);
const showSaveSpinner = useDelayedBusy(() => props.busy, { delayMs: 300, minShowMs: 500 });

const editingVersion = computed(() => props.editor?.type === 'versionEdit');
const versionForm = computed(() => editingVersion.value || props.editor?.type === 'version');
const title = computed(() => {
  if (!props.editor) return '';
  return editingVersion.value ? '管理版本' : versionForm.value ? '新建版本' : props.editor.id ? '编辑任务' : '新建任务';
});
const completed = computed(() => (props.editor?.tasks || []).filter(t => t.status === 'done').length);
const beyondDue = computed(() => (props.editor?.tasks || []).filter(t => t.status !== 'done' && t.end > draft.value.due).length);
const dirtyVersion = computed(() => editingVersion.value && (
  String(draft.value.name || '').trim() !== props.editor.value.name || draft.value.due !== props.editor.value.due
));
const isStaleError = computed(() => !!props.error && props.error.includes('重新加载'));
const invalidRange = computed(() => !versionForm.value && draft.value.start && draft.value.end && draft.value.end < draft.value.start);

const durationHint = computed(() => {
  const { start, end } = draft.value;
  if (!validDay(start) || !validDay(end) || invalidRange.value) return '';
  const label = `工期 ${workdaysBetween(start, end)} 个工作日`;
  const endYear = Number(end.slice(0, 4));
  for (let year = Number(start.slice(0, 4)); year <= endYear; year++) {
    if (!calendarDay(`${String(year).padStart(4, '0')}-01-01`).known) {
      return `${label} · 未知年份仅按周末估算`;
    }
  }
  return label;
});

const taskVersions = computed(() => (props.versions || []).filter(v =>
  !v.archived || (props.editor?.id && v.id === props.editor.value.versionId)
));
const versionOptions = computed(() => taskVersions.value.map(v => ({
  value: v.id,
  label: `${v.name}${v.archived ? '（已归档）' : ''}`,
  desc: v.due ? `${v.due} 交付` : '',
})));
const stateOptions = Object.entries(taskStates).map(([value, label]) => ({ value, label }));

watch(() => props.editor, (ed) => {
  pendingImages.value = null;
  processingImages.value = false;
  if (!ed) return;
  const next = { ...ed.value };
  if (ed.type === 'task') {
    // 附件单独维护，未修改时省略该字段，避免向 IPC 传递响应式对象。
    delete next.images;
    next.assignee ??= '';
    if (!ed.id && !taskVersions.value.some(v => v.id === next.versionId)) {
      next.versionId = 0;
    }
  }
  draft.value = next;
  nextTick(() => nameInput.value?.focus());
}, { immediate: true });

const warning = computed(() => {
  if (versionForm.value || invalidRange.value || !props.editor) return '';
  const t = draft.value;
  const v = (props.versions || []).find(v => v.id === t.versionId);
  if (v?.due && t.status !== 'done' && t.end > v.due) {
    return `结束日期超出 ${v.name} 交付日 ${daysBetween(v.due, t.end)} 天，仍可按所选日期保存。`;
  }
  return '';
});

function onProgressInput(event) {
  const raw = event.target.value;
  if (raw === '') { draft.value = { ...draft.value, progress: '' }; return; }
  const val = Number(raw);
  if (Number.isInteger(val) && val >= 0 && val <= 100) {
    draft.value = withProgress(draft.value, val);
  } else {
    draft.value = { ...draft.value, progress: val };
  }
}

function close() {
  if (!props.busy) emit('close');
}

function save() {
  if (processingImages.value || props.busy || invalidRange.value || !props.editor) return;
  const value = versionForm.value ? { name: String(draft.value.name || '').trim(), due: draft.value.due } : { ...draft.value };
  if (!versionForm.value && pendingImages.value) value.images = pendingImages.value;
  emit('save', { type: props.editor.type, id: props.editor.id, value });
}

async function toggleArchive() {
  if (!props.editor) return;
  if (dirtyVersion.value) {
    const ok = await askConfirm({
      title: '放弃未保存的修改？',
      message: '当前版本名称或交付日期有未保存的修改，继续操作将丢弃这些修改。确定继续吗？',
      confirmText: '继续',
    });
    if (!ok) return;
  }
  emit('save', { type: 'versionArchive', id: props.editor.id, value: !props.editor.value.archived });
}

async function removeVersion() {
  if (!props.editor) return;
  const { id, tasks, value } = props.editor;
  const extra = dirtyVersion.value ? '\n（当前未保存的修改将被丢弃）' : '';
  const ok = await askConfirm({
    title: '删除版本',
    message: `确定删除版本「${value.name}」吗？\n该版本的 ${tasks.length} 项任务将移至「未分配」，任务内容和日期保持不变。${extra}`,
    confirmText: '确认删除',
    danger: true,
  });
  if (ok) emit('save', { type: 'versionDelete', id });
}

async function remove() {
  if (!props.editor) return;
  const ok = await askConfirm({
    title: '删除任务',
    message: `确定删除任务「${props.editor.value.name}」吗？${props.editor.value.images?.length ? '关联图片也将删除。' : ''}此操作不可撤销。`,
    confirmText: '确认删除',
    danger: true,
  });
  if (ok) emit('save', { type: 'delete', id: props.editor.id });
}

function onKeydown(event) {
  if (!props.editor || confirmState.open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (!imagePicker.value?.closePreview()) close();
  }
}

// 点击抽屉空白处后，粘贴事件会落到 body。
function onPaste(event) {
  if (props.editor?.type !== 'task' || confirmState.open || event.defaultPrevented) return;
  imagePicker.value?.onPaste(event);
}
onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('paste', onPaste);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('paste', onPaste);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="sc-drawer-pop">
      <div v-if="editor" class="sc-drawer-overlay" @click.self="close">
        <aside class="sc-drawer" role="dialog" aria-modal="true" aria-labelledby="sc-dialog-title">
          <form @submit.prevent="save">
            <header>
              <h2 id="sc-dialog-title">{{ title }}</h2>
              <button type="button" class="btn-icon" aria-label="关闭" @click="close">✕</button>
            </header>
            <fieldset :disabled="busy">
              <label>{{ versionForm ? '版本名称' : '任务名称' }}
                <input ref="nameInput" v-model="draft.name" required data-testid="schedule-name"
                       :maxlength="versionForm ? undefined : 80"
                       :placeholder="versionForm ? '例如 春节版、2026-12 或 1.4.3' : '输入任务名称'" />
              </label>
              <template v-if="versionForm">
                <label>计划交付日期<input v-model="draft.due" data-testid="schedule-due" type="date" :min="MIN_DAY" :max="MAX_DAY" required /></label>
                <template v-if="editingVersion">
                  <div class="version-counts">
                    <span>共 {{ editor.tasks.length }} 项任务</span><span>已完成 {{ completed }} 项</span>
                  </div>
                  <p v-if="draft.due && beyondDue > 0" class="sc-warning" role="status">
                    {{ beyondDue }} 项未完成任务超出{{ draft.due !== editor.value.due ? '新的' : '' }}交付日，任务日期保持不变。
                  </p>
                  <section class="version-actions">
                    <h3>版本操作</h3>
                    <button type="button" class="btn-secondary" data-testid="schedule-archive" @click="toggleArchive">
                      {{ editor.value.archived ? '恢复版本' : '归档版本' }}
                    </button>
                    <p>{{ editor.value.archived ? '恢复后，版本及任务将按原顺序显示在「全部版本」中。' : '归档后从「全部版本」隐藏，可在版本下拉框中恢复。' }}</p>
                    <button type="button" class="btn-secondary sc-remove" data-testid="schedule-version-delete" @click="removeVersion">删除版本</button>
                    <p>保留全部任务和日期，移至「未分配」。</p>
                  </section>
                </template>
              </template>
              <template v-else>
                <div class="sc-pair">
                  <label>所属版本
                    <AppSelect v-model="draft.versionId" block test-id="schedule-target" aria-label="所属版本"
                               :options="versionOptions" :disabled="busy" />
                  </label>
                  <label>分配人
                    <input v-model="draft.assignee" type="text" maxlength="40" placeholder="选填" data-testid="schedule-assignee" />
                  </label>
                </div>
                <div class="sc-pair">
                  <label>开始日期<input v-model="draft.start" type="date" required :min="MIN_DAY" :max="MAX_DAY" data-testid="schedule-start" /></label>
                  <label>结束日期<input v-model="draft.end" type="date" required :min="draft.start || MIN_DAY" :max="MAX_DAY" data-testid="schedule-end" /></label>
                </div>
                <p v-if="invalidRange" class="sc-error" role="alert">结束日期不能早于开始日期</p>
                <p v-else-if="durationHint" class="duration-hint" role="status">{{ durationHint }}</p>
                <div class="sc-pair">
                  <label>任务状态
                    <AppSelect block aria-label="任务状态" :model-value="draft.status" :options="stateOptions" :disabled="busy"
                               @change="draft = withStatus(draft, $event)" />
                  </label>
                  <label>完成进度（%）<input :value="draft.progress" type="number" required min="0" max="100" step="1" @input="onProgressInput" /></label>
                </div>
                <label>备注<textarea v-model="draft.note" placeholder="补充任务内容或注意事项（选填）" maxlength="10000" rows="3" /></label>
                <ScheduleImages ref="imagePicker" :key="editor.id ?? 'new'" :root="root" :task-id="editor.id"
                                :images="editor.value.images || []" :busy="busy"
                                @change="pendingImages = $event" @processing="processingImages = $event" />
                <p v-if="warning" role="status" class="sc-warning">{{ warning }}</p>
              </template>
              <p v-if="error" class="sc-error" role="alert">
                {{ error }}
                <button v-if="isStaleError" type="button" class="btn-ghost" data-testid="schedule-reload" :disabled="busy" @click="emit('reload')">重新加载</button>
              </p>
            </fieldset>
            <footer>
              <button v-if="!versionForm && editor.id" class="btn-ghost sc-remove" type="button" data-testid="schedule-delete" :disabled="busy" @click="remove">删除任务</button>
              <button class="btn-tertiary" type="button" :disabled="busy" @click="close">取消</button>
              <button class="btn-primary" data-testid="schedule-save" :disabled="busy || processingImages">
                <svg v-if="showSaveSpinner" class="spin-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                  <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
                </svg>
                {{ processingImages ? '正在处理图片…' : editor.id ? '保存修改' : versionForm ? '创建版本' : '创建任务' }}
              </button>
            </footer>
          </form>
        </aside>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.duration-hint { margin: -11px 0 0; color: var(--text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.version-counts, .version-actions { color: var(--text-secondary); font-size: 13px; }
.version-counts { display: flex; justify-content: space-between; font-variant-numeric: tabular-nums; }
.version-actions { display: grid; justify-items: start; gap: 10px; margin-top: 12px; padding-top: 20px; border-top: 1px solid var(--border-soft); }
.version-actions h3 { font-size: inherit; color: var(--text-primary); }
.version-actions .sc-remove { margin-top: 10px; }
</style>
