## Context

需求讨论的现有交互（5 张竖排卡片 + 右侧 AI 反馈抽屉）已迭代两轮，用户仍不满意。经四方向并行设计、两轮细化后，用户选定 **方案 C「双栏工作台」**（`release/v1.2/ui/discuss-variants/C-workbench.html`）：左侧是讨论大纲树，右侧一次只处理选中的一条内容。本计划把它落地到应用，交互模型照设计稿，数据层尽量复用现有逻辑。

## 新交互

### 布局
`需求讨论` 页改为两栏（替代 `InterviewTimeline` 卡片列表和右侧 `FeedbackDrawer`）：

```
讨论大纲  x/15 已答 │ 步骤名 · AI 提问 / 等待回复… 取消等待
 ▸ 1 需目标  5/11  │ 需求目标 / 追问 3
   ✓ 引导问题      │ 追问原文（大字）
   ✓ 追问A         │ [回答内容：只读卡 | 编辑框]
   ● 追问B（建议） │ AI 建议：采用 / 保留原答案
   ○ 追问C（待答） │ 上一项   第 3 / 15 项   跳到下一个未答
 ▸ 2 主流程场景 …  │
 ─────────────────│
 ■■□□□ 2/5 步      │
 [✦ 提炼画像]      │
   需求备注 / 需求画像（左栏底部两个固定入口）
```

- **左栏大纲树**：每步可折叠，节点 = 基础回答 + 该步的问答条目（已确认历史问答、AI 提出的缺口/追问、编辑中的草稿，沿用现有合并规则）。状态：已答（绿勾）、待答（虚线）、有待确认 AI 建议（橙点）、AI 回答中（呼吸灯）。底部是 5 格进度、步数、`提炼画像` 按钮和「还差 N 步」提示。
- **右栏编辑区**：只显示选中的节点。已答的默认是只读回看卡（`编辑回答` / `重新问答`），未答的直接是编辑框。整栏滚动，底部导航条「上一项 / 第 N 项 / 跳到下一个未答」。
- **步骤操作条**（编辑区顶部）：当前步骤名、`AI 提问`（主操作）、等待时的「等待回复…」和 `取消等待`。
- **AI 理解**：步骤有回复时，在该步基础回答的编辑区顶部显示一行可展开的「AI 理解」。右侧抽屉整个移除。
- **AI 回答中**：左栏步骤圆标、对应节点和顶部流程条都用现有呼吸灯，编辑区显示「AI 正在回答…」。
- **空步骤**：选中未开始步骤的基础回答时显示引导空状态和 `开始回答`。

### 规则
- 保存：失焦或 `Ctrl+Enter` 保存，`Esc` 还原到最近一次保存的值；切换节点、切换步骤、切换需求时先保存当前编辑。
- `Ctrl+Enter` 保存后跳到下一个未答节点。
- `重新问答` 只在问答条目上提供：请求期间原答案保留，返回后只有一份建议，选 `采用` 或 `保留原答案`。
- 基础回答节点不提供 `重新问答`（设计稿里点了没有效果），改由 `AI 提问` 承担。
- 解锁口径统一：步骤「已覆盖」= 该步 `guide[key]` 有内容（基础回答或已确认问答）。进度提示、`提炼画像` 按钮和「数据库表设计」的解锁都用这一个口径，与现有 `isDiscussionComplete` 一致，修掉设计稿里提示和按钮对不上的问题。

### 与设计稿的差异（本版不做）
- **快捷回答短句按钮**：演示稿里是写死的文案，应用里没有数据来源，本版不做（询问未得到答复，按此处理；要的话可后续让 AI 随追问给出候选）。
- **「结论冲突」状态**、**「更新于 时间」标签**：现有数据和 AI 约定里没有对应内容，不做。
- 演示专用部分（方案说明面板、演示状态下拉、演示数据脚注、固定画布）不进入应用。

## 修改范围

- **新增 `src/components/DiscussWorkbench.vue`**：两栏布局、大纲树、步骤操作条、节点编辑区、底部导航；承载原 `InterviewTimeline.vue` 的步骤派生（`steps`、`questions` 合并、`done`、`state`）、提炼画像和画像展示。
- **删除 `src/components/InterviewTimeline.vue`、`src/components/FeedbackDrawer.vue`**。
- **`src/components/DetailPanel.vue`**：挂载 `DiscussWorkbench`，去掉抽屉挂载和 `.drawer-open` 逻辑；流程条「需求讨论」上加 `N/5` 计数。
- **`src/components/GuideAnswer.vue`、`QuestionAnswerItem.vue`**：作为节点正文继续使用，改由工作台控制「只读 / 编辑」初始状态，补 `保存并跳下一项` 的键盘行为，换成工作台样式类。保留 owner/claudeId 绑定和所有保存路径。
- **`src/store.js`**：新增节点选中状态（`guideStep` + 当前节点，切换需求时重置）和「下一个未答节点」的计算；移除 `S.feedbackKey` 的打开调用和主回复到达时自动打开抽屉的行为。
- **`src/styles/global.css`**：新增 `wb-*` 工作台样式（令牌按设计稿映射到现有变量，亮暗主题都覆盖，保留呼吸灯的 reduced-motion 处理）；删除 `.iv-card*`、`.feedback-drawer`、`.fd-slide*` 及已无引用的 `.fd-progress*`、`.iv-point*` 等遗留样式。`.wf-*` 不动。
- **测试**：`scripts/ui-regression.mjs` 中依赖卡片和抽屉选择器的用例（03、04、05 系列、06、07-duplicate、08、10、13、14、16）改为按「左栏选节点 → 右栏编辑」操作；新增用例覆盖节点导航、快捷键、空状态、门禁口径。`scripts/store.test.mjs` 中抽屉相关断言同步调整。

## 复用（不重写）
- `src/feedback.js`：`parseFeedback`、`questionKey`、`visibleFeedbackItems`、`draftFreeText`、`replaceDraftFreeText`、`rewriteDraftAnswer`。
- `src/store.js`：`saveGuideText`、`saveQuestionEdit`、`cancelQuestionEdit`、`askQuestionAgain`、`appendQuestionAnswerToGuide`、`keepQuestionAnswer`、`submitGuideStep`、`runStage('digest')`、`cancelAnalysis`，以及 `quickAsk` 的版本快照和 `questionRevisions` 迟到结果防护。
- `src/session-key.js`：`GUIDE_STEPS`、`isDiscussionComplete`、canonicalize。会话数据结构和持久化白名单不变。

## 验收
- 左栏任一节点都能点开，右栏内容与节点一致；进度、计数、状态图标随保存即时更新。
- 未答节点直接可写；已答节点只读回看，可进入编辑；失焦保存、`Esc` 还原、`Ctrl+Enter` 保存并跳下一项、清空不删除已有答案。
- 重新问答期间原答案保留且节点有呼吸灯；返回后只有一份建议，采用或保留都正确；保存或放弃后迟到的 AI 结果被丢弃。
- 五步覆盖后 `提炼画像` 可用，流程条「数据库表设计」解锁，提示文案与按钮状态一致。
- 刷新后草稿、候选、历史问答都能恢复；切换步骤或需求不串写；另一需求的结果不会显示。
- 亮暗主题、长答案、窄窗口下两栏不溢出、不遮挡。

## 验证步骤
1. `npm run build`
2. `npm test`、`npm run smoke`
3. `node scripts/ui-regression.mjs` 全量通过；查看 `.verify/ui-regression/<run-id>/` 截图核对亮暗主题、长答案、窄窗口。
4. `npm run dev` 手动走一遍：空需求开始 → 写基础回答 → AI 提问 → 逐条回答 → 重新问答 → 采用/保留 → 提炼画像 → 进入数据库表设计。
5. 独立代码审查并修复发现。

**不提交 git；不改呼吸灯效果和数据库设计流程。**