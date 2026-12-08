# MaiLuo（脉络）需求文档 · v1.2

> 版本：v1.2 ｜ 状态：规划中 ｜ 范围：新增第二个 Tab「数据库表设计」（阶段 key `dbDesign`），包含库表结构与表关联；`ENABLED_STAGES` 由 `['discuss']` 调整为 `['discuss', 'dbDesign']`
>
> 配套静态设计稿：`release/v1.2/ui/ui-demo.html`（+ `ui-demo.css` / `ui-demo.js`，纯前端，可直接双击在浏览器打开）
>
> 修订：2026-12-05 按用户确认的项目规范，**表之间不建物理外键**——表关联为逻辑关联（基数 + 应用层删除策略），DDL 不输出 `FOREIGN KEY`（涉及 §2.2、FR-6 / 7 / 8、FR-11 ~ 14、FR-16、FR-24、§6.2、§7）；同日 §8 的 7 个开放问题已全部确认，转为决策记录。

## 1. 背景与问题

v1.0 完成了「需求讨论」闭环（5 步引导问答、AI 回复确认、画像提炼；v1.2 起删除「数据与接口」，收敛为 4 步：需求目标 / 主流程场景 / 异常与边界 / 非功能约束），v1.1 完成了全站视觉与交互升级。需求聊清楚之后，Vue + Spring Boot 项目落地的下一个关键问题往往是：**这个需求要新建/改动哪几张表、字段怎么定、表之间怎么关联、现有库表能不能复用**。

目前这件事完全靠人：翻 `@Entity` / `@TableName` / `Mapper.xml` / 历史DDL，凭记忆判断哪些表现成可用，再手写建表语句。设计与需求讨论之间没有任何衔接，讨论里确认过的实体、边界规则（如"优惠券可叠加但有上限"、"下单预占库存"）也不会自动体现在表结构里。

MaiLuo 已经具备阶段引擎的通用能力：提示词注入原生终端 → 侧信道抽取 JSON 契约 → 归一化 → 确认门禁，以及可拖拽的 ECharts 图渲染。v1.2 在**不改动需求讨论业务逻辑、不开放 `bizFlow` / `apiFlow` / `tasks` / `implement`** 的前提下，新增第二个开放阶段 **数据库表设计（`dbDesign`）**：由 AI 结合讨论内容与项目现有库表（只读）产出结构化的「表 + 字段 + 索引 + 表关联」契约，在第二个 Tab 中以 **表清单 / 字段表格 / ER 关联图 / DDL** 四种视图呈现，支持轻量手动微调、自然语言「调整设计」、变更摘要、DDL 导出与确认门禁。

## 2. 目标与非目标

### 2.1 目标（v1.2 开放范围）

1. **第二个 Tab**：阶段流程条出现两步——① 需求讨论 → ② 数据库表设计；两步可自由切换，不强制顺序解锁。
2. **AI 生成库表设计契约**：基于需求上下文（访谈答案 + 画像 + 备注）与项目现有库表线索（只读扫描），输出方言确定、结构固定的 JSON：表、字段、索引、表关联。
3. **表关联视图（ER 图）**：每表一个节点、每条关联一条连线，标注基数（1:1 / N:1 / N:M），直接引用实线、经中间表的间接关联虚线；**表之间不建物理外键**（项目规范），关联只表达结构关系与一致性责任；点击联动选中、悬停高亮相邻、支持拖拽布局与保存。
4. **表清单与表详情**：表名/注释/状态（新增 / 现有 / 变更）、字段数、关联数；字段表格含 PK / REF / UK / AI 徽标、类型、可空、默认值、注释；索引与本表关联。
5. **轻量手动微调**：确认前可编辑注释 / 类型 / 可空 / 默认值，新增或删除字段、删除整表；DDL 随之即时同步。
6. **调整设计（AI 迭代）**：用自然语言描述改动（如"给订单表增加退款状态字段"），AI 在当前契约（含手动修改）基础上只应用本次变更，并给出**变更摘要**（新增 / 删除 / 修改的表与字段）。
7. **DDL 与导出**：前端按契约与方言生成 DDL（被引用表先建的顺序、注释、索引；**不输出外键约束**，引用关系写入字段注释），支持复制、导出 `.sql` 与 Markdown 设计文档。
8. **确认门禁**：待确认 → 确认表设计 / 重新生成 / 返回需求讨论；确认状态与产物持久化，重启可恢复。
9. 保证 v1.0 / v1.1 已验收功能、会话数据结构、讨论阶段行为完全不变。（2026-12-08 修订：需求讨论按用户确认改为「需求草稿」，见 §9；数据库表设计的流程与契约不受影响。）

### 2.2 非目标（本版本不涉及）

- 不开放 `bizFlow` / `apiFlow` / `tasks` / `implement`；不改动这四个阶段的提示词正文与视图组件。
- 不连接数据库、不执行 DDL、不自动把 `.sql` 写入用户项目目录（导出只能由用户显式选择路径）。
- 不做跨方言转换（只在生成时确定一种目标方言）、不生成迁移脚本（Flyway / Liquibase / ALTER 差量）、不生成 ORM 实体 / Mapper 代码。
- 不做与现有库表的精确字段级比对（本期"现有 / 变更"状态由 AI 只读判断，见 §8 第 3 条）。
- 不改变需求讨论的 5 个固定问题、AI 回复契约、追问次数限制、画像提炼逻辑。（2026-12-08 修订：本条不再适用——需求讨论已改为「需求草稿」，问答契约与追问次数限制随之取消，画像提炼的输入改为四步草稿；见 §9。）
- **不生成物理外键约束**（无 `FOREIGN KEY` / `ON DELETE` 子句）：遵循项目规范「表之间不建外键」，表关联只在设计稿与契约中以逻辑关联表达（基数 + 应用层删除策略），引用一致性由应用层保证；DDL 中仅在引用字段的注释里标注「（引用 t_x.col）」。

## 3. 目标用户

- 接手 Vue + Spring Boot 项目、在编码前需要先把库表结构定下来的后端 / 全栈开发者。
- 需要把"需求 → 数据模型"的推导过程留痕、可评审、可导出的技术负责人。
- 使用本机已安装登录的 AI 编程 CLI 工作的个人开发者（桌面端 Electron 应用）。

## 4. 范围内功能需求（Functional Requirements）

### 4.1 第二个 Tab 与阶段入口

- FR-1：阶段模型新增 `dbDesign`，插在 `discuss` 之后：`WORKFLOW_STAGES = ['discuss', 'dbDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']`（`src/session-key.js:3`）；`ENABLED_STAGES = ['discuss', 'dbDesign']`（`src/session-key.js:9`）；`STAGE_LABELS.dbDesign = '数据库表设计'`。
- FR-2：`DetailPanel.vue` 的阶段流程条（`workflow-stepper`，仅当 `STEPS.length > 1` 时展示）出现两步。两步可自由切换；讨论步「已完成」判定沿用现有逻辑（任一其它已开放阶段有产物即 ✓）；表设计步「已完成」= `stages.dbDesign.confirmed`；生成中显示 running 态（脉冲圆点）。
- FR-3：表设计未生成时展示引导空状态：插画 + "基于需求讨论与现有代码，生成这个需求的库表设计（表 / 字段 / 索引 / 关联）" + 「生成表设计」「← 返回需求讨论」；若讨论 4 问均为空，追加提示"建议先完成需求讨论，表设计会更贴合业务"，但不阻断生成。
- FR-4：详情头部主按钮在 `dbDesign` 下的文案：未生成 →「生成表设计」；已生成 →「重新生成表设计」；运行中 →「取消执行」（`DetailPanel.vue` 的 `primaryLabel` 增加分支）。
- FR-4a：**前置门禁（2026-12-05 用户确认）：需求讨论结束后，才能进行数据库设计。** 判定 = 全部引导步骤（`GUIDE_STEPS`，v1.2 起为 4 步）都有非空答案（`session-key.js` 的 `isDiscussionComplete(session)`，UI 与 store 共用）。2026-12-08 起「答案」是这一步的草稿镜像 `guide[key]`：四步都至少有一条草稿即可解锁，不要求草稿已定稿。未完成时：阶段流程条第二步置灰（带 🔒 与悬停提示）、`setStage('dbDesign')` 被拦截并 toast 提示、空状态页「生成表设计」按钮置灰并显示「还差 N 个步骤」；`runStage('dbDesign')`（含「调整设计」）在 store 层再拦一道，即使 Tab 被绕过也无法生成。已有表设计（历史数据）的会话不受回溯影响：Tab 仍可进入、可重新生成。讨论完成度同时是流程条第一步的 ✓ 判定。
- FR-5：历史会话兼容：`stage === 'dbDesign'` 的会话重启后直接恢复到第二个 Tab（`canonicalizeSessions` 的 `ENABLED_STAGES.includes(raw.stage)` 判定自动生效）；旧会话缺少 `stages.dbDesign` 槽位时自动补齐为空槽。

### 4.2 生成表设计（AI 契约）

- FR-6：新增 `buildDbDesignPrompt(ctx)`：角色为资深数据库设计专家；输入 = 需求上下文（复用 `composeRequirementNotes(s)`，`src/store.js:454`）+ 目标方言 + 项目现有库表线索（要求 AI 只读扫描后端实体类 / `@TableName` / `Mapper.xml` / `*.sql` / `application*.yml`，归纳现有表命名与审计字段惯例）+ 设计规范（表名 snake_case 并遵循项目前缀、每表必须有主键、金额 `DECIMAL(10,2)`、枚举 `TINYINT` 并在注释中列举取值、多对多落中间表、索引命名 `uk_` / `idx_` 前缀、**表之间不建物理外键**（引用关系只体现在字段与 `relations` 中，契约里不得出现 `foreignKey` / `constraint` 等字段）、现有表可复用则标注 `existing` / 需改动则 `modified`）。输出要求：最后一条消息只输出一个 ```json 代码块，结构见第 6 节。
- FR-7：契约结构固定为 `{ dialect, summary, tables[], relations[], openQuestions[] }`：`tables[]` 含 `id / name / comment / purpose / status(new|existing|modified) / fields[] / indexes[]`；`fields[]` 含 `name / type / nullable / default / pk / autoIncrement / unique / comment`；`relations[]` 含 `id / from{table,columns} / to{table,columns} / cardinality(1:1|N:1|N:M) / kind(direct|indirect) / onDelete(restrict|cascade|set_null|none) / desc`，`from` 恒为子表（持有引用字段的一方）；`kind` 中 direct = 子表持有引用字段、indirect = 经中间表的间接关联（`columns` 为空）；`onDelete` 为**应用层删除策略**（restrict 限制删除 / cascade 级联删除 / set_null 置空引用 / none 不处理），不生成数据库约束。
- FR-8：引擎接入（`electron/main/analyzer.mjs`）：`STAGE_META.dbDesign = { label: '数据库表设计', readOnly: true, hasContract: true, timeoutMs: 15 * 60_000, hintKey: '"tables"' }`；`STAGE_HANDLERS.dbDesign = { buildPrompt, validate: isDbDesign, normalize: normalizeDbDesign }`，复用 `buildStagePrompt` / `extractStageJson` / `normalizeStageContract` 三个入口。归一化规则：表 `id` 唯一（缺省取 `name`）、丢弃无名字段、字段 `nullable` 缺省为 `!pk`、索引列过滤为已存在字段、关联两端表必须存在否则丢弃、`cardinality` 为 `1:N` 时交换 `from/to` 归一为 `N:1`、枚举值非法时回退默认（`kind→direct`、`onDelete→none`）、**丢弃 AI 输出的任何外键 / 约束字段**（`foreignKey` / `constraint` / `references` 等，契约与 DDL 中不存在物理外键）、允许自关联。
- FR-9：目标方言自动探测：按优先级读取 `pom.xml` / `build.gradle` 的 JDBC 驱动依赖 → `application*.yml|properties` 的 `spring.datasource.url` jdbc 前缀 → 现有 `*.sql` 语法特征；探测不到默认 `mysql`。表设计工具栏提供方言下拉（`mysql` / `postgresql`），切换后 DDL 面板**即时**按新方言重新生成，并在下一次生成 / 调整时作为目标方言写入提示词（toast 提示）。
- FR-10：执行与容错复用 `runStage('dbDesign')` 全链路：15 分钟超时、可取消、错误区分「CLI 未安装 / 未登录」与「分析本身失败」、解析失败保留终端原始输出；运行中 Tab 内显示骨架屏 + 阶段文案（"正在梳理现有库表…" → "正在推导表结构…" → "正在整理表关联…"），终端抽屉同步可见实时输出；结果写回 `stages.dbDesign = { data, confirmed: false, updatedAt }`，`S.dataRev += 1`，toast「✓ 数据库表设计已生成」；`WORKFLOW_STAGES` 中位于其后的阶段 `confirmed` 置回 `false`（沿用 `src/store.js:259-262` 的顺序失效逻辑）。

### 4.3 表关联视图（ER 图）

- FR-11：`src/chain.js` 新增 `buildDbDesignGraph(contract, width)`：每张表一个节点，标签两行（表名 + 注释），节点按状态着色——新增 = 强调色、现有 = 绿色、变更 = 琥珀；每条关联一条边，边标签为基数（`1:1` / `N:1` / `N:M`），箭头指向被引用表（父表），`kind = direct` 实线、`kind = indirect` 虚线；tooltip 展示两侧字段、关联方式、删除策略（应用层）与说明（全部经 `escapeHtml`）。复用 `ChainGraph.vue`（新增 `mode="dbDesign"`）与 `chartOption` 的 `emphasis.focus = 'adjacency'`。
- FR-12：自动布局沿用 `buildBizFlowGraph` 的最长路径分层思路：按关联做 BFS 分层，父表在左、子表在右，同层纵向均分；自关联以较大曲率回环绕行；节点位置可拖拽，布局保存 / 恢复默认，`layouts.json` 键为 `<claudeId>|dbDesign`。
- FR-12a：**节点支持拖拽放大 / 缩小，动态展示字段**：每个表节点右下角有拖拽手柄（⌟），按住拖动改变节点宽高——高度决定展示的字段行数（放得下多少展示多少；放不下时末行折叠为「+N 个字段…」；展示全部字段后不再增高），宽度 ≥ 260 时字段类型显示完整定义（含长度 / 精度）；键字段（PK / REF / UK）优先展示；双击节点展开全部字段 / 恢复默认尺寸；节点可整体拖动改变位置（放大后与相邻表错开）；画布工具栏「重置布局」一键恢复默认坐标与尺寸；节点尺寸（`{ w, h }`）与坐标一起随布局持久化。默认尺寸：宽 196、最多 5 行字段；可调范围：宽 150–440，高 = 表头 + 1 行（最小）至全部字段（最大）。
- FR-13：图交互：点击节点 ↔ 表清单 / 表详情联动选中；悬停节点高亮相邻边与相邻表；点击边高亮该边、选中子表，并在下方关联列表中高亮对应行（关联详情统一在关联列表查看，不单独弹出详情卡）；「只看关联」开关打开时淡化与当前选中表无直接关联的节点与边；支持鼠标滚轮缩放（以鼠标位置为中心，无需按修饰键；步长随滚轮 / 触控板增量自适应）、拖动空白处平移，双击画布空白处「适应画布」；工具栏 ⛶ 按钮弹出**全屏查看**浮层：铺满窗口的大画布，带独立的缩放 / 适应画布 / 只看关联 / 退出全屏控件，与主画布共享缩放、平移、选中与表尺寸状态，Esc 或「✕ 退出全屏」关闭，进入 / 退出时自动适应画布。
- FR-14：关联列表：图下方以表格列出全部关联（子表.字段 → 父表.字段 · 基数 · 关联方式 · 删除策略（应用层）· 说明），点击行在图中高亮该边并选中子表。

### 4.4 表清单与表详情

- FR-15：左侧表清单（窄栏）：每项展示表名、注释、字段数、关联数、状态徽标（新增 / 现有 / 变更）；支持按表名 / 注释搜索过滤、按名称或字段数排序；点击选中；变更摘要存在时各项前显示 `+` / `~` / `−` 角标。
- FR-16：表详情卡：表头（表名、注释、状态徽标、字段数）；字段表格列：字段名 / 类型 / 可空 / 默认值 / 键（PK / REF / UK / AI 徽标，REF = 引用字段，由 `relations` 推导）/ 注释；索引列表（名称、列、唯一）；「本表关联」分「本表引用他表」与「被他表引用」两组，可点击跳转到对端表；「复制单表 DDL」。
- FR-17：字段的 REF 徽标由 `relations` 推导（本表为 `from` 且字段出现在 `from.columns` 时标记），不在字段上重复存储，避免两处不一致；父表的主键不被标记（它被引用，但不是引用方）。
- FR-18：工具栏统计条：表数量 / 字段总数 / 关联数量 / 新增表数 / 现有（含变更）表数。

### 4.5 轻量手动微调

- FR-19：表详情提供「编辑」开关：可编辑表注释；字段行内编辑注释 / 类型 / 可空 / 默认值；新增字段（行内填写名称与类型）、删除字段；「删除整表」需二次确认，并连带删除其全部关联。存在手动修改时门禁栏显示「已手动修改」徽标，DDL 即时同步；重新生成前提示"将覆盖手动修改"。
- FR-20：索引与关联不提供手动编辑（需改动时通过「调整设计」交给 AI，保持引用一致性）；删除字段时若被索引或关联引用，同步从索引列 / 关联中移除并 toast 说明。

### 4.6 调整设计（AI 迭代）与变更摘要

- FR-21：Tab 顶部「调整设计」输入框：自然语言指令 + 当前契约（含手动修改）一并发送（`runStage('dbDesign', { instruction, current })`）；提示词要求：仅应用本次变更、保持既有表 `id` 稳定、不要重排无关表、输出完整契约。运行中显示骨架屏与可取消；输入框保留历史最近一条指令便于重试。
- FR-22：变更摘要：每次生成 / 调整后由 `diffDbDesign(prev, next)` 计算——新增 / 删除的表、每表新增 / 删除 / 修改（类型 / 可空 / 默认值 / 注释）的字段、新增 / 删除的关联；以可关闭的「本次变更」卡片展示，表清单与字段表格同步显示 `+` / `~` / `−` 角标，关闭卡片后角标消失。
- FR-23：「重新生成」为从零生成（不携带当前契约）；存在手动修改或已确认状态时二次确认。

### 4.7 DDL 与导出

- FR-24：DDL 面板（可折叠）：由 `buildDdl(contract, dialect, { tableId? })` 在前端生成，始终与当前契约（含手动修改）一致；`CREATE TABLE` 按引用依赖排序（被引用表先建，便于阅读；不建外键故顺序无强制约束，环路回退原顺序），包含字段注释、表注释、主键、唯一 / 普通索引；**不输出任何 `FOREIGN KEY` / `ON DELETE` 子句**，引用字段的注释追加「（引用 t_x.col）」，文件头注明「表之间不建物理外键，一致性由应用层保证」；轻量语法着色与行号；方言为 `postgresql` 时输出 `BIGSERIAL` / `COMMENT ON` 等对应语法。
- FR-25：复制全部 DDL、复制单表 DDL（toast 反馈）；「导出 .sql」「导出 Markdown 设计文档」（表清单 + 每表字段表 + 关联表 + 待决问题）通过系统保存对话框选择路径（新增 IPC `dbd:export`），不自动写入项目目录。

### 4.8 确认门禁与流转

- FR-26：门禁栏：徽标「待确认库表设计」/「✓ 库表设计已确认」；操作「💬 返回讨论」「↻ 重新生成」「✓ 确认表设计」。确认后 `confirmed = true` 并停留在本页，toast「✓ 数据库表设计已确认；业务流程暂未开放」；`confirmAndAdvance` 的 `nextMap` 增加 `dbDesign: 'bizFlow'`，以便后续开放时自动前进。
- FR-27：回退不丢产物：「返回讨论」保留已生成设计与确认状态；讨论内容变化后再次生成 / 调整才覆盖（覆盖前先展示变更摘要），确认状态随新产物置回待确认。

### 4.9 持久化与渲染安全

- FR-28：`createEmptyStages()` / `normalizeStages()` 增加 `dbDesign` 槽位；`resetWorkflow` 一并清空；`layouts.json` 新增 `<claudeId>|dbDesign` 键（内容为节点坐标与尺寸 `{ [tableId]: { x, y, w?, h? } }`，重新生成表设计时尺寸重置、坐标按新表集合重新布局）；`S.layouts` 结构不变。
- FR-29：所有来自模型的文本（表名、注释、类型、说明）进入 ECharts tooltip 或 `innerHTML` 前必须经 `escapeHtml`（与 `src/chain.js` 现有做法一致）。

## 5. 非功能需求

- NFR-1：**只读安全**：生成 / 调整阶段仅授予只读工具，不修改用户项目任何文件；导出动作只能由用户显式触发并选择路径。
- NFR-2：**契约容错**：`normalizeDbDesign` 永不抛异常；悬空关联、重复 id、非法枚举均按 FR-8 规则收敛；解析失败保留终端原始输出并可重试。
- NFR-3：**性能**：单需求 ≤ 40 张表、≤ 400 个字段、≤ 100 条关联时，ER 图渲染、节点拖拽、表切换、DDL 生成无明显卡顿（ECharts `layout: 'none'` + 前端纯函数生成 DDL）。
- NFR-4：**视觉一致性**：复用 v1.1 设计令牌（`src/styles/global.css`），禁止新增硬编码颜色；浅色 / 深色主题下 ER 节点、徽标、DDL 着色均需可读。
- NFR-5：**可测试性**：`scripts/analyzer.test.mjs` 增加 dbDesign 提示词 / 抽取 / 归一化用例；新建 `scripts/db-design.test.mjs` 覆盖 `buildDdl`（mysql / postgresql、依赖顺序、断言输出中不含 `FOREIGN KEY`）、`diffDbDesign`、`relationsOf`、`dbDesignStats`；`scripts/chain.test.mjs` 增加 `buildDbDesignGraph`；`scripts/store.test.mjs` 增加阶段流转与 `confirmed` 失效用例；`scripts/ui-regression.mjs` 增加 `--only=dbdesign` 用例。
- NFR-6：**向后兼容**：v1.0 / v1.1 会话数据无需迁移即可加载；新增字段均为可选并带缺省值。

## 6. 数据模型

### 6.1 阶段模型变更

- `WORKFLOW_STAGES`：`['discuss', 'dbDesign', 'bizFlow', 'apiFlow', 'tasks', 'implement']`（`dbDesign` 位居第二）
- `ENABLED_STAGES`：`['discuss', 'dbDesign']`
- `STAGE_LABELS.dbDesign`：`'数据库表设计'`
- `STAGE_META.dbDesign`：`{ label: '数据库表设计', readOnly: true, hasContract: true, timeoutMs: 15 * 60_000, hintKey: '"tables"' }`
- `confirmAndAdvance` 的 `nextMap`：增加 `dbDesign: 'bizFlow'`

### 6.2 契约结构（`stages.dbDesign.data`）

```json
{
  "dialect": "mysql",
  "summary": "围绕「下单叠加优惠券」新增订单用券记录表与库存预占表，扩展优惠券模板叠加规则",
  "tables": [
    {
      "id": "t_order",
      "name": "t_order",
      "comment": "订单主表",
      "purpose": "保存订单金额、优惠汇总与状态",
      "status": "modified",
      "fields": [
        { "name": "id",          "type": "BIGINT UNSIGNED", "nullable": false, "default": null,   "pk": true,  "autoIncrement": true,  "unique": false, "comment": "主键" },
        { "name": "order_no",    "type": "VARCHAR(32)",     "nullable": false, "default": null,   "pk": false, "autoIncrement": false, "unique": true,  "comment": "订单编号" },
        { "name": "coupon_count","type": "TINYINT",         "nullable": false, "default": "0",    "pk": false, "autoIncrement": false, "unique": false, "comment": "本单使用的优惠券张数" }
      ],
      "indexes": [
        { "name": "uk_order_no",     "columns": ["order_no"],           "unique": true  },
        { "name": "idx_user_status", "columns": ["user_id", "status"],  "unique": false }
      ]
    }
  ],
  "relations": [
    {
      "id": "rel_order_coupon_order",
      "from": { "table": "t_order_coupon", "columns": ["order_id"] },
      "to":   { "table": "t_order",       "columns": ["id"] },
      "cardinality": "N:1",
      "kind": "direct",
      "onDelete": "cascade",
      "desc": "一个订单可叠加多张券，每张券一条用券记录"
    },
    {
      "id": "rel_order_tpl",
      "from": { "table": "t_order",           "columns": [] },
      "to":   { "table": "t_coupon_template", "columns": [] },
      "cardinality": "N:M",
      "kind": "indirect",
      "onDelete": "none",
      "desc": "订单与券模板经 t_order_coupon → t_user_coupon 间接关联，无直接引用字段"
    }
  ],
  "openQuestions": ["叠加上限按张数还是按金额计算？"]
}
```

### 6.3 槽位与变更摘要

- `stages.dbDesign = { data: <上述契约 | null>, confirmed: boolean, updatedAt: string | null }`
- 变更摘要（随槽位持久化，用户关闭卡片后清除）：

```json
{
  "addedTables":    ["t_refund"],
  "removedTables":  [],
  "modifiedTables": [
    { "id": "t_order", "addedFields": ["refund_status"], "removedFields": [], "modifiedFields": [{ "name": "status", "changes": ["type", "comment"] }] }
  ],
  "addedRelations":   ["rel_refund_order"],
  "removedRelations": []
}
```

### 6.4 新增纯函数模块 `src/db-design.js`

| 函数 | 职责 |
| --- | --- |
| `buildDdl(contract, dialect, { tableId })` | 生成 DDL 文本；`tableId` 存在时只生成该表；按 `topoOrderTables` 排序；方言 `mysql` / `postgresql` |
| `topoOrderTables(tables, relations)` | 按引用依赖（`kind = direct`）Kahn 拓扑排序，环路与 `indirect` 关联不参与排序 |
| `diffDbDesign(prev, next)` | 计算 6.3 的变更摘要 |
| `relationsOf(contract, tableId)` | 返回 `{ outgoing, incoming }` 两组关联，供表详情与「只看关联」使用 |
| `dbDesignStats(contract)` | 表数 / 字段数 / 关联数 / 新增表数 / 现有表数 |
| `buildDesignMarkdown(contract)` | 生成 Markdown 设计文档 |

### 6.5 渲染层落点（供实现阶段参考）

- `src/components/DetailPanel.vue`：`STEPS` 自动含两步；新增 `<template v-else-if="stage === 'dbDesign'">` 挂载 `DbDesignPanel.vue`；`primaryLabel` 增加分支。
- 新建 `src/components/db/DbDesignPanel.vue`（阶段主体：门禁栏 / 变更卡 / 工具栏 / 布局）、`DbTableList.vue`、`DbErGraph.vue`（封装 `ChainGraph` `mode="dbDesign"`）、`DbTableDetail.vue`（字段表格 / 索引 / 本表关联 / 编辑态）、`DbDdlPanel.vue`。
- `src/store.js`：新增 `S.dbSelected`（选中表 id）、`S.dbFilter`、`S.dbOnlyRelated`、`S.dbEditing`、`S.dbChanges`；`layoutKey()` 支持 `dbDesign`。

### 6.6 需求草稿（2026-12-08 新增，`sessions.json` 每个需求的 `draft`）

每个引导步骤一份草稿，按步骤键存放：

```json
{
  "goal": {
    "version": 3,
    "entries": [
      { "id": "e1", "origin": "me", "confirmed": true, "parts": [{ "text": "下单可以叠加优惠券" }] },
      { "id": "e2", "origin": "ai", "confirmed": true, "parts": [
        { "text": "单笔订单最多用 " },
        { "slot": { "question": "最多用几张券？", "why": "影响优惠计算的复杂度", "value": "3 张",
                    "options": [{ "label": "3 张", "desc": "最稳妥，计算最快", "suggested": true }, { "label": "5 张", "desc": "更灵活，计算更慢" }],
                    "answer": "3 张" } },
        { "text": " 张券" } ] }
    ],
    "proposals": { "e1": { "parts": [{ "text": "改写后的这一条" }], "reason": "用户写的原因", "at": "2026-12-08T01:00:00.000Z" } },
    "objections": [{ "entryId": "e1", "reason": "用户写的原因", "proposalText": "被否决的改写", "at": "2026-12-08T00:30:00.000Z" }],
    "log": [{ "v": 3, "at": "2026-12-08T01:00:00.000Z", "text": "你确认了第 2 条：最多用几张券？" }]
  }
}
```

- `slot.answer` 为空即「待确认」；`value` 是 MaiLuo 的推断值。条目标签由状态算出，不单独存。
- `guide[key]` 是草稿的纯文本镜像（一条一行，未确认的槽位写成「推断值（待确认）」），供 `composeRequirementNotes`、提炼画像与表设计使用。
- `proposals` 是等用户认可或还原的改写建议；`objections` 是被还原过的改写，之后每次请求都带给 MaiLuo；`log` 是修订记录（最新在前，最多 30 条）。
- 上限：每步 12 条，每条 3 个槽位、每个槽位 5 个选项。`runningDraft`、`draftFailure` 只在内存里，不落盘。

## 7. 验收标准（Acceptance Criteria）

- [ ] 阶段流程条出现「需求讨论 / 数据库表设计」两步，可自由切换；重启应用后停留在上次 Tab 并恢复产物。
- [ ] 需求讨论未完成（4 个引导步骤有空的）时：第二步置灰（🔒 悬停提示）不可点击、空状态页生成按钮置灰并显示「还差 N 个步骤」、即使通过控制台调用 `runStage('dbDesign')` 也被拦截并提示；补齐全部答案后自动解锁；已有表设计的历史会话不受影响。
- [ ] 点击「生成表设计」后，终端可见实时输出，Tab 内显示骨架屏与阶段文案，可取消；完成后得到表清单、ER 关联图、字段表格与 DDL。
- [ ] ER 图中每张表一个节点、每条关联一条连线，连线标注基数并指向父表，直接引用实线、间接关联虚线；点击节点联动表清单与详情；「只看关联」可用；布局可拖拽并保存 / 恢复；点击 ⛶ 弹出全屏 ER 浮层，可缩放 / 平移 / 只看关联，Esc 退出后主画布状态保持。
- [ ] 拖拽表节点右下角手柄可放大 / 缩小：拉高后字段行数随之增加、拉低后折叠为「+N 个字段…」，展示全部字段后不再增高；拉宽到 ≥ 260 显示完整字段类型；双击节点展开 / 收起；拖动节点可移动位置；「重置布局」恢复默认坐标与尺寸；连线锚点随节点位置、尺寸实时更新。
- [ ] 字段表格正确显示 PK / REF / UK / AI 徽标（REF 由关联推导），类型 / 可空 / 默认值 / 注释与契约一致。
- [ ] 编辑模式下修改注释 / 类型 / 可空 / 默认值、增删字段、删除整表均生效，DDL 同步更新，门禁栏出现「已手动修改」。
- [ ] 「调整设计」提交后仅应用所描述的变更，并展示「本次变更」卡片（新增 / 删除 / 修改的表与字段），表清单与字段表格出现对应角标。
- [ ] DDL 按父表先建的顺序生成，含注释、主键、索引，**不含任何 `FOREIGN KEY` 约束**，引用字段注释带「（引用 …）」标记；复制全部 / 单表 DDL 成功并有 toast；可导出 `.sql` 与 Markdown 文档到用户选择的路径。
- [ ] 「确认表设计」后徽标变为「✓ 库表设计已确认」并持久化；「返回讨论」不丢失产物；再次生成后回到待确认。
- [ ] v1.0 / v1.1 的画像、主题、Toast、终端抽屉等功能不受影响；`npm test`、`npm run smoke`、`npm run test:ui`（含 `--only=dbdesign`）全部通过。（2026-12-08：需求讨论的交互按 §9 重做，不再沿用问答式的验收口径。）
- [ ] 任何阶段均不修改用户项目文件（`git status` 无变更）。

## 8. 决策记录（原开放问题，2026-12-05 已确认）

> 以下 7 条已由用户逐条确认「按推荐默认值执行」，作为 v1.2 的实现约束；后续版本如需变更，请在此追加修订记录而不是直接改写。

1. **方言支持范围** — 本期只对 `mysql` / `postgresql` 做 DDL 适配；`oracle` / `sqlserver` / `sqlite` 本期不支持。生成后可在工具栏切换这两种方言（DDL 即时重算，跨方言类型走映射表）。
2. **多对多关联** — 允许 AI 保留 `N:M` **间接关联**（`kind = indirect`，`columns` 为空，图上画虚线），不强制落为中间表两条 `kind = direct` 边；是否引入中间表由 AI 根据业务判断。（「是否建物理外键」已确认：**不建**，见 §2.2 与 FR-24。）
3. **「现有 / 变更」状态** — 由 AI 只读判断，本期**不做**与现有实体 / DDL 的字段级精确比对。
4. **手动编辑范围** — 仅字段级编辑（注释 / 类型 / 可空 / 默认值 / 增删字段）+ 删除整表；**不提供**手动新增表、新增索引、新增关联，这些通过「调整设计」交给 AI。
5. **导出内容** — 仅 `CREATE TABLE` + 字段注释 + 索引（+ 表注释）；**不做**迁移脚本（Flyway / Liquibase / ALTER 差量），不带 `DROP IF EXISTS`，不带示例数据。
6. **确认后的表设计注入后续阶段** — 本期仅在 `runStage` 中预留 `ctx.dbDesign` 参数位，`bizFlow` / `apiFlow` / `tasks` 开放时再决定是否注入提示词。
7. **大表数场景** — 不做按业务域分组 / 分页；自动布局保持分层（Kahn 最长路径），不引入力导向布局。

## 9. 修订记录：需求讨论改为「需求草稿」（2026-12-08，用户确认）

**背景**：问答式的需求讨论里，同一个决定被拆成多条追问、每次提问不带前文、只有是否题、AI 不表态，记下来的是问答而不是结论（真实会话里一步挂了 10 条追问，其中 7 条是同一个决定）。

**改为**：每一步是一份由 MaiLuo 起草、用户定稿的需求草稿（设计稿 `release/v1.2/ui/discuss-variants-2/B-需求草稿.html`）。

- **交互**：左栏是四步清单（条数、待确认数、「只看待确认」、两道门禁）；右栏是选中的一步草稿。空步骤可「让 MaiLuo 先起草」或自己写（一行一条）。拿不准的地方在句子里留虚线方框，点开选一项（带建议与代价）或自己填。条目可「不对」（写原因，MaiLuo 改写后新旧对照，认可或还原）、「补充」、「没问题」、「编辑」（仅限没有方框的条目）、「删除」（可撤销）。「让 MaiLuo 续写」只补这一步还没有的结论。失败落在草稿顶部的出错条上，可重试或取消，内容不变。底部有修订记录。
- **AI 契约**：提示词仍在渲染进程拼装，经 `terminal:inject` 发出；主进程与终端宿主不改。回复是一个 JSON 信封 `{ "entries": [ "一句结论" | { "parts": [ "文字", { "question", "why", "value", "options" }, … ] } ], "summary" }`；起草、续写、改写共用同一个信封，每次请求都带四步草稿全文与被否决的改写。
- **落地规则**：起草填进空步骤；续写只追加这一步还没有的（近似重复按二元组相似度 ≥ 0.85 丢弃），并标为「AI 新增 · 待确认」；改写只存为建议，认可才替换并记版本，还原则记为否决；任何改动都让版本加一并写修订记录。
- **门禁**：数据库表设计的解锁不变（四步都有草稿）；提炼画像改为四步全部定稿才解锁（没有待确认的方框、待认可的 AI 条目和待处理的改写建议）。
- **兼容**：不做旧问答迁移。没有 `draft` 的会话把 `guide` 里用户自己写的几行当作第一批条目，旧问答块丢弃。
- **不变**：呼吸灯效果、数据库表设计的流程与契约、提炼画像的提示词。

---
*本文档基于 v1.1 `REQUIREMENTS.md`、当前仓库源码（`src/session-key.js`、`src/store.js`、`src/chain.js`、`src/components/DetailPanel.vue`、`electron/main/analyzer.mjs`、`electron/main/terminal-host.mjs`）及用户确认的本期范围（"新增第二个 tab 页，数据库表设计，及表关联"）整理，用于规划 v1.2 交付范围。实现阶段请按 `AGENTS.md` 的 UI → Coding → Verify → Code Review 四阶段流程推进。*
