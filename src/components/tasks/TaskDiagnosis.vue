<script setup>
import { computed, ref } from 'vue';
import { diagnoseTask } from '../../task-diagnosis.js';
import AppSelect from '../AppSelect.vue';

const CHECK_OPTIONS = [
  { value: 'build', label: 'npm run build' },
  { value: 'test', label: 'npm test' },
  { value: 'maven', label: 'mvn verify' },
];

const props = defineProps({
  task: { type: Object, required: true }, status: { type: String, required: true },
  record: { type: Object, default: null }, result: { type: Object, default: null },
  statusById: { type: Object, default: () => ({}) }, disabled: Boolean, navigationDisabled: Boolean, canRecover: Boolean,
});
const emit = defineEmits(['recover', 'retry', 'discuss', 'locate', 'install']);
const diagnosis = computed(() => diagnoseTask(props));
const check = ref(props.task.files?.some(file => /(?:\.java|pom\.xml)$/i.test(file)) ? 'maven' : 'build');
</script>

<template>
  <section v-if="diagnosis" class="diagnosis" :data-testid="'diagnosis-'+task.id" :aria-label="'任务诊断 '+task.id">
    <strong>诊断：{{ diagnosis.title }}</strong>
    <details v-if="diagnosis.evidence.join('\n').length > 260">
      <summary>查看诊断依据</summary>
      <p class="evidence">{{ diagnosis.evidence.join('\n') }}</p>
    </details>
    <p v-else class="evidence">{{ diagnosis.evidence.join('\n') }}</p>
    <p>建议：{{ diagnosis.suggestion }}</p>
    <div class="actions">
      <button v-if="diagnosis.kind==='scope' && canRecover" class="btn-ghost btn-sm" :data-testid="'diagnose-scope-'+task.id"
        :disabled="disabled" @click="emit('recover', { files: diagnosis.files })">检查并追加文件</button>
      <button v-if="['compile','test'].includes(diagnosis.kind) && canRecover" class="btn-ghost btn-sm"
        :disabled="disabled" @click="emit('recover', { notes: diagnosis.evidence.join('\n').slice(0,4000) })">带日志让 AI 修复</button>
      <button v-if="diagnosis.kind==='verification' && canRecover" class="btn-ghost btn-sm"
        :disabled="disabled" @click="emit('recover', {})">选择命令验证并采纳</button>
      <button v-if="diagnosis.kind==='requirement'" class="btn-ghost btn-sm" :disabled="navigationDisabled" @click="emit('discuss')">返回需求讨论</button>
      <button v-if="diagnosis.kind==='service'" class="btn-ghost btn-sm" :disabled="disabled" @click="emit('retry')">重试任务</button>
      <button v-for="id in diagnosis.upstream" :key="id" class="btn-ghost btn-sm" @click="emit('locate', id)">定位前置 {{ id }}</button>
    </div>
    <template v-if="diagnosis.kind==='dependency' && canRecover">
      <p>已有改动时，安装并验证成功后采纳改动。没有改动时，安装后由 AI 重试。安装和验证会执行项目命令，请先确认项目可信。</p>
      <label>安装后验证命令
        <AppSelect v-model="check" size="sm" :disabled="disabled" :aria-label="'安装后验证命令 '+task.id" :options="CHECK_OPTIONS" />
      </label>
      <button class="btn-ghost btn-sm" :disabled="disabled" @click="emit('install', check)">确认并安装依赖</button>
    </template>
    <p v-if="['scope','compile','test','verification','dependency'].includes(diagnosis.kind) && !canRecover">当前没有可恢复的任务目录，请查看错误并使用原有重试入口。</p>
  </section>
</template>

<style scoped>
.diagnosis { display:grid; gap:8px; min-width:0; padding:12px; border:1px solid var(--border); border-radius:10px; background:var(--bg-main); font-size:13px; }
.diagnosis p { margin:0; }
.evidence { white-space:pre-wrap; overflow-wrap:anywhere; max-height:12em; overflow:auto; color:var(--text-secondary); }
.actions { display:flex; flex-wrap:wrap; gap:8px; }
.diagnosis select { max-width:100%; color:inherit; background:var(--bg-card); }
</style>
