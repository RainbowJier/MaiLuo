# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**MaiLuo** (脉络) is an Electron desktop workbench driven by the local `claude` CLI. **Only 需求讨论 (`discuss`) is currently enabled** (v1.0 scope: `ENABLED_STAGES = ['discuss']`). Its UI is a five-question timeline with per-question AI replies, a collapsible requirement sidebar, and a resizable bottom native-terminal drawer; the stage stepper/tab bar stays hidden while a single stage is open. The remaining workflow stages (`bizFlow`, `apiFlow`, `tasks`, `implement`) and existing artifacts stay in the engine/data model but must not be re-enabled without an explicit request.

The full retained workflow is:

1. **需求讨论 (`discuss`)** — Guided requirement questions plus free-form discussion in the embedded native Claude Code terminal (the only stage exposed in the v1.0 UI)
2. **业务流程 (`bizFlow`)** — Read-only extraction of end-to-end business nodes/edges + layered ECharts graph + Actor confirmation gate (supports looping back to discussion). Engine/data model retained; UI branch removed in v1.0
3. **接口节点流程图 (`apiFlow`)** — Read-only design/trace of per-API frontend→backend chains (`functions` contract) + ECharts graph + confirmation gate
4. **拆分任务 (`tasks`)** — Read-only decomposition into parallelizable tasks with non-overlapping `files`, `deps`, and `accept` criteria
5. **功能实现 (`implement`)** — Route A orchestration inside the main TUI session using native subagents (`Agent`) in parallel, returning an implementation summary contract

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
4. **Timeouts**: Design stages (`bizFlow`, `apiFlow`, `tasks`) use a 15-minute timeout; `implement` uses a 60-minute timeout.
5. **Rendering**: `DetailPanel.vue` renders the workflow stepper (only when more than one stage is enabled), confirmation gates, ECharts graphs (`ChainGraph.vue` + `chain.js` lane/chain layout for `apiFlow`), task cards, and implementation summaries. The `bizFlow` template branch was removed for v1.0; its builder (`buildBizFlowGraph`) and CSS remain for a future re-enable.

### Directory Structure

```
electron/
  main/
    index.mjs         Window lifecycle, IPC handlers, dev eval harness
    analyzer.mjs      5-stage prompt builders, JSON extraction & normalization
    terminal-host.mjs PTY host: native claude TUI + session-jsonl watcher
    project.mjs       Project root frontend/backend subdirectory detection
    persist.mjs       Atomic JSON persistence (config, sessions, layouts)
    child-env.mjs     Strips inherited Claude child-session env markers
  preload/
    index.mjs         contextBridge API exposed to renderer

src/
  main.js             Vite entry point
  App.vue             Shell: collapsible Sidebar drawer + main-stack (DetailPanel over bottom terminal drawer)
  store.js            Reactive workflow state (`sidebarOpen`, `terminalOpen`, `terminalHeight`, stage/gate logic)
  session-key.js      Requirement model, `WORKFLOW_STAGES` / `ENABLED_STAGES` gate, guide steps & profile
  chain.js            ECharts data builders (`buildBizFlowGraph`, `buildAllGraph`, `buildFnGraph`)
  components/
    Sidebar.vue       Requirement list drawer (create/rename/delete/switch, collapses via ☰)
    DetailPanel.vue   Header (☰ + title) + stage router; renders InterviewTimeline for `discuss`
    InterviewTimeline.vue  Q&A timeline: current step edits in place; each step has an AI-reply chip
    FeedbackDrawer.vue     Right-side slide-out drawer: parsed AI reply (理解/缺口/追问) + per-item actions
    AgentTerminal.vue Bottom terminal drawer (drag top edge to resize, click header to collapse)
    ClaudeTerminal.vue xterm.js embed of the native claude TUI
    ContextUsageBar.vue  Rectangular context-usage bar in the terminal header (80px fill bar, green/amber/red tiers, hover shows token details; follows the active session)
    ChainGraph.vue    ECharts graph (`bizFlow` & `apiFlow`) with drag & saved layouts
    ChainCard.vue     Collapsible API chain cards
    ConfigModal.vue   Project root / frontend / backend editor

scripts/
  analyzer.test.mjs   Stage prompt/extractor/normalizer tests
  chain.test.mjs      ECharts builders & tooltip XSS escaping tests
  sessions.test.mjs   Requirement session canonicalization tests
  store.test.mjs      Store stage transition & event attribution tests
  terminal-host.test.mjs PTY host & jsonl side-channel tests
  smoke.mjs           5-stage contract smoke check
```

## Data Persistence

State is saved under `app.userData` (`%APPDATA%\MaiLuo` on Windows):
- `config.json`: `{ root, frontend, backend }`
- `sessions.json`: `{ sessions, activeId }` with per-requirement `stage` and `stages.{bizFlow,apiFlow,tasks,implement}`
- `layouts.json`: ECharts node positions keyed by `<claudeId>|bizFlow` or `<claudeId>|apiFlow|<fn>`
