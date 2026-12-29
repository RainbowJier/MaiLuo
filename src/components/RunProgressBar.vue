<script setup>
/**
 * 实时运行进度条（v2）：仅在当前需求有活跃流式运行态（activeRun() && isRunActive）时显示。
 * 展示状态机阶段徽标、最新工具调用摘要、Token 计数及取消操作。
 */
import { computed } from 'vue';
import { activeRun, backgroundRunningCount, cancelRun } from '../store.js';
import { STAGE_LABELS } from '../session-key.js';
import { RUN_STATES, isRunActive, normalizeUsage } from '../stores/run-fsm.js';
import { useProgressTiming } from '../ui/waiting.js';

const run = computed(() => activeRun());
const active = computed(() => !!(run.value && isRunActive(run.value)));
const { showBar, showEta, elapsedText } = useProgressTiming(active, { showDelayMs: 450, etaDelayMs: 1000 });
const visible = computed(() => active.value && (showBar.value || run.value?.status === RUN_STATES.CANCELING));
const etaHint = computed(() => {
  if (!showEta.value || !run.value) return '';
  if (run.value.status === RUN_STATES.QUEUED) return '等待队列空闲';
  if (run.value.status === RUN_STATES.VALIDATING) return '即将完成';
  if (run.value.status === RUN_STATES.REPAIRING) return '修正格式中，约 10–30s';
  if (run.value.stage === 'implement') return '并行执行中，视改动规模而定';
  return '通常需 15–60s';
});
const otherRunningCount = computed(() =>
  Math.max(0, Number(backgroundRunningCount.value || 0) - (isRunActive(run.value) ? 1 : 0))
);

const phaseInfo = computed(() => {
  const r = run.value;
  if (!r) return { label: '', cls: '' };
  switch (r.status) {
    case RUN_STATES.QUEUED:
      return { label: '排队中', cls: 'queued' };
    case RUN_STATES.RUNNING:
      return { label: r.stage === 'implement' ? '执行中' : '分析中', cls: 'running' };
    case RUN_STATES.VALIDATING:
      return { label: '校验契约', cls: 'validating' };
    case RUN_STATES.REPAIRING: {
      const round = Number(r.repairAttempt) > 0 ? r.repairAttempt : 1;
      return { label: `自动修正 (第 ${round} 轮)`, cls: 'repairing' };
    }
    case RUN_STATES.CANCELING:
      return { label: '取消中', cls: 'canceling' };
    default:
      return { label: r.status || '', cls: '' };
  }
});

const stageLabel = computed(() => {
  const st = run.value?.stage;
  return st ? (STAGE_LABELS[st] || st) : '';
});

function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') {
    const str = typeof input === 'string' ? input.trim() : '';
    return str.length > 36 ? `${str.slice(0, 36)}…` : str;
  }
  const filePath = input.file_path || input.path || input.notebook_path || input.target_file;
  if (typeof filePath === 'string' && filePath.trim()) {
    const parts = filePath.trim().split(/[/\\]/).filter(Boolean);
    return parts.at(-1) || filePath.trim();
  }
  const query = input.pattern || input.query || input.glob || input.command || input.url;
  if (typeof query === 'string' && query.trim()) {
    const clean = query.trim().replace(/\s+/g, ' ');
    return clean.length > 36 ? `${clean.slice(0, 36)}…` : clean;
  }
  return '';
}

const toolSummary = computed(() => {
  const tools = run.value?.activeTools;
  if (!Array.isArray(tools) || !tools.length) return '';
  const latest = tools[tools.length - 1];
  const name = latest?.name || 'Tool';
  const target = summarizeToolInput(latest?.input);
  return target ? `${name} · ${target}` : name;
});

function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

const tokenText = computed(() => {
  const u = normalizeUsage(run.value?.usage);
  if (!u || typeof u !== 'object') return '';
  const total = Number(u.contextTokens) ||
    ((Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheCreationTokens) || 0)) ||
    ((Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0));
  const out = Number(u.outputTokens) || 0;
  const formatted = formatTokens(total);
  if (!formatted) return '';
  return out > 0 ? `${formatted} tok · 输出 ${formatTokens(out)}` : `${formatted} tok`;
});

const canceling = computed(() => run.value?.status === RUN_STATES.CANCELING);

function onCancel() {
  if (!run.value || canceling.value) return;
  cancelRun(run.value.requestId || undefined);
}
</script>

<template>
  <div class="rpb-fold" :class="{ 'is-open': visible }">
    <div>
      <div v-if="active" class="run-progress-bar" :class="phaseInfo.cls" role="status" aria-live="polite">
        <span class="rpb-dot" :class="phaseInfo.cls" aria-hidden="true"></span>
        <span class="rpb-badge" :class="[phaseInfo.cls, { 'ai-shimmer-text': phaseInfo.cls === 'running' || phaseInfo.cls === 'repairing' }]">{{ phaseInfo.label }}</span>
        <span v-if="stageLabel" class="rpb-stage">{{ stageLabel }}</span>
        <span v-if="toolSummary" class="rpb-sep" aria-hidden="true"></span>
        <span v-if="toolSummary" class="rpb-tool mono" :title="toolSummary">{{ toolSummary }}</span>
        <span v-if="showEta" class="rpb-elapsed mono">{{ elapsedText }}</span>
        <span v-if="etaHint" class="rpb-eta">{{ etaHint }}</span>
        <span v-if="otherRunningCount > 0" class="rpb-bg-pill" :title="`其他 ${otherRunningCount} 个后台任务正在运行`">后台 +{{ otherRunningCount }}</span>
        <span class="rpb-spacer"></span>
        <span v-if="tokenText" class="rpb-tokens mono">{{ tokenText }}</span>
        <button
          type="button"
          class="btn-ghost btn-sm rpb-cancel"
          :disabled="canceling"
          @click="onCancel"
        >
          {{ canceling ? '取消中…' : '取消' }}
        </button>
      </div>
    </div>
  </div>
</template>
