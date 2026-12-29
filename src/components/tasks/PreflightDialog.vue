<template>
  <Teleport to="body">
    <div v-if="implementationPreflight.open" class="preflight-backdrop" @keydown.esc.stop="resolveImplementationPreflight(null)">
      <section class="preflight-dialog" role="dialog" aria-modal="true" aria-labelledby="preflight-title">
        <h2 id="preflight-title">执行前检查</h2>
        <p v-if="result.base">Git 基准 <code :title="result.base">{{ result.base.slice(0,12) }}</code></p>
        <p v-for="check of result.checks" :key="check">✓ {{ check }}</p>
        <p v-for="(item, i) in result.blockers || []" :key="`b${i}`" class="preflight-block">{{ item }}</p>
        <p v-for="(item, i) in result.warnings || []" :key="`w${i}`">{{ item }}</p>
        <div v-for="(item, i) in result.suggestions || []" :key="`s${i}`" class="suggestion">
          <label><input v-if="implementationPreflight.canAppend && result.ok" v-model="selected" type="checkbox" :value="i" />
            {{ item.taskId }} 建议追加 <code>{{ item.file }}</code>
          </label>
          <details><summary>查看分析依据</summary><p>{{ item.evidence }}</p></details>
        </div>
        <p v-if="!implementationPreflight.canAppend && result.suggestions?.length">续跑必须保留原任务签名；可忽略建议继续，或取消后重新运行计划。</p>
        <div class="preflight-actions">
          <button type="button" ref="cancel" class="btn-ghost" @click="resolveImplementationPreflight(null)">取消</button>
          <button v-if="result.ok" type="button" class="btn-ghost" @click="resolveImplementationPreflight('ignore')">忽略并继续</button>
          <button v-if="result.ok && result.suggestions?.length && implementationPreflight.canAppend" type="button" class="btn-primary" :disabled="!selected.length" @click="resolveImplementationPreflight(selected)">批准追加并运行</button>
        </div>
      </section>
    </div>
  </Teleport>
</template>
<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { S, implementationPreflight, resolveImplementationPreflight } from '../../store.js';
const result = computed(() => implementationPreflight.result || {});
const selected = ref([]);
const cancel = ref(null);
watch(() => implementationPreflight.open, open => {
  if (!open) return;
  selected.value = result.value.suggestions?.length === 1 ? [0] : [];
  cancel.value?.focus({preventScroll:true});
}, {flush:'post'});
watch(() => S.activeId, () => { if (implementationPreflight.open) resolveImplementationPreflight(null); });
onBeforeUnmount(() => { if (implementationPreflight.open) resolveImplementationPreflight(null); });
</script>
<style scoped>
.preflight-backdrop { position: fixed; inset: 0; z-index: 1000; background: var(--backdrop); display: grid; place-items: center; padding: 24px; }
.preflight-dialog { background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border); border-radius: var(--radius-card); padding: 20px 24px; max-width: 680px; width: 100%; max-height: 80vh; overflow: auto; box-shadow: var(--shadow-panel); font-size: 13px; line-height: 1.6; }
.preflight-dialog h2 { margin: 0 0 12px; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
.preflight-dialog p { margin: 6px 0; color: var(--text-secondary); }
.preflight-dialog code { overflow-wrap: anywhere; font-family: var(--font-mono); font-size: 12px; padding: 1px 5px; border-radius: var(--radius-xs); background: var(--surface-subtle); border: 1px solid var(--border-hairline); color: var(--text-primary); }
.suggestion { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--border-hairline); border-radius: var(--radius-control); background: var(--surface-subtle); overflow-wrap: anywhere; }
.suggestion label { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; cursor: pointer; color: var(--text-primary); font-weight: 500; }
.suggestion input { accent-color: var(--accent); }
.preflight-dialog details { padding: 6px 0 0; }
.preflight-dialog summary { cursor: pointer; font-size: 12px; color: var(--text-tertiary); overflow-wrap: anywhere; }
.preflight-dialog summary:hover { color: var(--text-primary); }
.preflight-block { color: var(--red) !important; padding: 8px 10px; border-radius: var(--radius-sm); background: var(--red-soft); }
.preflight-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--border-soft); }
</style>
