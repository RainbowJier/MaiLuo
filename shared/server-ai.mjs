export const MAX_GOAL_LENGTH = 2000;
export const MAX_PLAN_STEPS = 8;
export const MAX_COMMAND_LENGTH = 1000;
export const MAX_OUTPUT_BYTES = 32768;
export const STEP_TIMEOUT_MS = 30000;

const RISK_LABELS = {
  read: '只读',
  write: '变更',
  high: '高危',
};

const READ_COMMANDS = new Set([
  'df', 'du', 'free', 'uptime', 'uname', 'ls', 'stat', 'file', 'ps', 'ss',
  'netstat', 'lsof', 'journalctl', 'tail', 'head', 'cat', 'nl', 'wc', 'grep',
  'egrep', 'fgrep', 'rg', 'sort', 'uniq', 'cut', 'tr', 'find', 'whoami', 'id',
  'hostname', 'date', 'cal', 'lscpu', 'lsblk', 'lsusb', 'lspci', 'ip', 'ifconfig',
  'route', 'which', 'whereis', 'pwd', 'echo', 'printf', 'nproc', 'vmstat',
  'iostat', 'sar', 'dmesg', 'last', 'who', 'w', 'lsmod', 'readlink', 'realpath',
  'basename', 'dirname', 'test', 'true', 'false', 'column',
]);

const SYSTEMCTL_READ = new Set([
  'status', 'is-active', 'is-enabled', 'is-failed', 'list-units',
  'list-unit-files', 'list-sockets', 'list-timers', 'show', 'cat',
]);

const SYSTEMCTL_HIGH = new Set([
  'stop', 'disable', 'mask', 'preset', 'reset-failed', 'isolate',
  'reboot', 'poweroff', 'halt', 'delete', 'revert',
]);

const DOCKER_READ_SIMPLE = new Set(['ps', 'images', 'logs', 'inspect', 'info', 'version', 'top', 'port']);
const DOCKER_READ_SUB = new Set(['ls', 'list', 'inspect']);
const DOCKER_MUTATING_SUB = new Set(['rm', 'rmi', 'prune', 'remove', 'create', 'connect', 'disconnect', 'update', 'rename']);

const HIGH_COMMANDS = new Set([
  'sudo', 'su', 'rm', 'rmdir', 'dd', 'mkfs', 'fdisk', 'parted', 'wipefs', 'sfdisk',
  'shutdown', 'reboot', 'poweroff', 'halt', 'init', 'chmod', 'chown', 'chgrp',
  'passwd', 'useradd', 'userdel', 'usermod', 'groupadd', 'groupdel', 'visudo',
  'iptables', 'ip6tables', 'nft', 'ufw', 'firewall-cmd', 'crontab', 'eval', 'exec',
  'mkswap', 'swapon', 'swapoff', 'mount', 'umount', 'shred', 'truncate',
]);

const WRITE_COMMANDS = new Set([
  'mv', 'cp', 'mkdir', 'touch', 'tee', 'ln', 'kill', 'pkill', 'killall',
  'apt', 'apt-get', 'yum', 'dnf', 'apk', 'zypper', 'pacman', 'pip', 'pip3',
  'npm', 'pnpm', 'yarn', 'curl', 'wget', 'tar', 'gzip', 'gunzip', 'unzip', 'zip',
  'systemctl', 'service', 'docker', 'sed', 'awk', 'gawk', 'mawk', 'nawk',
]);

const IP_READ_OBJECTS = new Set(['addr', 'address', 'link', 'route', 'neigh', 'neighbor', 'rule', 'a', 'l', 'r', 'n']);
const IP_MUTATING_VERBS = new Set(['add', 'del', 'delete', 'set', 'flush', 'replace', 'change', 'append', 'prepend', 'restore', 'batch', 'netns']);
const FIND_UNSAFE_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
const JOURNALCTL_UNSAFE_RE = /^--(?:vacuum|rotate|flush|sync|relinquish-var|setup-keys|update-catalog)/;

export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/**
 * Redacts common credentials, keys, tokens, and URL userinfo before optional model summarization.
 */
export function redactSensitiveOutput(text) {
  return stripAnsi(text)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[已脱敏私钥]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [已脱敏]')
    .replace(/\b(Authorization|Proxy-Authorization)\s*:\s*[^\r\n]+/gi, '$1: [已脱敏]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/gi, '$1:[已脱敏]@')
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?id|cookie)\b(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[已脱敏]'
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[已脱敏密钥]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g, '[已脱敏令牌]');
}

export function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

/**
 * Splits a single-line shell command into pipeline/list segments while respecting quotes.
 */
function splitShellSegments(command) {
  const segments = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote) {
      buf += ch;
      if (ch === '\\' && quote === '"' && next !== undefined) {
        buf += next;
        i++;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '\\' && next !== undefined) {
      buf += ch + next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      if ((ch === '|' && next === '|') || (ch === '&' && next === '&')) i++;
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) segments.push(buf.trim());
  return { segments, unclosedQuote: !!quote };
}

function tokenizeSegment(segment) {
  const tokens = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        buf += segment[++i];
      } else if (ch === quote) {
        quote = '';
      } else {
        buf += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      buf += segment[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (buf) { tokens.push(buf); buf = ''; }
      continue;
    }
    buf += ch;
  }
  if (buf) tokens.push(buf);
  return tokens;
}

function hasUnsafeRedirection(segment) {
  // Strip harmless stderr redirects before checking remaining write redirections.
  const scrubbed = segment
    .replace(/\b2\s*>\s*\/dev\/null\b/g, ' ')
    .replace(/\b2\s*>&\s*1\b/g, ' ')
    .replace(/'[^']*'/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ');
  return />/.test(scrubbed);
}

function stripLeadingEnvAssignments(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  return tokens.slice(i);
}

function positionalArgs(args) {
  const out = [];
  let afterDoubleDash = false;
  for (const a of args) {
    if (!afterDoubleDash && a === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}

function classifySegment(segment) {
  if (/^\s*$/.test(segment)) return { risk: 'read', reason: '只读命令' };
  const rawTokens = tokenizeSegment(segment);
  const tokens = stripLeadingEnvAssignments(rawTokens);
  if (!tokens.length) return { risk: 'write', reason: '修改环境变量' };
  const cmd = tokens[0].split('/').pop();
  const args = tokens.slice(1);
  const hasRedirect = hasUnsafeRedirection(segment);
  const positionals = positionalArgs(args);

  if (HIGH_COMMANDS.has(cmd) || cmd.startsWith('mkfs.')) {
    return { risk: 'high', reason: `包含高危或提权命令「${cmd}」` };
  }
  if (['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'python', 'python3', 'perl', 'ruby', 'node'].includes(cmd)) {
    return { risk: 'high', reason: `调用脚本解释器「${cmd}」` };
  }
  if (cmd === 'systemctl') {
    const sub = positionals[0] || '';
    if (SYSTEMCTL_HIGH.has(sub)) return { risk: 'high', reason: `停止或禁用系统服务（systemctl ${sub}）` };
    if (args.some(a => a === '-H' || a === '--host' || a.startsWith('--host=') || a === '-M' || a.startsWith('--machine') || a.startsWith('--root'))) {
      return { risk: 'high', reason: 'systemctl 包含跨主机或根目录切换参数' };
    }
    if (SYSTEMCTL_READ.has(sub) && !hasRedirect) return { risk: 'read', reason: '只读查询服务状态' };
    return { risk: 'write', reason: `变更系统服务状态（systemctl ${sub || '操作'}）` };
  }
  if (cmd === 'service') {
    const action = positionals[1] || '';
    if (action === 'status' && !hasRedirect) return { risk: 'read', reason: '只读查询服务状态' };
    if (action === 'stop') return { risk: 'high', reason: '停止系统服务' };
    return { risk: 'write', reason: `变更系统服务状态（service ${action}）` };
  }
  if (cmd === 'docker') {
    const sub = positionals[0] || '';
    const sub2 = positionals[1] || '';
    if (['exec', 'run', 'rm', 'rmi', 'kill', 'stop'].includes(sub)) {
      return { risk: 'high', reason: `执行或删除 Docker 容器/镜像（docker ${sub}）` };
    }
    if (sub === 'network' || sub === 'volume' || sub === 'image' || sub === 'container' || sub === 'system') {
      if (DOCKER_MUTATING_SUB.has(sub2)) {
        return { risk: 'high', reason: `变更或清理 Docker 资源（docker ${sub} ${sub2}）` };
      }
      if (sub !== 'system' && DOCKER_READ_SUB.has(sub2) && !hasRedirect) {
        return { risk: 'read', reason: `只读查看 Docker 资源（docker ${sub} ${sub2}）` };
      }
      return { risk: 'write', reason: `操作 Docker 资源（docker ${sub} ${sub2 || ''}）`.trim() };
    }
    if (sub === 'stats') {
      if (args.includes('--no-stream') && !hasRedirect) return { risk: 'read', reason: '只读查看容器资源快照' };
      return { risk: 'write', reason: '持续占用终端的监控命令' };
    }
    if (sub === 'logs' && args.some(a => a === '-f' || a === '--follow')) {
      return { risk: 'write', reason: '持续跟踪容器日志' };
    }
    if (DOCKER_READ_SIMPLE.has(sub) && !hasRedirect) {
      return { risk: 'read', reason: '只读查看容器状态' };
    }
    return { risk: 'write', reason: `变更容器状态（docker ${sub || '操作'}）` };
  }
  if (cmd === 'find') {
    if (args.some(a => FIND_UNSAFE_FLAGS.has(a))) {
      return { risk: 'high', reason: 'find 包含删除、输出文件或执行参数' };
    }
    return hasRedirect ? { risk: 'write', reason: '输出重定向到文件' } : { risk: 'read', reason: '只读检索文件' };
  }
  if (cmd === 'ip') {
    const obj = positionals[0] || '';
    if (args.some(a => IP_MUTATING_VERBS.has(a)) || !IP_READ_OBJECTS.has(obj)) {
      return { risk: 'high', reason: '修改或操作网络配置' };
    }
    return hasRedirect ? { risk: 'write', reason: '包含文件写入重定向' } : { risk: 'read', reason: '只读查询网络信息' };
  }
  if (cmd === 'route') {
    if (positionals.length > 0 && positionals[0] !== 'show') return { risk: 'high', reason: '修改路由表' };
    return hasRedirect ? { risk: 'write', reason: '包含文件写入重定向' } : { risk: 'read', reason: '只读查看路由' };
  }
  if (cmd === 'ifconfig') {
    if (positionals.length > 1 || args.some(a => ['up', 'down', 'add', 'del', 'netmask', 'broadcast'].includes(a))) {
      return { risk: 'high', reason: '修改网卡配置' };
    }
    return hasRedirect ? { risk: 'write', reason: '包含文件写入重定向' } : { risk: 'read', reason: '只读查看网卡信息' };
  }
  if (cmd === 'journalctl') {
    if (args.some(a => JOURNALCTL_UNSAFE_RE.test(a))) {
      return { risk: 'high', reason: 'journalctl 包含清理或维护参数' };
    }
    if (args.some(a => a === '-f' || a === '--follow')) {
      return { risk: 'write', reason: '持续跟踪系统日志' };
    }
    return hasRedirect ? { risk: 'write', reason: '包含文件写入重定向' } : { risk: 'read', reason: '只读查询系统日志' };
  }
  if (cmd === 'dmesg' && args.some(a => a === '-c' || a === '-C' || a === '--clear' || a === '--read-clear')) {
    return { risk: 'high', reason: '清空内核日志缓冲区' };
  }
  if (cmd === 'date' && args.some(a => a === '-s' || a === '--set' || a.startsWith('--set='))) {
    return { risk: 'high', reason: '修改系统时间' };
  }
  if (cmd === 'hostname' && positionals.length > 0) {
    return { risk: 'high', reason: '修改主机名' };
  }
  if (cmd === 'tail' && args.some(a => a === '-f' || a === '-F' || a === '--follow' || a.startsWith('--follow='))) {
    return { risk: 'write', reason: '持续跟踪文件输出' };
  }
  if (cmd === 'sort' && args.some(a => a === '-o' || a.startsWith('-o') || a === '--output' || a.startsWith('--output=') || a.startsWith('--compress-program'))) {
    return { risk: 'write', reason: 'sort 包含写入或外部程序参数' };
  }
  if (cmd === 'uniq' && positionals.length >= 2) {
    return { risk: 'write', reason: 'uniq 指定了输出文件' };
  }
  if (cmd === 'rg' && args.some(a => a === '--pre' || a.startsWith('--pre='))) {
    return { risk: 'high', reason: 'rg 包含预处理执行参数' };
  }
  if (cmd === 'sed' && args.some(a => a === '-i' || a.startsWith('-i'))) {
    return { risk: 'write', reason: '原地修改文件内容' };
  }
  if (cmd === 'curl' || cmd === 'wget') {
    return { risk: 'write', reason: `发起网络请求（${cmd}）` };
  }
  if (hasRedirect) {
    return { risk: 'write', reason: '包含文件写入重定向' };
  }
  if (READ_COMMANDS.has(cmd)) {
    return { risk: 'read', reason: '只读查询命令' };
  }
  if (WRITE_COMMANDS.has(cmd)) {
    return { risk: 'write', reason: `变更命令「${cmd}」` };
  }
  return { risk: 'high', reason: `未识别命令「${cmd}」，需人工确认` };
}

/**
 * Deterministic backend risk classifier for SSH commands.
 * Never trust a model-supplied risk level alone.
 */
export function classifyServerCommand(command) {
  if (typeof command !== 'string') return { risk: 'high', riskLabel: RISK_LABELS.high, reason: '命令格式无效' };
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_COMMAND_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { risk: 'high', riskLabel: RISK_LABELS.high, reason: '命令为空、过长或包含换行/控制字符' };
  }
  // Check command substitution / process substitution outside single quotes.
  const withoutSingleQuoted = trimmed.replace(/'[^']*'/g, '');
  if (/\$\(|`|<\(|>\(/.test(withoutSingleQuoted)) {
    return { risk: 'high', riskLabel: RISK_LABELS.high, reason: '包含子命令替换或进程替换' };
  }
  if (/\|\s*(?:sudo\s+)?(?:\/[a-z0-9_./-]+\/)?(?:sh|bash|zsh|dash|python3?|perl|ruby|node)\b/i.test(withoutSingleQuoted)) {
    return { risk: 'high', riskLabel: RISK_LABELS.high, reason: '将输出直接交给解释器执行' };
  }
  const { segments, unclosedQuote } = splitShellSegments(trimmed);
  if (unclosedQuote || !segments.length) {
    return { risk: 'high', riskLabel: RISK_LABELS.high, reason: '命令语法不完整（引号未闭合）' };
  }
  const order = { read: 0, write: 1, high: 2 };
  let worst = { risk: 'read', reason: '只读查询命令' };
  for (const seg of segments) {
    const info = classifySegment(seg);
    if (order[info.risk] > order[worst.risk]) worst = info;
  }
  return { ...worst, riskLabel: RISK_LABELS[worst.risk] };
}

export function normalizeServerPlan(raw, goal = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('模型未返回有效的操作计划 JSON。');
  }
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.filter(w => typeof w === 'string' && w.trim()).map(w => w.trim().slice(0, 240)).slice(0, 8)
    : [];
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  if (!rawSteps.length) {
    throw new Error('AI 未能为该目标生成可执行的排查或操作步骤，请补充更具体的描述。');
  }
  if (rawSteps.length > MAX_PLAN_STEPS) {
    warnings.push(`步骤超过 ${MAX_PLAN_STEPS} 步，已仅保留前 ${MAX_PLAN_STEPS} 步。`);
  }
  const steps = [];
  for (const item of rawSteps.slice(0, MAX_PLAN_STEPS)) {
    if (!item || typeof item !== 'object') continue;
    const command = typeof item.command === 'string' ? item.command.trim() : '';
    if (!command || command.length > MAX_COMMAND_LENGTH || /[\x00-\x1f\x7f]/.test(command)) {
      warnings.push('已忽略一条空命令或含换行/控制字符的命令。');
      continue;
    }
    const title = (typeof item.title === 'string' && item.title.trim() ? item.title.trim() : command).slice(0, 80);
    const reason = (typeof item.reason === 'string' ? item.reason.trim() : '').slice(0, 200);
    const classified = classifyServerCommand(command);
    steps.push({
      id: `s${steps.length + 1}`,
      title,
      command,
      reason,
      risk: classified.risk,
      riskLabel: classified.riskLabel,
      riskReason: classified.reason,
      enabled: true,
    });
  }
  if (!steps.length) {
    throw new Error('AI 生成的命令未通过安全格式校验，请换一种更具体的描述重试。');
  }
  const highCount = steps.filter(s => s.risk === 'high').length;
  if (highCount > 0 && !warnings.some(w => w.includes('高危') && w.includes('确认'))) {
    warnings.push(`包含 ${highCount} 条高危或需额外确认的命令，执行到该步骤时会再次暂停等待你确认。`);
  }
  const summary = (typeof raw.summary === 'string' && raw.summary.trim()
    ? raw.summary.trim()
    : String(goal || '').trim().slice(0, 120) || '按计划执行服务器操作').slice(0, 240);
  const scope = (typeof raw.scope === 'string' && raw.scope.trim()
    ? raw.scope.trim()
    : highCount > 0 ? '包含需额外确认的高危操作，请逐项核对命令后再授权。' : steps.every(s => s.risk === 'read') ? '只读检查服务器状态，不修改文件或重启服务。' : '按所列命令依次执行操作。').slice(0, 240);
  return { summary, scope, steps, warnings };
}

export function normalizeServerSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('AI 总结格式无效');
  }
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 600) : '';
  const findings = Array.isArray(raw.findings)
    ? raw.findings.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 300)).slice(0, 8)
    : [];
  const nextGoals = Array.isArray(raw.nextGoals)
    ? raw.nextGoals.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 120)).slice(0, 4)
    : [];
  return { summary: summary || '已执行完所选步骤。', findings, nextGoals };
}
