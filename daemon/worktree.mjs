import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);
const WORKTREE_CONTAINER_DIR = '.mailuo-worktrees';
const DEFAULT_MAX_DIFF_CHARS = 200_000;
const MAILUO_BRANCH_RE = /^mailuo\/[A-Za-z0-9._/-]+$/;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

function normalizeOptionalBaseCommit(baseCommit) {
  if (baseCommit === undefined || baseCommit === null || baseCommit === '') return null;
  const s = String(baseCommit).trim();
  if (!GIT_SHA_RE.test(s)) {
    throw new Error(`Invalid baseCommit SHA: ${JSON.stringify(baseCommit)}`);
  }
  return s;
}

function isStrictlyInside(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return Boolean(rel) && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function tryLstatSync(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function assertValidBaseRef(baseRef) {
  const ref = String(baseRef ?? '').trim();
  if (!ref || ref.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(ref)) {
    throw new Error(`Invalid baseRef: ${JSON.stringify(baseRef)}`);
  }
  return ref;
}

function assertMailuoBranch(branch) {
  const b = String(branch ?? '').trim();
  if (
    !b ||
    !MAILUO_BRANCH_RE.test(b) ||
    b.includes('..') ||
    b.includes('//') ||
    b.endsWith('/') ||
    b.endsWith('.lock')
  ) {
    throw new Error(`Refusing to delete non-mailuo or invalid branch: ${JSON.stringify(branch)}`);
  }
  return b;
}

function assertWorktreeInsideContainer(resolvedRoot, worktreePath) {
  if (!worktreePath || typeof worktreePath !== 'string') {
    throw new Error('worktreePath must be a non-empty string');
  }
  const containerDir = path.resolve(resolvedRoot, WORKTREE_CONTAINER_DIR);
  const resolvedWt = path.resolve(worktreePath);
  if (!isStrictlyInside(containerDir, resolvedWt)) {
    throw new Error(`Worktree path escapes ${WORKTREE_CONTAINER_DIR} container: ${resolvedWt}`);
  }

  const containerLstat = tryLstatSync(containerDir);
  if (containerLstat) {
    if (containerLstat.isSymbolicLink()) {
      throw new Error(`Worktree container directory must not be a symbolic link: ${containerDir}`);
    }
    const realContainer = fs.realpathSync(containerDir);
    const rootLstat = tryLstatSync(resolvedRoot);
    if (rootLstat) {
      const realRoot = fs.realpathSync(resolvedRoot);
      if (!isStrictlyInside(realRoot, realContainer)) {
        throw new Error(`Worktree container escapes repoRoot via symlink: ${containerDir}`);
      }
    }

    const rel = path.relative(containerDir, resolvedWt);
    const segments = rel.split(path.sep).filter(Boolean);
    let cur = containerDir;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      const st = tryLstatSync(cur);
      if (!st) break;
      if (st.isSymbolicLink()) {
        throw new Error(`Worktree path contains symbolic link escape: ${resolvedWt}`);
      }
      const realCur = fs.realpathSync(cur);
      if (!isStrictlyInside(realContainer, realCur)) {
        throw new Error(`Worktree path escapes ${WORKTREE_CONTAINER_DIR} via symlink: ${resolvedWt}`);
      }
    }
  } else {
    const wtLstat = tryLstatSync(resolvedWt);
    if (wtLstat && wtLstat.isSymbolicLink()) {
      throw new Error(`Worktree path must not be a symbolic link: ${resolvedWt}`);
    }
  }

  return resolvedWt;
}

async function defaultExecGit(args, { cwd }) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 };
  } catch (err) {
    const wrapped = new Error(
      `git ${args.join(' ')} failed: ${String(err?.stderr || err?.message || err).trim()}`
    );
    wrapped.code = err?.code ?? 1;
    wrapped.stdout = String(err?.stdout ?? '');
    wrapped.stderr = String(err?.stderr ?? '');
    wrapped.args = args;
    throw wrapped;
  }
}

async function runGit(execGitFn, args, cwd) {
  const res = await execGitFn(args, { cwd });
  if (typeof res === 'string') {
    return { stdout: res, stderr: '', exitCode: 0 };
  }
  return {
    stdout: String(res?.stdout ?? ''),
    stderr: String(res?.stderr ?? ''),
    exitCode: typeof res?.exitCode === 'number' ? res.exitCode : 0
  };
}

/** Normalize a relative path to clean POSIX form (forward slashes, no leading ./ or /). */
export function normalizePosixPath(input) {
  if (typeof input !== 'string') return '';
  let p = input.trim().replace(/\\/g, '/');
  if (!p) return '';
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  // Strip trailing globstar suffixes if caller passed directory glob patterns
  p = p.replace(/\/\*\*$/, '').replace(/\/\*$/, '');
  const normalized = path.posix.normalize(p);
  if (normalized === '.' || normalized === './') return '.';
  return normalized.replace(/\/+$/, '');
}

function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/[0-7]/.test(next) && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const escapes = { n: 10, r: 13, t: 9, '\\': 92, '"': 34, a: 7, b: 8, f: 12, v: 11 };
      if (escapes[next] !== undefined) {
        bytes.push(escapes[next]);
        i += 1;
        continue;
      }
    }
    const buf = Buffer.from(inner[i], 'utf8');
    for (const b of buf) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

function splitRenamePair(rawPath) {
  // Handle quoted or unquoted "old -> new"
  let inQuotes = false;
  for (let i = 0; i < rawPath.length; i += 1) {
    const ch = rawPath[i];
    if (ch === '"' && rawPath[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && rawPath.slice(i, i + 4) === ' -> ') {
      return [rawPath.slice(0, i), rawPath.slice(i + 4)];
    }
  }
  return [rawPath];
}

/**
 * Parse `git status --porcelain=v1 -uall` output into normalized POSIX file records.
 * Never trims the leading whitespace of the first line (column 0 is the index status code).
 */
export function parsePorcelainStatus(stdout) {
  const entries = [];
  if (typeof stdout !== 'string' || !stdout) return entries;
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    const rawRest = line.slice(3);
    if (!rawRest) continue;
    const isRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C';
    const rawPaths = isRenameOrCopy ? splitRenamePair(rawRest) : [rawRest];
    for (const rp of rawPaths) {
      const normalized = normalizePosixPath(unquoteGitPath(rp));
      if (normalized && normalized !== '.') {
        entries.push({ status, path: normalized, untracked: status === '??' });
      }
    }
  }
  return entries;
}

function sanitizeRunId(runId) {
  const s = String(runId ?? '').trim();
  if (!s) throw new Error('runId is required to create a worktree');
  if (s.includes('..') || /[/\\\s~^:?*[\]@{}\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`Invalid runId for worktree/branch: ${JSON.stringify(runId)}`);
  }
  return s;
}

function sanitizeSlug(slug) {
  const raw = String(slug ?? '').trim().toLowerCase();
  const cleaned = raw
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 48);
  return cleaned || 'task';
}

function compileAllowedMatcher(allowedFiles) {
  const rules = [];
  for (const entry of (Array.isArray(allowedFiles) ? allowedFiles : [])) {
    if (typeof entry !== 'string') continue;
    const raw = entry.trim().replace(/\\/g, '/');
    if (!raw) continue;
    if (raw.split('/').some(seg => seg === '..')) {
      throw new Error(`Invalid allowedFiles entry (path traversal): ${JSON.stringify(entry)}`);
    }
    const normalized = normalizePosixPath(raw);
    if (!normalized) continue;
    if (normalized === '.' && raw !== '.') {
      throw new Error(`Invalid allowedFiles entry (implicit root escalation): ${JSON.stringify(entry)}`);
    }
    rules.push(normalized);
  }

  if (rules.length === 0) return () => false;
  if (rules.includes('.')) return () => true;

  const uniqueRules = [...new Set(rules)];
  return (filePath) => {
    const p = normalizePosixPath(filePath);
    if (!p || p === '.') return false;
    for (const rule of uniqueRules) {
      if (p === rule || p.startsWith(`${rule}/`)) {
        return true;
      }
    }
    return false;
  };
}

function parseNameOnlyLines(stdout) {
  const out = [];
  if (typeof stdout !== 'string' || !stdout) return out;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const normalized = normalizePosixPath(unquoteGitPath(trimmed));
    if (normalized && normalized !== '.') {
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Isolated Git worktree manager for safe parallel `implement` runs and file-scope auditing.
 */
export function createWorktreeManager({ execGit = defaultExecGit } = {}) {
  async function assertGitRepo(repoRoot, baseRef = 'HEAD') {
    if (!repoRoot || typeof repoRoot !== 'string') {
      throw new Error('repoRoot must be a non-empty directory path');
    }
    const safeBaseRef = assertValidBaseRef(baseRef);
    const resolved = path.resolve(repoRoot);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`repoRoot does not exist: ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`repoRoot is not a directory: ${resolved}`);
    }

    const inside = await runGit(execGit, ['rev-parse', '--is-inside-work-tree'], resolved);
    if (inside.stdout.trim() !== 'true') {
      throw new Error(`Not a git repository: ${resolved}`);
    }

    // Resolve baseRef to an immutable commit SHA (fails clearly on an empty repo with unborn HEAD)
    let baseCommit;
    try {
      const revRes = await runGit(execGit, ['rev-parse', '--verify', `${safeBaseRef}^{commit}`], resolved);
      baseCommit = revRes.stdout.trim();
    } catch {
      throw new Error(`Git repository has no valid commit for ref "${safeBaseRef}": ${resolved}`);
    }
    if (!GIT_SHA_RE.test(baseCommit)) {
      throw new Error(`Failed to resolve valid commit SHA for ref "${safeBaseRef}": ${resolved}`);
    }

    return { resolvedRoot: resolved, baseCommit };
  }

  /**
   * Create `.mailuo-worktrees/<runId>` on branch `mailuo/<slug>-<runId>`.
   */
  async function createWorktree({ repoRoot, runId, slug = 'task', baseRef = 'HEAD' } = {}) {
    const safeBaseRef = assertValidBaseRef(baseRef);
    const { resolvedRoot, baseCommit } = await assertGitRepo(repoRoot, safeBaseRef);
    const safeRunId = sanitizeRunId(runId);
    const safeSlug = sanitizeSlug(slug);

    const containerDir = path.join(resolvedRoot, WORKTREE_CONTAINER_DIR);
    const worktreePath = assertWorktreeInsideContainer(resolvedRoot, path.join(containerDir, safeRunId));

    const branch = `mailuo/${safeSlug}-${safeRunId}`;
    fs.mkdirSync(containerDir, { recursive: true });
    assertWorktreeInsideContainer(resolvedRoot, worktreePath);

    await runGit(execGit, ['worktree', 'add', '-b', branch, worktreePath, baseCommit], resolvedRoot);
    return {
      worktreePath,
      branch,
      repoRoot: resolvedRoot,
      baseRef: safeBaseRef,
      baseCommit
    };
  }

  /**
   * Audit all modified/added/deleted/renamed/untracked files inside `worktreePath`
   * against `allowedFiles` (supports exact POSIX paths and directory prefixes).
   * When `baseCommit` is provided, also diffs against `baseCommit` so committed changes cannot bypass audit.
   */
  async function auditChanges({ worktreePath, allowedFiles = [], baseCommit = null } = {}) {
    if (!worktreePath || typeof worktreePath !== 'string') {
      throw new Error('worktreePath is required for auditChanges');
    }
    const isAllowed = compileAllowedMatcher(allowedFiles);
    const safeBaseCommit = normalizeOptionalBaseCommit(baseCommit);
    const resolvedWorktree = path.resolve(worktreePath);

    const tasks = [
      runGit(execGit, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], resolvedWorktree)
    ];
    if (safeBaseCommit) {
      tasks.push(
        runGit(
          execGit,
          ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', safeBaseCommit],
          resolvedWorktree
        )
      );
    }

    const [statusRes, diffRes] = await Promise.all(tasks);
    const entries = parsePorcelainStatus(statusRes.stdout);
    const changedSet = new Set(entries.map(e => e.path));
    if (diffRes) {
      for (const filePath of parseNameOnlyLines(diffRes.stdout)) {
        changedSet.add(filePath);
      }
    }
    const changedFiles = [...changedSet].sort();

    const allowedChanged = [];
    const unauthorizedFiles = [];
    for (const file of changedFiles) {
      if (isAllowed(file)) {
        allowedChanged.push(file);
      } else {
        unauthorizedFiles.push(file);
      }
    }

    return {
      ok: unauthorizedFiles.length === 0,
      changedFiles,
      allowedChanged,
      unauthorizedFiles
    };
  }

  /**
   * Return unified git diff + stat summary + untracked file list for `worktreePath`.
   */
  async function getDiff({ worktreePath, maxChars = DEFAULT_MAX_DIFF_CHARS, baseCommit = null } = {}) {
    if (!worktreePath || typeof worktreePath !== 'string') {
      throw new Error('worktreePath is required for getDiff');
    }
    const diffBase = normalizeOptionalBaseCommit(baseCommit) || 'HEAD';
    const resolvedWorktree = path.resolve(worktreePath);
    const [diffRes, statRes, statusRes] = await Promise.all([
      runGit(execGit, ['-c', 'core.quotepath=false', 'diff', diffBase], resolvedWorktree),
      runGit(execGit, ['-c', 'core.quotepath=false', 'diff', diffBase, '--stat'], resolvedWorktree),
      runGit(execGit, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], resolvedWorktree)
    ]);

    const untrackedFiles = [...new Set(
      parsePorcelainStatus(statusRes.stdout).filter(e => e.untracked).map(e => e.path)
    )].sort();

    const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MAX_DIFF_CHARS;
    const rawPatch = diffRes.stdout;
    const truncated = rawPatch.length > limit;
    const patch = truncated ? rawPatch.slice(0, limit) : rawPatch;
    const stat = statRes.stdout.trim();
    const summaryParts = [];
    if (stat) summaryParts.push(stat);
    if (untrackedFiles.length > 0) {
      summaryParts.push(`Untracked files (${untrackedFiles.length}): ${untrackedFiles.join(', ')}`);
    }

    return {
      patch,
      stat,
      summary: summaryParts.join('\n'),
      untrackedFiles,
      truncated
    };
  }

  /**
   * Cleanly remove the git worktree and delete its associated branch.
   */
  async function removeWorktree({ repoRoot, worktreePath, branch, force = true } = {}) {
    if (!repoRoot || typeof repoRoot !== 'string') {
      throw new Error('repoRoot is required for removeWorktree');
    }
    const resolvedRoot = path.resolve(repoRoot);
    const safeWt = worktreePath ? assertWorktreeInsideContainer(resolvedRoot, worktreePath) : null;
    const safeBranch = branch ? assertMailuoBranch(branch) : null;
    const warnings = [];

    if (safeWt) {
      const removeArgs = force
        ? ['worktree', 'remove', '--force', '--', safeWt]
        : ['worktree', 'remove', '--', safeWt];
      try {
        await runGit(execGit, removeArgs, resolvedRoot);
      } catch (err) {
        warnings.push(err?.message || String(err));
        // Re-verify containment right before fallback rmSync
        assertWorktreeInsideContainer(resolvedRoot, safeWt);
        try {
          fs.rmSync(safeWt, { recursive: true, force: true });
        } catch (rmErr) {
          warnings.push(rmErr?.message || String(rmErr));
        }
        try {
          await runGit(execGit, ['worktree', 'prune'], resolvedRoot);
        } catch (pruneErr) {
          warnings.push(pruneErr?.message || String(pruneErr));
        }
      }
    }

    if (safeBranch) {
      try {
        await runGit(execGit, ['branch', '-D', '--', safeBranch], resolvedRoot);
      } catch (err) {
        const msg = String(err?.stderr || err?.message || '').toLowerCase();
        if (!msg.includes('not found')) {
          warnings.push(err?.message || String(err));
        }
      }
    }

    return {
      ok: true,
      worktreePath: safeWt,
      branch: safeBranch,
      warnings
    };
  }

  return {
    createWorktree,
    auditChanges,
    getDiff,
    removeWorktree
  };
}
