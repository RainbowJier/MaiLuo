// 子进程使用自己的会话和运行模式，可能从 IDE 或其他代理继承这些变量。
export const BLOCKED_CHILD_ENV_KEYS = Object.freeze([
  'ELECTRON_RUN_AS_NODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDECODE',
  'CLAUDE_PID'
]);

export function sanitizeChildEnv(env = process.env, extraEnv) {
  const clean = { ...env, ...extraEnv };
  for (const name of Object.keys(clean)) {
    // Windows 环境变量大小写不敏感，覆盖值也要经过检查。
    if (BLOCKED_CHILD_ENV_KEYS.includes(name.toUpperCase())) delete clean[name];
  }
  return clean;
}
