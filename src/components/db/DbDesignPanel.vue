<script setup>
/**
 * 数据库表设计面板（v1.2 第二个 Tab，FR-3 ~ FR-27）
 * 状态：空状态（引导生成）→ 生成中（骨架 + 阶段文案）→ 结果视图：
 *   门禁栏（确认 / 返回讨论 / 重新生成）→ 本次变更摘要 → 工具栏（方言 / 统计 / 调整设计）
 *   → 工作台（表清单 + ER 画布）→ 表详情 → 表关联列表 → DDL 预览 / 导出
 * 数据全部来自 store（session.stages.dbDesign.data），组件只负责编排与交互。
 */
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import {
  dbDesignStats, diffCount, diffDbDesignAgainstSchema, mergeDbDiffs, tableOf, resolveOpenQuestionItems,
  KIND_LABEL, ON_DELETE_LABEL, DB_DIALECTS, DIALECT_LABEL, DB_FIELD_CHANGE_LABEL, FILL_OPEN_QUESTION_OPTIONS_PROMPT,
} from '../../db-design.js';
import { isDiscussionComplete } from '../../session-key.js';
import {
  S, activeSession, currentDbDesign, currentDbLint, currentDbHistory,
  canUndoDb, canRedoDb, undoDbEdit, redoDbEdit, rollbackDbDesign,
  dbDialectOf, dbOpenQuestionDraftsOf, saveDbOpenQuestionDrafts,
  ensureDbSchemaBaseline, runStage, backToDiscussion, confirmAndAdvance, adjustDbDesign, setDbDialect, dismissDbChanges,
} from '../../store.js';
import DbErGraph from './DbErGraph.vue';
import DbTableList from './DbTableList.vue';
import DbTableDetail from './DbTableDetail.vue';
import DbDdlPanel from './DbDdlPanel.vue';
import DbOpenQuestions from './DbOpenQuestions.vue';
import AppSelect from '../AppSelect.vue';
import { askConfirm } from '../../ui/confirm.js';
import { useDelayedBusy } from '../../ui/waiting.js';
import '../../styles/db-design.css';

const GEN_CAPTIONS = ['正在只读扫描后端实体 / Mapper / SQL，归纳现有库表…', '正在结合需求讨论推导表结构…', '正在整理表关联、索引与待决问题…', '正在抽取 JSON 契约并归一化…'];

const session = computed(() => activeSession());
const contract = computed(() => currentDbDesign());
const slot = computed(() => session.value?.stages?.dbDesign || null);
const generating = computed(() => !!S.analyzing && session.value?.runningStage === 'dbDesign');
const showSkeleton = useDelayedBusy(() => generating.value, { delay: 220, minShow: 450 });
const confirmed = computed(() => !!slot.value?.confirmed);
const manual = computed(() => !!session.value && !!S.dbManual[session.value.id]);
const changes = computed(() => (session.value ? S.dbChanges[session.value.id] || null : null));
const sessionRoot = computed(() => String(session.value?.projectRoot || S.config.root || '').trim());
const schemaDiff = computed(() => {
  const base = sessionRoot.value ? S.dbSchemaByRoot[sessionRoot.value] : null;
  if (!base || !contract.value) return null;
  const d = diffDbDesignAgainstSchema(base, contract.value);
  return diffCount(d) > 0 ? d : null;
});
const effectiveChanges = computed(() => mergeDbDiffs(schemaDiff.value, changes.value?.summary || null));
const changeSource = computed(() => {
  const hasSession = !!(changes.value?.summary && diffCount(changes.value.summary) > 0);
  const hasSchema = !!schemaDiff.value;
  if (hasSession && hasSchema) return 'merged';
  if (hasSchema) return 'schema';
  if (hasSession) return 'session';
  return '';
});
const lintItems = computed(() => currentDbLint.value || []);
const lintCounts = computed(() => {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const item of lintItems.value) {
    if (item?.severity === 'error') counts.error += 1;
    else if (item?.severity === 'warning') counts.warning += 1;
    else counts.info += 1;
  }
  return counts;
});
const lintOpen = ref(false);
const historyOpen = ref(false);
const historyMenuRef = ref(null);
const stats = computed(() => (contract.value ? dbDesignStats(contract.value) : null));
const dialect = computed(() => dbDialectOf());
const selectedId = computed(() => (contract.value ? (tableOf(contract.value, S.dbSelected) ? S.dbSelected : contract.value.tables[0]?.id) : null));
const highlightedRel = ref(null);
const adjustText = ref('');
const caption = ref(GEN_CAPTIONS[0]);
const er = ref(null);
const oqRef = ref(null);
let capT = null;

function onDocClick(ev) {
  if (!historyOpen.value) return;
  if (historyMenuRef.value && !historyMenuRef.value.contains(ev.target)) {
    historyOpen.value = false;
  }
}
function onDocKeydown(ev) {
  if (ev.key === 'Escape' && historyOpen.value) historyOpen.value = false;
}
onMounted(() => {
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKeydown);
  if (contract.value) void ensureDbSchemaBaseline(session.value);
});
watch(() => [session.value?.id, sessionRoot.value, !!contract.value], ([, , hasContract]) => {
  if (hasContract) void ensureDbSchemaBaseline(session.value);
});
onBeforeUnmount(() => {
  clearInterval(capT);
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('keydown', onDocKeydown);
});

/* 生成中：阶段文案随时间推进（FR-10） */
watch(generating, on => {
  clearInterval(capT);
  if (!on) return;
  let i = 0; caption.value = GEN_CAPTIONS[0];
  capT = setInterval(() => { i = Math.min(i + 1, GEN_CAPTIONS.length - 1); caption.value = GEN_CAPTIONS[i]; }, 1600);
}, { immediate: true });

/* 讨论是否完成：v1.2 起是本 Tab 的门禁（FR-4a），未完成时不能生成 */
const discussionComplete = computed(() => isDiscussionComplete(session.value));

/* 本次变更摘要（FR-22）：新增 / 修改 / 删除 三列 */
const changeCols = computed(() => {
  const d = changes.value?.summary; if (!d || !contract.value) return null;
  const name = id => tableOf(contract.value, id)?.name || id;
  const label = c => DB_FIELD_CHANGE_LABEL[c] || c;
  const added = [
    ...d.addedTables.map(id => ({ id, kind: 'add', sub: '' })),
    ...d.modifiedTables.filter(m => m.addedFields.length).map(m => ({ id: m.id, kind: 'add', sub: `+ ${m.addedFields.join('、')}` })),
    ...d.addedRelations.map(id => ({ id, kind: 'add', rel: true, sub: '关联' })),
  ];
  const modified = d.modifiedTables.filter(m => m.modifiedFields.length || m.comment != null).map(m => ({
    id: m.id, kind: 'mod',
    sub: m.modifiedFields.map(x => `${x.name}（${x.changes.map(label).join('/')}）`).join('、') || '表注释',
  }));
  const removed = [
    ...d.removedTables.map(id => ({ id, kind: 'del', sub: '' })),
    ...d.modifiedTables.filter(m => m.removedFields.length).map(m => ({ id: m.id, kind: 'del', sub: `− ${m.removedFields.join('、')}` })),
    ...d.removedRelations.map(id => ({ id, kind: 'del', rel: true, sub: '关联' })),
  ];
  return [{ title: '新增', items: added, mk: 'add' }, { title: '修改', items: modified, mk: 'mod' }, { title: '删除', items: removed, mk: 'del' }];
});

/* 门禁 / 生成 / 调整（FR-26 / FR-23 / FR-21） */
const gateSummary = computed(() => {
  if (!stats.value) return '';
  const n = changes.value ? ` · 本次 ${diffCount(changes.value.summary)} 处变更` : '';
  return `共 ${stats.value.tables} 张表 · ${stats.value.fields} 个字段 · ${stats.value.relations} 条关联${n}${confirmed.value ? '；可进入功能代码设计' : '；确认后进入功能代码设计'}`;
});
function generate() { runStage('dbDesign'); }
async function regenerate() {
  if (manual.value || confirmed.value) {
    const ok = await askConfirm({
      title: '重新生成表设计',
      message: '重新生成将从零覆盖当前表设计（含手动修改），继续？',
      confirmText: '确认重新生成',
      danger: true,
    });
    if (!ok) return;
  }
  highlightedRel.value = null;
  runStage('dbDesign');
}
async function onAdjust() {
  if (S.analyzing) return;
  const text = adjustText.value.trim();
  if (!text) { adjustText.value = ''; return; }
  const started = await adjustDbDesign(text);
  // 只有指令真正发出、且期间用户没改写输入框时才清空，避免忙碌或失败时吞掉输入
  if (started && adjustText.value.trim() === text) adjustText.value = '';
}
function onAdjustEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void onAdjust();
}
function onDialect(value) { setDbDialect(value); }
function onSelect(id) { S.dbSelected = id; highlightedRel.value = null; }
function onSelectRel(relId, tableId) {
  highlightedRel.value = relId;
  if (relId && tableId && tableOf(contract.value, tableId)) S.dbSelected = tableId;
}
function onRelationRow(r) {
  onSelectRel(r.id, r.from.table);
  if (!er.value?.isFullscreen?.()) document.querySelector('.db-canvas-body')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
const relEnd = e => (e.columns?.length ? `${e.table}.${e.columns.join(', ')}` : `${e.table}（无引用字段）`);
const openQuestionCount = computed(() => resolveOpenQuestionItems(contract.value).length);
const openQuestionDrafts = computed(() => dbOpenQuestionDraftsOf(session.value));
function onUpdateOpenQuestionDrafts(drafts) {
  saveDbOpenQuestionDrafts(drafts, session.value);
}
function onFillOpenQuestions(text) {
  adjustText.value = text;
  const input = document.querySelector('.db-adjust-input');
  input?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  input?.focus({ preventScroll: true });
}
async function onApplyOpenQuestions(text) {
  if (S.analyzing || !text) return;
  // 不在请求发出时提前清空草稿：AI 移除已解决问题时会自动裁剪；取消或失败时保留用户已选方案
  await adjustDbDesign(text);
}
async function onRequestQuestionOptions() {
  if (S.analyzing) return;
  await adjustDbDesign(FILL_OPEN_QUESTION_OPTIONS_PROMPT);
}

function lintSeverityLabel(sev) {
  return { error: '错误', warning: '警告', info: '提示' }[sev] || sev;
}
function onLintItemClick(item) {
  if (!item?.tableId || !contract.value) return;
  const target = tableOf(contract.value, item.tableId)
    || (contract.value.tables || []).find(t => t.name === item.tableId);
  if (!target) return;
  onSelect(target.id);
}
function historySourceLabel(src) {
  return { ai: 'AI 生成', manual: '手动修改', rollback: '回滚快照' }[src] || '快照';
}
function formatHistoryTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function onRollback(idx) {
  historyOpen.value = false;
  highlightedRel.value = null;
  rollbackDbDesign(idx);
}

/* 头部主按钮（DetailPanel）复用面板的重新生成确认逻辑 */
defineExpose({ regenerate, generate });
</script>

<template>
  <div class="tab-db">
    <!-- 空状态（FR-3） -->
    <div v-if="!contract && !generating" class="db-empty">
      <div class="empty-illustration db-empty-ill" aria-hidden="true">
        <svg viewBox="0 0 160 110" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect x="14" y="16" width="54" height="40" rx="7" class="ill-card ill-a"/>
          <path d="M14 30h54M30 30v26M46 30v26" class="ill-grid"/>
          <rect x="92" y="58" width="54" height="40" rx="7" class="ill-card ill-b"/>
          <path d="M92 72h54M108 72v26M124 72v26" class="ill-grid"/>
          <path d="M68 46 C 86 46, 78 78, 92 78" class="ill-link"/>
          <circle cx="68" cy="46" r="3.5" class="ill-dot"/><circle cx="92" cy="78" r="3.5" class="ill-dot"/>
        </svg>
      </div>
      <h2 class="empty-title">还没有库表设计</h2>
      <p class="empty-desc">基于「需求讨论」与项目现有代码（只读），生成这个需求的库表设计：表、字段、索引与表关联，确认后即可进入拆分任务。</p>
      <p v-if="!discussionComplete" class="db-empty-hint">请返回需求讨论，确认文档后再生成表设计。</p>
      <div class="db-empty-actions">
        <button type="button" class="btn-primary" :disabled="S.analyzing || !discussionComplete" @click="generate">⚙ 生成表设计</button>
        <button type="button" class="btn-ghost" @click="backToDiscussion">← 返回需求讨论</button>
      </div>
    </div>

    <!-- 生成中骨架（FR-10） -->
    <div v-else-if="generating" class="skeleton-stage db-skeleton" :class="{ 'is-revealed': showSkeleton }">
      <p class="sk-caption">{{ caption }}</p>
      <div class="sk-row">
        <div class="sk-card sk-list"><div class="sk-line w60"></div><div class="sk-line w90"></div><div class="sk-line w70"></div><div class="sk-line w80"></div><div class="sk-line w50"></div><div class="sk-line w75"></div></div>
        <div class="sk-card sk-canvas"><div class="sk-line w40"></div><div class="sk-line w95"></div><div class="sk-line w85"></div><div class="sk-line w60"></div><div class="sk-line w90"></div><div class="sk-line w35"></div><div class="sk-line w70"></div><div class="sk-line w55"></div></div>
      </div>
    </div>

    <!-- 结果视图 -->
    <div v-else-if="contract" class="db-result">
      <div class="gate-bar">
        <div class="gate-info">
          <span class="gate-badge" :class="confirmed ? 'confirmed' : 'pending'">{{ confirmed ? '✓ 库表设计已确认' : '待确认库表设计' }}</span>
          <span v-if="manual" class="gate-badge manual" title="存在手动修改（FR-19）">✎ 已手动修改</span>
          <span class="gate-summary">{{ gateSummary }}</span>
        </div>
        <div class="gate-actions">
          <button type="button" class="btn-ghost" title="返回讨论不丢失已生成的设计（FR-27）" @click="backToDiscussion">💬 返回讨论</button>
          <button type="button" class="btn-ghost" title="从零重新生成，有手动修改时将二次确认（FR-23）" :disabled="S.analyzing" @click="regenerate">↻ 重新生成</button>
          <button type="button" class="btn-primary" :disabled="confirmed" @click="confirmAndAdvance('dbDesign')">{{ confirmed ? '✓ 已确认' : '✓ 确认表设计' }}</button>
        </div>
      </div>

      <!-- 本次变更摘要（FR-22）：可关闭；关闭后表清单 / 字段表格角标消失 -->
      <div v-if="changeCols" class="card change-card">
        <header class="change-head">
          <span class="change-flag">✨ 本次变更</span>
          <span class="change-summary">共 {{ changes.count }} 处：新增 {{ changes.summary.addedTables.length }} 表 / 修改 {{ changes.summary.modifiedTables.length }} 表 / 删除 {{ changes.summary.removedTables.length }} 表，新增 {{ changes.summary.addedRelations.length }} 条关联</span>
          <button type="button" class="fd-close" title="关闭变更摘要（清除角标）" @click="dismissDbChanges()"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
        </header>
        <div class="change-body">
          <div v-for="col in changeCols" :key="col.title" class="change-col">
            <h4>{{ col.title }}</h4>
            <ul>
              <li v-for="it in col.items" :key="`${col.mk}-${it.id}-${it.sub}`"><span class="mk" :class="col.mk">{{ col.mk === 'add' ? '+' : col.mk === 'mod' ? '~' : '−' }}</span><span class="mono">{{ it.rel ? it.id : (tableOf(contract, it.id)?.name || it.id) }}</span><span v-if="it.sub" class="sub">{{ it.sub }}</span></li>
              <li v-if="!col.items.length" class="empty">无</li>
            </ul>
          </div>
        </div>
      </div>

      <!-- 工具栏（FR-9 方言 / FR-18 统计 / FR-21 调整设计） -->
      <div class="card db-toolbar">
        <div class="db-toolbar-row">
          <div class="db-toolbar-title">
            <h2>库表设计</h2>
            <span class="db-dialect-badge">{{ DIALECT_LABEL[dialect] }}</span>
            <span v-if="stats" class="db-stats">
              <span class="stat-chip"><b>{{ stats.tables }}</b>表</span>
              <span class="stat-chip"><b>{{ stats.fields }}</b>字段</span>
              <span class="stat-chip"><b>{{ stats.relations }}</b>关联</span>
              <span class="stat-chip new"><b>{{ stats.newTables }}</b>新增</span>
              <span class="stat-chip existing"><b>{{ stats.existingTables }}</b>现有 / 变更</span>
            </span>
          </div>
          <div class="db-toolbar-actions">
            <div v-if="canUndoDb || canRedoDb" class="db-undo-group">
              <button type="button" class="btn-ghost btn-sm" :disabled="!canUndoDb" title="撤销最近一次手动修改" @click="undoDbEdit">↶ 撤销</button>
              <button type="button" class="btn-ghost btn-sm" :disabled="!canRedoDb" title="重做最近一次撤销的修改" @click="redoDbEdit">↷ 重做</button>
            </div>
            <div v-if="currentDbHistory.length > 0" ref="historyMenuRef" class="db-history-menu">
              <button type="button" class="btn-ghost btn-sm" :aria-expanded="historyOpen" title="查看并回滚历史快照" @click.stop="historyOpen = !historyOpen">
                历史版本 ({{ currentDbHistory.length }})
              </button>
              <div v-if="historyOpen" class="db-history-popover" role="menu">
                <div class="db-history-head">
                  <span>历史快照</span>
                  <span class="db-muted">回滚前保留当前版本</span>
                </div>
                <div class="db-history-list">
                  <button
                    v-for="(item, idx) in currentDbHistory"
                    :key="`${item.version}-${item.at}-${idx}`"
                    type="button"
                    class="db-history-item"
                    @click="onRollback(idx)"
                  >
                    <span class="db-history-ver mono">v{{ item.version }}</span>
                    <span class="db-history-src">{{ historySourceLabel(item.source) }}</span>
                    <span class="db-history-meta">{{ item.data?.tables?.length || 0 }} 表 · {{ formatHistoryTime(item.at) }}</span>
                    <span class="db-history-act">回滚</span>
                  </button>
                </div>
              </div>
            </div>
            <label class="db-dialect-wrap" title="自动探测得到，可手动覆盖；DDL 即时按新方言重新生成，下一次生成 / 调整时作为目标方言写入提示词（FR-9）">
              <span>目标方言</span>
              <AppSelect :model-value="dialect" :options="DB_DIALECTS" aria-label="目标方言" placement="bottom-end" test-id="db-dialect-select" @update:model-value="onDialect" />
            </label>
          </div>
        </div>
        <div class="db-adjust">
          <span class="db-adjust-icon" aria-hidden="true">✨</span>
          <input v-model="adjustText" class="db-adjust-input" placeholder="告诉 AI 如何调整设计，例如：给订单表增加退款状态字段，并补充退款单表" aria-label="调整设计指令" @keydown.enter="onAdjustEnter">
          <button type="button" class="btn-primary" :disabled="S.analyzing || !adjustText.trim()" title="把指令与当前契约（含手动修改）一并交给 AI，仅应用本次变更（FR-21）" @click="onAdjust">
            <svg v-if="generating" class="spin-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/></svg>
            {{ generating ? '调整中…' : '调整设计' }}
          </button>
        </div>
      </div>

      <!-- 待决问题（置顶独立交互卡片：支持推荐项、多选项点选与一键汇总到调整设计） -->
      <DbOpenQuestions
        v-if="openQuestionCount"
        ref="oqRef"
        :contract="contract"
        :session-id="session?.id ?? null"
        :drafts="openQuestionDrafts"
        :busy="S.analyzing"
        @fill="onFillOpenQuestions"
        @apply="onApplyOpenQuestions"
        @request-options="onRequestQuestionOptions"
        @update:drafts="onUpdateOpenQuestionDrafts"
      />

      <!-- 规范检查（Lint）条：仅存在诊断项时展示，可折叠 -->
      <div v-if="lintItems.length > 0" class="card db-lint-bar" :class="{ open: lintOpen }">
        <button type="button" class="db-lint-head" :aria-expanded="lintOpen" @click="lintOpen = !lintOpen">
          <span class="db-lint-title">规范检查（Lint）</span>
          <span class="db-lint-pills">
            <span v-if="lintCounts.error" class="lint-pill error">{{ lintCounts.error }} 错误</span>
            <span v-if="lintCounts.warning" class="lint-pill warning">{{ lintCounts.warning }} 警告</span>
            <span v-if="lintCounts.info" class="lint-pill info">{{ lintCounts.info }} 提示</span>
          </span>
          <span class="db-lint-summary db-muted">共 {{ lintItems.length }} 项</span>
          <span class="db-lint-chevron" aria-hidden="true">
            <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg>
          </span>
        </button>
        <ul v-if="lintOpen" class="db-lint-list">
          <li v-for="(item, idx) in lintItems" :key="`${item.rule}-${item.tableId || ''}-${item.field || ''}-${idx}`">
            <button
              type="button"
              class="db-lint-item"
              :class="{ clickable: !!item.tableId }"
              :disabled="!item.tableId"
              @click="onLintItemClick(item)"
            >
              <span class="lint-pill" :class="item.severity">{{ lintSeverityLabel(item.severity) }}</span>
              <span class="db-lint-rule mono">{{ item.rule }}</span>
              <span class="db-lint-msg">{{ item.message }}</span>
            </button>
          </li>
        </ul>
      </div>

      <!-- 工作台：左栏表清单（FR-15）+ 右侧 ER 画布（FR-11 ~ FR-13） -->
      <div class="db-workbench">
        <DbTableList v-model:filter="S.dbFilter" v-model:sort="S.dbSort" :contract="contract" :selected="selectedId" :changes="effectiveChanges" @select="onSelect" />
        <DbErGraph ref="er" v-model:only-related="S.dbOnlyRelated" :contract="contract" :selected="selectedId" :highlighted-rel="highlightedRel" :changes="effectiveChanges" @select="onSelect" @select-rel="onSelectRel" />
      </div>

      <!-- 表详情（FR-16 / FR-17 / FR-19 / FR-20） -->
      <DbTableDetail v-model:editing="S.dbEditing" :contract="contract" :table-id="selectedId" :changes="effectiveChanges" :change-source="changeSource" @select-rel="onSelectRel" />

      <!-- 表关联列表（FR-14） -->
      <div class="card db-relations">
        <header class="db-card-head">
          <h3>表关联列表</h3>
          <span class="db-muted">{{ contract.relations.length }} 条 · 直接 {{ contract.relations.filter(r => r.kind === 'direct').length }} / 间接 {{ contract.relations.filter(r => r.kind === 'indirect').length }} · 不建物理外键</span>
        </header>
        <div class="db-table-wrap">
          <table class="db-grid">
            <thead><tr><th>子表.字段</th><th></th><th>父表.字段</th><th>基数</th><th>关联方式</th><th>删除策略（应用层）</th><th>说明</th></tr></thead>
            <tbody>
              <tr v-for="r in contract.relations" :key="r.id" class="clickable" :class="{ active: r.id === highlightedRel }" :data-rel="r.id" @click="onRelationRow(r)">
                <td class="mono">{{ relEnd(r.from) }}</td><td class="c-muted">→</td><td class="mono">{{ relEnd(r.to) }}</td>
                <td><span class="card-kind cardinality">{{ r.cardinality }}</span></td>
                <td><span class="card-kind" :class="r.kind">{{ KIND_LABEL[r.kind] || r.kind }}</span></td>
                <td class="c-muted">{{ ON_DELETE_LABEL[r.onDelete] || '—' }}</td>
                <td>{{ r.desc || '—' }}</td>
              </tr>
              <tr v-if="!contract.relations.length"><td colspan="7" class="c-muted">暂无关联</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- DDL 预览 / 导出（FR-24 / FR-25） -->
      <DbDdlPanel :contract="contract" />
    </div>
  </div>
</template>
