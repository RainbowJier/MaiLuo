# CLAUDE.md

Development guidance for contributors working in this repository.

## Project Overview

**MaiLuo** (脉络) is an Electron desktop workbench driven by the local Pi CLI. Its v2 daemon handles Pi JSON events, artifact validation and repair, DAG lineage, SQLite WAL persistence and workspace indexing.

**Two stages are enabled in the v1.3.0 UI (`ENABLED_STAGES = ['discuss', 'dbDesign']`)**:
- **需求讨论 (`discuss`)** — A two-column workbench: free discussion and a single key decision on the left; a versioned, editable Markdown requirement document on the right. Decisions retain confirmed, deferred, excluded, open and suggested states. Document confirmation unlocks database design. A collapsible requirement sidebar and resizable bottom terminal drawer remain available.
- **数据库表设计 (`dbDesign`)** — A second tab that generates a table-design contract (tables / fields / indexes / relations, **no physical foreign keys** by project convention) with an interactive SVG ER canvas, table list/detail editing with undo/redo & revision rollback, natural-language 调整设计 with a change summary, an 8-rule static linter, full + incremental migration DDL preview (MySQL 8.0 / PostgreSQL 16, Flyway naming) + export, upstream staleness detection, and a confirmation gate.

The remaining workflow stages (`bizFlow`, `apiFlow`, `tasks`, `implement`) and existing artifacts stay in the engine/data model but must not be re-enabled in the UI without an explicit request. Spec + static demo: `release/v1.3.0/`.

The full retained workflow is:

1. **需求讨论 (`discuss`)** — Free conversation, a single important decision card, scenario exploration, and a Markdown document. Document history snapshots both the text and decisions; the user confirms the current document before table design.
2. **数据库表设计 (`dbDesign`, v1.2 + v2 upgrades)** — Read-only extraction of a table-design contract (`tables`/`fields`/`indexes`/`relations`, relations are logical only — no physical FK) rendered by `src/components/db/*` (ER canvas, table list/detail with manual edits + undo/redo, 调整设计 + change summary, 8-rule static linter, full & incremental ALTER migration DDL preview/export with Flyway naming) with a confirmation gate; pure helpers live in `src/db-design.js`.
3. **业务流程 (`bizFlow`)** — Read-only extraction of end-to-end business nodes/edges + layered SVG graph (`UnifiedGraphCanvas.vue` + `src/graph-layout.js`, zero ECharts dependency) + Actor confirmation gate (supports looping back to discussion). Engine/data model retained; UI branch removed in v1.0.
4. **接口节点流程图 (`apiFlow`)** — Read-only design/trace of per-API frontend→backend chains (`functions` contract) + SVG graph (`UnifiedGraphCanvas.vue` + `src/chain.js`) + confirmation gate.
5. **拆分任务 (`tasks`)** — Read-only decomposition into parallelizable tasks with non-overlapping `files`, `deps`, and `accept` criteria, with critical-path task DAG rendering (`buildTaskDagGraph` in `src/graph-layout.js`).
6. **功能实现 (`implement`)** — Retains the implementation summary contract. MaiLuo provides task scheduling in `daemon/task-runner.mjs` and optional Git worktree isolation in `daemon/worktree.mjs`.

## Development Commands

Use Node.js >=22.19.0 for Pi 1.10.0. The standalone daemon also requires built-in `node:sqlite`.

```bash
node --version
npm install -g @earendil-works/pi-coding-agent@1.10.0
pi --version
pi
```

Configure the provider in Pi using `/login` where supported or the provider's API key. Select a model with `/model` and verify that it answers a prompt. Make sure MaiLuo and the daemon inherit any required environment variables.

`electron/main/agent-runtime.mjs` looks for `pi` on `PATH` by default. Set `MAILUO_PI_BIN` to the absolute path of a Pi executable or its `.js` / `.mjs` entry point. JS entry points and Windows npm shims use `MAILUO_PI_NODE`, an optional absolute path to the Node executable that otherwise defaults to Node on `PATH`. Restart MaiLuo and any running daemon after changing these variables.

```bash
# Install project dependencies
npm install

# Development mode (Vite HMR for renderer + Electron main process reload)
npm run dev

# Build to out/ (transpiles main ESM, sandboxed CJS preload out/preload/index.cjs, and CSP-hardened renderer)
npm run build

# Run the built binary
npm run preview

# Rebuild node-pty native addon against Electron 33.4.11 if needed
npm run rebuild:pty

# Run standalone v2 SQLite + JSON-RPC/SSE daemon (uses built-in node:sqlite)
npm run daemon

# Unit tests (14 node:test suites)
npm test

# Local smoke check (6-stage prompt/extract/normalize contracts; no real model call)
npm run smoke

# Offline golden evaluation suite against vue-spring-demo contracts & draft dedup
npm run eval

# Isolated native Electron UI regression (builds first; mocked terminal, no real userData)
npm run test:ui
```

The UI runner uses the real built renderer/preload in a separate Electron fixture. It drives mouse/keyboard/drag interactions, writes findings and screenshots under `.verify/ui-regression/<run-id>/`, and never loads the production main process or launches `pi`. After a build, individual cases can be rerun with `node scripts/ui-regression.mjs --only=crud --only=digest`.

## Architecture

### Security & Electron Shell Posture

- **Renderer Isolation & Sandboxing**: `BrowserWindow` runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and loads the CJS preload bundle `out/preload/index.cjs` (built from `electron/preload/index.mjs` via `electron.vite.config.mjs`). Production builds inject a strict Content-Security-Policy (`script-src 'self'`, `object-src 'none'`, `form-action 'none'`).
- **IPC & Navigation Guards**: Every privileged IPC channel goes through `handleTrusted` verifying `event.sender === win.webContents` and `event.senderFrame === win.webContents.mainFrame`. New window creation is denied (`setWindowOpenHandler`), and `will-navigate` / `will-redirect` block untrusted URLs. The `.verify/eval.js` dev eval harness is strictly opt-in (`MAILUO_DEV_EVAL=1` and unpackaged only).
- **Single-Instance Lock**: Enforced via `app.requestSingleInstanceLock()` by default (opt-out only via `MAILUO_ALLOW_MULTI_INSTANCE=1`).
- **Rotating Redacted Logger (`electron/main/logger.mjs`)**: Appends structured JSONL logs daily to `userData/logs/mailuo-YYYY-MM-DD.jsonl` (7-day retention, never truncates prior logs on startup; unpackaged dev builds mirror readable lines to `.verify/renderer.log`). `app:exportDiagnostics` exports recent log bundles after redacting home directory paths, OS user segments, Bearer/Authorization headers, and API keys/tokens.
- **Optional Lazy `node-pty` + Native External Terminal**: `node-pty` is loaded lazily on first embedded PTY request (`ensureNodePty()` in `electron/main/index.mjs`) so a missing or unbuilt native binary never prevents MaiLuo from launching. Users can also open the active Pi session in a native external terminal (`terminal:openExternal`: Windows Terminal `wt.exe` / PowerShell `-EncodedCommand`, macOS `Terminal.app`, or Linux terminal emulators).

### High-Level Flow

1. **Requirement sessions** retain the legacy `claudeId` field for session and layout keys. `pi --session-id <uuid>` opens an existing Pi session or creates one with that ID. Existing MaiLuo documents, decisions and artifacts remain available. Pi does not import Claude Code transcripts.
2. **Execution paths**
   - **Interactive terminal** (`electron/main/terminal-host.mjs`) runs Pi in a PTY rendered by `xterm.js` in `ClaudeTerminal.vue`. The embedded terminal, including discussion prompts sent via `terminal:inject`, and the external terminal use Pi's default tool permissions. They can write files and run commands. The host marks injected prompts and watches `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<sessionId>.jsonl` by default. After the matching user message, an assistant `stopReason` other than `toolUse` or `pending` ends the turn.
   - **Daemon bridge** (`electron/main/daemon-bridge.mjs`) reuses a compatible daemon via `userData/daemon.lock` or starts `daemon/index.mjs` with a host Node supporting `node:sqlite`. It forwards SSE updates as `run:event` and falls back to an in-process memory store if the runtime is unavailable or startup fails.
   - **Headless stages** (`daemon/agent-provider.mjs`) pipe prompts to `pi --mode json` over stdin. The daemon maps `none` to `--no-tools` and restricts read-only stages such as `dbDesign` to `--tools read,find,grep` or a narrower policy. These restrictions apply only to daemon runs.
   - **Result validation** uses `message_end` for assistant output and `agent_settled` for the outcome. A zero exit code alone cannot establish success. The JSON lines describe events. MaiLuo separately extracts the artifact, checks its schema (`shared/contracts.mjs`), runs applicable domain checks (`lintDbDesign`) and requests up to two repair rounds by default (`daemon/task-runner.mjs`).
3. **Timeouts**: Design stages (`dbDesign`, `bizFlow`, `apiFlow`, `tasks`) use a 15-minute timeout; `implement` uses a 60-minute timeout.
4. **Artifact DAG & Context Compilation**: `shared/artifact-dag.mjs` hashes canonical stage outputs (SHA-256) and computes upstream/downstream staleness (`computeStageStaleness`), driving the stale-banner in `DetailPanel.vue`. `shared/context-compiler.mjs` compiles structured draft decisions, upstream stage contracts (explicitly feeding `dbDesign` downstream and `existingSchema` into `dbDesign`), and enforces deterministic token budgets.
5. **Rendering (Zero ECharts Dependency)**: `DetailPanel.vue` renders the workflow stepper (when more than one stage is enabled), `RunProgressBar.vue` (v2 run FSM status), upstream stale banners, confirmation gates, task cards, implementation summaries, and interactive SVG graphs via `UnifiedGraphCanvas.vue` + `src/graph-layout.js` (`ChainGraph.vue` wraps `UnifiedGraphCanvas.vue` using `src/chain.js` data builders for `bizFlow`/`apiFlow` and `buildTaskDagGraph` for `tasks`). `DbErGraph.vue` renders the dedicated interactive SVG ER diagram for `dbDesign`.

### Directory Structure

```
electron/
  main/
    index.mjs          Window lifecycle, sandboxed BrowserWindow, single-instance lock, trusted IPC, lazy node-pty, external terminal launcher, opt-in dev eval harness
    daemon-bridge.mjs  Bridges Electron IPC (run:*, revision:*, workspace:index, repo:export, daemon:status) to detached SQLite daemon with automatic in-process fallback
    analyzer.mjs       6-stage prompt builders, JSON extraction & normalization
    agent-runtime.mjs  Shared Pi executable resolution and session file discovery
    terminal-host.mjs  PTY host for the native Pi TUI and session JSONL watcher
    logger.mjs         Daily-rotating structured JSONL logger (7-day retention) & sensitive-data redacting diagnostics exporter
    project.mjs        Project root frontend/backend subdirectory detection
    json-store.mjs     Pure serialized atomic JSON store with corruption backup & flushAll
    persist.mjs        Electron userData wrapper over json-store.mjs (config, sessions, layouts)
    child-env.mjs      Strips inherited Claude child-session env markers
  preload/
    index.mjs          contextBridge API exposed to renderer (compiled to CJS out/preload/index.cjs for sandbox: true)

shared/
  contracts.mjs        Zero-dep composable schema engine, STAGE_REGISTRY / STAGE_ORDER, stage contract schemas & validators, JSON Schema export
  artifact-dag.mjs     Isomorphic ARTIFACT_DAG, deterministic canonical JSON + SHA-256 hashing, lineage & staleness computation
  context-compiler.mjs Deterministic token estimator, structured draft decision compiler & priority-budgeted upstream context compiler

daemon/
  index.mjs            Standalone daemon CLI entrypoint (`npm run daemon`), lockfile management, SQLite init & v1.2 JSON migration, graceful shutdown
  stage-runner.mjs     Stage execution orchestrator combining context compilation, schema validation, domain linting, auto-repair & revision commits
  agent-provider.mjs   Headless `pi --mode json` provider (stdin prompts, tool policy mapping, event parser, process-tree kill, mock provider)
  task-runner.mjs      Bounded concurrent task runner pool, conflict policy, Layer-2 schema + Layer-3 lint verification & automated repair loop
  worktree.mjs         Git worktree manager (`.mailuo-worktrees/`) for isolated implementation, porcelain status, diff extraction & file-scope enforcement
  sqlite-store.mjs     Built-in `node:sqlite` WAL store (7 tables, monotonic ULIDs, immutable revisions + non-destructive rollback, v1.2 JSON migration with backup-v1/)
  repo-sync.mjs        Opt-in Git-friendly `.mailuo/reqs/<slug>/` export (`spec.json`, `spec.md`, `db-design.json`, `schema.sql`, `migration.sql`, `.hashes.json`) & external edit detection
  server.mjs           Zero-dep local HTTP / JSON-RPC 2.0 / SSE server (Named Pipe / Unix socket / loopback TCP) with constant-time token auth & Origin guard
  client.mjs           Zero-dep daemon client for JSON-RPC calls & SSE run-event streaming
  workspace-indexer.mjs Multi-stack / monorepo detector (`indexWorkspace`), Git HEAD reader, existing schema parser (SQL, Prisma, JPA, MyBatis-Plus) & route scanner (Spring/Express/NestJS/FastAPI)

src/
  main.js              Vite entry point
  App.vue              Shell: TitleBar + collapsible Sidebar drawer + main-stack (DetailPanel over bottom terminal drawer) + ToastStack + ConfigModal
  store.js             Reactive workflow state (`sidebarOpen`, `terminalOpen`, `terminalHeight`, stage/gate logic, draft lifecycle, v2 run FSM map, dbDesign undo/redo & staleness)
  stores/
    run-fsm.js         Pure AI run lifecycle FSM (`idle | queued | running | validating | repairing | canceling | completed | failed | canceled`)
    undo-stack.js      Pure command-pattern undo/redo stack (`createUndoStack`, used by dbDesign edits)
    stage-plugins.js   Pure stage plugin registry (`STAGE_PLUGINS`, dependency metadata, `canEnter` gates & stepper badges)
  session-key.js       Requirement model, `WORKFLOW_STAGES` / `ENABLED_STAGES` gate, guide steps (`GUIDE_STEPS`), profile, `canonicalizeSessions`
  discussion.js        v1.3.0 discussion data, legacy migration, decision memory, version snapshots, prompt and reply handling
  draft.js             Legacy requirement-draft helpers retained for migration and compatibility
  chain.js             Pure graph data builders (`buildBizFlowGraph`, `buildAllGraph`, `buildFnGraph`) & tooltip text escaping (no ECharts dependency)
  graph-layout.js      Zero-dep layered DAG / swimlane layout (`layoutLayeredGraph`), Bezier/loop edge router (`routeEdgePath`) & task DAG builder (`buildTaskDagGraph`)
  db-design.js         Pure dbDesign helpers: full & incremental migration DDL (`buildDdl`, `buildMigrationDdl`, MySQL/PostgreSQL, zero physical FKs), Flyway naming (`flywayMigrationName`), 8-rule static linter (`lintDbDesign`), diff/change marks, Markdown & ER layout math
  theme.js             Light/dark theme & View Transition toggle
  components/
    Sidebar.vue        Requirement list drawer (create/rename/delete/switch, collapses via ☰)
    DetailPanel.vue    Header (☰ + title) + workflow stepper + RunProgressBar + upstream stale banner + stage router
    RunProgressBar.vue Live v2 run progress bar (FSM phase badge, active tool call summary, token usage, cancel)
    DiscussWorkbench.vue  需求讨论 two-column workbench: discussion and decision records on the left, versioned document on the right; discussion/ contains the document and safe Markdown renderer
    DraftPane.vue      One step's draft: header actions, error bar, entries, busy states, revision log
    DraftEntry.vue     One numbered sentence: boxes, tag, hover actions (不对 / 补充 / 没问题 / 编辑 / 删除), rewrite comparison, inline editors
    DraftParts.vue     Render helper for the pieces of a sentence (text, confirmed value, open box)
    SlotPopover.vue    The popover behind a dashed box: question, why, options with costs, suggestion, free text
    AgentTerminal.vue  Bottom terminal drawer (drag top edge to resize, click header to collapse, open external terminal & export redacted diagnostics)
    ClaudeTerminal.vue xterm.js embed of the native Pi TUI (legacy filename)
    ContextUsageBar.vue  Rectangular context-usage bar in the terminal header (80px fill bar, green/amber/red tiers, hover shows token details; follows the active session)
    ChainGraph.vue     Interactive SVG graph wrapper over `UnifiedGraphCanvas.vue` (`bizFlow`, `apiFlow`, `tasks`) with drag & saved layouts
    ChainCard.vue      Collapsible API chain cards
    graph/
      UnifiedGraphCanvas.vue  Unified interactive SVG graph canvas (pan/zoom/drag/hover highlight, theme-aware, plain-text tooltips, zero ECharts)
    db/                数据库表设计 tab (v1.2 + v2): DbDesignPanel.vue (orchestrator, linter drawer, undo/redo, revision rollback), DbErGraph.vue (SVG ER canvas: zoom/pan/drag/resize/fullscreen, saved layouts), DbTableList.vue, DbTableDetail.vue (inline edits), DbDdlPanel.vue (full & incremental ALTER DDL preview/export with Flyway filenames)
    ConfigModal.vue    Project root / frontend / backend editor
    TitleBar.vue       Custom frameless window titlebar & controls
    ToastStack.vue     Toast notification stack with optional undo action

evals/
  runner.mjs           Automated eval CLI & library runner (`npm run eval`, `--offline`, `--json`, `--filter=...`, plus `live` hook)
  golden-vue-spring-demo.mjs  Golden test cases & scorers against `vue-spring-demo` (`dbDesign` F1 / relations / zero-physical-FK & `draftDedup` dedup / objection compliance)

scripts/
  dev.mjs              electron-vite launcher wrapper (strips `ELECTRON_RUN_AS_NODE` & inherited Claude session markers)
  patch-node-pty.mjs   postinstall patcher for `node-pty`
  smoke.mjs            6-stage contract smoke check (`npm run smoke`)
  ui-regression.mjs    Native Electron UI regression (+ `fixtures/ui-main.mjs`, a mock main process)
  main-utils.test.mjs  Unit tests: json-store, project detection, child-env, rotating/redacting logger
  terminal-host.test.mjs  Unit tests: PTY host & jsonl side-channel
  analyzer.test.mjs    Unit tests: stage prompt/extractor/normalizer
  sessions.test.mjs    Unit tests: requirement session canonicalization (incl. draft normalization)
  draft.test.mjs       Unit tests: requirement draft helpers (slots, parsing, prompts, tags)
  chain.test.mjs       Unit tests: graph builders & tooltip XSS escaping
  store.test.mjs       Unit tests: store stage transition, request attribution & draft landing
  db-design.test.mjs   Unit tests: full/migration DDL, Flyway naming, 8-rule linter, diff & ER layout
  contracts-dag.test.mjs  Unit tests: shared contracts, artifact DAG hashing/staleness & context compiler
  task-runner.test.mjs Unit tests: agent-provider, worktree manager & task-runner repair loop
  daemon-storage.test.mjs Unit tests: SQLite WAL store, v1.2 migration, repo-sync, daemon HTTP/JSON-RPC/SSE server & client
  workspace-indexer.test.mjs Unit tests: multi-stack workspace indexer, schema parser & route scanner
  fsm-undo-graph.test.mjs Unit tests: run-fsm, undo-stack, stage-plugins & graph-layout
  daemon-bridge.test.mjs Unit tests: Electron daemon bridge, detached daemon reuse & in-process fallback
```

### 需求讨论：自由讨论与文档（discuss）

- **Model** (`src/discussion.js`): each session holds a Markdown document, conversation messages, structured decisions, a version and snapshots. Decisions use stable keys, a question, answer and `open` / `confirmed` / `deferred` / `excluded` / `suggested` status. Model proposals are matched by key or normalized question; semantic matching across different keys depends on the model following the prompt.
- **Requests** (`src/store.js`): `sendDiscussion` builds a prompt with the current document, recent conversation and decision memory, and sends it through `quickAsk` → `terminal:inject`. Replies use `{ message, document, decisions, question }`, with at most one new question. Request IDs isolate late responses on cancel or session switch. A failed or canceled turn keeps a retryable input; an uncompleted turn blocks document confirmation until retried or the document is saved manually.
- **History and editing**: snapshots include decisions as well as text. Direct editing drops confirmed decisions whose anchors no longer appear, and restoring a snapshot creates a new version. The Markdown viewer creates only fixed Vue nodes and does not render raw HTML.
- **Gates and downstream**: `isDiscussionComplete` requires a confirmed nonempty document, no open questions, unfinished turn or unsaved edit. Table design and export consume the current document and decision status; a content hash flags stale downstream designs.
- **Migration**: on first load, old guide/draft content, profile, notes, decisions and objections are incorporated into the new document and records. The old fields remain for compatibility. A legacy four-step complete session retains access to table design.

### 数据库表设计静态检查与迁移 DDL（`src/db-design.js`）

- **Zero physical foreign keys**: All relations are logical (`relations[]` + field comments); `buildDdl` and `buildMigrationDdl` never emit `FOREIGN KEY` or `REFERENCES`.
- **Incremental Migration DDL & Flyway Naming**: `buildMigrationDdl(prevOrBaseline, next, dialect, opts)` diffs against the prior revision snapshot or reverse-parsed `ExistingSchemaSnapshot` to emit `CREATE TABLE` / `ALTER TABLE` / index drop & create statements; `flywayMigrationName(slug, date)` generates `VYYYYMMDDHHMMSS__<slug>.sql`.
- **8-Rule Static Linter (`lintDbDesign`)**: Validates `no-physical-fk` (error), `table-primary-key` (error), `dangling-index-column` (error), `dangling-relation-ref` (error), `missing-ref-index` (warning), `naming-convention` (warning), `missing-comment` (info), and `dialect-type-compat` (warning). Used both in `DbDesignPanel.vue` and as the daemon's Layer-3 repair gate.

## Data Persistence

State is saved under `app.userData` (`%APPDATA%\MaiLuo` on Windows):
- `config.json`: `{ root, frontend, backend }`
- `sessions.json`: `{ sessions, activeId }` with per-requirement `stage`, `stages.{dbDesign,bizFlow,apiFlow,tasks,implement}`, and `discussion` (document, decisions, messages, input/edit drafts, retry input, version and history). Legacy `guide` and `draft` remain for compatibility. In-flight state (`runningRequestId`, `runningDraft`, `draftFailure`) is never persisted and is cleared on load.
- `layouts.json`: node positions keyed by `<claudeId>|bizFlow`, `<claudeId>|apiFlow|<fn>`, or `<claudeId>|dbDesign` (ER canvas: `{ [tableId]: { x, y, w?, h? } }`)
- `logs/mailuo-YYYY-MM-DD.jsonl`: daily-rotating structured logs (7-day retention; unpackaged dev also mirrors to `.verify/renderer.log`)
- **v2 Daemon SQLite WAL Store** (`daemon/sqlite-store.mjs`): stores `workspaces`, `requirements`, `runs`, immutable `artifact_revisions`, `requirement_stage_heads`, `run_events`, and `canvas_layouts` (WAL sidecar files `*.db-wal` / `*.db-shm` and `daemon.lock`); automatically migrates legacy v1.2 JSON files transactionally while backing them up to `backup-v1/`.
- **Opt-in Repo Sync & Worktrees** (never written unless explicitly invoked): `daemon/repo-sync.mjs` exports Git-friendly artifacts to `<repoRoot>/.mailuo/reqs/<slug>/`; `daemon/worktree.mjs` isolates implementation tasks under `.mailuo-worktrees/`.
