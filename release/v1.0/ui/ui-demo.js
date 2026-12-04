/*
 * 需求讨论工作台 · 交互脚本
 * 与 src/store.js 中 S 的状态一一对应，只模拟 v1.0 开放的「需求讨论」阶段：
 * sidebarOpen / terminalOpen / feedbackKey / activeId / guideStep / guide 内容 / replies。
*/
const GUIDE = [
  { key: 'goal',       title: '需求目标',   question: '这个需求要解决什么问题？希望达成什么效果？',            placeholder: '例如：支持用户下单时叠加使用优惠券，并在库存不足时给出替代建议' },
  { key: 'flow',       title: '主流程场景', question: '正常情况下，业务从头到尾怎么走？按步骤描述。',          placeholder: '例如：选商品 → 领券 → 提交订单（自动选最优券组合）→ 扣库存 → 支付 → 生成订单' },
  { key: 'exceptions', title: '异常与边界', question: '哪些情况会失败或需要特殊处理？',                        placeholder: '例如：库存不足、优惠券过期/不可叠加、并发下单超卖、支付超时回补库存' },
  { key: 'data',       title: '数据与接口', question: '涉及哪些核心数据/实体？对接口形态有什么预期？',          placeholder: '例如：订单、订单明细、优惠券模板/用户券；期望提供下单、取消、查询接口' },
  { key: 'nonfunc',    title: '非功能约束', question: '有性能、安全、兼容性、合规等方面的要求吗？',              placeholder: '例如：下单接口 P95 < 300ms；优惠计算需审计日志；兼容现有 Vue2 页面' },
];

const SESSIONS = [
  {
    id: 1, name: '下单叠加优惠券', stage: '需求讨论', dot: '',
    guideStep: 0,
    guide: { goal: '', flow: '', exceptions: '', data: '', nonfunc: '' },
    replies: {
      goal: {
        summary: '4 个待确认',
        understanding: '你希望在下单时允许用户叠加使用多张优惠券，由系统自动选出最优组合，并在库存不足时给出替代商品建议。',
        pending: ['优惠券叠加上限是多少张？', '最优组合按优惠金额还是按折扣比例计算？', '库存不足时替代建议的来源是同品类还是同标签？', '是否需要记录每次优惠计算的审计日志？'],
      },
    },
  },
  {
    id: 2, name: '售后退款流程', stage: '需求讨论', dot: '',
    guideStep: 1,
    guide: { goal: '支持用户在订单完成后 7 天内申请退款，审核通过后原路退回。', flow: '', exceptions: '', data: '', nonfunc: '' },
    replies: { goal: { summary: '2 个待确认', understanding: '用户在订单完成后申请退款，经审核后按原支付路径退回。', pending: ['退款审核是人工还是自动？', '部分退款是否支持？'] } },
  },
  {
    id: 3, name: '库存预占与释放', stage: '需求讨论', dot: 'progress',
    guideStep: 4,
    guide: { goal: '下单时预占库存，支付超时或取消时自动释放，防止超卖。', flow: '创建订单 → 预占库存 → 支付 → 扣减；超时 → 释放。', exceptions: '并发下单、库存不足、支付回调丢失。', data: '库存表、预占记录表；接口：预占、释放、查询。', nonfunc: '' },
    replies: { goal: { summary: '已确认', understanding: '下单预占、支付扣减、超时释放，三态流转。', pending: [] } },
  },
];

/* 对应 store.js 的 S */
const S = {
  sidebarOpen: true,
  terminalOpen: false,
  terminalHeight: 300,
  activeId: 1,
  feedbackKey: null,
  analyzing: false,
  configOpen: false,
  toast: '',
};

/* ---------- 工具 ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const active = () => SESSIONS.find((s) => s.id === S.activeId);
const isDone = (s, key) => !!String(s.guide[key] || '').trim();
const replyFor = (s, key) => s.replies[key] || null;
/* 与 Sidebar.vue 的 stageLabel / dotClass 一致：分析中显示「需求讨论中…」+ running 点 */
const isRunning = (s) => s.id === S.activeId && S.analyzing;
const stageLabel = (s) => (isRunning(s) ? '需求讨论中…' : '需求讨论');
const dotClass = (s) => (isRunning(s) ? 'running' : s.dot);
/* 与 InterviewTimeline.vue 的 curPending / autoFillMode / autoFillTitle 一致 */
const curPending = (s, key) => (replyFor(s, key) || {}).pending || [];
const autoFillMode = (s, key) => (replyFor(s, key) && curPending(s, key).length ? 'batch' : 'draft');
function autoFillTitle(s, key) {
  if (autoFillMode(s, key) === 'batch') return `让 AI 一次回答这 ${curPending(s, key).length} 条待确认项，并填入输入框`;
  return String(s.guide[key] || '').trim() ? '没有待确认项：让 AI 结合讨论补充这一步的回答' : '草稿为空：让 AI 直接给出这一步的回答内容';
}
const replyIsStale = (s, key) => !!(replyFor(s, key) && s.replies[key].answer !== undefined && s.replies[key].answer !== String(s.guide[key] || '').trim());

/* ---------- 渲染：与 Vue 模板一一对应 ---------- */
function renderSidebar() {
  const aside = $('.sidebar');
  aside.classList.toggle('closed', !S.sidebarOpen);
  const nav = $('.nav.groups');
  nav.innerHTML = SESSIONS.map((s) => `
    <div class="req-item ${s.id === S.activeId ? 'active' : ''}" data-id="${s.id}">
      <span class="req-dot ${dotClass(s)}" title="${esc(stageLabel(s))}"></span>
      <div class="req-main">
        <span class="req-name" title="${esc(s.name)}">${esc(s.name)}</span>
        <span class="req-stage">${esc(stageLabel(s))}</span>
      </div>
      <span class="req-actions">
        <button class="g-btn" title="重命名">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.3 2.7l2 2-8 8-2.9.9.9-2.9 8-8z"/></svg>
        </button>
        <button class="g-btn danger" title="删除需求">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
        </button>
      </span>
    </div>`).join('');
}

function renderHeader() {
  const s = active();
  const h1 = $('.detail-title h1');
  const name = s ? s.name : '需求工作流';
  if (h1.textContent !== name) {
    h1.textContent = name;
    // 对应 DetailPanel.vue 的 <h1 :key="title" class="title-fade">：切换时重新触发入场动画
    h1.classList.remove('title-fade');
    void h1.offsetWidth;
    h1.classList.add('title-fade');
  }
  $('.detail-path').textContent = s ? `D:\\Projects\\my-app · 需求讨论` : 'D:\\Projects\\my-app';
  const menu = $('.menu-btn');
  menu.classList.toggle('active', S.sidebarOpen);
  const term = $('.detail-actions .btn-icon[title="终端抽屉"]');
  term.classList.toggle('active', S.terminalOpen);
  $('.detail-actions .btn-icon[title="清空当前需求全部内容"]').disabled = S.analyzing || !s;
  // 终端状态（AgentTerminal.vue statusText / statusClass）
  $('.td-title').textContent = s ? s.name : '未选择需求';
  $('.td-status').textContent = S.analyzing ? '需求讨论中' : '已连接';
  $('.status-dot').className = `status-dot ${S.analyzing ? 'running' : 'done'}`;
  renderSidebar();
}

function renderTimeline() {
  const s = active();
  const cur = s.guideStep;
  const answered = GUIDE.filter((st) => isDone(s, st.key)).length;

  $('.iv-bar-num').textContent = `${answered} / ${GUIDE.length}`;
  $$('.iv-blocks i').forEach((el, i) => {
    el.classList.toggle('on', isDone(s, GUIDE[i].key));
    el.classList.toggle('cur', i === cur);
    el.title = `${GUIDE[i].title}：${isDone(s, GUIDE[i].key) ? '已填写' : '未填写'}`;
  });
  $('.iv-busy').style.display = S.analyzing ? '' : 'none';
  // 对应 InterviewTimeline.vue 的 busyLabel
  if (S.analyzing) {
    const st = GUIDE.find((g) => g.key === S.runningGuideKey);
    $('.iv-busy').textContent = S.runningStage === 'digest' ? '正在提炼画像…' : st ? `等待「${st.title}」回复…` : '等待 AI 回复…';
  }
  $('.iv-cancel').style.display = S.analyzing ? '' : 'none';
  $('.iv-digest').disabled = S.analyzing;

  $('.iv-list').innerHTML = GUIDE.map((st, i) => {
    const done = isDone(s, st.key);
    const isActive = i === cur;
    const reply = replyFor(s, st.key);
    const cls = ['iv-card'];
    if (isActive) cls.push('active'); else if (done) cls.push('done'); else cls.push('pending');
    if (reply) cls.push('has-feedback');
    const badge = done && !isActive ? '✓' : i + 1;
    const badgeCls = done && !isActive ? 'ok' : !done && !isActive ? 'todo' : '';
    const delay = Math.min(i, 6) * 40;
    let head = `<span class="iv-badge ${badgeCls}">${badge}</span><strong class="iv-title">${st.title}</strong>`;
    if (isActive) head += `<span class="iv-flag cur-flag">当前</span>`;
    else if (done) head += `<span class="iv-edit">已填写 · 点击修改</span>`;
    else head += `<span class="iv-pending-q">${esc(st.question)}</span>`;

    let body = '';
    if (isActive) {
      body = `
          <p class="iv-question">${esc(st.question)}</p>
          <textarea class="iv-input" rows="5" aria-label="${st.title}" placeholder="${esc(st.placeholder)}" data-key="${st.key}">${esc(s.guide[st.key])}</textarea>
          <p class="iv-hint">草稿自动保存。点「问 AI」让 Claude 确认理解并指出缺口；等待期间可以继续填写。</p>
          <div class="iv-actions">
            <button class="btn-ghost" data-act="prev" ${cur === 0 ? 'disabled' : ''}>← 上一步</button>
            <span class="iv-actions-spacer"></span>
            <button class="btn-ghost" data-act="next" ${!done || cur === GUIDE.length - 1 ? 'disabled' : ''}>下一步 →</button>
            <button class="btn-primary" data-act="ask" ${!done || S.analyzing ? 'disabled' : ''} title="把这条回答发给 Claude，确认理解并指出缺口">问 AI</button>
            <button class="btn-ghost" data-act="autofill" ${S.analyzing ? 'disabled' : ''} title="${autoFillTitle(s, st.key)}">✨ AI 自动填充${curPending(s, st.key).length ? ` (${curPending(s, st.key).length})` : ''}</button>
          </div>`;
    }
    const waiting = S.analyzing && S.runningGuideKey === st.key ? `<p class="iv-waiting" role="status">正在等待本问题的 AI 回复…</p>` : '';
    const chip = reply ? `
        <button type="button" class="iv-feedback-chip ${S.feedbackKey === st.key ? 'active' : ''}" data-key="${st.key}" title="在右侧查看「${st.title}」的 AI 回复">
          <span class="iv-feedback-label">AI 回复</span>
          <span class="iv-feedback-meta">${esc(reply.summary)}</span>
          ${replyIsStale(s, st.key) ? '<span class="iv-feedback-stale">草稿已修改</span>' : ''}
          <span class="iv-feedback-open">${S.feedbackKey === st.key ? '查看中' : '查看 →'}</span>
        </button>` : '';
    return `<section class="${cls.join(' ')}" data-idx="${i}" ${isActive ? '' : `role="button" tabindex="0" aria-label="编辑${st.title}"`} style="animation-delay:${delay}ms">
        <header class="iv-card-head">${head}</header>${body}${waiting}${chip}
      </section>`;
  }).join('');

  // 需求画像卡：对应 InterviewTimeline.vue 的 <section v-if="hasProfile" class="iv-card profile">，
  // 它位于 .iv-list 内部，所以这里作为 iv-list 的最后一张卡一起渲染（不能放在静态 HTML 里，否则会被上面的 innerHTML 覆盖掉）
  const notes = $('.iv-notes textarea');
  notes.value = s.notes || '';
  const p = s.profile;
  const hasProfile = !!(p && (p.goal || p.background || p.scope || p.constraints || (p.acceptance || []).length || (s.openQuestions || []).length));
  if (hasProfile) {
    const rows = [['目标', p.goal], ['背景', p.background], ['范围', p.scope], ['约束', p.constraints]].filter((r) => r[1]);
    $('.iv-list').insertAdjacentHTML('beforeend', `
      <section class="iv-card profile">
        <header class="iv-card-head">
          <span class="iv-badge ai">AI</span>
          <strong class="iv-title">需求画像</strong>
          <span class="iv-flag">AI 提炼 · 可随讨论更新</span>
        </header>
        <dl class="iv-profile">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
        ${p.acceptance.length ? `<div class="iv-sub"><span class="iv-sub-title">验收标准</span><ul>${p.acceptance.map((a) => `<li>${esc(a)}</li>`).join('')}</ul></div>` : ''}
        ${(s.openQuestions || []).length ? `<div class="iv-sub"><span class="iv-sub-title oq">未决问题</span><ul>${s.openQuestions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul></div>` : ''}
      </section>`);
  }
}

/* ---------- 抽屉：与 FeedbackDrawer.vue 一致 ---------- */
function renderDrawer(open) {
  const body = $('.detail-body');
  const drawer = $('.feedback-drawer');
  const s = active();
  const key = S.feedbackKey;
  const canOpen = !!(open && key && replyFor(s, key));
  body.classList.toggle('drawer-open', canOpen);
  if (!canOpen) { drawer.style.display = 'none'; return; }
  const st = GUIDE.find((x) => x.key === key) || null;
  const r = replyFor(s, key);
  $('.fd-title').textContent = st ? st.title : '需求讨论';
  $('.fd-meta .iv-feedback-meta').textContent = r.summary;
  $('.fd-meta .iv-feedback-stale').style.display = replyIsStale(s, key) ? '' : 'none';
  $('.fd-ignored').style.display = r.ignored ? '' : 'none';
  $('.fd-ignored').textContent = r.ignored ? `已忽略 ${r.ignored} 条` : '';
  $('.iv-feedback-understanding').textContent = r.understanding || '';
  const pending = r.pending || [];
  // 与 FeedbackDrawer.vue 一致：待确认点列表渲染在标题之后；「AI 自动填充记录」单独一个列表
  $('.iv-points').style.display = pending.length ? '' : 'none';
  $$('.fd-body .iv-point').forEach((el) => el.remove());
  $('.iv-points .iv-points-title').insertAdjacentHTML('afterend', pending.map((item) => `
      <div class="iv-point">
        <div class="iv-point-main">
          <span class="iv-point-text">${esc(item)}</span>
          <span class="iv-point-actions">
            <button type="button" title="让 AI 为这一条生成回答并自动填入输入框">AI 自动填充</button>
            <button type="button" class="iv-ignore">忽略</button>
          </span>
        </div>
        <form class="iv-answer-form">
          <input class="iv-answer-input" type="text" aria-label="回答：${esc(item)}" placeholder="写下你的回答，回车追加到左侧草稿">
          <button type="submit" class="iv-answer-send" disabled>追加</button>
        </form>
      </div>`).join(''));
  $('.iv-feedback-empty').style.display = pending.length ? 'none' : '';
  const fills = r.fills || [];
  $('.iv-thread').style.display = fills.length ? '' : 'none';
  $$('.iv-thread .iv-thread-item').forEach((el) => el.remove());
  $('.iv-thread .iv-points-title').insertAdjacentHTML('afterend', fills.map((f) => `
        <div class="iv-thread-item">
          <p class="iv-thread-q">问：${esc(f.q)}</p>
          <p class="iv-thread-a">${esc(f.a)}</p>
        </div>`).join(''));
  const restore = $('.iv-restore');
  restore.style.display = r.ignored ? '' : 'none';
  restore.textContent = `恢复已忽略的 ${r.ignored} 条`;
  updateFdFoot();
  drawer.style.display = '';
  // 对应 <Transition name="fd-slide">：enter 时先偏移到右侧再过渡到 0
  if (!drawer.dataset.shown) {
    drawer.dataset.shown = '1';
    drawer.classList.add('fd-slide-enter-from');
    requestAnimationFrame(() => requestAnimationFrame(() => drawer.classList.remove('fd-slide-enter-from')));
  }
}

/* 抽屉底部按钮的文案/可用态：与 FeedbackDrawer.vue 的 computed 一致 */
function updateFdFoot() {
  const r = replyFor(active(), S.feedbackKey);
  const pending = (r && r.pending) || [];
  const busy = S.analyzing && S.runningGuideKey === S.feedbackKey;
  $('.fd-ai-all').disabled = busy || !pending.length;
  $('.fd-ai-all').textContent = busy ? '正在自动填充…' : `一键 AI 自动填充${pending.length ? ` (${pending.length})` : ''}`;
  const answers = $$('.fd-body .iv-answer-input').map((i) => i.value.trim()).filter(Boolean).length;
  $('.fd-apply-all').disabled = !answers;
  $('.fd-apply-all').textContent = `一键追加${answers ? ` (${answers})` : ''}`;
  $('.iv-restore').disabled = S.analyzing;
}

/* 批量自动填充：对应 store.askAutoFillAll —— 等待后把全部待确认项移入「AI 自动填充记录」 */
function runAutoFillAll(key) {
  if (!key) return;
  S.analyzing = true; S.runningGuideKey = key;
  renderTimeline(); renderHeader(); updateFdFoot();
  toast('正在让 AI 一次回答全部待确认项…');
  setTimeout(() => {
    S.analyzing = false; S.runningGuideKey = null;
    const r = replyFor(active(), key);
    if (r) {
      r.fills = (r.pending || []).map((q) => ({ q, a: `（AI）针对「${q}」建议：${q.length > 10 ? '按业务优先级排序后取最优解' : '采用默认策略'}。` }));
      r.pending = [];
    }
    renderTimeline(); renderHeader(); renderDrawer(!!S.feedbackKey);
    toast('AI 自动填充完成，结果已填入输入框');
  }, 1600);
}

/* ---------- 事件 ---------- */
function bind() {
  $('.menu-btn').addEventListener('click', () => { S.sidebarOpen = !S.sidebarOpen; renderSidebar(); renderHeader(); });
  $('.detail-actions .btn-icon[title="终端抽屉"]').addEventListener('click', () => setTerminal(!S.terminalOpen));
  $('.project-card').addEventListener('click', () => openConfig(true));
  $('.groups-head .g-btn').addEventListener('click', () => {
    const id = Date.now();
    SESSIONS.push({ id, name: '新需求', stage: '需求讨论', dot: '', guideStep: 0, guide: { goal: '', flow: '', exceptions: '', data: '', nonfunc: '' }, replies: {}, notes: '' });
    S.activeId = id;
    renderAll();
    toast('已创建需求「新需求」');
  });
  $('.nav.groups').addEventListener('click', (e) => {
    const item = e.target.closest('.req-item');
    if (!item) return;
    if (e.target.closest('.req-actions')) return;
    const id = Number(item.dataset.id);
    if (id === S.activeId) return;
    S.activeId = id;
    S.feedbackKey = null;
    renderAll();
  });
  $('.nav.groups').addEventListener('click', (e) => {
    const del = e.target.closest('.g-btn.danger');
    if (!del) return;
    const item = del.closest('.req-item');
    if (!window.confirm(`确定删除需求「${item.querySelector('.req-name').textContent}」吗？`)) return;
    SESSIONS.splice(SESSIONS.findIndex((s) => s.id === Number(item.dataset.id)), 1);
    if (S.activeId === Number(item.dataset.id)) { S.activeId = SESSIONS[0]?.id ?? null; S.feedbackKey = null; }
    renderAll();
  });
  $('.iv-list').addEventListener('click', (e) => {
    const card = e.target.closest('.iv-card');
    if (!card) return;
    const idx = Number(card.dataset.idx);
    const s = active();
    if (e.target.closest('.iv-feedback-chip')) {
      const key = e.target.closest('.iv-feedback-chip').dataset.key;
      S.feedbackKey = S.feedbackKey === key ? null : key;
      renderTimeline();
      renderDrawer(true);
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'prev' || act === 'next') {
      s.guideStep = Math.max(0, Math.min(GUIDE.length - 1, s.guideStep + (act === 'next' ? 1 : -1)));
      renderTimeline();
      return;
    }
    if (act === 'ask') {
      // 模拟 store.submitGuideStep：置 analyzing → 等待 → 写入 replies[goal]
      const key = GUIDE[idx].key;
      S.analyzing = true; S.runningGuideKey = key;
      renderTimeline(); renderHeader();
      const steps = ['正在等待 Claude Code 回复…', '正在解析 AI 回复…'];
      steps.forEach((t, i) => setTimeout(() => toast(t), i * 400));
      setTimeout(() => {
        S.analyzing = false; S.runningGuideKey = null;
        s.replies[key] = {
          summary: '3 个待确认',
          understanding: `已阅读你对「${GUIDE[idx].title}」的回答，整体理解如下：${s.guide[key].slice(0, 60)}…`,
          pending: ['这一步的边界条件是什么？', '失败时是否需要回滚？', '是否需要记录操作日志？'],
          fills: [],
        };
        renderTimeline(); renderHeader();
        toast('AI 回复已回填到对应问题');
      }, 1800);
      return;
    }
    if (act === 'autofill') {
      const key = GUIDE[idx].key;
      if (autoFillMode(s, key) === 'batch') { runAutoFillAll(key); return; }   // 与 autoFillCurrent 一致：有待确认项走批量填充
      S.analyzing = true; S.runningGuideKey = key;
      renderTimeline(); renderHeader();
      setTimeout(() => {
        S.analyzing = false; S.runningGuideKey = null;
        s.guide[key] = s.guide[key] ? `${s.guide[key]}\n补充：AI 基于讨论补充了这一步的回答。` : '（AI 起草）支持用户下单时叠加使用优惠券，系统按互斥规则自动选择最优组合；库存不足时给出替代建议并允许用户确认。';
        renderTimeline();
        toast('AI 自动填充完成');
      }, 1500);
      return;
    }
    if (idx !== s.guideStep) { s.guideStep = idx; renderTimeline(); }
  });
  $('.iv-list').addEventListener('input', (e) => {
    const ta = e.target.closest('textarea.iv-input[data-key]');
    if (!ta) return;
    active().guide[ta.dataset.key] = ta.value;
    // 对应 persistSessions 的防抖持久化，这里只同步进度条
    const answered = GUIDE.filter((st) => isDone(active(), st.key)).length;
    $('.iv-bar-num').textContent = `${answered} / ${GUIDE.length}`;
    $$('.iv-blocks i').forEach((el, i) => el.classList.toggle('on', isDone(active(), GUIDE[i].key)));
    // Vue 里这些 :disabled 是响应式的；这里不重绘整张卡（会丢光标），只同步当前卡按钮的可用态
    const card = ta.closest('.iv-card');
    const done = isDone(active(), ta.dataset.key);
    const idx = Number(card.dataset.idx);
    card.querySelector('[data-act=next]').disabled = !done || idx === GUIDE.length - 1;
    card.querySelector('[data-act=ask]').disabled = !done || S.analyzing;
    card.querySelector('[data-act=autofill]').disabled = S.analyzing;
  });
  $('.iv-digest').addEventListener('click', () => {
    S.analyzing = true; S.runningStage = 'digest';
    renderTimeline(); renderHeader();
    const btn = $('.iv-digest');
    btn.textContent = '正在提炼画像…';
    setTimeout(() => {
      S.analyzing = false; S.runningStage = null;
      btn.textContent = '✨ AI 提炼画像';
      active().profile = {
        goal: '下单时允许叠加多张优惠券，系统自动选最优组合，库存不足时给出替代建议。',
        background: '现有下单链路只支持单张优惠券，运营希望提升客单价与转化。',
        scope: '结算页与订单服务；不含优惠券发放与领取。',
        constraints: '优惠计算需可审计；兼容现有 Vue2 结算页。',
        acceptance: ['叠加规则可配置', '下单接口 P95 < 300ms', '库存不足时有替代建议'],
      };
      active().openQuestions = ['替代建议的推荐来源待定'];
      renderTimeline();
      toast('AI 已提炼需求画像');
    }, 1800);
  });
  $('.iv-cancel').addEventListener('click', () => { S.analyzing = false; S.runningGuideKey = null; S.runningStage = null; $('.iv-digest').textContent = '✨ AI 提炼画像'; renderAll(); });
  $('.iv-notes summary').addEventListener('click', () => {});
  $('.iv-notes textarea').addEventListener('input', (e) => { active().notes = e.target.value; });
  $('.iv-notes textarea').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) e.preventDefault(); });
  $('.fd-close').addEventListener('click', () => { S.feedbackKey = null; renderTimeline(); closeDrawer(); });
  $('.fd-ai-all').addEventListener('click', () => runAutoFillAll(S.feedbackKey));
  $('.fd-apply-all').addEventListener('click', () => {
    const answers = $$('.fd-body .iv-answer-input').map((i) => i.value.trim()).filter(Boolean);
    if (!answers.length) return;
    active().guide[S.feedbackKey] = `${active().guide[S.feedbackKey]}\n${answers.join('\n')}`;
    renderTimeline();
    toast('已把 1 条回答追加到草稿');
  });
  $('.fd-body').addEventListener('input', (e) => {
    const input = e.target.closest('.iv-answer-input');
    if (!input) return;
    input.closest('.iv-answer-form').querySelector('.iv-answer-send').disabled = !input.value.trim();
    updateFdFoot();
  });
  // 回车追加：与 FeedbackDrawer.vue 一致（AI 回答填入输入框 → 回车 → 追加到草稿）
  $('.fd-body').addEventListener('submit', (e) => {
    const form = e.target.closest('.iv-answer-form');
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector('.iv-answer-input');
    const val = input.value.trim();
    if (!val) return;
    const key = S.feedbackKey;
    const s = active();
    s.guide[key] = `${s.guide[key]}${s.guide[key] && !s.guide[key].endsWith('\n') ? '\n' : ''}${val}`;
    input.value = '';
    renderTimeline();
    renderDrawer(true);
    toast('已把回答追加到草稿');
  });
  // 单条「AI 自动填充」：模拟 store.autoFillPoint（等诗后把 AI 回答填入该点的输入框）
  $('.fd-body').addEventListener('click', (e) => {
    const btn = e.target.closest('.iv-point-actions button');
    if (!btn || btn.classList.contains('iv-ignore') || btn.textContent !== 'AI 自动填充') return;
    const point = btn.closest('.iv-point');
    const input = point.querySelector('.iv-answer-input');
    const q = point.querySelector('.iv-point-text').textContent;
    S.analyzing = true; S.runningGuideKey = S.feedbackKey;
    renderTimeline(); updateFdFoot();
    input.value = `（AI）针对「${q}」建议：采用默认策略并记录审计日志。`;
    input.closest('.iv-answer-form').querySelector('.iv-answer-send').disabled = false;
    setTimeout(() => { S.analyzing = false; S.runningGuideKey = null; renderTimeline(); updateFdFoot(); toast('AI 回答已填入输入框，回车追加到草稿'); }, 900);
  });
  // 单条「忽略」
  $('.fd-body').addEventListener('click', (e) => {
    if (!e.target.closest('.iv-ignore')) return;
    const point = e.target.closest('.iv-point');
    const text = point.querySelector('.iv-point-text').textContent;
    const r = replyFor(active(), S.feedbackKey);
    r.ignored = (r.ignored || 0) + 1;
    (r.ignoredList ||= []).push(text);
    r.pending = r.pending.filter((p) => p !== text);
    renderDrawer(true);
  });
  $('.modal-close').addEventListener('click', () => openConfig(false));
  $('.modal-overlay').addEventListener('click', (e) => { if (e.target === e.currentTarget) openConfig(false); });
  $('.modal-footer .btn-ghost').addEventListener('click', () => openConfig(false));
  $('.modal-footer .btn-primary').addEventListener('click', () => { openConfig(false); toast('配置已保存'); });
  // Esc：先关弹窗，再关 AI 回复抽屉（与 App.vue / FeedbackDrawer.vue 一致）
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (S.configOpen) { openConfig(false); return; }
    if (S.feedbackKey) { S.feedbackKey = null; renderTimeline(); closeDrawer(); }
  });
  // 「恢复已忽略」
  $('.iv-restore').addEventListener('click', () => {
    const r = replyFor(active(), S.feedbackKey);
    if (!r || !(r.ignoredList || []).length) return;
    r.pending.push(...r.ignoredList);
    r.ignoredList = [];
    r.ignored = 0;
    renderTimeline(); renderDrawer(true);
  });
  $('.modal-close').addEventListener('click', () => openConfig(false));
}

/* ---------- 终端 ---------- */
function setTerminal(open) {
  S.terminalOpen = open;
  const drawer = $('.terminal-drawer');
  drawer.classList.toggle('collapsed', !open);
  if (open) drawer.style.height = S.terminalHeight + 'px'; else drawer.style.height = '';
  drawer.classList.toggle('resizing', true);
  requestAnimationFrame(() => requestAnimationFrame(() => drawer.classList.toggle('resizing', false)));
  $('.td-chevron').classList.toggle('open', open);
  $('.td-resize').style.display = open ? '' : 'none';
  renderHeader();
}

function startResize(ev) {
  ev.preventDefault(); ev.stopPropagation();
  const drawer = $('.terminal-drawer');
  drawer.classList.add('resizing');
  const startY = ev.clientY, startH = S.terminalHeight;
  const move = (e) => {
    const max = Math.round(window.innerHeight * 0.75);
    S.terminalHeight = Math.min(max, Math.max(160, startH + (startY - e.clientY)));
    drawer.style.height = S.terminalHeight + 'px';
  };
  startResize.move = move;
  const up = () => {
    drawer.classList.remove('resizing');
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

function toggleTerminal() {
  setTerminal(!S.terminalOpen);
}

function closeDrawer() {
  const drawer = $('.feedback-drawer');
  const body = $('.detail-body');
  body.classList.remove('drawer-open');
  // 对应 <Transition name="fd-slide"> 的 leave：偏移到右侧后再隐藏
  drawer.classList.add('fd-slide-leave-to');
  drawer.classList.add('fd-slide-leave-active');
  drawer.style.transition = 'transform var(--feedback-motion-duration) var(--feedback-motion-ease)';
  drawer.addEventListener('transitionend', function done() {
    drawer.style.display = 'none';
    drawer.style.transition = '';
    drawer.classList.remove('fd-slide-leave-to', 'fd-slide-leave-active');
    drawer.removeEventListener('transitionend', done);
  });
  delete drawer.dataset.shown;
}

function openConfig(open) {
  S.configOpen = open;
  $('.modal-overlay').style.display = open ? 'flex' : 'none';
}

function toast(msg) {
  const el = $('.global-toast');
  el.textContent = msg;
  el.classList.remove('hide');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hide'), 2200);
}

function renderAll() {
  renderSidebar();
  renderHeader();
  renderTimeline();
  renderDrawer(!!S.feedbackKey);
}

/* ---------- 初始化 ---------- */
window.addEventListener('DOMContentLoaded', () => {
  $('.td-resize').addEventListener('mousedown', startResize);
  $('.td-head').addEventListener('click', toggleTerminal);
  // 先创建 5 个进度块，再由 renderTimeline 切换 on/cur
  $('.iv-blocks').innerHTML = GUIDE.map(() => '<i></i>').join('');
  bind();
  renderAll();
});
