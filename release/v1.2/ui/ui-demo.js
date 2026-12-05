/*
 * MaiLuo v1.2 · 第二个 Tab：数据库表设计 & 表关联 —— 交互脚本
 * 纯原生 JS，无依赖，无构建步骤。数据均为前端内置静态样例，不触碰任何真实业务逻辑。
 * 结构：上半部分为 v1.1 原样保留（主题 / Toast / 骨架屏 / 空状态 / 时间线 / AI 回复抽屉 / 画像），
 *       末尾「v1.2 新增」段为第二个 Tab 的全部交互。
 *
 * v1.2 覆盖点（与 REQUIREMENTS.md FR 对照）：
 *   FR-1 /FR-2   阶段流程条两步切换 Tab（S.tab）
 *   FR-3 /FR-4   未生成空状态、头部主按钮文案随状态切换
 *   FR-10        生成中骨架 + 阶段文案 + 终端抽屉模拟输出
 *   FR-11~FR-14  ER 画布（内联 SVG）：节点着色 / 基数标签 / 实虚线 / 选中联动 / 悬停高亮 / 只看关联 / 缩放平移 / 点击连线高亮 / 关联列表
 *   FR-15~FR-18  表清单（搜索 / 排序 / 状态 / 角标）、表详情（字段表格 / 键徽标 / 索引 / 本表关联）、统计条
 *   FR-19 /FR-20 编辑模式：行内编辑 / 增删字段 / 删除整表 / 已手动修改徽标
 *   FR-21~FR-23  调整设计（模拟 AI 仅应用本次变更）、变更摘要与角标、重新生成二次确认
 *   FR-24 /FR-25 DDL 生成（依赖排序 / 不建物理外键 / 方言）、语法着色、复制、导出 .sql / Markdown
 *   FR-26 /FR-27 门禁栏：返回讨论 / 重新生成 / 确认表设计；回退不丢产物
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

  const S = { activeId: 1, feedbackKey: null, tab: 'db' };

  /* ---------------- 主题（FR-4/FR-5） ---------------- */
  const THEME_KEY = 'mailuo.v12.theme';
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
        <span class="req-stage">${s.id === 1 ? '数据库表设计' : '需求讨论'}</span>
      </div>`).join('');
    $$('#navGroups .req-card').forEach((el) => el.addEventListener('click', () => {
      S.activeId = Number(el.dataset.id); S.feedbackKey = null; renderAll();
    }));
  }

  /* ---------------- 时间线渲染（FR-14 四态） ---------------- */
  function renderTimeline() {
    const s = active();
    $('#detailTitle').textContent = s.name;
    $('#detailPath').textContent = `D:\\Projects\\my-app · ${S.tab === 'db' ? '数据库表设计' : '需求讨论'}`;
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

  function renderAll() { renderSidebar(); renderTimeline(); renderDbAll(); }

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
    initDb();
    renderAll();
    // 首次进入 Tab 2 时按容器尺寸自适应 ER 图（FR-13 适配视图）
    requestAnimationFrame(() => { if (S.tab === 'db' && DB.contract && !DB.status.startsWith('generating')) fitEr(); });
  }

  /* ================================================================================
   * v1.2 新增：第二个 Tab「数据库表设计」& 表关联
   * ================================================================================ */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));
  const DB_STATE_LABEL = { new: '新增', existing: '现有', modified: '变更' };
  const DIALECT_LABEL = { mysql: 'MySQL 8.0', postgresql: 'PostgreSQL 16' };
  const ON_DELETE_LABEL = { restrict: '限制删除', cascade: '级联删除', set_null: '置空引用', none: '不处理' }; // 应用层删除策略（不建物理外键，无 ON DELETE 子句）
  const KIND_LABEL = { direct: '直接关联', indirect: '间接关联' };

  /* 字段构造器：nullable 缺省为 !pk（与 normalizeDbDesign 规则一致，FR-8） */
  const F = (name, type, comment, o = {}) => ({
    name, type, comment,
    nullable: o.nullable ?? !o.pk, default: o.default ?? null,
    pk: !!o.pk, autoIncrement: !!o.ai, unique: !!o.uk,
  });

  /* ---------------- 样例契约（下单叠加优惠券）：结构与 REQUIREMENTS.md 6.2 一致 ---------------- */
  const SAMPLE_CONTRACT = {
    dialect: 'mysql',
    summary: '围绕「下单叠加优惠券」新增订单用券记录表 t_order_coupon 与库存预占表，扩展优惠券模板叠加规则；订单主表增加用券张数。',
    tables: [
      { id: 't_sku', name: 't_sku', comment: '商品 SKU', purpose: '商品最小库存单元，保存编码、名称与售价', status: 'existing',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('sku_code', 'VARCHAR(32)', 'SKU 编码', { uk: 1 }), F('name', 'VARCHAR(128)', '商品名称'), F('price', 'DECIMAL(10,2)', '售价（元）'), F('status', 'TINYINT', '状态：1 上架 / 0 下架'), F('create_time', 'DATETIME', '创建时间'), F('update_time', 'DATETIME', '更新时间')],
        indexes: [{ name: 'uk_sku_code', columns: ['sku_code'], unique: true }] },
      { id: 't_coupon_template', name: 't_coupon_template', comment: '优惠券模板', purpose: '券的类型、门槛、面值与叠加规则', status: 'modified',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('name', 'VARCHAR(64)', '券名称'), F('type', 'TINYINT', '类型：1 满减 / 2 折扣'), F('threshold_amount', 'DECIMAL(10,2)', '使用门槛金额'), F('discount_value', 'DECIMAL(10,2)', '优惠值：满减为金额，折扣为折数'), F('stackable', 'TINYINT', '是否允许叠加：1 是 / 0 否'), F('stack_limit', 'TINYINT', '单笔订单最多叠加张数', { default: '1' }), F('valid_from', 'DATETIME', '生效开始时间'), F('valid_to', 'DATETIME', '生效结束时间'), F('status', 'TINYINT', '状态：1 启用 / 0 停用'), F('create_time', 'DATETIME', '创建时间'), F('update_time', 'DATETIME', '更新时间')],
        indexes: [{ name: 'idx_type_status', columns: ['type', 'status'], unique: false }] },
      { id: 't_inventory', name: 't_inventory', comment: '库存', purpose: '按 SKU 维护可用 / 预占数量，乐观锁版本号', status: 'new',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('sku_id', 'BIGINT UNSIGNED', 'SKU ID', { uk: 1, nullable: 0 }), F('available', 'INT', '可用库存', { default: '0' }), F('reserved', 'INT', '预占库存', { default: '0' }), F('version', 'INT', '乐观锁版本', { default: '0' }), F('update_time', 'DATETIME', '更新时间')],
        indexes: [{ name: 'uk_sku', columns: ['sku_id'], unique: true }] },
      { id: 't_inventory_reserve', name: 't_inventory_reserve', comment: '库存预占记录', purpose: '下单时为每个订单明细预占库存，支付成功转扣减、超时释放', status: 'new',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('order_id', 'BIGINT UNSIGNED', '订单 ID', { nullable: 0 }), F('sku_id', 'BIGINT UNSIGNED', 'SKU ID', { nullable: 0 }), F('quantity', 'INT', '预占数量'), F('status', 'TINYINT', '状态：1 预占 / 2 已扣减 / 3 已释放'), F('expire_at', 'DATETIME', '预占过期时间'), F('create_time', 'DATETIME', '创建时间')],
        indexes: [{ name: 'idx_order_status', columns: ['order_id', 'status'], unique: false }, { name: 'idx_expire', columns: ['status', 'expire_at'], unique: false }] },
      { id: 't_user_coupon', name: 't_user_coupon', comment: '用户券', purpose: '用户领取到的券实例，记录领取 / 使用状态', status: 'existing',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('user_id', 'BIGINT UNSIGNED', '用户 ID'), F('template_id', 'BIGINT UNSIGNED', '券模板 ID', { nullable: 0 }), F('status', 'TINYINT', '状态：1 未使用 / 2 已使用 / 3 已过期'), F('received_at', 'DATETIME', '领取时间'), F('used_at', 'DATETIME', '使用时间', { nullable: 1 }), F('order_id', 'BIGINT UNSIGNED', '最近一次使用的订单 ID', { nullable: 1 }), F('create_time', 'DATETIME', '创建时间'), F('update_time', 'DATETIME', '更新时间')],
        indexes: [{ name: 'idx_user_status', columns: ['user_id', 'status'], unique: false }, { name: 'idx_order', columns: ['order_id'], unique: false }] },
      { id: 't_order', name: 't_order', comment: '订单主表', purpose: '保存订单金额、优惠汇总与状态', status: 'modified',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('order_no', 'VARCHAR(32)', '订单编号', { uk: 1 }), F('user_id', 'BIGINT UNSIGNED', '用户 ID'), F('total_amount', 'DECIMAL(10,2)', '商品总额'), F('discount_amount', 'DECIMAL(10,2)', '优惠总额（多张券叠加后的合计）'), F('payable_amount', 'DECIMAL(10,2)', '应付金额'), F('coupon_count', 'TINYINT', '本单使用的优惠券张数', { default: '0' }), F('status', 'TINYINT', '状态：1 待支付 / 2 已支付 / 3 已取消 / 4 已完成'), F('remark', 'VARCHAR(255)', '备注', { nullable: 1 }), F('create_time', 'DATETIME', '创建时间'), F('update_time', 'DATETIME', '更新时间')],
        indexes: [{ name: 'uk_order_no', columns: ['order_no'], unique: true }, { name: 'idx_user_status', columns: ['user_id', 'status'], unique: false }] },
      { id: 't_order_item', name: 't_order_item', comment: '订单明细', purpose: '订单中的每个商品行', status: 'existing',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('order_id', 'BIGINT UNSIGNED', '订单 ID', { nullable: 0 }), F('sku_id', 'BIGINT UNSIGNED', 'SKU ID', { nullable: 0 }), F('quantity', 'INT', '购买数量'), F('unit_price', 'DECIMAL(10,2)', '下单时单价'), F('subtotal', 'DECIMAL(10,2)', '小计')],
        indexes: [{ name: 'idx_order', columns: ['order_id'], unique: false }] },
      { id: 't_order_coupon', name: 't_order_coupon', comment: '订单用券记录', purpose: '订单与用户券的多对多落地表，记录每张券的分摊优惠', status: 'new',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('order_id', 'BIGINT UNSIGNED', '订单 ID', { nullable: 0 }), F('user_coupon_id', 'BIGINT UNSIGNED', '用户券 ID', { nullable: 0 }), F('applied_seq', 'TINYINT', '叠加顺序（从 1 开始）'), F('discount_amount', 'DECIMAL(10,2)', '本券分摊的优惠金额'), F('create_time', 'DATETIME', '创建时间')],
        indexes: [{ name: 'uk_order_coupon', columns: ['order_id', 'user_coupon_id'], unique: true }] },
    ],
    relations: [
      { id: 'rel_inventory_sku', from: { table: 't_inventory', columns: ['sku_id'] }, to: { table: 't_sku', columns: ['id'] }, cardinality: '1:1', kind: 'direct', onDelete: 'restrict', desc: '一个 SKU 对应一行库存，随 SKU 创建' },
      { id: 'rel_reserve_sku', from: { table: 't_inventory_reserve', columns: ['sku_id'] }, to: { table: 't_sku', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '预占记录指向具体 SKU' },
      { id: 'rel_reserve_order', from: { table: 't_inventory_reserve', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'cascade', desc: '订单取消时级联删除预占记录（或改为释放状态）' },
      { id: 'rel_user_coupon_tpl', from: { table: 't_user_coupon', columns: ['template_id'] }, to: { table: 't_coupon_template', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '用户券来自某个券模板' },
      { id: 'rel_user_coupon_order', from: { table: 't_user_coupon', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'set_null', desc: '订单删除时仅清空使用记录，券本身保留' },
      { id: 'rel_order_item_order', from: { table: 't_order_item', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'cascade', desc: '订单包含多条明细' },
      { id: 'rel_order_item_sku', from: { table: 't_order_item', columns: ['sku_id'] }, to: { table: 't_sku', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '明细指向具体 SKU' },
      { id: 'rel_order_coupon_order', from: { table: 't_order_coupon', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'cascade', desc: '一个订单可叠加多张券，每张券一条用券记录' },
      { id: 'rel_order_coupon_user_coupon', from: { table: 't_order_coupon', columns: ['user_coupon_id'] }, to: { table: 't_user_coupon', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '一张用户券只能被一笔订单使用' },
      { id: 'rel_order_tpl', from: { table: 't_order', columns: [] }, to: { table: 't_coupon_template', columns: [] }, cardinality: 'N:M', kind: 'indirect', onDelete: 'none', desc: '订单与券模板经 t_order_coupon → t_user_coupon 间接关联（经中间表，无直接引用字段）' },
    ],
    openQuestions: ['叠加上限按张数还是按金额计算？', '库存预占超时时间是否需要可配置？'],
  };

  /* ER 演示布局（真实实现由 BFS 分层自动计算并可拖拽保存，FR-12） */
  const ER_POS = { t_sku: [40, 44], t_coupon_template: [40, 330], t_inventory: [320, 20], t_inventory_reserve: [320, 204], t_user_coupon: [320, 404], t_order: [600, 180], t_order_item: [880, 30], t_order_coupon: [880, 360] };
  const ER_W = 196, ER_HEAD = 26, ER_ROW = 17, ER_MAX_ROWS = 5; // 默认宽 / 表头高 / 字段行高 / 默认最多展示行数
  const ER_MIN_W = 150, ER_MAX_W = 440;                          // 节点可拖拽调整的宽度范围（FR-12 节点尺寸）
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  /* ---------------- Tab 2 状态 ---------------- */
  const DB = {
    fullscreen: false, // ⛶ 全屏查看 ER（FR-13）：活动画布切换为 #dbErSvgFs
    status: 'generated',        // empty | generating | generating-adjust | generated | confirmed
    contract: clone(SAMPLE_CONTRACT), // 当前契约（含手动修改）
    changes: null,              // 变更摘要（FR-22）
    manual: false,              // 是否存在手动修改（FR-19）
    selected: 't_order',
    filter: '', sort: 'name',
    onlyRelated: false, editing: false,
    dialect: 'mysql',           // 工具栏覆盖方言（FR-9）
    highlightedRel: null,
    zoom: 1, pan: { x: 0, y: 0 },
    pos: clone(ER_POS),
    size: {},                   // 手动调整过的节点尺寸 { tableId: { w, h } }（FR-12 拖拽放大/缩小）
    suppressClick: false,       // 拖拽手柄结束后抑制一次 click，避免误触发选中/清除高亮
    runTimer: null, runToken: 0,
  };

  /* ====================== 纯函数：契约推导（真实实现位于 src/db-design.js，NFR-5 可测试） ====================== */
  function tableOf(c, id) { return (c.tables || []).find((t) => t.id === id) || null; }
  function relationsOf(c, tableId) {
    const rs = c.relations || [];
    return { outgoing: rs.filter((r) => r.from.table === tableId), incoming: rs.filter((r) => r.to.table === tableId) };
  }
  function neighborsOf(c, tableId) {
    const set = new Set();
    (c.relations || []).forEach((r) => { if (r.from.table === tableId) set.add(r.to.table); if (r.to.table === tableId) set.add(r.from.table); });
    set.delete(tableId); return set;
  }
  /* FR-17：REF（引用字段）徽标由 relations（kind = direct）推导，不在字段上重复存储；项目规范：表之间不建物理外键 */
  function refFieldSet(c, tableId) {
    const set = new Set();
    (c.relations || []).forEach((r) => { if (r.from.table === tableId) (r.from.columns || []).forEach((col) => set.add(col)); });
    return set;
  }
  function dbStats(c) {
    const tables = c.tables || [];
    return { tables: tables.length, fields: tables.reduce((n, t) => n + t.fields.length, 0), relations: (c.relations || []).length, newTables: tables.filter((t) => t.status === 'new').length, existingTables: tables.filter((t) => t.status !== 'new').length };
  }
  /* FR-24：按引用依赖排序（被引用表先建，便于阅读；不建物理外键，顺序无强制约束）；indirect 关联不参与；环路回退原顺序 */
  function topoOrderTables(tables, relations) {
    const ids = tables.map((t) => t.id);
    const indeg = Object.fromEntries(ids.map((id) => [id, 0]));
    const children = Object.fromEntries(ids.map((id) => [id, []]));
    relations.filter((r) => r.kind === 'direct' && r.from.table !== r.to.table && ids.includes(r.from.table) && ids.includes(r.to.table)).forEach((r) => { indeg[r.from.table] += 1; children[r.to.table].push(r.from.table); });
    const queue = tables.filter((t) => indeg[t.id] === 0).map((t) => t.id);
    const out = []; const seen = new Set();
    while (queue.length) { const id = queue.shift(); if (seen.has(id)) continue; seen.add(id); out.push(id); children[id].forEach((ch) => { indeg[ch] -= 1; if (indeg[ch] === 0) queue.push(ch); }); }
    // 环路：剩余按原顺序追加
    tables.forEach((t) => { if (!seen.has(t.id)) out.push(t.id); });
    return out.map((id) => tables.find((t) => t.id === id));
  }
  const PG_TYPES = { 'BIGINT UNSIGNED': 'BIGINT', TINYINT: 'SMALLINT', DATETIME: 'TIMESTAMP', INT: 'INTEGER', TEXT: 'TEXT' };
  function buildDdl(c, dialect, tableId) {
    const ordered = tableId ? (c.tables || []).filter((t) => t.id === tableId) : topoOrderTables(c.tables || [], c.relations || []);
    const st = dbStats(c);
    const q = (id) => (dialect === 'postgresql' ? `"${id}"` : `\`${id}\``);
    const lines = [];
    lines.push('-- ============================================================');
    lines.push(`-- MaiLuo 库表设计 · 下单叠加优惠券 · ${DIALECT_LABEL[dialect] || dialect}`);
    lines.push(`-- 共 ${st.tables} 张表 / ${st.fields} 个字段 / ${st.relations} 条关联（DDL 由前端按契约生成，含手动修改）`);
    lines.push('-- 表之间不建物理外键（项目规范）：引用关系标注在字段注释中，一致性由应用层保证');
    // 引用字段映射：`表.字段` → `被引用表.字段`，用于字段注释（替代物理外键约束）
    const refMap = {};
    (c.relations || []).filter((r) => r.kind !== 'indirect').forEach((r) => (r.from.columns || []).forEach((col, i) => { refMap[`${r.from.table}.${col}`] = `${r.to.table}.${(r.to.columns || [])[i] || (r.to.columns || []).join(', ')}`; }));
    const colComment = (f, t) => { const base = String(f.comment || '').replace(/'/g, "''"); const ref = refMap[`${t.id}.${f.name}`]; return ref ? `${base}（引用 ${ref}）` : base; };
    lines.push('-- ============================================================');
    lines.push('');
    ordered.forEach((t) => {
      lines.push('-- ------------------------------------------------------------');
      lines.push(`-- ${t.comment || t.name}${t.status && t.status !== 'existing' ? `（${DB_STATE_LABEL[t.status] || ''}）` : ''}`);
      lines.push('-- ------------------------------------------------------------');
      if (dialect === 'postgresql') {
        lines.push(`CREATE TABLE ${q(t.name)} (`);
        t.fields.forEach((f, i) => {
          let type = PG_TYPES[String(f.type).toUpperCase()] || f.type;
          if (f.pk && f.autoIncrement) type = 'BIGSERIAL';
          const parts = [`  ${q(f.name)} ${type}`, f.pk ? 'PRIMARY KEY' : (f.nullable && !f.unique ? 'NULL' : 'NOT NULL')];
          if (f.default != null && f.default !== '') parts.push(`DEFAULT ${f.default}`);
          lines.push(parts.join(' ') + ',');
        });
        (t.indexes || []).forEach((ix) => { if (!ix.unique || !ix.columns.length) return; lines.push(`  CONSTRAINT ${q(ix.name)} UNIQUE (${ix.columns.map(q).join(', ')}),`); });
        // 去掉最后一行末尾逗号
        lines[lines.length - 1] = lines[lines.length - 1].replace(/,\s*$/, '');
        lines.push(');');
        lines.push(`COMMENT ON TABLE ${q(t.name)} IS '${(t.comment || '').replace(/'/g, "''")}';`);
        t.fields.forEach((f) => { const cm = colComment(f, t); if (cm) lines.push(`COMMENT ON COLUMN ${q(t.name)}.${q(f.name)} IS '${cm}';`); });
        (t.indexes || []).filter((ix) => !ix.unique && ix.columns.length).forEach((ix) => { lines.push(`CREATE INDEX ${q(ix.name)} ON ${q(t.name)} (${ix.columns.map(q).join(', ')});`); });
      } else {
        lines.push(`CREATE TABLE ${q(t.name)} (`);
        t.fields.forEach((f) => {
          const parts = [`  ${q(f.name)} ${f.type}`, (f.pk || f.unique) ? 'NOT NULL' : (f.nullable ? 'NULL' : 'NOT NULL')];
          if (f.autoIncrement) parts.push('AUTO_INCREMENT');
          if (f.default != null && f.default !== '') parts.push(`DEFAULT ${f.default}`);
          parts.push(`COMMENT '${colComment(f, t)}'`);
          lines.push(parts.join(' ') + ',');
        });
        const pks = t.fields.filter((f) => f.pk).map((f) => q(f.name));
        if (pks.length) lines.push(`  PRIMARY KEY (${pks.join(', ')}),`);
        (t.indexes || []).forEach((ix) => { if (!ix.columns.length) return; lines.push(`  ${ix.unique ? 'UNIQUE KEY' : 'KEY'} ${q(ix.name)} (${ix.columns.map(q).join(', ')}),`); });
        lines[lines.length - 1] = lines[lines.length - 1].replace(/,\s*$/, '');
        lines.push(`) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='${String(t.comment || '').replace(/'/g, "''")}';`);
      }
      lines.push('');
    });
    if ((c.openQuestions || []).length && !tableId) { lines.push('-- 待决问题（来自 AI，需在确认前澄清）：'); c.openQuestions.forEach((qst) => lines.push(`-- · ${qst}`)); lines.push(''); }
    return lines.join('\n');
  }
  /* FR-22：变更摘要 */
  function diffDbDesign(prev, next) {
    const out = { addedTables: [], removedTables: [], modifiedTables: [], addedRelations: [], removedRelations: [] };
    if (!prev || !next) return out;
    const pt = Object.fromEntries(prev.tables.map((t) => [t.id, t])); const nt = Object.fromEntries(next.tables.map((t) => [t.id, t]));
    Object.keys(nt).filter((id) => !pt[id]).forEach((id) => out.addedTables.push(id));
    Object.keys(pt).filter((id) => !nt[id]).forEach((id) => out.removedTables.push(id));
    Object.keys(nt).filter((id) => pt[id]).forEach((id) => {
      const a = pt[id], b = nt[id]; const m = { id, addedFields: [], removedFields: [], modifiedFields: [] };
      if (a.comment !== b.comment) m.comment = b.comment;
      const af = Object.fromEntries(a.fields.map((f) => [f.name, f])), bf = Object.fromEntries(b.fields.map((f) => [f.name, f]));
      Object.keys(bf).filter((n) => !af[n]).forEach((n) => m.addedFields.push(n));
      Object.keys(af).filter((n) => !bf[n]).forEach((n) => m.removedFields.push(n));
      Object.keys(bf).filter((n) => af[n]).forEach((n) => { const ch = ['type', 'nullable', 'default', 'comment'].filter((k) => String(af[n][k]) !== String(bf[n][k])); if (ch.length) m.modifiedFields.push({ name: n, changes: ch }); });
      if (m.addedFields.length || m.removedFields.length || m.modifiedFields.length || m.comment != null) out.modifiedTables.push(m);
    });
    const pr = new Set(prev.relations.map((r) => r.id)), nr = new Set(next.relations.map((r) => r.id));
    nr.forEach((id) => { if (!pr.has(id)) out.addedRelations.push(id); }); pr.forEach((id) => { if (!nr.has(id)) out.removedRelations.push(id); });
    return out;
  }
  function diffCount(d) { return d ? d.addedTables.length + d.removedTables.length + d.modifiedTables.reduce((n, m) => n + m.addedFields.length + m.removedFields.length + m.modifiedFields.length + (m.comment != null ? 1 : 0), 0) + d.addedRelations.length + d.removedRelations.length : 0; }
  /* FR-25：Markdown 设计文档 */
  function buildMarkdown(c, dialect) {
    const out = [`# 库表设计 · 下单叠加优惠券`, '', `- 方言：${DIALECT_LABEL[dialect] || dialect}`, `- 概要：${c.summary || ''}`, '', '## 表清单', '', '| 表名 | 注释 | 状态 | 字段数 |', '| --- | --- | --- | --- |'];
    c.tables.forEach((t) => out.push(`| ${t.name} | ${t.comment || ''} | ${DB_STATE_LABEL[t.status] || ''} | ${t.fields.length} |`));
    c.tables.forEach((t) => { out.push('', `## ${t.name} · ${t.comment || ''}`, '', t.purpose ? `> ${t.purpose}` : '', '', '| 字段 | 类型 | 可空 | 默认 | 键 | 注释 |', '| --- | --- | --- | --- | --- | --- |'); t.fields.forEach((f) => { const keys = [f.pk && 'PK', f.unique && 'UK', f.autoIncrement && 'AI'].filter(Boolean).join(' '); out.push(`| ${f.name} | ${f.type} | ${f.nullable ? '是' : '否'} | ${f.default ?? ''} | ${keys} | ${f.comment || ''} |`); }); if (t.indexes && t.indexes.length) { out.push('', `索引：${t.indexes.map((ix) => `${ix.name}(${ix.columns.join(', ')})${ix.unique ? ' UNIQUE' : ''}`).join('；')}`); } });
    out.push('', '## 表关联（不建物理外键，一致性由应用层保证）', '', '| 子表.字段 | 父表.字段 | 基数 | 关联方式 | 删除策略（应用层） | 说明 |', '| --- | --- | --- | --- | --- | --- |');
    c.relations.forEach((r) => out.push(`| ${r.from.columns.length ? `${r.from.table}.${r.from.columns.join(', ')}` : `${r.from.table}（无引用字段）`} | ${r.to.columns.length ? `${r.to.table}.${r.to.columns.join(', ')}` : r.to.table} | ${r.cardinality} | ${KIND_LABEL[r.kind]} | ${ON_DELETE_LABEL[r.onDelete] || '—'} | ${r.desc || ''} |`));
    if ((c.openQuestions || []).length) { out.push('', '## 待决问题', ''); c.openQuestions.forEach((q) => out.push(`- ${q}`)); }
    return out.join('\n');
  }
  /* DDL 语法着色（轻量，FR-24） */
  function highlightDdl(sql) {
    const kw = /\b(CREATE|TABLE|PRIMARY|KEY|UNIQUE|CONSTRAINT|ON|NULL|NOT|DEFAULT|AUTO_INCREMENT|COMMENT|ENGINE|CHARSET|IS|INDEX|BIGSERIAL|SERIAL)\b/g;
    const ty = /\b(BIGINT|UNSIGNED|TINYINT|SMALLINT|INT|INTEGER|DECIMAL|VARCHAR|DATETIME|TIMESTAMP|TEXT|BOOLEAN|JSON)\b/g;
    const code = (raw) => esc(raw).replace(kw, '<span class="kw">$1</span>').replace(ty, '<span class="ty">$1</span>').replace(/\b\d+\b/g, '<span class="num">$&</span>');
    return sql.split('\n').map((line) => {
      // 先按「字符串字面量 / 行注释」切分，只对代码片段做关键字高亮，避免把 &#39; 等实体里的数字误标为数字
      const parts = line.split(/('(?:[^']|'')*'|--.*$)/g).filter((p) => p !== '');
      const html = parts.map((p) => (p.startsWith("'") ? `<span class="str">${esc(p)}</span>` : p.startsWith('--') ? `<span class="cm">${esc(p)}</span>` : code(p))).join('');
      return `<span class="ddl-line">${html || ' '}</span>`;
    }).join('');
  }

  /* ====================== Tab 切换 / 流程条（FR-1 / FR-2） ====================== */
  function setTab(tab) {
    S.tab = tab === 'discuss' ? 'discuss' : 'db';
    closeFeedback();
    renderShell();
    renderDbTab();
    $('#detailPath').textContent = `D:\\Projects\\my-app · ${S.tab === 'db' ? '数据库表设计' : '需求讨论'}`;
  }
  function renderShell() {
    const onDb = S.tab === 'db';
    $('#tabDiscuss').hidden = onDb; $('#tabDb').hidden = !onDb;
    $('#digestBtn').hidden = onDb; $('#stagePrimaryBtn').hidden = !onDb;
    const hasDesign = !!DB.contract && DB.status !== 'empty';
    const sd = $('#wfStepDiscuss'), sdNum = $('.wf-num', sd);
    sd.classList.toggle('done', hasDesign);
    sdNum.textContent = hasDesign ? '✓' : '1';
    const sdb = $('#wfStepDb'), sdbNum = $('.wf-num', sdb);
    sdb.classList.toggle('active', onDb); sdb.classList.toggle('done', DB.status === 'confirmed'); sdb.classList.toggle('running', DB.status.startsWith('generating'));
    sdbNum.textContent = DB.status === 'confirmed' ? '✓' : (DB.status.startsWith('generating') ? '…' : '2');
    const btn = $('#stagePrimaryBtn');
    btn.classList.toggle('is-loading', DB.status.startsWith('generating'));
    btn.textContent = DB.status === 'empty' ? '⚙ 生成表设计' : DB.status.startsWith('generating') ? '✕ 取消执行' : '↻ 重新生成表设计';
  }

  /* ====================== Tab 2 总渲染 ====================== */
  function renderDbAll() { renderShell(); renderDbTab(); }
  function renderDbTab() {
    const generating = DB.status.startsWith('generating');
    const has = !!DB.contract && DB.status !== 'empty' && !generating;
    $('#dbEmpty').hidden = !(DB.status === 'empty' || !DB.contract);
    $('#dbSkeleton').hidden = !generating;
    $('#dbResult').hidden = !has;
    $('#dbStateSelect').value = generating ? 'generating' : (DB.status === 'empty' ? 'empty' : DB.status);
    if (DB.status === 'empty' || !DB.contract) {
      const s = active();
      $('#dbEmptyHint').hidden = !GUIDE.every((g) => !String(s.guide[g.key] || '').trim());
      return;
    }
    if (!has) return;
    renderGate(); renderChangeCard(); renderStats(); renderDbList(); renderEr();  renderDetail(); renderRelationsTable(); renderDdl();
  }
  function renderGate() {
    const confirmed = DB.status === 'confirmed'; const st = dbStats(DB.contract);
    const b = $('#dbGateBadge');
    b.className = `gate-badge ${confirmed ? 'confirmed' : 'pending'}`; b.textContent = confirmed ? '✓ 库表设计已确认' : '待确认库表设计';
    $('#dbGateSummary').textContent = `共 ${st.tables} 张表 · ${st.fields} 个字段 · ${st.relations} 条关联${DB.changes ? ` · 本次 ${diffCount(DB.changes)} 处变更` : ''}${confirmed ? '；业务流程阶段暂未开放' : '；确认后进入业务流程'}`;
    $('#dbManualBadge').hidden = !DB.manual;
    $('#dbConfirmBtn').disabled = confirmed; $('#dbConfirmBtn').textContent = confirmed ? '✓ 已确认' : '✓ 确认表设计';
  }
  function renderChangeCard() {
    const card = $('#changeCard'); const d = DB.changes;
    card.hidden = !d; if (!d) return;
    const n = diffCount(d);
    $('#changeSummary').textContent = `共 ${n} 处：新增 ${d.addedTables.length} 表 / 修改 ${d.modifiedTables.length} 表 / 删除 ${d.removedTables.length} 表，新增 ${d.addedRelations.length} 条关联`;
    const tbl = (id) => tableOf(DB.contract, id);
    const added = [...d.addedTables.map((id) => ({ t: id, f: [], kind: 'add' })), ...d.modifiedTables.filter((m) => m.addedFields.length).map((m) => ({ t: m.id, f: m.addedFields, kind: 'add' }))];
    const modified = d.modifiedTables.filter((m) => m.modifiedFields.length || m.comment != null).map((m) => ({ t: m.id, f: m.modifiedFields.map((x) => x.name + (x.changes.includes('type') ? '（类型）' : x.changes.includes('default') ? '（默认值）' : '（' + x.changes.map((c) => ({ comment: '注释', nullable: '可空' }[c] || c)).join('/') + '）')), kind: 'mod', whole: m.comment != null && !m.modifiedFields.length }));
    const removed = [...d.removedTables.map((id) => ({ t: id, f: [], kind: 'del' })), ...d.modifiedTables.filter((m) => m.removedFields.length).map((m) => ({ t: m.id, f: m.removedFields, kind: 'del' })), ...d.removedRelations.map((id) => ({ t: id, f: [], kind: 'del', rel: true }))];
    const addedRels = d.addedRelations.map((id) => ({ t: id, f: [], kind: 'add', rel: true }));
    const col = (title, items, mk) => `<div class="change-col"><h4>${title}</h4><ul>${items.length ? items.map((it) => `<li><span class="mk ${mk}">${mk === 'add' ? '+' : mk === 'mod' ? '~' : '−'}</span><span class="mono">${esc(it.rel ? it.t : tbl(it.t)?.name || it.t)}</span>${!it.rel && it.f.length ? `<span class="sub">+ ${it.f.map(esc).join('、')}</span>` : ''}${!it.rel && it.whole ? '<span class="sub">表注释</span>' : ''}${it.rel ? '<span class="sub">关联</span>' : ''}</li>`).join('') : '<li class="empty">无</li>'}</ul></div>`;
    $('#changeBody').innerHTML = col('新增', added.concat(addedRels), 'add') + col('修改', modified, 'mod') + col('删除', removed, 'del');
  }
  function renderStats() {
    const st = dbStats(DB.contract);
    $('#dbStats').innerHTML = `<span class="stat-chip"><b>${st.tables}</b>表</span><span class="stat-chip"><b>${st.fields}</b>字段</span><span class="stat-chip"><b>${st.relations}</b>关联</span><span class="stat-chip new"><b>${st.newTables}</b>新增</span><span class="stat-chip existing"><b>${st.existingTables}</b>现有 / 变更</span>`;
    $('#dbDialectBadge').textContent = DIALECT_LABEL[DB.dialect];
    $('#dbDialectSelect').value = DB.dialect;
  }
  function visibleTables() {
    const q = DB.filter.trim().toLowerCase();
    const list = DB.contract.tables.filter((t) => !q || t.name.toLowerCase().includes(q) || String(t.comment || '').toLowerCase().includes(q));
    const relCount = (id) => relationsOf(DB.contract, id); const rc = (id) => rc2(id);
    const rc2 = (id) => { const r = relCount(id); return r.outgoing.length + r.incoming.length; };
    return list.sort((a, b) => DB.sort === 'fields' ? b.fields.length - a.fields.length : DB.sort === 'relations' ? rc(b.id) - rc(a.id) : a.name.localeCompare(b.name));
  }
  function changeMark(tableId, fieldName) {
    if (!DB.changes) return '';
    const d = DB.changes;
    if (d.addedTables.includes(tableId)) return '<span class="field-mark add">+</span>';
    const m = d.modifiedTables.find((x) => x.id === tableId); if (!m) return '';
    if (fieldName) { if (m.addedFields.includes(fieldName)) return '<span class="field-mark add">+</span>'; if (m.modifiedFields.some((x) => x.name === fieldName)) return '<span class="field-mark mod">~</span>'; return ''; }
    return '<span class="field-mark mod">~</span>';
  }
  function renderDbList() {
    const list = visibleTables();
    $('#dbList').innerHTML = list.length ? list.map((t) => {
      const r = relationsOf(DB.contract, t.id);
      return `<button type="button" class="db-item ${t.id === DB.selected ? 'active' : ''}" data-id="${t.id}" role="option" aria-selected="${t.id === DB.selected}">
        <span class="db-item-top">${changeMark(t.id)}<span class="db-item-name">${esc(t.name)}</span><span class="db-status ${t.status}">${DB_STATE_LABEL[t.status]}</span></span>
        <span class="db-item-comment">${esc(t.comment || '（无注释）')}</span>
        <span class="db-item-meta"><span>${t.fields.length} 字段</span><span>·</span><span>${r.outgoing.length + r.incoming.length} 关联</span></span>
      </button>`;
    }).join('') : '<div class="db-list-empty">没有匹配的表</div>';
    $$('#dbList .db-item').forEach((el) => el.addEventListener('click', () => selectTable(el.dataset.id)));
  }
  function selectTable(id) {
    if (!tableOf(DB.contract, id)) return;
    DB.selected = id; DB.highlightedRel = null;
    renderDbList(); renderEr(); renderDetail(); renderRelationsTable(); // 不自动滚动/跳转（用户要求：点击表时页面保持原位）
  }

  /* ====================== ER 画布（FR-11 ~ FR-13） ====================== */
  // 节点展示的字段行：默认最多 ER_MAX_ROWS 行；节点被拖拽放大/缩小后，由节点高度 h 决定能容纳多少行（动态展示字段），
  // 放不下时末行折叠为「+N 个字段…」，键字段（PK / REF / UK）优先展示。
  function nodeRows(t, h) {
    const refs = refFieldSet(DB.contract, t.id);
    const keyness = (f) => (f.pk ? 0 : refs.has(f.name) ? 1 : f.unique ? 2 : 3);
    const sorted = [...t.fields].sort((a, b) => keyness(a) - keyness(b));
    let maxRows = ER_MAX_ROWS;
    if (h != null) { const fit = Math.floor((h - ER_HEAD - 6) / ER_ROW); maxRows = t.fields.length > fit ? Math.max(1, fit - 1) : fit; }
    const shown = sorted.slice(0, maxRows);
    return { shown, more: t.fields.length - shown.length, refs };
  }
  function autoHeight(t) { const { shown, more } = nodeRows(t); return ER_HEAD + shown.length * ER_ROW + (more > 0 ? 14 : 0) + 6; }
  function nodeWidth(t) { return DB.size[t.id] ? DB.size[t.id].w : ER_W; }
  function nodeHeight(t) { return DB.size[t.id] ? DB.size[t.id].h : autoHeight(t); }
  // 可拖拽范围：最小 = 表头 + 1 行字段（+折叠行）；最大 = 展示全部字段（放大到全部字段为止）
  function sizeLimits(t) { const minH = ER_HEAD + ER_ROW + 6 + (t.fields.length > 1 ? ER_ROW : 0), maxH = ER_HEAD + t.fields.length * ER_ROW + 6; return { minW: ER_MIN_W, maxW: ER_MAX_W, minH, maxH: Math.max(minH, maxH) }; }
  const tFieldCount = (t) => (t.fields ? t.fields.length : 0);
  function ensurePos(t) { if (!DB.pos[t.id]) { const ys = Object.values(DB.pos).map((p) => p[1]); DB.pos[t.id] = [880, (ys.length ? Math.max(...ys) : 0) + 200]; } return DB.pos[t.id]; }
  function renderEr() {
    const svg = erSvg(); const body = erBody();
    const W = body.clientWidth || 900, H = body.clientHeight || 540;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const defs = `<defs><marker id="erArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="er-arrow"/></marker><marker id="erArrowHi" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="er-arrow"/></marker></defs>`;
    const nodes = DB.contract.tables.map((t) => { const [x, y] = ensurePos(t); return { t, x, y, w: nodeWidth(t), h: nodeHeight(t) }; });
    const byId = Object.fromEntries(nodes.map((n) => [n.t.id, n]));
    // 边锚点：按节点四个侧边统计数量，错开排布
    const sideCount = {}; const bump = (id, side) => { const k = `${id}|${side}`; sideCount[k] = (sideCount[k] || 0) + 1; return sideCount[k] - 1; };
    const edges = DB.contract.relations.map((r) => {
      const c = byId[r.from.table], p = byId[r.to.table]; if (!c || !p) return null;
      const cx = c.x + c.w / 2, cy = c.y + c.h / 2, px = p.x + p.w / 2, py = p.y + p.h / 2;
      let sx, sy, tx, ty, c1, c2, sideC, sideP;
      const farX = Math.abs(px - cx) > (c.w + 220);
      if (r.from.table === r.to.table) { // 自关联：右侧回环
        sx = c.x + c.w; sy = c.y + c.h * .35; tx = p.x + p.w; ty = p.y + p.h * .7; c1 = [sx + 70, sy - 10]; c2 = [tx + 70, ty + 10]; sideC = sideP = 'r';
      } else if (farX) { // 跨多列：从上方绕行，避免穿过中间节点
        sideC = 't'; sideP = 't'; const i1 = bump(c.t.id, 't'), i2 = bump(p.t.id, 't');
        sx = cx + (i1 - 0) * 18; sy = c.y; tx = px + i2 * 18; ty = p.y; const top = Math.min(sy, ty) - 56; c1 = [sx, top]; c2 = [tx, top];
      } else if (px >= c.x + c.w) { sideC = 'r'; sideP = 'l'; const i1 = bump(c.t.id, 'r'), i2 = bump(p.t.id, 'l'); sx = c.x + c.w; sy = cy + (i1 - .5) * 12; tx = p.x; ty = py + (i2 - .5) * 12; const dx = (tx - sx) * .5; c1 = [sx + dx, sy]; c2 = [tx - dx, ty]; }
      else if (px + p.w <= c.x) { sideC = 'l'; sideP = 'r'; const i1 = bump(c.t.id, 'l'), i2 = bump(p.t.id, 'r'); sx = c.x; sy = cy + (i1 - .5) * 12; tx = p.x + p.w; ty = py + (i2 - .5) * 12; const dx = (tx - sx) * .5; c1 = [sx + dx, sy]; c2 = [tx - dx, ty]; }
      else if (py + p.h <= c.y || py > c.y + c.h) { const down = py > c.y + c.h; sideC = down ? 'b' : 't'; sideP = down ? 't' : 'b'; const i1 = bump(c.t.id, sideC), i2 = bump(p.t.id, sideP); sx = cx + i1 * 18; sy = down ? c.y + c.h : c.y; tx = px + i2 * 18; ty = down ? p.y : p.y + p.h; const dy = (ty - sy) * .5; c1 = [sx, sy + dy]; c2 = [tx, ty - dy]; }
      else { sideC = 'l'; sideP = 'r'; const i1 = bump(c.t.id, 'l'), i2 = bump(p.t.id, 'r'); sx = c.x; sy = cy + (i1 - .5) * 12; tx = p.x + p.w; ty = py + (i2 - .5) * 12; const dx = (tx - sx) * .5; c1 = [sx + dx, sy - 60]; c2 = [tx - dx, ty + 60]; }
      return { r, sx, sy, tx, ty, c1, c2, mx: (sx + 3 * c1[0] + 3 * c2[0] + tx) / 8, my: (sy + 3 * c1[1] + 3 * c2[1] + ty) / 8 };
    }).filter(Boolean);
    const neighbors = neighborsOf(DB.contract, DB.selected);
    const edgeSvg = edges.map((e) => {
      const touch = e.r.from.table === DB.selected || e.r.to.table === DB.selected;
      const hi = e.r.id === DB.highlightedRel || (DB.onlyRelated && touch);
      const dim = DB.onlyRelated && !touch;
      return `<g class="er-edge ${e.r.kind} ${hi ? 'hi' : ''} ${dim ? 'dim' : ''}" data-rel="${esc(e.r.id)}">
        <path d="M${e.sx} ${e.sy} C ${e.c1[0]} ${e.c1[1]}, ${e.c2[0]} ${e.c2[1]}, ${e.tx} ${e.ty}" marker-end="url(#${hi ? 'erArrowHi' : 'erArrow'})"/>
        <path d="M${e.sx} ${e.sy} C ${e.c1[0]} ${e.c1[1]}, ${e.c2[0]} ${e.c2[1]}, ${e.tx} ${e.ty}" stroke="transparent" stroke-width="14" fill="none"/>
        <g class="er-edge-label"><rect x="${e.mx - 19}" y="${e.my - 9}" width="38" height="18" rx="9"/><text x="${e.mx}" y="${e.my + 3.5}" text-anchor="middle">${esc(e.r.cardinality)}</text></g>
      </g>`;
    }).join('');
    const nodeSvg = nodes.map((n) => {
      const { shown, more, refs } = nodeRows(n.t, DB.size[n.t.id] ? n.h : null);
      const dim = DB.onlyRelated && n.t.id !== DB.selected && !neighbors.has(n.t.id);
      // 宽度 ≥ 260 时字段类型显示完整定义（含长度），否则只显示基础类型；窄节点放不下时隐藏类型，避免与字段名重叠
      const rows = shown.map((f, i) => {
        const y = ER_HEAD + i * ER_ROW + 12; const k = f.pk ? 'pk' : refs.has(f.name) ? 'ref' : f.unique ? 'uk' : '';
        const type = n.w >= 260 ? String(f.type) : String(f.type).split('(')[0];
        const fits = f.name.length * 6 + 4 + type.length * 5.7 <= n.w - 38;
        return `<text class="er-key ${k}" x="8" y="${y}">${f.pk ? 'PK' : refs.has(f.name) ? 'REF' : f.unique ? 'UK' : '·'}</text><text class="er-field" x="30" y="${y}">${esc(f.name)}</text>${fits ? `<text class="er-field-type" x="${n.w - 8}" y="${y}" text-anchor="end">${esc(type)}</text>` : ''}`;
      }).join('');
      // 窄节点标题截断（完整名称见 <title> 提示）
      const statusTxt = DB_STATE_LABEL[n.t.status] || '';
      const titleMax = Math.floor((n.w - 20 - statusTxt.length * 9.5 - 6) / 7.2);
      const title = n.t.name.length > titleMax && titleMax > 1 ? `${n.t.name.slice(0, titleMax - 1)}…` : n.t.name;
      const foot = more > 0 ? `<text class="er-field-type" x="30" y="${ER_HEAD + shown.length * ER_ROW + 12}">+${more} 个字段…</text>` : '';
      // 右下角拖拽手柄：按住拖动改变节点宽高（FR-12），字段行数随高度动态变化
      const grip = `<g class="er-resize" data-id="${esc(n.t.id)}"><title>拖拽放大 / 缩小（字段行数随高度变化）</title><rect class="er-resize-bg" x="${n.w - 19}" y="${n.h - 19}" width="18" height="18" rx="9"/><path class="er-resize-grip" d="M${n.w - 6} ${n.h - 12}L${n.w - 12} ${n.h - 6}M${n.w - 6} ${n.h - 7.5}L${n.w - 7.5} ${n.h - 6}"/></g>`;
      return `<g class="er-node ${n.t.status} ${n.t.id === DB.selected ? 'selected' : ''} ${dim ? 'dim' : ''}" data-id="${esc(n.t.id)}" transform="translate(${n.x},${n.y})">
        <rect class="er-box" x="0" y="0" width="${n.w}" height="${n.h}" rx="12"/>
        <path class="er-head" d="M0 12a12 12 0 0 1 12-12h${n.w - 24}a12 12 0 0 1 12 12v${ER_HEAD - 12}H0z"/>
        <title>${esc(n.t.name)} · ${tFieldCount(n.t)} 个字段${DB.size[n.t.id] ? ` · ${n.w}×${n.h}` : ''}</title>
        <text class="er-title" x="10" y="17">${esc(title)}</text>
        <text class="er-status" x="${n.w - 10}" y="17" text-anchor="end">${statusTxt}</text>
        <line class="er-divider" x1="0" y1="${ER_HEAD}" x2="${n.w}" y2="${ER_HEAD}"/>
        ${rows}${foot}${grip}
      </g>`;
    }).join('');
    svg.innerHTML = `${defs}<g id="erViewport" transform="translate(${DB.pan.x} ${DB.pan.y}) scale(${DB.zoom})">${edgeSvg}${nodeSvg}</g><text class="db-canvas-tip" x="12" y="${H - 12}">滚轮缩放（以鼠标位置为中心）· 拖动空白处平移 · 拖动表移动位置 · 拖拽表右下角 ⌟ 放大 / 缩小（字段行数随高度变化）· 双击表展开 / 收起 · 双击空白处适应画布</text>`;
    // 交互绑定
    $$('.er-node', svg).forEach((g) => {
      g.addEventListener('click', (ev) => { ev.stopPropagation(); if (DB.suppressClick) return; selectTable(g.dataset.id); });
      g.addEventListener('dblclick', (ev) => { // 双击：展开全部字段 / 恢复默认尺寸
        ev.stopPropagation(); const t = tableOf(DB.contract, g.dataset.id); if (!t) return;
        const lim = sizeLimits(t), cur = DB.size[t.id];
        if (cur && cur.h >= lim.maxH) delete DB.size[t.id]; else DB.size[t.id] = { w: cur ? cur.w : nodeWidth(t), h: lim.maxH };
        renderEr();
      });
      g.addEventListener('mouseenter', () => hoverEr(g.dataset.id)); g.addEventListener('mouseleave', () => hoverEr(null));
    });
    $$('.er-edge', svg).forEach((g) => g.addEventListener('click', (ev) => { ev.stopPropagation(); DB.highlightedRel = g.dataset.rel; selectRelFromGraph(g.dataset.rel); }));
    svg.onclick = () => { if (DB.suppressClick) return; DB.highlightedRel = null; renderEr(); renderRelationsTable(); };
    $$('.db-zoom-label').forEach((el) => { el.textContent = `${Math.round(DB.zoom * 100)}%`; });
    bindErPan(svg, body); // 首次渲染时绑定画布交互（主画布 / 全屏画布各自绑定一次）
  }
  function hoverEr(id) {
    const svg = erSvg(); const nb = id ? neighborsOf(DB.contract, id) : null;
    $$('.er-edge', svg).forEach((g) => { const r = DB.contract.relations.find((x) => x.id === g.dataset.rel); const touch = id && r && (r.from.table === id || r.to.table === id); g.classList.toggle('hi', !!touch || r.id === DB.highlightedRel); });
    $$('.er-node', svg).forEach((g) => { const nid = g.dataset.id; g.classList.toggle('dim', !!id && nid !== id && !nb.has(nid)); });
  }
  function selectRelFromGraph(relId) { const r = DB.contract.relations.find((x) => x.id === relId); if (r) { DB.selected = r.from.table; } renderDbList(); renderEr(); renderDetail(); renderRelationsTable(); }
  // 当前活动的 ER 画布（主画布 / 全屏画布）
  const erSvg = () => $(DB.fullscreen ? '#dbErSvgFs' : '#dbErSvg');
  const erBody = () => $(DB.fullscreen ? '#dbFsBody' : '#dbCanvasBody');
  // 全屏查看：切换活动画布后重绘并适应画布；非活动画布清空，避免重复的 #erViewport
  function setErFullscreen(on) {
    if (!!DB.fullscreen === on) return;
    DB.fullscreen = on; $('#dbFsOverlay').hidden = !on;
    (on ? $('#dbErSvg') : $('#dbErSvgFs')).innerHTML = '';
    $('#dbFullscreenBtn').classList.toggle('active', on);
    if (DB.contract && !DB.status.startsWith('generating')) { renderEr(); fitEr(); }
  }
  // ER 画布交互（主画布与全屏画布共用）：每个画布元素各绑定一次（dataset.bound），window 级监听只注册一次；拖拽状态放在模块级 DRAG
  const DRAG = { pan: null, resize: null, move: null };
  let erWindowBound = false;
  function bindErPan(svg, body) {
    if (svg.dataset.bound) return; svg.dataset.bound = '1'; body.dataset.bound = '1';
    // 节点右下角手柄：拖拽放大 / 缩小（宽度 150–440，高度 = 表头 + 展示行数，放大到全部字段为止）
    svg.addEventListener('mousedown', (ev) => {
      const h = ev.target.closest('.er-resize'); if (!h) return;
      ev.stopPropagation(); ev.preventDefault();
      const t = tableOf(DB.contract, h.dataset.id); if (!t) return;
      DRAG.resize = { id: t.id, body, sx: ev.clientX, sy: ev.clientY, w0: nodeWidth(t), h0: nodeHeight(t) };
      body.classList.add('resizing'); selectTable(t.id);
    });
    // 拖动节点（非手柄区域）移动位置：放大节点后可与相邻表错开；位移 < 3px 视为点击
    svg.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      const g = ev.target.closest('.er-node'); if (!g || ev.target.closest('.er-resize')) return;
      const [x0, y0] = ensurePos(tableOf(DB.contract, g.dataset.id) || { id: g.dataset.id });
      DRAG.move = { id: g.dataset.id, body, sx: ev.clientX, sy: ev.clientY, x0, y0, moved: false };
      if (DB.selected !== g.dataset.id) selectTable(g.dataset.id); // 按下即选中，拖动后保持选中
    });
    // 空白处拖拽平移；双击空白处适应画布；鼠标滚轮直接缩放（以鼠标位置为中心，无需按修饰键；按 delta 大小自适应步长，触控板也顺滑）
    svg.addEventListener('mousedown', (ev) => { if (ev.target.closest('.er-node, .er-edge')) return; DRAG.pan = { body, sx: ev.clientX, sy: ev.clientY, ox: DB.pan.x, oy: DB.pan.y }; body.classList.add('panning'); ev.preventDefault(); });
    svg.addEventListener('dblclick', (ev) => { if (ev.target.closest('.er-node, .er-edge')) return; fitEr(); });
    body.addEventListener('wheel', (ev) => {
      ev.preventDefault(); // 画布上的滚轮一律用于缩放，不再滚动页面
      const dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY;
      const step = clamp(Math.abs(dy) / 1000, 0.04, 0.15); // 鼠标一格（±100）≈ 10%，触控板小步增量按比例缩小（最小 4%，最大 15%）
      zoomEr(dy < 0 ? step : -step, ev.offsetX, ev.offsetY);
    }, { passive: false });
    if (erWindowBound) return; erWindowBound = true;
    window.addEventListener('mousemove', (ev) => {
      const d = DRAG.resize;
      if (d) {
        const t = tableOf(DB.contract, d.id); if (!t) { DRAG.resize = null; d.body.classList.remove('resizing'); return; }
        const lim = sizeLimits(t);
        const w = Math.round(clamp(d.w0 + (ev.clientX - d.sx) / DB.zoom, lim.minW, lim.maxW));
        const h = Math.round(clamp(d.h0 + (ev.clientY - d.sy) / DB.zoom, lim.minH, lim.maxH));
        const prev = DB.size[t.id]; if (prev && prev.w === w && prev.h === h) return;
        DB.size[t.id] = { w, h }; renderEr();
      }
      const m = DRAG.move;
      if (m) {
        const dx = (ev.clientX - m.sx) / DB.zoom, dy = (ev.clientY - m.sy) / DB.zoom;
        if (!m.moved && Math.hypot(dx, dy) < 3) return;
        if (!m.moved) { m.moved = true; m.body.classList.add('moving'); }
        DB.pos[m.id] = [Math.round(m.x0 + dx), Math.round(m.y0 + dy)]; renderEr();
      }
      const p = DRAG.pan;
      if (p) { DB.pan = { x: p.ox + (ev.clientX - p.sx), y: p.oy + (ev.clientY - p.sy) }; const vp = erSvg().querySelector('#erViewport'); if (vp) vp.setAttribute('transform', `translate(${DB.pan.x} ${DB.pan.y}) scale(${DB.zoom})`); }
    });
    window.addEventListener('mouseup', () => {
      const d = DRAG.resize; if (d) { DRAG.resize = null; d.body.classList.remove('resizing'); DB.suppressClick = true; setTimeout(() => { DB.suppressClick = false; }, 0); }
      const m = DRAG.move; if (m) { DRAG.move = null; m.body.classList.remove('moving'); if (m.moved) { DB.suppressClick = true; setTimeout(() => { DB.suppressClick = false; }, 0); } }
      const p = DRAG.pan; if (p) { DRAG.pan = null; p.body.classList.remove('panning'); }
    });
  }
  function zoomEr(delta, cx, cy) {
    const body = erBody(); const z0 = DB.zoom; const z = Math.min(2.2, Math.max(.35, +(z0 + delta).toFixed(2))); if (z === z0) return;
    cx = cx ?? body.clientWidth / 2; cy = cy ?? body.clientHeight / 2;
    DB.pan = { x: cx - ((cx - DB.pan.x) / z0) * z, y: cy - ((cy - DB.pan.y) / z0) * z }; DB.zoom = z;
    renderEr();
  }
  function fitEr() {
    const body = erBody(); const W = body.clientWidth || 900, H = body.clientHeight || 540;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    DB.contract.tables.forEach((t) => { const [x, y] = ensurePos(t); minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x + nodeWidth(t)); maxY = Math.max(maxY, y + nodeHeight(t)); });
    const z = Math.min(1.2, Math.min((W - 60) / (maxX - minX), (H - 60) / (maxY - minY)));
    DB.zoom = +z.toFixed(2); DB.pan = { x: (W - (maxX - minX) * z) / 2 - minX * z, y: (H - (maxY - minY) * z) / 2 - minY * z };
    renderEr();
  }

  /* ====================== 表详情（FR-16 / FR-19 / FR-20） ====================== */
  function renderDetail() {
    const el = $('#dbDetail'); const t = tableOf(DB.contract, DB.selected) || DB.contract.tables[0]; if (!t) { el.innerHTML = '<p class="db-empty-inline">没有表</p>'; return; }
    DB.selected = t.id; const refs = refFieldSet(DB.contract, t.id); const rel = relationsOf(DB.contract, t.id);
    const rows = t.fields.map((f, i) => {
      const keys = `${f.pk ? '<span class="badge-key pk">PK</span>' : ''}${refs.has(f.name) ? '<span class="badge-key ref" title="引用字段（逻辑关联，不建物理外键）">REF</span>' : ''}${f.unique ? '<span class="badge-key uk">UK</span>' : ''}${f.autoIncrement ? '<span class="badge-key ai">AI</span>' : ''}` || '<span class="c-muted">—</span>';
      if (DB.editing) {
        return `<tr data-f="${esc(f.name)}"><td>${changeMark(t.id, f.name)}<input class="cell mono" data-k="name" value="${esc(f.name)}" aria-label="字段名"></td><td><input class="cell mono" data-k="type" value="${esc(f.type)}" aria-label="类型"></td><td><select class="cell" data-k="nullable" aria-label="可空"><option value="1" ${f.nullable ? 'selected' : ''}>是</option><option value="0" ${!f.nullable ? 'selected' : ''}>否</option></select></td><td><input class="cell mono" data-k="default" value="${esc(f.default ?? '')}" placeholder="—" aria-label="默认值"></td><td>${keys}</td><td><input class="cell" data-k="comment" value="${esc(f.comment || '')}" aria-label="注释"></td><td class="actions-cell"><button type="button" data-del="${esc(f.name)}" title="删除字段">✕</button></td></tr>`;
      }
      return `<tr><td>${changeMark(t.id, f.name)}<span class="mono">${esc(f.name)}</span></td><td class="mono type">${esc(f.type)}</td><td>${f.nullable ? '<span class="pill-yes">是</span>' : '<span class="pill-no">否</span>'}</td><td class="mono c-muted">${esc(f.default ?? '—')}</td><td>${keys}</td><td>${esc(f.comment || '')}</td></tr>`;
    }).join('');
    const idx = (t.indexes || []).map((ix) => `<div class="db-index"><span class="idx-name">${esc(ix.name)}</span><span class="idx-cols">(${esc(ix.columns.join(', '))})</span>${ix.unique ? '<span class="badge-key uk">UNIQUE</span>' : ''}</div>`).join('') || '<p class="db-empty-inline">仅主键</p>';
    const chip = (r, dir) => { const other = dir === 'out' ? r.to.table : r.from.table; const ot = tableOf(DB.contract, other); return `<button type="button" class="db-rel-chip" data-rel="${esc(r.id)}" data-go="${esc(other)}"><span class="dir">${dir === 'out' ? '→' : '←'}</span><span class="mono">${esc(other)}</span><span class="db-muted">${dir === 'out' ? esc(r.from.columns.join(', ')) : esc(r.to.columns.join(', '))}</span><span class="card-kind ${r.kind}">${KIND_LABEL[r.kind]}</span></button>`; };
    el.innerHTML = `
      <div class="db-detail-head">
        <div class="db-detail-title">
          <div class="db-detail-name">${changeMark(t.id)}${esc(t.name)}<span class="db-status ${t.status}">${DB_STATE_LABEL[t.status]}</span><span class="db-muted">${t.fields.length} 个字段</span></div>
          ${DB.editing ? `<input class="db-detail-comment-input" id="dbTableComment" value="${esc(t.comment || '')}" placeholder="表注释" aria-label="表注释">` : `<div class="db-detail-purpose"><strong>${esc(t.comment || '（无注释）')}</strong>${t.purpose ? ` · ${esc(t.purpose)}` : ''}</div>`}
        </div>
        <div class="db-detail-actions">
          <button type="button" class="btn-ghost" id="dbCopyTableDdl">复制单表 DDL</button>
          <span class="edit-toggle"><button type="button" class="btn-ghost ${DB.editing ? 'active' : ''}" id="dbEditToggle" title="编辑模式：行内编辑 / 增删字段 / 删除整表（FR-19）；索引与关联请通过「调整设计」交给 AI（FR-20）">${DB.editing ? '✓ 完成编辑' : '✎ 编辑'}</button></span>
          ${DB.editing ? '<button type="button" class="btn-ghost btn-danger" id="dbDeleteTable">删除整表</button>' : ''}
        </div>
      </div>
      <div class="db-table-wrap"><table class="db-grid"><thead><tr><th>字段名</th><th>类型</th><th>可空</th><th>默认值</th><th>键</th><th>注释</th>${DB.editing ? '<th></th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>
      ${DB.editing ? '<div class="db-field-foot"><button type="button" class="btn-ghost btn-sm" id="dbAddField">＋ 新增字段</button><span class="db-muted">修改后 DDL 即时同步；重新生成将覆盖手动修改</span></div>' : ''}
      <div class="db-two-col">
        <div><div class="db-subhead">索引 <span class="db-muted">${(t.indexes || []).length} 个 · 主键由字段 PK 推导</span></div><div class="db-index-list">${idx}</div></div>
        <div><div class="db-subhead">本表关联 <span class="db-muted">本表引用他表 ${rel.outgoing.length} · 被他表引用 ${rel.incoming.length}</span></div><div class="db-rel-chips">${rel.outgoing.map((r) => chip(r, 'out')).join('')}${rel.incoming.map((r) => chip(r, 'in')).join('')}${!rel.outgoing.length && !rel.incoming.length ? '<p class="db-empty-inline">暂无关联</p>' : ''}</div></div>
      </div>`;
    $('#dbCopyTableDdl').addEventListener('click', () => copyText(buildDdl(DB.contract, DB.dialect, t.id), `已复制 ${t.name} 的 CREATE TABLE`));
    $('#dbEditToggle').addEventListener('click', () => { DB.editing = !DB.editing; renderDetail(); });
    if (DB.editing) {
      $('#dbTableComment').addEventListener('change', (ev) => { t.comment = ev.target.value.trim(); markManual(); renderDbList(); renderEr(); renderDdl(); });
      $('#dbAddField').addEventListener('click', () => { const nf = F('new_field', 'VARCHAR(64)', '', { nullable: 1 }); t.fields.push(nf); markManual(); renderDetail(); renderDbList(); renderEr(); renderDdl(); const inp = $(`#dbDetail input[data-k="name"][value="new_field"]`); if (inp) { inp.focus(); inp.select(); } });
      $('#dbDeleteTable').addEventListener('click', () => confirmDialog(`删除整表「${t.name}」？`, '将连带删除其全部关联（FR-19）', () => { deleteTable(t.id); }));
      $$('input.cell, select.cell', el).forEach((inp) => inp.addEventListener('change', () => { updateField(t, inp.closest('tr').dataset.f, inp.dataset.k, inp.value); }));
      $$('[data-del]', el).forEach((btn) => btn.addEventListener('click', () => removeField(t, btn.dataset.del)));
    }
    $$('.db-rel-chip', el).forEach((c) => c.addEventListener('click', () => { DB.highlightedRel = c.dataset.rel; DB.selected = c.dataset.go; renderDbList(); renderEr(); renderDetail(); renderRelationsTable(); }));
  }
  function markManual() { DB.manual = true; if (DB.status === 'confirmed') { DB.status = 'generated'; toastInfo('表设计已被手动修改，需重新确认'); } renderGate(); renderShell(); }
  function toastInfo(text) { showToast('warning', text); }
  function updateField(t, name, key, value) {
    const f = t.fields.find((x) => x.name === name); if (!f) return;
    if (key === 'name') { const nn = value.trim() || name; if (nn !== name && t.fields.some((x) => x.name === nn)) { showToast('error', `字段名 ${nn} 已存在`); renderDetail(); return; } renameFieldRefs(t, name, nn); f.name = nn; }
    else if (key === 'type') f.type = value.trim() || f.type;
    else if (key === 'nullable') f.nullable = value === '1';
    else if (key === 'default') f.default = value.trim() === '' ? null : value.trim();
    else if (key === 'comment') f.comment = value.trim();
    markManual(); renderDdl(); renderStats(); renderEr();
  }
  function renameFieldRefs(t, oldName, newName) {
    (t.indexes || []).forEach((ix) => { ix.columns = ix.columns.map((c) => (c === oldName ? newName : c)); });
    DB.contract.relations.forEach((r) => { if (r.from.table === t.id) r.from.columns = r.from.columns.map((c) => (c === oldName ? newName : c)); if (r.to.table === t.id) r.to.columns = r.to.columns.map((c) => (c === oldName ? newName : c)); });
  }
  function removeField(t, name) {
    t.fields = t.fields.filter((f) => f.name !== name);
    t.indexes = (t.indexes || []).filter((ix) => { ix.columns = ix.columns.filter((c) => c !== name); return ix.columns.length; }).map((ix) => ix);
    const before = DB.contract.relations.length;
    DB.contract.relations = DB.contract.relations.filter((r) => { if (r.from.table === t.id && r.from.table !== r.to.table) { r.from.columns = r.from.columns.filter((c) => c !== name); if (!r.from.columns.length && r.kind === 'direct') return false; } return true; });
    if (DB.contract.relations.length !== before) showToast('info', '已同步移除引用该字段的关联（FR-20）');
    markManual(); renderStats(); renderDbList(); renderEr(); renderDetail(); renderRelationsTable(); renderDdl();
  }
  function deleteTable(id) {
    DB.contract.tables = DB.contract.tables.filter((t) => t.id !== id);
    DB.contract.relations = DB.contract.relations.filter((r) => r.from.table !== id && r.to.table !== id);
    delete DB.pos[id]; DB.selected = (DB.contract.tables[0] || {}).id || null; DB.highlightedRel = null; DB.editing = false;
    markManual(); renderStats(); renderDbList(); renderEr();  renderDetail(); renderRelationsTable(); renderDdl();
    showToast('success', '已删除表及其关联');
  }

  /* ====================== 关联列表（FR-14） ====================== */
  function renderRelationsTable() {
    const rs = DB.contract.relations; const end = (e) => (e.columns && e.columns.length ? `${e.table}.${esc(e.columns.join(', '))}` : `${e.table}（无引用字段）`); $('#dbRelCount').textContent = `${rs.length} 条 · 直接 ${rs.filter((r) => r.kind === 'direct').length} / 间接 ${rs.filter((r) => r.kind === 'indirect').length} · 不建物理外键`;
    $('#dbRelTable').innerHTML = `<thead><tr><th>子表.字段</th><th></th><th>父表.字段</th><th>基数</th><th>关联方式</th><th>删除策略（应用层）</th><th>说明</th></tr></thead><tbody>${rs.map((r) => `<tr class="clickable ${r.id === DB.highlightedRel ? 'active' : ''}" data-rel="${esc(r.id)}"><td class="mono">${end(r.from)}</td><td class="c-muted">→</td><td class="mono">${end(r.to)}</td><td><span class="card-kind cardinality">${esc(r.cardinality)}</span></td><td><span class="card-kind ${r.kind}">${KIND_LABEL[r.kind]}</span></td><td class="c-muted">${ON_DELETE_LABEL[r.onDelete] || '—'}</td><td>${esc(r.desc || '—')}</td></tr>`).join('')}</tbody>`;
    $$('#dbRelTable tbody tr').forEach((tr) => tr.addEventListener('click', () => { DB.highlightedRel = tr.dataset.rel; selectRelFromGraph(tr.dataset.rel); if (!DB.fullscreen) $('#dbCanvasBody').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }));
  }

  /* ====================== DDL 面板（FR-24 / FR-25） ====================== */
  let ddlCollapsed = false;
  function renderDdl() {
    const sql = buildDdl(DB.contract, DB.dialect); const lines = sql.split('\n').length;
    $('#dbDdlBody').innerHTML = highlightDdl(sql);
    $('#dbDdlMeta').textContent = `${lines} 行 · ${DIALECT_LABEL[DB.dialect]} · 被引用表先建（便于阅读）· 不建物理外键（引用关系见字段注释）`;
    $('#dbDdlCard').classList.toggle('collapsed', ddlCollapsed);
  }
  function copyText(text, msg) {
    const done = () => showToast('success', msg || '已复制到剪贴板');
    if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done)); } else fallbackCopy(text, done);
  }
  function fallbackCopy(text, done) { const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); done(); } catch (e) { showToast('error', '复制失败，请手动选择文本'); } ta.remove(); }
  function download(name, content, type) { const blob = new Blob([content], { type }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500); }

  /* ====================== 生成 / 调整 / 确认（FR-10 / FR-21 / FR-23 / FR-26） ====================== */
  const GEN_CAPTIONS = ['正在只读扫描后端实体 / Mapper / SQL，归纳现有库表…', '正在结合需求讨论推导表结构…', '正在整理表关联、索引与待决问题…', '正在抽取 JSON 契约并归一化…'];
  const TERM_LINES = [
    '<p><span class="term-prompt">❯</span> claude code --resume 数据库表设计</p>',
    '<p class="term-dim"># 注入提示词：请执行【数据库表设计】阶段并输出 JSON 契约（只读，15 分钟超时）</p>',
    '<p>● 扫描 backend/src/main/java/**/entity（@TableName）… 发现 23 个实体</p>',
    '<p>● 读取 application.yml → spring.datasource.url: jdbc:mysql://… → 方言 mysql</p>',
    '<p>● 结合【需求目标】下单叠加优惠券 → 推导 8 张表（新增 3 / 现有 3 / 变更 2）</p>',
    '<p>● 整理关联 10 条（直接 9 / 间接 1），索引 9 个；按项目规范不建物理外键</p>',
    '<p>✓ 已从最后一条消息抽取 "tables" 代码块 → normalizeDbDesign → 写回 stages.dbDesign</p>',
  ];
  function setTerminalRunning(on, lines) {
    const dot = $('#tdStatusDot'); dot.className = `status-dot ${on ? 'running' : 'done'}`;
    $('#tdStatus').textContent = on ? '运行中' : '已连接';
    $('#tdTitle').textContent = `${active().name} · 数据库表设计`;
    $('#termBody').innerHTML = lines || `<p><span class="term-prompt">❯</span> claude code --resume 数据库表设计</p><p class="term-dim"># 原生 Claude Code 会话，提示词由 MaiLuo 注入；可随时取消（Esc）</p>`;
  }
  function startGenerate(mode) {
    // mode: 'gen'（从零生成）| 'regen' | 'adjust'
    const token = ++DB.runToken;
    const prev = DB.contract ? clone(DB.contract) : null;
    DB.status = mode === 'adjust' ? 'generating-adjust' : 'generating';
    if (mode === 'regen') { DB.manual = false; DB.changes = null; }
    if (mode === 'gen') { DB.changes = null; }
    DB.editing = false;
    renderDbTab(); renderShell();
    // 打开终端抽屉以便看到实时输出
    $('#terminalDrawer').classList.remove('collapsed'); $('#tdChevron').classList.add('open'); $('#termToggleBtn').classList.add('active');
    setTerminalRunning(true, TERM_LINES.slice(0, 2).join(''));
    const caps = mode === 'adjust' ? [`正在按指令调整设计：${DB.adjustText || ''}`, '仅在当前契约上应用本次变更，保持表 id 稳定…', '正在计算变更摘要…'] : GEN_CAPTIONS;
    let i = 0; const cap = () => { $('#dbSkeletonCaption').textContent = caps[Math.min(i, caps.length - 1)]; };
    cap();
    const step = 420;
    const tick = setInterval(() => {
      if (token !== DB.runToken) { clearInterval(tick); return; }
      i += 1; cap();
      setTerminalRunning(true, TERM_LINES.slice(0, Math.min(TERM_LINES.length, 2 + i)).join(''));
      if (i >= caps.length + 1) { clearInterval(tick); finishRun(token, mode, prev); }
    }, step);
    DB.runTimer = tick;
  }
  function finishRun(token, mode, prev) {
    if (token !== DB.runToken) return;
    if (mode === 'adjust') { const next = clone(DB.contract); applySampleAdjust(next); DB.contract = next; DB.changes = diffDbDesign(prev, next); }
    else { DB.contract = clone(SAMPLE_CONTRACT); DB.pos = clone(ER_POS); DB.size = {}; DB.contract.dialect = DB.dialect; DB.selected = 't_order'; DB.changes = prev ? diffDbDesign(prev, DB.contract) : null; }
    if (!DB.pos[DB.selected]) ensurePos(tableOf(DB.contract, DB.selected));
    DB.status = 'generated';
    setTerminalRunning(false, TERM_LINES.join(''));
    renderDbTab(); renderShell();
    fitEr();
    showToast('success', mode === 'adjust' ? `✓ 已应用本次变更（${diffCount(DB.changes)} 处），请查看变更摘要` : '✓ 数据库表设计已生成');
  }
  function cancelRun() { DB.runToken += 1; if (DB.runTimer) clearInterval(DB.runTimer); DB.status = DB.contract ? 'generated' : 'empty'; setTerminalRunning(false); renderDbTab(); renderShell(); showToast('info', '已取消执行'); }
  /* 「调整设计」演示：固定执行"给订单表增加退款状态字段并补充退款单表"，真实实现由 AI 返回完整契约 */
  function applySampleAdjust(c) {
    const order = tableOf(c, 't_order');
    if (order && !order.fields.some((f) => f.name === 'refund_status')) order.fields.push(F('refund_status', 'TINYINT', '退款状态：0 无退款 / 1 退款中 / 2 已退款 / 3 已拒绝', { default: '0' }));
    const tpl = tableOf(c, 't_coupon_template'); const sl = tpl && tpl.fields.find((f) => f.name === 'stack_limit'); if (sl) sl.default = '3';
    if (!tableOf(c, 't_refund')) {
      c.tables.push({ id: 't_refund', name: 't_refund', comment: '退款单', purpose: '记录订单的退款申请、金额与状态流转', status: 'new',
        fields: [F('id', 'BIGINT UNSIGNED', '主键', { pk: 1, ai: 1 }), F('refund_no', 'VARCHAR(32)', '退款单号', { uk: 1, nullable: 0 }), F('order_id', 'BIGINT UNSIGNED', '订单 ID', { nullable: 0 }), F('amount', 'DECIMAL(10,2)', '退款金额'), F('reason', 'VARCHAR(255)', '退款原因', { nullable: 1 }), F('status', 'TINYINT', '状态：1 申请中 / 2 已同意 / 3 已拒绝 / 4 已到账', { default: '1' }), F('create_time', 'DATETIME', '创建时间'), F('update_time', 'DATETIME', '更新时间')],
        indexes: [{ name: 'uk_refund_no', columns: ['refund_no'], unique: true }, { name: 'idx_order_status', columns: ['order_id', 'status'], unique: false }] });
      c.relations.push({ id: 'rel_refund_order', from: { table: 't_refund', columns: ['order_id'] }, to: { table: 't_order', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '一个订单可有多笔退款单（部分退款）' });
      DB.pos.t_refund = [880, 560];
    }
    c.summary = (c.summary || '') + ' 补充退款单表 t_refund，订单增加退款状态字段。';
  }
  function startAdjust() {
    const inp = $('#dbAdjustInput'); const text = inp.value.trim();
    if (!text) { showToast('warning', '请先描述要如何调整设计'); inp.focus(); return; }
    DB.adjustText = text; startGenerate('adjust');
  }
  function confirmDesign() { if (DB.status === 'confirmed') return; DB.status = 'confirmed'; DB.editing = false; renderDbTab(); renderShell(); showToast('success', '✓ 数据库表设计已确认；业务流程暂未开放'); }
  function confirmDialog(title, desc, onOk) {
    // 演示用：真实实现使用应用内确认对话框；这里用 window.confirm 保持无依赖
    if (window.confirm(`${title}\n${desc}`)) onOk();
  }
  function regenDesign() {
    const ask = DB.manual || DB.status === 'confirmed';
    const go = () => startGenerate('regen');
    if (ask) confirmDialog('重新生成表设计？', DB.manual ? '将覆盖手动修改，并回到待确认状态（FR-23）' : '将覆盖已确认的设计并回到待确认状态', go); else go();
  }

  /* ====================== 事件绑定 ====================== */
  function initDb() {
    $$('#wfStepper .wf-step').forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.tab)));
    $('#stagePrimaryBtn').addEventListener('click', () => { if (DB.status.startsWith('generating')) cancelRun(); else if (DB.status === 'empty') startGenerate('gen'); else regenDesign(); });
    $('#dbGenerateBtn').addEventListener('click', () => startGenerate('gen'));
    $('#dbBackBtn').addEventListener('click', () => setTab('discuss'));
    $('#dbBackBtn2').addEventListener('click', () => { setTab('discuss'); showToast('info', '已返回需求讨论；库表设计已保留（FR-27）'); });
    $('#dbRegenBtn').addEventListener('click', regenDesign);
    $('#dbConfirmBtn').addEventListener('click', confirmDesign);
    $('#dbStateSelect').addEventListener('change', (e) => {
      const v = e.target.value;
      if (v === 'empty') { DB.status = 'empty'; renderDbTab(); renderShell(); }
      else if (v === 'generating') startGenerate(DB.contract ? 'regen' : 'gen');
      else if (v === 'generated') { if (!DB.contract) { DB.contract = clone(SAMPLE_CONTRACT); DB.pos = clone(ER_POS); DB.size = {}; } DB.status = 'generated'; renderDbTab(); renderShell(); fitEr(); }
      else if (v === 'confirmed') { if (!DB.contract) { DB.contract = clone(SAMPLE_CONTRACT); DB.pos = clone(ER_POS); DB.size = {}; } DB.status = 'confirmed'; renderDbTab(); renderShell(); fitEr(); }
    });
    $('#dbAdjustBtn').addEventListener('click', startAdjust);
    $('#dbAdjustInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) startAdjust(); });
    $('#dbSearchInput').addEventListener('input', (e) => { DB.filter = e.target.value; renderDbList(); });
    $('#dbSortSelect').addEventListener('change', (e) => { DB.sort = e.target.value; renderDbList(); });
    // 只看关联：主画布与全屏画布两个开关互相同步
    const syncOnlyRelated = (v) => { DB.onlyRelated = v; $('#dbOnlyRelated').checked = v; $('#dbOnlyRelatedFs').checked = v; renderEr(); };
    $('#dbOnlyRelated').addEventListener('change', (e) => syncOnlyRelated(e.target.checked));
    $('#dbOnlyRelatedFs').addEventListener('change', (e) => syncOnlyRelated(e.target.checked));
    $('#dbZoomIn').addEventListener('click', () => zoomEr(.1)); $('#dbZoomOut').addEventListener('click', () => zoomEr(-.1)); $('#dbFullscreenBtn').addEventListener('click', () => setErFullscreen(true)); $('#dbFsClose').addEventListener('click', () => setErFullscreen(false)); // ⛶ 全屏查看（FR-13）
    $('#dbZoomInFs').addEventListener('click', () => zoomEr(.1)); $('#dbZoomOutFs').addEventListener('click', () => zoomEr(-.1)); $('#dbZoomFitFs').addEventListener('click', fitEr);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && DB.fullscreen) setErFullscreen(false); });
    $('#dbResetSizeBtn').addEventListener('click', () => { // 恢复默认布局：坐标回到初始排布、尺寸回到默认
      if (!Object.keys(DB.size).length && JSON.stringify(DB.pos) === JSON.stringify(ER_POS)) { showToast('info', '已是默认布局'); return; }
      DB.pos = clone(ER_POS); DB.size = {}; renderEr(); fitEr(); showToast('success', '已恢复默认布局与表尺寸');
    });
    $('#dbDialectSelect').addEventListener('change', (e) => { DB.dialect = e.target.value; if (DB.contract) DB.contract.dialect = e.target.value; renderStats(); renderDdl(); showToast('info', `DDL 已切换为 ${DIALECT_LABEL[DB.dialect]}；下一次生成 / 调整将以此为目标方言`); });
    $('#dbCopyDdlBtn').addEventListener('click', () => copyText(buildDdl(DB.contract, DB.dialect), '已复制全部 DDL'));
    $('#dbCopyDdlBtn2').addEventListener('click', (ev) => { ev.stopPropagation(); copyText(buildDdl(DB.contract, DB.dialect), '已复制全部 DDL'); });
    $('#dbExportSqlBtn').addEventListener('click', () => { download(`db-design.${DB.dialect}.sql`, buildDdl(DB.contract, DB.dialect) + '\n', 'application/sql'); showToast('success', '已导出 db-design.sql（真实实现走系统保存对话框）'); });
    $('#dbExportMdBtn').addEventListener('click', () => { download('db-design.md', buildMarkdown(DB.contract, DB.dialect), 'text/markdown'); showToast('success', '已导出 db-design.md'); });
    $('#dbDdlToggle').addEventListener('click', () => { ddlCollapsed = !ddlCollapsed; $('#dbDdlCard').classList.toggle('collapsed', ddlCollapsed); });
    $('#dbDdlToggle').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); $('#dbDdlToggle').click(); } });
    $('#changeClose').addEventListener('click', () => { DB.changes = null; renderDbTab(); });
    window.addEventListener('resize', () => { if (S.tab === 'db' && DB.contract && !DB.status.startsWith('generating')) renderEr(); });
    // 画布尺寸随卡片高度 / 表清单高度变化（ResizeObserver），viewBox 与之同步，避免下方留白或错位
    if (window.ResizeObserver) { let roPending = false; const ro = new ResizeObserver(() => { if (roPending) return; roPending = true; requestAnimationFrame(() => { roPending = false; if (S.tab === 'db' && DB.contract && !DB.status.startsWith('generating')) renderEr(); }); }); ro.observe($('#dbCanvasBody')); ro.observe($('#dbFsBody')); }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
