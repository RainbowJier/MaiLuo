# AGENTS.md

## Development Workflow with Agents: UI → Coding → Verify → Code Review

This file documents how to structure MaiLuo development tasks using Claude Code agents and workflows across four phases. Each phase has clear input, process, and deliverables.

---

## Phase 1: UI (Design & Planning)

**Goal**: Define the feature/fix, sketch architecture, plan implementation, identify affected files and data-model changes.

**When to use**: Before writing any code. Answer "what are we building?" and "what needs to change?"

**Agent approach**:
- Use **Plan agent** (`/plan` or invoke directly) to:
  - Analyze affected components (read relevant CLAUDE.md + key files first)
  - Propose implementation strategy
  - Identify critical files and data-model changes
  - Map out component interactions
  - Output: step-by-step plan with file checklist

**Example**:
```
/plan
Redesign the stage stepper in DetailPanel.vue to show 4 phases: ui → coding → verify → code review. 
Map current components to new phases. What files change? What's the data model impact? 
List every file that needs edits.
```

**Deliverables**:
- Revised component layout / wireframe sketch (if visual)
- Prioritized list of affected files (P0, P1, P2)
- Updated data model changes (if any)
- Acceptance criteria for "done"
- Risk assessment (breaking changes, edge cases)

**Stop Gate**: Is the plan clear & unambiguous? If unclear, refine before coding.

---

## Phase 2: Coding (Implementation)

**Goal**: Write code following the UI phase plan. Maintain clean builds. Commit logically.

**When to use**: After UI plan is approved. Write, test locally, commit.

**Agent approach**:

**For simple edits (1–2 files)**:
- Invoke agent directly (self):
  ```
  Edit src/store.js to rename stage keys: 
  [discuss, bizFlow, apiFlow, tasks, implement] → [ui, coding, verify, code-review]
  ```

**For multi-file parallel work (3+ independent edits)**:
- Use **Workflow** with `pipeline()` to coordinate edits across files:
  ```javascript
  // Named workflow: implement-4-stage-pipeline
  export const meta = {
    name: 'implement-4-stage-pipeline',
    description: 'Rewrite stage logic across UI, store, and analyzer',
    phases: [
      { title: 'Components' },
      { title: 'State & Logic' },
      { title: 'Build Verify' },
    ]
  }
  
  const edits = await pipeline(
    [
      { file: 'src/components/DetailPanel.vue', prompt: 'Update stepper to 4 phases...' },
      { file: 'src/store.js', prompt: 'Rename stage keys: ui, coding, verify, code-review...' },
      { file: 'electron/main/analyzer.mjs', prompt: 'Write 4 new stage prompts...' },
    ],
    (task) => agent(task.prompt, {phase: 'Coding', label: `edit:${task.file}`}),
    async (results) => {
      // Verify build after all edits
      return await agent('Run npm run build to verify no errors', {phase: 'Build Verify'})
    }
  )
  ```

**Key practices**:
- Run `npm run build` after each major edit to catch errors early
- Keep commits atomic & logically grouped
- Update tests in the same commit as code changes
- Use comments & docstrings for non-obvious logic

**Deliverables**:
- Code compiles cleanly (`npm run build` passes)
- Each file edit is atomic & logical
- No compiler/lint errors
- Tests added/updated for new code
- Commit messages are clear

**Stop Gate**: Does `npm run build` succeed? If not, fix before moving to Verify.

---

## Phase 3: Verify (Testing & Validation)

**Goal**: Run all tests, smoke checks, UI regression, manual testing. Validate new behavior end-to-end.

**When to use**: After Coding phase is complete. Verify nothing broke, all tests pass, manual behavior is correct.

**Agent approach**:

**Standard verification**:
```bash
npm test              # Unit tests (node:test)
npm run smoke         # Smoke check (contract validation)
npm run test:ui       # UI regression (Electron fixture)
npm run dev           # Manual testing in dev mode
```

**For complex features, use Workflow**:
```javascript
export const meta = {
  name: 'verify-4-stage-pipeline',
  description: 'Run all tests and validate new workflow',
  phases: [
    { title: 'Unit Tests' },
    { title: 'Smoke Check' },
    { title: 'UI Regression' },
  ]
}

const results = await parallel([
  () => agent('Run: npm test', {phase: 'Unit Tests'}),
  () => agent('Run: npm run smoke', {phase: 'Smoke Check'}),
  () => agent('Run: npm run test:ui --build', {phase: 'UI Regression'}),
])
```

**Manual testing**:
- Start dev server: `npm run dev`
- Exercise new UI/flow
- Check terminal output for errors
- Take screenshots if needed for code review

**Deliverables**:
- All unit tests pass: `npm test`
- Smoke check passes: `npm run smoke`
- UI regression passes: `npm run test:ui`
- Manual testing sign-off (describe steps tested)
- Any new test coverage added
- Edge cases verified (empty state, errors, etc.)

**Stop Gate**: Do all tests pass? Manual behavior correct? If not, go back to Coding to fix.

---

## Phase 4: Code Review (Quality Gate)

**Goal**: Catch bugs, style issues, performance concerns, verify correctness. Approve for merge.

**When to use**: After Verify phase passes. Final quality check before commit/PR.

**Agent approach**:

**Use `/code-review` to scan for bugs**:
```
/code-review medium
Review the pending changes to src/store.js and electron/main/analyzer.mjs for correctness, 
edge cases, and state-transition bugs. Flag any issues.
```

Effort levels:
- `low`: Quick check for obvious bugs
- `medium`: Standard review (default; use for most changes)
- `high`: Deep review for complex logic or security-sensitive code
- `xhigh`/`max`: Exhaustive review (reserve for critical or risky changes)

**Use `/simplify` for cleanups**:
```
/simplify
Look for reuse, efficiency, and simplification opportunities in the new stage logic.
Can any repeated patterns be extracted? Any obvious inefficiencies?
```

**Manual code review**:
- Read your own changes: are they clear and correct?
- Check for typos, inconsistent naming, missing edge cases
- Verify comments explain *why*, not just *what*

**Address findings**:
- Fix all bugs found by `/code-review`
- Apply simplifications from `/simplify`
- If you disagree with a finding, justify in a comment
- Re-run `/code-review` after fixes if changes are substantial

**Deliverables**:
- All code review findings resolved
- All simplifications applied
- Commits squashed/rebased if needed (optional, per project convention)
- Branch is clean and ready to merge
- Code style consistent with project

**Stop Gate**: Are all findings resolved? Code approved? If not, fix and re-review.

---

## Workflow Patterns & Examples

### Pattern 1: Single-Phase Work (UI Phase Only)
Use `/plan` to design before coding:
```
/plan
Add a new "code review" stage gate. What components need to change? 
What data model updates are needed? List all files.
```

### Pattern 2: Multi-File Parallel Work (Coding Phase)
Use Workflow to coordinate 3+ independent file edits:
```
Create a workflow that edits DetailPanel.vue, store.js, and analyzer.mjs in parallel,
each handling one aspect of the 4-stage transition.
```

### Pattern 3: Discovery + Deep Work
Use Explore agent to find all references, then spawn coding agents to fix:
```
/explore
Find all references to stage names [discuss, bizFlow, apiFlow, tasks, implement] 
across the codebase. Report file paths and line numbers.
```

Then create a Workflow to edit each file in parallel.

### Pattern 4: Complex Verification (Verify Phase)
Use Workflow with barrier to collect all test results before moving on:
```javascript
const results = await parallel([
  () => agent('npm test'),
  () => agent('npm run smoke'),
  () => agent('npm run test:ui'),
])
// If any fail, stop and go back to Coding
```

---

## Checkpoint & Gate Logic

Each phase has a **stop/go gate**:

| Phase | Gate | Stop If | Go If | Recovery |
|-------|------|---------|-------|-----------|
| **UI** | Plan complete? | Unclear files/impact, missing requirements | Plan is clear, specific, files identified | Refine plan with `/plan` |
| **Coding** | Build passes? | `npm run build` fails, compile errors | `npm run build` succeeds | Fix code, re-run build |
| **Verify** | Tests pass? | Test failures, smoke check fails, manual behavior broken | All tests pass, manual behavior correct | Go back to Coding, fix |
| **Code Review** | Findings resolved? | Open findings, bugs unfixed, code style issues | All findings fixed, approved, clean | Fix findings, re-review with `/code-review` |

**Golden Rule**: Don't skip phases. Each gate catches issues the next phase would amplify.

---

## Full Workflow Example: Add a New Stage Gate

Scenario: Add a new "approval gate" UI before entering the "code review" phase.

### UI Phase
```
/plan
Design a new confirmation gate UI that shows:
- Summary of changes so far (ui → coding → verify)
- List of reviewers (if applicable)
- Options: Approve / Send Back / Comment

What components need to change? Data model impact? Files affected?
```

**Output**: Plan lists DetailPanel.vue, store.js, session-key.js as affected; sketches gate UI.

### Coding Phase
```
Create a Workflow to edit:
1. DetailPanel.vue — render the new gate UI
2. store.js — add gate state & transitions
3. session-key.js — update gate trigger logic

Each edit in parallel, then verify build passes.
```

**Output**: Code compiles, 3 files edited atomically.

### Verify Phase
```
npm test                    # Verify store transitions
npm run test:ui --build    # Verify UI renders correctly
npm run dev                # Manual: click through gate, verify buttons work
```

**Output**: All tests pass, manual testing confirms gate works.

### Code Review Phase
```
/code-review high
Review the gate logic for correctness. Check state transitions, 
edge cases (what if no reviewers? what if gate is skipped?).

/simplify
Look for any repeated gate logic that could be extracted.
```

**Output**: 1 bug found (missing null check), fixed. Simplification applied. Approved.

---

## Agent Types & When to Use

| Agent Type | When to Use | Example |
|-----------|-----------|---------|
| **Plan** | Before coding; need architecture/design | `/plan` to map out 4-stage transition |
| **Explore** | Need to find all references/patterns | Find all stage name references |
| **Coding (self)** | 1–2 straightforward file edits | Edit store.js to rename keys |
| **Workflow** | 3+ parallel file edits; multi-stage orchestration | Implement 4-stage pipeline in parallel |
| **Code Review** (`/code-review`) | Quality gate; find bugs & correctness issues | Review new stage logic |
| **Simplify** (`/simplify`) | Post-coding; cleanups & refactoring | Extract repeated gate logic |

---

## Tips & Best Practices

1. **Read first, then ask**
   - Before spawning a Workflow, read relevant files (CLAUDE.md, affected components)
   - Use `Explore` or `Grep` to find patterns before writing code

2. **Use the right effort level**
   - `medium` for routine changes (default)
   - `high` for complex state logic or security-sensitive code
   - `xhigh`/`max` for critical bugs or exhaustive audits (expensive; use sparingly)

3. **Keep phases distinct**
   - Don't skip Verify to get to Code Review faster
   - Each phase is a quality checkpoint

4. **Commit early & often**
   - Small, logical commits are easier to review and revert if needed
   - Use atomic edits in Workflow to avoid merge conflicts

5. **Test manually after automated tests**
   - Automated tests catch regressions; manual testing catches UX issues
   - Use `npm run dev` to exercise the UI end-to-end

6. **Communicate clearly in code review**
   - If you disagree with a finding, explain in the commit/PR
   - Use comments in code for non-obvious logic

---

## Running Locally

```bash
# Install
npm install

# Dev (HMR + Electron reload)
npm run dev

# Build
npm run build

# Preview (run built binary)
npm run preview

# Tests
npm test                 # Unit tests
npm run smoke           # Smoke check (5-stage contracts)
npm run test:ui         # UI regression (Electron fixture)
npm run test:ui --only=crud   # Run specific UI test case
```

---

## Troubleshooting

**npm run dev fails with "Electron uninstall"**
- Electron binary didn't download (pnpm issue)
- Fix: Delete node_modules, pnpm-lock.yaml, pnpm-workspace.yaml; run `npm install`

**Tests fail after editing store.js**
- State transitions broken
- Use `/code-review high` to find the issue
- Check store.test.mjs for expected transition paths

**UI regression test fails**
- Component layout/styling changed
- Review `.verify/ui-regression/<run-id>/` for screenshots
- Update test snapshots if changes are intentional

---

## Questions?

Refer to:
- **CLAUDE.md** for project architecture & detailed design
- **Individual component files** for implementation details
- **scripts/analyzer.test.mjs** for stage contract examples
