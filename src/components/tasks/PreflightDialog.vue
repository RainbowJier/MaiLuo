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
.preflight-backdrop { position: fixed; inset: 0; z-index: 1000; background: #0008; display: grid; place-items: center; padding: 24px; }
.preflight-dialog { background: var(--bg-card, #fff); color: var(--text-primary, #222); border-radius: 12px; padding: 24px; max-width: 720px; width: 100%; max-height: 80vh; overflow: auto; box-shadow: 0 12px 36px #0004; }
.preflight-dialog h2 { margin: 0 0 16px; }
.preflight-dialog code { overflow-wrap: anywhere; }
.suggestion { margin-top: 12px; padding: 12px 14px; border-radius: 10px; background: var(--bg-main); overflow-wrap: anywhere; }
.suggestion input { accent-color: var(--accent); }
.preflight-dialog details { padding: 8px 0; }
.preflight-dialog summary { cursor: pointer; overflow-wrap: anywhere; }
.preflight-block { color: #c63232; }
.preflight-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }
</style>
