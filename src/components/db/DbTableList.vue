<script setup>
/** 表清单（v1.2 FR-15 / FR-22）：搜索、排序、状态标记、变更角标；点击选中表（不自动滚动页面） */
import { computed } from 'vue';
import { DB_STATUS_LABEL, relationsOf, changeMark } from '../../db-design.js';
import AppSelect from '../AppSelect.vue';

const SORT_OPTIONS = [
  { value: 'name', label: '按名称' },
  { value: 'fields', label: '按字段数' },
  { value: 'relations', label: '按关联数' },
];

const props = defineProps({
  contract: { type: Object, required: true },
  selected: { type: String, default: null },
  changes: { type: Object, default: null },   // diffDbDesign 结果；关闭变更摘要后为 null
});
const filter = defineModel('filter', { type: String, default: '' });
const sort = defineModel('sort', { type: String, default: 'name' });
const emit = defineEmits(['select']);

const items = computed(() => {
  const q = filter.value.trim().toLowerCase();
  const list = props.contract.tables.filter(t => !q || t.name.toLowerCase().includes(q) || String(t.comment || '').toLowerCase().includes(q));
  const relCount = id => { const r = relationsOf(props.contract, id); return r.outgoing.length + r.incoming.length; };
  return list
    .sort((a, b) => sort.value === 'fields' ? b.fields.length - a.fields.length : sort.value === 'relations' ? relCount(b.id) - relCount(a.id) : a.name.localeCompare(b.name))
    .map(t => ({ t, relCount: relCount(t.id), mark: changeMark(props.changes, t.id) }));
});
</script>

<template>
  <aside class="card db-table-list">
    <div class="db-list-head">
      <input v-model="filter" class="db-search" placeholder="搜索表名 / 注释" aria-label="搜索表">
      <AppSelect v-model="sort" :options="SORT_OPTIONS" aria-label="排序" placement="bottom-end" class="db-sort-select" test-id="db-sort-select" :menu-min-width="112" />
    </div>
    <div class="db-list" role="listbox" aria-label="表清单">
      <button v-for="it in items" :key="it.t.id" type="button" class="db-item" :class="{ active: it.t.id === selected }" role="option"
              :aria-selected="it.t.id === selected" :title="`${it.t.name} · ${it.t.fields.length} 字段 · ${it.relCount} 关联`" @click="emit('select', it.t.id)">
        <span class="db-item-top">
          <span v-if="it.mark" class="field-mark" :class="it.mark">{{ it.mark === 'add' ? '+' : '~' }}</span>
          <span class="db-item-name">{{ it.t.name }}</span>
          <span class="db-status" :class="it.t.status">{{ DB_STATUS_LABEL[it.t.status] || it.t.status }}</span>
        </span>
        <span class="db-item-comment">{{ it.t.comment || '（无注释）' }}</span>
        <span class="db-item-meta"><span>{{ it.t.fields.length }} 字段</span><span>·</span><span>{{ it.relCount }} 关联</span></span>
      </button>
      <div v-if="!items.length" class="db-list-empty">{{ contract.tables.length ? '没有匹配的表' : '没有表' }}</div>
    </div>
  </aside>
</template>
