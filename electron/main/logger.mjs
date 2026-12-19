import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY_MS = 86_400_000;
const LOG_FILE_RE = /^mailuo-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const MAX_SERIALIZE_DEPTH = 10;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseLogFileUtcMs(filename) {
  const m = LOG_FILE_RE.exec(filename);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

function sanitizeForJson(value, depth = 0, ancestors = new Set()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return String(value);
  if (t === 'symbol' || t === 'function') return String(value);
  if (depth >= MAX_SERIALIZE_DEPTH) return '[MaxDepth]';

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (value instanceof Error) {
    const out = { name: value.name || 'Error', message: value.message || '' };
    if (value.code !== undefined) out.code = String(value.code);
    if (value.stack) out.stack = value.stack;
    return out;
  }
  if (ancestors.has(value)) return '[Circular]';

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeForJson(item, depth + 1, ancestors));
    }
    const out = {};
    for (const key of Object.keys(value)) {
      const v = value[key];
      if (v !== undefined) out[key] = sanitizeForJson(v, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(sanitizeForJson(value));
  } catch {
    return JSON.stringify(String(value));
  }
}

/**
 * Redacts sensitive tokens, API keys, and home user path segments from log text
 * before exporting diagnostics bundles.
 */
export function redactSensitiveText(text, { homeDir = os.homedir() } = {}) {
  let out = String(text ?? '');
  if (!out) return out;

  // 1. Replace explicit home directory variants (native, JSON-escaped, double-JSON-escaped, forward-slash).
  const rawHome = typeof homeDir === 'string' ? homeDir.trim().replace(/[\\/]+$/, '') : '';
  if (rawHome.length >= 4) {
    const variants = new Set([
      rawHome,
      rawHome.replace(/\\/g, '/'),
      rawHome.replace(/\\/g, '\\\\'),
      rawHome.replace(/\\/g, '\\\\\\\\'),
      rawHome.replace(/\//g, '\\'),
      rawHome.replace(/\//g, '\\\\'),
      rawHome.replace(/\//g, '\\\\\\\\'),
    ]);
    const isWinPath = /^[A-Za-z]:[\\/]/.test(rawHome);
    const sorted = [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const v of sorted) {
      const re = new RegExp(`${escapeRegex(v)}(?=$|[\\\\/\\s"'\`:,;}{<>])`, isWinPath ? 'gi' : 'g');
      out = out.replace(re, '<HOME>');
    }
  }

  // 2. Replace generic OS home user path segments (Windows, macOS, Linux).
  out = out.replace(
    /([A-Za-z]:(?:\\{1,4}|\/)Users(?:\\{1,4}|\/))([^\\/\s"'`:,;}{<>]+)/gi,
    '$1<USER>'
  );
  out = out.replace(
    /(^|[\s"'`(=:,{[\]/])(\/(?:Users|home)\/)([^/\s"'`:,;}{<>]+)/g,
    '$1$2<USER>'
  );

  // 3. Replace Authorization headers and Bearer tokens.
  out = out.replace(
    /\b(Authorization\\?["']?\s*[:=]\s*\\?["']?(?:Bearer|Basic|Token)\s+)[^\s"'\\,;}{[\]]+/gi,
    '$1[REDACTED]'
  );
  out = out.replace(
    /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1[REDACTED]'
  );

  // 4. Replace API keys and provider tokens (sk-..., GitHub PAT, Google, Slack, env/JSON/header/query assignments).
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/\b(?:gh[pous]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED_TOKEN]');
  out = out.replace(
    /\b((?:X[-_])?(?:ANTHROPIC|OPENAI|CLAUDE|GITHUB|MAILUO|DAEMON|API|ACCESS|SECRET|AUTH|PRIVATE|CLIENT|SESSION|REFRESH|ID)[A-Z0-9_-]*(?:KEY|TOKEN|SECRET)\\?["']?\s*[:=]\s*\\?["']?)[^\s"'\\,;}{[\]]{6,}/gi,
    '$1[REDACTED]'
  );
  out = out.replace(
    /(\\?["']token\\?["']\s*:\s*\\?["'])[^"'\\\s[\]]{8,}(?=\\?["'])/gi,
    '$1[REDACTED]'
  );
  out = out.replace(
    /([?&](?:token|api_key|apikey|access_token|key)=)[^&\s"'\\<>#]+/gi,
    '$1[REDACTED]'
  );

  return out;
}

/**
 * Creates a daily-rotating structured JSONL logger that never truncates prior
 * logs on startup, cleans up expired daily files (best effort), optionally
 * mirrors human-readable lines to a dev log file, and exports redacted
 * diagnostics bundles.
 */
export function createLogger({
  dir,
  retentionDays = 7,
  mirrorFile = null,
  now = () => new Date(),
  homeDir = os.homedir(),
} = {}) {
  const resolveDir = () => (typeof dir === 'function' ? dir() : dir);
  const keepDays = Number.isFinite(Number(retentionDays)) && Number(retentionDays) >= 0
    ? Number(retentionDays)
    : 7;

  function ensureDir(targetDir) {
    if (!targetDir) return false;
    try {
      mkdirSync(targetDir, { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  function cleanupExpired() {
    const logDir = resolveDir();
    if (!logDir || !ensureDir(logDir)) return;
    try {
      const current = now();
      const todayUtcMs = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate());
      const entries = readdirSync(logDir);
      for (const name of entries) {
        const fileUtcMs = parseLogFileUtcMs(name);
        if (fileUtcMs === null) continue;
        const ageDays = (todayUtcMs - fileUtcMs) / DAY_MS;
        if (ageDays > keepDays) {
          try {
            unlinkSync(path.join(logDir, name));
          } catch {
            // Best-effort cleanup
          }
        }
      }
    } catch {
      // Best-effort cleanup
    }
  }

  // Initialize log directory (never truncates existing files) and prune expired daily logs.
  cleanupExpired();
  if (mirrorFile) {
    ensureDir(path.dirname(mirrorFile));
  }

  function write(level, msg, meta) {
    const current = now();
    const ts = current.toISOString();
    const day = ts.slice(0, 10);
    const text = String(msg ?? '');
    const record = { ts, level, msg: text };
    if (meta !== undefined && meta !== null) {
      record.meta = sanitizeForJson(meta);
    }

    const logDir = resolveDir();
    if (logDir && ensureDir(logDir)) {
      const file = path.join(logDir, `mailuo-${day}.jsonl`);
      try {
        appendFileSync(file, `${safeJsonStringify(record)}\n`, 'utf8');
      } catch {
        // Logging must never crash the main process
      }
    }

    if (mirrorFile) {
      try {
        ensureDir(path.dirname(mirrorFile));
        const metaPart = meta !== undefined && meta !== null ? ` ${safeJsonStringify(meta)}` : '';
        appendFileSync(mirrorFile, `[${ts}] [${level.toUpperCase()}] ${text}${metaPart}\n`, 'utf8');
      } catch {
        // Mirror write is best effort
      }
    }
  }

  function exportDiagnostics({ maxFiles = 3 } = {}) {
    const logDir = resolveDir();
    const limit = Number.isFinite(Number(maxFiles)) && Number(maxFiles) > 0
      ? Math.floor(Number(maxFiles))
      : 3;

    let matched = [];
    try {
      if (logDir) {
        matched = readdirSync(logDir)
          .filter((name) => parseLogFileUtcMs(name) !== null)
          .sort();
      }
    } catch {
      matched = [];
    }

    const selected = matched.slice(-limit);
    const sections = [
      `# MaiLuo Diagnostics`,
      `generatedAt: ${now().toISOString()}`,
      `platform: ${process.platform} ${process.arch}`,
      `node: ${process.version}`,
      `electron: ${process.versions?.electron || 'n/a'}`,
      `files: ${selected.length ? selected.join(', ') : '(none)'}`,
      '',
    ];

    for (const filename of selected) {
      let body = '';
      try {
        body = readFileSync(path.join(logDir, filename), 'utf8');
      } catch (e) {
        body = `[unreadable: ${e?.message || 'unknown error'}]\n`;
      }
      sections.push(`=== ${filename} ===`);
      sections.push(redactSensitiveText(body, { homeDir }).trimEnd());
      sections.push('');
    }

    return {
      ok: true,
      content: `${sections.join('\n')}\n`,
      files: selected,
    };
  }

  return {
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
    debug: (msg, meta) => write('debug', msg, meta),
    line: (text) => write('info', text),
    exportDiagnostics,
  };
}
