<template>
  <!-- 紧凑上下文用量指示器：极细刻度轨 + 等宽百分比读数，悬停 title 展示完整 token 明细 -->
  <span v-if="visible" class="ctx-meter"
        :class="level"
        :title="title"
        role="progressbar"
        :aria-valuenow="percent"
        aria-valuemin="0" aria-valuemax="100"
        :aria-label="`上下文用量估算 ${percentText}`">
    <span class="ctx-bar" aria-hidden="true">
      <span class="ctx-fill" :style="{ width: percent + '%' }"></span>
    </span>
    <span class="ctx-pct" aria-hidden="true">{{ percentText }}</span>
  </span>
</template>

<script setup>
import { computed } from 'vue';
import { S } from '../store.js';

/** pi 常见模型的默认上下文窗口（token）；模型升级后这里只改这一个常量。 */
const CONTEXT_WINDOW = 200_000;

const usage = computed(() => S.contextUsage);

/** 有活跃终端会话且拿到过至少一轮回复时才显示（跟随会话切换） */
const visible = computed(() => !!(S.terminal.alive && usage.value?.contextTokens > 0));

const percent = computed(() => {
  const p = Math.round((usage.value.contextTokens / CONTEXT_WINDOW) * 100);
  return Math.min(100, Math.max(0, p));
});

/** 用量分级：绿（安全）→ 黄（接近自动压缩）→ 红（即将压缩/写满） */
const level = computed(() => percent.value >= 80 ? 'danger' : percent.value >= 60 ? 'warn' : 'ok');

const fmt = n => n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
const percentText = computed(() => `${percent.value}%`);

const title = computed(() => {
  const u = usage.value;
  if (!u) return '';
  return [
    `按 200K 窗口估算，实际容量取决于模型：${fmt(u.contextTokens)} / ${fmt(CONTEXT_WINDOW)} tokens（${percentText.value}）`,
    `输入 ${fmt(u.inputTokens)} · 缓存读 ${fmt(u.cacheReadTokens)} · 缓存写 ${fmt(u.cacheCreationTokens)}`,
    u.model ? `模型 ${u.model}` : ''
  ].filter(Boolean).join('\n');
});
</script>

<style scoped>
.ctx-meter {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  cursor: default;
}
.ctx-bar {
  width: 64px;
  height: 5px;
  border-radius: var(--radius-pill);
  background: var(--surface-muted);
  border: 1px solid var(--border-hairline);
  overflow: hidden;
  flex-shrink: 0;
}
.ctx-fill {
  display: block;
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--green);
  transition: width var(--dur-base) var(--ease-out), background var(--dur-base) var(--ease-out);
}
.ctx-pct {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--text-tertiary);
  line-height: 1;
}
.ctx-meter.warn .ctx-fill { background: var(--amber); }
.ctx-meter.warn .ctx-pct { color: var(--amber); }
.ctx-meter.danger .ctx-fill { background: var(--red); }
.ctx-meter.danger .ctx-pct { color: var(--red); }
</style>
