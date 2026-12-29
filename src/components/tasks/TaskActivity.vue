<script setup>
import { computed } from 'vue';

const props = defineProps({
  task: { type: Object, required: true },
  now: { type: Number, required: true },
  live: Boolean,
});
const events = computed(() => props.task.activity?.events || []);
const current = computed(() => events.value.findLast(e => !e.end) || events.value.at(-1));
const history = computed(() => [...(props.task.history || [])].reverse());
const dateFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const label = { failed: '失败', canceled: '已取消', partial: '部分完成', done: '已完成' };

function duration(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—';
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
function tokens(activity) {
  const usage = activity?.usage;
  const values = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens']
    .map(k => usage?.[k]).filter(Number.isFinite);
  return values.length ? values.reduce((a,b) => a + b, 0).toLocaleString('zh-CN') + ' Token' : 'Token 未上报';
}
function cost(activity) {
  const usd = activity?.usage?.costUsd;
  if (!Number.isFinite(usd)) return '费用未上报';
  const amount = usd > 0 && usd < 0.0001 ? '< $0.0001' : '$' + usd.toFixed(4);
  return activity.priced < activity.reports ? amount + '（部分）' : amount;
}
function actionLabel(event) {
  if (event.end) return event.failed ? '失败' : '完成';
  return props.live ? '进行中' : '未收到结果';
}
</script>

<template>
  <div class="im-monitor">
    <div class="im-metrics" :data-testid="'metrics-' + task.taskId">
      <b>耗时 {{ duration(task.startedAt, task.finishedAt ?? (live ? now : null)) }}</b>
      <span title="本次尝试上报的输入、输出和缓存 Token 合计">{{ tokens(task.activity) }}</span>
      <span title="本次尝试中模型上报的美元费用">{{ cost(task.activity) }}</span>
    </div>
    <div v-if="current" class="im-current" :class="{ live: live && !current.end }">
      <span v-if="live && !current.end" class="im-current-dot" aria-hidden="true"></span>
      <span class="im-current-label" :class="{ 'ai-shimmer-text': live && !current.end }">{{ current.action }} · {{ actionLabel(current) }}</span>
      <code :title="current.file">{{ current.file }}</code>
    </div>
    <details :data-testid="'log-' + task.taskId">
      <summary>执行日志<span v-if="history.length"> · 历史尝试 {{ history.length }}</span></summary>
      <ol class="im-timeline">
        <li v-if="task.startedAt"><time>{{ dateFormat.format(task.startedAt) }}</time>第 {{ task.attempt }} 次执行</li>
        <li v-for="(event, index) in events" :key="index">
          <time>{{ dateFormat.format(event.at) }}</time>
          <span :class="{ 'im-error': event.failed }">{{ event.action }} {{ event.file }} · {{ actionLabel(event) }}</span>
        </li>
        <li v-if="task.finishedAt"><time>{{ dateFormat.format(task.finishedAt) }}</time>{{ label[task.status] || '已结束' }}</li>
      </ol>
      <p v-if="events.length === 40">仅显示最近 40 条工具活动</p>
      <div v-for="past in history" :key="past.runId" class="im-history">
        <strong>第 {{ past.attempt }} 次 · {{ label[past.status] || past.status }}</strong>
        <p>{{ duration(past.startedAt, past.finishedAt) }} · {{ tokens(past) }} · {{ cost(past) }}</p>
        <p v-if="past.error" class="im-error">{{ past.error }}</p>
      </div>
    </details>
  </div>
</template>
