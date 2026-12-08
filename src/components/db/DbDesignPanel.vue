<script setup>
/**
 * 数据库表设计面板（v1.2 第二个 Tab，FR-3 ~ FR-27）
 * 状态：空状态（引导生成）→ 生成中（骨架 + 阶段文案）→ 结果视图：
 *   门禁栏（确认 / 返回讨论 / 重新生成）→ 本次变更摘要 → 工具栏（方言 / 统计 / 调整设计）
 *   → 工作台（表清单 + ER 画布）→ 表详情 → 表关联列表 → DDL 预览 / 导出
 * 数据全部来自 store（session.stages.dbDesign.data），组件只负责编排与交互。
 */
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { dbDesignStats, diffCount, tableOf, KIND_LABEL, ON_DELETE_LABEL, DB_DIALECTS, DIALECT_LABEL } from '../../db-design.js';
import { GUIDE_STEPS, isDiscussionComplete } from '../../session-key.js';
import { S, activeSession, currentDbDesign, dbDialectOf, runStage, backToDiscussion, confirmAndAdvance, adjustDbDesign, setDbDialect, dismissDbChanges } from '../../store.js';
import DbErGraph from './DbErGraph.vue';
import DbTableList from './DbTableList.vue';
import DbTableDetail from './DbTableDetail.vue';
import DbDdlPanel from './DbDdlPanel.vue';
import '../../styles/db-design.css';

const GEN_CAPTIONS = ['正在只读扫描后端实体 / Mapper / SQL，归纳现有库表…', '正在结合需求讨论推导表结构…', '正在整理表关联、索引与待决问题…', '正在抽取 JSON 契约并归一化…'];

const session = computed(() => activeSession());
const contract = computed(() => currentDbDesign());
const slot = computed(() => session.value?.stages?.dbDesign || null);
const generating = computed(() => !!S.analyzing && session.value?.runningStage === 'dbDesign');
const confirmed = computed(() => !!slot.value?.confirmed);
const manual = computed(() => !!session.value && !!S.dbManual[session.value.id]);
const changes = computed(() => (session.value ? S.dbChanges[session.value.id] || null : null));
const stats = computed(() => (contract.value ? dbDesignStats(contract.value) : null));
const dialect = computed(() => dbDialectOf());
const selectedId = computed(() => (contract.value ? (tableOf(contract.value, S.dbSelected) ? S.dbSelected : contract.value.tables[0]?.id) : null));
const highlightedRel = ref(null);
const adjustText = ref('');
const caption = ref(GEN_CAPTIONS[0]);
const er = ref(null);
let capT = null;

/* 生成中：阶段文案随时间推进（FR-10） */
watch(generating, on => {
  clearInterval(capT);
  if (!on) return;
  let i = 0; caption.value = GEN_CAPTIONS[0];
  capT = setInterval(() => { i = Math.min(i + 1, GEN_CAPTIONS.length - 1); caption.value = GEN_CAPTIONS[i]; }, 1600);
}, { immediate: true });
onBeforeUnmount(() => clearInterval(capT));

/* 讨论是否完成：v1.2 起是本 Tab 的门禁（FR-4a），未完成时不能生成 */
const discussionComplete = computed(() => isDiscussionComplete(session.value));
const remainingSteps = computed(() => GUIDE_STEPS.filter(g => !String(session.value?.guide?.[g.key] || '').trim()).length);

/* 本次变更摘要（FR-22）：新增 / 修改 / 删除 三列 */
const changeCols = computed(() => {
  const d = changes.value?.summary; if (!d || !contract.value) return null;
  const name = id => tableOf(contract.value, id)?.name || id;
  const label = c => ({ comment: '注释', nullable: '可空' }[c] || c);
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
  return `共 ${stats.value.tables} 张表 · ${stats.value.fields} 个字段 · ${stats.value.relations} 条关联${n}${confirmed.value ? '；业务流程阶段暂未开放' : '；确认后进入业务流程'}`;
});
function generate() { runStage('dbDesign'); }
function regenerate() {
  if ((manual.value || confirmed.value) && !window.confirm('重新生成将从零覆盖当前表设计（含手动修改），继续？')) return;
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
function onDialect(ev) { setDbDialect(ev.target.value); }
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
const openQuestions = computed(() => contract.value?.openQuestions || []);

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
      <p class="empty-desc">基于「需求讨论」与项目现有代码（只读），生成这个需求的库表设计：表、字段、索引与表关联，确认后再进入业务流程。</p>
      <p v-if="!discussionComplete" class="db-empty-hint">🔒 需求讨论完成后才能生成表设计（还差 {{ remainingSteps }} 个步骤）</p>
      <div class="db-empty-actions">
        <button type="button" class="btn-primary" :disabled="S.analyzing || !discussionComplete" @click="generate">⚙ 生成表设计</button>
        <button type="button" class="btn-ghost" @click="backToDiscussion">← 返回需求讨论</button>
      </div>
    </div>

    <!-- 生成中骨架（FR-10） -->
    <div v-else-if="generating" class="skeleton-stage db-skeleton">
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
            <label class="db-dialect-wrap" title="自动探测得到，可手动覆盖；DDL 即时按新方言重新生成，下一次生成 / 调整时作为目标方言写入提示词（FR-9）">
              <span>目标方言</span>
              <select class="db-select" :value="dialect" @change="onDialect"><option v-for="d in DB_DIALECTS" :key="d.value" :value="d.value">{{ d.label }}</option></select>
            </label>
          </div>
        </div>
        <div class="db-adjust">
          <span class="db-adjust-icon" aria-hidden="true">✨</span>
          <input v-model="adjustText" class="db-adjust-input" placeholder="告诉 AI 如何调整设计，例如：给订单表增加退款状态字段，并补充退款单表" aria-label="调整设计指令" @keydown.enter="onAdjustEnter">
          <button type="button" class="btn-primary" :class="{ 'is-loading': generating }" :disabled="S.analyzing || !adjustText.trim()" title="把指令与当前契约（含手动修改）一并交给 AI，仅应用本次变更（FR-21）" @click="onAdjust">调整设计</button>
        </div>
      </div>

      <!-- 工作台：左栏表清单（FR-15）+ 右侧 ER 画布（FR-11 ~ FR-13） -->
      <div class="db-workbench">
        <DbTableList v-model:filter="S.dbFilter" v-model:sort="S.dbSort" :contract="contract" :selected="selectedId" :changes="changes?.summary || null" @select="onSelect" />
        <DbErGraph ref="er" v-model:only-related="S.dbOnlyRelated" :contract="contract" :selected="selectedId" :highlighted-rel="highlightedRel" @select="onSelect" @select-rel="onSelectRel" />
      </div>

      <!-- 表详情（FR-16 / FR-17 / FR-19 / FR-20） -->
      <DbTableDetail v-model:editing="S.dbEditing" :contract="contract" :table-id="selectedId" :changes="changes?.summary || null" @select-rel="onSelectRel" />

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
        <p v-if="openQuestions.length" class="db-open-questions"><strong>待决问题：</strong>{{ openQuestions.join('；') }}</p>
      </div>

      <!-- DDL 预览 / 导出（FR-24 / FR-25） -->
      <DbDdlPanel :contract="contract" />
    </div>
  </div>
</template>
