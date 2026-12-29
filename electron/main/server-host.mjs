import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { createRequire } from 'node:module';

const loadDependency = createRequire(import.meta.url);
const dimension = n => Number.isInteger(n) && n >= 1 && n <= 65535;
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i;
const requestIdValid = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const DEFAULT_EXEC_TIMEOUT_MS = 30000;
const DEFAULT_EXEC_MAX_BYTES = 32768;
const MAX_SESSIONS = 16;
const MAX_DATA_CHUNK_CHARS = 65536;

// Storage contains only endpoint keys and public fingerprints, never credentials.
export function createServerHost(notify, storage = {}) {
  const sessions = new Map();
  const requests = new Map();
  let storageQueue = Promise.resolve();
  const withKnownHosts = operation => {
    const result = storageQueue.then(operation);
    storageQueue = result.catch(() => {});
    return result;
  };
  async function readKnown() {
    const data = storage.read ? await storage.read() : {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('已知主机记录无效');
    for (const value of Object.values(data)) {
      if (typeof value !== 'string' || !value.startsWith('SHA256:')) throw new Error('已知主机记录无效');
    }
    return data;
  }
  function session(id, phase) {
    const s = sessions.get(id);
    if (!s || s.phase !== phase) throw new Error('SSH 会话不存在或状态无效');
    return s;
  }
  function emitDataChunks(send, text) {
    for (let offset = 0; offset < text.length; offset += MAX_DATA_CHUNK_CHARS) {
      send('data', { data: text.slice(offset, offset + MAX_DATA_CHUNK_CHARS) });
    }
  }

  async function connect(payload) {
    const { host, port = 22, username, requestId } = payload ?? {};
    let password = payload?.password;
    if (typeof host !== 'string' || host.length > 253 || (!isIP(host) && !hostname.test(host)) ||
        !dimension(port) || typeof username !== 'string' || !username.trim() || username.length > 256 ||
        /[\x00-\x1f\x7f]/.test(username) || typeof password !== 'string' || !password || password.length > 4096 ||
        (requestId !== undefined && !requestIdValid(requestId)))
      throw new Error('SSH 连接参数无效');
    if (requestId !== undefined && requests.has(requestId)) throw new Error('SSH 请求标识已使用');
    if (sessions.size >= MAX_SESSIONS) throw new Error(`同时最多连接 ${MAX_SESSIONS} 台服务器`);

    const id = randomUUID();
    const endpoint = JSON.stringify([host.toLowerCase().replace(/\.$/, ''), port]);
    const { Client } = loadDependency('ssh2');
    const client = new Client();
    return new Promise((resolve, reject) => {
      const send = (type, extra) => { try { notify({ id, type, ...extra }); } catch {} };
      const s = {
        phase: 'starting',
        endpoint,
        info: { host, port, username: username.trim() },
        execStreams: new Set(),
        unconfirmedExec: 0,
        finish,
      };
      sessions.set(id, s);
      if (requestId !== undefined) requests.set(requestId, s);
      function finish(message) {
        if (!sessions.delete(id)) return;
        if (requestId !== undefined && requests.get(requestId) === s) requests.delete(requestId);
        const pending = s.phase === 'starting';
        s.phase = 'closed';
        password = undefined;
        clearTimeout(s.timer);
        try { s.verify?.(false); } catch {}
        s.verify = null;
        for (const cancelExec of [...s.execStreams]) {
          try { cancelExec(); } catch {}
        }
        s.execStreams.clear();
        s.unconfirmedExec = 0;
        s.client = null;
        s.stream = null;
        client.destroy();
        if (pending) return reject(new Error(message || 'SSH 连接已取消或关闭'));
        if (message) send('error', { message });
        send('closed');
      }
      const fail = () => finish('SSH 连接失败，请检查网络、主机密钥及登录凭据');
      client.on('error', fail).once('close', () => finish());
      client.once('ready', () => {
        if (s.phase !== 'accepted') return;
        client.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (error, stream) => {
          if (s.phase !== 'accepted') { stream?.destroy(); return; }
          if (error) return fail();
          clearTimeout(s.timer);
          s.phase = 'ready';
          s.client = client;
          s.stream = stream;
          for (const source of [stream, stream.stderr]) {
            const decoder = new StringDecoder('utf8');
            const output = data => { if (data && s.phase === 'ready') emitDataChunks(send, data); };
            source.on('error', fail).on('data', chunk => output(decoder.write(chunk))).once('end', () => output(decoder.end()));
          }
          stream.once('close', () => finish());
          send('connected');
        });
      });
      try {
        client.connect({ host, port, username, readyTimeout: 90000,
          authHandler() {
            if (s.phase !== 'accepted' || s.attempted) return false;
            s.attempted = true;
            const credential = password;
            password = undefined;
            return { type: 'password', username, password: credential };
          },
          hostVerifier(key, verify) {
            const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
            if (s.phase !== 'starting') return ['accepted', 'ready'].includes(s.phase) && fingerprint === s.fingerprint;
            s.fingerprint = fingerprint;
            s.verify = verify;
            // Keep starting until the lookup completes so cancellation rejects connect.
            withKnownHosts(readKnown).then(known => {
              if (s.phase !== 'starting') return;
              const previousFingerprint = Object.hasOwn(known, endpoint) && typeof known[endpoint] === 'string' ? known[endpoint] : null;
              s.previousFingerprint = previousFingerprint;
              s.phase = 'waiting';
              s.timer = setTimeout(() => finish('SSH 主机指纹确认超时'), 60000);
              resolve({ id, fingerprint, previousFingerprint, changed: previousFingerprint !== null && previousFingerprint !== fingerprint });
            }).catch(() => finish('无法读取已知主机记录，请检查或修复 server-known-hosts.json'));
          }
        });
      } catch { fail(); }
    });
  }

  async function execCommand(id, command, options = {}) {
    const s = session(id, 'ready');
    if (typeof command !== 'string' || !command.trim() || command.length > 4096 || /[\x00]/.test(command)) {
      throw new Error('SSH 命令无效');
    }
    if (s.unconfirmedExec > 0) {
      throw new Error('上一条命令尚未确认在远端退出，请在终端核对或重连服务器');
    }
    const { signal = null, timeoutMs = DEFAULT_EXEC_TIMEOUT_MS, maxBytes = DEFAULT_EXEC_MAX_BYTES } = options;
    const cap = Number.isInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, 1024 * 1024) : DEFAULT_EXEC_MAX_BYTES;
    const limitMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 120000) : DEFAULT_EXEC_TIMEOUT_MS;
    const startedAt = Date.now();
    if (signal?.aborted) {
      return { ok: false, command, exitCode: null, signal: null, stdout: '', stderr: '', truncated: false, durationMs: 0, aborted: true, timedOut: false, remoteExitConfirmed: true, error: '操作已停止' };
    }

    return new Promise((resolve) => {
      let settled = false;
      let stream = null;
      let channelClosed = false;
      let markedUnconfirmed = false;
      let execRequestSent = false;
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let exitCode = null;
      let exitSignal = null;
      let timer = null;

      const markUnconfirmed = () => {
        if (markedUnconfirmed || channelClosed || s.phase !== 'ready') return;
        markedUnconfirmed = true;
        s.unconfirmedExec += 1;
      };
      const releaseUnconfirmed = () => {
        if (!markedUnconfirmed) return;
        markedUnconfirmed = false;
        s.unconfirmedExec = Math.max(0, s.unconfirmedExec - 1);
      };

      const appendChunk = (target, chunk, isErr) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const used = isErr ? stderrBytes : stdoutBytes;
        const remain = cap - used;
        if (remain <= 0) { truncated = true; return; }
        if (buf.length > remain) {
          target.push(buf.subarray(0, remain));
          if (isErr) stderrBytes = cap;
          else stdoutBytes = cap;
          truncated = true;
        } else {
          target.push(buf);
          if (isErr) stderrBytes += buf.length;
          else stdoutBytes += buf.length;
        }
      };

      const terminateChannel = ch => {
        if (!ch || ch.destroyed) return;
        try { ch.signal?.('TERM'); } catch {}
        try { ch.signal?.('KILL'); } catch {}
        try { ch.destroy(); } catch {}
      };

      const finishExec = (extra = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        s.execStreams.delete(onCancel);

        const aborted = !!extra.aborted;
        const timedOut = !!extra.timedOut;
        const error = extra.error || '';
        const sessionGone = !!extra.sessionGone || s.phase !== 'ready';
        const remoteExitConfirmed = extra.remoteExitConfirmed !== undefined
          ? !!extra.remoteExitConfirmed
          : (channelClosed || sessionGone);

        if ((aborted || timedOut) && !channelClosed && !sessionGone) {
          if (stream) terminateChannel(stream);
          if (execRequestSent) markUnconfirmed();
        }

        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        resolve({
          ok: !aborted && !timedOut && !error && exitCode === 0,
          command,
          exitCode,
          signal: exitSignal,
          stdout,
          stderr,
          truncated,
          durationMs: Math.max(0, Date.now() - startedAt),
          aborted,
          timedOut,
          remoteExitConfirmed,
          ...(error ? { error } : {}),
        });
      };

      const onAbort = () => finishExec({ aborted: true, error: '操作已停止' });
      const onCancel = () => finishExec({ aborted: true, sessionGone: true, remoteExitConfirmed: true, error: 'SSH 会话已断开' });
      s.execStreams.add(onCancel);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finishExec({ timedOut: true, error: `命令执行超时（>${Math.round(limitMs / 1000)}s）` }), limitMs);

      try {
        execRequestSent = true;
        s.client.exec(command, { pty: false }, (err, ch) => {
          if (err) {
            channelClosed = true;
            releaseUnconfirmed();
            finishExec({ remoteExitConfirmed: true, error: '无法在服务器上启动命令通道' });
            return;
          }
          if (settled) {
            // The local call was aborted before SSH acknowledged the exec channel; try hard to stop it
            // and keep remoteExitConfirmed false until the channel actually closes.
            markUnconfirmed();
            ch.once('close', () => {
              channelClosed = true;
              releaseUnconfirmed();
            });
            terminateChannel(ch);
            return;
          }
          stream = ch;
          ch.on('data', chunk => appendChunk(stdoutChunks, chunk, false));
          ch.stderr.on('data', chunk => appendChunk(stderrChunks, chunk, true));
          ch.on('exit', (code, sig) => {
            exitCode = typeof code === 'number' ? code : null;
            exitSignal = typeof sig === 'string' ? sig : null;
          });
          ch.on('error', () => {
            channelClosed = true;
            releaseUnconfirmed();
            finishExec({ remoteExitConfirmed: true, error: '命令通道异常中断' });
          });
          ch.once('close', (code, sig) => {
            channelClosed = true;
            releaseUnconfirmed();
            if (exitCode === null && typeof code === 'number') exitCode = code;
            if (exitSignal === null && typeof sig === 'string') exitSignal = sig;
            finishExec({ remoteExitConfirmed: true });
          });
        });
      } catch {
        channelClosed = true;
        finishExec({ remoteExitConfirmed: true, error: '无法在服务器上执行命令' });
      }
    });
  }

  return {
    connect,
    async confirm(payload) {
      const s = session(payload?.id, 'waiting');
      if (typeof payload.accept !== 'boolean') throw new Error('SSH 确认参数无效');
      if (!payload.accept) return s.finish();
      clearTimeout(s.timer);
      s.phase = 'saving';
      s.timer = setTimeout(() => s.finish('SSH 登录超时'), 30000);
      try {
        await withKnownHosts(async () => {
          const known = await readKnown();
          if (s.phase !== 'saving') return;
          const current = Object.hasOwn(known, s.endpoint) ? known[s.endpoint] : null;
          if (current !== s.previousFingerprint && current !== s.fingerprint) {
            throw new Error('已知主机记录已变更，请重新连接并确认');
          }
          if (current !== s.fingerprint && storage.write) {
            await storage.write({ ...known, [s.endpoint]: s.fingerprint });
          }
        });
        if (s.phase !== 'saving') return;
        s.phase = 'accepted';
        const verify = s.verify;
        s.verify = null;
        verify(true);
      } catch (err) {
        const message = err?.message === '已知主机记录已变更，请重新连接并确认'
          ? err.message
          : '无法保存或确认已知主机记录，请重新连接';
        s.finish(message);
        throw new Error(message);
      }
    },
    write(payload) {
      const s = session(payload?.id, 'ready');
      if (typeof payload.data !== 'string' || payload.data.length > 1048576) throw new Error('SSH 输入无效或超过单次上限');
      if (!s.stream || s.stream.destroyed || s.stream.writable === false) {
        s.finish('SSH 写入通道已关闭');
        throw new Error('SSH 写入通道已关闭');
      }
      try {
        s.stream.write(payload.data);
      } catch {
        s.finish('SSH 写入失败');
        throw new Error('SSH 写入失败');
      }
    },
    resize(payload) {
      const s = session(payload?.id, 'ready');
      if (!dimension(payload.cols) || !dimension(payload.rows)) throw new Error('SSH 终端尺寸无效');
      try { s.stream.setWindow(payload.rows, payload.cols, 0, 0); } catch { s.finish('SSH 窗口调整失败'); }
    },
    execCommand,
    hasUnconfirmedExec(id) {
      const s = sessions.get(id);
      return !!(s && s.unconfirmedExec > 0);
    },
    getSession(id) {
      const s = sessions.get(id);
      if (!s) return null;
      return { id, ...s.info, phase: s.phase, unconfirmedExec: s.unconfirmedExec > 0 };
    },
    disconnect(id) {
      if (typeof id !== 'string' || !id) throw new Error('SSH 会话标识无效');
      sessions.get(id)?.finish();
    },
    cancel(requestId) {
      if (!requestIdValid(requestId)) throw new Error('SSH 请求标识无效');
      requests.get(requestId)?.finish();
    },
    dispose() { for (const s of [...sessions.values()]) s.finish(); }
  };
}
