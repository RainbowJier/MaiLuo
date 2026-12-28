<template>
  <Transition name="confirm-pop">
    <div v-if="open" class="requirement-rollback-overlay" data-testid="rollback-dialog" @click.self="close">
      <section class="requirement-rollback" role="dialog" aria-modal="true" aria-labelledby="rollback-title" @keydown.esc.stop="onEscape">
        <header class="requirement-rollback__header">
          <div>
            <h2 id="rollback-title">回滚当前需求</h2>
            <p>{{ session?.name }} · 选择历史节点，预览后恢复需求及相关代码。</p>
          </div>
          <button type="button" class="requirement-rollback__close" aria-label="关闭" :disabled="busy" data-testid="rollback-close" @click="close">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
          </button>
        </header>

        <div v-if="busy" class="requirement-rollback__notice" role="status" data-testid="rollback-busy">正在处理，请稍候。处理期间无法操作。</div>
        <div v-if="error" class="requirement-rollback__error" role="alert" data-testid="rollback-error">{{ error }}</div>

        <div class="requirement-rollback__body">
          <aside class="requirement-rollback__history" aria-label="历史节点">
            <div class="requirement-rollback__section-heading">
              <h3>历史节点</h3>
              <button type="button" class="btn-secondary btn-sm" :disabled="busy || !session" data-testid="rollback-create" @click="emit('create')">保存当前版本</button>
            </div>
            <p class="requirement-rollback__hint">确认阶段和交付时自动保存。独立工作树需保留原始内容。</p>
            <div v-if="!nodes.length" class="requirement-rollback__empty" data-testid="rollback-empty">
              <strong>暂无历史节点</strong>
              <p>旧版文档历史没有对应的完整代码节点。点击「保存当前版本」创建第一个节点。</p>
            </div>
            <ul v-else class="requirement-rollback__nodes">
              <li v-for="node in nodes" :key="node.id">
                <button type="button" class="requirement-rollback__node" :class="{ 'is-selected': selectedId === node.id }" :disabled="busy" :aria-pressed="selectedId === node.id" data-testid="rollback-node" @click="selectNode(node.id)">
                  <span class="requirement-rollback__node-title">{{ node.reason || '历史节点' }} <span v-if="node.version" class="requirement-rollback__badge">需求 v{{ node.version }}</span></span>
                  <span class="requirement-rollback__node-meta">{{ formatDate(node.createdAt) }}<template v-if="node.stage"> · {{ STAGE_LABELS[node.stage] || node.stage }}</template></span>
                  <span class="requirement-rollback__node-id">{{ node.branch }} · {{ node.head?.slice(0, 10) }}</span>
                </button>
              </li>
            </ul>
          </aside>

          <div class="requirement-rollback__preview" data-testid="rollback-preview">
            <h3>回滚预览</h3>
            <div v-if="selectedId === null" class="requirement-rollback__placeholder">选择历史节点，查看将恢复的文档和代码。</div>
            <div v-else-if="!currentPreview" class="requirement-rollback__placeholder" role="status">
              <template v-if="error">预览未完成，请查看失败原因并重新选择节点。</template>
              <div v-else-if="showPreviewSkeleton" class="requirement-rollback__skeleton" aria-busy="true">
                <div class="sk-line w-40"></div>
                <div class="sk-line w-85"></div>
                <div class="sk-line w-60"></div>
                <div class="sk-line w-75"></div>
              </div>
              <template v-else>等待预览结果…</template>
            </div>
            <template v-else>
              <div class="requirement-rollback__target">
                <strong>{{ currentPreview.node.reason || '历史节点' }}</strong>
                <span>{{ formatDate(currentPreview.node.createdAt) }}<template v-if="currentPreview.node.stage"> · {{ STAGE_LABELS[currentPreview.node.stage] || currentPreview.node.stage }}</template></span>
                <span class="requirement-rollback__node-id">{{ currentPreview.node.branch }} · {{ currentPreview.node.head?.slice(0, 10) }}</span>
              </div>
              <section class="requirement-rollback__scope">
                <h4>需求文档 <span>{{ currentPreview.documents.length }}</span></h4>
                <ul v-if="currentPreview.documents.length" data-testid="rollback-documents"><li v-for="(document, index) in currentPreview.documents" :key="index">{{ document }}</li></ul>
                <p v-else class="requirement-rollback__hint">预览未列出文档。</p>
              </section>
              <section class="requirement-rollback__scope">
                <p v-if="currentPreview.targetPlan" class="requirement-rollback__hint">计划工作树 · {{ currentPreview.targetPlan.slice(0,10) }}</p>
                <h4>相关代码 <span>{{ currentPreview.files.length }}</span></h4>
                <ul v-if="currentPreview.files.length" class="requirement-rollback__files" data-testid="rollback-files">
                  <li v-for="(file, index) in currentPreview.files" :key="index"><span>{{ file.path }}</span><span class="requirement-rollback__action">{{ actionLabel(file.action) }}</span></li>
                </ul>
                <p v-else class="requirement-rollback__hint">项目分支无需改动。历史计划按保存的工作树恢复，现有工作树不会删除。</p>
              </section>
              <section v-if="currentPreview.issues.length" class="requirement-rollback__issues" role="alert" data-testid="rollback-issues">
                <h4>未完成事项</h4>
                <p>请先处理以下问题再回滚。</p>
                <ul><li v-for="(issue, index) in currentPreview.issues" :key="index">{{ issue }}</li></ul>
              </section>
              <p v-if="!currentPreview.token" class="requirement-rollback__hint">预览缺少确认凭据，请重新选择节点。</p>
            </template>
          </div>
        </div>
        <footer class="requirement-rollback__footer">
          <button type="button" class="btn-secondary" :disabled="busy" @click="close">取消</button>
          <button type="button" class="btn-danger" :disabled="!canConfirm" data-testid="rollback-review" @click="showConfirmation = true">确认回滚…</button>
        </footer>

        <Transition name="confirm-pop">
          <div v-if="showConfirmation && currentPreview" class="requirement-rollback__confirm-overlay" data-testid="rollback-confirm-dialog" @click.self="cancelConfirmation">
            <section class="requirement-rollback__confirm" role="alertdialog" aria-modal="true" aria-labelledby="rollback-confirm-title" aria-describedby="rollback-confirm-description">
              <h3 id="rollback-confirm-title">确认回滚当前需求？</h3>
              <p id="rollback-confirm-description">回滚前会自动备份。只恢复当前需求的文档、设计、任务和相关代码，不操作数据库中的业务数据。</p>
              <p class="requirement-rollback__confirm-target">恢复至 {{ currentPreview.node.reason || '历史节点' }} · {{ formatDate(currentPreview.node.createdAt) }}<br><span class="requirement-rollback__node-id">{{ currentPreview.node.id }}</span></p>
              <p>将变更 {{ currentPreview.documents.length }} 项文档、{{ currentPreview.files.length }} 个代码文件。</p>
              <div class="requirement-rollback__confirm-actions">
                <button type="button" class="btn-secondary" :disabled="busy" data-testid="rollback-confirm-cancel" @click="cancelConfirmation">返回预览</button>
                <button type="button" class="btn-danger" :disabled="!canConfirm" data-testid="rollback-confirm" @click="restore">确认回滚</button>
              </div>
            </section>
          </div>
        </Transition>
      </section>
    </div>
  </Transition>
</template>

<script setup>
import { STAGE_LABELS } from '../session-key.js';
import { computed, ref, watch } from 'vue';
import { useDelayedBusy } from '../ui/waiting.js';
import '../styles/requirement-rollback.css';

const props = defineProps({
  session: { type: Object, default: null },
  open: { type: Boolean, default: false },
  busy: { type: Boolean, default: false },
  nodes: { type: Array, default: () => [] },
  preview: { type: Object, default: null },
  error: { type: String, default: '' },
});
const emit = defineEmits(['close', 'create', 'preview', 'restore']);

const selectedId = ref(null);
const previousPreview = ref(null);
const showConfirmation = ref(false);

// A previous result, including one for the same node, must not authorize a new request.
const currentPreview = computed(() => {
  const value = props.preview;
  if (!value || value === previousPreview.value || value.node?.id !== selectedId.value ||
      !Array.isArray(value.documents) || !Array.isArray(value.files) || !Array.isArray(value.issues)) return null;
  return value;
});
const showPreviewSkeleton = useDelayedBusy(
  () => props.open && selectedId.value !== null && !currentPreview.value && !props.error,
  { delay: 300, minShow: 450 }
);
const canConfirm = computed(() => Boolean(props.session && !props.busy && !props.error && currentPreview.value?.token && !currentPreview.value.issues.length && props.nodes.some(node => node.id === selectedId.value)));

watch(() => props.open, (open) => {
  if (!open) {
    selectedId.value = null;
    previousPreview.value = props.preview;
    showConfirmation.value = false;
  }
});
watch(currentPreview, () => { showConfirmation.value = false; });
watch(() => [props.busy, props.error], () => {
  if (props.busy || props.error) showConfirmation.value = false;
});

function selectNode(id) {
  if (props.busy) return;
  showConfirmation.value = false;
  previousPreview.value = props.preview;
  selectedId.value = id;
  emit('preview', id);
}
function close() {
  if (!props.busy) emit('close');
}
function cancelConfirmation() {
  if (!props.busy) showConfirmation.value = false;
}
function onEscape() {
  if (showConfirmation.value) cancelConfirmation();
  else close();
}
function restore() {
  if (!canConfirm.value) return;
  const { token } = currentPreview.value;
  showConfirmation.value = false;
  emit('restore', { id: selectedId.value, token });
}
function formatDate(value) {
  if (!value) return '时间未知';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}
function actionLabel(action) {
  return ({ add: '新增', added: '新增', modify: '修改', modified: '修改', delete: '删除', deleted: '删除' })[action] || action || '未知';
}
</script>
