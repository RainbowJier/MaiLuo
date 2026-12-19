import { randomUUID } from 'node:crypto';

const DEFAULT_MAX_CONCURRENCY = 3;
const DEFAULT_MAX_EVENTS_PER_RUN = 500;
const DEFAULT_MAX_RUNS_RETAINED = 200;
const DEFAULT_MAX_REPAIRS = 2;
const MAX_REPAIR_RAW_EXCERPT = 8000;
const MAX_REPAIR_ORIGINAL_PROMPT_EXCERPT = 6000;

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function makeConflictKey(requirementId, stage) {
  return `${requirementId}\0${stage}`;
}

function readFiniteNumber(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (typeof obj[key] === 'number' && Number.isFinite(obj[key])) {
      return obj[key];
    }
  }
  return undefined;
}

function extractCostUsd(obj) {
  return readFiniteNumber(obj, 'costUsd', 'total_cost_usd');
}

/**
 * Merge streaming/final usage objects while preserving positive input/context token counts
 * and non-empty model when a partial delta (e.g. `message_delta`) omits them or sends 0/''.
 */
export function mergeUsage(prev, next) {
  if (!next || typeof next !== 'object') {
    return prev && typeof prev === 'object' ? { ...prev } : null;
  }
  const base = prev && typeof prev === 'object' ? { ...prev } : {};

  const nextInput = readFiniteNumber(next, 'inputTokens', 'input_tokens');
  const nextCacheRead = readFiniteNumber(next, 'cacheReadTokens', 'cache_read_input_tokens');
  const nextCacheCreate = readFiniteNumber(next, 'cacheCreationTokens', 'cache_creation_input_tokens');
  const nextContext = readFiniteNumber(next, 'contextTokens', 'context_tokens');
  const nextOutput = readFiniteNumber(next, 'outputTokens', 'output_tokens');
  const nextCost = extractCostUsd(next);
  const nextModel = typeof next.model === 'string' && next.model.trim() ? next.model.trim() : '';

  const hasPositiveInputInfo =
    (nextInput !== undefined && nextInput > 0) ||
    (nextCacheRead !== undefined && nextCacheRead > 0) ||
    (nextCacheCreate !== undefined && nextCacheCreate > 0) ||
    (nextContext !== undefined && nextContext > 0);

  const prevHasPositiveContext =
    (Number(base.contextTokens) || 0) > 0 ||
    (Number(base.inputTokens) || 0) > 0 ||
    (Number(base.cacheReadTokens) || 0) > 0 ||
    (Number(base.cacheCreationTokens) || 0) > 0;

  if (hasPositiveInputInfo || !prevHasPositiveContext) {
    if (nextInput !== undefined) base.inputTokens = nextInput;
    if (nextCacheRead !== undefined) base.cacheReadTokens = nextCacheRead;
    if (nextCacheCreate !== undefined) base.cacheCreationTokens = nextCacheCreate;
    if (nextContext !== undefined) {
      base.contextTokens = nextContext;
    } else if (nextInput !== undefined || nextCacheRead !== undefined || nextCacheCreate !== undefined) {
      base.contextTokens =
        (Number(base.inputTokens) || 0) +
        (Number(base.cacheReadTokens) || 0) +
        (Number(base.cacheCreationTokens) || 0);
    }
  }

  if (nextOutput !== undefined) {
    base.outputTokens = nextOutput;
  }

  if (nextCost !== undefined) {
    base.costUsd = nextCost;
  }

  if (nextModel) {
    base.model = nextModel;
  } else if (typeof base.model === 'string' && !base.model.trim()) {
    delete base.model;
  }

  return Object.keys(base).length > 0 ? base : null;
}

/**
 * Best-effort JSON extraction for Layer-2 validation:
 * 1) Direct JSON.parse on trimmed text.
 * 2) Last valid fenced ```json ... ``` (or ``` ... ```) code block.
 * Returns `undefined` when no valid JSON payload can be extracted so `validate(undefined, rawText)` can report exact errors.
 */
export function extractJsonFromText(rawText) {
  if (typeof rawText !== 'string') return undefined;
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fenced block extraction
  }

  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  let lastValid = undefined;
  let match;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    const body = match[1].trim();
    if (!body) continue;
    try {
      lastValid = JSON.parse(body);
    } catch {
      // Keep scanning in case a later fence is valid JSON
    }
  }
  return lastValid;
}

function normalizeErrors(errors, fallbackMessage = 'Validation failed') {
  if (!Array.isArray(errors) || errors.length === 0) {
    return [{ path: '$', message: fallbackMessage }];
  }
  return errors.map((e) => {
    if (typeof e === 'string') {
      return { path: '$', message: e };
    }
    if (e && typeof e === 'object') {
      return {
        path: typeof e.path === 'string' && e.path ? e.path : (typeof e.rule === 'string' && e.rule ? e.rule : '$'),
        message: typeof e.message === 'string' && e.message ? e.message : fallbackMessage,
        ...(e.rule ? { rule: e.rule } : {}),
        ...(e.severity ? { severity: e.severity } : {}),
        ...(e.code ? { code: e.code } : {})
      };
    }
    return { path: '$', message: String(e) };
  });
}

function normalizeDiagnostics(diags) {
  if (!Array.isArray(diags)) return [];
  return diags
    .filter(d => d && typeof d === 'object')
    .map(d => ({
      severity: d.severity === 'error' || d.severity === 'warning' || d.severity === 'info' ? d.severity : 'warning',
      rule: typeof d.rule === 'string' ? d.rule : 'unknown',
      message: typeof d.message === 'string' ? d.message : '',
      ...(typeof d.path === 'string' && d.path ? { path: d.path } : {})
    }));
}

function formatErrorSummary(errors, fallback = 'Run failed') {
  if (!Array.isArray(errors) || errors.length === 0) return fallback;
  const first = errors[0];
  const prefix = first.path && first.path !== '$' ? `${first.path}: ` : '';
  const more = errors.length > 1 ? ` (+${errors.length - 1} more)` : '';
  return `${prefix}${first.message || fallback}${more}`;
}

/**
 * Default structured repair prompt fed back to the agent when Layer-2 schema validation
 * or Layer-3 domain linting produces blocking errors.
 */
export function buildRepairPrompt({
  errors = [],
  diagnostics = [],
  rawText = '',
  stage = '',
  attempt = 1,
  includePreviousOutput = true,
  originalPrompt = ''
} = {}) {
  const lines = [
    `Your previous output${stage ? ` for stage "${stage}"` : ''} failed automated contract validation (repair attempt #${attempt}).`,
    'Fix ALL of the following structured errors and return ONLY the corrected valid JSON payload:',
    ''
  ];

  for (let i = 0; i < errors.length; i += 1) {
    const err = errors[i];
    const rulePart = err.rule ? ` [${err.rule}]` : '';
    lines.push(`${i + 1}. (${err.path || '$'})${rulePart}: ${err.message}`);
  }

  lines.push('', 'Structured errors JSON:', '```json', JSON.stringify(errors, null, 2), '```');

  const warnings = (Array.isArray(diagnostics) ? diagnostics : []).filter(d => d.severity !== 'error');
  if (warnings.length > 0) {
    lines.push('', 'Additional non-blocking diagnostics (fix if straightforward):');
    for (const w of warnings) {
      lines.push(`- [${w.severity}:${w.rule}] ${w.message}`);
    }
  }

  if (typeof originalPrompt === 'string' && originalPrompt.trim().length > 0) {
    const promptExcerpt = originalPrompt.length > MAX_REPAIR_ORIGINAL_PROMPT_EXCERPT
      ? `${originalPrompt.slice(0, MAX_REPAIR_ORIGINAL_PROMPT_EXCERPT)}\n... (truncated)`
      : originalPrompt;
    lines.push('', 'Original task prompt (excerpt):', '---', promptExcerpt, '---');
  }

  if (includePreviousOutput && typeof rawText === 'string' && rawText.trim().length > 0) {
    const excerpt = rawText.length > MAX_REPAIR_RAW_EXCERPT
      ? `${rawText.slice(0, MAX_REPAIR_RAW_EXCERPT)}\n... (truncated)`
      : rawText;
    lines.push('', 'Previous invalid output:', '```', excerpt, '```');
  }

  return lines.join('\n');
}

function createRingBuffer(capacity) {
  const max = Math.max(1, Math.floor(Number(capacity) || DEFAULT_MAX_EVENTS_PER_RUN));
  const items = [];
  let dropped = 0;

  return {
    push(item) {
      if (items.length >= max) {
        items.shift();
        dropped += 1;
      }
      items.push(item);
    },
    since(sinceSeq = 0) {
      const threshold = Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : 0;
      if (threshold <= 0) return items.slice();
      return items.filter(ev => ev.seq > threshold);
    },
    size() {
      return items.length;
    },
    droppedCount() {
      return dropped;
    }
  };
}

function snapshotRun(run) {
  return {
    runId: run.runId,
    requirementId: run.requirementId,
    stage: run.stage,
    status: run.status,
    providerId: run.providerId,
    providerSessionId: run.providerSessionId,
    model: run.model || null,
    costUsd: run.costUsd,
    attempt: run.attempt,
    repairAttempts: run.repairAttempts,
    maxRepairs: run.maxRepairs,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    usage: run.usage ? { ...run.usage } : null,
    result: run.result,
    rawText: run.rawText,
    diagnostics: run.diagnostics.map(d => ({ ...d })),
    errors: run.errors.map(e => ({ ...e })),
    error: run.error,
    worktree: run.worktree
      ? {
          worktreePath: run.worktree.worktreePath,
          branch: run.worktree.branch,
          repoRoot: run.worktree.repoRoot,
          ...(run.worktree.baseCommit ? { baseCommit: run.worktree.baseCommit } : {}),
          ...(run.worktree.audit
            ? {
                audit: {
                  ok: run.worktree.audit.ok,
                  changedFiles: [...run.worktree.audit.changedFiles],
                  allowedChanged: [...run.worktree.audit.allowedChanged],
                  unauthorizedFiles: [...run.worktree.audit.unauthorizedFiles]
                }
              }
            : {})
        }
      : null,
    lastSeq: run.lastSeq,
    meta: run.meta
  };
}

function buildBaseSpec(job) {
  const nested = job.spec && typeof job.spec === 'object' ? job.spec : {};
  const spec = { ...nested };
  const flatKeys = ['cwd', 'userPrompt', 'systemPrompt', 'model', 'maxTurns', 'toolPolicy', 'session', 'jsonSchema', 'env'];
  for (const key of flatKeys) {
    if (spec[key] === undefined && job[key] !== undefined) {
      spec[key] = job[key];
    }
  }
  return spec;
}

/**
 * Multi-requirement concurrent task runner pool with:
 * - bounded global concurrency (`maxConcurrency`)
 * - per-`(requirementId, stage)` exclusivity (or optional FIFO serialization via `conflictPolicy: 'queue'`)
 * - per-run monotonic `seq` bounded ring buffer for SSE reconnect replay
 * - 3-layer output guarantee + automatic contract repair loop
 * - automatic isolated git worktree creation & file-scope audit for `implement` runs
 */
export function createTaskRunnerPool({
  provider = null,
  providers = {},
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  maxEventsPerRun = DEFAULT_MAX_EVENTS_PER_RUN,
  maxRunsRetained = DEFAULT_MAX_RUNS_RETAINED,
  conflictPolicy = 'reject',
  onEvent = null,
  onRunUpdate = null,
  worktreeManager = null,
  now = Date.now,
  createId = () => randomUUID()
} = {}) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY));
  const providerMap = new Map();
  let defaultProvider = null;

  if (providers instanceof Map) {
    for (const [k, v] of providers.entries()) {
      if (v && typeof v.execute === 'function') {
        providerMap.set(String(k), v);
        if (!defaultProvider) defaultProvider = v;
      }
    }
  } else if (providers && typeof providers === 'object') {
    for (const [k, v] of Object.entries(providers)) {
      if (v && typeof v.execute === 'function') {
        providerMap.set(String(k), v);
        if (!defaultProvider) defaultProvider = v;
      }
    }
  }

  if (provider && typeof provider.execute === 'function') {
    defaultProvider = provider;
    if (provider.id) {
      providerMap.set(String(provider.id), provider);
    }
  }

  const runs = new Map();          // runId -> internal run state
  const queue = [];                // queued runIds in submission order
  const runningKeys = new Set();   // `${requirementId}\0${stage}` currently executing
  const activePromises = new Set();
  const subscribers = new Set();
  let runningCount = 0;
  let disposed = false;

  function resolveProvider(job) {
    if (job.provider && typeof job.provider.execute === 'function') {
      return job.provider;
    }
    if (job.providerId) {
      return providerMap.get(String(job.providerId)) || null;
    }
    return defaultProvider;
  }

  function safeInvoke(fn, arg) {
    if (typeof fn !== 'function') return;
    try { fn(arg); } catch { /* listener errors must never break the pool */ }
  }

  function emitEvent(run, event) {
    const envelope = {
      ...event,
      ...(run.job.executePlan ? { taskQueue: true } : {}),
      runId: run.runId,
      requirementId: run.requirementId,
      stage: run.stage,
      seq: ++run.lastSeq,
      ts: now()
    };
    run.events.push(envelope);
    safeInvoke(onEvent, envelope);
    for (const listener of subscribers) {
      safeInvoke(listener, envelope);
    }
    return envelope;
  }

  function notifyRunUpdate(run) {
    if (typeof onRunUpdate !== 'function') return;
    safeInvoke(onRunUpdate, snapshotRun(run));
  }

  function findActiveRunForKey(key) {
    for (const run of runs.values()) {
      if (run.key === key && (run.status === 'queued' || run.status === 'running')) {
        return run;
      }
    }
    return null;
  }

  function pruneOldRuns() {
    if (runs.size <= maxRunsRetained) return;
    for (const [id, run] of runs.entries()) {
      if (runs.size <= maxRunsRetained) break;
      if (run.status === 'queued' || run.status === 'running') continue;
      runs.delete(id);
    }
  }

  function finishRun(run, status, fields, terminalEvent) {
    if (run.settled) return;
    run.settled = true;
    run.status = status;
    run.finishedAt = now();
    if (fields) Object.assign(run, fields);
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = null;
    }
    emitEvent(run, { ...terminalEvent, terminal: true });
    notifyRunUpdate(run);
    run.resolveDone(snapshotRun(run));
  }

  async function executeRun(run) {
    const { job, resolvedProvider } = run;
    const controller = run.abortController;
    const baseSpec = buildBaseSpec(job);
    const wtManager = job.worktreeManager ?? worktreeManager;
    const useWorktree = job.stage === 'implement' && Array.isArray(job.allowedFiles) && Boolean(wtManager);
    let worktreeInfo = null;
    let providerStarted = false;

    if (typeof job.timeoutMs === 'number' && job.timeoutMs > 0) {
      run.timeoutTimer = setTimeout(() => {
        run.timedOut = true;
        const err = new Error(`Run timed out after ${job.timeoutMs}ms`);
        err.code = 'RUN_TIMEOUT';
        controller.abort(err);
      }, job.timeoutMs);
      run.timeoutTimer.unref?.();
    }

    try {
      if (controller.signal.aborted) {
        throw controller.signal.reason || new Error(run.cancelReason || 'Canceled');
      }

      // An implementation plan owns one public run. Its individual Pi invocations
      // use a separate bounded worker pool to avoid waiting on the parent slot.
      if (job.executePlan) {
        emitEvent(run, { type: 'run:started' });
        notifyRunUpdate(run);
        const result = await job.executePlan({
          signal: controller.signal, provider: resolvedProvider,
          emit: event => emitEvent(run, event),
        });
        controller.signal.throwIfAborted();
        finishRun(run, 'completed', { result }, { type: 'run:completed', data: result });
        return;
      }

      if (useWorktree) {
        const repoRoot = job.repoRoot || baseSpec.cwd;
        const slug = job.slug || job.requirementSlug || run.requirementId;
        worktreeInfo = await wtManager.createWorktree({
          repoRoot,
          runId: run.runId,
          slug,
          baseRef: job.baseRef || 'HEAD'
        });
        run.worktree = {
          worktreePath: worktreeInfo.worktreePath,
          branch: worktreeInfo.branch,
          repoRoot: worktreeInfo.repoRoot,
          ...(worktreeInfo.baseCommit ? { baseCommit: worktreeInfo.baseCommit } : {})
        };
        baseSpec.cwd = worktreeInfo.worktreePath;
        if (baseSpec.toolPolicy === undefined) {
          baseSpec.toolPolicy = { mode: 'scoped-write' };
        }
      }

      if (controller.signal.aborted) {
        throw controller.signal.reason || new Error(run.cancelReason || 'Canceled');
      }

      run.attempt = 1;
      providerStarted = true;
      emitEvent(run, {
        type: 'run:started',
        attempt: 1,
        ...(worktreeInfo ? { worktreePath: worktreeInfo.worktreePath, branch: worktreeInfo.branch } : {})
      });
      notifyRunUpdate(run);

      let lastErrors = [];
      let lastDiagnostics = [];
      let lastRawText = '';

      for (let attempt = 1; attempt <= 1 + run.maxRepairs; attempt += 1) {
        if (controller.signal.aborted) {
          throw controller.signal.reason || new Error(run.cancelReason || 'Canceled');
        }

        run.attempt = attempt;
        let attemptSpec;
        if (attempt === 1) {
          attemptSpec = { ...baseSpec };
        } else {
          const canResumeSession = Boolean(
            run.providerSessionId &&
            baseSpec.session?.mode !== 'ephemeral'
          );
          const repairPrompt = typeof job.buildRepairPrompt === 'function'
            ? job.buildRepairPrompt({
                errors: lastErrors,
                diagnostics: lastDiagnostics,
                rawText: lastRawText,
                stage: run.stage,
                attempt: run.repairAttempts,
                originalPrompt: baseSpec.userPrompt,
                spec: baseSpec
              })
            : buildRepairPrompt({
                errors: lastErrors,
                diagnostics: lastDiagnostics,
                rawText: lastRawText,
                stage: run.stage,
                attempt: run.repairAttempts,
                includePreviousOutput: !canResumeSession,
                originalPrompt: !canResumeSession ? baseSpec.userPrompt : ''
              });

          attemptSpec = {
            ...baseSpec,
            userPrompt: repairPrompt,
            ...(canResumeSession
              ? { session: { mode: 'resume', providerSessionId: run.providerSessionId } }
              : {}),
            repairContext: {
              attempt: run.repairAttempts,
              maxRepairs: run.maxRepairs,
              errors: lastErrors,
              diagnostics: lastDiagnostics,
              previousRawText: lastRawText
            }
          };
        }

        let streamedText = '';
        let resultEvent = null;

        for await (const ev of resolvedProvider.execute(attemptSpec, controller.signal)) {
          if (controller.signal.aborted) {
            throw controller.signal.reason || new Error(run.cancelReason || 'Canceled');
          }
          if (!ev || typeof ev !== 'object') continue;

          if (ev.type === 'run:started') {
            if (ev.providerSessionId) run.providerSessionId = ev.providerSessionId;
            if (typeof ev.model === 'string' && ev.model.trim()) run.model = ev.model.trim();
            if (ev.providerSessionId || ev.model || (Array.isArray(ev.tools) && ev.tools.length > 0)) {
              emitEvent(run, { ...ev, attempt });
              notifyRunUpdate(run);
            }
            continue;
          }

          if (ev.type === 'agent:text_delta') {
            if (typeof ev.text === 'string') streamedText += ev.text;
            emitEvent(run, ev);
            continue;
          }

          if (ev.type === 'agent:usage') {
            if (ev.usage) {
              run.usage = mergeUsage(run.usage, ev.usage);
              const cost = extractCostUsd(ev.usage);
              if (cost !== undefined) run.costUsd = cost;
              if (run.usage?.model) run.model = run.usage.model;
            }
            emitEvent(run, { ...ev, usage: run.usage ? { ...run.usage } : ev.usage });
            notifyRunUpdate(run);
            continue;
          }

          if (ev.type === 'result') {
            resultEvent = ev;
            if (ev.providerSessionId) run.providerSessionId = ev.providerSessionId;
            if (typeof ev.model === 'string' && ev.model.trim()) run.model = ev.model.trim();
            if (ev.usage) {
              run.usage = mergeUsage(run.usage, ev.usage);
              if (run.usage?.model && !run.model) run.model = run.usage.model;
            }
            const evCost = extractCostUsd(ev) ?? extractCostUsd(ev.usage);
            if (evCost !== undefined) {
              run.costUsd = evCost;
              if (run.usage) run.usage.costUsd = evCost;
            }
            continue;
          }

          emitEvent(run, ev);
        }

        if (controller.signal.aborted) {
          throw controller.signal.reason || new Error(run.cancelReason || 'Canceled');
        }

        const attemptRawText = (resultEvent && typeof resultEvent.text === 'string' && resultEvent.text.length > 0)
          ? resultEvent.text
          : (streamedText.length > 0
              ? streamedText
              : (resultEvent?.structuredOutput != null ? JSON.stringify(resultEvent.structuredOutput) : ''));

        run.rawText = attemptRawText;
        lastRawText = attemptRawText;

        // Provider-level error (auth/runtime/max-turns) fails immediately rather than looping repairs
        if (resultEvent?.isError === true) {
          const providerErrors = normalizeErrors(
            resultEvent.errors,
            resultEvent.text || `Provider returned error (${resultEvent.subtype || 'error'})`
          );
          finishRun(
            run,
            'failed',
            { errors: providerErrors, error: formatErrorSummary(providerErrors) },
            {
              type: 'run:failed',
              error: formatErrorSummary(providerErrors),
              errors: providerErrors,
              diagnostics: [],
              rawText: attemptRawText,
              repairAttempts: run.repairAttempts,
              usage: run.usage,
              model: run.model || null,
              costUsd: run.costUsd,
              providerSessionId: run.providerSessionId,
              ...(worktreeInfo ? { worktreePath: worktreeInfo.worktreePath, branch: worktreeInfo.branch } : {})
            }
          );
          return;
        }

        const hasStructured = resultEvent?.structuredOutput !== null && resultEvent?.structuredOutput !== undefined;
        const candidateOutput = hasStructured ? resultEvent.structuredOutput : extractJsonFromText(attemptRawText);

        // Layer 2: Schema / contract validation
        let validatedData = hasStructured
          ? resultEvent.structuredOutput
          : (candidateOutput !== undefined && typeof job.lint === 'function' ? candidateOutput : attemptRawText);

        if (typeof job.validate === 'function') {
          emitEvent(run, { type: 'contract:validating', attempt });
          let validation;
          try {
            validation = await job.validate(candidateOutput, attemptRawText);
          } catch (valErr) {
            validation = {
              ok: false,
              errors: [{ path: '$', message: valErr?.message || String(valErr) }]
            };
          }

          if (!validation || !validation.ok) {
            lastErrors = normalizeErrors(validation?.errors, 'Contract validation failed');
            lastDiagnostics = [];

            if (run.repairAttempts < run.maxRepairs) {
              run.repairAttempts += 1;
              emitEvent(run, {
                type: 'contract:repairing',
                attempt: run.repairAttempts,
                maxRepairs: run.maxRepairs,
                errors: lastErrors,
                diagnostics: [],
                rawText: attemptRawText
              });
              notifyRunUpdate(run);
              continue;
            }

            finishRun(
              run,
              'failed',
              { errors: lastErrors, diagnostics: [], error: formatErrorSummary(lastErrors) },
              {
                type: 'run:failed',
                error: formatErrorSummary(lastErrors),
                errors: lastErrors,
                diagnostics: [],
                rawText: attemptRawText,
                repairAttempts: run.repairAttempts,
                usage: run.usage,
                model: run.model || null,
                costUsd: run.costUsd,
                providerSessionId: run.providerSessionId,
                ...(worktreeInfo ? { worktreePath: worktreeInfo.worktreePath, branch: worktreeInfo.branch } : {})
              }
            );
            return;
          }

          validatedData = validation.data !== undefined ? validation.data : candidateOutput;
        }

        // Layer 3: Domain linter
        let diagnostics = [];
        if (typeof job.lint === 'function') {
          try {
            diagnostics = normalizeDiagnostics(await job.lint(validatedData));
          } catch (lintErr) {
            diagnostics = [{ severity: 'error', rule: 'linter-exception', message: lintErr?.message || String(lintErr) }];
          }

          const blocking = diagnostics.filter(d => d.severity === 'error');
          if (blocking.length > 0) {
            lastErrors = blocking.map(d => ({
              path: d.path || d.rule || '$',
              rule: d.rule,
              severity: 'error',
              message: d.message
            }));
            lastDiagnostics = diagnostics;

            if (run.repairAttempts < run.maxRepairs) {
              run.repairAttempts += 1;
              emitEvent(run, {
                type: 'contract:repairing',
                attempt: run.repairAttempts,
                maxRepairs: run.maxRepairs,
                errors: lastErrors,
                diagnostics,
                rawText: attemptRawText
              });
              notifyRunUpdate(run);
              continue;
            }

            finishRun(
              run,
              'failed',
              { errors: lastErrors, diagnostics, error: formatErrorSummary(lastErrors) },
              {
                type: 'run:failed',
                error: formatErrorSummary(lastErrors),
                errors: lastErrors,
                diagnostics,
                rawText: attemptRawText,
                repairAttempts: run.repairAttempts,
                usage: run.usage,
                model: run.model || null,
                costUsd: run.costUsd,
                providerSessionId: run.providerSessionId,
                ...(worktreeInfo ? { worktreePath: worktreeInfo.worktreePath, branch: worktreeInfo.branch } : {})
              }
            );
            return;
          }
        }

        // Worktree file-scope audit (never silently merges edits into repoRoot)
        let audit = null;
        if (worktreeInfo) {
          if (controller.signal.aborted) {
            throw controller.signal.reason || new Error(run.cancelReason || 'Canceled');
          }
          audit = await wtManager.auditChanges({
            worktreePath: worktreeInfo.worktreePath,
            allowedFiles: job.allowedFiles,
            baseCommit: worktreeInfo.baseCommit || null
          });
          run.worktree = { ...run.worktree, audit };
        }

        const completedEvent = {
          type: 'run:completed',
          data: validatedData,
          rawText: attemptRawText,
          repairAttempts: run.repairAttempts,
          diagnostics,
          usage: run.usage,
          model: run.model || null,
          costUsd: run.costUsd,
          providerSessionId: run.providerSessionId
        };
        if (worktreeInfo) {
          completedEvent.worktreePath = worktreeInfo.worktreePath;
          completedEvent.branch = worktreeInfo.branch;
          completedEvent.audit = audit;
        }

        finishRun(
          run,
          'completed',
          { result: validatedData, diagnostics, errors: [], error: null },
          completedEvent
        );
        return;
      }
    } catch (err) {
      if ((run.cancelRequested || isAbortError(err)) && !run.timedOut) {
        if (worktreeInfo && !providerStarted && typeof wtManager?.removeWorktree === 'function') {
          try {
            await wtManager.removeWorktree({
              repoRoot: worktreeInfo.repoRoot,
              worktreePath: worktreeInfo.worktreePath,
              branch: worktreeInfo.branch
            });
          } catch {
            // best-effort cleanup on pre-exec cancel
          }
        }
        const reason = run.cancelReason || err?.message || 'Canceled';
        finishRun(
          run,
          'canceled',
          { error: reason },
          {
            type: 'run:canceled',
            reason,
            rawText: run.rawText,
            repairAttempts: run.repairAttempts,
            usage: run.usage,
            model: run.model || null,
            costUsd: run.costUsd,
            providerSessionId: run.providerSessionId,
            ...(worktreeInfo ? { worktreePath: worktreeInfo.worktreePath, branch: worktreeInfo.branch } : {})
          }
        );
        return;
      }

      const message = err?.message || String(err);
      const code = run.timedOut ? 'RUN_TIMEOUT' : err?.code;
      const errors = [{ path: '$', message, ...(code ? { code } : {}) }];
      finishRun(
        run,
        'failed',
        { error: message, errors },
        {
          type: 'run:failed',
          error: message,
          errors,
          diagnostics: run.diagnostics,
          rawText: run.rawText,
          repairAttempts: run.repairAttempts,
          usage: run.usage,
          model: run.model || null,
          costUsd: run.costUsd,
          providerSessionId: run.providerSessionId,
          ...(worktreeInfo ? { worktreePath: worktreeInfo.worktreePath, branch: worktreeInfo.branch } : {})
        }
      );
    }
  }

  function startRun(run) {
    run.status = 'running';
    run.startedAt = now();
    runningCount += 1;
    runningKeys.add(run.key);

    const p = executeRun(run).finally(() => {
      runningCount -= 1;
      runningKeys.delete(run.key);
      activePromises.delete(p);
      pruneOldRuns();
      pump();
    });
    activePromises.add(p);
  }

  function pump() {
    if (disposed) return;
    while (runningCount < limit && queue.length > 0) {
      // Find the earliest queued run whose (requirementId, stage) key is not currently running
      const idx = queue.findIndex((id) => {
        const candidate = runs.get(id);
        return candidate && candidate.status === 'queued' && !runningKeys.has(candidate.key);
      });
      if (idx === -1) break;
      const [runId] = queue.splice(idx, 1);
      const run = runs.get(runId);
      if (run && run.status === 'queued') {
        startRun(run);
      }
    }
  }

  function submit(job = {}) {
    if (disposed) {
      return { ok: false, code: 'POOL_DISPOSED', error: 'TaskRunnerPool has been disposed' };
    }
    if (!job || typeof job !== 'object') {
      return { ok: false, code: 'INVALID_JOB', error: 'Job object is required' };
    }
    const requirementId = job.requirementId !== undefined && job.requirementId !== null
      ? String(job.requirementId).trim()
      : '';
    const stage = typeof job.stage === 'string' ? job.stage.trim() : '';
    if (!requirementId || !stage) {
      return { ok: false, code: 'INVALID_JOB', error: 'requirementId and stage are required' };
    }

    const resolvedProvider = resolveProvider(job);
    if (!resolvedProvider) {
      return { ok: false, code: 'NO_PROVIDER', error: 'No agent provider configured for this job' };
    }

    const key = makeConflictKey(requirementId, stage);
    const effectivePolicy = job.conflictPolicy ?? conflictPolicy;
    if (effectivePolicy !== 'queue') {
      const existing = findActiveRunForKey(key);
      if (existing) {
        return {
          ok: false,
          code: 'DUPLICATE_ACTIVE_RUN',
          activeRunId: existing.runId,
          error: `Stage "${stage}" for requirement "${requirementId}" already has an active run (${existing.runId})`
        };
      }
    }

    const runId = job.runId ? String(job.runId) : createId();
    if (runs.has(runId)) {
      return { ok: false, code: 'DUPLICATE_RUN_ID', error: `Run ID already exists: ${runId}` };
    }

    const maxRepairs = Number.isInteger(job.maxRepairs) && job.maxRepairs >= 0
      ? job.maxRepairs
      : DEFAULT_MAX_REPAIRS;

    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });

    const initialModel = typeof job.model === 'string' && job.model.trim()
      ? job.model.trim()
      : (typeof job.spec?.model === 'string' && job.spec.model.trim() ? job.spec.model.trim() : '');

    const run = {
      runId,
      requirementId,
      stage,
      key,
      status: 'queued',
      providerId: resolvedProvider.id || job.providerId || 'unknown',
      providerSessionId: null,
      model: initialModel,
      costUsd: null,
      attempt: 0,
      repairAttempts: 0,
      maxRepairs,
      createdAt: now(),
      startedAt: null,
      finishedAt: null,
      usage: null,
      result: null,
      rawText: '',
      diagnostics: [],
      errors: [],
      error: null,
      worktree: null,
      lastSeq: 0,
      meta: job.meta ?? null,
      events: createRingBuffer(maxEventsPerRun),
      abortController: new AbortController(),
      cancelRequested: false,
      cancelReason: null,
      timedOut: false,
      timeoutTimer: null,
      settled: false,
      job,
      resolvedProvider,
      resolveDone,
      done
    };

    runs.set(runId, run);

    if (runningCount < limit && !runningKeys.has(key)) {
      startRun(run);
    } else {
      queue.push(runId);
      emitEvent(run, { type: 'run:queued', position: queue.length });
      notifyRunUpdate(run);
    }

    return {
      ok: true,
      runId,
      run: snapshotRun(run),
      done
    };
  }

  function cancel(runId, reason = 'Canceled by user') {
    const run = runs.get(runId);
    if (!run) {
      return { ok: false, code: 'NOT_FOUND', error: `Run not found: ${runId}` };
    }
    if (run.settled || run.status === 'completed' || run.status === 'failed' || run.status === 'canceled') {
      return { ok: false, code: 'ALREADY_FINISHED', status: run.status, error: `Run already finished (${run.status})` };
    }

    const reasonText = typeof reason === 'string' && reason
      ? reason
      : (typeof reason?.reason === 'string' && reason.reason ? reason.reason : 'Canceled by user');

    run.cancelRequested = true;
    run.cancelReason = reasonText;

    if (run.status === 'queued') {
      const idx = queue.indexOf(runId);
      if (idx !== -1) queue.splice(idx, 1);
      finishRun(
        run,
        'canceled',
        { error: reasonText },
        {
          type: 'run:canceled',
          reason: reasonText,
          rawText: '',
          repairAttempts: 0,
          usage: null,
          model: run.model || null,
          costUsd: run.costUsd,
          providerSessionId: null
        }
      );
      pruneOldRuns();
      return { ok: true, runId, status: 'canceled' };
    }

    const abortErr = new Error(reasonText);
    abortErr.name = 'AbortError';
    abortErr.code = 'ABORT_ERR';
    run.abortController.abort(abortErr);
    return { ok: true, runId, status: 'canceling' };
  }

  function getRun(runId) {
    const run = runs.get(runId);
    return run ? snapshotRun(run) : null;
  }

  function listRuns({ requirementId, stage, activeOnly = false } = {}) {
    const reqFilter = requirementId !== undefined && requirementId !== null ? String(requirementId) : null;
    const stageFilter = typeof stage === 'string' && stage ? stage : null;
    const out = [];
    for (const run of runs.values()) {
      if (
        reqFilter !== null &&
        run.requirementId !== reqFilter &&
        run.meta?.logicalRequirementId !== reqFilter
      ) {
        continue;
      }
      if (stageFilter !== null && run.stage !== stageFilter) continue;
      if (activeOnly && run.status !== 'queued' && run.status !== 'running') continue;
      out.push(snapshotRun(run));
    }
    return out;
  }

  function getRunEvents(runId, sinceSeq = 0) {
    const run = runs.get(runId);
    if (!run) return [];
    return run.events.since(sinceSeq);
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('subscribe listener must be a function');
    }
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  }

  async function dispose() {
    disposed = true;
    // Cancel all queued runs first
    const queuedCopy = queue.splice(0, queue.length);
    for (const id of queuedCopy) {
      cancel(id, 'Pool disposed');
    }
    // Abort all currently running runs
    for (const run of runs.values()) {
      if (run.status === 'running') {
        cancel(run.runId, 'Pool disposed');
      }
    }
    await Promise.allSettled([...activePromises]);
    subscribers.clear();
  }

  function getActiveRunCount() {
    let count = 0;
    for (const run of runs.values()) {
      if (run.status === 'queued' || run.status === 'running') count += 1;
    }
    return count;
  }

  function on(eventName, listener) {
    if (eventName === 'event' && typeof listener === 'function') {
      subscribers.add(listener);
    }
    return api;
  }

  function off(eventName, listener) {
    if (eventName === 'event' && typeof listener === 'function') {
      subscribers.delete(listener);
    }
    return api;
  }

  const api = {
    submit,
    startRun: submit,
    cancel,
    cancelRun: cancel,
    getRun,
    listRuns,
    getActiveRunCount,
    getRunEvents,
    subscribe,
    on,
    off,
    removeListener: off,
    dispose
  };

  return api;
}
