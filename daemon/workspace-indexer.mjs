/**
 * 工作区静态索引器（纯 Node.js fs/promises，零第三方依赖）：
 * - indexWorkspace(rootPath)：多技术栈 / Monorepo 探测 + Git HEAD + 现有库表 + API 路由快照
 * - parseExistingSchema(rootPath)：从 *.sql、Prisma schema.prisma、Java JPA、Java MyBatis-Plus 反向解析现有库表
 * - scanApiRoutes(rootPath)：轻量扫描 Spring / Express / NestJS / FastAPI 路由
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', 'target', 'dist', 'out', 'build', '.verify',
  '.idea', '.vscode', 'coverage', '.next', '.nuxt', '__pycache__', '.venv', 'venv', 'vendor', 'release'
]);

const MAX_FILE_BYTES = 1024 * 1024; // 1 MB 上限，避免误读大文件

const toPosix = p => String(p || '').replace(/\\/g, '/');

async function safeReaddir(dir) {
  try { return await readdir(dir, { withFileTypes: true }); } catch { return []; }
}

async function safeStat(p) {
  try { return await stat(p); } catch { return null; }
}

async function safeReadText(p) {
  try {
    const st = await stat(p);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return await readFile(p, 'utf8');
  } catch {
    return null;
  }
}

async function walkFiles(root, predicate, maxDepth = 12) {
  const out = [];
  async function visit(dir, depth) {
    if (depth > maxDepth) return;
    const entries = await safeReaddir(dir);
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        await visit(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        if (predicate(full, ent.name)) out.push(full);
      }
    }
  }
  await visit(root, 0);
  return out;
}

/* ---------------- Git HEAD 读取 ---------------- */

const GIT_REF_PATH_RE = /^refs\/[A-Za-z0-9._/-]+$/;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const WORKTREE_ADMIN_DIR_SUFFIX_RE = /[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/;

function isSafeGitRefPath(refPath) {
  return Boolean(
    refPath &&
    typeof refPath === 'string' &&
    GIT_REF_PATH_RE.test(refPath) &&
    !refPath.includes('..') &&
    !refPath.includes('//') &&
    !refPath.endsWith('/') &&
    !refPath.split('/').some(seg => seg === '.' || seg === '..')
  );
}

function isSafeGitSha(value) {
  return Boolean(value && typeof value === 'string' && GIT_SHA_RE.test(value.trim()));
}

function isSafeGitDirPointer(gitDir, ptrPath, startDir) {
  const raw = String(ptrPath ?? '').trim();
  if (!raw || raw.includes('..') || /[\x00-\x1f\x7f]/.test(raw)) {
    return false;
  }
  const resolved = path.resolve(startDir, raw);
  if (!isStrictlyInside(gitDir, resolved)) {
    // External worktrees use <mainGitDir>/.git/worktrees/<name> or <mainGitDir>/modules/<name>;
    // any other location is an escape.
    return WORKTREE_ADMIN_DIR_SUFFIX_RE.test(resolved);
  }
  return true;
}

function isStrictlyInside(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return Boolean(rel) && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function resolveGitHead(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(cur, '.git');
    const st = await safeStat(dotGit);
    if (st) {
      let gitDir = dotGit;
      if (st.isFile()) {
        const ptr = await safeReadText(dotGit);
        const m = ptr && ptr.match(/^gitdir:\s*(.+)$/im);
        const gitDirRaw = m ? m[1].trim() : '';
        if (!gitDirRaw || !isSafeGitDirPointer(gitDir, gitDirRaw, cur)) {
          return null;
        }
        gitDir = path.resolve(cur, gitDirRaw);
        const ptrStat = await safeStat(gitDir);
        if (!ptrStat || !ptrStat.isDirectory()) {
          return null;
        }
      }
      const head = await safeReadText(path.join(gitDir, 'HEAD'));
      if (!head) return null;
      const trimmed = head.trim();
      const refMatch = trimmed.match(/^ref:\s*(.+)$/i);
      if (!refMatch) {
        // Detached HEAD: only accept a valid commit SHA, never arbitrary file content.
        return isSafeGitSha(trimmed) ? trimmed : null;
      }
      const refPath = refMatch[1].trim();
      if (!isSafeGitRefPath(refPath)) {
        return null;
      }
      // Git worktree 的 refs/ 和 packed-refs 存放在 commondir（指向主仓库 .git）下
      let refBaseDir = gitDir;
      const commonDirRaw = await safeReadText(path.join(gitDir, 'commondir'));
      if (commonDirRaw) {
        const candidate = path.resolve(gitDir, commonDirRaw.trim());
        // 仅允许 commondir 指向包含 gitDir 的祖先 .git 目录，防止被伪造指向任意路径
        if (isStrictlyInside(candidate, gitDir) && path.basename(candidate) === '.git') {
          const cst = await safeStat(candidate);
          if (cst && cst.isDirectory()) refBaseDir = candidate;
        }
      }
      const refFile = path.resolve(refBaseDir, ...refPath.split('/'));
      if (!isStrictlyInside(refBaseDir, refFile)) {
        return null;
      }
      const loose = await safeReadText(refFile);
      if (loose && isSafeGitSha(loose)) {
        return loose.trim();
      }
      // 回退到 packed-refs
      const packed = await safeReadText(path.join(refBaseDir, 'packed-refs'));
      if (packed) {
        for (const line of packed.split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const [sha, ref] = line.trim().split(/\s+/);
          if (ref === refPath && isSafeGitSha(sha)) return sha;
        }
      }
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/* ---------------- 多技术栈与 Monorepo 探测 ---------------- */

function detectJsStacks(pkg) {
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}), ...(pkg?.peerDependencies || {}) };
  const has = name => Object.prototype.hasOwnProperty.call(deps, name);
  const stacks = [];
  if (has('next')) stacks.push('next');
  if (has('vue') || has('nuxt')) stacks.push('vue');
  if (has('react') || has('react-dom')) stacks.push('react');
  if (has('@nestjs/core') || has('@nestjs/common')) stacks.push('nestjs');
  if (has('express')) stacks.push('express');
  return stacks;
}

function inferRole(stacks, fallback) {
  const hasFe = stacks.some(s => s === 'vue' || s === 'react' || s === 'next');
  const hasBe = stacks.some(s => s === 'spring-boot' || s === 'nestjs' || s === 'express' || s === 'go' || s === 'python');
  if (hasFe && hasBe) return 'fullstack';
  if (hasFe) return 'frontend';
  if (hasBe) return 'backend';
  return fallback;
}

function parseMavenModules(pomText) {
  const out = [];
  const blockMatch = pomText.match(/<modules>([\s\S]*?)<\/modules>/i);
  if (!blockMatch) return out;
  const re = /<module>\s*([^<\s][^<]*?)\s*<\/module>/gi;
  let m;
  while ((m = re.exec(blockMatch[1])) !== null) out.push(m[1].trim());
  return out;
}

function parseMavenArtifact(pomText) {
  // 跳过 <parent> 中的 artifactId
  const stripped = pomText.replace(/<parent>[\s\S]*?<\/parent>/gi, '');
  const m = stripped.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/i);
  return m ? m[1].trim() : '';
}

function parseGradleModules(settingsText) {
  const out = [];
  const re = /\binclude\s*\(?([^)\r\n]+)\)?/g;
  let m;
  while ((m = re.exec(settingsText)) !== null) {
    const strRe = /['"]([^'"]+)['"]/g;
    let sm;
    while ((sm = strRe.exec(m[1])) !== null) {
      const mod = sm[1].replace(/^:+/, '').replace(/:/g, '/');
      if (mod) out.push(mod);
    }
  }
  return out;
}

async function inspectProjectDir(root, relDir) {
  const fullDir = relDir ? path.join(root, relDir) : root;
  const normRel = relDir ? toPosix(relDir) : '.';
  const found = [];
  const extraSubdirs = [];

  // 1. Node / JS / TS (package.json)
  const pkgText = await safeReadText(path.join(fullDir, 'package.json'));
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const stacks = detectJsStacks(pkg);
      const role = inferRole(stacks, 'frontend');
      if (stacks.length || !pkg.workspaces) {
        found.push({
          name: pkg.name || (relDir ? path.basename(fullDir) : path.basename(root)),
          path: normRel,
          role,
          stacks,
          buildTool: 'npm'
        });
      }
    } catch { /* ignore invalid package.json */ }
  }

  // 2. Maven (pom.xml)
  const pomText = await safeReadText(path.join(fullDir, 'pom.xml'));
  if (pomText) {
    const isSpring = /spring-boot/i.test(pomText);
    const stacks = isSpring ? ['spring-boot'] : [];
    const subMods = parseMavenModules(pomText);
    for (const sub of subMods) {
      extraSubdirs.push(relDir ? toPosix(path.join(relDir, sub)) : toPosix(sub));
    }
    found.push({
      name: parseMavenArtifact(pomText) || (relDir ? path.basename(fullDir) : path.basename(root)),
      path: normRel,
      role: 'backend',
      stacks,
      buildTool: 'maven',
      ...(subMods.length ? { submodules: subMods } : {})
    });
  }

  // 3. Gradle (build.gradle / build.gradle.kts)
  const gradleText = (await safeReadText(path.join(fullDir, 'build.gradle')))
    || (await safeReadText(path.join(fullDir, 'build.gradle.kts')));
  const settingsGradle = (await safeReadText(path.join(fullDir, 'settings.gradle')))
    || (await safeReadText(path.join(fullDir, 'settings.gradle.kts')));
  if (gradleText || settingsGradle) {
    const combined = `${gradleText || ''}\n${settingsGradle || ''}`;
    const isSpring = /spring-boot|org\.springframework\.boot/i.test(combined);
    const stacks = isSpring ? ['spring-boot'] : [];
    const subMods = settingsGradle ? parseGradleModules(settingsGradle) : [];
    for (const sub of subMods) {
      extraSubdirs.push(relDir ? toPosix(path.join(relDir, sub)) : toPosix(sub));
    }
    found.push({
      name: relDir ? path.basename(fullDir) : path.basename(root),
      path: normRel,
      role: 'backend',
      stacks,
      buildTool: 'gradle',
      ...(subMods.length ? { submodules: subMods } : {})
    });
  }

  // 4. Go (go.mod)
  const goMod = await safeReadText(path.join(fullDir, 'go.mod'));
  if (goMod) {
    const m = goMod.match(/^\s*module\s+(\S+)/m);
    found.push({
      name: m ? m[1] : (relDir ? path.basename(fullDir) : path.basename(root)),
      path: normRel,
      role: 'backend',
      stacks: ['go'],
      buildTool: 'go'
    });
  }

  // 5. Python (pyproject.toml / requirements.txt)
  const pyproject = await safeReadText(path.join(fullDir, 'pyproject.toml'));
  const reqTxt = await safeReadText(path.join(fullDir, 'requirements.txt'));
  if (pyproject || reqTxt) {
    const m = pyproject && pyproject.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    found.push({
      name: m ? m[1] : (relDir ? path.basename(fullDir) : path.basename(root)),
      path: normRel,
      role: 'backend',
      stacks: ['python'],
      buildTool: pyproject ? 'pyproject' : 'pip'
    });
  }

  return { found, extraSubdirs };
}

async function collectCandidateDirs(root, maxDepth = 2) {
  const dirs = [''];
  async function visit(rel, depth) {
    if (depth >= maxDepth) return;
    const entries = await safeReaddir(rel ? path.join(root, rel) : root);
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      dirs.push(childRel);
      await visit(childRel, depth + 1);
    }
  }
  await visit('', 0);
  return dirs;
}

function pickPrimaryDir(modules, targetRole) {
  const matching = modules.filter(m =>
    targetRole === 'frontend'
      ? (m.role === 'frontend' || m.role === 'fullstack')
      : (m.role === 'backend' || m.role === 'fullstack')
  );
  if (!matching.length) return '';
  // 优先有明确识别技术栈的非根目录子模块，其次根目录
  const withStack = matching.filter(m => m.stacks.length > 0);
  const pool = withStack.length ? withStack : matching;
  const nonRoot = pool.find(m => m.path !== '.');
  return (nonRoot || pool[0]).path;
}

/* ---------------- 公共命名与类型工具 ---------------- */

function camelToSnake(name) {
  return String(name || '')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

function unquoteIdent(raw) {
  const s = String(raw || '').trim();
  const parts = s.split('.');
  const last = parts[parts.length - 1].trim();
  return last.replace(/^[`"\[]|[`"\]]$/g, '');
}

const JAVA_PRIMITIVES = new Set(['long', 'int', 'short', 'byte', 'boolean', 'double', 'float', 'char']);

function mapJavaTypeToSql(rawJavaType, length = null, precision = null, scale = null) {
  const clean = String(rawJavaType || '').trim().replace(/<.*>/g, '').split('.').pop();
  switch (clean) {
    case 'Long': case 'long': return 'BIGINT';
    case 'Integer': case 'int': return 'INT';
    case 'Short': case 'short': return 'SMALLINT';
    case 'Byte': case 'byte': return 'TINYINT';
    case 'Boolean': case 'boolean': return 'BOOLEAN';
    case 'Double': case 'double': return 'DOUBLE';
    case 'Float': case 'float': return 'FLOAT';
    case 'BigDecimal': return `DECIMAL(${precision || 19},${scale ?? 2})`;
    case 'String': return `VARCHAR(${length || 255})`;
    case 'LocalDateTime': case 'Instant': case 'OffsetDateTime': case 'ZonedDateTime': case 'Date': case 'Timestamp': return 'DATETIME';
    case 'LocalDate': return 'DATE';
    case 'LocalTime': return 'TIME';
    case 'UUID': return 'VARCHAR(36)';
    case 'byte[]': return 'BLOB';
    default: return 'VARCHAR(255)';
  }
}

/* ---------------- 1. SQL 反向解析 ---------------- */

function stripSqlCommentsAndSplit(sql) {
  const stmts = [];
  let cur = '';
  let i = 0;
  const n = sql.length;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inDollar = false;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inSingle) {
      cur += ch;
      if (ch === "'" && next === "'") { cur += next; i += 2; continue; }
      if (ch === '\\' && next != null) { cur += next; i += 2; continue; }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '"' && next === '"') { cur += next; i += 2; continue; }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === '`') inBacktick = false;
      i++;
      continue;
    }
    if (inDollar) {
      cur += ch;
      if (ch === '$' && next === '$') { cur += next; inDollar = false; i += 2; continue; }
      i++;
      continue;
    }

    // 跳过行注释 --
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++;
      cur += '\n';
      continue;
    }
    // 跳过块注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      cur += ' ';
      continue;
    }

    if (ch === "'") { inSingle = true; cur += ch; i++; continue; }
    if (ch === '"') { inDouble = true; cur += ch; i++; continue; }
    if (ch === '`') { inBacktick = true; cur += ch; i++; continue; }
    if (ch === '$' && next === '$') { inDollar = true; cur += '$$'; i += 2; continue; }

    if (ch === ';') {
      const trimmed = cur.trim();
      if (trimmed) stmts.push(trimmed);
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  const tail = cur.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];
    if (inSingle) {
      cur += ch;
      if (ch === "'" && next === "'") { cur += next; i++; continue; }
      if (ch === '\\' && next != null) { cur += next; i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) { cur += ch; if (ch === '"') inDouble = false; continue; }
    if (inBacktick) { cur += ch; if (ch === '`') inBacktick = false; continue; }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === '`') { inBacktick = true; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** 找到第一个不在引号内的 '('（引号标识符里可能含括号）。 */
function firstTopLevelParen(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') return i;
  }
  return -1;
}

/** 取语句第一个顶层括号的完整内容，容忍 MySQL 前缀长度 name(64) 与函数参数。 */
function balancedParenContent(str) {
  const open = firstTopLevelParen(str);
  if (open < 0) return null;
  const close = findMatchingParen(str, open);
  if (close < 0) return null;
  return str.slice(open + 1, close);
}

function findMatchingParen(str, openIdx) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];
    if (inSingle) {
      if (ch === "'" && next === "'") { i++; continue; }
      if (ch === '\\' && next != null) { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) { if (ch === '"') inDouble = false; continue; }
    if (inBacktick) { if (ch === '`') inBacktick = false; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inBacktick = true; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseSqlColumnList(colsStr) {
  return splitTopLevelCommas(colsStr)
    .map(seg => {
      const cleaned = seg.trim().replace(/\s+(?:ASC|DESC|NULLS\s+(?:FIRST|LAST))\b.*$/i, '').replace(/\(\d+\)\s*$/, '').trim();
      return unquoteIdent(cleaned);
    })
    .filter(Boolean);
}

const SQL_COL_STOP_KW = new Set([
  'NOT', 'NULL', 'DEFAULT', 'AUTO_INCREMENT', 'PRIMARY', 'UNIQUE', 'COMMENT',
  'REFERENCES', 'CHECK', 'GENERATED', 'COLLATE', 'CHARACTER', 'CHARSET', 'ON', 'CONSTRAINT', 'USING'
]);

function parseSqlColumnDef(item) {
  const s = item.trim();
  const nameMatch = s.match(/^(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/);
  if (!nameMatch) return null;
  const colName = unquoteIdent(nameMatch[1]);
  const restAll = nameMatch[2].trim();

  // 解析数据类型（支持带括号参数与多词修饰，如 BIGINT UNSIGNED / DOUBLE PRECISION / TIMESTAMP WITH TIME ZONE）
  let idx = 0;
  const len = restAll.length;
  const typeTokens = [];
  while (idx < len) {
    while (idx < len && /\s/.test(restAll[idx])) idx++;
    if (idx >= len) break;
    if (restAll[idx] === '(') {
      const endP = findMatchingParen(restAll, idx);
      if (endP < 0) break;
      const paren = restAll.slice(idx, endP + 1);
      if (typeTokens.length) typeTokens[typeTokens.length - 1] += paren;
      else typeTokens.push(paren);
      idx = endP + 1;
      continue;
    }
    const wordStart = idx;
    while (idx < len && !/[\s(]/.test(restAll[idx])) idx++;
    const word = restAll.slice(wordStart, idx);
    const upper = word.toUpperCase();
    if (typeTokens.length > 0 && SQL_COL_STOP_KW.has(upper)) {
      idx = wordStart;
      break;
    }
    // 如果紧接着 '(' 属于类型参数（如 VARCHAR(50) / DECIMAL(10, 2)）
    if (idx < len && restAll[idx] === '(') {
      const endP = findMatchingParen(restAll, idx);
      if (endP >= 0) {
        typeTokens.push(word + restAll.slice(idx, endP + 1));
        idx = endP + 1;
        continue;
      }
    }
    typeTokens.push(word);
  }
  const type = typeTokens.join(' ').trim();
  if (!type) return null;
  const attrs = restAll.slice(idx).trim();

  const pk = /\bPRIMARY\s+KEY\b/i.test(attrs);
  const unique = /\bUNIQUE\b/i.test(attrs);
  const identityRe = /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY(?:\s*\([^)]*\))?/ig;
  const autoIncrement = /\bAUTO_INCREMENT\b/i.test(attrs) || identityRe.test(attrs)
    || /^(?:BIG|SMALL)?SERIAL$/i.test(type);
  const nullable = pk ? false : !/\bNOT\s+NULL\b/i.test(attrs);
  const cmMatch = attrs.match(/\bCOMMENT\s+'((?:[^']|'')*)'/i);
  const comment = cmMatch ? cmMatch[1].replace(/''/g, "'") : '';

  let defaultVal;
  const attrsNoIdentity = attrs.replace(identityRe, ' ');
  const defMatch = attrsNoIdentity.match(/\bDEFAULT\s+(CURRENT_TIMESTAMP(?:\(\d+\))?(?:\s+ON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\(\d+\))?)?|'(?:[^']|'')*'(?:::[A-Za-z_][\w\s[\]()]*)?|\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*\([^)]*\)|[^\s,]+)/i);
  if (defMatch) defaultVal = defMatch[1].trim();

  const field = { name: colName, type, pk, nullable };
  if (autoIncrement) field.autoIncrement = true;
  if (unique) field.unique = true;
  if (defaultVal !== undefined) field.default = defaultVal;
  if (comment) field.comment = comment;
  return field;
}

function sqlFileSortKey(relPath) {
  const base = path.basename(relPath).toLowerCase();
  // 1. 主建表脚本优先（mysql/postgres 优先于 h2）
  if (/^(?:schema|init)/.test(base)) {
    const sub = base.includes('mysql') || base.includes('pg') || base.includes('postgres') ? 0 : (base.includes('h2') ? 2 : 1);
    return { group: 0, sub, ver: [], rel: relPath.toLowerCase() };
  }
  // 2. Flyway 版本迁移文件 V<ver>__*.sql
  const fw = base.match(/^v(\d+(?:[._]\d+)*)__/);
  if (fw) {
    const ver = fw[1].split(/[._]/).map(s => Number(s) || 0);
    return { group: 1, sub: 0, ver, rel: relPath.toLowerCase() };
  }
  return { group: 2, sub: 0, ver: [], rel: relPath.toLowerCase() };
}

function compareSqlFiles(a, b) {
  const ka = sqlFileSortKey(a.rel);
  const kb = sqlFileSortKey(b.rel);
  if (ka.group !== kb.group) return ka.group - kb.group;
  if (ka.sub !== kb.sub) return ka.sub - kb.sub;
  const maxLen = Math.max(ka.ver.length, kb.ver.length);
  for (let i = 0; i < maxLen; i++) {
    const diff = (ka.ver[i] || 0) - (kb.ver[i] || 0);
    if (diff !== 0) return diff;
  }
  return ka.rel.localeCompare(kb.rel);
}

/* ---------------- 2. Prisma 反向解析 ---------------- */

const PRISMA_TYPES = {
  Int: 'INT',
  BigInt: 'BIGINT',
  String: 'VARCHAR(255)',
  Boolean: 'BOOLEAN',
  DateTime: 'DATETIME',
  Float: 'DOUBLE',
  Decimal: 'DECIMAL(10,2)',
  Json: 'JSON',
  Bytes: 'BLOB'
};

function mapPrismaType(baseType, attrs) {
  const dbNative = attrs.match(/@db\.([A-Za-z0-9_]+)(?:\(([^)]*)\))?/);
  if (dbNative) {
    const nt = dbNative[1].toUpperCase();
    const args = dbNative[2] ? `(${dbNative[2].trim()})` : '';
    return `${nt}${args}`;
  }
  return PRISMA_TYPES[baseType] || 'VARCHAR(64)';
}

function parsePrismaSchema(content, relFile) {
  const tables = [];
  const modelNames = new Set();
  const modelHeaderRe = /(?:^|\n)((?:[ \t]*\/\/\/[^\r\n]*\r?\n)*)[ \t]*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
  const blocks = [];
  let m;
  while ((m = modelHeaderRe.exec(content)) !== null) {
    modelNames.add(m[2]);
    const braceStart = m.index + m[0].length - 1;
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < content.length; i++) {
      if (content[i] === '{') depth++;
      else if (content[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end > braceStart) {
      const doc = (m[1] || '').split(/\r?\n/).map(l => l.replace(/^\s*\/\/\/\s?/, '').trim()).filter(Boolean).join(' ');
      blocks.push({ modelName: m[2], comment: doc, body: content.slice(braceStart + 1, end) });
    }
  }

  for (const blk of blocks) {
    let tableName = blk.modelName;
    const mapMatch = blk.body.match(/@@map\s*\(\s*"([^"]+)"\s*\)/);
    if (mapMatch) tableName = mapMatch[1];

    const fieldMap = new Map(); // prismaFieldName -> columnName
    const fields = [];
    const indexes = [];
    const compositePks = [];
    const pendingIndexes = [];
    let pendingDoc = [];

    for (const rawLine of blk.body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) { pendingDoc = []; continue; }
      if (line.startsWith('///')) {
        pendingDoc.push(line.replace(/^\/\/\/\s?/, '').trim());
        continue;
      }
      if (line.startsWith('//')) continue;

      if (line.startsWith('@@')) {
        pendingDoc = [];
        const idM = line.match(/^@@id\s*\(\s*\[([^\]]+)\]/);
        if (idM) {
          idM[1].split(',').map(s => s.trim()).filter(Boolean).forEach(c => compositePks.push(c));
        }
        const idxM = line.match(/^@@(unique|index)\s*\(\s*\[([^\]]+)\]([^)]*)\)/);
        if (idxM) {
          const unique = idxM[1] === 'unique';
          const cols = idxM[2].split(',').map(s => s.trim().replace(/\(.*\)$/, '')).filter(Boolean);
          const nameM = idxM[3].match(/map\s*:\s*"([^"]+)"/);
          pendingIndexes.push({ name: nameM ? nameM[1] : '', columns: cols, unique });
        }
        continue;
      }

      // 分离行尾注释
      const inlineDocM = line.match(/\/\/\/\s*(.+)$/);
      const code = line.replace(/\/\/.*$/, '').trim();
      const fm = code.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(?:\s+(.*))?$/);
      if (!fm) { pendingDoc = []; continue; }

      const prismaName = fm[1];
      const baseType = fm[2];
      const modifier = fm[3] || '';
      const attrs = fm[4] || '';

      // 跳过导航关联属性（含 @relation 或指向其他 model）
      if (/@relation\b/.test(attrs) || modelNames.has(baseType)) {
        pendingDoc = [];
        continue;
      }

      const colMapM = attrs.match(/@map\s*\(\s*"([^"]+)"\s*\)/);
      const colName = colMapM ? colMapM[1] : prismaName;
      fieldMap.set(prismaName, colName);

      const pk = /@id\b/.test(attrs);
      const unique = /@unique\b/.test(attrs);
      const nullable = pk ? false : modifier === '?';
      const autoIncrement = /@default\s*\(\s*autoincrement\s*\(\s*\)\s*\)/.test(attrs);
      const type = modifier === '[]' ? `${mapPrismaType(baseType, attrs)}[]` : mapPrismaType(baseType, attrs);
      const comment = [...pendingDoc, ...(inlineDocM ? [inlineDocM[1].trim()] : [])].join(' ');
      pendingDoc = [];

      const field = { name: colName, type, pk, nullable };
      if (autoIncrement) field.autoIncrement = true;
      if (unique) field.unique = true;
      if (comment) field.comment = comment;
      fields.push(field);
      if (unique && !pk) {
        indexes.push({ name: `uk_${tableName}_${colName}`, columns: [colName], unique: true });
      }
    }

    // 应用 @@id 复合主键
    for (const pkRaw of compositePks) {
      const colName = fieldMap.get(pkRaw) || pkRaw;
      const target = fields.find(f => f.name === colName);
      if (target) { target.pk = true; target.nullable = false; }
    }
    // 应用 @@index / @@unique
    for (const pix of pendingIndexes) {
      const cols = pix.columns.map(c => fieldMap.get(c) || c);
      const name = pix.name || `${pix.unique ? 'uk' : 'idx'}_${tableName}_${cols.join('_')}`;
      indexes.push({ name, columns: cols, unique: pix.unique });
    }

    tables.push({
      name: tableName,
      comment: blk.comment || '',
      fields,
      indexes,
      sourceFile: relFile,
      priority: 2
    });
  }
  return tables;
}

/* ---------------- 3 & 4. Java JPA & MyBatis-Plus 反向解析 ---------------- */

/**
 * Mask `/* ... *​/` block comments and `// ...` line comments with equal-length spaces
 * (newlines preserved) so downstream regexes never match keywords inside comments, while
 * string/char literals are respected (comments inside quotes stay literal).
 */
export function maskJavaComments(src) {
  if (typeof src !== 'string' || !src) return src;
  const out = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '/' && next === '/') {
      let j = i;
      while (j < n && src[j] !== '\n') j += 1;
      for (let k = i; k < j; k++) out.push(' ');
      i = j;
      continue;
    }

    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j += 1;
      const end = Math.min(n, j + 2);
      for (let k = i; k < end; k++) {
        out.push(src[k] === '\n' ? '\n' : ' ');
      }
      i = end;
      continue;
    }

    if (ch === '"') {
      out.push(ch);
      i += 1;
      while (i < n) {
        const c = src[i];
        out.push(c);
        if (c === '\\' && i + 1 < n) {
          out.push(src[i + 1]);
          i += 2;
          continue;
        }
        i += 1;
        if (c === '"' || c === '\n') break;
      }
      continue;
    }

    if (ch === "'") {
      out.push(ch);
      i += 1;
      while (i < n) {
        const c = src[i];
        out.push(c);
        if (c === '\\' && i + 1 < n) {
          out.push(src[i + 1]);
          i += 2;
          continue;
        }
        i += 1;
        if (c === "'" || c === '\n') break;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function cleanJavadoc(raw) {
  if (!raw) return '';
  const cleaned = raw
    .replace(/^\/\*\*/, '')
    .replace(/\*\/$/, '')
    .split(/\r?\n/)
    .map(l => l.replace(/^\s*\*\s?/, '').trim())
    .filter(l => l && !l.startsWith('@'))
    .join(' ')
    .trim();
  return cleaned;
}

function parseJavaAnnotationStringAttr(attrText, key) {
  if (!attrText) return '';
  if (key) {
    const km = attrText.match(new RegExp(`\\b${key}\\s*=\\s*"([^"]+)"`));
    if (km) return km[1];
  }
  // 位置参数（例如 @TableName("sys_user")）
  const pm = attrText.match(/^\s*"([^"]+)"/);
  return pm ? pm[1] : '';
}

function parseJavaAnnotationIntAttr(attrText, key) {
  if (!attrText) return null;
  const m = attrText.match(new RegExp(`\\b${key}\\s*=\\s*(\\d+)`));
  return m ? Number(m[1]) : null;
}

function extractJavaClassMembers(src) {
  // Mask comments first so `class` keywords inside Javadoc / line comments never match,
  // while string/char literals stay literal. Character offsets are preserved 1:1.
  const masked = maskJavaComments(src);
  const clsRe = /(?:^|\n)([\s\S]*?)\bclass\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+extends\s+([A-Za-z_][A-Za-z0-9_]*))?[^{]*\{/;
  const m = masked.match(clsRe);
  if (!m) return null;

  const className = m[2];
  const superClass = m[3] || '';
  const bodyStart = m.index + m[0].length;
  // 提取紧邻 class 的类注解与 Javadoc（跳过所有 package/import 语句）
  const headerMasked = m[1];
  const lastImportIdx = (() => {
    let lastIdx = -1;
    const importRe = /(?:import|package)\s+[^;]+;/g;
    let im;
    while ((im = importRe.exec(headerMasked)) !== null) lastIdx = im.index + im[0].length;
    return lastIdx;
  })();
  const rawHeader = src.slice(m.index, m.index + m[1].length);
  const afterImports = lastImportIdx >= 0 ? rawHeader.slice(lastImportIdx) : rawHeader;
  const classJavadocM = afterImports.match(/\/\*\*[\s\S]*?\*\//);
  const classComment = classJavadocM ? cleanJavadoc(classJavadocM[0]) : '';

  // 逐字符扫描类体，仅在 depth === 0（类直接成员层）提取字段，完全跳过方法体
  const fields = [];
  let depth = 0;
  let i = bodyStart;
  const n = masked.length;
  let buf = '';
  let lastJavadoc = '';
  let inLineComment = false;
  let inBlockComment = false;
  let inStr = false;
  let inChar = false;

  while (i < n) {
    const ch = masked[i];
    const next = masked[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i++; continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i += 2; continue; }
      i++; continue;
    }
    if (inStr) {
      if (depth === 0) buf += ch;
      if (ch === '\\' && next != null) { if (depth === 0) buf += next; i += 2; continue; }
      if (ch === '"') inStr = false;
      i++; continue;
    }
    if (inChar) {
      if (depth === 0) buf += ch;
      if (ch === '\\' && next != null) { if (depth === 0) buf += next; i += 2; continue; }
      if (ch === "'") inChar = false;
      i++; continue;
    }

    if (ch === '/' && next === '/') { inLineComment = true; i += 2; continue; }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(masked[i] === '*' && masked[i + 1] === '/')) i++;
      i += 2;
      if (depth === 0 && src.slice(start, start + 3) === '/**') {
        lastJavadoc = cleanJavadoc(src.slice(start, i));
      }
      continue;
    }
    if (ch === '"') { inStr = true; if (depth === 0) buf += ch; i++; continue; }
    if (ch === "'") { inChar = true; if (depth === 0) buf += ch; i++; continue; }

    if (ch === '{') {
      if (depth === 0) {
        // 进入方法体/内部类，清空成员缓冲区
        buf = '';
        lastJavadoc = '';
      }
      depth++;
      i++; continue;
    }
    if (ch === '}') {
      if (depth === 0) break; // 类体结束
      depth--;
      i++; continue;
    }

    if (depth === 0) {
      if (ch === ';') {
        const decl = buf.trim();
        if (decl) fields.push({ decl, comment: lastJavadoc });
        buf = '';
        lastJavadoc = '';
      } else {
        buf += ch;
      }
    }
    i++;
  }

  return { className, superClass, header: afterImports, classComment, members: fields };
}

function extractJavaAnnotations(decl) {
  const annotations = [];
  let i = 0;
  const n = decl.length;
  while (i < n) {
    while (i < n && /\s/.test(decl[i])) i++;
    if (i >= n || decl[i] !== '@') break;
    i++; // skip @
    const nameStart = i;
    while (i < n && /[A-Za-z0-9_.]/.test(decl[i])) i++;
    const name = decl.slice(nameStart, i).split('.').pop();
    let args = '';
    while (i < n && /\s/.test(decl[i])) i++;
    if (decl[i] === '(') {
      const endP = findMatchingParen(decl, i);
      if (endP > i) {
        args = decl.slice(i + 1, endP);
        i = endP + 1;
      }
    }
    annotations.push({ name, args });
  }
  return { annotations, remainder: decl.slice(i).trim() };
}

function parseJavaFieldDeclaration(member, mode) {
  const { annotations, remainder } = extractJavaAnnotations(member.decl);
  if (!remainder) return null;
  // 排除 static / final / transient / 抽象方法声明
  if (/\b(?:static|final|transient|abstract|interface|enum|class|record)\b/.test(remainder)) return null;
  if (remainder.includes('(') && !remainder.includes('=')) return null;

  const annMap = new Map();
  for (const a of annotations) annMap.set(a.name, a.args);

  if (annMap.has('Transient')) return null;
  if (mode === 'jpa' && (annMap.has('OneToMany') || annMap.has('ManyToMany'))) return null;
  if (mode === 'mybatis') {
    const tf = annMap.get('TableField');
    if (tf && /\bexist\s*=\s*false\b/.test(tf)) return null;
  }

  // 解析 [visibility] Type fieldName [= init]
  const noInit = remainder.replace(/=[\s\S]*$/, '').trim();
  const fm = noInit.match(/^(?:(?:private|protected|public)\s+)?([A-Za-z_][A-Za-z0-9_<>,.\[\]? ]*?)\s+([A-Za-z_][A-Za-z0-9_]*)$/);
  if (!fm) return null;
  const javaType = fm[1].trim();
  const propName = fm[2].trim();

  if (mode === 'jpa') {
    const isRelCol = annMap.has('ManyToOne') || annMap.has('OneToOne');
    if (isRelCol) {
      const jc = annMap.get('JoinColumn') || '';
      const colName = parseJavaAnnotationStringAttr(jc, 'name') || `${camelToSnake(propName)}_id`;
      const nullable = !/\bnullable\s*=\s*false\b/.test(jc);
      return { name: colName, type: 'BIGINT', pk: false, nullable, ...(member.comment ? { comment: member.comment } : {}) };
    }
    const pk = annMap.has('Id');
    const colAttr = annMap.get('Column') || '';
    const colName = parseJavaAnnotationStringAttr(colAttr, 'name') || camelToSnake(propName);
    const length = parseJavaAnnotationIntAttr(colAttr, 'length');
    const precision = parseJavaAnnotationIntAttr(colAttr, 'precision');
    const scale = parseJavaAnnotationIntAttr(colAttr, 'scale');
    const colDef = parseJavaAnnotationStringAttr(colAttr, 'columnDefinition');
    const type = colDef || mapJavaTypeToSql(javaType, length, precision, scale);
    const nullable = pk ? false : (/\bnullable\s*=\s*false\b/.test(colAttr) ? false : !JAVA_PRIMITIVES.has(javaType));
    const unique = /\bunique\s*=\s*true\b/.test(colAttr);
    const autoIncrement = pk && annMap.has('GeneratedValue');
    const field = { name: colName, type, pk, nullable };
    if (autoIncrement) field.autoIncrement = true;
    if (unique) field.unique = true;
    if (member.comment) field.comment = member.comment;
    return field;
  }

  // MyBatis-Plus 或通用实体基类
  const hasTableId = annMap.has('TableId') || annMap.has('Id');
  const idAttr = annMap.get('TableId') || '';
  const fieldAttr = annMap.get('TableField') || '';
  const colName = (hasTableId && parseJavaAnnotationStringAttr(idAttr, 'value'))
    || parseJavaAnnotationStringAttr(fieldAttr, 'value')
    || camelToSnake(propName);
  const type = mapJavaTypeToSql(javaType);
  const nullable = hasTableId ? false : !JAVA_PRIMITIVES.has(javaType);
  const autoIncrement = hasTableId && /IdType\.AUTO\b/.test(idAttr);
  const field = { name: colName, type, pk: hasTableId, nullable };
  if (autoIncrement) field.autoIncrement = true;
  if (member.comment) field.comment = member.comment;
  return field;
}

function parseJpaTableIndexes(tableAnnArgs, tableName) {
  const indexes = [];
  if (!tableAnnArgs || !/@Index\b/.test(tableAnnArgs)) return indexes;
  const re = /@Index\s*\(([^)]*)\)/g;
  let m;
  while ((m = re.exec(tableAnnArgs)) !== null) {
    const args = m[1];
    const colList = parseJavaAnnotationStringAttr(args, 'columnList');
    if (!colList) continue;
    const columns = colList.split(',').map(c => c.trim().replace(/\s+(?:ASC|DESC)$/i, '')).filter(Boolean);
    if (!columns.length) continue;
    const unique = /\bunique\s*=\s*true\b/.test(args);
    const name = parseJavaAnnotationStringAttr(args, 'name') || `${unique ? 'uk' : 'idx'}_${tableName}_${columns.join('_')}`;
    indexes.push({ name, columns, unique });
  }
  return indexes;
}

function parseJavaEntities(javaFiles) {
  // 先扫描所有 Java 类结构，以便支持 extends BaseEntity / @MappedSuperclass 继承字段
  const parsedClasses = new Map();
  const entityCandidates = [];

  for (const { content, rel } of javaFiles) {
    const hasJpa = /@Entity\b/.test(content);
    const hasMp = /@TableName\b/.test(content);
    const isSuper = /\babstract\s+class\b|@MappedSuperclass\b/.test(content);
    if (!hasJpa && !hasMp && !isSuper) continue;

    const info = extractJavaClassMembers(content);
    if (!info) continue;
    parsedClasses.set(info.className, { info, rel, hasJpa, hasMp });
    if (hasJpa || hasMp) entityCandidates.push({ info, rel, hasJpa, hasMp });
  }

  const tables = [];
  for (const ent of entityCandidates) {
    const mode = ent.hasMp ? 'mybatis' : 'jpa';
    const cleanHeader = ent.info.header
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\r\n]*/g, ' ')
      .trim();
    const { annotations: clsAnns } = extractJavaAnnotations(cleanHeader);
    const annMap = new Map(clsAnns.map(a => [a.name, a.args]));

    let tableName = camelToSnake(ent.info.className);
    let indexes = [];
    if (ent.hasMp && annMap.has('TableName')) {
      tableName = parseJavaAnnotationStringAttr(annMap.get('TableName'), 'value') || tableName;
    } else if (ent.hasJpa && annMap.has('Table')) {
      const tArgs = annMap.get('Table');
      tableName = parseJavaAnnotationStringAttr(tArgs, 'name') || tableName;
      indexes = parseJpaTableIndexes(tArgs, tableName);
    }

    const fields = [];
    const seen = new Set();
    const addFieldsFrom = (members, mMode) => {
      for (const mem of members) {
        const f = parseJavaFieldDeclaration(mem, mMode);
        if (!f) continue;
        const k = f.name.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        fields.push(f);
        if (f.unique && !f.pk && !indexes.some(ix => ix.unique && ix.columns.length === 1 && ix.columns[0] === f.name)) {
          indexes.push({ name: `uk_${tableName}_${f.name}`, columns: [f.name], unique: true });
        }
      }
    };

    addFieldsFrom(ent.info.members, mode);
    // 追加父类公共字段（例如 BaseEntity 的 created_at / updated_at）
    let supName = ent.info.superClass;
    const visitedSup = new Set([ent.info.className]);
    while (supName && !visitedSup.has(supName) && parsedClasses.has(supName)) {
      visitedSup.add(supName);
      const sup = parsedClasses.get(supName);
      addFieldsFrom(sup.info.members, mode);
      supName = sup.info.superClass;
    }

    tables.push({
      name: tableName,
      comment: ent.info.classComment || '',
      fields,
      indexes,
      sourceFile: ent.rel,
      priority: 1
    });
  }
  return tables;
}

/* ---------------- 表结构合并器 ---------------- */

function createSchemaAccumulator() {
  const tableMap = new Map(); // lowerTableName -> table state

  function ensureTable(name, sourceFile, priority) {
    const key = String(name || '').toLowerCase();
    let t = tableMap.get(key);
    if (!t) {
      t = {
        name,
        comment: '',
        fields: [],
        fieldMap: new Map(),
        indexes: [],
        sourceFiles: new Set(),
        priority
      };
      tableMap.set(key, t);
    }
    if (sourceFile) t.sourceFiles.add(sourceFile);
    if (priority > t.priority) t.priority = priority;
    return t;
  }

  function upsertField(t, incoming, priority, forceUpdate = false) {
    const key = String(incoming.name || '').toLowerCase();
    const existing = t.fieldMap.get(key);
    if (!existing) {
      const copy = { ...incoming, _prio: priority };
      t.fields.push(copy);
      t.fieldMap.set(key, copy);
      return;
    }
    if (forceUpdate) {
      if (incoming.type) existing.type = incoming.type;
      if (incoming.nullable !== undefined) existing.nullable = incoming.nullable;
      if (incoming.pk) { existing.pk = true; existing.nullable = false; }
      if (incoming.autoIncrement) existing.autoIncrement = true;
      if (incoming.unique) existing.unique = true;
      if (incoming.default !== undefined) existing.default = incoming.default;
      if (incoming.comment) existing.comment = incoming.comment;
      return;
    }
    if (incoming.pk) { existing.pk = true; existing.nullable = false; }
    if (incoming.autoIncrement) existing.autoIncrement = true;
    if (incoming.unique) existing.unique = true;
    if (!existing.comment && incoming.comment) existing.comment = incoming.comment;
    if (existing.default === undefined && incoming.default !== undefined) existing.default = incoming.default;
    // 更高优先级来源（如 SQL 覆盖 ORM）可覆盖类型与可空性
    if (priority > existing._prio) {
      if (incoming.type) existing.type = incoming.type;
      if (incoming.nullable !== undefined && !existing.pk) existing.nullable = incoming.nullable;
      existing._prio = priority;
    }
  }

  function addIndex(t, ix) {
    if (!ix || !ix.columns || !ix.columns.length) return;
    const sig = `${ix.unique ? 'U' : 'I'}:${ix.columns.map(c => c.toLowerCase()).join(',')}`;
    const nameKey = String(ix.name || '').toLowerCase();
    const dup = t.indexes.some(e =>
      `${e.unique ? 'U' : 'I'}:${e.columns.map(c => c.toLowerCase()).join(',')}` === sig
      || (nameKey && String(e.name || '').toLowerCase() === nameKey)
    );
    if (!dup) t.indexes.push({ name: ix.name || `${ix.unique ? 'uk' : 'idx'}_${t.name}_${ix.columns.join('_')}`, columns: [...ix.columns], unique: !!ix.unique });
  }

  function toSnapshot() {
    const allSources = new Set();
    const tables = [...tableMap.values()].map(t => {
      t.sourceFiles.forEach(s => allSources.add(s));
      return {
        name: t.name,
        comment: t.comment || '',
        fields: t.fields.map(({ _prio, ...rest }) => rest),
        indexes: t.indexes,
        sourceFiles: [...t.sourceFiles]
      };
    });
    return { tables, sources: [...allSources], sourcesCount: allSources.size };
  }

  return { tableMap, ensureTable, upsertField, addIndex, toSnapshot };
}

function applySqlCreatePass(acc, sqlFiles) {
  for (const { stmts, rel } of sqlFiles) {
    for (const stmt of stmts) {
      const ctMatch = stmt.match(/^CREATE\s+(?:TEMPORARY\s+|TEMP\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*))?)\s*\(/i);
      if (!ctMatch) continue;
      const openIdx = ctMatch[0].length - 1;
      const closeIdx = findMatchingParen(stmt, openIdx);
      if (closeIdx < 0) continue;

      const tableName = unquoteIdent(ctMatch[1]);
      const body = stmt.slice(openIdx + 1, closeIdx);
      const tail = stmt.slice(closeIdx + 1);
      const t = acc.ensureTable(tableName, rel, 3);

      const tblCommentM = tail.match(/\bCOMMENT\s*=?\s*'((?:[^']|'')*)'/i);
      if (tblCommentM && !t.comment) t.comment = tblCommentM[1].replace(/''/g, "'");

      const pkCols = [];
      for (const item of splitTopLevelCommas(body)) {
        const trimmed = item.trim();
        if (!trimmed) continue;

        const pkM = trimmed.match(/^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(/i);
        if (pkM) {
          pkCols.push(...parseSqlColumnList(balancedParenContent(trimmed) || ''));
          continue;
        }
        const ukM = trimmed.match(/^(?:CONSTRAINT\s+(\S+)\s+)?UNIQUE(?:\s+(?:KEY|INDEX))?(?:\s+(\S+))?\s*\(/i);
        if (ukM) {
          const cols = parseSqlColumnList(balancedParenContent(trimmed) || '');
          const idxName = unquoteIdent(ukM[1] || ukM[2] || `uk_${tableName}_${cols.join('_')}`);
          acc.addIndex(t, { name: idxName, columns: cols, unique: true });
          continue;
        }
        const idxM = trimmed.match(/^(?:FULLTEXT\s+|SPATIAL\s+)?(?:KEY|INDEX)\s+(\S+)\s*\(/i);
        if (idxM) {
          const cols = parseSqlColumnList(balancedParenContent(trimmed) || '');
          acc.addIndex(t, { name: unquoteIdent(idxM[1]), columns: cols, unique: false });
          continue;
        }
        if (/^(?:CONSTRAINT\s+\S+\s+)?(?:FOREIGN\s+KEY|CHECK)\b/i.test(trimmed)) continue;

        const field = parseSqlColumnDef(trimmed);
        if (field) acc.upsertField(t, field, 3);
      }

      for (const pkCol of pkCols) {
        const existing = t.fieldMap.get(pkCol.toLowerCase());
        if (existing) { existing.pk = true; existing.nullable = false; }
      }
    }
  }
}

function applySqlAlterAndCommentPass(acc, sqlFiles) {
  for (const { stmts, rel } of sqlFiles) {
    for (const stmt of stmts) {
      // ALTER TABLE ...
      const alterM = stmt.match(/^ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?((?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*))?)\s+([\s\S]+)$/i);
      if (alterM) {
        const tableName = unquoteIdent(alterM[1]);
        const clauses = splitTopLevelCommas(alterM[2]);
        const t = acc.ensureTable(tableName, rel, 3);

        for (const cl of clauses) {
          const c = cl.trim();
          // ADD [CONSTRAINT ...] PRIMARY KEY (...)
          const addPk = c.match(/^ADD\s+(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(/i);
          if (addPk) {
            for (const col of parseSqlColumnList(balancedParenContent(c) || '')) {
              const ex = t.fieldMap.get(col.toLowerCase());
              if (ex) { ex.pk = true; ex.nullable = false; }
            }
            continue;
          }
          // ADD [CONSTRAINT name] UNIQUE [KEY|INDEX] [name] (...)
          const addUk = c.match(/^ADD\s+(?:CONSTRAINT\s+(\S+)\s+)?UNIQUE(?:\s+(?:KEY|INDEX))?(?:\s+(\S+))?\s*\(/i);
          if (addUk) {
            const cols = parseSqlColumnList(balancedParenContent(c) || '');
            acc.addIndex(t, { name: unquoteIdent(addUk[1] || addUk[2] || `uk_${tableName}_${cols.join('_')}`), columns: cols, unique: true });
            continue;
          }
          // ADD [INDEX|KEY] name (...)
          const addIdx = c.match(/^ADD\s+(?:INDEX|KEY)\s+(\S+)\s*\(/i);
          if (addIdx) {
            acc.addIndex(t, { name: unquoteIdent(addIdx[1]), columns: parseSqlColumnList(balancedParenContent(c) || ''), unique: false });
            continue;
          }
          if (/^ADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:FOREIGN\s+KEY|CHECK)\b/i.test(c)) continue;

          // ADD [COLUMN] [IF NOT EXISTS] <col_def>
          const addCol = c.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/i);
          if (addCol) {
            const cleaned = addCol[1].replace(/\s+(?:FIRST|AFTER\s+\S+)\s*$/i, '').trim();
            const field = parseSqlColumnDef(cleaned);
            if (field) acc.upsertField(t, field, 3, true);
            continue;
          }
          // MODIFY [COLUMN] <col_def>
          const modCol = c.match(/^MODIFY\s+(?:COLUMN\s+)?([\s\S]+)$/i);
          if (modCol) {
            const cleaned = modCol[1].replace(/\s+(?:FIRST|AFTER\s+\S+)\s*$/i, '').trim();
            const field = parseSqlColumnDef(cleaned);
            if (field) acc.upsertField(t, field, 3, true);
            continue;
          }
          // DROP [COLUMN] [IF EXISTS] col
          const dropCol = c.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)/i);
          if (dropCol && !/^DROP\s+(?:INDEX|KEY|CONSTRAINT|PRIMARY)\b/i.test(c)) {
            const key = unquoteIdent(dropCol[1]).toLowerCase();
            if (t.fieldMap.has(key)) {
              t.fieldMap.delete(key);
              t.fields = t.fields.filter(f => f.name.toLowerCase() !== key);
            }
            continue;
          }
          // PostgreSQL ALTER [COLUMN] col TYPE / SET NOT NULL / DROP NOT NULL
          const pgAlt = c.match(/^ALTER\s+(?:COLUMN\s+)?(`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/i);
          if (pgAlt) {
            const ex = t.fieldMap.get(unquoteIdent(pgAlt[1]).toLowerCase());
            if (ex) {
              const op = pgAlt[2].trim();
              const typeM = op.match(/^(?:SET\s+DATA\s+)?TYPE\s+([^;]+?)(?:\s+USING\b.*)?$/i);
              if (typeM) ex.type = typeM[1].trim();
              else if (/^SET\s+NOT\s+NULL\b/i.test(op)) ex.nullable = false;
              else if (/^DROP\s+NOT\s+NULL\b/i.test(op)) ex.nullable = true;
            }
          }
        }
        continue;
      }

      // CREATE [UNIQUE] INDEX ... ON table (cols)
      const ciMatch = stmt.match(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(\S+)\s+ON\s+(?:ONLY\s+)?((?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*))?)\s*(?:USING\s+\w+\s*)?\(/i);
      if (ciMatch) {
        const tableName = unquoteIdent(ciMatch[3]);
        const t = acc.tableMap.get(tableName.toLowerCase());
        if (t) {
          t.sourceFiles.add(rel);
          acc.addIndex(t, {
            name: unquoteIdent(ciMatch[2]),
            columns: parseSqlColumnList(balancedParenContent(stmt) || ''),
            unique: !!ciMatch[1]
          });
        }
        continue;
      }

      // COMMENT ON TABLE ... IS '...'
      const cTbl = stmt.match(/^COMMENT\s+ON\s+TABLE\s+((?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s+IS\s+'((?:[^']|'')*)'/i);
      if (cTbl) {
        const t = acc.tableMap.get(unquoteIdent(cTbl[1]).toLowerCase());
        if (t && !t.comment) {
          t.comment = cTbl[2].replace(/''/g, "'");
          t.sourceFiles.add(rel);
        }
        continue;
      }

      // COMMENT ON COLUMN table.col IS '...'
      const cCol = stmt.match(/^COMMENT\s+ON\s+COLUMN\s+((?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))+)\s+IS\s+'((?:[^']|'')*)'/i);
      if (cCol) {
        const segs = cCol[1].split('.');
        const colName = unquoteIdent(segs[segs.length - 1]);
        const tblName = unquoteIdent(segs[segs.length - 2]);
        const t = acc.tableMap.get(tblName.toLowerCase());
        const f = t && t.fieldMap.get(colName.toLowerCase());
        if (f && !f.comment) {
          f.comment = cCol[2].replace(/''/g, "'");
          t.sourceFiles.add(rel);
        }
      }
    }
  }
}

/**
 * 反向解析工作区内的现有数据库表结构：
 * 支持 *.sql、Prisma *.prisma、Java JPA (@Entity/@Table) 与 Java MyBatis-Plus (@TableName)。
 */
export async function parseExistingSchema(rootPath) {
  const root = path.resolve(rootPath);
  const acc = createSchemaAccumulator();

  const candidateFiles = await walkFiles(root, (_, name) =>
    /\.(?:sql|prisma|java)$/i.test(name)
  );

  const sqlFiles = [];
  const prismaFiles = [];
  const javaFiles = [];

  for (const full of candidateFiles) {
    const content = await safeReadText(full);
    if (!content) continue;
    const rel = toPosix(path.relative(root, full));
    if (/\.sql$/i.test(full)) {
      const stmts = stripSqlCommentsAndSplit(content);
      if (stmts.some(s => /^(?:CREATE|ALTER|COMMENT\s+ON)\b/i.test(s))) {
        sqlFiles.push({ rel, stmts });
      }
    } else if (/\.prisma$/i.test(full)) {
      prismaFiles.push({ rel, content });
    } else if (/\.java$/i.test(full)) {
      if (/@Entity\b|@TableName\b|@MappedSuperclass\b|\babstract\s+class\b/.test(content)) {
        javaFiles.push({ rel, content });
      }
    }
  }

  // 1. SQL（最高优先级，两遍处理以保证 ALTER / COMMENT 能匹配任意文件里的 CREATE TABLE）
  sqlFiles.sort(compareSqlFiles);
  applySqlCreatePass(acc, sqlFiles);
  applySqlAlterAndCommentPass(acc, sqlFiles);

  // 2. Prisma schema
  for (const pf of prismaFiles) {
    for (const tbl of parsePrismaSchema(pf.content, pf.rel)) {
      const t = acc.ensureTable(tbl.name, tbl.sourceFile, tbl.priority);
      if (!t.comment && tbl.comment) t.comment = tbl.comment;
      for (const f of tbl.fields) acc.upsertField(t, f, tbl.priority);
      for (const ix of tbl.indexes) acc.addIndex(t, ix);
    }
  }

  // 3 & 4. Java JPA & MyBatis-Plus 实体
  for (const tbl of parseJavaEntities(javaFiles)) {
    const t = acc.ensureTable(tbl.name, tbl.sourceFile, tbl.priority);
    if (!t.comment && tbl.comment) t.comment = tbl.comment;
    for (const f of tbl.fields) acc.upsertField(t, f, tbl.priority);
    for (const ix of tbl.indexes) acc.addIndex(t, ix);
  }

  return acc.toSnapshot();
}

/* ---------------- API 路由轻量扫描 ---------------- */

function joinRoutePath(prefix, sub) {
  const joined = `${String(prefix || '')}/${String(sub || '')}`
    .replace(/\/+/g, '/');
  if (joined === '/') return '/';
  const cleaned = joined.replace(/\/+$/, '');
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

function extractSpringPaths(args) {
  if (!args || !args.trim()) return [''];
  // 匹配 value = ... 或 path = ...
  const namedM = args.match(/\b(?:value|path)\s*=\s*(\{[^}]*\}|"[^"]*")/);
  if (namedM) {
    const strs = [...namedM[1].matchAll(/"([^"]*)"/g)].map(x => x[1]);
    return strs.length ? strs : [''];
  }
  // 位置参数（可能是单字符串或数组）
  const trimmed = args.trim();
  if (trimmed.startsWith('"')) {
    const m = trimmed.match(/^"([^"]*)"/);
    return m ? [m[1]] : [''];
  }
  if (trimmed.startsWith('{')) {
    const endB = trimmed.indexOf('}');
    if (endB > 0) {
      const strs = [...trimmed.slice(1, endB).matchAll(/"([^"]*)"/g)].map(x => x[1]);
      return strs.length ? strs : [''];
    }
  }
  return [''];
}

function stripLeadingJavaAnnotations(raw) {
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i])) i++;
    if (raw[i] === '/' && raw[i + 1] === '/') {
      while (i < n && raw[i] !== '\n') i++;
      continue;
    }
    if (raw[i] === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < n && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (raw[i] === '@') {
      i++;
      while (i < n && /[A-Za-z0-9_.]/.test(raw[i])) i++;
      while (i < n && /\s/.test(raw[i])) i++;
      if (raw[i] === '(') {
        const endP = findMatchingParen(raw, i);
        if (endP > i) i = endP + 1;
      }
      continue;
    }
    break;
  }
  return raw.slice(i).trim();
}

function scanSpringRoutesInContent(content, relFile) {
  if (!/@(?:RestController|Controller|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping)\b/.test(content)) {
    return [];
  }
  // Mask comments so annotation/class keywords inside Javadoc never match; offsets are preserved.
  const masked = maskJavaComments(content);
  const routes = [];
  const clsMatch = masked.match(/\bclass\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/);
  const className = clsMatch ? clsMatch[1] : '';
  const headerPart = clsMatch ? masked.slice(0, clsMatch.index) : '';
  const bodyPart = clsMatch ? masked.slice(clsMatch.index + clsMatch[0].length) : masked;

  // 提取类级别 @RequestMapping 前缀
  const clsReqM = headerPart.match(/@RequestMapping\s*\(([^)]*)\)/);
  const prefixes = clsReqM ? extractSpringPaths(clsReqM[1]) : [''];

  const methodAnnRe = /@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)(?:\s*\(([^)]*)\))?/g;
  const annToHttp = {
    GetMapping: 'GET',
    PostMapping: 'POST',
    PutMapping: 'PUT',
    DeleteMapping: 'DELETE',
    PatchMapping: 'PATCH'
  };

  let m;
  while ((m = methodAnnRe.exec(bodyPart)) !== null) {
    const annName = m[1];
    const args = m[2] || '';
    let methods;
    if (annName === 'RequestMapping') {
      const rmMatches = [...args.matchAll(/RequestMethod\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)/g)].map(x => x[1]);
      methods = rmMatches.length ? rmMatches : ['ALL'];
    } else {
      methods = [annToHttp[annName]];
    }
    const subPaths = extractSpringPaths(args);
    // 向后查找方法名（先跳过方法上的其他注解如 @ResponseBody / @PreAuthorize("hasRole('USER')")）
    const afterRaw = bodyPart.slice(m.index + m[0].length, m.index + m[0].length + 600);
    const after = stripLeadingJavaAnnotations(afterRaw);
    const fnMatch = after.match(/^(?:(?:public|protected|private|static|final|synchronized)\s+)*(?:<[^>]+>\s+)?(?:[\w<>?,\[\].]+)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
    const handler = fnMatch ? (className ? `${className}.${fnMatch[1]}` : fnMatch[1]) : className;

    for (const prefix of prefixes) {
      for (const sub of subPaths) {
        const fullPath = joinRoutePath(prefix, sub);
        for (const method of methods) {
          routes.push({ method, path: fullPath, handler, file: relFile, framework: 'spring' });
        }
      }
    }
  }
  return routes;
}

function scanJsRoutesInContent(content, relFile) {
  const routes = [];

  // 1. NestJS (@Controller + @Get/@Post/...)
  if (/@Controller\b/.test(content)) {
    const clsM = content.match(/@Controller\s*\(\s*(?:['"]([^'"]*)['"])?\s*\)[\s\S]*?\bclass\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/);
    if (clsM) {
      const prefix = clsM[1] || '';
      const className = clsM[2];
      const body = content.slice(clsM.index + clsM[0].length);
      const decRe = /@(Get|Post|Put|Delete|Patch|All)\s*\(\s*(?:['"]([^'"]*)['"])?\s*\)/g;
      let dm;
      while ((dm = decRe.exec(body)) !== null) {
        const after = body.slice(dm.index + dm[0].length, dm.index + dm[0].length + 200);
        const fnM = after.match(/(?:async\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
        routes.push({
          method: dm[1].toUpperCase(),
          path: joinRoutePath(prefix, dm[2] || ''),
          handler: fnM ? `${className}.${fnM[1]}` : className,
          file: relFile,
          framework: 'nestjs'
        });
      }
    }
  }

  // 2. Express（仅在文件引入 express 或定义 Router / app 时扫描，避免误报前端 axios/request 调用）
  const looksExpress = /\bexpress\b|\bRouter\s*\(|\bapp\.listen\s*\(|\bapp\.use\s*\(/.test(content);
  if (looksExpress) {
    const expRe = /\b(?:app|router)\.(get|post|put|delete|patch|all)\s*\(\s*['"`]([^'"`]+)['"`]\s*,/gi;
    let em;
    while ((em = expRe.exec(content)) !== null) {
      routes.push({
        method: em[1].toUpperCase(),
        path: joinRoutePath('', em[2]),
        handler: '',
        file: relFile,
        framework: 'express'
      });
    }
  }

  return routes;
}

function scanFastApiRoutesInContent(content, relFile) {
  if (!/\bfastapi\b|\bAPIRouter\b|\bFastAPI\b/.test(content)) return [];
  const routes = [];

  // 收集 router 变量的前缀：router = APIRouter(prefix="/api/orders")
  const prefixes = new Map();
  const rtrRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*APIRouter\s*\(([^)]*)\)/g;
  let rm;
  while ((rm = rtrRe.exec(content)) !== null) {
    const pm = rm[2].match(/\bprefix\s*=\s*['"]([^'"]+)['"]/);
    if (pm) prefixes.set(rm[1], pm[1]);
  }

  const decRe = /@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|delete|patch)\s*\(\s*(?:path\s*=\s*)?['"]([^'"]*)['"]/gi;
  let m;
  while ((m = decRe.exec(content)) !== null) {
    const targetVar = m[1];
    const method = m[2].toUpperCase();
    const subPath = m[3];
    const prefix = prefixes.get(targetVar) || '';
    const after = content.slice(m.index + m[0].length, m.index + m[0].length + 260);
    const fnM = after.match(/(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
    routes.push({
      method,
      path: joinRoutePath(prefix, subPath),
      handler: fnM ? fnM[1] : '',
      file: relFile,
      framework: 'fastapi'
    });
  }
  return routes;
}

/** 轻量扫描 Spring / Express / NestJS / FastAPI API 路由 */
export async function scanApiRoutes(rootPath) {
  const root = path.resolve(rootPath);
  const files = await walkFiles(root, (_, name) =>
    /\.(?:java|kt|js|mjs|cjs|ts|py)$/i.test(name)
  );
  const routes = [];
  for (const full of files) {
    const content = await safeReadText(full);
    if (!content) continue;
    const rel = toPosix(path.relative(root, full));
    if (/\.(?:java|kt)$/i.test(full)) {
      routes.push(...scanSpringRoutesInContent(content, rel));
    } else if (/\.(?:js|mjs|cjs|ts)$/i.test(full)) {
      routes.push(...scanJsRoutesInContent(content, rel));
    } else if (/\.py$/i.test(full)) {
      routes.push(...scanFastApiRoutesInContent(content, rel));
    }
  }
  return routes;
}

/* ---------------- 工作区总入口 ---------------- */

/**
 * 索引整个工作区：探测技术栈与多模块结构、读取 Git HEAD、反向解析现有库表并扫描 API 路由。
 */
export async function indexWorkspace(rootPath) {
  const root = path.resolve(rootPath);
  const candidateDirs = await collectCandidateDirs(root, 2);
  const inspected = new Set();
  const queue = [...candidateDirs];
  const modules = [];

  while (queue.length) {
    const rel = queue.shift();
    const norm = rel ? toPosix(rel) : '';
    if (inspected.has(norm)) continue;
    inspected.add(norm);
    const { found, extraSubdirs } = await inspectProjectDir(root, norm);
    modules.push(...found);
    for (const sub of extraSubdirs) {
      if (!inspected.has(sub)) {
        // 模块声明（Maven <module> / Gradle include）来自不可信构建文件：
        // 必须收敛在 root 内且不能穿过指向 root 外的符号链接。
        const relCheck = path.relative(root, path.resolve(root, sub));
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
        let st;
        try { st = await safeStat(path.join(root, sub)); } catch { st = null; }
        if (!st || !st.isDirectory()) continue;
        try {
          const realSub = await realpath(path.join(root, sub));
          const realRoot = await realpath(root);
          const realRel = path.relative(realRoot, realSub);
          if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) continue;
        } catch { continue; }
        queue.push(sub);
      }
    }
  }

  const stackSet = new Set();
  for (const mod of modules) {
    for (const s of mod.stacks) stackSet.add(s);
  }
  const stacks = [...stackSet];
  const frontend = pickPrimaryDir(modules, 'frontend');
  const backend = pickPrimaryDir(modules, 'backend');

  const [gitHead, existingSchema, apiRoutes] = await Promise.all([
    resolveGitHead(root),
    parseExistingSchema(root),
    scanApiRoutes(root)
  ]);

  return {
    root,
    stacks,
    frontend,
    backend,
    modules,
    gitHead,
    existingSchema,
    apiRoutes,
    indexedAt: new Date().toISOString()
  };
}
