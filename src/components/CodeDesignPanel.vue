<script setup>
import { computed } from 'vue';
import {
  S, activeSession, stageStaleness, saveCodeDesign, runStage, confirmAndAdvance,
  importLegacyCodeDesign, saveTextFile, markStageFresh, updateCodeDesignDraft, setStage,
} from '../store.js';
import { extractCodeDesign } from '../code-design.js';
import { askConfirm } from '../ui/confirm.js';
import { useDelayedBusy } from '../ui/waiting.js';
import AppSelect from './AppSelect.vue';
import DiscussionMarkdown from './discussion/DiscussionMarkdown.vue';
import '../styles/code-design.css';

const session = computed(() => activeSession());
const slot = computed(() => session.value?.stages?.codeDesign || {});
const saved = computed(() => slot.value.data?.document || '');
const draft = computed({
  get: () => slot.value.edit ?? (saved.value || extracted.value.design.document),
  set: value => updateCodeDesignDraft(value),
});
const dirty = computed(() => slot.value.edit != null);
const busy = computed(() => S.analyzing || session.value.status === 'running');
const generating = computed(() => busy.value && session.value?.runningStage === 'codeDesign');
const showSkeleton = useDelayedBusy(generating, { delayMs: 300, minShowMs: 500 });
const stale = computed(() => stageStaleness('codeDesign').status === 'stale');
const dbStale = computed(() => stageStaleness('dbDesign').status === 'stale');
const extracted = computed(() => extractCodeDesign(session.value.discussion?.document));
const legacy = computed(() => extracted.value.sections.filter(item => item.hasContent));
const locked = computed(() => busy.value || dbStale.value || !!legacy.value.length);
const status = computed(() => dirty.value ? '未保存' : stale.value ? '待核对' : slot.value.confirmed ? '已确认' : '待确认');
const historyOptions = computed(() => (slot.value.history || []).map((version, i) => ({
  value: String(i),
  label: `v${version.version} · ${version.source === 'manual' ? '手动保存' : '生成'}`,
})));

async function generate() {
  if (locked.value || dirty.value) return;
  if (saved.value) {
    const ok = await askConfirm({
      title: '重新生成功能代码设计',
      message: '根据需求和表设计重新生成功能代码设计？当前版本会保留在历史中。',
      confirmText: '重新生成',
    });
    if (!ok) return;
  }
  runStage('codeDesign');
}
async function restore(index) {
  const previous = slot.value.history?.[Number(index)];
  if (!previous) return;
  const ok = await askConfirm({
    title: '载入历史版本',
    message: '把这个版本载入编辑器？保存后才会更新设计。',
    confirmText: '载入编辑器',
  });
  if (ok) updateCodeDesignDraft(previous.data.document);
}
function exportMarkdown() {
  const title = session.value.name.replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 90);
  saveTextFile({ name: `${title}-功能代码设计.md`, content: draft.value, filters: [{ name: 'Markdown', extensions: ['md'] }] });
}
async function migrate() {
  const ok = await askConfirm({
    title: '移入功能代码设计',
    message: '将以下章节从需求文档移到设计草稿，原文保留在需求历史中。\n' + legacy.value.map(item => item.title).join('、'),
    confirmText: '确认移入',
  });
  if (ok) importLegacyCodeDesign();
}
</script>

<template>
  <section class="code-design" data-testid="code-design-panel">
    <div v-if="legacy.length" class="code-design-notice" data-testid="code-design-legacy">
      <span>需求文档中有 {{ legacy.length }} 个设计章节，移入后可继续完善。</span>
      <button class="btn-ghost btn-sm" data-testid="code-design-import-btn" :disabled="busy || dirty" @click="migrate">移入功能代码设计</button>
    </div>
    <div v-else-if="dbStale" class="code-design-notice">
      <span>需求已更新，请先核对数据库表设计。</span>
      <button class="btn-ghost btn-sm" @click="setStage('dbDesign')">返回表设计</button>
    </div>
    <div v-else-if="stale" class="code-design-notice" data-testid="code-design-upstream-stale">
      <span>需求或表设计已更新，请核对现有设计，或重新生成。</span>
      <button class="btn-ghost btn-sm" :disabled="busy || dirty" @click="markStageFresh('codeDesign')">已核对，保留设计</button>
    </div>
    <p v-if="session.claudeError" role="alert" class="code-design-error">{{ session.claudeError }}</p>
    <header class="code-design-toolbar">
      <h2>功能代码设计</h2>
      <span class="code-design-status" :class="{ done: status === '已确认' }" data-testid="code-design-status">{{ status }}</span>
      <div class="code-design-actions">
        <AppSelect v-if="historyOptions.length" size="sm" placeholder="历史版本" aria-label="设计历史"
                   model-value="" :options="historyOptions" :disabled="busy || dirty" @change="restore" />
        <button class="btn-ghost btn-sm" data-testid="code-design-export-btn" :disabled="!draft.trim()" @click="exportMarkdown">导出 .md</button>
        <template v-if="dirty">
          <button class="btn-ghost btn-sm" :disabled="busy" data-testid="code-design-reset-btn" @click="updateCodeDesignDraft(null)">放弃修改</button>
          <button class="btn-primary btn-sm" :disabled="locked || !draft.trim()" data-testid="code-design-save-btn" @click="saveCodeDesign(draft)">保存</button>
        </template>
        <button v-else class="btn-ghost btn-sm" :disabled="locked" data-testid="code-design-generate-btn" @click="generate">{{ saved ? '重新生成' : '生成设计' }}</button>
        <button class="btn-primary btn-sm" data-testid="code-design-confirm-btn" :disabled="locked || dirty || !saved || stale" @click="confirmAndAdvance('codeDesign')">{{ slot.confirmed ? '进入拆分任务' : '确认设计并继续' }} →</button>
      </div>
    </header>
    <div class="code-design-panes">
      <div class="code-design-pane">
        <header><label for="code-design-document">编辑设计</label><small>Markdown · {{ draft.length }} 字</small></header>
        <textarea id="code-design-document" v-model="draft" data-testid="code-design-editor" :disabled="locked" spellcheck="false"
          placeholder="## 功能设计&#10;涉及哪些模块？数据如何流转？如何处理异常？&#10;&#10;## 接口设计&#10;记录方法、路径、权限、请求参数、响应和错误处理。"
          @keydown.ctrl.s.prevent="!locked && dirty && saveCodeDesign(draft)" />
      </div>
      <div class="code-design-pane">
        <header>文档预览<small>实时更新</small></header>
        <div class="code-design-preview" data-testid="code-design-preview">
          <div v-if="showSkeleton && !draft.trim()" class="code-design-skeleton" aria-busy="true">
            <span class="sk-line w40" style="height:18px" />
            <span class="sk-line w90" />
            <span class="sk-line w75" />
            <span class="sk-line w50" style="height:16px;margin-top:12px" />
            <span class="sk-line w95" />
            <span class="sk-line w85" />
            <span class="sk-line w70" />
          </div>
          <DiscussionMarkdown v-else-if="draft.trim()" :text="draft" />
          <div v-else class="code-design-empty" data-testid="code-design-empty">
            <h3>{{ busy ? '正在生成设计…' : '从需求和表设计开始' }}</h3>
            <p>点击「生成设计」或在左侧直接编写。确认后，任务拆分与功能实现都会使用这份设计。</p>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
