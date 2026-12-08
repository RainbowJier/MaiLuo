# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**MaiLuo** (脉络) is an Electron desktop workbench driven by the local `claude` CLI. **Two stages are enabled (v1.2 scope: `ENABLED_STAGES = ['discuss', 'dbDesign']`)**: 需求讨论 (`discuss`) — a draft workbench where each of the four guide steps is a requirement draft that MaiLuo writes (draft / continue / rewrite) and the user finalizes, with a collapsible requirement sidebar and a resizable bottom native-terminal drawer — and 数据库表设计 (`dbDesign`) — a second tab that generates a table-design contract (tables / fields / indexes / relations, **no physical foreign keys** by project convention) with an ER canvas, table list/detail editing, natural-language 调整设计 with a change summary, MySQL/PostgreSQL DDL preview + export, and a confirmation gate. The remaining workflow stages (`bizFlow`, `apiFlow`, `tasks`, `implement`) and existing artifacts stay in the engine/data model but must not be re-enabled without an explicit request. Spec + static demo: `release/v1.2/`.

The full retained workflow is:

1. **需求讨论 (`discuss`)** — Four steps (需求目标 / 主流程场景 / 异常与边界 / 非功能约束), each a numbered requirement draft. MaiLuo seeds an empty step, continues a drafted one and rewrites an entry the user calls wrong; uncertain points stay as dashed boxes (slots) inside the sentence for the user to confirm. The result is a finished requirement text, not a Q&A thread.
2. **数据库表设计 (`dbDesign`, v1.2)** — Read-only extraction of a table-design contract (`tables`/`fields`/`indexes`/`relations`, relations are logical only — no physical FK) rendered by `src/components/db/*` (ER canvas, table list/detail with light manual edits, 调整设计 + change summary, DDL preview/export) with a confirmation gate; pure helpers live in `src/db-design.js`
3. **业务流程 (`bizFlow`)** — Read-only extraction of end-to-end business nodes/edges + layered ECharts graph + Actor confirmation gate (supports looping back to discussion). Engine/data model retained; UI branch removed in v1.0
4. **接口节点流程图 (`apiFlow`)** — Read-only design/trace of per-API frontend→backend chains (`functions` contract) + ECharts graph + confirmation gate
5. **拆分任务 (`tasks`)** — Read-only decomposition into parallelizable tasks with non-overlapping `files`, `deps`, and `accept` criteria
6. **功能实现 (`implement`)** — Route A orchestration inside the main TUI session using native subagents (`Agent`) in parallel, returning an implementation summary contract

## Development Commands

```bash
# Install dependencies (Node.js 20+; requires 'claude' CLI installed locally)
npm install

# Development mode (Vite HMR for renderer + Electron main process reload)
npm run dev

# Build to out/ (transpiles main/preload/renderer)
npm run build

# Run the built binary
npm run preview

# Unit tests (node:test)
npm test

# Local smoke check (prompt/extract/normalize contracts; no real model call)
npm run smoke

# Isolated native Electron UI regression (builds first; mocked terminal, no real userData)
npm run test:ui
```

The UI runner uses the real built renderer/preload in a separate Electron fixture. It drives mouse/keyboard/drag interactions, writes findings and screenshots under `.verify/ui-regression/<run-id>/`, and never loads the production main process or launches `claude`. After a build, individual cases can be rerun with `node scripts/ui-regression.mjs --only=crud --only=digest`.

## Architecture

### High-Level Flow

1. **Requirement Session**: Each requirement in the sidebar owns one `--session-id <uuid>` (resumed via `--resume` when the transcript exists).
2. **Native Terminal**: `terminal-host.mjs` spawns the native `claude` executable in a PTY (`node-pty`/ConPTY) with `--dangerously-skip-permissions`, rendered in `xterm.js` (`ClaudeTerminal.vue`).
3. **Stage Trigger & Side-channel Extraction**: Clicking a stage action injects a bracketed-paste prompt with a unique marker into the TUI, tails `~/.claude/projects/<munged-cwd>/<session-id>.jsonl`, waits for `end_turn` after the marker, and extracts/normalizes the stage JSON via `analyzer.mjs` (`extractStageJson` / `normalizeStageContract`).
4. **Timeouts**: Design stages (`dbDesign`, `bizFlow`, `apiFlow`, `tasks`) use a 15-minute timeout; `implement` uses a 60-minute timeout.
5. **Rendering**: `DetailPanel.vue` renders the workflow stepper (only when more than one stage is enabled), confirmation gates, ECharts graphs (`ChainGraph.vue` + `chain.js` lane/chain layout for `apiFlow`), task cards, and implementation summaries. The `bizFlow` template branch was removed for v1.0; its builder (`buildBizFlowGraph`) and CSS remain for a future re-enable.

### Directory Structure

```
electron/
  main/
    index.mjs         Window lifecycle, trusted IPC handlers, navigation guards, opt-in dev eval harness
    analyzer.mjs      6-stage prompt builders, JSON extraction & normalization
    terminal-host.mjs PTY host: native claude TUI + session-jsonl watcher
    project.mjs       Project root frontend/backend subdirectory detection
    json-store.mjs    Pure serialized atomic JSON store with corruption backup & flushAll
    persist.mjs       Electron userData wrapper over json-store.mjs (config, sessions, layouts)
    child-env.mjs     Strips inherited Claude child-session env markers
  preload/
    index.mjs         contextBridge API exposed to renderer

src/
  main.js             Vite entry point
  App.vue             Shell: collapsible Sidebar drawer + main-stack (DetailPanel over bottom terminal drawer)
  store.js            Reactive workflow state (`sidebarOpen`, `terminalOpen`, `terminalHeight`, stage/gate logic) and the draft request lifecycle
  session-key.js      Requirement model, `WORKFLOW_STAGES` / `ENABLED_STAGES` gate, guide steps (`GUIDE_STEPS`), profile, `canonicalizeSessions`
  draft.js            Pure requirement-draft helpers: normalization, reading a draft as text, reply parsing, prompt building, near-duplicate detection
  chain.js            ECharts data builders (`buildBizFlowGraph`, `buildAllGraph`, `buildFnGraph`)
  db-design.js        Pure dbDesign helpers: DDL builder (MySQL/PostgreSQL, no physical FK), diff/change marks, markdown, ER row/layout math
  components/
    Sidebar.vue       Requirement list drawer (create/rename/delete/switch, collapses via ☰)
    DetailPanel.vue   Header (☰ + title) + workflow stepper + stage router; renders DiscussWorkbench for `discuss`
    DiscussWorkbench.vue  需求讨论 two-column workbench: left step list (counts, 待确认 filter, gates), right DraftPane / notes / profile
    DraftPane.vue     One step's draft: header actions, error bar, entries, busy states, revision log
    DraftEntry.vue    One numbered sentence: boxes, tag, hover actions (不对 / 补充 / 没问题 / 编辑 / 删除), rewrite comparison, inline editors
    DraftParts.vue    Render helper for the pieces of a sentence (text, confirmed value, open box)
    SlotPopover.vue   The popover behind a dashed box: question, why, options with costs, suggestion, free text
    AgentTerminal.vue Bottom terminal drawer (drag top edge to resize, click header to collapse)
    ClaudeTerminal.vue xterm.js embed of the native claude TUI
    ContextUsageBar.vue  Rectangular context-usage bar in the terminal header (80px fill bar, green/amber/red tiers, hover shows token details; follows the active session)
    ChainGraph.vue    ECharts graph (`bizFlow` & `apiFlow`) with drag & saved layouts
    ChainCard.vue     Collapsible API chain cards
    db/                数据库表设计 tab (v1.2): DbDesignPanel.vue (orchestrator), DbErGraph.vue (SVG ER canvas: zoom/pan/drag/resize/fullscreen, saved layouts), DbTableList.vue, DbTableDetail.vue (inline edits), DbDdlPanel.vue (preview/export)
    ConfigModal.vue   Project root / frontend / backend editor

scripts/
  main-utils.test.mjs Pure main-process utilities tests (json-store, project detection, child-env)
  analyzer.test.mjs   Stage prompt/extractor/normalizer tests
  db-design.test.mjs  DDL / diff / ER layout unit tests (src/db-design.js)
  chain.test.mjs      ECharts builders & tooltip XSS escaping tests
  sessions.test.mjs   Requirement session canonicalization tests (incl. draft normalization)
  draft.test.mjs      Requirement draft helpers: slots, parsing, prompts, tags (src/draft.js)
  store.test.mjs      Store stage transition, request attribution & draft landing tests
  terminal-host.test.mjs PTY host & jsonl side-channel tests
  smoke.mjs           6-stage contract smoke check
  ui-regression.mjs    Native Electron UI regression (+ fixtures/ui-main.mjs, a mock main process)
```

### 需求讨论：需求草稿（discuss）

The discussion is a set of drafts, not a Q&A log. Each requirement carries `draft[stepKey]` (entries, proposals, objections, log) and `guide[stepKey]`, a plain-text mirror rebuilt from the draft on every change and on load.

- **Model** (`src/draft.js`, pure): an entry is `{ id, origin: 'me' | 'ai', confirmed, parts }` where a part is `{ text }` or `{ slot }`; a slot is `{ question, why?, value?, options, answer }` and is open while `answer` is empty. Tags (来自你的回答 / AI 推断 / 待确认 / AI 新增 · 待确认 / AI 改写 · 待你确认 / 已确认) are computed from state, never stored.
- **Requests** (`src/store.js`): `draftStep(key, 'seed' | 'continue' | 'rewrite')` builds the prompt in the renderer with `buildDraftPrompt` (full context every time: requirement name, notes, all four drafts, rejected rewrites) and sends it through `quickAsk` → `terminal:inject`. The reply is a JSON envelope `{ entries, summary }` parsed by `parseDraftReply`; the `discussion` branch of `wireEvents` lands it through `applyDraftReply`. One request per requirement; cancel, switching requirements and reloads never let a late reply land.
- **Landing rules**: seed fills an empty step; continue appends only what the step does not already say (Dice bigram similarity ≥ 0.85 counts as the same sentence) as unconfirmed `AI 新增`; rewrite is stored as a proposal and replaces the entry only when the user accepts (rejecting records an objection that later prompts carry). Every change bumps `version` and writes the revision log.
- **Gates**: 数据库表设计 unlocks when all four steps have a draft (`isDiscussionComplete`, unchanged, reads `guide`). 提炼画像 unlocks only when every step is finalized (`isDraftFinalized`: no open boxes, no unconfirmed AI entries, no pending proposal); `digestBlockReason` is the single source for the hint, the button and the store-level guard.
- **Terminal errors** of a draft request are shown on an error bar inside the step (`session.draftFailure`, in memory only) with 重试 / 取消 instead of the global error line.

## Data Persistence

State is saved under `app.userData` (`%APPDATA%\MaiLuo` on Windows):
- `config.json`: `{ root, frontend, backend }`
- `sessions.json`: `{ sessions, activeId }` with per-requirement `stage`, `stages.{dbDesign,bizFlow,apiFlow,tasks,implement}`, `guide` (plain-text mirror) and `draft` (the requirement drafts: per step `version`, `entries`, `proposals`, `objections`, `log`). In-flight state (`runningRequestId`, `runningDraft`, `draftFailure`) is never persisted and is cleared on load.
- `layouts.json`: node positions keyed by `<claudeId>|bizFlow`, `<claudeId>|apiFlow|<fn>`, or `<claudeId>|dbDesign` (ER canvas: `{ [tableId]: { x, y, w?, h? } }`)
