<script setup>
import { computed, onMounted, ref } from 'vue';
import { daysBetween, taskStates, withStatus } from '../../../shared/schedule.mjs';

const props = defineProps({ editor: Object, versions: Array, busy: Boolean, error: String });
const emit = defineEmits(['close', 'save']);
const dialog = ref(null);
const draft = ref({ ...props.editor.value });
const editingVersion = props.editor.type === 'versionEdit';
const versionForm = editingVersion || props.editor.type === 'version';
const title = editingVersion ? '管理版本' : versionForm ? '新建版本' : props.editor.id ? '编辑任务' : '新建任务';
const completed = computed(() => props.editor.tasks.filter(t => t.status === 'done').length);
const beyondDue = computed(() => props.editor.tasks.filter(t => t.end > draft.value.due).length);
const taskVersions = computed(() => props.versions.filter(v =>
  !v.archived || (props.editor.id && v.id === props.editor.value.versionId)
));
if (!versionForm && !props.editor.id && !taskVersions.value.some(v => v.id === draft.value.versionId)) {
  draft.value.versionId = 0;
}
const warning = computed(() => {
  const t = draft.value;
  const v = props.versions.find(v => v.id === t.versionId);
  if (v?.due && t.end > v.due) return `结束日期超出 ${v.name} 交付日 ${daysBetween(v.due, t.end)} 天，仍可按所选日期保存。`;
  return '';
});
function save() {
  const value = versionForm ? { name: draft.value.name.trim(), due: draft.value.due } : { ...draft.value };
  emit('save', { type: props.editor.type, id: props.editor.id, value });
}
function toggleArchive() {
  emit('save', { type: 'versionArchive', id: props.editor.id, value: !props.editor.value.archived });
}
function removeVersion() {
  const { id, tasks, value } = props.editor;
  if (window.confirm(`确定删除版本「${value.name}」吗？\n该版本的 ${tasks.length} 项任务将移至「未分配」，任务内容和日期保持不变。`)) {
    emit('save', { type: 'versionDelete', id });
  }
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
        <label>{{ versionForm ? '版本名称' : '任务名称' }}
          <input v-model="draft.name" autofocus required data-testid="schedule-name" :maxlength="versionForm ? undefined : 80" :placeholder="versionForm ? '例如 春节版、2026-12 或 1.4.3' : '输入任务名称'" />
        </label>
        <template v-if="versionForm">
          <label>计划交付日期<input v-model="draft.due" data-testid="schedule-due" type="date" required /></label>
          <template v-if="editingVersion">
            <div class="version-counts">
              <span>共 {{ editor.tasks.length }} 项任务</span><span>已完成 {{ completed }} 项</span>
            </div>
            <p v-if="draft.due && (beyondDue || draft.due !== editor.value.due)" class="sc-warning" role="status">
              {{ beyondDue }} 项任务超出{{ draft.due !== editor.value.due ? '新的' : '' }}交付日，任务日期保持不变。
            </p>
            <section class="version-actions">
              <h3>版本操作</h3>
              <button type="button" class="btn-secondary" data-testid="schedule-archive" @click="toggleArchive">
                {{ editor.value.archived ? '恢复版本' : '归档版本' }}
              </button>
              <p>{{ editor.value.archived ? '恢复后，版本及任务将按原顺序显示在「全部版本」中。' : '归档后从「全部版本」隐藏，可在版本下拉框中恢复。' }}</p>
              <button type="button" class="btn-secondary sc-remove" data-testid="schedule-version-delete" @click="removeVersion">删除版本</button>
              <p>保留全部任务和日期，移至「未分配」。</p>
            </section>
          </template>
        </template>
        <template v-else>
          <label>所属版本
            <select v-model="draft.versionId" data-testid="schedule-target">
              <option v-for="v in taskVersions" :key="v.id" :value="v.id">{{ v.name }}{{ v.archived ? '（已归档）' : '' }}{{ v.due ? `　·　${v.due} 交付` : '' }}</option>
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
        <button v-if="!versionForm && editor.id" class="btn-ghost sc-remove" type="button" data-testid="schedule-delete" :disabled="busy" @click="remove">删除任务</button>
        <button class="btn-secondary" type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button class="btn-primary" data-testid="schedule-save" :disabled="busy">{{ editor.id ? '保存修改' : versionForm ? '创建版本' : '创建任务' }}</button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.version-counts, .version-actions { color: var(--text-secondary); font-size: 13px; }
.version-counts { display: flex; justify-content: space-between; }
.version-actions { display: grid; justify-items: start; gap: 10px; margin-top: 12px; padding-top: 20px; border-top: 1px solid var(--border-soft); }
.version-actions h3 { font-size: inherit; color: var(--text-primary); }
.version-actions .sc-remove { margin-top: 10px; }
</style>
