<script setup>
/**
 * DDL 预览 / 导出（v1.2 FR-24 / FR-25）
 * 由当前契约（含手动修改）即时生成：被引用表先建、字段注释标注引用关系、不建物理外键；
 * 支持折叠、复制全部、导出 .sql / Markdown（系统保存对话框，不可用时回退浏览器下载）。
 */
import { ref, computed } from 'vue';
import { buildDdl, buildDesignMarkdown, highlightDdl, DIALECT_LABEL } from '../../db-design.js';
import { activeSession, dbDialectOf, copyText, saveTextFile, showToast } from '../../store.js';

const props = defineProps({ contract: { type: Object, required: true } });
const collapsed = ref(false);
const dialect = computed(() => dbDialectOf());
const title = computed(() => activeSession()?.name || '库表设计');
const sql = computed(() => buildDdl(props.contract, dialect.value, null, { title: title.value }));
const html = computed(() => highlightDdl(sql.value));
const lineCount = computed(() => sql.value.split('\n').length);
const baseName = computed(() => `${title.value.replace(/[\\/:*?"<>|\s]+/g, '_')}-${dialect.value}`);

function onToggle() { collapsed.value = !collapsed.value; }
function onKey(ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onToggle(); } }
function onCopy() { copyText(sql.value, `已复制全部 DDL（${lineCount.value} 行）`); }
async function onExportSql() {
  const ok = await saveTextFile({ name: `${baseName.value}.sql`, content: sql.value, filters: [{ name: 'SQL', extensions: ['sql'] }] });
  if (ok) showToast('✓ 已导出 .sql', 2200);
}
async function onExportMd() {
  const ok = await saveTextFile({ name: `${baseName.value}.md`, content: buildDesignMarkdown(props.contract, dialect.value, title.value), filters: [{ name: 'Markdown', extensions: ['md'] }] });
  if (ok) showToast('✓ 已导出 Markdown', 2200);
}
</script>

<template>
  <div class="card db-ddl" :class="{ collapsed }">
    <header class="db-card-head db-ddl-head" role="button" tabindex="0" title="折叠 / 展开" @click="onToggle" @keydown="onKey">
      <h3>DDL 预览 <span class="db-muted">{{ lineCount }} 行 · {{ DIALECT_LABEL[dialect] }} · 被引用表先建（便于阅读）· 不建物理外键（引用关系见字段注释）</span></h3>
      <span class="db-ddl-actions">
        <button type="button" class="btn-ghost btn-sm" title="复制全部 DDL" @click.stop="onCopy">复制全部</button>
        <button type="button" class="btn-ghost btn-sm" title="导出 .sql 文件（FR-25）" @click.stop="onExportSql">导出 .sql</button>
        <button type="button" class="btn-ghost btn-sm" title="导出 Markdown 设计文档（FR-25）" @click.stop="onExportMd">导出 Markdown</button>
        <span class="db-ddl-chevron" aria-hidden="true"><svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg></span>
      </span>
    </header>
    <pre class="db-ddl-body" v-html="html"></pre>
  </div>
</template>
