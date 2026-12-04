/*
 * MaiLuo v1.1 · 方案 C：卡片化圆润风 —— 交互脚本
 * 纯原生 JS，无依赖，无构建步骤。数据均为前端内置静态样例，不触碰任何真实业务逻辑（FR-17）。
 * 覆盖点：
 *   FR-4/FR-5 主题切换 + localStorage 持久化
 *   FR-7/FR-8 骨架屏演示（AI 回复等待场景搭配阶段性文案）
 *   FR-9~FR-11 四类 Toast + 堆叠 + 自动消失/手动关闭
 *   FR-12/FR-13 三种空状态插画切换
 *   FR-14 时间线四态卡片
 *   FR-15 AI 回复抽屉展开/收起 + 进度提示 + 操作即时反馈
 *   FR-16 画像提炼结果卡片弹性进场
 */
(function () {
  'use strict';
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  /* ---------------- 5 步引导问题（与 v1.0 GUIDE 结构一致） ---------------- */
  const GUIDE = [
    { key: 'goal', title: '需求目标', question: '这个需求要解决什么问题？希望达成什么效果？' },
    { key: 'flow', title: '主流程场景', question: '正常情况下，业务从头到尾怎么走？按步骤描述。' },
    { key: 'exceptions', title: '异常与边界', question: '哪些情况会失败或需要特殊处理？' },
    { key: 'data', title: '数据与接口', question: '涉及哪些核心数据/实体？对接口形态有什么预期？' },
    { key: 'nonfunc', title: '非功能约束', question: '有性能、安全、兼容性、合规等方面的要求吗？' },
  ];

  /* 四态定义（FR-14）：notstarted / filling / done / feedback（有待确认 AI 反馈） */
  const STATE_LABEL = { notstarted: '未开始', filling: '填写中', done: '已完成', feedback: '待确认反馈' };

  /* 「AI 提问」按钮的模拟反馈样例（每题不同，演示用，不触碰真实业务逻辑） */
  const AI_SAMPLE_QUESTIONS = {
    goal: ['目标用户范围是否包含历史订单？', '这个需求的优先级和上线时间预期？'],
    flow: ['主流程中是否有审批/人工介入环节？', '是否需要支持移动端操作？'],
    exceptions: ['超时后的默认处理策略是什么？', '是否需要通知相关方？'],
    data: ['这些数据是否已有现成接口，还是需要新建？', '是否涉及敏感数据，需要脱敏处理？'],
    nonfunc: ['预期并发量级是多少？', '是否有现成的安全/合规基线需要遵循？'],
  };

  /* ---------------- 需求会话样例数据 ---------------- */
  const SESSIONS = [
    {
      id: 1, name: '下单叠加优惠券', dot: 'progress',
      guide: { goal: '支持用户下单时叠加使用优惠券，并在库存不足时给出替代建议', flow: '', exceptions: '', data: '', nonfunc: '' },
      replies: { goal: { pending: ['优惠券叠加上限是多少张？', '最优组合按优惠金额还是按折扣比例计算？', '库存不足时替代建议的来源？', '是否需要记录审计日志？'], confirmed: [] } },
    },
    {
      id: 2, name: '售后退款流程', dot: '',
      guide: { goal: '支持用户在订单完成后 7 天内申请退款，审核通过后原路退回。', flow: '', exceptions: '', data: '', nonfunc: '' },
      replies: { goal: { pending: ['退款审核是人工还是自动？'], confirmed: ['部分退款是否支持？ —— 支持，按比例退回'] } },
    },
    {
      id: 3, name: '库存预占与释放', dot: 'done',
      guide: { goal: '下单时预占库存，支付超时或取消时自动释放，防止超卖。', flow: '创建订单 → 预占库存 → 支付 → 扣减；超时 → 释放。', exceptions: '并发下单、库存不足、支付回调丢失。', data: '库存表、预占记录表。', nonfunc: 'P95 < 300ms' },
      replies: {},
    },
  ];

  const S = { activeId: 1, feedbackKey: null };

  /* ---------------- 主题（FR-4/FR-5） ---------------- */
  const THEME_KEY = 'mailuo.variantc.theme';
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch (e) { /* 隐私模式等场景下静默忽略，不影响演示 */ }
  }
  function initTheme() {
    let saved = 'light';
    try { saved = localStorage.getItem(THEME_KEY) || 'light'; } catch (e) {}
    applyTheme(saved);
  }
  function bindTheme() {
    const toggle = $('#themeToggle');
    const flip = () => applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    toggle.addEventListener('click', flip);
    toggle.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
  }

  /* ---------------- Toast（FR-9/FR-10/FR-11） ---------------- */
  const TOAST_META = {
    success: { icon: '✓', label: '成功', duration: 3200 },
    error: { icon: '✕', label: '错误', duration: 4200 },
    warning: { icon: '!', label: '警告', duration: 3800 },
    info: { icon: 'i', label: '信息', duration: 3200 },
  };
  function showToast(type, text) {
    const meta = TOAST_META[type] || TOAST_META.info;
    const stack = $('#toastStack');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `<span class="toast-icon">${meta.icon}</span><span class="toast-text">${text || meta.label + '提示：这是一条示例消息，用于演示堆叠与自动消失。'}</span><button class="toast-close" aria-label="关闭">✕</button>`;
    stack.appendChild(el);
    const remove = () => { el.classList.add('leaving'); setTimeout(() => el.remove(), 220); };
    const timer = setTimeout(remove, meta.duration);
    el.querySelector('.toast-close').addEventListener('click', () => { clearTimeout(timer); remove(); });
  }
  function bindToastDemo() {
    $$('.toast-demo-group [data-toast]').forEach((btn) => {
      btn.addEventListener('click', () => showToast(btn.dataset.toast));
    });
  }

  /* ---------------- 骨架屏（FR-7/FR-8） ---------------- */
  function runSkeletonDemo() {
    const stage = $('#skeletonStage');
    const caption = $('#skeletonCaption');
    const captions = ['正在理解草稿…', '正在生成结构化回复…', '正在整理待确认项…'];
    stage.hidden = false;
    let i = 0;
    caption.textContent = captions[0];
    const tick = setInterval(() => { i++; if (i < captions.length) caption.textContent = captions[i]; }, 650);
    setTimeout(() => { clearInterval(tick); stage.hidden = true; showToast('success', '加载完成，骨架屏演示结束'); }, 650 * captions.length + 300);
  }
  function bindSkeletonDemo() { $('#skeletonDemoBtn').addEventListener('click', runSkeletonDemo); }

  /* ---------------- 空状态插画（FR-12/FR-13），圆润几何图形拼接 ---------------- */
  const EMPTY_STATES = {
    'no-project': {
      title: '未配置项目',
      desc: '点击左上角项目卡片，配置项目根路径后即可开始需求讨论。',
      shapes: [
        { bg: 'var(--accent-soft)', w: 70, h: 70, r: '50%', l: 25, t: 15 },
        { bg: 'var(--accent)', w: 26, h: 26, r: '50%', l: 70, t: 10, op: .9 },
        { bg: 'var(--bg-hover)', w: 40, h: 16, r: '10px', l: 40, t: 78 },
      ],
    },
    'no-session': {
      title: '暂无需求',
      desc: '点击右上角「+」新建需求，开始引导式需求讨论。',
      shapes: [
        { bg: 'var(--green-soft)', w: 60, h: 60, r: '20px', l: 15, t: 20 },
        { bg: 'var(--green)', w: 22, h: 22, r: '50%', l: 78, t: 18, op: .85 },
        { bg: 'var(--bg-hover)', w: 34, h: 34, r: '14px', l: 55, t: 55 },
      ],
    },
    'no-selection': {
      title: '未选择需求',
      desc: '从左侧列表选择一个需求，查看讨论详情与 AI 回复。',
      shapes: [
        { bg: 'var(--blue-soft)', w: 66, h: 50, r: '22px', l: 20, t: 25 },
        { bg: 'var(--blue)', w: 18, h: 18, r: '50%', l: 82, t: 15, op: .85 },
        { bg: 'var(--bg-hover)', w: 24, h: 24, r: '50%', l: 48, t: 62 },
      ],
    },
  };
  function renderEmptyState(key) {
    const wrap = $('#emptyStage');
    if (!key) { wrap.hidden = true; wrap.innerHTML = ''; return; }
    const cfg = EMPTY_STATES[key];
    const shapesHtml = cfg.shapes.map((s) => `<span class="shape" style="background:${s.bg};width:${s.w}px;height:${s.h}px;border-radius:${s.r};left:${s.l}px;top:${s.t}px;opacity:${s.op ?? 1}"></span>`).join('');
    wrap.innerHTML = `<div class="empty-illustration">${shapesHtml}</div><p class="empty-title">${cfg.title}</p><p class="empty-desc">${cfg.desc}</p>`;
    wrap.hidden = false;
  }
  function bindEmptyState() { $('#emptySelect').addEventListener('change', (e) => renderEmptyState(e.target.value)); }

  /* ---------------- 终端抽屉：底部常驻，展开/收起 + 拖拽调高（FR-6） ---------------- */
  function bindTerminalToggle() {
    const drawer = $('#terminalDrawer');
    const btn = $('#termToggleBtn');
    const chevron = $('#tdChevron');
    function setOpen(open) {
      drawer.classList.toggle('collapsed', !open);
      chevron.classList.toggle('open', open);
      btn.classList.toggle('active', open);
    }
    $('#tdHead').addEventListener('click', () => setOpen(drawer.classList.contains('collapsed')));
    btn.addEventListener('click', () => setOpen(drawer.classList.contains('collapsed')));
    let startY = 0, startH = 0;
    $('#tdResize').addEventListener('mousedown', (ev) => {
      if (drawer.classList.contains('collapsed')) return;
      ev.preventDefault();
      drawer.classList.add('resizing');
      startY = ev.clientY; startH = drawer.getBoundingClientRect().height;
      const move = (e) => {
        const max = Math.round(window.innerHeight * 0.7);
        const h = Math.min(max, Math.max(120, startH + (startY - e.clientY)));
        drawer.style.height = h + 'px';
      };
      const up = () => {
        drawer.classList.remove('resizing');
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    // 默认展开，便于直接看到终端面板效果
    setOpen(true);
  }

  /* ---------------- 侧边栏渲染 ---------------- */
  function active() { return SESSIONS.find((s) => s.id === S.activeId); }
  function guideState(s, key) {
    const step = GUIDE.find((g) => g.key === key);
    const val = String(s.guide[key] || '').trim();
    const r = s.replies[key];
    if (r && (r.pending || []).length) return 'feedback';
    if (val) return 'done';
    return step.key === currentStepKey(s) ? 'filling' : 'notstarted';
  }
  function currentStepKey(s) {
    const firstEmpty = GUIDE.find((g) => !String(s.guide[g.key] || '').trim());
    return firstEmpty ? firstEmpty.key : GUIDE[GUIDE.length - 1].key;
  }
  function renderSidebar() {
    $('#navGroups').innerHTML = SESSIONS.map((s) => `
      <div class="req-card ${s.id === S.activeId ? 'active' : ''}" data-id="${s.id}">
        <div class="req-card-top">
          <span class="req-dot ${s.dot}"></span>
          <span class="req-name" title="${s.name}">${s.name}</span>
        </div>
        <span class="req-stage">需求讨论</span>
      </div>`).join('');
    $$('#navGroups .req-card').forEach((el) => el.addEventListener('click', () => {
      S.activeId = Number(el.dataset.id); S.feedbackKey = null; renderAll();
    }));
  }

  /* ---------------- 时间线渲染（FR-14 四态） ---------------- */
  function renderTimeline() {
    const s = active();
    $('#detailTitle').textContent = s.name;
    const filled = GUIDE.filter((g) => String(s.guide[g.key] || '').trim()).length;
    $('#ivBarNum').textContent = `${filled} / ${GUIDE.length}`;
    const curKey = currentStepKey(s);
    $('#ivBlocks').innerHTML = GUIDE.map((g) => {
      const done = String(s.guide[g.key] || '').trim();
      return `<i class="${done ? 'on' : ''} ${g.key === curKey ? 'cur' : ''}"></i>`;
    }).join('');

    $('#ivList').innerHTML = GUIDE.map((g, i) => {
      const state = guideState(s, g.key);
      const val = String(s.guide[g.key] || '').trim();
      const reply = s.replies[g.key];
      const pendingCount = (reply && reply.pending || []).length;
      return `
      <section class="iv-card state-${state}" style="animation-delay:${Math.min(i, 6) * 50}ms" data-key="${g.key}">
        <div class="iv-card-head">
          <span class="iv-badge">${state === 'done' ? '✓' : i + 1}</span>
          <strong class="iv-title">${g.title}</strong>
          <span class="iv-state-pill ${state}">${STATE_LABEL[state]}</span>
        </div>
        <p class="iv-question">${g.question}</p>
        ${state === 'filling' || state === 'notstarted' ? `<textarea class="iv-textarea" placeholder="写下你的回答…" data-key="${g.key}">${val}</textarea>` : `<p style="font-size:12.5px;color:var(--text-secondary)">${val || '（暂无内容）'}</p>`}
        <div class="iv-card-foot">
          <button type="button" class="btn-ask-ai" data-key="${g.key}">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 2.5v2M8 11.5v2M3 8h2M11 8h2M4.6 4.6l1.4 1.4M9.9 9.9l1.4 1.4M4.6 11.4l1.4-1.4M9.9 6.1l1.4-1.4"/></svg>
            AI 提问
          </button>
          ${pendingCount ? `<span class="iv-feedback-chip" data-key="${g.key}">AI 反馈 · ${pendingCount} 条待确认</span>` : ''}
        </div>
      </section>`;
    }).join('');

    $$('#ivList .iv-textarea').forEach((ta) => ta.addEventListener('change', (e) => {
      s.guide[e.target.dataset.key] = e.target.value;
      renderTimeline();
    }));
    $$('#ivList .iv-feedback-chip').forEach((chip) => chip.addEventListener('click', (e) => {
      e.stopPropagation();
      openFeedback(chip.dataset.key);
    }));
    $$('#ivList .btn-ask-ai').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      askAI(btn.dataset.key, btn);
    }));
  }

  /* ---------------- 「AI 提问」：卡片内主动向 AI 提问入口 ---------------- */
  function askAI(key, btnEl) {
    const s = active();
    const existing = s.replies[key];
    if (existing && (existing.pending || []).length) { openFeedback(key); return; }
    const val = String(s.guide[key] || '').trim();
    if (!val) { showToast('warning', '请先填写这一步的回答，再向 AI 提问'); return; }
    btnEl.classList.add('is-loading');
    btnEl.disabled = true;
    btnEl.innerHTML = 'AI 思考中…';
    setTimeout(() => {
      s.replies[key] = { pending: AI_SAMPLE_QUESTIONS[key] || ['这里需要进一步澄清的细节点？'], confirmed: (existing && existing.confirmed) || [] };
      renderTimeline();
      showToast('info', 'AI 已给出反馈，可在抽屉中查看待确认项');
      openFeedback(key);
    }, 850);
  }

  /* ---------------- AI 回复抽屉（FR-15：弹性展开/收起 + 进度 + 即时反馈） ---------------- */
  function openFeedback(key) {
    S.feedbackKey = key;
    renderFeedback();
    $('#feedbackDrawer').classList.add('open');
    $('#feedbackDrawer').setAttribute('aria-hidden', 'false');
  }
  function closeFeedback() {
    $('#feedbackDrawer').classList.remove('open');
    $('#feedbackDrawer').setAttribute('aria-hidden', 'true');
  }
  function renderFeedback() {
    const s = active();
    const key = S.feedbackKey;
    if (!key) return;
    const step = GUIDE.find((g) => g.key === key);
    const reply = s.replies[key] || { pending: [], confirmed: [] };
    $('#fdTitle').textContent = step.title;
    const total = (reply.pending || []).length + (reply.confirmed || []).length;
    const done = (reply.confirmed || []).length;
    $('#fdProgressLabel').textContent = `已确认 ${done} / ${total || 0}`;
    $('#fdProgressFill').style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';

    const pendingHtml = (reply.pending || []).map((item, idx) => `
      <div class="fd-point" data-idx="${idx}">
        <span class="fd-point-text">${item}</span>
        <div class="fd-point-actions">
          <button type="button" data-act="autofill" data-idx="${idx}">AI 自动填充</button>
          <button type="button" data-act="ignore" data-idx="${idx}">忽略</button>
        </div>
        <input type="text" placeholder="写下你的回答，回车确认" data-idx="${idx}" />
      </div>`).join('');
    const confirmedHtml = (reply.confirmed || []).map((item) => `
      <div class="fd-point answered"><span class="fd-point-text">✓ ${item}</span></div>`).join('');
    $('#fdBody').innerHTML = `<p class="fd-understanding">已阅读你对「${step.title}」的回答，以下是待确认的细节点：</p>${pendingHtml}${confirmedHtml}` || '<p class="fd-understanding">没有待确认项。</p>';

    $$('#fdBody [data-act="autofill"]').forEach((btn) => btn.addEventListener('click', () => autoFillOne(Number(btn.dataset.idx))));
    $$('#fdBody [data-act="ignore"]').forEach((btn) => btn.addEventListener('click', () => ignoreOne(Number(btn.dataset.idx))));
    $$('#fdBody input').forEach((input) => input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && input.value.trim()) confirmOne(Number(input.dataset.idx), input.value.trim());
    }));
  }
  function autoFillOne(idx) {
    const s = active(); const reply = s.replies[S.feedbackKey]; if (!reply) return;
    const btn = $(`#fdBody [data-act="autofill"][data-idx="${idx}"]`);
    btn.classList.add('is-loading'); btn.textContent = '填充中…';
    setTimeout(() => {
      const input = $(`#fdBody input[data-idx="${idx}"]`);
      if (input) input.value = '（AI 建议）按业务优先级给出的默认答案，可编辑后回车确认';
      btn.classList.remove('is-loading'); btn.classList.add('is-success'); btn.textContent = '已填充';
      setTimeout(() => { btn.classList.remove('is-success'); btn.textContent = 'AI 自动填充'; }, 1200);
    }, 900);
  }
  function ignoreOne(idx) {
    const s = active(); const reply = s.replies[S.feedbackKey]; if (!reply) return;
    reply.pending.splice(idx, 1);
    renderFeedback(); renderTimeline();
    showToast('info', '已忽略该待确认项');
  }
  function confirmOne(idx, text) {
    const s = active(); const reply = s.replies[S.feedbackKey]; if (!reply) return;
    reply.confirmed = reply.confirmed || [];
    reply.confirmed.push(text);
    reply.pending.splice(idx, 1);
    renderFeedback(); renderTimeline();
    showToast('success', '已确认该回答');
  }
  function bindFeedbackFoot() {
    $('#fdClose').addEventListener('click', closeFeedback);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#feedbackDrawer').classList.contains('open')) closeFeedback(); });
    $('#fdAiAll').addEventListener('click', () => {
      const s = active(); const reply = s.replies[S.feedbackKey]; if (!reply || !(reply.pending || []).length) return;
      const btn = $('#fdAiAll'); btn.disabled = true; btn.textContent = '正在批量填充…';
      showToast('info', '正在让 AI 一次回答全部待确认项…');
      setTimeout(() => {
        // 只把 AI 建议填入右侧输入框，不自动追加/确认——由用户查看后自行编辑并逐条确认
        reply.pending.forEach((q, idx) => {
          const input = $(`#fdBody input[data-idx="${idx}"]`);
          if (input) input.value = `（AI 建议）针对「${q}」的默认答案，可编辑后回车确认`;
        });
        btn.disabled = false; btn.textContent = '一键 AI 自动填充';
        showToast('success', 'AI 已填入全部待确认项的建议回答，请查看后逐条确认');
      }, 1200);
    });
    $('#fdApplyAll').addEventListener('click', () => {
      const pairs = $$('#fdBody input').map((i) => ({ idx: Number(i.dataset.idx), val: i.value.trim() })).filter((p) => p.val);
      if (!pairs.length) { showToast('warning', '请先在问题下写好回答'); return; }
      // 从大到小确认，避免 splice 导致后续下标错位
      pairs.sort((a, b) => b.idx - a.idx).forEach((p) => confirmOne(p.idx, p.val));
    });
  }

  /* ---------------- 画像提炼结果卡片（FR-16 弹性进场） ---------------- */
  function runDigest() {
    const s = active();
    const card = $('#profileCard');
    const grid = $('#profileGrid');
    showToast('info', '正在让 AI 回顾全部讨论并提炼画像…');
    card.hidden = true; card.classList.remove('in');
    setTimeout(() => {
      grid.innerHTML = [
        ['目标', s.guide.goal || '（暂无）'],
        ['主流程', s.guide.flow || '（暂无）'],
        ['异常与边界', s.guide.exceptions || '（暂无）'],
        ['数据与接口', s.guide.data || '（暂无）'],
        ['非功能约束', s.guide.nonfunc || '（暂无）'],
      ].map(([k, v]) => `<div class="profile-item"><dt>${k}</dt><dd>${v}</dd></div>`).join('');
      card.hidden = false;
      void card.offsetWidth; // 强制回流，确保重新触发入场动画
      card.classList.add('in');
      showToast('success', '画像提炼完成');
    }, 1100);
  }
  function bindDigest() { $('#digestBtn').addEventListener('click', runDigest); }

  function bindNewReq() {
    $('#newReqBtn').addEventListener('click', () => {
      const id = Date.now();
      SESSIONS.push({ id, name: '新需求', dot: '', guide: { goal: '', flow: '', exceptions: '', data: '', nonfunc: '' }, replies: {} });
      S.activeId = id; S.feedbackKey = null; closeFeedback();
      renderAll();
      showToast('success', '已创建需求「新需求」');
    });
  }

  function renderAll() { renderSidebar(); renderTimeline(); }

  function init() {
    initTheme();
    bindTheme();
    bindToastDemo();
    bindSkeletonDemo();
    bindEmptyState();
    bindTerminalToggle();
    bindNewReq();
    bindFeedbackFoot();
    bindDigest();
    renderAll();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
