# 需求讨论改为「需求草稿」（方向 B）

## Context

上一轮把需求讨论做成了双栏工作台，但「问题重复、不像讨论」还在。查真实会话：「需求目标」一步挂了 10 条追问，其中 7 条是同一个决定。根因有四个：一个决定被拆成多条问题；每次提问不带前文；只有是否题、AI 不表态；记的是问答不是结论。

你选定了方向 B「需求草稿」（`release/v1.2/ui/discuss-variants-2/B-需求草稿.html`）：每一步是一份由 MaiLuo 起草、你定稿的需求草稿，问题变成句子里的空槽。本计划把它落进应用，交互照设计稿。

已确认的取舍：
- 「提炼画像」在四步全部定稿后才解锁（没有待确认的方框，也没有待你认可的 AI 条目）。
- 不做旧问答迁移（没有旧数据）。
- 不提交 git；不改呼吸灯效果和数据库设计流程。

## 新的数据模型

每个需求新增 `draft` 字段（落盘），按步骤存：

```
draft[key] = {
  version: 3,
  entries: [{ id, origin: 'me' | 'ai', confirmed, parts: [ { text } | { slot } ] }],
  proposals: { [entryId]: { parts, reason, at } },     // AI 改写建议，等你认可或还原
  objections: [{ entryId, reason, proposalText, at }], // 你还原过的改写，之后每次都带给 AI
  log: [{ v, at, text }]                               // 修订记录，最新在前
}
slot = { question, why?, value?, options: [{ label, desc?, suggested? }], answer? }
```

- `slot.answer` 为空就是「待确认」；`value` 是 AI 的推断值。
- 条目标签由状态算出，不单独存：自己写的 → 来自你的回答；有空槽 → AI 推断 / 待确认；AI 写的没认可 → AI 新增 · 待确认；其余 → 已确认。
- `guide[key]` 不再手写，改成草稿的纯文本镜像（一条一行；没确认的槽位写成「推断值（待确认）」）。`isDiscussionComplete`、步骤条 2/4、`composeRequirementNotes`、数据库表设计的门禁都继续读 `guide`，不用改。
- 旧会话：没有 `draft` 时，把 `guide` 里自己写的几行文字当作第一批条目，旧问答块丢弃，`guide` 由草稿回写。这是为了不让步骤条显示「2/4」而草稿是空的，不是迁移功能。

## 交互（照设计稿）

- 左栏：步骤列表（`N 条 · 待确认 M` / 未起草）、「全部 / 只看待确认」、图例、进度、提炼画像与提示、需求备注 / 需求画像。
- 空步骤：「让 MaiLuo 先起草」「自己写」。
- 草稿：编号条目，槽位是虚线方框；点开浮层（问题、原因、单选项与代价、MaiLuo 建议、其他自填、确定 / 先放着）；Esc 或点外面关闭。
- 悬停条目：「不对」（写原因，MaiLuo 改写后出现新旧对照，认可 / 还原）、「补充」（加一条自己的）。
- 顶部「让 MaiLuo 续写」；进行中是呼吸灯加骨架，按钮变「停止等待」。
- 失败：草稿顶部的出错条（重试 / 取消），内容不变。
- 底部「修订记录（N 版）」折叠。

和设计稿不同的地方：
- 多了「编辑」「删除」（带撤销）两个条目操作，实际使用离不开；带方框的条目不能直接编辑，走「不对」。
- 浮层直接压在下面几行上，不先收起它们。
- 「续写」不限次数；AI 返回空或全是重复时提示「这一步没有要补充的」。
- 数据库表设计的解锁不变，仍是四步都有草稿。

## AI 约定

讨论的提示词仍由渲染进程拼好，经 `terminal:inject` 发出；主进程、终端宿主、提炼画像的提示词都不改。回复改为一段 JSON：

```
{ "entries": [ "一句结论",
    { "parts": [ "部门树默认展开到 ",
        { "question": "默认展开几层？", "why": "…", "value": "第 1 层",
          "options": [{ "label": "只展开第 1 层", "desc": "首屏最快" }, "展开到第 2 层"] },
        "。" ] } ],
  "summary": "这次写了什么" }
```

三种请求用同一个信封：起草（步骤为空）、续写（只补没有的）、改写（`entries[0]` 替换你指出的那条）。

每次都带全量上下文：需求名、四步草稿全文、你对草稿提过的异议。提示词里的硬规则：先写结论；一条规则只写一次，其它步骤已有的不再写；拿不准的在句子里留槽位（2 到 4 个选项，标明推荐项和代价），不写问句。

解析（`parseDraftReply`）：去掉代码围栏，在全文里定位第一个带 `entries` 的 JSON 对象；条目和选项允许是字符串；限制每条不超过 400 字、槽位不超过 3 个、选项不超过 5 个。解析不出就报「模型没有返回可解析的草稿，内容没有变化」。

落地规则：
- 起草：条目放进空步骤。
- 续写：追加为「AI 新增 · 待确认」；和本步已有条目近似（沿用现有的二元组相似度，不低于 0.85）的丢弃。
- 改写：只存为建议，不动原文；认可才替换并记版本，还原则记进 `objections`。
- 你确认槽位、认可改写、点「没问题」、自己写或编辑，都让条目变成「已确认」。
- 任何改动都让 `version` 加一并写一条修订记录。

请求生命周期沿用 `quickAsk`、`beginRequest`、`ownsRequest`：一个需求同时只有一个请求，取消、切换需求、刷新后的迟到结果都不会落地。

## 改动范围

**新增**
- `src/draft.js`：纯函数。`createEmptyDraft` `normalizeDraft` `parseDraftReply` `buildDraftPrompt` `entryText` `draftText` `entryTag` `pendingEntries` `isDraftFinalized` `sameText`。
- `src/components/DraftPane.vue`（右栏）、`DraftEntry.vue`（一条）、`SlotPopover.vue`（槽位浮层）。
- `scripts/draft.test.mjs`。

**重写**
- `src/components/DiscussWorkbench.vue`：左栏改成步骤列表，右栏挂 `DraftPane`；需求备注、需求画像两个视图原样保留。

**删除**
- `src/components/GuideAnswer.vue`、`src/components/QuestionAnswerItem.vue`、`src/feedback.js`、`scripts/feedback.test.mjs`。

**修改**
- `src/store.js`
  - 字段：新增 `draft`；`runningDraft`、`draftFailure` 只在内存里。删除 `guideTextDrafts` `replies` `questionDrafts` `runningQuestionKey` `runningAutoFill` `S.wbNode` `S.questionFocus`。
  - `wireEvents` 的讨论分支（305–355）只保留三种草稿落地；`quickAsk`（712–747）去掉逐题快照；`saveSessionsSnapshot`（407–430）、`createRequirement`（452–490）、`resetWorkflow`（678–707）同步字段。
  - 新增：`draftStep` `retryDraft` `dismissDraftError` `confirmDraftSlot` `addDraftEntry` `editDraftEntry` `removeDraftEntry` `confirmDraftEntry` `acceptDraftRewrite` `rejectDraftRewrite` `selectDraftStep`。
  - 删除：`submitGuideStep` `askFollowUp` `askAutoFillAll` `askGuideDraft` `askBaseDraft` `askQuestionAgain` `saveGuideText` `saveQuestionEdit` `cancelQuestionEdit` `keepQuestionAnswer` `appendQuestionAnswerToGuide(s)` `removeQuestionNode` `undoRemoveQuestionNode` `focusQuestion`，以及逐题草稿、候选、版本号的一组内部函数（200–284、875–1072）。
- `src/session-key.js`：`canonicalizeSessions`（271–326）输出 `draft` 并回写 `guide`；删除 `normalizeReplies` `normalizeQuestionDrafts` `normalizeFillRecords` `upsertAutoFillRecords` `MAX_FOLLOW_UPS` `MAX_AUTO_FILLS`。`migrateRemovedGuideSteps` 保留。
- `src/styles/global.css`：495–648 里属于讨论工作台的 `.wb-*`、`.qa-*` 换成 `dr-*`（亮暗都写，文字不小于 12px）；`.wf-*` 和呼吸灯关键帧不动。
- `package.json`：测试列表里 `feedback.test.mjs` 换成 `draft.test.mjs`。
- 文档：`README.md`（7–9 行、目录说明）、`CLAUDE.md`（第 7 行、数据持久化一节）、`release/v1.2/doc/REQUIREMENTS.md`（§4.3 的 FR-7 到 FR-10、§6，以及第 29、37 行冻结旧契约的条款）。

**测试**
- `scripts/store.test.mjs`：114–569 行的旧问答用例随功能删除；新增起草落地、续写去重、改写认可与还原、确认槽位、增删改条目、解析失败可重试、取消与跨需求迟到结果、落盘字段、提炼画像门禁、重置清空。
- `scripts/sessions.test.mjs`：replies、questionDrafts 的用例换成草稿归一化（坏条目丢弃、上限、旧 guide 文字成为条目）。
- `scripts/ui-regression.mjs`：重写辅助函数（444–679）和依赖工作台的用例（03–10、13–16 系列，约 19 个）；`makeSession`（383–405）改用 `draft`。01、02、11、12 系列不动。夹具 `scripts/fixtures/ui-main.mjs` 不用改，`complete` 已经能回任意文本。

## 实施顺序

1. `src/draft.js` 和 `session-key.js`，配 `draft.test.mjs`、`sessions.test.mjs`。
2. `store.js`：字段、请求、落地、编辑操作，配 `store.test.mjs`。
3. 组件与样式：三个新组件、`DiscussWorkbench.vue`、`global.css`。
4. 删旧代码和旧组件，`npm run build` 通过。
5. 重写 UI 回归用例。
6. 更新文档。
7. 独立代码审查，修完再跑一遍。

## 验收

- 空步骤能「让 MaiLuo 先起草」或「自己写」；起草结果带方框，标签正确。
- 点方框能选、能自填、能先放着；确认后标签和计数即时更新。
- 「不对」后出现新旧对照，认可写进草稿并记版本，还原回到原文。
- 「续写」追加待认可的条目；重复的不会出现。
- 回复解析失败时草稿不变，出错条能重试、能取消。
- 四步都有草稿时数据库表设计解锁；全部定稿时提炼画像解锁，提示和按钮一致。
- 刷新后草稿、建议、修订记录都在；切换需求或刷新后迟到的结果不落地。
- 亮暗主题、长条目、窄窗口下不溢出；呼吸灯在「减少动态效果」下静止。

## 验证步骤

1. `npm run build`
2. `npm test`、`npm run smoke`
3. `node scripts/ui-regression.mjs --build` 全量通过；看 `.verify/ui-regression/<run-id>/screenshots/` 核对亮暗、长条目、窄窗口。
4. 在应用里用真实 AI 走一遍：新建需求，起草，点方框，不对，续写，四步定稿，提炼画像，数据库表设计解锁。这一步需要终端和模型可用，由我启动 `npm run dev` 或你来点。
5. 用 code-reviewer 做独立审查。

**不提交 git；不改呼吸灯效果和数据库设计流程。**