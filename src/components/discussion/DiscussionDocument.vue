<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  activeSession, confirmDiscussion, importLegacyCodeDesign, copyText, restoreDiscussionVersion, saveDiscussionDocument,
  saveTextFile, showToast, syncDiscussionFlow, updateDiscussionEdit,
} from '../../store.js';
import { extractCodeDesign } from '../../code-design.js';
import { readBusinessFlow } from '../../discussion-flow.js';
import DiscussionFlow from './DiscussionFlow.vue';
import DiscussionMarkdown from './DiscussionMarkdown.vue';
import RequirementCheck from './RequirementCheck.vue';
import { checkRequirements, applyRequirementFix } from '../../requirement-check.js';
import { askConfirm } from '../../ui/confirm.js';
import AppSelect from '../AppSelect.vue';

const props = defineProps({
  discussion: { type: Object, required: true },
  running: Boolean,
  question: Object,
  choice: Object,
  flow: { type: Object, required: true },
  openCount: { type: Number, default: 0 },
});
const emit = defineEmits(['quote', 'show-question', 'show-conflict', 'open-decision', 'flow-update']);
const editor = ref(null);
const reader = ref(null);
const selectedVersion = ref(null);
const selection = ref(null);
const snapshot = computed(() => props.discussion.history.find(item => item.version === selectedVersion.value));
const versionOptions = computed(() => props.discussion.history.map(item => ({ value: item.version, label: versionLabel(item) })));
const split = computed(() => extractCodeDesign(props.discussion.document));
const markdown = computed(() => snapshot.value?.document ?? split.value.requirements);
const designSections = computed(() => split.value.sections.filter(section => section.hasContent));
async function moveDesign() {
  const titles = designSections.value.map(item => item.title).join('、');
  const ok = await askConfirm({
    title: '移入功能代码设计',
    message: `将「${titles}」移入功能代码设计草稿？原文将保留在历史版本中。`,
    confirmText: '确认移入',
  });
  if (ok) {
    importLegacyCodeDesign();
  }
}
const showFlow = ref(false);
const steps = computed(() => readBusinessFlow(markdown.value));
const hasText = computed(() => !!markdown.value.trim());
const editing = computed(() => props.discussion.edit != null);
const draft = computed({ get: () => props.discussion.edit ?? '', set: value => updateDiscussionEdit(value) });
const deferred = computed(() => props.discussion.decisions.filter(d => d.status === 'deferred').length);
const conflictCount = computed(() => props.discussion.decisions.filter(d => d.conflict).length);
const staleCount = computed(() => props.discussion.decisions.filter(d => !d.conflict && d.syncStatus === 'stale').length);
const confirmBlock = computed(() => {
  if (props.running) return '请等待本轮讨论结束';
  if (editing.value) return '请先保存或取消编辑';
  if (designSections.value.length) return '请先将设计章节移入功能代码设计';
  if (props.discussion.retry) return '本轮讨论尚未完成，请重试或编辑文档后保存';
  if (!hasText.value) return '请先起草或填写需求文档';
  if (conflictCount.value) return `还有 ${conflictCount.value} 项正文冲突，请先在左侧处理`;
  if (props.openCount) return `还有 ${props.openCount} 项待决定，可先暂缓`;
  return '';
});

const checkOpen = ref(false);
const findings = ref([]);
const ignored = ref([]);
const checkedDocument = ref('');
const checkedSession = ref(null);
function runRequirementCheck() {
  if (props.running || editing.value || snapshot.value || !props.discussion.document.trim()) return;
  const session = activeSession();
  if (!session || session.discussion !== props.discussion) return;
  const document = props.discussion.document;
  if (checkedDocument.value !== document || checkedSession.value !== session.id) ignored.value = [];
  checkedDocument.value = document;
  checkedSession.value = session.id;
  findings.value = checkRequirements(document);
  checkOpen.value = true;
}
function confirm() {
  runRequirementCheck();
  if (checkedDocument.value !== props.discussion.document || checkedSession.value !== activeSession()?.id) return;
  if (findings.value.some(item => !ignored.value.includes(item.id))) return;
  confirmDiscussion({ document: checkedDocument.value, ignored: ignored.value });
}
function applyFix(finding, target, replacement) {
  const session = activeSession();
  if (!session || session.id !== checkedSession.value || session.discussion !== props.discussion || props.running || editing.value) return;
  const updated = applyRequirementFix(props.discussion.document, checkedDocument.value, finding, target, replacement);
  if (updated == null || updated === props.discussion.document) {
    showToast('文档或建议已变化，请重新检查');
    runRequirementCheck();
    return;
  }
  if (saveDiscussionDocument(updated)) {
    ignored.value = [];
    runRequirementCheck();
    showToast('已保存修改并重新检查');
  }
}
async function locateEvidence(evidence) {
  showFlow.value = false;
  await nextTick();
  const plainLine = line => line.replace(/^\s*(?:[-+*]|\d+[.)])\s+/, '')
    .replace(/`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*]+)\*/g,
      (_, ...parts) => parts.slice(0, 5).find(Boolean) || '').trim();
  const text = plainLine(evidence.text);
  const occurrence = props.discussion.document.split(/\r\n|\r|\n/).slice(0, evidence.line - 1)
    .filter(line => plainLine(line) === text).length;
  const element = [...(reader.value?.querySelectorAll('p, li, blockquote, tr, h1, h2, h3, h4, h5, h6') || [])]
    .filter(node => node.textContent.trim() === text)[occurrence];
  if (!element) { showToast(`请在「${evidence.section}」查看第 ${evidence.line} 行`); return; }
  element.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const range = document.createRange();
  range.selectNodeContents(element);
  const selected = window.getSelection();
  selected.removeAllRanges();
  selected.addRange(range);
}
watch([() => props.discussion.document, () => activeSession()?.id], () => {
  ignored.value = [];
  findings.value = [];
  checkedDocument.value = '';
  checkedSession.value = null;
  checkOpen.value = false;
}, { flush: 'sync' });

function startEditing() {
  if (props.running) return;
  showFlow.value = false;
  updateDiscussionEdit(props.discussion.document);
  nextTick(() => editor.value?.focus());
}
function save(event) {
  if (event?.isComposing || event?.keyCode === 229 || props.running || !draft.value.trim()) return;
  saveDiscussionDocument(draft.value);
}
async function exportDocument() {
  const title = activeSession().name.replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 90);
  const ok = await saveTextFile({
    name: `${title || '需求文档'}-v${props.discussion.version}.md`, content: markdown.value,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (ok) showToast('已导出 Markdown 文档');
}
function versionLabel(item) {
  const date = new Date(item.at);
  const time = Number.isNaN(+date) ? '' : date.toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false });
  return [`v${item.version}`, item.source, time].filter(Boolean).join(' · ');
}
function restore() {
  if (!snapshot.value || props.running) return;
  if (restoreDiscussionVersion(snapshot.value.version) !== false) selectedVersion.value = null;
}

// 选文仅来自当前文档。工具条不进入选区，点击后交给讨论框，留给用户补充问题。
function trackSelection() {
  const el = reader.value;
  const range = window.getSelection();
  selection.value = null;
  if (!el || props.running || snapshot.value || !range?.rangeCount || range.isCollapsed ||
      !el.contains(range.anchorNode) || !el.contains(range.focusNode)) return;
  const text = range.toString().trim();
  if (!text) return;
  const rect = range.getRangeAt(0).getBoundingClientRect();
  const box = el.getBoundingClientRect();
  if (rect.bottom < box.top || rect.top > box.bottom) return;
  const top = rect.bottom + 40 < box.bottom ? rect.bottom - box.top + 5 : Math.max(4, rect.top - box.top - 38);
  const left = Math.max(6, Math.min(box.width - 116, rect.left - box.left));
  selection.value = { text, style: { top: `${top}px`, left: `${left}px` } };
}
function discussSelection() {
  if (!selection.value || props.running) return;
  emit('quote', selection.value.text);
  window.getSelection()?.removeAllRanges();
  selection.value = null;
}
onMounted(() => document.addEventListener('selectionchange', trackSelection));
onBeforeUnmount(() => document.removeEventListener('selectionchange', trackSelection));
watch(hasText, value => { if (!value) showFlow.value = false; });
watch([markdown, showFlow, editing, () => props.running], () => { selection.value = null; });
watch(() => props.running, running => { if (running) selectedVersion.value = null; });
</script>

<template>
  <section class="dc-doc" aria-label="需求文档" @keydown.esc="selectedVersion = null">
    <header class="dc-bar">
      <div v-if="!editing && !snapshot" class="dc-switch" role="group" aria-label="需求视图">
        <button type="button" data-testid="doc-tab" :aria-pressed="!showFlow" @click="showFlow = false">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2h7l4 4v12H4V2ZM12 2v5h4M7 10h6M7 14h4"/></svg>需求文档
        </button>
        <button type="button" data-testid="flow-tab" :aria-pressed="showFlow" @click="showFlow = true">
          <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="2" width="6" height="5" rx="1"/><path d="M10 7v3M4 13v-3h12v3"/><rect x="1" y="13" width="6" height="5" rx="1"/><rect x="13" y="13" width="6" height="5" rx="1"/></svg>核心流程
        </button>
      </div>
      <h2 v-else>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2h7l4 4v10.5A1.5 1.5 0 0 1 14.5 18H5a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 5 2ZM11.5 2v4.5H16M7 10h5.5M7 13.5h4"/></svg>
        {{ snapshot ? '历史版本' : '需求文档' }}
      </h2>
      <span v-if="!snapshot && discussion.version" class="dc-version">v{{ discussion.version }}</span>
      <div class="dc-actions">
        <template v-if="editing">
          <button type="button" class="dc-tool" data-testid="doc-cancel" :disabled="running" @click="updateDiscussionEdit(null)">取消</button>
          <button type="button" class="btn-primary dc-save" data-testid="doc-save" :disabled="running || !draft.trim()" title="保存文档 (Ctrl + S)" @click="save()">保存</button>
        </template>
        <button v-else-if="snapshot" type="button" class="dc-tool" data-testid="doc-current" @click="selectedVersion = null">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 10H4m5-5-5 5 5 5"/></svg>返回当前版本
        </button>
        <template v-else>
          <button v-if="hasText && !designSections.length" type="button" class="dc-tool" data-testid="requirement-check-run" :disabled="running" @click="runRequirementCheck">一致性检查</button>
          <button v-if="hasText" type="button" class="dc-tool" data-testid="doc-edit" title="编辑文档" aria-label="编辑文档" :disabled="running" @click="startEditing">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m3 13 10.5-10.5 4 4L7 17l-4.5.5L3 13Zm8.5-8.5 4 4"/></svg><span>编辑</span>
          </button>
          <button v-if="hasText" type="button" class="dc-tool" data-testid="doc-copy" title="复制 Markdown" aria-label="复制 Markdown" :disabled="running" @click="copyText(markdown, '已复制 Markdown 文档')">
            <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M13.5 4V3.5A1.5 1.5 0 0 0 12 2H4a2 2 0 0 0-2 2v8a1.5 1.5 0 0 0 1.5 1.5H4"/></svg><span>复制</span>
          </button>
          <button v-if="hasText" type="button" class="dc-tool" data-testid="doc-export" title="导出 Markdown" aria-label="导出 Markdown" :disabled="running" @click="exportDocument">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v10m-4-4 4 4 4-4M3 12v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/></svg><span>导出</span>
          </button>
          <button v-if="hasText || discussion.history.length" type="button" class="dc-tool" data-testid="doc-history" :disabled="running || !discussion.history.length" aria-label="历史版本"
                  :title="discussion.history.length ? '历史版本' : '暂无历史版本'" @click="selectedVersion = discussion.history[0].version">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 4v5h5M3 8a7.2 7.2 0 1 1 .6 6M10 6v4l3 2"/></svg><span>历史</span>
          </button>
        </template>
      </div>
    </header>

    <div v-if="!snapshot && !editing && !showFlow && designSections.length" class="stale-banner" role="status">
      <span class="stale-text">已从预览中分离 {{ designSections.length }} 个设计章节，原文仍可编辑。</span>
      <button type="button" class="btn-ghost btn-sm" :disabled="running || !!discussion.retry" data-testid="doc-move-design" @click="moveDesign">移入功能代码设计</button>
    </div>
    <div v-if="snapshot" class="dc-revisions">
      <AppSelect v-model="selectedVersion" :options="versionOptions" aria-label="选择历史版本" test-id="doc-version" class="dc-version-select" :menu-min-width="200" />
      <span>只读预览</span>
    </div>
    <textarea v-if="editing" ref="editor" v-model="draft" class="dc-editor" data-testid="doc-input" :disabled="running"
              aria-label="编辑 Markdown 文档" placeholder="写下你的需求，或粘贴已有的 Markdown 文档…" spellcheck="false"
              @keydown.ctrl.s.prevent="save" @keydown.meta.s.prevent="save"></textarea>
    <DiscussionFlow v-else-if="showFlow && !snapshot" :flow="flow" :question="question" :choice="choice"
                    :decisions="discussion.decisions" :has-document="hasText && !running && !editing"
                    @update="flow => emit('flow-update', flow)" @show-question="emit('show-question')"
                    @open-decision="decision => emit('open-decision', decision)" @sync="syncDiscussionFlow()" @edit="startEditing" />
    <div v-else-if="hasText" class="dc-paper">
      <div :key="selectedVersion" ref="reader" class="dc-reader" tabindex="0" data-testid="doc-read" aria-label="文档正文" @scroll="trackSelection">
        <DiscussionMarkdown :text="markdown" :previous="snapshot ? '' : discussion.history[0]?.document" />
      </div>
      <button v-if="selection" type="button" class="dc-quote dc-tool" :style="selection.style" data-testid="doc-quote" @mousedown.prevent @click="discussSelection">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 5H3v6h5v1c0 2-1 3-3 4m12-11h-5v6h5v1c0 2-1 3-3 4"/></svg>讨论选文
      </button>
    </div>
    <div v-else class="dc-empty-doc">
      <svg class="dc-sheet" :class="{ writing: running && !snapshot }" viewBox="0 0 112 88" fill="none" aria-hidden="true">
        <rect x="25" y="13" width="53" height="65" rx="5" transform="rotate(-10 51 45)" fill="var(--bg-sidebar)" stroke="var(--border)"/>
        <rect x="36" y="8" width="52" height="67" rx="5" fill="var(--bg-card)" stroke="var(--border)" stroke-width="1.5"/>
        <path d="M47 34h29M47 42h29M47 50h16M47 62h22" stroke="var(--border)" stroke-width="3" stroke-linecap="round"/>
        <path d="M47 23h17" stroke="var(--accent)" stroke-width="3.5" stroke-linecap="round"/>
        <path v-if="running && !snapshot" class="dc-ink" d="M47 62h29" pathLength="1"
              stroke="var(--accent)" stroke-linecap="round" stroke-width="2.5"/>
        <g class="dc-pen" stroke="var(--accent-dark)" stroke-width="1.4">
          <path d="m72 58 19-19 6 6-19 19-8 2 2-8Z" stroke-linejoin="round" fill="var(--bg-card)"/>
          <path d="m87 43 6 6M72 58l6 6"/>
        </g>
      </svg>
      <h3>{{ snapshot ? '此版本没有正文' : running ? '正在起草需求文档…' : '从一份草稿开始' }}</h3>
      <p v-if="!snapshot && !running">讨论中的方案和决定会整理到这里。</p>
      <button v-if="!snapshot" type="button" class="btn-secondary" data-testid="doc-edit" :disabled="running" @click="startEditing">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m3 13 10.5-10.5 4 4L7 17l-4.5.5L3 13Zm8.5-8.5 4 4"/></svg>自己写
      </button>
    </div>

    <button v-if="!snapshot && !editing && !showFlow && steps.length" type="button" class="dc-flow-link" @click="showFlow = true">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3v9a4 4 0 0 0 4 4h8M4 4h12m-3-3 3 3-3 3m0 6 3 3-3 3"/></svg>
      查看核心流程图 · {{ steps.length }} 步
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m8 5 5 5-5 5"/></svg>
    </button>
    <RequirementCheck v-if="checkOpen && !snapshot && !editing && !running" :findings="findings" :ignored="ignored"
                      @close="checkOpen = false" @locate="locateEvidence" @apply="applyFix"
                      @ignore="id => { if (!ignored.includes(id)) ignored.push(id); }"
                      @restore="id => { ignored = ignored.filter(item => item !== id); }" />
    <footer class="dc-doc-foot">
      <template v-if="snapshot">
        <span>当前版本 v{{ discussion.version }}</span>
        <button type="button" class="btn-secondary" data-testid="doc-restore" :disabled="running" @click="restore">还原到 v{{ snapshot.version }}</button>
      </template>
      <template v-else>
        <span v-if="discussion.retry && !running && !editing" class="dc-unfinished">{{ confirmBlock }}</span>
        <button v-else-if="conflictCount && !editing" type="button" class="dc-tool dc-pending is-conflict" data-testid="doc-conflicts" :disabled="running" @click="emit('show-conflict')">{{ conflictCount }} 项正文冲突</button>
        <button v-else-if="openCount && !editing" type="button" class="dc-tool dc-pending" :disabled="running" @click="emit('show-question')">{{ openCount }} 项待决定</button>
        <span v-else-if="editing">{{ draft !== discussion.document ? '有未保存的修改' : 'Markdown 编辑' }}</span>
        <span v-else-if="staleCount" class="dc-stale-note">{{ staleCount }} 项下游待更新</span>
        <span v-else-if="discussion.confirmed" class="dc-confirmed">需求已确认</span>
        <span v-else-if="deferred">{{ deferred }} 项暂缓，可继续</span>
        <span v-else-if="hasText">{{ markdown.replace(/\s/g, '').length }} 字</span>
        <button type="button" class="btn-primary" data-testid="doc-confirm" :disabled="!!confirmBlock" :title="confirmBlock || '进入数据库表设计'" @click="confirm()">
          {{ discussion.confirmed ? '继续到表设计' : '确认需求并继续' }}
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10h13m-5-5 5 5-5 5"/></svg>
        </button>
      </template>
    </footer>
  </section>
</template>
