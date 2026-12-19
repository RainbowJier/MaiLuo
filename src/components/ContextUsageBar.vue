<template>
  <!-- 长方形上下文用量条：纯色填充 + 悬停 title 显示明细；无会话/无数据时不渲染 -->
  <span v-if="visible" class="ctx-bar"
        :class="level"
        :title="title"
        role="progressbar"
        :aria-valuenow="percent"
        aria-valuemin="0" aria-valuemax="100"
        :aria-label="`上下文用量估算 ${percentText}`">
    <span class="ctx-fill" :style="{ width: percent + '%' }"></span>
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
.ctx-bar {
  width: 80px;
  height: 8px;
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.25);
  overflow: hidden;
  flex-shrink: 0;
  cursor: default;
}
.ctx-fill {
  display: block;
  height: 100%;
  border-radius: 4px;
  background: var(--green);
  transition: width var(--dur-base) var(--ease-out), background var(--dur-base) var(--ease-out);
}
.ctx-bar.warn .ctx-fill { background: var(--amber); }
.ctx-bar.danger .ctx-fill { background: var(--red); }
</style>
