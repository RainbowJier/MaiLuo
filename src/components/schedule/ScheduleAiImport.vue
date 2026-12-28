<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { MAX_DAY, MIN_DAY, taskStates, validDay, withStatus } from '../../../shared/schedule.mjs';
import { MAX_IMPORT_TEXT, buildImportBatchPayload } from '../../../shared/schedule-import.mjs';
import { confirmState } from '../../ui/confirm.js';
import { useDelayedBusy, useProgressTiming } from '../../ui/waiting.js';
import AppSelect from '../AppSelect.vue';

const props = defineProps({
  open: Boolean,
  root: { type: String, default: '' },
  board: { type: Object, default: null },
  activeVersionId: { type: Number, default: -1 },
  today: { type: String, required: true },
  period: { type: Object, default: null },
  committing: Boolean,
});
const emit = defineEmits(['close', 'commit']);

const textInput = ref(null);
const rawText = ref('');
const targetRule = ref('auto'); // 'auto' | 'force:0' | 'force:<id>'
const analyzing = ref(false);
const analyzeMode = ref('direct'); // 'direct' | 'preview'
const error = ref('');
const preview = ref(null);
const selectedIds = ref([]);
let activeRequestId = '';

const showSkeleton = useDelayedBusy(analyzing, { delayMs: 300, minShowMs: 500 });
const { showEta, elapsedText } = useProgressTiming(analyzing, { showDelayMs: 300, etaDelayMs: 1000 });
const showCommitSpinner = useDelayedBusy(() => props.committing, { delayMs: 300, minShowMs: 500 });

const activeVersions = computed(() => (props.board?.versions || []).filter(v => !v.archived));
const currentActiveVersion = computed(() => activeVersions.value.find(v => v.id === props.activeVersionId) || null);
const existingNameSet = computed(() => new Set((props.board?.versions || []).map(v => v.name.trim().toLowerCase())));

const targetRuleOptions = computed(() => [
  {
    value: 'auto',
    label: currentActiveVersion.value
      ? `自动识别版本（未提及时归入「${currentActiveVersion.value.name}」）`
      : '自动识别版本（未提及时归入「未分配」）',
    desc: '优先匹配已有版本，识别到新版本自动创建',
  },
  { value: 'force:0', label: '全部归入：未分配', desc: '不新建版本，所有任务统一放入未分配' },
  ...activeVersions.value.map(v => ({
    value: `force:${v.id}`,
    label: `全部归入：${v.name}`,
    desc: `计划交付 ${v.due}`,
  })),
]);

const stateOptions = Object.entries(taskStates).map(([value, label]) => ({ value, label }));

const previewVersionOptions = computed(() => {
  const created = (preview.value?.versions || []).map(v => ({
    value: `new:${v.key}`,
    label: `新建 · ${v.name || '未命名版本'}`,
    desc: v.due ? `预计交付 ${v.due}` : '',
  }));
  const existing = activeVersions.value.map(v => ({
    value: `id:${v.id}`,
    label: v.name,
    desc: `已有版本 · ${v.due}`,
  }));
  return [...created, ...existing, { value: 'id:0', label: '未分配' }];
});

const selectedCount = computed(() => selectedIds.value.length);
const totalCount = computed(() => preview.value?.tasks?.length || 0);
const allSelected = computed(() => totalCount.value > 0 && selectedCount.value === totalCount.value);

const referencedNewVersionKeys = computed(() => {
  const chosen = new Set(selectedIds.value);
  const used = new Set();
  for (const t of preview.value?.tasks || []) {
    if (chosen.has(t.tempId) && t.newVersionKey) used.add(t.newVersionKey);
  }
  return used;
});

const previewValidationError = computed(() => {
  if (!preview.value) return '';
  if (!selectedIds.value.length) return '请至少勾选 1 项要导入的任务。';
  const chosen = new Set(selectedIds.value);
  const usedNewNames = new Set();
  for (const v of preview.value.versions || []) {
    if (!referencedNewVersionKeys.value.has(v.key)) continue;
    const trimmed = String(v.name || '').trim();
    if (!trimmed) return '请填写新建版本的名称。';
    const lower = trimmed.toLowerCase();
    if (existingNameSet.value.has(lower)) return `版本「${trimmed}」已存在，请改名或直接把任务归入已有版本。`;
    if (usedNewNames.has(lower)) return `新建版本「${trimmed}」存在重复，请修改名称。`;
    usedNewNames.add(lower);
    if (!validDay(v.due)) return `请为版本「${trimmed}」选择有效的交付日期。`;
  }
  for (const t of preview.value.tasks || []) {
    if (!chosen.has(t.tempId)) continue;
    if (!String(t.name || '').trim()) return '请填写所有已勾选任务的名称。';
    if (!validDay(t.start) || !validDay(t.end) || t.end < t.start) {
      return `任务「${t.name}」的日期范围无效，结束日期不能早于开始日期。`;
    }
  }
  return '';
});

const charCount = computed(() => rawText.value.trim().length);
const overLimit = computed(() => charCount.value > MAX_IMPORT_TEXT);
const busy = computed(() => analyzing.value || props.committing);

watch(() => props.open, (isOpen) => {
  if (!isOpen) {
    cancelAnalyze();
    return;
  }
  error.value = '';
  preview.value = null;
  selectedIds.value = [];
  targetRule.value = 'auto';
  nextTick(() => textInput.value?.focus());
});

function taskVersionToken(task) {
  return task.newVersionKey ? `new:${task.newVersionKey}` : `id:${task.versionId ?? 0}`;
}

function setTaskVersion(task, token) {
  if (typeof token !== 'string') return;
  if (token.startsWith('new:')) {
    task.newVersionKey = token.slice(4);
    task.versionId = null;
    task.duplicate = false;
  } else if (token.startsWith('id:')) {
    task.newVersionKey = null;
    task.versionId = Number(token.slice(3)) || 0;
  }
}

function setTaskStatus(task, nextStatus) {
  const updated = withStatus(task, nextStatus);
  task.status = updated.status;
  task.progress = updated.progress;
  task.lastProgress = updated.lastProgress;
}

function toggleSelectAll() {
  if (!preview.value) return;
  selectedIds.value = allSelected.value ? [] : preview.value.tasks.map(t => t.tempId);
}

function toggleTask(tempId) {
  const idx = selectedIds.value.indexOf(tempId);
  if (idx >= 0) selectedIds.value.splice(idx, 1);
  else selectedIds.value.push(tempId);
}

function parseRule() {
  if (targetRule.value === 'auto') {
    return {
      versionMode: 'auto',
      defaultVersionId: currentActiveVersion.value ? currentActiveVersion.value.id : 0,
    };
  }
  const forcedId = Number(targetRule.value.slice('force:'.length)) || 0;
  return { versionMode: 'force', defaultVersionId: forcedId };
}

function clonePlan(plan) {
  return {
    summary: plan.summary || '',
    warnings: [...(plan.warnings || [])],
    versions: (plan.versions || []).map(v => ({ ...v })),
    tasks: (plan.tasks || []).map(t => ({ ...t })),
  };
}

function cancelAnalyze() {
  if (!analyzing.value || !activeRequestId) return;
  const id = activeRequestId;
  activeRequestId = '';
  analyzing.value = false;
  window.api.cancelScheduleAiImport?.(id)?.catch?.(() => {});
}

async function runAnalyze(mode) {
  const text = rawText.value.trim();
  if (!text || overLimit.value || busy.value) return;
  error.value = '';
  analyzeMode.value = mode;
  analyzing.value = true;
  const requestId = crypto.randomUUID();
  activeRequestId = requestId;
  const { versionMode, defaultVersionId } = parseRule();

  try {
    const res = await window.api.scheduleAiImport({
      requestId,
      root: props.root,
      text,
      today: props.today,
      defaultVersionId,
      versionMode,
      currentPeriod: props.period,
    });
    if (activeRequestId !== requestId) return;
    activeRequestId = '';
    analyzing.value = false;

    if (!res || res.error || !res.plan) {
      error.value = res?.error || '未能完成排期分析，请稍后重试。';
      return;
    }

    const plan = clonePlan(res.plan);
    if (mode === 'direct') {
      const payload = buildImportBatchPayload(plan);
      emit('commit', {
        payload,
        summary: plan.summary,
        warnings: plan.warnings,
        onFailure: (message) => {
          // 落盘失败时保留已解析结果并切入预览，避免浪费 AI 分析或丢失输入。
          preview.value = plan;
          selectedIds.value = plan.tasks.map(t => t.tempId);
          error.value = message;
        },
        onSuccess: () => {
          rawText.value = '';
          preview.value = null;
          selectedIds.value = [];
        },
      });
    } else {
      preview.value = plan;
      selectedIds.value = plan.tasks.map(t => t.tempId);
    }
  } catch (e) {
    if (activeRequestId !== requestId) return;
    activeRequestId = '';
    analyzing.value = false;
    error.value = e?.message || 'AI 排期分析失败，请重试。';
  }
}

function confirmPreviewImport() {
  if (!preview.value || busy.value || previewValidationError.value) return;
  error.value = '';
  const payload = buildImportBatchPayload(preview.value, selectedIds.value);
  emit('commit', {
    payload,
    summary: preview.value.summary,
    warnings: preview.value.warnings,
    onFailure: (message) => {
      error.value = message;
    },
    onSuccess: () => {
      rawText.value = '';
      preview.value = null;
      selectedIds.value = [];
    },
  });
}

function backToInput() {
  if (busy.value) return;
  preview.value = null;
  error.value = '';
  nextTick(() => textInput.value?.focus());
}

function close() {
  if (props.committing) return;
  if (analyzing.value) cancelAnalyze();
  emit('close');
}

function onTextKeydown(event) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    void runAnalyze('direct');
  }
}

function onKeydown(event) {
  if (!props.open || confirmState.open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => {
  cancelAnalyze();
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="sc-drawer-pop">
      <div v-if="open" class="sc-drawer-overlay" data-testid="schedule-ai-drawer" @click.self="close">
        <aside class="sc-drawer sc-ai-drawer" role="dialog" aria-modal="true" aria-labelledby="sc-ai-title">
          <div class="sc-ai-shell">
            <header class="sc-ai-head">
              <div class="sc-ai-head-title">
                <span class="sc-ai-mark" aria-hidden="true">
                  <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M10 2.5 11.7 8.3 17.5 10l-5.8 1.7L10 17.5l-1.7-5.8L2.5 10l5.8-1.7L10 2.5Z" />
                  </svg>
                </span>
                <div>
                  <h2 id="sc-ai-title">{{ preview ? '确认导入排期' : 'AI 一键导入排期' }}</h2>
                  <p>{{ preview ? preview.summary : '粘贴计划、纪要或任务清单，AI 自动解析日期与状态并归入对应版本。' }}</p>
                </div>
              </div>
              <button type="button" class="btn-icon" aria-label="关闭" :disabled="committing" @click="close">
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
                  <path d="M5 5l10 10M15 5 5 15" />
                </svg>
              </button>
            </header>

            <!-- 步骤 1：输入内容 -->
            <div v-if="!preview" class="sc-ai-body">
              <label class="sc-ai-field">
                <span>版本归属方式</span>
                <AppSelect v-model="targetRule" block test-id="schedule-ai-version-rule" aria-label="版本归属方式"
                           :options="targetRuleOptions" :disabled="busy" />
              </label>

              <label class="sc-ai-field sc-ai-grow">
                <span class="sc-ai-label-row">
                  <span>排期内容</span>
                  <small :class="{ 'is-over': overLimit }">{{ charCount.toLocaleString() }} / {{ MAX_IMPORT_TEXT.toLocaleString() }}</small>
                </span>
                <textarea
                  ref="textInput"
                  v-model="rawText"
                  class="sc-ai-textarea"
                  data-testid="schedule-ai-input"
                  :disabled="busy"
                  rows="10"
                  placeholder="直接粘贴任意格式的计划或需求清单，例如：&#10;&#10;春节版（1月15日交付）：&#10;1. 登录鉴权重构，本周一到周三，进行中 60%&#10;2. 支付回调与对账单，周四到下周一，小李负责&#10;&#10;v2.0：&#10;- 数据看板首页 3 天&#10;- 导出报表优化 2 天"
                  @keydown="onTextKeydown"
                />
              </label>

              <p class="sc-ai-hint">
                <template v-if="activeVersions.length">
                  当前已有版本：{{ activeVersions.map(v => v.name).join('、') }}；文本中出现的新版本号将自动新建。
                </template>
                <template v-else>
                  当前暂无版本；文本中提到的版本号将自动新建并设置交付日期。
                </template>
              </p>

              <!-- 分析进度与骨架屏 -->
              <div v-if="analyzing" class="sc-ai-progress" role="status" aria-live="polite" data-testid="schedule-ai-loading">
                <div class="sc-ai-progress-head">
                  <svg class="spin-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
                    <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
                  </svg>
                  <strong>{{ analyzeMode === 'direct' ? 'AI 正在分析并准备自动导入…' : 'AI 正在分析版本与任务日期…' }}</strong>
                  <span v-if="showEta" class="sc-ai-elapsed mono">{{ elapsedText }}</span>
                  <button type="button" class="btn-ghost btn-sm sc-ai-cancel" @click="cancelAnalyze">取消分析</button>
                </div>
                <div v-if="showSkeleton" class="sc-ai-skeleton" aria-hidden="true">
                  <div class="sk-line w50" />
                  <div class="sk-line w85" />
                  <div class="sk-line w70" />
                </div>
              </div>

              <p v-if="error" class="sc-ai-error" role="alert" data-testid="schedule-ai-error">{{ error }}</p>
            </div>

            <!-- 步骤 2：可编辑结构化预览 -->
            <div v-else class="sc-ai-body sc-ai-preview" data-testid="schedule-ai-preview">
              <div v-if="preview.warnings.length" class="sc-ai-warnings" role="status">
                <strong>分析提示</strong>
                <ul>
                  <li v-for="(w, i) in preview.warnings" :key="i">{{ w }}</li>
                </ul>
              </div>

              <section v-if="preview.versions.length" class="sc-ai-section">
                <div class="sc-ai-section-head">
                  <h3>将自动新建的版本</h3>
                  <span>{{ referencedNewVersionKeys.size }} 个</span>
                </div>
                <div class="sc-ai-version-list">
                  <div v-for="v in preview.versions" :key="v.key" class="sc-ai-version-row"
                       :class="{ muted: !referencedNewVersionKeys.has(v.key) }">
                    <input v-model="v.name" type="text" maxlength="60" aria-label="新建版本名称" :disabled="committing" />
                    <input v-model="v.due" type="date" :min="MIN_DAY" :max="MAX_DAY" aria-label="计划交付日期" :disabled="committing" />
                  </div>
                </div>
              </section>

              <section class="sc-ai-section">
                <div class="sc-ai-section-head">
                  <label class="sc-ai-check-all">
                    <input type="checkbox" :checked="allSelected" :disabled="committing" @change="toggleSelectAll" />
                    <span>待导入任务（已选 {{ selectedCount }} / {{ totalCount }}）</span>
                  </label>
                </div>
                <div class="sc-ai-task-list">
                  <article v-for="(t, idx) in preview.tasks" :key="t.tempId"
                           class="sc-ai-task stagger-in" :class="{ unselected: !selectedIds.includes(t.tempId) }"
                           :style="{ '--stagger-i': idx }" data-testid="schedule-ai-task">
                    <div class="sc-ai-task-top">
                      <input type="checkbox" :checked="selectedIds.includes(t.tempId)" :disabled="committing"
                             :aria-label="`选择导入 ${t.name}`" @change="toggleTask(t.tempId)" />
                      <input v-model="t.name" type="text" maxlength="80" class="sc-ai-task-name" aria-label="任务名称" :disabled="committing" />
                      <span v-if="t.duplicate" class="sc-ai-dup" title="该版本下已存在同名任务">已有同名</span>
                    </div>
                    <div class="sc-ai-task-grid">
                      <AppSelect size="sm" block aria-label="目标版本" :model-value="taskVersionToken(t)"
                                 :options="previewVersionOptions" :disabled="committing"
                                 @change="setTaskVersion(t, $event)" />
                      <AppSelect size="sm" block aria-label="任务状态" :model-value="t.status"
                                 :options="stateOptions" :disabled="committing"
                                 @change="setTaskStatus(t, $event)" />
                      <input v-model="t.start" type="date" :min="MIN_DAY" :max="MAX_DAY" aria-label="开始日期" :disabled="committing" />
                      <input v-model="t.end" type="date" :min="t.start || MIN_DAY" :max="MAX_DAY" aria-label="结束日期" :disabled="committing" />
                    </div>
                    <p v-if="t.note" class="sc-ai-task-note" :title="t.note">{{ t.note }}</p>
                  </article>
                </div>
              </section>

              <p v-if="previewValidationError || error" class="sc-ai-error" role="alert" data-testid="schedule-ai-error">
                {{ previewValidationError || error }}
              </p>
            </div>

            <footer class="sc-ai-foot">
              <template v-if="!preview">
                <span class="sc-ai-shortcut">Ctrl+Enter 一键导入</span>
                <button type="button" class="btn-tertiary" :disabled="committing" @click="close">取消</button>
                <button type="button" class="btn-secondary" data-testid="schedule-ai-preview-btn"
                        :disabled="busy || !charCount || overLimit" @click="runAnalyze('preview')">
                  解析预览
                </button>
                <button type="button" class="btn-primary" data-testid="schedule-ai-direct-btn"
                        :disabled="busy || !charCount || overLimit" @click="runAnalyze('direct')">
                  <svg v-if="(analyzing && analyzeMode === 'direct') || showCommitSpinner" class="spin-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                    <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
                  </svg>
                  AI 一键导入
                </button>
              </template>
              <template v-else>
                <button type="button" class="btn-ghost sc-ai-back" :disabled="committing" @click="backToInput">← 返回修改原文</button>
                <button type="button" class="btn-tertiary" :disabled="committing" @click="close">取消</button>
                <button type="button" class="btn-primary" data-testid="schedule-ai-confirm-btn"
                        :disabled="committing || !!previewValidationError" @click="confirmPreviewImport">
                  <svg v-if="showCommitSpinner" class="spin-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                    <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
                  </svg>
                  确认导入 {{ selectedCount }} 项任务
                </button>
              </template>
            </footer>
          </div>
        </aside>
      </div>
    </Transition>
  </Teleport>
</template>
