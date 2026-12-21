/**
 * MaiLuo v1.3.0 · 静态交互演示脚本（纯前端，零外部依赖）
 * 对照 release/v1.3.0/doc/REQUIREMENTS.md
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /* ---------------- 初始演示数据 ---------------- */
  const INITIAL_DOC_V1 = `# 订单优惠券核销与退款

## 1. 业务目标
支持用户在下单结算时使用优惠券抵扣订单金额，并在取消订单或售后退款时按规则退还优惠券。

## 2. 核心流程
- 下单锁定用户优惠券，防止并发重复核销
- 支付成功后将优惠券标记为已核销并写入订单优惠明细`;

  const INITIAL_DOC_V2 = `${INITIAL_DOC_V1}
- 整单取消或整单退款时退回原优惠券（未过期则恢复可用）

## 3. 已确认规则
- 单笔订单最多叠加使用 2 张优惠券，按金额比例分摊到商品项`;

  const INITIAL_DOC_V3 = `${INITIAL_DOC_V2}
- 优惠券核销记录保留独立流水表，表之间不建物理外键，由应用层保证一致性

## 4. 待决边界
- 部分退款场景下优惠券是否按比例折算现金或整张作废，待确认后落库`;

  const INITIAL_DISCUSSION = () => ({
    version: 3,
    confirmed: false,
    recordsOpen: false,
    editing: false,
    previewVersion: null,
    document: INITIAL_DOC_V3,
    previousDocument: INITIAL_DOC_V2,
    messages: [
      { role: 'user', text: '我要给订单系统加优惠券核销和退款退券功能，先帮我整理一份需求文档。' },
      { role: 'ai', text: '已按 vue-spring-demo 现有订单模块起草 v3 需求文档，并记录了叠加限制与零物理外键约定。\n\n在进入数据库表设计前，还需要和你确认一个关键边界：部分退款时的退券策略。' },
    ],
    decisions: [
      {
        key: 'coupon-stacking',
        question: '单笔订单是否允许叠加多张优惠券？',
        why: '决定订单与优惠券之间是 1:1 还是 1:N 关系，以及是否需要独立的核销明细表',
        answer: '允许叠加，单笔订单最多使用 2 张，按商品金额比例分摊',
        status: 'confirmed',
      },
      {
        key: 'coupon-expire-grace',
        question: '退款退回已过期的优惠券是否自动延期 3 天？',
        why: '影响领券表是否需要额外记录延期来源与原过期时间',
        answer: '暂不延期，保持原过期时间',
        status: 'deferred',
      },
      {
        key: 'partial-refund-policy',
        question: '订单发生部分退款时，已核销的优惠券如何处理？',
        why: '决定退款单表是否需要记录券分摊扣减金额及作废状态',
        answer: '',
        status: 'open',
        options: [
          { label: '仅退实付分摊金额，优惠券不退还', desc: '实现最简洁，避免拆单套利，适合首期上线', suggested: true },
          { label: '按退款商品比例生成新代金券补发', desc: '体验更好，但需新增补发券记录与风控校验', suggested: false },
        ],
      },
    ],
    history: [
      { version: 2, at: '2026-12-15 15:20', source: 'AI 更新', document: INITIAL_DOC_V2 },
      { version: 1, at: '2026-12-15 15:10', source: '初始起草', document: INITIAL_DOC_V1 },
    ],
  });

  const INITIAL_DB_V1 = {
    tables: [
      {
        id: 't_order', name: 't_order', comment: '订单主表（现有表变更）', status: 'modified',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, comment: '订单主键' },
          { name: 'order_no', type: 'VARCHAR(32)', uk: true, nullable: false, comment: '订单号' },
          { name: 'user_id', type: 'BIGINT', nullable: false, comment: '下单用户 ID' },
          { name: 'pay_amount', type: 'DECIMAL(12,2)', nullable: false, comment: '实付金额' },
          { name: 'discount_amount', type: 'DECIMAL(12,2)', nullable: false, comment: '优惠券抵扣总额' },
        ],
        indexes: [{ name: 'uk_order_no', columns: ['order_no'], unique: true }],
      },
      {
        id: 't_coupon_usage', name: 't_coupon_usage', comment: '优惠券核销流水表', status: 'new',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, comment: '核销主键' },
          { name: 'order_id', type: 'BIGINT', ref: 't_order.id', nullable: false, comment: '关联订单 ID（引用 t_order.id）' },
          { name: 'user_coupon_id', type: 'BIGINT', nullable: false, comment: '用户领券记录 ID' },
          { name: 'deduct_amount', type: 'DECIMAL(12,2)', nullable: false, comment: '本券抵扣金额' },
          { name: 'usage_status', type: 'VARCHAR(16)', nullable: false, comment: 'LOCKED / USED / RETURNED' },
        ],
        indexes: [{ name: 'idx_usage_coupon', columns: ['user_coupon_id'], unique: false }],
      },
    ],
    relations: [
      { id: 'r1', from: 't_coupon_usage', fromCol: 'order_id', to: 't_order', toCol: 'id', cardinality: 'N:1' },
    ],
  };

  const INITIAL_DB_V2 = () => ({
    tables: [
      ...clone(INITIAL_DB_V1.tables),
      {
        id: 't_order_refund', name: 't_order_refund', comment: '订单退款与退券记录表', status: 'new',
        fields: [
          { name: 'id', type: 'BIGINT', pk: true, nullable: false, comment: '退款单主键' },
          { name: 'order_id', type: 'BIGINT', ref: 't_order.id', nullable: false, comment: '关联订单 ID（引用 t_order.id）' },
          { name: 'refund_amount', type: 'DECIMAL(12,2)', nullable: false, comment: '退回实付金额' },
          { name: 'coupon_action', type: 'VARCHAR(16)', nullable: false, comment: 'RETURNED / FORFEITED' },
          { name: 'reason', type: 'VARCHAR(255)', nullable: true, comment: '' },
        ],
        indexes: [{ name: 'idx_refund_order', columns: ['order_id'], unique: false }],
      },
    ],
    relations: [
      { id: 'r1', from: 't_coupon_usage', fromCol: 'order_id', to: 't_order', toCol: 'id', cardinality: 'N:1' },
      { id: 'r2', from: 't_order_refund', fromCol: 'order_id', to: 't_order', toCol: 'id', cardinality: 'N:1' },
    ],
  });

  /* ---------------- 全局状态 ---------------- */
  const state = {
    tab: 'discuss',
    runPhase: 'idle',
    stale: false,
    discussion: INITIAL_DISCUSSION(),
    dbState: 'generated', // 'empty' | 'generated' | 'confirmed'
    dbDialect: 'mysql',
    dbDdlMode: 'full', // 'full' | 'migration'
    dbEditing: false,
    dbManual: false,
    dbLintOpen: true,
    dbHistoryOpen: false,
    dbChangeText: '',
    dbSelected: 't_coupon_usage',
    db: INITIAL_DB_V2(),
    dbHistory: [
      { version: 1, at: '15:26', source: 'AI 生成', data: clone(INITIAL_DB_V1) },
    ],
    undoStack: [],
    redoStack: [],
  };

  /* ---------------- Toast ---------------- */
  function toast(msg, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('toastStack').appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  /* ---------------- 安全 Markdown 渲染（演示版） ---------------- */
  function renderMarkdownHtml(text, prevText) {
    const prevLines = new Set((prevText || '').split('\n').map((l) => l.trim()).filter(Boolean));
    const lines = (text || '').split('\n');
    let html = '';
    let inList = false;
    const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) { closeList(); continue; }
      const changed = prevText && !prevLines.has(line) ? ' class="dc-changed"' : '';
      if (line.startsWith('# ')) { closeList(); html += `<h1${changed}>${esc(line.slice(2))}</h1>`; }
      else if (line.startsWith('## ')) { closeList(); html += `<h2${changed}>${esc(line.slice(3))}</h2>`; }
      else if (line.startsWith('- ')) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li${changed}>${esc(line.slice(2))}</li>`;
      } else { closeList(); html += `<p${changed}>${esc(line)}</p>`; }
    }
    closeList();
    return html;
  }

  /* ---------------- 8 项静态规范检查（简化版） ---------------- */
  function runLint(db, dialect) {
    const items = [];
    const tableMap = new Map(db.tables.map((t) => [t.name, t]));
    for (const t of db.tables) {
      if (!t.fields.some((f) => f.pk)) {
        items.push({ severity: 'error', rule: 'table-primary-key', tableId: t.id, message: `表 ${t.name} 缺少主键字段` });
      }
      if (!/^[a-z][a-z0-9_]*$/.test(t.name)) {
        items.push({ severity: 'warning', rule: 'naming-convention', tableId: t.id, message: `表名 ${t.name} 不符合 snake_case` });
      }
      for (const f of t.fields) {
        if (!f.comment || !f.comment.trim()) {
          items.push({ severity: 'info', rule: 'missing-comment', tableId: t.id, message: `${t.name}.${f.name} 缺少字段注释` });
        }
        if (dialect === 'postgresql' && /TINYINT|DATETIME/i.test(f.type)) {
          items.push({ severity: 'warning', rule: 'dialect-type-compat', tableId: t.id, message: `${t.name}.${f.name} 类型 ${f.type} 与 PostgreSQL 16 不兼容` });
        }
      }
    }
    for (const r of db.relations) {
      const fromT = tableMap.get(r.from);
      if (fromT) {
        const hasIdx = (fromT.indexes || []).some((ix) => ix.columns[0] === r.fromCol);
        if (!hasIdx) {
          items.push({ severity: 'warning', rule: 'missing-ref-index', tableId: fromT.id, message: `引用列 ${r.from}.${r.fromCol} 建议建立普通索引以优化关联查询` });
        }
      }
    }
    return items;
  }

  /* ---------------- DDL 生成（全量 / 增量迁移 ALTER，零物理外键） ---------------- */
  function mapType(type, dialect) {
    if (dialect === 'postgresql') {
      return type.replace(/^BIGINT$/i, 'BIGINT').replace(/^DATETIME$/i, 'TIMESTAMP');
    }
    return type;
  }
  function buildFullDdl(db, dialect) {
    const lines = [
      `-- MaiLuo v1.3.0 · 全量建表 DDL（${dialect === 'mysql' ? 'MySQL 8.0' : 'PostgreSQL 16'}）`,
      '-- 项目规范：表之间不建物理外键，关联一致性由应用层保证',
      '',
    ];
    for (const t of db.tables) {
      lines.push(`CREATE TABLE ${t.name} (`);
      const defs = t.fields.map((f) => {
        const nullPart = f.nullable ? 'NULL' : 'NOT NULL';
        const pkPart = f.pk ? ' PRIMARY KEY' : '';
        const cmt = dialect === 'mysql' && f.comment ? ` COMMENT '${f.comment}'` : '';
        return `  ${f.name} ${mapType(f.type, dialect)} ${nullPart}${pkPart}${cmt}`;
      });
      lines.push(defs.join(',\n'));
      lines.push(dialect === 'mysql' ? `) COMMENT='${t.comment}';` : ');');
      for (const ix of t.indexes || []) {
        lines.push(`CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${ix.name} ON ${t.name} (${ix.columns.join(', ')});`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }
  function buildMigrationDdl(prev, next, dialect) {
    const lines = [
      `-- MaiLuo v1.3.0 · 增量迁移脚本（${dialect === 'mysql' ? 'MySQL 8.0' : 'PostgreSQL 16'}）`,
      '-- 对比上一快照自动生成 · Flyway 命名兼容 · 零物理外键',
      '',
    ];
    const prevMap = new Map((prev?.tables || []).map((t) => [t.name, t]));
    let hasDiff = false;
    for (const t of next.tables) {
      const oldT = prevMap.get(t.name);
      if (!oldT) {
        hasDiff = true;
        lines.push(`-- 新增表：${t.name}`);
        lines.push(`CREATE TABLE ${t.name} (`);
        lines.push(t.fields.map((f) => `  ${f.name} ${mapType(f.type, dialect)} ${f.nullable ? 'NULL' : 'NOT NULL'}${f.pk ? ' PRIMARY KEY' : ''}`).join(',\n'));
        lines.push(');');
        lines.push('');
      } else {
        const oldFields = new Map(oldT.fields.map((f) => [f.name, f]));
        for (const f of t.fields) {
          if (!oldFields.has(f.name)) {
            hasDiff = true;
            lines.push(`ALTER TABLE ${t.name} ADD COLUMN ${f.name} ${mapType(f.type, dialect)} ${f.nullable ? 'NULL' : 'NOT NULL'};`);
          } else if (oldFields.get(f.name).type !== f.type || oldFields.get(f.name).comment !== f.comment) {
            hasDiff = true;
            lines.push(
              dialect === 'mysql'
                ? `ALTER TABLE ${t.name} MODIFY COLUMN ${f.name} ${mapType(f.type, dialect)} ${f.nullable ? 'NULL' : 'NOT NULL'} COMMENT '${f.comment || ''}';`
                : `ALTER TABLE ${t.name} ALTER COLUMN ${f.name} TYPE ${mapType(f.type, dialect)};`
            );
          }
        }
      }
    }
    if (!hasDiff) lines.push('-- 与上一快照相比无结构变更');
    return lines.join('\n');
  }
  function highlightSql(sql) {
    return esc(sql)
      .replace(/^(--.*)$/gm, '<span class="cm">$1</span>')
      .replace(/\b(CREATE|TABLE|ALTER|ADD|MODIFY|COLUMN|PRIMARY|KEY|NOT|NULL|UNIQUE|INDEX|ON|COMMENT|TYPE)\b/g, '<span class="kw">$1</span>')
      .replace(/\b(BIGINT|VARCHAR|DECIMAL|INT|TIMESTAMP|DATETIME)\b/g, '<span class="ty">$1</span>')
      .replace(/'([^']*)'/g, '<span class="str">\'$1\'</span>');
  }

  /* ---------------- 渲染主函数 ---------------- */
  function isDiscussionComplete() {
    const d = state.discussion;
    const openCount = d.decisions.filter((x) => x.status === 'open').length;
    return d.confirmed && !!d.document.trim() && openCount === 0 && !d.editing;
  }

  function renderStepperAndHeader() {
    const d = state.discussion;
    const openCount = d.decisions.filter((x) => x.status === 'open').length;
    const complete = isDiscussionComplete();

    $('stepDiscuss').classList.toggle('active', state.tab === 'discuss');
    $('stepDiscuss').classList.toggle('done', complete);
    $('stepDiscussNum').textContent = complete && state.tab !== 'discuss' ? '✓' : '1';
    $('stepDiscussCount').textContent = !d.document.trim()
      ? '空白'
      : (d.confirmed ? `v${d.version} · 已确认` : (openCount ? `v${d.version} · ${openCount} 待决` : `v${d.version}`));
    $('sbReqMeta').textContent = d.confirmed
      ? `文档已确认 v${d.version}`
      : (openCount ? `讨论 v${d.version} · ${openCount} 项待决定` : `讨论 v${d.version}`);

    const stepDb = $('stepDb');
    stepDb.classList.toggle('active', state.tab === 'dbDesign');
    stepDb.classList.toggle('locked', !complete);
    stepDb.classList.toggle('done', state.dbState === 'confirmed');
    stepDb.disabled = !complete;
    $('stepDbNum').textContent = state.dbState === 'confirmed' && state.tab !== 'dbDesign' ? '✓' : '2';

    $('tabDiscuss').classList.toggle('hidden', state.tab !== 'discuss');
    $('tabDb').classList.toggle('hidden', state.tab !== 'dbDesign');
  }

  function renderRunBar() {
    const bar = $('runProgressBar');
    if (state.runPhase === 'idle') { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    const map = {
      running: { label: '分析中', cls: '', tool: 'read · OrderCouponEntity.java', tok: '18.4K tok · 输出 1.9K' },
      validating: { label: '校验契约', cls: 'validating', tool: 'lintDbDesign · 8 项静态规范检查', tok: '21.0K tok · 输出 2.6K' },
      repairing: { label: '自动修正 (第 1 轮)', cls: 'repairing', tool: 'repair · 补齐引用列索引与字段注释', tok: '24.2K tok · 输出 3.1K' },
    }[state.runPhase];
    $('rpbDot').className = `rpb-dot ${map.cls}`;
    $('rpbBadge').className = `rpb-badge ${map.cls}`;
    $('rpbBadge').textContent = map.label;
    $('rpbStage').textContent = state.tab === 'discuss' ? '需求讨论' : '数据库表设计';
    $('rpbTool').textContent = map.tool;
    $('rpbTokens').textContent = map.tok;
  }

  function renderDiscuss() {
    const d = state.discussion;
    const openList = d.decisions.filter((x) => x.status === 'open');
    const q = openList[0];

    $('toggleRecordsBtn').textContent = d.recordsOpen ? '返回讨论' : `决策记录 ${d.decisions.length}`;
    $('toggleRecordsBtn').classList.toggle('active', d.recordsOpen);
    $('dcThread').classList.toggle('hidden', d.recordsOpen);
    $('dcRecords').classList.toggle('hidden', !d.recordsOpen);

    // 左栏：讨论消息 + 关键决策卡
    if (!d.messages.length && !q) {
      $('dcThread').innerHTML = `
        <div class="dc-welcome">
          <h3>从自由讨论开始</h3>
          <p>直接描述业务想法、粘贴现有资料，或让 MaiLuo 按需求名称先起草一份可迭代的 Markdown 文档。</p>
          <button type="button" class="btn-secondary" id="seedDraftBtn">✨ 按需求名称起草文档 →</button>
        </div>`;
      const seedBtn = $('seedDraftBtn');
      if (seedBtn) seedBtn.onclick = () => {
        state.discussion = INITIAL_DISCUSSION();
        $('discussStateSelect').value = 'active';
        renderAll();
        toast('已起草需求文档 v3 并提出 1 项关键决策', 'success');
      };
    } else {
      let html = d.messages.map((m) => (
        m.role === 'user'
          ? `<div class="dc-message is-user"><p>${esc(m.text)}</p></div>`
          : `<div class="dc-message is-ai"><div class="dc-author">✦ MaiLuo</div><div class="dc-ai-body">${esc(m.text)}</div></div>`
      )).join('');
      if (q) {
        const opts = (q.options || []).map((o, i) => `
          <button type="button" class="dc-option ${o.suggested ? 'recommended' : ''}" data-opt-idx="${i}">
            <span class="dc-option-label">${esc(o.label)}${o.suggested ? '<small>推荐</small>' : ''}</span>
            <span class="dc-option-desc">${esc(o.desc)}</span>
          </button>`).join('');
        html += `
          <article class="dc-decision">
            <div class="dc-row">
              <span class="dc-kicker">◆ 关键决策</span>
              ${openList.length > 1 ? `<span class="dc-muted">${openList.length} 项待决定</span>` : ''}
            </div>
            <h3>${esc(q.question)}</h3>
            <p class="dc-impact">${esc(q.why)}</p>
            ${opts}
            <div class="dc-custom">
              <input id="customDecisionInput" placeholder="也可以填写自己的方案…">
              <button type="button" class="dc-tool" id="customDecisionSubmit">提交</button>
            </div>
            <div class="dc-row dc-decide-later">
              <button type="button" class="dc-tool" id="deferDecisionBtn">暂缓决定</button>
              <button type="button" class="dc-tool" id="excludeDecisionBtn">排除本项</button>
            </div>
          </article>`;
      }
      $('dcThread').innerHTML = html;
      if (q) {
        $('dcThread').querySelectorAll('[data-opt-idx]').forEach((btn) => {
          btn.onclick = () => resolveDecision(q.key, q.options[Number(btn.dataset.optIdx)].label, 'confirmed');
        });
        $('customDecisionSubmit').onclick = () => {
          const val = $('customDecisionInput').value.trim();
          if (val) resolveDecision(q.key, val, 'confirmed');
        };
        $('deferDecisionBtn').onclick = () => resolveDecision(q.key, '', 'deferred');
        $('excludeDecisionBtn').onclick = () => resolveDecision(q.key, '', 'excluded');
      }
    }

    // 左栏：决策记录清单
    const statusLabel = { confirmed: '已确认', deferred: '已暂缓', excluded: '已排除', open: '待决定' };
    $('dcRecords').innerHTML = d.decisions.map((item) => `
      <div class="dc-record">
        <span class="dc-status is-${item.status}">${statusLabel[item.status] || item.status}</span>
        <h4>${esc(item.question)}</h4>
        <p>${esc(item.answer || item.why || '—')}</p>
      </div>`).join('');

    // 右栏：需求文档
    const snap = d.previewVersion != null ? d.history.find((h) => h.version === d.previewVersion) : null;
    const activeDoc = snap ? snap.document : d.document;
    const hasText = !!activeDoc.trim();

    $('docHeading').textContent = snap ? '历史版本' : '需求文档';
    $('docVersion').textContent = !snap && d.version ? `v${d.version}` : '';
    $('docActions').classList.toggle('hidden', d.editing || !!snap);
    $('docEditActions').classList.toggle('hidden', !d.editing);
    $('docHistoryActions').classList.toggle('hidden', !snap);
    $('docRevisionsBar').classList.toggle('hidden', !snap);
    $('docHistoryBtn').disabled = !d.history.length;

    if (snap) {
      $('docVersionSelect').innerHTML = d.history
        .map((h) => `<option value="${h.version}" ${h.version === snap.version ? 'selected' : ''}>v${h.version} · ${esc(h.source)} · ${esc(h.at)}</option>`)
        .join('');
    }

    $('docEditor').classList.toggle('hidden', !d.editing);
    $('docPaper').classList.toggle('hidden', d.editing || !hasText);
    $('docEmpty').classList.toggle('hidden', d.editing || hasText);
    if (d.editing) {
      if ($('docEditor').value !== d.document) $('docEditor').value = d.document;
    } else if (hasText) {
      $('docMarkdown').innerHTML = renderMarkdownHtml(activeDoc, snap ? '' : d.previousDocument);
    }

    // 右栏底栏
    if (snap) {
      $('docFootStatus').textContent = `当前版本 v${d.version}`;
      $('docFootActionWrap').innerHTML = `<button type="button" class="btn-secondary" id="restoreSnapBtn">还原到 v${snap.version}</button>`;
      $('restoreSnapBtn').onclick = () => {
        d.history.unshift({ version: d.version, at: '刚刚', source: '还原前快照', document: d.document });
        d.previousDocument = d.document;
        d.document = snap.document;
        d.version += 1;
        d.previewVersion = null;
        d.confirmed = false;
        state.stale = true;
        $('staleToggle').checked = true;
        renderAll();
        toast(`已还原到 v${snap.version} 并生成新版本 v${d.version}`, 'success');
      };
    } else {
      let block = '';
      if (d.editing) block = '请先保存或取消编辑';
      else if (!hasText) block = '请先起草或填写需求文档';
      else if (openList.length) block = `还有 ${openList.length} 项待决定，可先暂缓`;

      $('docFootStatus').className = d.confirmed ? 'dc-confirmed' : '';
      $('docFootStatus').textContent = block || (d.confirmed ? '✓ 需求已确认，可进入数据库表设计' : `${d.document.replace(/\s/g, '').length} 字 · 可确认`);
      $('docFootActionWrap').innerHTML = `<button type="button" class="btn-primary" id="docConfirmBtn" ${block ? 'disabled' : ''}>${d.confirmed ? '继续到表设计 →' : '确认需求并继续 →'}</button>`;
      $('docConfirmBtn').onclick = () => {
        d.confirmed = true;
        $('discussStateSelect').value = 'confirmed';
        state.tab = 'dbDesign';
        renderAll();
        toast('✓ 需求文档已确认，已解锁数据库表设计', 'success');
      };
    }
  }

  function resolveDecision(key, answer, status) {
    const d = state.discussion;
    const item = d.decisions.find((x) => x.key === key);
    if (!item) return;
    item.status = status;
    item.answer = answer || (status === 'deferred' ? '暂缓，待后续迭代确认' : '已排除');
    d.history.unshift({ version: d.version, at: '刚刚', source: '决策更新前', document: d.document });
    d.previousDocument = d.document;
    d.version += 1;
    if (status === 'confirmed') {
      d.document += `\n- 已确认决策（${item.question}）：${item.answer}`;
      d.messages.push({ role: 'user', text: `选择方案：${item.answer}` });
      d.messages.push({ role: 'ai', text: `已将决定写入需求文档 v${d.version}。当前已无待决定事项，你可以确认文档并进入「数据库表设计」。` });
    }
    state.stale = true;
    $('staleToggle').checked = true;
    renderAll();
    toast(status === 'confirmed' ? `已确认决策并更新文档至 v${d.version}` : '已更新决策状态', 'success');
  }

  /* ---------------- 渲染 Tab 2：数据库表设计 ---------------- */
  function renderDb() {
    $('staleBanner').classList.toggle('hidden', !state.stale || state.dbState === 'empty');
    $('dbEmpty').classList.toggle('hidden', state.dbState !== 'empty');
    $('dbResult').classList.toggle('hidden', state.dbState === 'empty');
    if (state.dbState === 'empty') return;

    const db = state.db;
    const confirmed = state.dbState === 'confirmed';
    const fieldTotal = db.tables.reduce((s, t) => s + t.fields.length, 0);
    $('dbGateBadge').className = `gate-badge ${confirmed ? 'confirmed' : 'pending'}`;
    $('dbGateBadge').textContent = confirmed ? '✓ 库表设计已确认' : '待确认库表设计';
    $('dbManualBadge').classList.toggle('hidden', !state.dbManual);
    $('dbGateSummary').textContent = `共 ${db.tables.length} 张表 · ${fieldTotal} 个字段 · ${db.relations.length} 条逻辑关联`;
    $('dbConfirmBtn').disabled = confirmed;
    $('dbConfirmBtn').textContent = confirmed ? '✓ 已确认' : '✓ 确认表设计';

    $('dbChangeCard').classList.toggle('hidden', !state.dbChangeText);
    $('dbChangeText').textContent = state.dbChangeText;

    $('dbDialectBadge').textContent = state.dbDialect === 'mysql' ? 'MySQL 8.0' : 'PostgreSQL 16';
    $('statTables').textContent = String(db.tables.length);
    $('statFields').textContent = String(fieldTotal);
    $('statRels').textContent = String(db.relations.length);
    $('dbUndoBtn').disabled = state.undoStack.length === 0;
    $('dbRedoBtn').disabled = state.redoStack.length === 0;
    $('dbHistoryBtn').textContent = `历史版本 (${state.dbHistory.length})`;

    // 历史快照弹层
    const pop = $('dbHistoryPopover');
    pop.classList.toggle('hidden', !state.dbHistoryOpen);
    pop.innerHTML = state.dbHistory.map((h, idx) => `
      <button type="button" class="db-history-item" data-hidx="${idx}">
        <span class="db-history-ver">v${h.version}</span>
        <span class="db-history-src">${esc(h.source)}</span>
        <span class="dc-muted">${esc(h.at)}</span>
        <span class="db-history-act">回滚</span>
      </button>`).join('');
    pop.querySelectorAll('[data-hidx]').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.hidx);
        const target = state.dbHistory[idx];
        const maxVer = Math.max(...state.dbHistory.map((x) => x.version), 1) + 1;
        state.dbHistory.unshift({ version: maxVer, at: '刚刚', source: '回滚前保留', data: clone(state.db) });
        state.db = clone(target.data);
        state.dbSelected = state.db.tables[0]?.id || '';
        state.dbHistoryOpen = false;
        state.dbState = 'generated';
        $('dbStateSelect').value = 'generated';
        renderAll();
        toast(`✓ 已非破坏性回滚至 v${target.version}`, 'success');
      };
    });

    // 8 项静态 Lint
    const lints = runLint(db, state.dbDialect);
    $('dbLintBar').classList.toggle('hidden', lints.length === 0);
    const errN = lints.filter((x) => x.severity === 'error').length;
    const warnN = lints.filter((x) => x.severity === 'warning').length;
    const infoN = lints.filter((x) => x.severity === 'info').length;
    $('dbLintPills').innerHTML = [
      errN ? `<span class="lint-pill error">${errN} 错误</span>` : '',
      warnN ? `<span class="lint-pill warning">${warnN} 警告</span>` : '',
      infoN ? `<span class="lint-pill info">${infoN} 提示</span>` : '',
    ].join('');
    $('dbLintSummary').textContent = `共 ${lints.length} 项 ${state.dbLintOpen ? '▾' : '▸'}`;
    $('dbLintList').classList.toggle('hidden', !state.dbLintOpen);
    $('dbLintList').innerHTML = lints.map((it) => `
      <li>
        <button type="button" class="db-lint-item" data-tid="${esc(it.tableId)}">
          <span class="lint-pill ${it.severity}">${{ error: '错误', warning: '警告', info: '提示' }[it.severity]}</span>
          <span class="db-lint-rule mono">${esc(it.rule)}</span>
          <span>${esc(it.message)}</span>
        </button>
      </li>`).join('');
    $('dbLintList').querySelectorAll('[data-tid]').forEach((b) => {
      b.onclick = () => { state.dbSelected = b.dataset.tid; renderDb(); toast(`已定位到表 ${b.dataset.tid}`, 'info'); };
    });

    // 表清单
    if (!db.tables.some((t) => t.id === state.dbSelected)) state.dbSelected = db.tables[0]?.id || '';
    $('dbTableList').innerHTML = db.tables.map((t) => `
      <button type="button" class="db-titem ${t.id === state.dbSelected ? 'active' : ''}" data-sel="${esc(t.id)}">
        <div class="db-titem-top">
          <span class="mono">${esc(t.name)}</span>
          <span class="t-badge ${t.status}">${{ new: '新增', modified: '变更', existing: '现有' }[t.status] || t.status}</span>
        </div>
        <span class="dc-muted">${esc(t.comment)} · ${t.fields.length} 字段</span>
      </button>`).join('');
    $('dbTableList').querySelectorAll('[data-sel]').forEach((b) => {
      b.onclick = () => { state.dbSelected = b.dataset.sel; renderDb(); };
    });

    // 原生 SVG ER 画布
    const coords = { t_order: [26, 70], t_coupon_usage: [290, 22], t_order_refund: [290, 152] };
    const edgesSvg = db.relations.map((r) => {
      const p1 = coords[r.from] || [290, 60];
      const p2 = coords[r.to] || [26, 90];
      const x1 = p1[0], y1 = p1[1] + 46, x2 = p2[0] + 204, y2 = p2[1] + 46;
      const mx = (x1 + x2) / 2;
      return `<path d="M${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" fill="none" stroke="var(--accent)" stroke-width="1.8"/>
              <text x="${mx}" y="${(y1 + y2) / 2 - 4}" text-anchor="middle" fill="var(--accent-dark)" font-size="11" font-weight="700">${esc(r.cardinality)}</text>`;
    }).join('');
    const nodesSvg = db.tables.map((t, idx) => {
      const [x, y] = coords[t.id] || [40 + idx * 240, 40];
      const h = 34 + Math.min(t.fields.length, 4) * 18;
      const rows = t.fields.slice(0, 4).map((f, fi) => `<text x="10" y="${46 + fi * 18}" class="er-sub mono">${esc(f.name)} : ${esc(f.type)}</text>`).join('');
      return `<g class="er-node ${t.id === state.dbSelected ? 'selected' : ''}" data-er="${esc(t.id)}" transform="translate(${x},${y})">
        <rect class="er-box" width="204" height="${h}" rx="9"/>
        <text x="10" y="21" font-weight="700" class="mono">${esc(t.name)}</text>
        <line x1="0" y1="29" x2="204" y2="29" stroke="var(--border-soft)"/>
        ${rows}
      </g>`;
    }).join('');
    $('dbErCanvas').innerHTML = `<svg viewBox="0 0 530 270">${edgesSvg}${nodesSvg}</svg>`;
    $('dbErCanvas').querySelectorAll('[data-er]').forEach((g) => {
      g.onclick = () => { state.dbSelected = g.dataset.er; renderDb(); };
    });

    // 表详情
    const curT = db.tables.find((t) => t.id === state.dbSelected) || db.tables[0];
    $('dbDetailTitle').textContent = curT ? `表详情 · ${curT.name}（${curT.comment}）` : '表详情';
    $('dbEditToggleBtn').textContent = state.dbEditing ? '✓ 完成编辑' : '✎ 编辑字段';
    $('dbAddFieldBtn').classList.toggle('hidden', !state.dbEditing);
    $('dbFieldRows').innerHTML = (curT?.fields || []).map((f, idx) => {
      const tags = [
        f.pk ? '<span class="f-tag pk">PK</span>' : '',
        f.ref ? '<span class="f-tag ref">REF</span>' : '',
        f.uk ? '<span class="f-tag uk">UK</span>' : '',
      ].join('') || '—';
      if (state.dbEditing) {
        return `<tr>
          <td class="mono">${esc(f.name)}</td><td>${tags}</td>
          <td><input data-fidx="${idx}" data-prop="type" value="${esc(f.type)}"></td>
          <td>${f.nullable ? 'YES' : 'NO'}</td>
          <td><input data-fidx="${idx}" data-prop="comment" value="${esc(f.comment || '')}"></td>
        </tr>`;
      }
      return `<tr><td class="mono">${esc(f.name)}</td><td>${tags}</td><td class="mono">${esc(f.type)}</td><td>${f.nullable ? 'YES' : 'NO'}</td><td>${esc(f.comment || '—')}</td></tr>`;
    }).join('');
    if (state.dbEditing && curT) {
      $('dbFieldRows').querySelectorAll('input').forEach((inp) => {
        inp.onchange = () => {
          pushUndo();
          curT.fields[Number(inp.dataset.fidx)][inp.dataset.prop] = inp.value;
          state.dbManual = true;
          renderDb();
          toast('字段已更新（可点击「↶ 撤销」回退）', 'info');
        };
      });
    }

    // DDL 预览
    $('ddlModeFull').classList.toggle('active', state.dbDdlMode === 'full');
    $('ddlModeMigration').classList.toggle('active', state.dbDdlMode === 'migration');
    const prevSnap = state.dbHistory[0]?.data || null;
    const sql = state.dbDdlMode === 'migration'
      ? buildMigrationDdl(prevSnap, db, state.dbDialect)
      : buildFullDdl(db, state.dbDialect);
    $('dbDdlTitle').textContent = state.dbDdlMode === 'migration'
      ? `增量迁移 ALTER（${state.dbDialect === 'mysql' ? 'MySQL 8.0' : 'PostgreSQL 16'} · Flyway 兼容）`
      : `全量 DDL 预览（${state.dbDialect === 'mysql' ? 'MySQL 8.0' : 'PostgreSQL 16'} · 零物理外键）`;
    $('dbDdlBody').innerHTML = highlightSql(sql);
  }

  function pushUndo() {
    state.undoStack.push(clone(state.db));
    state.redoStack = [];
  }

  function renderAll() {
    renderStepperAndHeader();
    renderRunBar();
    renderDiscuss();
    renderDb();
  }

  /* ---------------- 事件绑定 ---------------- */
  $('themeToggle').onclick = () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
  };
  $('sidebarToggle').onclick = () => $('sidebar').classList.toggle('collapsed');
  $('otherReqBtn').onclick = () => toast('演示稿聚焦「订单优惠券核销与退款」完整流程', 'info');

  $('discussStateSelect').onchange = (e) => {
    const v = e.target.value;
    if (v === 'empty') {
      state.discussion = { version: 0, confirmed: false, recordsOpen: false, editing: false, previewVersion: null, document: '', previousDocument: '', messages: [], decisions: [], history: [] };
      state.tab = 'discuss';
    } else if (v === 'active') {
      state.discussion = INITIAL_DISCUSSION();
      state.tab = 'discuss';
    } else {
      state.discussion = INITIAL_DISCUSSION();
      state.discussion.decisions.forEach((d) => { if (d.status === 'open') { d.status = 'confirmed'; d.answer = '仅退实付分摊金额，优惠券不退还'; } });
      state.discussion.confirmed = true;
    }
    renderAll();
  };
  $('runStateSelect').onchange = (e) => { state.runPhase = e.target.value; renderRunBar(); };
  $('rpbCancelBtn').onclick = () => { state.runPhase = 'idle'; $('runStateSelect').value = 'idle'; renderRunBar(); toast('已取消当前运行任务', 'warning'); };
  $('staleToggle').onchange = (e) => { state.stale = e.target.checked; renderDb(); };
  $('dbStateSelect').onchange = (e) => { state.dbState = e.target.value; renderAll(); };

  $('stepDiscuss').onclick = () => { state.tab = 'discuss'; renderAll(); };
  $('stepDb').onclick = () => {
    if (!isDiscussionComplete()) { toast('请先确认需求文档后再进入数据库表设计', 'warning'); return; }
    state.tab = 'dbDesign';
    renderAll();
  };

  // Tab 1 讨论交互
  $('toggleRecordsBtn').onclick = () => { state.discussion.recordsOpen = !state.discussion.recordsOpen; renderDiscuss(); };
  $('scenarioBtn').onclick = () => {
    $('discussInput').value = '请做一次场景推演：走一遍下单锁券、支付核销、超时取消和并发退款分支，指出遗漏。';
    $('discussInput').focus();
  };
  $('discussSendBtn').onclick = () => {
    const text = $('discussInput').value.trim();
    if (!text) return;
    const d = state.discussion;
    d.messages.push({ role: 'user', text });
    d.history.unshift({ version: d.version, at: '刚刚', source: 'AI 更新前', document: d.document });
    d.previousDocument = d.document;
    d.version += 1;
    d.document += `\n- 补充讨论要点：${text.replace(/^>\s*/gm, '').slice(0, 60)}`;
    d.messages.push({ role: 'ai', text: `已采纳你的补充并将需求文档更新至 v${d.version}，右侧绿色高亮标出了本轮新增内容。` });
    $('discussInput').value = '';
    renderAll();
  };
  $('discussInput').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('discussSendBtn').click(); } };

  // 划词浮出「讨论选文」
  document.addEventListener('selectionchange', () => {
    const reader = $('docReader');
    const btn = $('docQuoteBtn');
    const sel = window.getSelection();
    if (!reader || state.discussion.editing || state.discussion.previewVersion != null || !sel || sel.isCollapsed || !reader.contains(sel.anchorNode)) {
      btn.classList.add('hidden');
      return;
    }
    const txt = sel.toString().trim();
    if (!txt) { btn.classList.add('hidden'); return; }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    const box = reader.getBoundingClientRect();
    btn.style.top = `${Math.max(6, rect.bottom - box.top + 6)}px`;
    btn.style.left = `${Math.max(8, Math.min(box.width - 110, rect.left - box.left))}px`;
    btn.dataset.quote = txt;
    btn.classList.remove('hidden');
  });
  $('docQuoteBtn').onmousedown = (e) => e.preventDefault();
  $('docQuoteBtn').onclick = () => {
    const txt = $('docQuoteBtn').dataset.quote || '';
    if (!txt) return;
    $('discussInput').value = `> ${txt.replace(/\n/g, '\n> ')}\n\n请针对这段内容进一步细化：`;
    $('docQuoteBtn').classList.add('hidden');
    window.getSelection()?.removeAllRanges();
    $('discussInput').focus();
  };

  $('docEditBtn').onclick = $('docEmptyEditBtn').onclick = () => { state.discussion.editing = true; renderDiscuss(); $('docEditor').focus(); };
  $('docCancelEditBtn').onclick = () => { state.discussion.editing = false; renderDiscuss(); };
  $('docSaveEditBtn').onclick = () => {
    const d = state.discussion;
    d.history.unshift({ version: d.version, at: '刚刚', source: '手动编辑前', document: d.document });
    d.previousDocument = d.document;
    d.document = $('docEditor').value;
    d.version += 1;
    d.editing = false;
    state.stale = true;
    $('staleToggle').checked = true;
    renderAll();
    toast(`已保存 Markdown 文档至 v${d.version}`, 'success');
  };
  $('docCopyBtn').onclick = () => { navigator.clipboard?.writeText(state.discussion.document); toast('已复制需求文档 Markdown', 'success'); };
  $('docExportBtn').onclick = () => toast(`已导出 订单优惠券核销与退款-v${state.discussion.version}.md`, 'success');
  $('docHistoryBtn').onclick = () => { if (state.discussion.history.length) { state.discussion.previewVersion = state.discussion.history[0].version; renderDiscuss(); } };
  $('docCloseHistoryBtn').onclick = () => { state.discussion.previewVersion = null; renderDiscuss(); };
  $('docVersionSelect').onchange = (e) => { state.discussion.previewVersion = Number(e.target.value); renderDiscuss(); };

  // Tab 2 表设计交互
  $('markFreshBtn').onclick = () => { state.stale = false; $('staleToggle').checked = false; renderDb(); toast('已忽略过期提示并标记为最新', 'info'); };
  $('regenStaleBtn').onclick = $('dbRegenBtn').onclick = $('dbGenerateBtn').onclick = () => {
    state.dbState = 'generated';
    state.stale = false;
    $('staleToggle').checked = false;
    $('dbStateSelect').value = 'generated';
    state.dbChangeText = '按最新需求文档重新生成：3 张表 · 2 条逻辑关联';
    renderAll();
    toast('✓ 已按最新需求文档生成表设计', 'success');
  };
  $('dbBackBtn').onclick = $('dbEmptyBackBtn').onclick = () => { state.tab = 'discuss'; renderAll(); };
  $('dbConfirmBtn').onclick = () => { state.dbState = 'confirmed'; $('dbStateSelect').value = 'confirmed'; renderAll(); toast('✓ 数据库表设计已确认；业务流程暂未开放', 'success'); };
  $('dbChangeClose').onclick = () => { state.dbChangeText = ''; renderDb(); };
  $('dbDialectSelect').onchange = (e) => { state.dbDialect = e.target.value; renderDb(); };
  $('dbLintToggle').onclick = () => { state.dbLintOpen = !state.dbLintOpen; renderDb(); };
  $('dbHistoryBtn').onclick = () => { state.dbHistoryOpen = !state.dbHistoryOpen; renderDb(); };

  $('dbUndoBtn').onclick = () => {
    if (!state.undoStack.length) return;
    state.redoStack.push(clone(state.db));
    state.db = state.undoStack.pop();
    renderDb();
    toast('已撤销最近一次手动修改', 'info');
  };
  $('dbRedoBtn').onclick = () => {
    if (!state.redoStack.length) return;
    state.undoStack.push(clone(state.db));
    state.db = state.redoStack.pop();
    renderDb();
    toast('已重做修改', 'info');
  };
  $('dbEditToggleBtn').onclick = () => { state.dbEditing = !state.dbEditing; renderDb(); };
  $('dbAddFieldBtn').onclick = () => {
    const curT = state.db.tables.find((t) => t.id === state.dbSelected);
    if (!curT) return;
    pushUndo();
    curT.fields.push({ name: `ext_col_${curT.fields.length + 1}`, type: 'VARCHAR(64)', nullable: true, comment: '新增扩展字段' });
    state.dbManual = true;
    renderDb();
    toast(`已为 ${curT.name} 新增字段`, 'success');
  };
  $('dbAdjustBtn').onclick = () => {
    const text = $('dbAdjustInput').value.trim();
    if (!text) return;
    const target = state.db.tables.find((t) => t.id === 't_order_refund') || state.db.tables[0];
    state.dbHistory.unshift({ version: state.dbHistory.length + 1, at: '刚刚', source: 'AI 调整前', data: clone(state.db) });
    target.fields.push({ name: 'coupon_return_status', type: 'VARCHAR(16)', nullable: false, comment: '退券执行状态' });
    state.dbChangeText = `已应用指令「${text}」：${target.name} 新增 coupon_return_status 字段`;
    $('dbAdjustInput').value = '';
    renderDb();
    toast('✓ 已按自然语言指令调整表设计并保存快照', 'success');
  };

  $('ddlModeFull').onclick = () => { state.dbDdlMode = 'full'; renderDb(); };
  $('ddlModeMigration').onclick = () => { state.dbDdlMode = 'migration'; renderDb(); };
  $('ddlCopyBtn').onclick = () => toast(state.dbDdlMode === 'migration' ? '已复制增量迁移 ALTER SQL' : '已复制全量 DDL', 'success');
  $('ddlExportSqlBtn').onclick = () => {
    const name = state.dbDdlMode === 'migration' ? 'V20261215161000__coupon_refund.sql' : `coupon_refund-${state.dbDialect}.sql`;
    toast(`✓ 已导出 ${name}`, 'success');
  };
  $('ddlExportMdBtn').onclick = () => toast('✓ 已导出库表设计 Markdown 文档', 'success');
  $('ddlRepoSyncBtn').onclick = () => toast('✓ 已写入仓库 .mailuo/reqs/coupon-refund/', 'success');

  // 底部 Pi 终端抽屉
  $('terminalHead').onclick = () => {
    const open = $('terminalDrawer').classList.toggle('open');
    $('tdChevron').textContent = open ? '▾' : '▸';
  };
  $('extTermBtn').onclick = (e) => { e.stopPropagation(); toast('已在系统外部终端打开 pi --session-id req_coupon_refund_01', 'info'); };
  $('diagLogBtn').onclick = (e) => { e.stopPropagation(); toast('✓ 已导出脱敏诊断日志包（mailuo-diagnostics.jsonl）', 'success'); };

  renderAll();
})();
