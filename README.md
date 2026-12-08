# MaiLuo · 脉络

Claude Code 驱动的本地需求讨论工作台（Electron + Vue 3）。

## 当前范围（v1.2）

- **需求草稿**：需求讨论收敛为 4 步（需求目标 / 主流程场景 / 异常与边界 / 非功能约束），每一步是一份由 MaiLuo 起草、你定稿的需求草稿；双栏工作台左侧步骤清单、右侧草稿正文，改动自动落盘并记修订记录
- **MaiLuo 起草、续写、改写**：空步骤可「让 MaiLuo 先起草」，也可以自己写（一行一条）；「让 MaiLuo 续写」只补这一步还没有的结论，重复的不会出现；对任何一句说「不对」，MaiLuo 改写后给出新旧对照，由你认可或还原；拿不准的地方在句子里留一个虚线方框，点开选一项（标明建议与代价）或自己填
- **AI 提炼需求画像**：四步草稿全部定稿后解锁，汇总草稿生成结构化目标、背景、范围、约束、验收标准与未决问题
- **原生 Claude Code 终端**：底部可折叠/拖拽调高的终端抽屉（`node-pty` + `xterm.js`），每个需求绑定独立 `--session-id`（重启自动 `--resume`），支持上下文用量条与亮/暗主题切换
- **数据库表设计（第二个 Tab，v1.2）**：基于需求讨论与项目代码（只读）生成库表设计契约（表 / 字段 / 索引 / 表关联，不建物理外键），提供 ER 画布（缩放、平移、拖拽、全屏、只看关联）、表清单与字段详情（轻量手动微调）、自然语言「调整设计」与变更摘要、MySQL / PostgreSQL DDL 预览与导出（.sql / Markdown）；确认门禁后流转到业务流程（暂未开放）。需求文档与静态演示稿见 `release/v1.2/`

> 多阶段引擎（`bizFlow` / `apiFlow` / `tasks` / `implement`）保留在数据模型与主进程契约层，当前 UI 开放需求讨论与数据库表设计两个阶段。

## 快速开始

环境要求：Node.js 20+，本机已安装并登录 `claude` CLI（`claude --version` 可用）。

```bash
npm install
npm run dev       # 开发模式（Vite HMR + Electron）
npm run build     # 构建 main / preload / renderer 到 out/
npm run preview   # 运行构建产物
```

## 测试

```bash
npm test          # 单元测试（node:test）
npm run smoke     # 阶段契约冒烟检查
npm run test:ui   # 隔离 Electron UI 回归测试（Mock 终端，不触碰真实 userData）
```

## 目录结构

```text
electron/
  main/           窗口生命周期、IPC、PTY 终端宿主、阶段契约引擎、持久化
  preload/        contextBridge API
src/
  App.vue         外壳布局（标题栏、侧边栏、主区、底部终端抽屉）
  store.js        全局状态、会话管理与草稿请求跟踪
  session-key.js  需求会话模型、讨论步骤、阶段门控与加载归一化
  draft.js        需求草稿：结构、归一化、AI 回复解析与提示词拼装
  chain.js        ECharts 图数据构建
  theme.js        亮/暗主题与 View Transition 切换
  components/     Sidebar / DetailPanel / DiscussWorkbench / DraftPane /
                  DraftEntry / DraftParts / SlotPopover / AgentTerminal /
                  ClaudeTerminal / ContextUsageBar / ConfigModal / TitleBar /
                  ToastStack / ChainGraph / ChainCard
scripts/          启动包装、单元测试、契约冒烟、UI 回归与夹具
```

## 数据存放

配置、会话与图布局保存在 Electron `userData` 目录（Windows 为 `%APPDATA%\MaiLuo`）：`config.json`、`sessions.json`、`layouts.json`。`sessions.json` 里每个需求的 `draft` 是四步需求草稿（条目、待处理的改写建议、修订记录），`guide` 是它的纯文本镜像，供后续阶段的提示词使用。
