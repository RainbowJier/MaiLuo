<script setup>
import { computed, onBeforeUnmount, ref, useId } from 'vue';
import { localDay } from '../../../shared/schedule.mjs';
import {
  buildScheduleFileName,
  formatScheduleCsv,
  formatScheduleJson,
  formatScheduleMarkdown,
  selectExportGroups,
} from '../../../shared/schedule-export.mjs';
import { beginToast, resolveToast, saveTextFile } from '../../store.js';
import { useSpinnerTurn } from '../../ui/waiting.js';

const props = defineProps({
  board: { type: Object, required: true },
  projectName: { type: String, default: '' },
  versionId: { type: Number, default: -1 },
  versionName: { type: String, default: '全部版本' },
  disabled: Boolean,
});

const menuId = useId();
const trigger = ref(null);
const menu = ref(null);
const includeArchived = ref(false);
const exporting = ref(false);
const { spinning, start: startSpin, stop: stopSpin } = useSpinnerTurn({ turnMs: 640 });

const hasArchived = computed(() => props.board.versions.some(v => v.archived));
const canToggleArchived = computed(() => props.versionId === -1 && hasArchived.value);
const preview = computed(() => selectExportGroups(props.board, {
  versionId: props.versionId,
  includeArchived: props.versionId === -1 ? includeArchived.value : true,
}));
const scopeText = computed(() => {
  const label = props.versionId === -1
    ? (canToggleArchived.value && includeArchived.value ? '全部版本（含归档）' : '全部版本')
    : props.versionName;
  return `${label} · ${preview.value.tasks.length} 项任务`;
});

const formats = [
  { key: 'csv', label: '导出 CSV（Excel）', desc: 'UTF-8 带 BOM，适合表格汇报', ext: 'csv', filterName: 'CSV 表格' },
  { key: 'md', label: '导出 Markdown', desc: '按版本汇总，适合粘贴文档', ext: 'md', filterName: 'Markdown' },
  { key: 'json', label: '导出 JSON', desc: '结构化数据，方便备份分享', ext: 'json', filterName: 'JSON' },
];

function removeListeners() {
  window.removeEventListener('resize', positionMenu);
  window.removeEventListener('scroll', positionMenu, true);
}
onBeforeUnmount(removeListeners);

function beforeToggle(event) {
  const panel = menu.value;
  if (event.newState !== 'open') {
    removeListeners();
    if (panel) panel.style.visibility = '';
    return;
  }
  window.addEventListener('resize', positionMenu);
  window.addEventListener('scroll', positionMenu, true);
  if (panel) panel.style.visibility = 'hidden';
  requestAnimationFrame(positionMenu);
}

function positionMenu() {
  const panel = menu.value;
  if (!panel?.matches(':popover-open')) return;
  const rect = trigger.value.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8));
  const top = rect.bottom + panel.offsetHeight + 10 <= window.innerHeight
    ? rect.bottom + 6
    : Math.max(8, rect.top - panel.offsetHeight - 6);
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;
  panel.style.visibility = 'visible';
}

async function runExport(fmt) {
  if (exporting.value || props.disabled) return;
  exporting.value = true;
  startSpin();
  menu.value?.hidePopover();
  const toastId = beginToast(`正在导出 ${fmt.filterName}…`);
  try {
    const day = localDay();
    const opts = {
      projectName: props.projectName,
      versionId: props.versionId,
      includeArchived: props.versionId === -1 ? includeArchived.value : true,
      day,
    };
    const content = fmt.key === 'csv'
      ? formatScheduleCsv(props.board, opts)
      : fmt.key === 'md'
        ? formatScheduleMarkdown(props.board, opts)
        : formatScheduleJson(props.board, opts);
    const scopeName = props.versionId === -1 ? '全部版本' : props.versionName;
    const name = buildScheduleFileName({ projectName: props.projectName, scopeName, ext: fmt.ext, day });
    const ok = await saveTextFile({
      name,
      content,
      filters: [{ name: fmt.filterName, extensions: [fmt.ext] }],
    });
    if (ok) resolveToast(toastId, `已导出 ${fmt.filterName}：${name}`, 'success', 3000);
    else resolveToast(toastId, '已取消导出', 'info', 1800);
  } finally {
    exporting.value = false;
    stopSpin();
  }
}
</script>

<template>
  <button ref="trigger" type="button" class="btn-secondary sc-export-btn" data-testid="schedule-export"
          :popovertarget="menuId" :disabled="disabled || exporting" aria-label="导出排期">
    <svg v-if="spinning" class="spin-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
    </svg>
    <svg v-else width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M8 2.5v7.5M5 7l3 3 3-3M2.5 12.5v1a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-1" />
    </svg>
    导出
  </button>
  <div :id="menuId" ref="menu" popover="auto" class="sc-export-menu" role="menu" aria-label="导出任务排期"
       @beforetoggle="beforeToggle" @keydown.esc.stop.prevent="menu.hidePopover()">
    <div class="sc-export-head">
      <strong>导出排期</strong>
      <small>{{ scopeText }}</small>
      <small v-if="preview.tasks.some(task => task.images?.length)">导出不含图片文件，请另行备份项目中的图片目录。</small>
    </div>
    <label v-if="canToggleArchived" class="sc-export-check">
      <input v-model="includeArchived" type="checkbox" data-testid="schedule-export-archived" />
      <span>包含已归档版本</span>
    </label>
    <div class="sc-export-list">
      <button v-for="fmt in formats" :key="fmt.key" type="button" role="menuitem"
              class="sc-export-item" :data-testid="`schedule-export-${fmt.key}`"
              @click="runExport(fmt)">
        <span>{{ fmt.label }}</span>
        <small>{{ fmt.desc }}</small>
      </button>
    </div>
  </div>
</template>

<style scoped>
.sc-export-btn { display: inline-flex; align-items: center; gap: 5px; padding: 6px 10px; font-size: 12.5px; flex: none; }
.sc-export-menu {
  position: fixed; inset: auto; margin: 0; width: 248px; max-width: calc(100vw - 16px);
  padding: 6px; border: 1px solid var(--border); border-radius: 10px;
  background: var(--bg-card); color: var(--text-primary);
  box-shadow: var(--shadow-panel); font-size: 13px;
  transform-origin: top right;
  animation: scPopIn 200ms var(--ease-out);
}
@keyframes scPopIn { from { opacity: 0; transform: translateY(-4px) scale(0.96); } }
.sc-export-head { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px 6px; border-bottom: 1px solid var(--border-soft); }
.sc-export-head strong { font-size: 13px; font-weight: 600; }
.sc-export-head small { font-size: 11.5px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-export-check {
  display: flex; align-items: center; gap: 7px; padding: 8px 10px 4px;
  font-size: 12px; color: var(--text-secondary); cursor: pointer; user-select: none;
}
.sc-export-check input { accent-color: var(--accent); cursor: pointer; }
.sc-export-list { display: flex; flex-direction: column; gap: 2px; padding-top: 4px; }
.sc-export-item {
  display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%;
  padding: 8px 10px; border: 0; border-radius: 7px; background: transparent;
  color: var(--text-primary); cursor: pointer; text-align: left;
  transition: background var(--dur-fast);
}
.sc-export-item:hover, .sc-export-item:focus-visible { background: var(--bg-hover); }
.sc-export-item span { font-size: 13px; font-weight: 500; }
.sc-export-item small { font-size: 11.5px; color: var(--text-secondary); }
</style>
