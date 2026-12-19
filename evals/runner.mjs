/**
 * MaiLuo 自动化评测执行器（CLI + 库模块，支持 `--offline` 无网络 CI 回归与 `--live` 实跑）。
 *
 * 用法：
 *   node evals/runner.mjs --offline
 *   node evals/runner.mjs --offline --json
 *   node evals/runner.mjs --offline --filter=db-audit
 *   node evals/runner.mjs --live
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPiCliProvider } from '../daemon/agent-provider.mjs';
import { parseExistingSchema } from '../daemon/workspace-indexer.mjs';
import { extractStageJson, normalizeStageContract } from '../electron/main/analyzer.mjs';
import { compileStageContext } from '../shared/context-compiler.mjs';
import { STAGE_REGISTRY, validateStageContract } from '../shared/contracts.mjs';
import { buildDraftPrompt, createEmptyStep, normalizeEntry } from '../src/draft.js';
import { GUIDE_STEPS } from '../src/session-key.js';
import { GOLDEN_CASES, scoreDbDesign, scoreDraftDedup } from './golden-vue-spring-demo.mjs';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LIVE_TIMEOUT_MS = 5 * 60_000;

const round4 = v => Math.round(Number(v || 0) * 10_000) / 10_000;

async function collectProviderOutput(provider, spec, timeoutMs = DEFAULT_LIVE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(new Error(`Live eval timed out after ${timeoutMs}ms`)), timeoutMs)
    : null;
  timer?.unref?.();

  const textChunks = [];
  let resultEvent = null;
  try {
    for await (const ev of provider.execute(spec, controller.signal)) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'agent:text_delta' && typeof ev.text === 'string') {
        textChunks.push(ev.text);
      } else if (ev.type === 'result') {
        resultEvent = ev;
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (resultEvent?.isError) {
    const errText = Array.isArray(resultEvent.errors) && resultEvent.errors.length
      ? resultEvent.errors.join('; ')
      : (resultEvent.text || 'Pi CLI returned an error result');
    throw new Error(errText);
  }

  return {
    structuredOutput: resultEvent?.structuredOutput ?? null,
    text: (resultEvent && typeof resultEvent.text === 'string' && resultEvent.text.trim())
      ? resultEvent.text
      : textChunks.join(''),
  };
}

function buildDraftForEvalCase(evalCase) {
  const stepKey = String(evalCase?.input?.stepKey || 'flow');
  const draft = Object.fromEntries(GUIDE_STEPS.map(step => [step.key, createEmptyStep()]));
  if (!draft[stepKey]) draft[stepKey] = createEmptyStep();
  const existing = Array.isArray(evalCase?.input?.existingEntries) ? evalCase.input.existingEntries : [];
  draft[stepKey].entries = existing
    .map((line, i) => {
      const entry = normalizeEntry(line, 'me');
      if (!entry) return null;
      return { id: `e${i + 1}`, ...entry, confirmed: true };
    })
    .filter(Boolean);
  const objections = Array.isArray(evalCase?.input?.objections) ? evalCase.input.objections : [];
  draft[stepKey].objections = objections.map(obj => ({
    reason: String(obj?.reason || ''),
    proposalText: String(obj?.proposalText || ''),
  }));
  return { stepKey, draft };
}

/**
 * 创建面向 `--live` CLI 的默认实跑评测器：
 * 先执行 `provider.checkHealth()` 探测 Pi CLI 可用性，再针对用例项目（默认 `vue-spring-demo`）
 * 使用 `compileStageContext` + `createPiCliProvider()` + `validateStageContract` 执行真实评测。
 */
export function createDefaultLiveEvaluator({
  repoRoot = DEFAULT_REPO_ROOT,
  provider = null,
  model = '',
  timeoutMs = DEFAULT_LIVE_TIMEOUT_MS,
} = {}) {
  const activeProvider = provider || createPiCliProvider();
  let healthPromise = null;
  const schemaCache = new Map();

  async function ensureHealthy() {
    if (!healthPromise) {
      healthPromise = Promise.resolve(activeProvider.checkHealth());
    }
    const health = await healthPromise;
    if (!health?.ok) {
      const detail = health?.error ? ` (${health.error})` : '';
      throw new Error(
        `Pi CLI is unavailable for --live eval${detail}. `
        + 'Install Pi CLI (`pi`) on PATH (or set MAILUO_PI_BIN), '
        + 'or run `node evals/runner.mjs --offline` for offline CI regression.'
      );
    }
    return health;
  }

  async function getExistingSchema(projectDir) {
    if (!schemaCache.has(projectDir)) {
      schemaCache.set(projectDir, parseExistingSchema(projectDir).catch(() => null));
    }
    return await schemaCache.get(projectDir);
  }

  return async function evaluateLiveCase(evalCase) {
    await ensureHealthy();

    const projectName = String(evalCase?.project || 'vue-spring-demo');
    const projectDir = path.resolve(repoRoot, projectName);
    if (!existsSync(projectDir)) {
      throw new Error(`Eval project directory not found: ${projectDir}`);
    }

    if (evalCase.kind === 'dbDesign') {
      const stageEntry = STAGE_REGISTRY.dbDesign;
      const existingSchema = await getExistingSchema(projectDir);
      const compiled = compileStageContext({
        stage: 'dbDesign',
        requirementName: evalCase.input?.requirementName || evalCase.name || '',
        notes: evalCase.input?.notes || '',
        existingSchema,
        dbDialect: evalCase.input?.dialect || 'mysql',
        frontendRel: existsSync(path.join(projectDir, 'frontend')) ? 'frontend' : '',
        backendRel: existsSync(path.join(projectDir, 'backend')) ? 'backend' : '',
      });

      const { structuredOutput, text } = await collectProviderOutput(
        activeProvider,
        {
          cwd: projectDir,
          systemPrompt: compiled.systemPrompt,
          userPrompt: compiled.userPrompt,
          model: model || undefined,
          maxTurns: stageEntry?.maxTurns,
          toolPolicy: stageEntry?.toolPolicy,
          jsonSchema: stageEntry?.jsonSchema,
        },
        timeoutMs
      );

      const candidate = structuredOutput ?? extractStageJson('dbDesign', text);
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('Live dbDesign run did not return a valid JSON contract');
      }

      const prepared = typeof candidate.dialect === 'string'
        ? { ...candidate, dialect: candidate.dialect.trim().toLowerCase() }
        : candidate;
      const validation = validateStageContract('dbDesign', prepared);
      if (!validation.success) {
        const msg = (validation.errors || [])
          .map(e => `${e.path || '$'}: ${e.message}`)
          .join('; ');
        throw new Error(`Live dbDesign contract validation failed: ${msg || 'invalid schema'}`);
      }
      return normalizeStageContract('dbDesign', validation.data) ?? validation.data;
    }

    if (evalCase.kind === 'draftDedup') {
      const { stepKey, draft } = buildDraftForEvalCase(evalCase);
      const userPrompt = buildDraftPrompt({
        steps: GUIDE_STEPS,
        draft,
        key: stepKey,
        mode: 'continue',
        name: evalCase.name || evalCase.id || '需求草稿评测',
        notes: evalCase.input?.notes || '',
      });
      const readOnlyPolicy = STAGE_REGISTRY.dbDesign?.toolPolicy || {
        mode: 'read-only',
        allowedTools: ['Read', 'Glob', 'Grep'],
      };
      const { structuredOutput, text } = await collectProviderOutput(
        activeProvider,
        {
          cwd: projectDir,
          userPrompt,
          model: model || undefined,
          maxTurns: 8,
          toolPolicy: readOnlyPolicy,
        },
        timeoutMs
      );
      return structuredOutput ?? text;
    }

    throw new Error(`Unsupported live eval case kind: ${evalCase.kind}`);
  };
}

function scoreCase(evalCase, output) {
  if (evalCase.kind === 'dbDesign') {
    return scoreDbDesign(output, { ...(evalCase.expected || {}), threshold: evalCase.threshold });
  }
  if (evalCase.kind === 'draftDedup') {
    return scoreDraftDedup(evalCase, output);
  }
  throw new Error(`Unsupported eval case kind: ${evalCase.kind}`);
}

/**
 * 运行评测集并返回结构化报告。
 * @param {{ mode?: 'offline' | 'live', cases?: Array<object>, evaluator?: Function, filter?: string }} [options]
 */
export async function runEvalSuite({
  mode = 'offline',
  cases = GOLDEN_CASES,
  evaluator = null,
  filter = '',
} = {}) {
  const normalizedMode = mode === 'live' ? 'live' : 'offline';
  const needle = String(filter || '').trim().toLowerCase();
  const selected = (Array.isArray(cases) ? cases : []).filter(c => (
    !needle
    || String(c.id || '').toLowerCase().includes(needle)
    || String(c.name || '').toLowerCase().includes(needle)
    || String(c.kind || '').toLowerCase().includes(needle)
  ));

  const results = [];
  for (const evalCase of selected) {
    const t0 = Date.now();
    let output;
    try {
      if (typeof evaluator === 'function') {
        output = await evaluator(evalCase);
      } else if (normalizedMode === 'offline') {
        output = evalCase.sampleOutput;
      } else {
        throw new Error('Live eval mode requires an `evaluator(evalCase)` callback');
      }
      const scored = scoreCase(evalCase, output);
      results.push({
        id: evalCase.id,
        name: evalCase.name,
        kind: evalCase.kind,
        score: scored.score,
        threshold: Number(evalCase.threshold ?? 0.8),
        pass: !!scored.pass,
        durationMs: Date.now() - t0,
        breakdown: scored.breakdown,
        details: scored.details,
      });
    } catch (err) {
      results.push({
        id: evalCase.id,
        name: evalCase.name,
        kind: evalCase.kind,
        score: 0,
        threshold: Number(evalCase.threshold ?? 0.8),
        pass: false,
        durationMs: Date.now() - t0,
        breakdown: {},
        details: [err?.message || String(err)],
      });
    }
  }

  const total = results.length;
  const passed = results.filter(r => r.pass).length;
  const failed = total - passed;
  const avgScore = total ? round4(results.reduce((acc, r) => acc + r.score, 0) / total) : 0;
  const passRate = total ? round4(passed / total) : 0;

  return {
    mode: normalizedMode,
    timestamp: new Date().toISOString(),
    total,
    passed,
    failed,
    avgScore,
    passRate,
    results,
  };
}

function padRight(str, width) {
  const s = String(str ?? '');
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

/** 将结构化评测报告格式化为易读的终端表格。 */
export function formatConsoleReport(report) {
  const rows = Array.isArray(report?.results) ? report.results : [];
  const idW = Math.max(10, ...rows.map(r => String(r.id).length));
  const kindW = Math.max(10, ...rows.map(r => String(r.kind).length));
  const header = `${padRight('CASE ID', idW)}  ${padRight('KIND', kindW)}  ${padRight('SCORE', 7)}  ${padRight('STATUS', 6)}  TIME`;
  const sep = '-'.repeat(header.length + 6);
  const lines = [
    `MaiLuo Eval Report [${report.mode}] (${report.timestamp})`,
    sep,
    header,
    sep,
  ];
  for (const r of rows) {
    const scoreStr = r.score.toFixed(2);
    const statusStr = r.pass ? 'PASS' : 'FAIL';
    lines.push(`${padRight(r.id, idW)}  ${padRight(r.kind, kindW)}  ${padRight(scoreStr, 7)}  ${padRight(statusStr, 6)}  ${r.durationMs}ms`);
    if (!r.pass && Array.isArray(r.details) && r.details.length) {
      for (const d of r.details) lines.push(`  - ${d}`);
    }
  }
  lines.push(sep);
  lines.push(`Summary: ${report.passed}/${report.total} passed (${Math.round(report.passRate * 100)}%), avgScore=${report.avgScore.toFixed(4)}`);
  return lines.join('\n');
}

/** 解析命令行参数：`--offline` / `--live` / `--json` / `--filter=<substr>` */
export function parseCliArgs(argv = []) {
  const opts = { mode: 'offline', json: false, filter: '' };
  for (const arg of argv) {
    if (arg === '--offline') opts.mode = 'offline';
    else if (arg === '--live') opts.mode = 'live';
    else if (arg === '--json') opts.json = true;
    else if (arg.startsWith('--filter=')) opts.filter = arg.slice('--filter='.length);
  }
  return opts;
}

const isCliEntry = process.argv[1]
  && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isCliEntry) {
  const cli = parseCliArgs(process.argv.slice(2));
  const evaluator = cli.mode === 'live' ? createDefaultLiveEvaluator() : null;
  const report = await runEvalSuite({ mode: cli.mode, filter: cli.filter, evaluator });
  if (cli.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatConsoleReport(report)}\n`);
  }
  process.exit(report.failed === 0 && report.total > 0 ? 0 : 1);
}
