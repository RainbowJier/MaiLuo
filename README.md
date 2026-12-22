# MaiLuo · 脉络

由本机 Pi CLI 驱动的需求设计与研发工作台（Electron + Vue 3 + 本地 Daemon 架构）。

## 当前能力

需求讨论 → 数据库表设计 → 功能代码设计 → 拆分任务 → 功能实现

需求文档记录业务目标、功能范围、用户操作、规则和验收条件。第三步集中编写功能实现方案和接口契约。

- **需求讨论（自由讨论与需求文档）**：左侧用自然语言讨论、从名称起草或推演业务场景，右侧实时整理 Markdown 文档；关键问题以决策卡逐项讨论，已确定、暂缓和排除的事项保存在决策记录中。支持直接编辑、选中文档讨论、复制与导出、版本预览和恢复；确认文档后进入数据库表设计。模型通过稳定决策标识和上下文避免重复提问，结果以实际模型行为为准。旧版四步内容在载入时迁入文档，原始草稿数据保留。
- **数据库表设计（第二个 Tab）**：只读扫描项目代码与既有表结构（SQL / Prisma / JPA / MyBatis-Plus），结合已确认的需求文档生成库表设计契约（表 / 字段 / 索引 / 逻辑关联，**不建物理外键**），提供：
  - 交互式 SVG ER 画布（缩放、平移、拖拽、全屏、只看关联与布局持久化）
  - 表清单与字段详情手动微调、命令栈撤销/重做与历史版本回滚
  - 自然语言「调整设计」+ 变更摘要、8 项静态设计规范检查（零物理外键、主键、悬空索引/关联、引用列索引、snake_case 命名、注释、方言类型兼容）
  - MySQL 8.0 / PostgreSQL 16 全量建表与增量迁移（`ALTER TABLE`）DDL 预览，支持 Flyway 命名（`VYYYYMMDDHHMMSS__<slug>.sql`）与 `.sql` / Markdown 导出
  - 上游需求文档变更时的产物过期提醒（基于内容哈希的 Artifact DAG）
- **功能代码设计**支持基于需求和表设计生成 Markdown，也可以直接编写、预览、保存、查看历史及导出。对旧文档中明确标注的设计章节，点击「移入功能代码设计」后核对并重新确认需求。原文保留在需求历史中。仓库导出将设计单独写入 `code-design.md`。
- **拆分任务**使用已确认的功能代码设计，列出负责文件、任务依赖和验收标准。
- **功能实现**在隔离工作目录中执行任务，支持诊断、代码审查、验证与本地合并。
- **原生 Pi 终端与 Electron 安全设置**：
  - 内嵌和外部终端沿用 Pi 默认工具权限，可能写入文件或执行命令。需求讨论也通过内嵌终端发送，不受 daemon 只读白名单约束。请仅在信任的项目中使用。
  - 渲染进程启用 `sandbox: true`、严格生产 CSP、单实例锁与按天轮转脱敏诊断日志导出
  - 底部可折叠/拖拽调高的原生终端抽屉（`xterm.js` + 延迟可选加载 `node-pty`），支持上下文用量条、一键在系统外部终端（Windows Terminal / PowerShell / Terminal.app 等）打开当前会话，以及亮/暗主题切换
- **v2 本地守护进程与质量体系**：
  - 独立 `daemon/` 后台服务使用 `node:sqlite` WAL 存储和 JSON-RPC 2.0 / SSE，支持 Git Worktree 隔离和可选的 `.mailuo/` 仓库导出。找不到支持 `node:sqlite` 的宿主 Node 或服务启动失败时，Electron 会退回进程内引擎，使用内存存储。
  - daemon 通过 `pi --mode json` 读取逐行 JSON 事件，以 `agent_settled` 判断运行结果。数据库表设计等只读阶段使用 `--tools read,find,grep` 白名单，禁用工具的阶段使用 `--no-tools`。MaiLuo 从模型回复中提取阶段产物，执行 Schema 校验和适用的静态检查，校验失败时默认最多请求两轮修复。
  - 零外部图表库依赖的统一交互式 SVG 图画布（`UnifiedGraphCanvas.vue` + `graph-layout.js`）
  - 内置面向 `vue-spring-demo` 的自动化黄金评测集（`evals/`）

> 旧版 `bizFlow` 和 `apiFlow` 数据继续保留。已有任务的旧项目仍可查看原有成果，重新拆分前需确认功能代码设计。

## 快速开始

### 安装并配置 Pi

使用 **Node.js >=22.19.0**（Pi 1.10.0 的最低要求）。独立 daemon 还需要 Node 内置的 `node:sqlite`。

```bash
node --version
npm install -g @earendil-works/pi-coding-agent@1.10.0
pi --version
pi
```

在 Pi 中用 `/login` 登录支持的模型服务，或按服务商要求配置 API 密钥。用 `/model` 选择可用模型，发送一条消息确认能收到回复，再退出 Pi。使用环境变量配置密钥时，确保启动 MaiLuo 和 daemon 的进程能读到它们。

默认从 `PATH` 查找 `pi`。如需指定安装位置，可在启动前设置以下环境变量，修改后重启 MaiLuo 和已运行的 daemon。

- `MAILUO_PI_BIN` 指向 Pi 可执行文件或 CLI 的 `.js` / `.mjs` 入口的绝对路径。JS 入口由 Node.js 加载。
- `MAILUO_PI_NODE` 用于 JS 入口和 Windows npm 启动脚本，填写 Node 可执行文件的绝对路径。省略时从 `PATH` 查找 Node。

### 在项目根目录运行

```bash
npm install
npm run dev          # 开发模式（Vite HMR + Electron）
npm run build        # 构建 main / sandboxed CJS preload / renderer 到 out/
npm run preview      # 运行构建产物
npm run daemon       # 单独启动 v2 本地 SQLite + JSON-RPC/SSE 守护进程
npm run rebuild:pty  # 如需重编译 node-pty 原生模块（适配 Electron 33.4.11）
```

## 测试与评测

```bash
npm test             # 单元测试（含 v1.3.0 讨论与迁移）
npm run smoke        # 六阶段提示词与契约冒烟检查（无真实模型调用）
npm run eval         # 离线黄金评测集（库表 F1 / 零物理外键 / 历史草稿去重与否决遵守）
npm run test:ui      # 隔离 Electron UI 回归测试（Mock 终端，不触碰真实 userData）
```

## 目录结构

```text
electron/
  main/              窗口生命周期、安全沙箱与单实例锁、Trusted IPC、daemon-bridge、
                     PTY 终端宿主、外部终端启动、轮转脱敏日志、阶段契约引擎与持久化
  preload/           contextBridge API（构建为 out/preload/index.cjs 供 sandbox 加载）
shared/              零依赖共享内核：contracts（阶段 Schema 与注册表）、
                     artifact-dag（内容哈希与过期追踪）、context-compiler（上下文预算编译）
daemon/              v2 本地守护进程：index / stage-runner / agent-provider / task-runner /
                     worktree / sqlite-store / repo-sync / server / client / workspace-indexer
src/
  App.vue            外壳布局（标题栏、侧边栏、主工作区、底部终端抽屉）
  store.js           全局状态、会话与讨论生命周期、v2 运行态与表设计撤销栈
  discussion.js      讨论文档、业务决定、版本快照、旧版迁移与模型回复处理
  stores/            纯函数状态模块：run-fsm / undo-stack / stage-plugins
  session-key.js     需求会话模型、阶段门控与加载归一化
  draft.js           旧版需求草稿：结构与归一化，保留用于历史迁移和兼容
  db-design.js       库表设计纯函数：全量/增量迁移 DDL、Flyway 命名、8 项 Linter、Diff 与 ER 布局
  chain.js           业务/接口链路图数据构建（无 ECharts 依赖）
  graph-layout.js    零依赖分层 DAG / 泳道布局、贝塞尔边路由与任务关键路径图
  theme.js           亮/暗主题与 View Transition 切换
  components/        Sidebar / DetailPanel / RunProgressBar / DiscussWorkbench / discussion/ /
                     AgentTerminal / ClaudeTerminal /
                     ContextUsageBar / ConfigModal / TitleBar / ToastStack / ChainGraph / ChainCard
    graph/           UnifiedGraphCanvas.vue（统一交互式 SVG 图画布，零外部图表依赖）
    db/              DbDesignPanel / DbErGraph / DbTableList / DbTableDetail / DbDdlPanel
evals/               自动化评测执行器（runner.mjs）与 vue-spring-demo 黄金评测集
scripts/             启动包装、单元测试、契约冒烟、UI 回归与夹具
release/             各版本需求规格与静态演示稿（当前为 release/v1.3.0/）
```

## 数据存放

- **Pi 终端会话**默认保存在 `~/.pi/agent/sessions/`。升级时保留旧需求的会话 ID（兼容字段 `claudeId`）和 MaiLuo 已保存的文档、决策与产物。`pi --session-id <ID>` 会打开对应的 Pi 会话，找不到时新建会话。旧 Claude Code 终端对话不会导入 Pi。

- **Electron `userData` 目录**（Windows 为 `%APPDATA%\MaiLuo`）：
  - `config.json`、`sessions.json`、`layouts.json`（配置、需求会话/草稿与图布局）
  - `logs/mailuo-YYYY-MM-DD.jsonl`（按天轮转日志，保留 7 天，可通过顶部/终端栏一键导出脱敏诊断包）
  - v2 Daemon 运行时在同一数据目录维护 SQLite WAL 数据库与 `daemon.lock`，并在首次迁移 v1.2 JSON 数据时自动备份至 `backup-v1/`
- **仓库内可选产物**（仅在显式操作时写入）：`repo-sync` 导出到 `<repoRoot>/.mailuo/reqs/<slug>/`；并行实现隔离工作树位于 `.mailuo-worktrees/`（已在 `.gitignore` 中忽略）
