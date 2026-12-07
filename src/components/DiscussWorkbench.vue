<template>
  <div class="wb">
    <aside class="wb-tree" aria-label="讨论大纲">
      <div class="wb-tree-head">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01"/></svg>
        <span class="wb-tree-title">讨论大纲</span>
        <span class="wb-count">{{ answeredCount }}/{{ nodes.length }} 已答</span>
      </div>

      <div ref="treeBody" class="wb-tree-body">
        <section v-for="st in steps" :key="`${session.claudeId}:${st.key}`" class="wb-step"
                 :class="{ open: openSteps.has(st.key), covered: st.covered, running: st.running }" :data-step="st.key">
          <button type="button" class="wb-step-head" :aria-expanded="openSteps.has(st.key)" @click="toggleStep(st.key)">
            <svg class="wb-chev" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5l4.5 4.5L6 12.5"/></svg>
            <span class="wb-num">{{ st.covered ? '✓' : st.index + 1 }}</span>
            <span class="wb-name">{{ st.title }}</span>
            <span class="wb-prog" :class="{ on: st.covered }">{{ st.prog }}</span>
          </button>
          <div v-if="openSteps.has(st.key)" class="wb-items">
            <div v-for="node in st.nodes" :key="node.id" class="wb-row">
              <button type="button" class="wb-item"
                      :class="['is-' + node.status, { active: node.id === sel.id }]" :data-node-id="node.id"
                      :aria-current="node.id === sel.id ? 'true' : undefined" :title="node.question || st.question"
                      @click="select(node)">
                <span class="wb-st">
                  <svg v-if="node.status === 'done'" width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>
                </span>
                <span class="wb-item-label">{{ node.question || '引导问题（基础回答）' }}</span>
              </button>
              <button v-if="node.question !== null" type="button" class="wb-item-del" title="删除这条问答（可撤销）"
                      :aria-label="`删除：${node.question}`" :disabled="node.status === 'running'" @click="removeNode(node)">
                <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
              </button>
            </div>
          </div>
        </section>
      </div>

      <div class="wb-tree-foot">
        <div class="wb-progress">
          <span class="wb-blocks" aria-label="各步骤覆盖情况">
            <i v-for="st in steps" :key="st.key" :class="{ on: st.covered }" :title="`${st.title}：${st.covered ? '已覆盖' : '未覆盖'}`"></i>
          </span>
          <span class="wb-progress-num">{{ coveredCount }} / {{ steps.length }} 步</span>
        </div>
        <button type="button" class="btn-primary wb-digest" :disabled="!canDigest"
                :title="allCovered ? '让 AI 回顾全部讨论并回填结构化画像' : `${steps.length} 个步骤都覆盖后解锁`" @click="runStage('digest')">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l1.5 4.1 4.1 1.5-4.1 1.5L8 13l-1.5-4.1-4.1-1.5 4.1-1.5z"/></svg>
          提炼画像
        </button>
        <p class="wb-hint" :class="{ ok: allCovered }">{{ allCovered ? '全部步骤已覆盖，可提炼画像' : `还差 ${steps.length - coveredCount} 步覆盖` }}</p>
        <div class="wb-fixed">
          <button type="button" class="wb-item" :class="{ active: view === 'notes' }" data-node-id="notes" @click="view = 'notes'">
            <span class="wb-st wb-st-doc"><svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5h-7v11h7zM5.5 6h4M5.5 9h4"/></svg></span>
            <span class="wb-item-label">需求备注</span>
          </button>
          <button v-if="hasProfile" type="button" class="wb-item" :class="{ active: view === 'profile' }" data-node-id="profile" @click="view = 'profile'">
            <span class="wb-st wb-st-doc"><svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l1.5 4.1 4.1 1.5-4.1 1.5L8 13l-1.5-4.1-4.1-1.5 4.1-1.5z"/></svg></span>
            <span class="wb-item-label">需求画像</span>
          </button>
        </div>
      </div>
    </aside>

    <section class="wb-editor">
      <template v-if="view === 'node'">
        <div class="wb-stepbar">
          <span class="wb-stepbar-name">{{ curStep.title }}</span>
          <span class="wb-stepbar-state" :class="{ on: curStep.covered }">{{ curStep.covered ? '已覆盖' : '未覆盖' }}</span>
          <span class="wb-spacer"></span>
          <span v-if="S.analyzing" class="wb-busy" role="status">{{ busyLabel }}</span>
          <button v-if="S.analyzing" type="button" class="btn-ghost btn-xs wb-cancel" @click="cancelAnalysis">取消等待</button>
          <button type="button" class="btn-secondary btn-xs wb-autofill" :disabled="!canAutoFill" :title="autoFillTitle" @click="autoFill">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l1.5 4.1 4.1 1.5-4.1 1.5L8 13l-1.5-4.1-4.1-1.5 4.1-1.5z"/></svg>
            AI 自动填充<span v-if="pendingQuestions.length" class="wb-autofill-count">{{ pendingQuestions.length }}</span>
          </button>
          <button type="button" class="btn-primary btn-xs wb-ask" :disabled="!canRun || !curStep.done"
                  title="让 AI 确认理解并指出缺口" @click="submitStep">AI 提问</button>
        </div>

        <div ref="nodeScroll" class="wb-node-scroll">
          <div class="wb-node" :key="`${session.id}:${session.claudeId}:${sel.id}`">
            <div class="wb-node-head">
              <span class="wb-crumb"><b>{{ curStep.title }}</b> / {{ sel.question === null ? '基础回答' : `追问 ${sel.index + 1}` }}</span>
              <h2 class="wb-q">{{ sel.question || curStep.question }}</h2>
              <p v-if="sel.question === null" class="wb-why">先给这一步一个总体回答，AI 会基于它继续追问细节。</p>
              <div class="wb-meta">
                <span class="wb-chip" :class="'is-' + sel.status">{{ STATUS_LABEL[sel.status] }}</span>
              </div>
            </div>

            <details v-if="sel.question === null && curStep.understanding" class="wb-understanding">
              <summary>AI 理解</summary>
              <p>{{ curStep.understanding }}</p>
            </details>

            <p v-if="sel.status === 'running'" class="wb-ai-line" role="status"><i class="wb-pulse" aria-hidden="true"></i>AI 正在回答…</p>

            <div v-if="isEmptyStep" class="wb-empty">
              <svg width="64" height="44" viewBox="0 0 64 44" fill="none" aria-hidden="true">
                <rect x="8" y="4" width="48" height="36" rx="6" stroke="var(--border)" stroke-width="1.5" stroke-dasharray="4 3"/>
                <path d="M18 16h20M18 23h28M18 30h14" stroke="var(--border)" stroke-width="2" stroke-linecap="round"/>
                <circle cx="50" cy="30" r="7" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.5"/>
                <path d="M47.5 30l1.8 1.8 3.2-3.6" stroke="var(--accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <h3>「{{ curStep.title }}」还没有开始</h3>
              <p>{{ curStep.question }}</p>
              <p class="wb-empty-sub">先写一段总体回答，AI 会基于它继续追问细节，逐步填满左侧大纲。</p>
              <button type="button" class="btn-primary" @click="startEmpty">开始回答</button>
            </div>
            <GuideAnswer v-else-if="sel.question === null" ref="body" :step-key="curStep.key" :label="curStep.title"
                         :placeholder="curStep.placeholder" start-editing :autofocus="autofocusNext" @saved="onSaved" />
            <QuestionAnswerItem v-else ref="body" :step-key="curStep.key" :question="sel.question"
                                 :options="sel.options || []" :autofocus="autofocusNext" @saved="onSaved" />
          </div>

          <div class="wb-nav">
            <button type="button" class="btn-secondary btn-xs" :disabled="selIndex === 0" @click="goOffset(-1)">上一项</button>
            <span class="wb-pos">第 <b>{{ selIndex + 1 }}</b> / {{ nodes.length }} 项 · {{ curStep.title }}</span>
            <button type="button" class="btn-ghost btn-xs" :disabled="!hasUnanswered" @click="goNextUnanswered">跳到下一个未答</button>
          </div>
        </div>
      </template>

      <div v-else-if="view === 'profile'" class="wb-node-scroll">
        <div class="wb-node wb-doc">
          <div class="wb-node-head">
            <span class="wb-crumb"><b>AI 提炼</b> / 需求画像</span>
            <h2 class="wb-q">需求画像</h2>
            <p class="wb-why">由 AI 回顾全部讨论提炼，可随讨论更新。</p>
          </div>
          <dl class="wb-profile">
            <div v-for="row in profileRows" :key="row.k"><dt>{{ row.k }}</dt><dd>{{ row.v }}</dd></div>
          </dl>
          <div v-if="profile.acceptance.length" class="wb-sub">
            <span class="wb-sub-title">验收标准</span>
            <ul><li v-for="(a, i) in profile.acceptance" :key="i">{{ a }}</li></ul>
          </div>
          <div v-if="openQuestions.length" class="wb-sub">
            <span class="wb-sub-title oq">未决问题</span>
            <ul><li v-for="(q, i) in openQuestions" :key="i">{{ q }}</li></ul>
          </div>
        </div>
      </div>

      <div v-else class="wb-node-scroll">
        <div class="wb-node wb-doc wb-notes">
          <div class="wb-node-head">
            <span class="wb-crumb"><b>补充信息</b> / 需求备注</span>
            <h2 class="wb-q">需求备注</h2>
            <p class="wb-why">其它约束、偏好或参考资料，会随「提炼画像」指令一起带给 AI。</p>
          </div>
          <textarea v-model="session.notes" class="wb-area" rows="9" aria-label="自由备注"
                    placeholder="例如：必须兼容现有 Vue2 页面；参考竞品 A 的领券流程…" @input="persistSessions()"></textarea>
        </div>
      </div>

      <p v-if="session.claudeError" class="wb-error" role="alert">{{ session.claudeError }}</p>
    </section>
  </div>
</template>

<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue';
import {
  S, activeSession, runStage, submitGuideStep, persistSessions, cancelAnalysis, selectWorkbenchNode, showToast,
  removeQuestionNode, askAutoFillAll,
} from '../store.js';
import { GUIDE_STEPS, createEmptyGuide, createEmptyProfile } from '../session-key.js';
import {
  parseFeedback, pendingFeedbackItems, visibleFeedbackItems, confirmedQuestionAnswers, draftFreeText, questionKey,
  quickAnswerOptions,
} from '../feedback.js';
import QuestionAnswerItem from './QuestionAnswerItem.vue';
import GuideAnswer from './GuideAnswer.vue';

/** 需求讨论工作台：左侧大纲树选择节点，右侧一次只处理选中的那一条内容。 */
const STATUS_LABEL = { done: '已回答', todo: '待回答', sugg: 'AI 建议待确认', running: 'AI 回答中', filling: '填写中' };

const session = computed(() => activeSession());
const guide = computed(() => session.value?.guide || createEmptyGuide());
const curIdx = computed(() => Math.max(0, Math.min(GUIDE_STEPS.length - 1, Number(session.value?.guideStep) || 0)));
const openQuestions = computed(() => session.value?.openQuestions || []);
const profile = computed(() => session.value?.profile || createEmptyProfile());
const hasProfile = computed(() => {
  const p = profile.value;
  return !!(p.goal || p.background || p.scope || p.constraints || p.acceptance.length || openQuestions.value.length);
});
const profileRows = computed(() => {
  const p = profile.value;
  return [
    { k: '目标', v: p.goal }, { k: '背景', v: p.background },
    { k: '范围', v: p.scope }, { k: '约束', v: p.constraints }
  ].filter(r => r.v);
});
const canRun = computed(() => {
  const s = session.value;
  return !S.analyzing && !!s && !!S.config.root && (!s.projectRoot || s.projectRoot === S.config.root);
});
const busyLabel = computed(() => {
  if (session.value?.runningStage === 'digest') return '正在提炼画像…';
  const drafting = Array.isArray(session.value?.runningAutoFill) ? session.value.runningAutoFill.length : 0;
  if (S.analyzing && drafting) return `AI 正在起草 ${drafting} 条建议…`;
  const step = GUIDE_STEPS.find(st => st.key === session.value?.runningGuideKey);
  return step ? `等待「${step.title}」回复…` : '等待 AI 回复…';
});
const stepRunning = key => S.analyzing && session.value?.runningGuideKey === key;

/** 每一步的派生状态，下标对齐 GUIDE_STEPS；回复只解析一次，避免每次重渲染重复解析。 */
const steps = computed(() => {
  const replies = session.value?.replies || {};
  const runningQuestion = stepRunning(session.value?.runningGuideKey) ? session.value.runningQuestionKey : null;
  // 批量自动填充期间，正在起草的题目各自显示呼吸灯；基础回答此时不算在回答。
  const drafting = stepRunning(session.value?.runningGuideKey) && Array.isArray(session.value.runningAutoFill)
    ? session.value.runningAutoFill : [];
  return GUIDE_STEPS.map((st, i) => {
    const text = String(guide.value[st.key] || '').trim();
    const reply = replies[st.key] || null;
    const parsed = reply ? parseFeedback(reply.text || '') : null;
    const visible = parsed ? visibleFeedbackItems(pendingFeedbackItems(parsed), reply.ignored) : [];
    const confirmed = confirmedQuestionAnswers(text);
    const entries = session.value?.questionDrafts?.[st.key] || {};
    const drafts = Object.values(entries).filter(entry => entry.editing || entry.candidate !== undefined);
    const questions = new Map(confirmed.map(item => [item.key, item]));
    for (const question of visible) {
      const key = questionKey(question);
      if (!questions.has(key)) questions.set(key, { key, question });
    }
    for (const entry of drafts) {
      const key = questionKey(entry.question);
      if (!questions.has(key)) questions.set(key, { ...entry, key });
    }
    const options = parsed ? quickAnswerOptions(parsed) : {};
    const freeText = draftFreeText(text);
    const baseDraft = session.value?.guideTextDrafts?.[st.key];
    const running = stepRunning(st.key);
    const base = {
      id: `${st.key}:base`, stepIndex: i, stepKey: st.key, question: null, index: 0, answered: !!freeText,
      status: running && !runningQuestion && !drafting.length ? 'running' : baseDraft !== undefined ? 'filling' : freeText ? 'done' : 'todo',
    };
    const nodes = [base, ...[...questions.values()].map((item, idx) => {
      // 已确认的问答带 answer；AI 新提出或编辑中的条目只有 question。
      const recorded = item.answer || '';
      const entry = entries[item.key];
      const manual = !!entry?.editing && entry.value !== undefined && entry.value !== recorded && entry.value !== entry.candidate;
      let status = 'todo';
      if (running && (runningQuestion === item.key || drafting.includes(item.key))) status = 'running';
      else if (manual) status = 'filling';
      else if (recorded) status = 'done';
      else if (entry?.candidate !== undefined) status = 'sugg';
      return {
        id: `${st.key}:${item.key}`, stepIndex: i, stepKey: st.key, question: item.question, index: idx,
        answered: !!recorded, status, options: options[item.key] || [],
      };
    })];
    const answeredInStep = nodes.filter(node => node.answered).length;
    return {
      ...st, index: i, covered: !!text, done: !!text || !!String(baseDraft || '').trim(), running,
      freeText, nodes, answeredInStep,
      prog: text || baseDraft !== undefined || nodes.length > 1 ? `${answeredInStep}/${nodes.length}` : '未开始',
      understanding: parsed?.understanding || '',
    };
  });
});
/** 全部节点按「步骤顺序 → 基础回答 → 问答」排成一条序列，底部导航按它计数。 */
const nodes = computed(() => steps.value.flatMap(st => st.nodes));
const answeredCount = computed(() => nodes.value.filter(node => node.answered).length);
const coveredCount = computed(() => steps.value.filter(st => st.covered).length);
const allCovered = computed(() => coveredCount.value === steps.value.length);
const canDigest = computed(() => canRun.value && allCovered.value);

const selIndex = computed(() => {
  const target = S.wbNode?.sessionId === session.value?.id ? S.wbNode : null;
  // 选中状态里存的是归一化后的问题键，节点 id 由同样的键拼成，直接按 id 查找。
  const idx = target ? nodes.value.findIndex(n => n.id === `${target.key}:${target.question ?? 'base'}`) : -1;
  if (idx >= 0) return idx;
  const stepKey = GUIDE_STEPS[curIdx.value].key;
  return Math.max(0, nodes.value.findIndex(n => n.stepKey === stepKey && n.question === null));
});
const sel = computed(() => nodes.value[selIndex.value] || nodes.value[0]);
const curStep = computed(() => steps.value[sel.value.stepIndex]);
/** 当前步骤里还没回答、也没有待确认建议的追问：AI 自动填充的目标。 */
const pendingQuestions = computed(() => curStep.value.nodes
  .filter(node => node.question !== null && node.status === 'todo').map(node => node.question));
const stepHasReply = computed(() => !!session.value?.replies?.[curStep.value.key]);
const canAutoFill = computed(() => canRun.value && pendingQuestions.value.length > 0);
const autoFillTitle = computed(() => {
  if (S.analyzing) return 'AI 正在处理其他请求，可等待或取消';
  if (!stepHasReply.value) return '先点击「AI 提问」，让 AI 提出追问后再自动填充';
  if (!pendingQuestions.value.length) return '当前步骤没有待回答的追问';
  return `让 AI 为 ${pendingQuestions.value.length} 条追问起草建议回答，逐条采用或保留原答案`;
});
const hasUnanswered = computed(() => nodes.value.some(node => !node.answered));

const view = ref('node');
const emptyStarted = ref(false);
// 只有用户主动选中节点或点击「开始回答」时才把焦点放进输入框；启动或切回本页时不抢焦点。
const autofocusNext = ref(false);
const body = ref(null), nodeScroll = ref(null), treeBody = ref(null);
const openSteps = reactive(new Set());

const isEmptyStep = computed(() => sel.value.question === null && !curStep.value.freeText
  && curStep.value.nodes.length === 1 && session.value?.guideTextDrafts?.[curStep.value.key] === undefined
  && !emptyStarted.value && !curStep.value.running);

// 切换需求或重置后回到节点视图，不把上一个需求的页面状态带过来。
watch(() => session.value?.id, () => { view.value = 'node'; emptyStarted.value = false; });
watch(selIndex, async (idx) => {
  const node = nodes.value[idx];
  if (!node) return;
  openSteps.add(node.stepKey);
  await nextTick();
  if (nodeScroll.value) nodeScroll.value.scrollTop = 0;
  autofocusNext.value = false;
  const item = [...(treeBody.value?.querySelectorAll('.wb-item[data-node-id]') || [])].find(el => el.dataset.nodeId === node.id);
  item?.scrollIntoView({ block: 'nearest' });
}, { immediate: true });

function toggleStep(key) {
  if (openSteps.has(key)) openSteps.delete(key);
  else openSteps.add(key);
}
/** 切换节点前先把正在编辑的内容落盘，避免把上一个节点的输入带到下一个节点。 */
function select(node) {
  // 切到别的节点先落盘；再次点击当前节点且它还没回答时，直接回到输入框。
  if (node.id !== sel.value.id) { body.value?.commit?.(); emptyStarted.value = false; }
  else if (!node.answered) body.value?.edit?.();
  view.value = 'node';
  autofocusNext.value = true;
  selectWorkbenchNode(node.stepKey, node.question);
}
/** 删除一条追问节点（基础回答不可删）；删除与撤销提示由 store 统一处理。 */
function removeNode(node) {
  if (node.id !== sel.value.id) body.value?.commit?.();
  const owner = session.value;
  removeQuestionNode(node.stepKey, node.question, { owner, claudeId: owner?.claudeId });
}
function goOffset(delta) {
  const target = nodes.value[selIndex.value + delta];
  if (target) select(target);
}
/** 从当前位置向后（到末尾再从头）找第一条未回答的内容。 */
function goNextUnanswered() {
  const list = nodes.value, from = selIndex.value;
  for (let offset = 1; offset <= list.length; offset += 1) {
    const node = list[(from + offset) % list.length];
    if (!node.answered) { select(node); return; }
  }
  showToast('全部条目已回答，可以提炼画像了');
}
function startEmpty() {
  emptyStarted.value = true;
  autofocusNext.value = true;
}
function onSaved({ jump }) { if (jump) goNextUnanswered(); }
/** AI 自动填充：先把正在编辑的内容落盘，再按待回答追问的顺序请求编号建议。 */
async function autoFill() {
  body.value?.commit?.();
  await nextTick();
  const questions = pendingQuestions.value;
  if (questions.length) await askAutoFillAll(curStep.value.key, questions);
}
async function submitStep() {
  // 先把输入框里的内容保存下来，AI 提问读到的才是最新回答。
  body.value?.commit?.();
  await nextTick();
  const st = steps.value[sel.value.stepIndex];
  if (st.done) await submitGuideStep(st.key);
}
</script>
