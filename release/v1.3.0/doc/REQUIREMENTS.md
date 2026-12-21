# MaiLuo（脉络）需求文档 · v1.3.0

> 版本：v1.3.0（`package.json`: `1.3.0`）｜ 状态：已实现待归档 ｜ 范围：需求讨论重做为「自由讨论 + 版本化 Markdown 文档」双栏工作台；数据库表设计增强（8 项静态 Linter、撤销/重做、历史快照回滚、增量迁移 ALTER DDL 与 Flyway 命名、上游变更过期提醒）；底层升级为 Pi CLI + 本地 v2 SQLite/JSON-RPC/SSE Daemon + 实时运行进度条
>
> 配套静态设计稿：`release/v1.3.0/ui/ui-demo.html`（+ `ui-demo.css` / `ui-demo.js`，纯前端，可直接双击在浏览器打开）
>
> 历史版本规格与演示稿：`release/v1.0/`、`release/v1.1/`、`release/v1.2/`

## 1. 背景与问题

v1.2 完成了第二个开放阶段「数据库表设计（`dbDesign`）」并将需求讨论收敛为四步需求草稿，但在真实需求梳理与工程落地过程中，暴露出四类核心痛点：

1. **需求讨论形式偏僵化**：固定四步表单（需求目标 / 主流程场景 / 异常与边界 / 非功能约束）适合结构化填表，但真实需求往往从一段口语描述、现有文档片段或一轮自由探讨开始；用户需要一边和 AI 讨论关键取舍、一边看到一份完整连贯且可直接编辑、追溯版本的需求文档。
2. **数据库表设计缺少工程护栏与迭代安全网**：v1.2 仅提供全量 `CREATE TABLE` DDL 与单次变更摘要，缺少自动规范检查（如零物理外键、主键缺失、悬空索引/关联、引用列缺索引）、手动微调的撤销/重做、历史版本非破坏性回滚、面向已有库表的增量 `ALTER TABLE` 迁移脚本，以及需求文档改动后的「产物过期」提示。
3. **运行过程可观测性与多任务并发不足**：长耗时分析缺少结构化的阶段状态与工具调用进度反馈，难以判断当前处于分析、契约校验还是自动修正阶段；Electron 渲染进程也需要更严格的沙箱隔离、CSP 与诊断日志能力。
4. **CLI 与持久化架构升级需求**：从旧 CLI 切换至本机 **Pi CLI（`@earendil-works/pi-coding-agent`）**，并引入独立的本地 v2 Daemon（`node:sqlite` WAL + JSON-RPC 2.0 / SSE + 只读工具白名单 + Layer-3 契约校验/修复循环），为后续阶段与自动化评测打下稳定底座。

v1.3.0 在保持开放阶段聚焦 **`ENABLED_STAGES = ['discuss', 'dbDesign']`** 的前提下，完成上述产品交互升级与底层工程底座重构。

## 2. 目标与非目标

### 2.1 目标（v1.3.0 开放范围）

1. **需求讨论双栏工作台（`discuss` 重构）**：
   - 左栏为「自由讨论」：支持自然语言对话、从需求名称一键起草、场景推演、单张聚焦的「关键决策卡」（推荐项 / 备选项 / 自填方案 / 暂缓决定 / 排除本项）以及可切换的「决策记录」清单。
   - 右栏为「需求文档」：实时渲染安全 Markdown 文档（附相对上一版的变更块高亮）、支持划词浮出「讨论选文」引用到左栏、直接进入 Markdown 编辑（`Ctrl/Cmd+S` 保存）、历史版本下拉只读预览与非破坏性还原、复制与导出 `.md`。
   - **确认门禁**：文档非空、无待决定项、无未完成轮次且无未保存编辑时，可点击「确认需求并继续」解锁数据库表设计。
2. **旧版数据平滑迁移**：
   - 首次载入旧版 v1.2 会话时，自动将 `guide` / `draft` / `profile` / `notes` / `decisions` / `objections` 迁入新 `discussion` 文档与决策记录；原字段保留兼容，已完成的旧四步会话继续保有表设计访问权限。
3. **数据库表设计（`dbDesign`）工程化升级**：
   - **8 项静态规范检查（Lint）**：可折叠诊断条，按错误 / 警告 / 提示分级，点击诊断项定位并选中对应表；同时作为 Daemon Layer-3 修复门禁。
   - **撤销 / 重做与历史快照回滚**：手动编辑接入命令栈（`↶ 撤销` / `↷ 重做`）；工具栏新增「历史版本」弹层，支持非破坏性回滚（回滚前先保留当前快照）。
   - **全量 DDL / 增量迁移 ALTER 双模式**：DDL 面板支持切换「全量 DDL」与「增量迁移 ALTER」，增量模式对比上一快照或既有表结构生成 `CREATE TABLE` / `ALTER TABLE` / 索引语句，并支持 Flyway 标准命名（`VYYYYMMDDHHMMSS__<slug>.sql`）导出，以及一键「写入仓库 `.mailuo`」。
   - **上游变更过期提醒（Artifact DAG）**：需求文档哈希变化后，表设计页顶部显示过期横幅，支持「忽略并标记最新」或「按变更重新生成」。
4. **实时运行进度条（`RunProgressBar`）**：
   - 当需求处于活跃流式运行态时，在工作区顶部展示状态机徽标（排队中 / 分析中 / 校验契约 / 自动修正 第 N 轮 / 取消中）、最新工具调用摘要、其他后台运行需求计数、Token 用量与一键取消按钮。
5. **Pi CLI、终端抽屉与 Electron 安全加固**：
   - 终端抽屉接入 Pi 原生会话，保留上下文用量条与拖拽调高，新增「外部终端」一键打开当前会话与「诊断日志」脱敏导出按钮。
   - 渲染进程启用 `sandbox: true`、生产严格 CSP、单实例锁与 7 天按天轮转脱敏日志。
6. **v2 本地守护进程与质量体系**：
   - 独立 `daemon/` 使用 `node:sqlite` WAL 持久化（7 张表，首次自动迁移 v1.2 JSON 并备份至 `backup-v1/`）；宿主环境不支持 `node:sqlite` 或启动失败时透明退回进程内内存引擎。
   - 统一零外部依赖 SVG 图画布（`UnifiedGraphCanvas.vue` + `graph-layout.js`），内置面向 `vue-spring-demo` 的离线黄金评测集（`evals/`）。

### 2.2 非目标（本版本不涉及）

- 不在 UI 中重新开放 `bizFlow` / `apiFlow` / `tasks` / `implement`（引擎与契约层保留，UI 仍保持 `ENABLED_STAGES = ['discuss', 'dbDesign']`）。
- 不建立物理外键：继续严格执行零物理外键规范，所有关联均为逻辑关联。
- 不直接连接用户数据库执行 DDL，不自动修改用户项目业务源码；`.mailuo/` 仅在用户显式点击「写入仓库 `.mailuo`」时写入。
- 不导入旧版 Claude Code 终端会话历史到 Pi（仅保留需求会话 ID 与 MaiLuo 已保存的文档、决策和阶段产物）。

## 3. 目标用户

- **全栈 / 后端开发者与技术负责人**：需要把模糊的业务想法快速收敛成可评审的需求文档与规范库表设计（含增量迁移脚本），并希望整个过程可编辑、可回滚、可追溯。
- **团队协作者**：需要将需求文档（`.md`）、库表设计文档与 Flyway 迁移脚本导出或同步到仓库 `.mailuo/reqs/` 中进行代码评审与归档。

## 4. 范围内功能需求（Functional Requirements）

### 4.1 需求讨论工作台（`discuss`）

- FR-1：**双栏工作台布局**：`DiscussWorkbench.vue` 采用左 2 : 右 3 比例双栏（窄屏下自动堆叠为上下两栏），左栏为「自由讨论」，右栏为「需求文档」；两栏独立滚动，输入区固定在左栏底部，文档操作栏与确认底栏固定在右栏首尾。
- FR-2：**空态引导与快捷指令**：
  - 讨论为空时，左栏展示欢迎语与「按需求名称起草」快捷按钮；右栏展示空白文档引导与「自己写」按钮。
  - 已有讨论或文档后，左栏输入框提供「场景推演」快捷按钮（从典型用户操作与异常分支排查遗漏）；输入支持 `Enter` 发送、`Shift + Enter` 换行，运行中发送按钮切换为「停止生成」。
- FR-3：**关键决策卡（单卡聚焦）**：
  - 每轮 AI 回复最多提出 1 个待决定的关键决策（`status: 'open'`），以高亮卡片展示问题标题、影响说明（`why`）、带「推荐」标签的选项按钮列表、自填方案输入框，以及「暂缓决定（`deferred`）」「排除本项（`excluded`）」操作。
  - 若存在多项待决定，卡片右上角显示剩余数量；完成当前决策后自动展示下一项或发送至模型更新文档。
- FR-4：**决策记录视图**：
  - 左栏顶栏提供「决策记录 N」切换按钮，展示全部决策项的状态（`待决定` / `AI 建议` / `已确认` / `已暂缓` / `已排除`）、问题与结论，随时可切回讨论流。
- FR-5：**版本化 Markdown 需求文档与变更高亮**：
  - 右栏实时渲染安全 Markdown（`DiscussionMarkdown.vue` 仅创建固定 Vue 节点，不渲染原始 HTML），显示当前版本号（`vN`），并对相对上一版发生变化的段落/标题施加绿色左侧高亮提示（`.dc-changed`）。
  - **划词讨论选文**：在当前文档（非历史预览、非运行态）中选中文本时，浮出「讨论选文」按钮；点击后自动以 Markdown 引用块（`> ...`）插入左栏输入框并聚焦，方便针对局部条款追问或修改。
- FR-6：**直接编辑与历史版本还原**：
  - 点击「编辑」进入纯文本 Markdown 编辑器，支持 `Ctrl/Cmd + S` 保存或取消；编辑期间阻断左栏发送与文档确认。直接编辑后，若原已确认决策的锚点不再出现在文档中，对应决策自动清理。
  - 点击「历史」进入只读版本预览条，可通过下拉框切换任意历史快照（版本号、来源、时间），点击「还原到 vN」以**非破坏性方式**创建新版本并同步恢复对应快照的文档与决策。
  - 支持一键「复制」Markdown 与「导出」为 `<需求名>-v<N>.md`。
- FR-7：**失败重试与确认门禁**：
  - 本轮请求失败或被中途取消时，保留可重试提示与「重试」按钮；未完成轮次会阻断文档确认，直到重试完成或用户手动编辑保存文档。
  - 门禁判定（`isDiscussionComplete`）：需求文档非空、已确认（`confirmed === true`）、无 `open` 待决定项、无未完成轮次且不在编辑态；满足后点击「确认需求并继续」解锁并进入第二个 Tab「数据库表设计」。顶部流程条同步显示讨论徽标（如版本/待决定数/已确认）。

### 4.2 旧版讨论迁移与向后兼容

- FR-8：**自动迁移**：加载旧版 `sessions.json` 时，若会话尚无新 `discussion` 内容但存在历史 `guide` / `draft` / `profile` / `notes` / `decisions` / `objections`，自动合成为初始 Markdown 文档与结构化决策记录；旧字段保持原样不删除。
- FR-9：**旧会话门禁兼容**：历史已完成四步讨论的会话，在升级后仍保持数据库表设计 Tab 的可进入与可生成权限。

### 4.3 数据库表设计（`dbDesign`）v1.3.0 增强

- FR-10：**上游需求变更过期提醒（Artifact DAG）**：
  - 每次生成表设计时记录上游 `discuss` 的版本与内容哈希；当需求文档后续发生修改导致哈希变化时，表设计页顶部展示琥珀色过期提醒条（`.stale-banner`），提供「忽略并标记最新」与「按变更重新生成」两项操作。
- FR-11：**8 项静态规范检查（`lintDbDesign`）**：
  - 对当前表设计契约实时运行 8 条规则：
    1. `no-physical-fk`（错误）：禁止物理外键声明
    2. `table-primary-key`（错误）：每张表必须有主键
    3. `dangling-index-column`（错误）：索引列必须存在于本表字段
    4. `dangling-relation-ref`（错误）：关联引用表与字段必须存在
    5. `missing-ref-index`（警告）：逻辑关联的引用列建议建索引
    6. `naming-convention`（警告）：表名与字段名应符合 `snake_case`
    7. `missing-comment`（提示）：表或字段缺少注释
    8. `dialect-type-compat`（警告）：字段类型与当前目标方言不兼容
  - 存在诊断项时在工具栏下方展示可折叠的「规范检查（Lint）」条，汇总错误/警告/提示徽标；展开后点击具体诊断项可直接选中并定位到对应表。
- FR-12：**手动编辑命令栈（撤销 / 重做）**：
  - 表详情中的手动编辑（改字段、增删字段、删表等）全部压入撤销栈（`src/stores/undo-stack.js`）；工具栏在可撤销或可重做时显示「↶ 撤销」「↷ 重做」按钮，并同步刷新 DDL、Lint 与手动修改状态。
- FR-13：**历史快照与非破坏性回滚**：
  - 每次 AI 生成、调整设计或回滚前均记录表设计快照（版本号、来源 `AI 生成 / 手动修改 / 回滚快照`、时间戳）；工具栏展示「历史版本 (N)」下拉弹层，点击任意版本可将当前设计先压入历史再恢复目标快照（非破坏性回滚），下游确认态一并失效。
- FR-14：**全量 DDL / 增量迁移 ALTER 与 Flyway 命名**：
  - DDL 面板头部新增模式切换：「全量 DDL」与「增量迁移 ALTER」。
  - 增量模式通过 `buildMigrationDdl(prevOrBaseline, next, dialect)` 对比上一历史快照或既有库表基线，输出 `CREATE TABLE` / `ALTER TABLE ADD/MODIFY/DROP COLUMN` / 索引变更脚本，继续坚持**零物理外键**。
  - 增量模式下导出 `.sql` 自动采用 Flyway 命名 `VYYYYMMDDHHMMSS__<slug>.sql`。
- FR-15：**显式写入仓库 `.mailuo`**：
  - DDL 面板提供「写入仓库 `.mailuo`」按钮，仅在用户主动点击时将当前需求规范与库表脚本导出至 `<repoRoot>/.mailuo/reqs/<slug>/`（Git 友好，默认不自动写盘）。
- FR-16：**零外部图表依赖画布**：
  - ER 画布（`DbErGraph.vue`）与通用流程图画布（`UnifiedGraphCanvas.vue` + `src/graph-layout.js`）全面采用原生 SVG，移除 ECharts 运行时依赖，保留缩放、平移、拖拽、调整尺寸、只看关联、全屏查看与布局持久化。

### 4.4 实时运行进度条（`RunProgressBar`）

- FR-17：**状态机可视化**：
  - 当当前需求处于活跃运行态（`queued` / `running` / `validating` / `repairing` / `canceling`）时，在 `detail-body` 顶部渲染 `RunProgressBar.vue`。
  - 展示彩色状态圆点与阶段徽标：`排队中` / `分析中` / `校验契约` / `自动修正 (第 N 轮)` / `取消中`，并附带当前阶段名称。
- FR-18：**工具调用、多任务与 Token 反馈**：
  - 实时展示最新工具调用摘要（如 `read · OrderEntity.java`）、其他后台运行需求计数徽标（`其他需求后台运行中 (N)`）、上下文/输出 Token 统计，以及一键「取消」按钮。

### 4.5 Pi CLI 引擎、终端抽屉与 Electron 安全加固

- FR-19：**Pi CLI 接入与配置**：
  - 默认从 `PATH` 查找 `pi`（要求 Node.js >= 22.19.0、Pi 1.10.0），支持通过 `MAILUO_PI_BIN` 与 `MAILUO_PI_NODE` 指定自定义入口。
  - 底部终端抽屉接入 Pi 原生会话（`xterm.js` + 可选 `node-pty`），保留状态灯、上下文用量条、折叠与拖拽调高。
- FR-20：**外部终端与脱敏诊断日志**：
  - 终端抽屉顶栏新增「外部终端」按钮（在 Windows Terminal / PowerShell / Terminal.app 中直接打开当前 `pi --session-id <ID>` 会话）与「诊断日志」按钮（导出按天轮转并脱敏的 JSONL 日志包）。
- FR-21：**Electron 安全基线**：
  - 渲染进程强制启用 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，preload 构建为 CJS（`out/preload/index.cjs`）；启用生产严格 CSP 与单实例锁。

### 4.6 v2 本地守护进程（Daemon）与质量体系

- FR-22：**SQLite WAL 守护进程与透明降级**：
  - `daemon/` 提供独立本地服务（`npm run daemon`），通过 `node:sqlite` WAL 持久化 7 张表：`workspaces`、`requirements`、`runs`、`artifact_revisions`、`requirement_stage_heads`、`run_events`、`canvas_layouts`。
  - 首次启动自动将 v1.2 JSON 数据事务性迁移至 SQLite，并将原文件备份至 `backup-v1/`。
  - 若宿主 Node 不支持 `node:sqlite` 或守护进程启动失败，`electron/main/daemon-bridge.mjs` 自动降级为进程内引擎与内存存储，保证桌面端可用。
- FR-23：**只读工具白名单与自动修复循环**：
  - Daemon 通过 `pi --mode json` 读取逐行 JSON 事件并以 `agent_settled` 判定完成；只读分析阶段（如 `dbDesign`）强制限制 `--tools read,find,grep`，无工具阶段使用 `--no-tools`。
  - 模型输出经 Schema 校验与静态 Linter（Layer-3）验证；未通过时默认最多触发 2 轮自动修复（对应进度条 `自动修正 (第 N 轮)`）。
- FR-24：**离线黄金评测集与多栈工作区索引**：
  - `daemon/workspace-indexer.mjs` 支持多栈（SQL / Prisma / JPA / MyBatis-Plus）只读表结构与路由索引。
  - `evals/` 提供面向 `vue-spring-demo` 的离线黄金评测集（`npm run eval`），校验库表 F1、零物理外键与历史草稿去重/否决遵守率。

## 5. 非功能需求

- NFR-1：**渲染安全**：需求文档 Markdown 渲染器（`DiscussionMarkdown.vue`）只构造固定白名单 Vue 节点，禁止 `v-html` 注入未转义模型内容；DDL 语法着色与 ER SVG 渲染所有动态文本均经安全转义。
- NFR-2：**零物理外键强约束**：`buildDdl`、`buildMigrationDdl` 与 `lintDbDesign` 联合保证输出脚本中绝不出现 `FOREIGN KEY` / `REFERENCES` 约束。
- NFR-3：**请求隔离与状态一致性**：讨论请求通过 `requestId` 隔离迟到响应，取消或切换需求不会污染目标会话；运行态瞬时字段不落盘，重启自动清理。
- NFR-4：**视觉与主题一致性**：所有新增组件（双栏讨论工作台、进度条、过期提醒条、Lint 抽屉、撤销/重做与历史弹层、DDL 模式切换）全部复用 `src/styles/global.css` 语义令牌，完整兼容浅色与深色主题及响应式窄屏容器查询。
- NFR-5：**向后兼容**：v1.0 / v1.1 / v1.2 的 `sessions.json`、`config.json`、`layouts.json` 升级后无需手工处理即可加载，SQLite 迁移保留 `backup-v1/` 备份。
- NFR-6：**自动化测试覆盖**：14 套 `node:test` 单元测试（`npm test`）、6 阶段契约冒烟（`npm run smoke`）、离线黄金评测（`npm run eval`）与隔离 Electron UI 回归测试（`npm run test:ui`）全部通过。

## 6. 数据模型

### 6.1 需求讨论模型（`session.discussion`，`src/discussion.js`）

```json
{
  "document": "# 需求标题\n...",
  "decisions": [
    {
      "key": "coupon-stacking",
      "question": "优惠券是否允许与满减活动叠加？",
      "why": "决定订单优惠明细表结构与金额分摊逻辑",
      "answer": "允许叠加，但单笔订单最多使用 2 张优惠券",
      "status": "confirmed",
      "options": [
        { "label": "允许叠加（限 2 张）", "desc": "兼顾营销与风控", "suggested": true }
      ],
      "anchor": "单笔订单最多使用 2 张优惠券"
    }
  ],
  "messages": [
    { "id": "m1", "role": "user", "text": "...", "at": "2026-12-15T08:00:00Z" }
  ],
  "version": 3,
  "confirmed": false,
  "history": [
    { "version": 2, "at": "2026-12-15T07:55:00Z", "source": "AI 更新", "document": "...", "decisions": [] }
  ],
  "input": "",
  "edit": null,
  "retry": null
}
```

### 6.2 Artifact DAG 与过期检测（`shared/artifact-dag.mjs`）

- 每次产出 `dbDesign` 时记录 `upstreamHash`（基于 `discuss` 文档与决策的内容哈希）。
- 渲染与进入 `dbDesign` 时对比当前 `discuss` 哈希：不一致时标记 `stale`，触发顶部 `.stale-banner`；点击「忽略并标记最新」后同步最新哈希。

### 6.3 表设计历史快照与撤销栈

- **撤销栈**（`src/stores/undo-stack.js`）：内存中按需求维护手动微调命令栈，支持 `undo` / `redo`，重新生成或切换会话时按规则管理。
- **历史快照**（`stages.dbDesign.history[]`）：持久化不可变快照 `{ version, at, source, data }`，回滚时先将当前版本压入 `history[0]` 再恢复目标版本。

### 6.4 v2 Daemon SQLite 表结构（`daemon/sqlite-store.mjs`）

- `workspaces`：项目根路径与配置元数据
- `requirements`：需求会话主记录
- `runs`：阶段运行任务（状态机、工具调用、Token 用量、修复轮次）
- `artifact_revisions`：不可变阶段产物修订记录（单调 ULID）
- `requirement_stage_heads`：各阶段当前指向的修订头与确认态
- `run_events`：流式运行事件日志（支撑 SSE 推送与断线恢复）
- `canvas_layouts`：ER / 流程图节点坐标与尺寸布局

### 6.5 渲染层与核心模块落点

| 模块 | 路径 | 职责 |
| --- | --- | --- |
| 讨论工作台 | `src/components/DiscussWorkbench.vue` + `src/components/discussion/*` | 双栏自由讨论、决策卡/记录、安全 Markdown 文档、划词引用、编辑与版本还原 |
| 实时进度条 | `src/components/RunProgressBar.vue` + `src/stores/run-fsm.js` | 流式阶段状态、工具调用摘要、后台任务数、Token 计数与取消 |
| 表设计增强 | `src/components/db/DbDesignPanel.vue` / `DbDdlPanel.vue` + `src/db-design.js` | 8 项 Lint 抽屉、撤销/重做、历史回滚、全量/增量 ALTER DDL、Flyway 导出、`.mailuo` 写入 |
| 统一图画布 | `src/components/graph/UnifiedGraphCanvas.vue` + `src/graph-layout.js` | 零外部依赖分层 SVG 图与贝塞尔边路由 |
| 终端抽屉 | `src/components/AgentTerminal.vue` + `electron/main/terminal-host.mjs` | Pi 原生会话、上下文用量条、外部终端启动、脱敏诊断日志导出 |
| 本地守护进程 | `daemon/*` + `electron/main/daemon-bridge.mjs` + `shared/*` | SQLite WAL、JSON-RPC/SSE、Pi JSON 流、只读白名单与 Layer-3 修复循环 |

## 7. 验收标准（Acceptance Criteria）

- [ ] 需求讨论双栏工作台在空态、自由对话、关键决策卡（推荐/自填/暂缓/排除）、决策记录切换、划词「讨论选文」、直接编辑保存、历史版本预览与非破坏性还原、导出 `.md` 下交互完整且无报错。
- [ ] 文档未确认、存在待决定项、处于编辑态或存在未完成轮次时，「确认需求并继续」与表设计 Tab 正确拦截；确认后顺利解锁并进入「数据库表设计」。
- [ ] 旧版 v1.2 四步会话载入后自动迁移至新文档与决策记录，原数据不丢失且已完成会话保持表设计访问权限。
- [ ] 数据库表设计支持：上游文档修改后显示过期提醒条；8 项静态 Linter 折叠展示并支持点击定位到表；手动编辑支持撤销/重做；历史快照支持非破坏性回滚；DDL 支持全量 / 增量 ALTER 切换、Flyway 命名导出与显式写入 `.mailuo/reqs/`；全量与增量 DDL 均不含物理外键。
- [ ] 活跃运行期间工作区顶部展示 `RunProgressBar`，正确呈现阶段徽标、工具调用摘要、Token 用量与取消操作。
- [ ] 终端抽屉支持 Pi 原生会话、外部终端打开与脱敏诊断日志导出；亮/暗主题下全部新 UI 可读且无样式错位。
- [ ] 自动化验证全部通过：`npm run build`、`npm test`、`npm run smoke`、`npm run eval`、`npm run test:ui`。

## 8. 与 v1.2 差异对照

| 维度 | v1.2 | v1.3.0 |
| --- | --- | --- |
| 需求讨论交互 | 四步需求草稿（目标 / 主流程 / 异常 / 非功能） | 双栏自由讨论 + 单张关键决策卡 + 版本化 Markdown 文档 + 划词讨论 + 历史还原 |
| 表设计 DDL | 仅全量建表 DDL | 全量 DDL + 增量迁移 `ALTER TABLE` + Flyway 命名 + 显式写入 `.mailuo/` |
| 表设计质量与编辑 | 手动微调无撤销栈、无静态 Lint、无历史回滚 | 8 项静态 Linter + 命令栈撤销/重做 + 非破坏性历史回滚 + 上游变更过期提醒 |
| 图渲染引擎 | ECharts | 零外部依赖原生 SVG（`DbErGraph.vue` + `UnifiedGraphCanvas.vue`） |
| AI 运行底座 | Claude Code CLI + 进程内 JSON | Pi CLI + 本地 v2 SQLite/JSON-RPC/SSE Daemon + 只读工具白名单 + 自动修复循环 |
| 运行可观测性 | 骨架屏 + 终端抽屉 | 新增 `RunProgressBar` 实时状态机/工具/Token 进度条 + 外部终端 + 脱敏诊断日志 |
