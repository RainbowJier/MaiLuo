<script setup>
import { computed, onMounted, ref } from 'vue';
import { daysBetween, taskStates, withStatus } from '../../../shared/schedule.mjs';

const props = defineProps({ editor: Object, versions: Array, busy: Boolean, error: String });
const emit = defineEmits(['close', 'save']);
const dialog = ref(null);
const draft = ref({ ...props.editor.value });
const versionForm = props.editor.type === 'version';
const title = versionForm ? '新建版本' : props.editor.id ? '编辑任务' : '新建任务';
const warning = computed(() => {
  const t = draft.value;
  const v = props.versions.find(v => v.id === t.versionId);
  if (v?.due && t.end > v.due) return `结束日期超出 ${v.name} 交付日 ${daysBetween(v.due, t.end)} 天，仍可按所选日期保存。`;
  return '';
});
function save() {
  emit('save', { type: props.editor.type, id: props.editor.id, value: { ...draft.value } });
}
function remove() {
  if (window.confirm(`确定删除任务「${props.editor.value.name}」吗？`)) emit('save', { type: 'delete', id: props.editor.id });
}
onMounted(() => dialog.value.showModal());
</script>

<template>
  <dialog ref="dialog" class="sc-drawer" aria-labelledby="sc-dialog-title" @cancel.prevent="emit('close')">
    <form @submit.prevent="save">
      <header><h2 id="sc-dialog-title">{{ title }}</h2><button type="button" class="btn-icon" aria-label="关闭" @click="emit('close')">✕</button></header>
      <fieldset :disabled="busy">
        <label>{{ versionForm ? '版本号' : '任务名称' }}
          <input v-model="draft.name" autofocus required data-testid="schedule-name" :maxlength="versionForm ? undefined : 80" :placeholder="versionForm ? '例如 春节版、2026-12 或 1.4.3' : '输入任务名称'" />
        </label>
        <label v-if="versionForm">计划交付日期<input v-model="draft.due" data-testid="schedule-due" type="date" required /></label>
        <template v-else>
          <label>所属版本
            <select v-model="draft.versionId" data-testid="schedule-target">
              <option v-for="v in versions" :key="v.id" :value="v.id">{{ v.name }}{{ v.due ? `　·　${v.due} 交付` : '' }}</option>
            </select>
          </label>
          <div class="sc-pair">
            <label>开始日期<input v-model="draft.start" type="date" required data-testid="schedule-start" /></label>
            <label>结束日期<input v-model="draft.end" type="date" required :min="draft.start" data-testid="schedule-end" /></label>
          </div>
          <div class="sc-pair">
            <label>任务状态<select :value="draft.status" @change="draft = withStatus(draft, $event.target.value)">
              <option v-for="(label, key) in taskStates" :key="key" :value="key">{{ label }}</option>
            </select></label>
            <label>完成进度（%）<input v-model.number="draft.progress" type="number" required min="0" max="100" /></label>
          </div>
          <label>备注<textarea v-model="draft.note" placeholder="补充任务内容或注意事项（选填）" maxlength="10000" rows="5" /></label>
          <p v-if="warning" role="status" class="sc-warning">{{ warning }}</p>
        </template>
        <p v-if="error" class="sc-error" role="alert">{{ error }}</p>
      </fieldset>
      <footer>
        <button v-if="editor.id" class="btn-ghost sc-remove" type="button" data-testid="schedule-delete" :disabled="busy" @click="remove">删除任务</button>
        <button class="btn-secondary" type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button class="btn-primary" data-testid="schedule-save" :disabled="busy">{{ versionForm ? '创建版本' : editor.id ? '保存修改' : '创建任务' }}</button>
      </footer>
    </form>
  </dialog>
</template>
