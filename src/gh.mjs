import { spawn } from 'node:child_process';

const sleep = (ms, { signal } = {}) => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  const abort = () => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', abort);
    resolve();
  }, ms);
  signal?.addEventListener('abort', abort, { once: true });
});

function toBuffer(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
}

function ghRun(args, { input, timeout = 120000, maxBuffer = 128 * 1024 * 1024, signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let stopped = false;
    let stopReason;
    const stop = (reason) => {
      if (settled || stopped) return;
      stopped = true;
      stopReason = reason;
      clearTimeout(timer);
      child.kill();
    };
    const abort = () => stop(signal.reason);
    const timer = setTimeout(() => stop(Object.assign(new Error(`gh 请求超时（${timeout}ms）`), {
      code: 'GH_TIMEOUT',
    })), timeout);
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    child.stdout.on('data', (d) => {
      if (stopped) return;
      const buf = toBuffer(d);
      outBytes += buf.length;
      if (maxBuffer > 0 && outBytes > maxBuffer) {
        stop(Object.assign(new Error(`gh 输出超过 ${(maxBuffer / (1024 * 1024)).toFixed(0)} MB 上限`), {
          code: 'GH_MAX_BUFFER',
        }));
        return;
      }
      outChunks.push(buf);
    });
    child.stderr.on('data', (d) => {
      if (errBytes >= 65536) return;
      const buf = toBuffer(d);
      errBytes += buf.length;
      errChunks.push(buf);
    });
    child.on('error', (error) => {
      if (settled) return;
      cleanup();
      reject(stopped ? stopReason : error);
    });
    child.on('close', (code) => {
      if (settled) return;
      cleanup();
      if (stopped) reject(stopReason);
      else {
        const out = Buffer.concat(outChunks).toString('utf8');
        const err = Buffer.concat(errChunks).toString('utf8');
        if (code === 0) resolve(out);
        else reject(Object.assign(new Error((err || out || `gh exited ${code}`).slice(0, 400)), { stdout: out }));
      }
    });
    signal?.addEventListener('abort', abort, { once: true });
    child.stdin.end(input || '');
  });
}

// gh 对 HTTP 404 以非零码退出，错误文本带状态码；与 remote.mjs 的 isNotFound 保持同一口径。
// 404 是确定性结果（manifest/文件不存在），退避重试只会白等 2+4+6 秒。
function isNotFound(err) {
  if (err?.name === 'SyntaxError') return false;
  const status = err?.status ?? err?.statusCode ?? err?.response?.status;
  if (status != null) return Number(status) === 404;
  return /\bHTTP(?:\/[\d.]+)?\s+404\b/i.test(String(err?.message || ''));
}

export async function ghJson(path, { method = 'GET', body, retries = 4, timeout = 120000, signal } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    signal?.throwIfAborted();
    try {
      const args = ['api', '-X', method, path, '-H', 'Accept: application/vnd.github+json'];
      if (body !== undefined) args.push('--input', '-');
      const raw = await ghRun(args, {
        input: body === undefined ? '' : JSON.stringify(body),
        timeout, signal,
      });
      signal?.throwIfAborted();
      return raw.trim() ? JSON.parse(raw) : null;
    } catch (err) {
      signal?.throwIfAborted();
      // gh exits nonzero for GraphQL error envelopes, including partial data.
      if (path === 'graphql' && err?.stdout) {
        let response;
        try { response = JSON.parse(err.stdout); } catch {}
        if (Array.isArray(response?.errors) && response.errors.length) return response;
      }
      lastErr = err;
      if (attempt === retries) break;
      if (isNotFound(err)) break;
      await sleep(2000 * attempt, { signal });
    }
  }
  const error = new Error(`gh ${method} ${path} 失败: ${String(lastErr?.message).slice(0, 300)}`);
  if (lastErr?.code) error.code = lastErr.code;
  throw error;
}

export async function ghApi(path, { pages = 1, perPage = 100, retries = 5, timeout = 120000, signal } = {}) {
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${path}${sep}per_page=${perPage}&page=${page}`;
    const data = await ghJson(url, { retries, timeout, signal });
    if (!Array.isArray(data)) return data;
    out.push(...data);
    if (data.length < perPage) break;
  }
  return out;
}
