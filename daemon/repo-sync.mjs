import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildDdl } from '../src/db-design.js';

/**
 * Opt-in Git 友好型 `.mailuo/` 产物导出与外部编辑检测模块（严格遵守 NFR-1：仅在显式调用时写盘）。
 *
 * 目录约定：
 *   <repoRoot>/.mailuo/reqs/<slug>/
 *     ├── spec.json
 *     ├── spec.md
 *     ├── db-design.json
 *     ├── schema.sql
 *     ├── migration.sql
 *     └── .hashes.json
 */

const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const HASHES_FILENAME = '.hashes.json';
const WINDOWS_RESERVED_RE =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.[a-zA-Z0-9._-]*)?$/i;

function normalizeLf(text) {
  const s = String(text ?? '').replace(/\r\n/g, '\n');
  if (!s) return '';
  return s.endsWith('\n') ? s : `${s}\n`;
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function isStrictlyInside(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return Boolean(rel) && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveRequirementDir(repoRoot, slug) {
  if (!repoRoot || typeof repoRoot !== 'string' || !repoRoot.trim()) {
    throw new Error('repoRoot is required');
  }
  const cleanSlug = String(slug ?? '').trim();
  if (
    !cleanSlug ||
    !SLUG_RE.test(cleanSlug) ||
    cleanSlug.includes('..') ||
    WINDOWS_RESERVED_RE.test(cleanSlug) ||
    /[.\s]$/.test(cleanSlug)
  ) {
    throw new Error(`Invalid requirement slug: "${slug}"`);
  }
  const baseDir = path.resolve(repoRoot, '.mailuo', 'reqs');
  const targetDir = path.resolve(baseDir, cleanSlug);
  if (!isStrictlyInside(baseDir, targetDir)) {
    throw new Error(`Slug escapes .mailuo/reqs directory: "${slug}"`);
  }
  return { baseDir, targetDir, slug: cleanSlug };
}

/**
 * Verify no path segment below `<repoRoot>` (up to targetDir) is a symbolic link and that the
 * resolved target directory stays strictly inside realpath(repoRoot). Guards against symlink
 * planting inside `.mailuo/` before any file write.
 */
async function assertNoSymlinkEscape(repoRoot, targetDir) {
  const rootResolved = path.resolve(repoRoot);
  let realRoot = rootResolved;
  try {
    realRoot = await realpath(rootResolved);
  } catch { /* repoRoot may not exist yet */ }

  const segments = path.relative(rootResolved, targetDir).split(path.sep).filter(Boolean);
  let cur = rootResolved;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = await lstat(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to export through symbolic link: ${cur}`);
    }
  }

  try {
    const realTarget = await realpath(targetDir);
    if (!isStrictlyInside(realRoot, realTarget)) {
      throw new Error(`Export target escapes repoRoot: ${targetDir}`);
    }
  } catch (err) {
    if (err && typeof err === 'object' && err.message && /escapes repoRoot/.test(err.message)) {
      throw err;
    }
    // Target (or parent) does not exist yet; create it and re-verify via realpath.
    await mkdir(targetDir, { recursive: true });
    const realTarget = await realpath(targetDir);
    if (!isStrictlyInside(realRoot, realTarget)) {
      throw new Error(`Export target escapes repoRoot: ${targetDir}`);
    }
  }
}

/**
 * Verify an existing file target is a regular file (not a symlink/directory) and stays inside targetDir.
 */
async function assertRegularFileTarget(targetDir, filename) {
  const fullPath = path.join(targetDir, filename);
  let st;
  try {
    st = await lstat(fullPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symbolic link: ${fullPath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Export target is not a regular file: ${fullPath}`);
  }
}

function renderSpecMarkdown({ slug, requirement, draftText }) {
  const req = requirement && typeof requirement === 'object' ? requirement : {};
  const title = String(req.name || slug);
  const lines = [`# ${title}`, ''];

  const meta = [];
  if (req.id) meta.push(`- ID: \`${req.id}\``);
  meta.push(`- Slug: \`${slug}\``);
  if (req.stage) meta.push(`- Stage: \`${req.stage}\``);
  if (req.status) meta.push(`- Status: \`${req.status}\``);
  if (meta.length) {
    lines.push(...meta, '');
  }

  if (req.notes && String(req.notes).trim()) {
    lines.push('## Notes', '', String(req.notes).trim(), '');
  }

  const draftBody = String(draftText ?? '').trim();
  lines.push('## Specification', '', draftBody || '_No draft text provided._', '');

  const profile = req.profile && typeof req.profile === 'object' ? req.profile : null;
  if (profile) {
    const profileLines = [];
    if (profile.goal) profileLines.push(`- **Goal**: ${profile.goal}`);
    if (profile.background) profileLines.push(`- **Background**: ${profile.background}`);
    if (profile.scope) profileLines.push(`- **Scope**: ${profile.scope}`);
    if (profile.constraints) profileLines.push(`- **Constraints**: ${profile.constraints}`);
    if (Array.isArray(profile.acceptance) && profile.acceptance.length) {
      profileLines.push('- **Acceptance**:');
      for (const item of profile.acceptance) {
        profileLines.push(`  - ${item}`);
      }
    }
    if (profileLines.length) {
      lines.push('## Profile', '', ...profileLines, '');
    }
  }

  if (Array.isArray(req.openQuestions) && req.openQuestions.length) {
    lines.push('## Open Questions', '');
    for (const q of req.openQuestions) {
      lines.push(`- ${q}`);
    }
    lines.push('');
  }

  return normalizeLf(lines.join('\n'));
}

function renderSchemaSql({ requirement, dbDesign, ddl }) {
  if (typeof ddl === 'string' && ddl.length > 0) {
    return normalizeLf(ddl);
  }
  if (dbDesign && typeof dbDesign === 'object' && Array.isArray(dbDesign.tables) && dbDesign.tables.length > 0) {
    const dialect = dbDesign.dialect || 'mysql';
    return normalizeLf(buildDdl(dbDesign, dialect, null, { title: requirement?.name || '' }));
  }
  return '-- No schema DDL generated yet.\n';
}

function renderMigrationSql({ migrationDdl }) {
  if (typeof migrationDdl === 'string' && migrationDdl.length > 0) {
    return normalizeLf(migrationDdl);
  }
  return '-- No migration DDL generated yet.\n';
}

/**
 * 显式导出单个需求的设计产物到仓库 `.mailuo/reqs/<slug>/` 并记录 SHA-256 指纹。
 */
export async function exportRequirementToRepo({
  repoRoot,
  slug,
  requirement = null,
  draftText = '',
  dbDesign = null,
  codeDesign = null,
  ddl = null,
  migrationDdl = null,
} = {}) {
  const { targetDir, slug: cleanSlug } = resolveRequirementDir(repoRoot, slug);
  await assertNoSymlinkEscape(repoRoot, targetDir);
  await mkdir(targetDir, { recursive: true });

  const specJsonContent = `${JSON.stringify({
    schemaVersion: 1,
    slug: cleanSlug,
    requirement: requirement ?? null,
    draftText: String(draftText ?? ''),
  }, null, 2)}\n`;

  const specMdContent = renderSpecMarkdown({ slug: cleanSlug, requirement, draftText });
  const dbDesignJsonContent = `${JSON.stringify(dbDesign ?? null, null, 2)}\n`;
  const schemaSqlContent = renderSchemaSql({ requirement, dbDesign, ddl });
  const migrationSqlContent = renderMigrationSql({ migrationDdl });

  const filesToWrite = {
    'spec.json': specJsonContent,
    'spec.md': specMdContent,
    'db-design.json': dbDesignJsonContent,
    ...(typeof codeDesign?.document === 'string' && codeDesign.document.trim()
      ? { 'code-design.md': normalizeLf(codeDesign.document) } : {}),
    'schema.sql': schemaSqlContent,
    'migration.sql': migrationSqlContent,
  };

  const hashes = {};
  for (const [filename, content] of Object.entries(filesToWrite)) {
    await assertRegularFileTarget(targetDir, filename);
    const buf = Buffer.from(content, 'utf8');
    await writeFile(path.join(targetDir, filename), buf);
    hashes[filename] = sha256Hex(buf);
  }

  const hashManifest = {
    algorithm: 'sha256',
    slug: cleanSlug,
    exportedAt: new Date().toISOString(),
    files: hashes,
  };
  await assertRegularFileTarget(targetDir, HASHES_FILENAME);
  await writeFile(
    path.join(targetDir, HASHES_FILENAME),
    `${JSON.stringify(hashManifest, null, 2)}\n`,
    'utf8',
  );

  return {
    dir: targetDir,
    slug: cleanSlug,
    files: Object.keys(filesToWrite),
    hashes,
  };
}

/**
 * 比对 `.mailuo/reqs/<slug>/` 当前文件与 `.hashes.json` 中的 SHA-256，识别外部手工改动或缺失文件。
 */
export async function detectExternalChanges({ repoRoot, slug } = {}) {
  const { targetDir, slug: cleanSlug } = resolveRequirementDir(repoRoot, slug);
  const hashesPath = path.join(targetDir, HASHES_FILENAME);

  let manifest;
  try {
    const raw = await readFile(hashesPath, 'utf8');
    manifest = JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        slug: cleanSlug,
        tracked: false,
        hasChanges: false,
        modifiedFiles: [],
        missingFiles: [],
      };
    }
    throw err;
  }

  const expectedFiles = manifest && typeof manifest.files === 'object' && manifest.files !== null
    ? manifest.files
    : {};

  const modifiedFiles = [];
  const missingFiles = [];

  for (const [filename, expectedHash] of Object.entries(expectedFiles)) {
    // 防御被篡改的 .hashes.json 中混入相对路径 / 目录遍历条目
    if (
      !filename ||
      filename === '.' ||
      filename === '..' ||
      typeof filename !== 'string' ||
      path.basename(filename) !== filename ||
      path.isAbsolute(filename) ||
      filename.includes('\\') ||
      filename.split('/').some(seg => !seg || seg === '.' || seg === '..')
    ) {
      continue;
    }
    const resolvedTarget = path.resolve(targetDir, filename);
    if (!isStrictlyInside(targetDir, resolvedTarget)) {
      continue;
    }
    try {
      const buf = await readFile(resolvedTarget);
      const actualHash = sha256Hex(buf);
      if (actualHash !== expectedHash) {
        modifiedFiles.push(filename);
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        missingFiles.push(filename);
      } else {
        throw err;
      }
    }
  }

  return {
    slug: cleanSlug,
    tracked: true,
    hasChanges: modifiedFiles.length > 0 || missingFiles.length > 0,
    modifiedFiles,
    missingFiles,
  };
}

export function createRepoSync() {
  return {
    exportRequirementToRepo,
    detectExternalChanges,
  };
}
