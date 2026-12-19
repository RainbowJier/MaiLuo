import http from 'node:http';

/**
 * MaiLuo Daemon 客户端（纯 Node 内置 http，零外部依赖）。
 * 支持 Windows Named Pipe (`\\.\pipe\...`)、POSIX Unix Socket 以及本机 TCP (`http://127.0.0.1:<port>`)。
 */

const WINDOWS_PIPE_RE = /^\\\\[.?]\\pipe\\/i;

export function parseEndpoint(endpoint) {
  if (!endpoint) {
    throw new Error('createDaemonClient requires an endpoint');
  }
  if (typeof endpoint === 'object') {
    if (typeof endpoint.socketPath === 'string' && endpoint.socketPath) {
      return { socketPath: endpoint.socketPath, basePath: '' };
    }
    return {
      hostname: String(endpoint.host || endpoint.hostname || '127.0.0.1'),
      port: Number(endpoint.port),
      basePath: '',
    };
  }

  const str = String(endpoint).trim();
  if (WINDOWS_PIPE_RE.test(str)) {
    return { socketPath: str, basePath: '' };
  }
  if (str.startsWith('unix://')) {
    return { socketPath: str.slice('unix://'.length), basePath: '' };
  }
  if (str.startsWith('http://') || str.startsWith('tcp://')) {
    const normalized = str.startsWith('tcp://') ? `http://${str.slice(6)}` : str;
    const u = new URL(normalized);
    return {
      hostname: u.hostname || '127.0.0.1',
      port: u.port ? Number(u.port) : 80,
      basePath: u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '',
    };
  }
  return { socketPath: str, basePath: '' };
}

function makeHttpError(statusCode, body, fallbackMessage) {
  const msg = (body && typeof body === 'object' && typeof body.error === 'string')
    ? body.error
    : (fallbackMessage || `HTTP ${statusCode}`);
  const err = new Error(msg);
  err.statusCode = statusCode;
  err.body = body;
  return err;
}

function makeAbortError(reason) {
  const msg = reason instanceof Error
    ? reason.message
    : (typeof reason === 'string' && reason ? reason : 'Request aborted');
  const err = new Error(msg || 'Request aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  if (reason !== undefined) err.cause = reason;
  return err;
}

/**
 * 创建 Daemon 客户端实例。
 */
export function createDaemonClient({ endpoint, token = null, headers: defaultHeaders = {} } = {}) {
  const target = parseEndpoint(endpoint);
  let rpcSeq = 0;

  function buildRequestOptions(method, reqPath, extraHeaders = {}) {
    const headers = {
      ...defaultHeaders,
      ...extraHeaders,
    };
    const hasTokenHeader = Object.keys(headers).some(k => k.toLowerCase() === 'x-mailuo-token');
    if (token && !hasTokenHeader) {
      headers['x-mailuo-token'] = String(token);
    }
    const opts = {
      method,
      path: `${target.basePath}${reqPath}`,
      headers,
      agent: false,
    };
    if (target.socketPath) {
      opts.socketPath = target.socketPath;
    } else {
      opts.hostname = target.hostname;
      opts.port = target.port;
    }
    return opts;
  }

  function requestJson(method, reqPath, bodyObj = null, extraHeaders = {}, opts = {}) {
    const rawTimeout = opts?.timeoutMs;
    const timeoutMs = (rawTimeout !== null && rawTimeout !== undefined && rawTimeout !== '' && Number.isFinite(Number(rawTimeout)))
      ? Number(rawTimeout)
      : null;
    const signal = opts?.signal instanceof AbortSignal ? opts.signal : null;

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(makeAbortError(signal.reason));
        return;
      }

      let settled = false;

      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const hasBody = bodyObj !== null && bodyObj !== undefined;
      const bodyStr = hasBody ? JSON.stringify(bodyObj) : null;
      const headers = { ...extraHeaders };
      if (hasBody) {
        headers['content-type'] = 'application/json; charset=utf-8';
        headers['content-length'] = Buffer.byteLength(bodyStr);
      }

      const buildOpts = buildRequestOptions(method, reqPath, headers);
      const req = http.request(buildOpts, (res) => {
        const chunks = [];
        res.on('data', chunk => {
          if (!settled) chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          if (text) {
            try { parsed = JSON.parse(text); } catch { parsed = text; }
          }
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            settleReject(makeHttpError(status, parsed, `HTTP ${status}`));
            return;
          }
          settleResolve(parsed);
        });
        res.on('error', (err) => {
          if (signal?.aborted) {
            settleReject(makeAbortError(signal.reason));
            return;
          }
          settleReject(err);
        });
      });
      req.on('error', (err) => {
        if (signal?.aborted) {
          settleReject(makeAbortError(signal.reason));
          return;
        }
        settleReject(err);
      });

      let wallTimer = null;
      const clearWallTimer = () => {
        if (wallTimer) {
          clearTimeout(wallTimer);
          wallTimer = null;
        }
      };

      const onAbort = () => {
        const err = makeAbortError(signal?.reason);
        settleReject(err);
        try { req.destroy(err); } catch { /* ignore */ }
      };

      function cleanup() {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        clearWallTimer();
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (timeoutMs !== null && timeoutMs > 0) {
        const onTimeout = () => {
          const err = new Error(`Request timed out after ${timeoutMs}ms`);
          err.code = 'ETIMEDOUT';
          err.name = 'TimeoutError';
          settleReject(err);
          try { req.destroy(err); } catch { /* ignore */ }
        };
        req.setTimeout(timeoutMs, onTimeout);
        wallTimer = setTimeout(() => {
          if (settled) return;
          onTimeout();
        }, timeoutMs);
        wallTimer.unref?.();
      }

      if (hasBody && !settled) req.write(bodyStr);
      if (!settled) req.end();
    });
  }

  async function health(opts = {}) {
    return requestJson('GET', '/health', null, {}, opts);
  }

  async function call(method, params = {}, opts = {}) {
    if (!method || typeof method !== 'string') {
      throw new Error('RPC method must be a non-empty string');
    }
    rpcSeq += 1;
    const res = await requestJson('POST', '/rpc', {
      jsonrpc: '2.0',
      id: rpcSeq,
      method,
      params,
    }, {}, opts);
    if (res && typeof res === 'object' && res.error) {
      const err = new Error(res.error.message || `RPC error ${res.error.code}`);
      err.code = res.error.code;
      if (res.error.data !== undefined) err.data = res.error.data;
      throw err;
    }
    return res?.result;
  }

  /**
   * 订阅指定 runId 的 SSE 事件流，支持 sinceSeq 断点续传与 AbortSignal 取消。
   * 当服务端发送终止事件并关闭流时，Promise 以 { events, lastSeq, aborted } resolve。
   */
  function subscribeRunEvents(runId, {
    sinceSeq = 0,
    onEvent = null,
    collectEvents = !onEvent,
    signal = null,
    useQueryToken = false,
  } = {}) {
    if (!runId) {
      return Promise.reject(new Error('subscribeRunEvents requires runId'));
    }
    const floor = Math.max(0, Number(sinceSeq) || 0);
    if (signal?.aborted) {
      return Promise.resolve({ events: [], lastSeq: floor, aborted: true });
    }

    const shouldCollect = Boolean(collectEvents);

    return new Promise((resolve, reject) => {
      const events = [];
      let lastSeq = floor;
      let settled = false;
      let req = null;

      const finishResolve = (aborted = false) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({ events, lastSeq, aborted });
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      };

      const onAbort = () => {
        if (settled) return;
        finishResolve(true);
        try { req?.destroy(); } catch { /* ignore */ }
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const qs = new URLSearchParams({ sinceSeq: String(floor) });
      const extraHeaders = { accept: 'text/event-stream' };
      if (useQueryToken && token) {
        qs.set('token', String(token));
      }

      const reqPath = `/runs/${encodeURIComponent(String(runId))}/events?${qs.toString()}`;
      const opts = buildRequestOptions('GET', reqPath, extraHeaders);
      if (useQueryToken && token) {
        for (const k of Object.keys(opts.headers)) {
          if (k.toLowerCase() === 'x-mailuo-token') {
            delete opts.headers[k];
          }
        }
      }

      let buffer = '';
      let eventType = '';
      let eventId = '';
      let dataLines = [];

      const flushFrame = () => {
        if (dataLines.length === 0) {
          eventType = '';
          eventId = '';
          return;
        }
        const rawData = dataLines.join('\n');
        dataLines = [];
        let parsed;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          parsed = {
            runId: String(runId),
            seq: eventId ? Number(eventId) : undefined,
            type: eventType || 'message',
            payload: rawData,
          };
        }
        if (parsed && typeof parsed === 'object') {
          if (!parsed.type && eventType) parsed.type = eventType;
          if (parsed.seq === undefined && eventId) {
            const n = Number(eventId);
            if (Number.isFinite(n)) parsed.seq = n;
          }
          if (Number.isFinite(Number(parsed.seq))) {
            lastSeq = Math.max(lastSeq, Number(parsed.seq));
          }
        }
        eventType = '';
        eventId = '';
        if (shouldCollect) {
          events.push(parsed);
        }
        try {
          onEvent?.(parsed);
        } catch (err) {
          finishReject(err);
          try { req?.destroy(); } catch { /* ignore */ }
        }
      };

      const processLine = (line) => {
        if (line === '') {
          flushFrame();
          return;
        }
        if (line.startsWith(':')) return; // SSE comment / keepalive
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);

        if (field === 'event') eventType = value;
        else if (field === 'id') eventId = value;
        else if (field === 'data') dataLines.push(value);
      };

      req = http.request(opts, (res) => {
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          const errChunks = [];
          res.on('data', c => errChunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(errChunks).toString('utf8');
            let parsed = text;
            try { parsed = JSON.parse(text); } catch { /* keep text */ }
            finishReject(makeHttpError(status, parsed, `SSE HTTP ${status}`));
          });
          res.on('error', finishReject);
          return;
        }

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (settled) return;
          buffer += chunk;
          let idx = buffer.indexOf('\n');
          while (idx !== -1) {
            let line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            processLine(line);
            if (settled) return;
            idx = buffer.indexOf('\n');
          }
        });
        res.on('end', () => {
          if (settled) return;
          if (buffer.length > 0) {
            const tail = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
            buffer = '';
            processLine(tail);
          }
          flushFrame();
          finishResolve(false);
        });
        res.on('error', (err) => {
          if (signal?.aborted) {
            finishResolve(true);
            return;
          }
          finishReject(err);
        });
      });

      req.on('error', (err) => {
        if (signal?.aborted) {
          finishResolve(true);
          return;
        }
        finishReject(err);
      });
      req.end();
    });
  }

  return {
    endpoint,
    health,
    call,
    subscribeRunEvents,
  };
}
