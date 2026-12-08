<script setup>
/**
 * 表详情（v1.2 FR-16 / FR-17 / FR-19 / FR-20）
 * 字段表格（字段名 / 类型 / 可空 / 默认值 / 键 PK·REF·UK·AI / 注释）、索引、本表关联、复制单表 DDL；
 * 编辑模式：行内修改字段属性与注释、重命名字段（同步索引 / 关联）、增删字段、修改表注释、删除整表。
 * 所有修改经 store 落到当前契约：DDL 即时同步、确认态退回待确认并标记「已手动修改」。
 */
import { computed, nextTick, ref } from 'vue';
import { tableOf, relationsOf, refFieldSet, buildDdl, DB_STATUS_LABEL, KIND_LABEL } from '../../db-design.js';
import { activeSession, dbDialectOf, updateDbTable, updateDbField, addDbField, removeDbField, removeDbTable, copyText } from '../../store.js';

const props = defineProps({
  contract: { type: Object, required: true },
  tableId: { type: String, default: null },
  changes: { type: Object, default: null },
});
const editing = defineModel('editing', { type: Boolean, default: false });
const emit = defineEmits(['select', 'select-rel']);

const rootEl = ref(null);
const table = computed(() => tableOf(props.contract, props.tableId) || props.contract.tables[0] || null);
const refs = computed(() => (table.value ? refFieldSet(props.contract, table.value.id) : new Set()));
const rel = computed(() => (table.value ? relationsOf(props.contract, table.value.id) : { outgoing: [], incoming: [] }));
const dialect = computed(() => dbDialectOf());

function hasAnyKey(f) {
  return !!(f.pk || refs.value.has(f.name) || f.unique || f.autoIncrement);
}
const changeMarkOf = fieldName => { const m = props.changes; if (!m || !table.value) return ''; const id = table.value.id; if (m.addedTables.includes(id)) return 'add'; const mod = m.modifiedTables.find(x => x.id === id); if (!mod) return ''; if (fieldName) return mod.addedFields.includes(fieldName) ? 'add' : mod.modifiedFields.some(x => x.name === fieldName) ? 'mod' : ''; return 'mod'; };

function onCellChange(fieldName, key, value) {
  if (!table.value) return;
  updateDbField(table.value.id, fieldName, { [key]: value });
}
async function onAddField() {
  if (!table.value) return;
  addDbField(table.value.id, { name: 'new_field', type: 'VARCHAR(64)', nullable: true, default: '', comment: '' });
  await nextTick();
  // 新增字段一定追加在最后一行（即使重名变成 new_field2 也能准确聚焦）
  const inputs = rootEl.value?.querySelectorAll('input[data-k="name"]');
  const inp = inputs?.length ? inputs[inputs.length - 1] : null;
  if (inp) { inp.focus(); inp.select(); }
}
function onRemoveField(name) {
  if (!table.value) return;
  removeDbField(table.value.id, name);
}
function onDeleteTable() {
  if (!table.value) return;
  if (!window.confirm(`删除整表「${table.value.name}」？将连带删除其全部关联（FR-19）。`)) return;
  removeDbTable(table.value.id);
  editing.value = false;
}
function onCommentChange(ev) { if (table.value) updateDbTable(table.value.id, { comment: ev.target.value }); }
function onCopyDdl() { if (table.value) copyText(buildDdl(props.contract, dialect.value, table.value.id, { title: activeSession()?.name }), `已复制 ${table.value.name} 的 CREATE TABLE`); }
</script>

<template>
  <div v-if="table" ref="rootEl" class="card db-detail">
    <div class="db-detail-head">
      <div class="db-detail-title">
        <div class="db-detail-name">
          <span v-if="changeMarkOf(null)" class="field-mark" :class="changeMarkOf(null)">{{ changeMarkOf(null) === 'add' ? '+' : '~' }}</span>
          {{ table.name }}
          <span class="db-status" :class="table.status">{{ DB_STATUS_LABEL[table.status] || table.status }}</span>
          <span class="db-muted">{{ table.fields.length }} 个字段</span>
        </div>
        <input v-if="editing" class="db-detail-comment-input" :value="table.comment || ''" placeholder="表注释" aria-label="表注释" @change="onCommentChange">
        <div v-else class="db-detail-purpose"><strong>{{ table.comment || '（无注释）' }}</strong>{{ table.purpose ? ` · ${table.purpose}` : '' }}</div>
      </div>
      <div class="db-detail-actions">
        <button type="button" class="btn-ghost" title="复制当前表的 CREATE TABLE（含索引与字段注释）" @click="onCopyDdl">复制单表 DDL</button>
        <span class="edit-toggle">
          <button type="button" class="btn-ghost" :class="{ active: editing }" :title="editing ? '结束编辑' : '编辑模式：行内编辑 / 增删字段 / 删除整表（FR-19）；索引与关联请通过「调整设计」交给 AI（FR-20）'" @click="editing = !editing">{{ editing ? '✓ 完成编辑' : '✎ 编辑' }}</button>
        </span>
        <button v-if="editing" type="button" class="btn-ghost btn-danger" title="删除整表及其全部关联（需确认）" @click="onDeleteTable">删除整表</button>
      </div>
    </div>

    <div class="db-table-wrap">
      <table class="db-grid">
        <thead><tr><th>字段名</th><th>类型</th><th>可空</th><th>默认值</th><th>键</th><th>注释</th><th v-if="editing"></th></tr></thead>
        <tbody>
          <tr v-for="f in table.fields" :key="f.name" :class="{ 'row-new': changeMarkOf(f.name) === 'add' }">
            <template v-if="editing">
              <td><span v-if="changeMarkOf(f.name)" class="field-mark" :class="changeMarkOf(f.name)">{{ changeMarkOf(f.name) === 'add' ? '+' : '~' }}</span><input class="cell mono" data-k="name" :value="f.name" aria-label="字段名" @change="onCellChange(f.name, 'name', $event.target.value)"></td>
              <td><input class="cell mono" data-k="type" :value="f.type" aria-label="类型" @change="onCellChange(f.name, 'type', $event.target.value)"></td>
              <td><select class="cell" data-k="nullable" aria-label="可空" :value="f.nullable ? '1' : '0'" @change="onCellChange(f.name, 'nullable', $event.target.value === '1')"><option value="1">是</option><option value="0">否</option></select></td>
              <td><input class="cell mono" data-k="default" :value="f.default ?? ''" placeholder="—" aria-label="默认值" @change="onCellChange(f.name, 'default', $event.target.value)"></td>
              <td>
                <span v-if="f.pk" class="badge-key pk">PK</span><span v-if="refs.has(f.name)" class="badge-key ref" title="引用字段（逻辑关联，不建物理外键）">REF</span><span v-if="f.unique" class="badge-key uk">UK</span><span v-if="f.autoIncrement" class="badge-key ai">AI</span><span v-if="!hasAnyKey(f)" class="c-muted">—</span>
              </td>
              <td><input class="cell" data-k="comment" :value="f.comment || ''" aria-label="注释" @change="onCellChange(f.name, 'comment', $event.target.value)"></td>
              <td class="actions-cell"><button type="button" title="删除字段（同步清理索引与关联）" @click="onRemoveField(f.name)">✕</button></td>
            </template>
            <template v-else>
              <td><span v-if="changeMarkOf(f.name)" class="field-mark" :class="changeMarkOf(f.name)">{{ changeMarkOf(f.name) === 'add' ? '+' : '~' }}</span><span class="mono">{{ f.name }}</span></td>
              <td class="mono type">{{ f.type }}</td>
              <td><span :class="f.nullable ? 'pill-yes' : 'pill-no'">{{ f.nullable ? '是' : '否' }}</span></td>
              <td class="mono c-muted">{{ f.default ?? '—' }}</td>
              <td>
                <span v-if="f.pk" class="badge-key pk">PK</span><span v-if="refs.has(f.name)" class="badge-key ref" title="引用字段（逻辑关联，不建物理外键）">REF</span><span v-if="f.unique" class="badge-key uk">UK</span><span v-if="f.autoIncrement" class="badge-key ai">AI</span><span v-if="!hasAnyKey(f)" class="c-muted">—</span>
              </td>
              <td>{{ f.comment || '' }}</td>
            </template>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="editing" class="db-field-foot">
      <button type="button" class="btn-ghost btn-sm" @click="onAddField">＋ 新增字段</button>
      <span class="db-muted">修改后 DDL 即时同步；重新生成将覆盖手动修改</span>
    </div>

    <div class="db-two-col">
      <div>
        <div class="db-subhead">索引 <span class="db-muted">{{ (table.indexes || []).length }} 个 · 主键由字段 PK 推导</span></div>
        <div class="db-index-list">
          <div v-for="ix in table.indexes || []" :key="ix.name" class="db-index"><span class="idx-name">{{ ix.name }}</span><span class="idx-cols">({{ ix.columns.join(', ') }})</span><span v-if="ix.unique" class="badge-key uk">UNIQUE</span></div>
          <p v-if="!(table.indexes || []).length" class="db-empty-inline">仅主键</p>
        </div>
      </div>
      <div>
        <div class="db-subhead">本表关联 <span class="db-muted">本表引用他表 {{ rel.outgoing.length }} · 被他表引用 {{ rel.incoming.length }}</span></div>
        <div class="db-rel-chips">
          <button v-for="r in rel.outgoing" :key="`o-${r.id}`" type="button" class="db-rel-chip" :title="`${r.from.columns.join(', ')} → ${r.to.table}.${r.to.columns.join(', ')} · ${KIND_LABEL[r.kind]}`" @click="emit('select-rel', r.id, r.to.table)"><span class="dir">→</span><span class="mono">{{ r.to.table }}</span><span class="db-muted">{{ r.from.columns.join(', ') }}</span><span class="card-kind" :class="r.kind">{{ KIND_LABEL[r.kind] }}</span></button>
          <button v-for="r in rel.incoming" :key="`i-${r.id}`" type="button" class="db-rel-chip" :title="`${r.from.table}.${r.from.columns.join(', ')} → ${r.to.columns.join(', ')} · ${KIND_LABEL[r.kind]}`" @click="emit('select-rel', r.id, r.from.table)"><span class="dir">←</span><span class="mono">{{ r.from.table }}</span><span class="db-muted">{{ r.to.columns.join(', ') }}</span><span class="card-kind" :class="r.kind">{{ KIND_LABEL[r.kind] }}</span></button>
          <p v-if="!rel.outgoing.length && !rel.incoming.length" class="db-empty-inline">暂无关联</p>
        </div>
      </div>
    </div>
  </div>
  <div v-else class="card db-detail"><p class="db-empty-inline">没有表</p></div>
</template>
