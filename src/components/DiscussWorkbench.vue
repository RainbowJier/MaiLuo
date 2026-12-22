<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
  activeSession, cancelAnalysis, requestBlockReason, resolveDecision, retryDiscussion,
  resolveDiscussionConflict, sendDiscussion, updateDiscussionInput, persistSessions,
} from '../store.js';
import { suggestConflictUpdate } from '../discussion.js';
import { flowForDiscussion } from '../discussion-flow.js';
import DiscussionDocument from './discussion/DiscussionDocument.vue';
import DiscussionMarkdown from './discussion/DiscussionMarkdown.vue';
import '../styles/discussion.css';

const session = computed(() => activeSession());
const discussion = computed(() => session.value.discussion);
const running = computed(() => session.value.status === 'running');
const editing = computed(() => discussion.value.edit != null);
const hasDocument = computed(() => !!discussion.value.document.trim());
const open = computed(() => discussion.value.decisions.filter(d => d.status === 'open'));
const conflicts = computed(() => discussion.value.decisions.filter(d => d.conflict));
const question = computed(() => open.value[0]);
const failure = computed(() => session.value.claudeError || (discussion.value.retry ? '上次讨论未完成' : ''));
const empty = computed(() => !discussion.value.messages.length && !question.value && !conflicts.value.length && !failure.value && !running.value);
const blocked = computed(() => editing.value ? '请先保存或取消文档编辑' : requestBlockReason());
const input = computed({
  get: () => discussion.value.input,
  set: text => updateDiscussionInput(text),
});
const shortcutBlock = computed(() => blocked.value || (input.value.trim() ? '请先发送或清空输入框中的内容' : ''));
const statuses = { open: '待决定', suggested: 'AI 建议', confirmed: '已确认', deferred: '已暂缓', excluded: '已排除' };
const records = ref(false);
const customDraft = ref('');
const conflictDrafts = ref({});
const picked = ref(null);
const choice = computed(() => question.value?.options[picked.value]);
const flow = computed(() => flowForDiscussion(discussion.value.flow, discussion.value.document, discussion.value.decisions));
// 键盘经过自填框时保留已选方案，只有输入新内容才改为自填。
const customAnswer = computed({
  get: () => choice.value ? '' : customDraft.value,
  set: text => { picked.value = null; customDraft.value = text; },
});
const answer = computed(() => choice.value?.label || customAnswer.value.trim());
const composer = ref(null);
const thread = ref(null);
const card = ref(null);
const conflictBox = ref(null);
const awayFromEnd = ref(false);

function conflictSuggestion(key) {
  return suggestConflictUpdate(discussion.value, key);
}
function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function handleConflict(item, mode) {
  if (running.value || editing.value) return;
  const suggestion = conflictSuggestion(item.key);
  const raw = conflictDrafts.value[item.key];
  const nextAnswer = raw == null ? suggestion.suggestedAnswer : raw;
  resolveDiscussionConflict(item.key, mode, {
    nextAnswer,
    nextAnchor: suggestion.suggestedAnchor,
  });
  showLatest();
}
function focusConflict() {
  records.value = false;
  nextTick(() => {
    const el = thread.value;
    const box = conflictBox.value;
    if (el && box) el.scrollTop = Math.max(0, box.offsetTop - 12);
  });
}
function openDecisionFromFlow(decision) {
  if (!decision) return;
  if (decision.conflict) focusConflict();
  else if (decision.status === 'open') focusQuestion();
  else records.value = true;
}

function selectOption(index) {
  picked.value = index;
  nextTick(() => {
    const el = thread.value;
    if (el && card.value && card.value.offsetHeight <= el.clientHeight) {
      el.scrollTop = Math.min(card.value.offsetTop, el.scrollHeight - el.clientHeight);
    }
  });
}

function trackScroll() {
  const el = thread.value;
  awayFromEnd.value = el.scrollHeight - el.clientHeight - el.scrollTop > 48;
}

// 高于窗口的决策卡从问题开始读，普通消息保持贴底。只滚动左栏，不带动文档和终端。
function showLatest() {
  records.value = false;
  nextTick(() => {
    const el = thread.value;
    if (!el) return;
    const target = !running.value && !session.value.claudeError ? (conflictBox.value || card.value) : null;
    el.scrollTop = target
      ? Math.min(el.scrollHeight, Math.max(0, target.offsetTop - 12))
      : el.scrollHeight;
    trackScroll();
  });
}
onMounted(showLatest);
watch(() => question.value?.key, () => { customDraft.value = ''; });
watch(question, () => { picked.value = null; });
watch(() => conflicts.value.map(c => `${c.key}:${c.conflict?.detectedAt || ''}`).join('|'), (sig, prevSig) => {
  const next = {};
  for (const item of conflicts.value) {
    next[item.key] = Object.prototype.hasOwnProperty.call(conflictDrafts.value, item.key)
      ? conflictDrafts.value[item.key]
      : conflictSuggestion(item.key).suggestedAnswer;
  }
  conflictDrafts.value = next;
  // 保存编辑触发新冲突时，自动从决策记录切回冲突处理卡，避免提示被隐藏。
  if (prevSig !== undefined && conflicts.value.length && sig !== prevSig) focusConflict();
}, { immediate: true });
watch([running, () => discussion.value.messages.length, () => question.value?.key, () => conflicts.value.length, () => session.value.claudeError], () => {
  if (!records.value && (running.value || !awayFromEnd.value)) showLatest();
});

function focusComposer(event) {
  // 输入框的内边距和工具栏空白处也可以点击，不干扰按钮或正文选区。
  if (!event.target.closest('button, textarea')) composer.value?.focus();
}
function submit(text) {
  if (blocked.value || running.value || !text.trim()) return;
  sendDiscussion(text.trim());
  composer.value?.focus();
  showLatest();
}
function seed() {
  submit(`请按需求名称「${session.value.name}」起草一份需求文档，描述业务功能、用户要求、流程和验收场景，给出推荐的业务规则并确认最关键的业务选择。接口和功能实现设计留到功能代码设计阶段，不输出库表设计或 DDL。`);
}
function scenario() {
  submit('请做一次场景推演。从用户的实际操作出发，走一遍典型流程和容易出错的分支，指出遗漏并给出推荐方案。');
}
function enter(event, action) {
  if (event.isComposing || event.keyCode === 229 || event.shiftKey) return;
  event.preventDefault();
  if (!event.repeat) action();
}
function decide(key, answer = '', status = 'confirmed') {
  if (running.value || editing.value || (status === 'confirmed' && (blocked.value || !answer.trim()))) return;
  resolveDecision(key, answer.trim(), status);
  showLatest();
}
function focusQuestion() {
  showLatest();
  nextTick(() => (card.value?.querySelector('[aria-pressed=true]') || card.value?.querySelector('.dc-option, input'))?.focus({ preventScroll: true }));
}
function quote(text) {
  if (running.value || editing.value) return;
  const excerpt = text.split('\n').map(line => `> ${line}`).join('\n');
  input.value = `${excerpt}\n\n${input.value}`;
  records.value = false;
  nextTick(() => {
    const el = composer.value;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  });
}
function updateFlow(next) {
  discussion.value.flow = next;
  persistSessions();
}
</script>

<template>
  <div class="discussion" data-testid="discussion">
    <section class="dc-chat" aria-label="自由讨论">
      <header class="dc-bar">
        <h2>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H9l-4.5 2.5V15A3 3 0 0 1 2 12V6a3 3 0 0 1 3-3Z"/><path d="M6 7.5h8M6 11h5"/></svg>
          自由讨论
        </h2>
        <button v-if="discussion.decisions.length" type="button" class="dc-tool" data-testid="decision-records"
                :aria-expanded="records" @click="records = !records">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5l1.5 1.5L7 3.5M10 5h7M3 10l1.5 1.5L7 8.5M10 10h7M3 15l1.5 1.5L7 13.5M10 15h7"/></svg>
          {{ records ? '返回讨论' : `决策记录 ${discussion.decisions.length}` }}
          <span v-if="conflicts.length && !records" class="dc-conflict-pill">{{ conflicts.length }} 冲突</span>
        </button>
      </header>

      <div v-if="records" class="dc-records" @keydown.esc="records = false">
        <article v-for="item in discussion.decisions" :key="item.key" class="dc-record">
          <div class="dc-row">
            <div class="dc-record-badges">
              <span class="dc-status" :class="`is-${item.status}`">{{ statuses[item.status] }}</span>
              <span v-if="item.conflict" class="dc-tag is-conflict">正文冲突</span>
              <span v-else-if="item.syncStatus === 'stale'" class="dc-tag is-stale">下游待更新</span>
            </div>
            <button v-if="item.conflict" type="button" class="dc-tool is-conflict-btn" data-testid="decision-goto-conflict" @click="focusConflict">
              处理冲突
            </button>
            <button v-else type="button" class="dc-tool" data-testid="decision-reopen" :disabled="running || editing || (item.status !== 'open' && !!question)" :title="item.status !== 'open' && question ? '请先回答或暂缓当前问题' : ''"
                    @click="item.status === 'open' ? showLatest() : decide(item.key, '', 'open')">
              {{ item.status === 'open' ? '回到讨论' : '重新讨论' }}
            </button>
          </div>
          <h3>{{ item.question }}</h3>
          <p v-if="item.answer">{{ item.answer }}</p>
          <p v-else-if="item.status === 'suggested' && item.options.some(o => o.suggested)">{{ item.options.find(o => o.suggested).label }}</p>
          <p v-if="item.why" class="dc-muted">{{ item.why }}</p>
          <div v-if="item.affects?.length" class="dc-affects">
            <span>影响：</span>
            <span v-for="tag in item.affects" :key="tag" class="dc-chip">{{ tag }}</span>
          </div>
          <div v-if="item.source || item.decidedAt || item.anchor || item.evidence" class="dc-record-meta">
            <span v-if="item.source">来源：{{ item.source }}</span>
            <span v-if="item.decidedAt">{{ formatTime(item.decidedAt) }}</span>
            <span v-if="item.anchor" class="dc-meta-line">锚点：{{ item.anchor }}</span>
            <span v-if="item.evidence" class="dc-meta-line">依据：「{{ item.evidence }}」</span>
          </div>
        </article>
      </div>

      <div v-show="!records" ref="thread" class="dc-thread" tabindex="0" aria-label="讨论消息" @scroll="trackScroll">
        <div v-if="empty" class="dc-welcome">
          <div class="dc-author"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></svg>MaiLuo</div>
          <h3>{{ hasDocument ? '想先聊聊文档的哪一部分？' : '想解决什么问题？' }}</h3>
          <p>{{ hasDocument ? '选中文档中的一段，或直接告诉我你的想法。' : '说说谁会用、在什么场景下用。我会提出具体方案，和你一起敲定关键选择。' }}</p>
          <button v-if="!hasDocument" type="button" class="dc-seed" data-testid="discuss-seed" :disabled="running || !!shortcutBlock" :title="shortcutBlock" @click="seed">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m8 3 1.8 5.2L15 10l-5.2 1.8L8 17l-1.8-5.2L1 10l5.2-1.8L8 3Zm7.5-2v5M13 3.5h5"/></svg>
            按名称起草
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12m-5-5 5 5-5 5"/></svg>
          </button>
        </div>
        <article v-for="(message, i) in discussion.messages" :key="i" class="dc-message" :class="{ 'is-user': message.role === 'user' }">
          <template v-if="message.role === 'assistant'">
            <div class="dc-author"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></svg>MaiLuo</div>
            <DiscussionMarkdown :text="message.text" />
          </template>
          <p v-else aria-label="我">{{ message.text }}</p>
        </article>

        <div v-if="conflicts.length" ref="conflictBox" class="dc-conflicts" role="region" aria-label="正文冲突处理">
          <article v-for="item in conflicts" :key="item.key" class="dc-conflict-card" data-testid="decision-conflict">
            <div class="dc-row">
              <span class="dc-kicker is-conflict">正文冲突 · 待处理</span>
              <span v-if="item.conflict.baseVersion" class="dc-muted">对比 v{{ item.conflict.baseVersion }}</span>
            </div>
            <h3>{{ item.question }}</h3>
            <p class="dc-conflict-note">{{ item.conflict.reason }}</p>
            <dl class="dc-conflict-diff">
              <div>
                <dt>原决定</dt>
                <dd>{{ item.conflict.previousAnswer || item.answer }}</dd>
              </div>
              <div v-if="item.conflict.previousAnchor">
                <dt>原正文锚点</dt>
                <dd>{{ item.conflict.previousAnchor }}</dd>
              </div>
            </dl>
            <label class="dc-conflict-field">
              <span>更新后的决定（留空则标为已排除）</span>
              <input v-model="conflictDrafts[item.key]" data-testid="conflict-answer-input"
                     :disabled="running || editing"
                     :placeholder="conflictSuggestion(item.key).removed ? '正文已移除该规则，留空将标为已排除' : '输入更新后的结论…'" />
            </label>
            <div class="dc-conflict-actions">
              <button type="button" class="btn-primary" data-testid="conflict-update-decision" :disabled="running || editing"
                      @click="handleConflict(item, 'update-decision')">更新决定为当前正文</button>
              <button type="button" class="btn-secondary" data-testid="conflict-restore-doc" :disabled="running || editing"
                      @click="handleConflict(item, 'restore-document')">恢复原文档内容</button>
              <button type="button" class="dc-tool dc-conflict-keep" data-testid="conflict-keep-edit" :disabled="running || editing"
                      @click="handleConflict(item, 'keep-edit')">保留修改并标记待更新</button>
            </div>
          </article>
        </div>

        <article v-if="question" :key="question.key" ref="card" class="dc-decision" data-testid="decision-card">
          <div class="dc-row">
            <span class="dc-kicker"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 17v-4a6 6 0 0 1 6-6V3m-3 3 3-3 3 3M10 13a6 6 0 0 0-6-6V3M1 6l3-3 3 3"/></svg>关键决策</span>
            <span class="dc-muted">{{ question.options.length ? '单选 · 确认后提交' : '自填方案' }}</span>
          </div>
          <h3>{{ question.question }}</h3>
          <p v-if="question.why" class="dc-impact">{{ question.why }}</p>
          <p v-if="question.anchor" class="dc-anchor-hint">关联正文：{{ question.anchor }}</p>
          <div v-if="question.affects?.length" class="dc-affects">
            <span>影响：</span>
            <span v-for="tag in question.affects" :key="tag" class="dc-chip">{{ tag }}</span>
          </div>
          <button v-for="(option, i) in question.options" :key="i" type="button" data-testid="decision-option"
                  class="dc-option" :aria-pressed="picked === i" :disabled="running || !!blocked" :title="blocked || option.desc"
                  @click="selectOption(i)">
            <span class="dc-letter">{{ String.fromCharCode(65 + i) }}</span>
            <span class="dc-option-label">{{ option.label }}<small v-if="option.suggested">推荐</small></span>
            <span v-if="option.desc" class="dc-option-desc">{{ option.desc }}</span>
            <span v-if="option.affects?.length" class="dc-option-affects">
              <span v-for="tag in option.affects" :key="tag" class="dc-chip">{{ tag }}</span>
            </span>
            <span class="dc-radio" aria-hidden="true"><svg v-if="picked === i" viewBox="0 0 20 20"><path d="m5 10 3.5 3.5L15 6"/></svg></span>
          </button>
          <label class="dc-custom">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m3 13 10-10 4 4-10 10H3Zm8-8 4 4"/></svg>
            <input v-model="customAnswer" aria-label="自填方案" data-testid="decision-input" placeholder="填写自己的方案…"
                   @click="picked = null"
                   @keydown.enter="enter($event, () => decide(question.key, answer))" />
          </label>
          <div class="dc-row dc-decide-later">
            <button type="button" class="dc-tool" data-testid="decision-defer" :disabled="running || editing" title="保留在决策记录中，不影响继续" @click="decide(question.key, '', 'deferred')">暂缓决定</button>
            <button type="button" class="dc-tool" data-testid="decision-exclude" :disabled="running || editing" @click="decide(question.key, '', 'excluded')">排除本项</button>
            <button type="button" class="btn-primary" data-testid="decision-submit" :disabled="running || !!blocked || !answer" :title="blocked || answer" @click="decide(question.key, answer)">确认方案</button>
          </div>
        </article>
        <div v-if="running" class="dc-busy" role="status"><i class="status-dot running"></i>MaiLuo 正在整理方案…</div>
        <div v-else-if="failure" class="dc-error" :role="session.claudeError ? 'alert' : 'status'">
          <p>{{ failure }}</p>
          <button v-if="discussion.retry" type="button" class="dc-tool" data-testid="discuss-retry" :disabled="!!blocked" :title="blocked" @click="retryDiscussion()">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4v5h5M3.5 8A7 7 0 1 1 4 14"/></svg>重试
          </button>
        </div>
      </div>

      <div class="dc-compose-wrap">
        <button v-if="awayFromEnd && !records" class="dc-down dc-tool" type="button" aria-label="滚动到最后" title="滚动到最后" @click="thread.scrollTop = thread.scrollHeight">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v13m-5-5 5 5 5-5"/></svg>
        </button>
        <div class="dc-compose" @click="focusComposer">
          <textarea ref="composer" v-model="input" data-testid="discuss-input" rows="2" aria-label="讨论内容"
                    :placeholder="running ? '可以先写下一条，回复完成后再发送…' : hasDocument ? '补充需求，或告诉我哪里需要调整…' : '描述你的需求，或粘贴已有材料…'"
                    @focus="records = false" @keydown.enter="enter($event, () => submit(input))"></textarea>
          <div class="dc-row">
            <button v-if="hasDocument || discussion.messages.length" type="button" class="dc-tool dc-scenario" data-testid="discuss-scenario"
                    :disabled="running || !!shortcutBlock" :title="shortcutBlock || '从典型流程和异常分支中找出遗漏'" @click="scenario">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h3c4 0 4 10 8 10h3m-3-3 3 3-3 3M3 15h3c1 0 2-1 2.5-2M12 7c.5-1 1-2 2-2h3m-3-3 3 3-3 3"/></svg>场景推演
            </button>
            <span v-if="blocked && !running" class="dc-block" :title="blocked">{{ blocked }}</span>
            <span v-else-if="!running" class="dc-shortcut">Shift + Enter 换行</span>
            <button v-if="running" type="button" class="dc-send dc-stop" data-testid="discuss-stop" title="停止生成" aria-label="停止生成" @click="cancelAnalysis()">
              <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor"/></svg>
            </button>
            <button v-else type="button" class="dc-send" data-testid="discuss-send" :disabled="!!blocked || !input.trim()" :title="blocked || '发送 (Enter)'" aria-label="发送" @click="submit(input)">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 16V4m-5 5 5-5 5 5"/></svg>
            </button>
          </div>
        </div>
      </div>
    </section>
    <DiscussionDocument :discussion="discussion" :running="running" :open-count="open.length" :question="question" :choice="choice" :flow="flow" @quote="quote" @show-question="focusQuestion" @show-conflict="focusConflict" @open-decision="openDecisionFromFlow" @flow-update="updateFlow" />
  </div>
</template>
