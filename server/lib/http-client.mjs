/**
 * Zero-dependency resilient HTTP/HTTPS client compatible with Node.js 16+.
 * Features:
 * - Reusable keep-alive agents for lower latency and fewer TLS handshakes
 * - Strict per-request timeout that destroys stalled sockets
 * - Exponential backoff with jitter for transient network / 429 / 5xx errors
 * - Safe write semantics: non-idempotent mutations are not blindly retried on
 *   post-send timeouts to prevent duplicate side effects
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { redactSecrets } from './redact.mjs';

const TRANSIENT_NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ESOCKETTIMEDOUT',
  'ERR_SOCKET_CLOSED',
]);

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export class HttpTimeoutError extends Error {
  constructor(method, url, timeoutMs) {
    super(`Request timed out after ${timeoutMs}ms: ${method} ${url}`);
    this.name = 'HttpTimeoutError';
    this.code = 'REQUEST_TIMEOUT';
    this.timeoutMs = timeoutMs;
  }
}

export class ResilientHttpClient {
  /**
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxRetries]
   * @param {number} [options.baseDelayMs]
   * @param {number} [options.maxDelayMs]
   */
  constructor(options = {}) {
    this.timeoutMs = options.timeoutMs || Number(process.env.GITHUB_PILOT_TIMEOUT_MS) || 25000;
    this.maxRetries =
      typeof options.maxRetries === 'number' ? options.maxRetries : 3;
    this.baseDelayMs =
      typeof options.baseDelayMs === 'number' ? options.baseDelayMs : 400;
    this.maxDelayMs =
      typeof options.maxDelayMs === 'number' ? options.maxDelayMs : 8000;

    this.httpAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 15000,
      maxSockets: 12,
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: 15000,
      maxSockets: 12,
    });
  }

  /**
   * Destroy underlying keep-alive sockets (used on shutdown and tests).
   */
  close() {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  /**
   * Compute retry delay, respecting Retry-After or X-RateLimit-Reset when short.
   * @param {number} attempt
   * @param {Record<string, string | string[] | undefined>} [headers]
   * @returns {number}
   */
  _computeDelay(attempt, headers) {
    if (headers) {
      const retryAfter = headers['retry-after'];
      if (retryAfter) {
        const secs = Number(Array.isArray(retryAfter) ? retryAfter[0] : retryAfter);
        if (!Number.isNaN(secs) && secs >= 0) {
          return Math.min(secs * 1000, this.maxDelayMs);
        }
      }
    }
    const exp = this.baseDelayMs * Math.pow(2, attempt);
    const jitter = Math.floor(Math.random() * Math.min(250, Math.max(10, exp * 0.25)));
    return Math.min(exp + jitter, this.maxDelayMs);
  }

  /**
   * Single HTTP attempt without retry.
   * @param {object} opts
   * @returns {Promise<{ status: number, headers: Record<string, any>, rawText: string, data: any }>}
   */
  _singleRequest(opts) {
    const { method, url, headers = {}, body, timeoutMs } = opts;
    const parsedUrl = new URL(url);
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const agent = isHttps ? this.httpsAgent : this.httpAgent;

    let bodyBuffer = null;
    const finalHeaders = { ...headers };
    if (body !== undefined && body !== null) {
      if (typeof body === 'string') {
        bodyBuffer = Buffer.from(body, 'utf8');
      } else if (Buffer.isBuffer(body)) {
        bodyBuffer = body;
      } else {
        bodyBuffer = Buffer.from(JSON.stringify(body), 'utf8');
        if (!Object.keys(finalHeaders).some((k) => k.toLowerCase() === 'content-type')) {
          finalHeaders['Content-Type'] = 'application/json; charset=utf-8';
        }
      }
      finalHeaders['Content-Length'] = String(bodyBuffer.length);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        fn(value);
      };

      const req = transport.request(
        {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method,
          headers: finalHeaders,
          agent,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('error', (err) => done(reject, err));
          res.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            let data = null;
            if (rawText.length > 0) {
              const contentType = String(res.headers['content-type'] || '');
              if (contentType.includes('json') || rawText.trim().startsWith('{') || rawText.trim().startsWith('[')) {
                try {
                  data = JSON.parse(rawText);
                } catch {
                  data = rawText;
                }
              } else {
                data = rawText;
              }
            }
            done(resolve, {
              status: res.statusCode || 0,
              headers: res.headers || {},
              rawText,
              data,
            });
          });
        }
      );

      const effectiveTimeout = timeoutMs || this.timeoutMs;
      const hardTimer = setTimeout(() => {
        req.destroy(new HttpTimeoutError(method, `${parsedUrl.origin}${parsedUrl.pathname}`, effectiveTimeout));
      }, effectiveTimeout);

      req.setTimeout(effectiveTimeout, () => {
        req.destroy(new HttpTimeoutError(method, `${parsedUrl.origin}${parsedUrl.pathname}`, effectiveTimeout));
      });

      req.on('error', (err) => {
        if (err instanceof HttpTimeoutError) {
          done(reject, err);
          return;
        }
        const wrapped = new Error(redactSecrets(err.message || 'Network request failed'));
        wrapped.code = err.code;
        done(reject, wrapped);
      });

      if (bodyBuffer) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  }

  /**
   * Perform an HTTP request with retry and timeout guarantees.
   * @param {object} opts
   * @param {string} opts.method
   * @param {string} opts.url
   * @param {Record<string, string>} [opts.headers]
   * @param {any} [opts.body]
   * @param {number} [opts.timeoutMs]
   * @param {boolean} [opts.idempotent] Whether retrying on timeout/5xx is safe
   * @param {number} [opts.maxRetries]
   */
  async request(opts) {
    const method = (opts.method || 'GET').toUpperCase();
    const isNaturallyIdempotent =
      method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || method === 'PUT';
    const canRetry =
      typeof opts.idempotent === 'boolean' ? opts.idempotent : isNaturallyIdempotent;
    const retries =
      typeof opts.maxRetries === 'number'
        ? opts.maxRetries
        : canRetry
          ? this.maxRetries
          : 1; // Non-idempotent mutations still retry once on explicit 429/502/503/504, never on timeout!

    const startedAt = Date.now();
    let lastError = null;
    let attempt = 0;

    while (attempt <= retries) {
      try {
        const res = await this._singleRequest(opts);
        const shouldRetryStatus = RETRYABLE_STATUSES.has(res.status);
        // Never retry 500 on non-idempotent POST/PATCH/DELETE (might have partially executed)
        const allowStatusRetry =
          shouldRetryStatus && (canRetry || res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504);

        if (allowStatusRetry && attempt < retries) {
          const delay = this._computeDelay(attempt, res.headers);
          await sleep(delay);
          attempt += 1;
          continue;
        }

        return {
          ...res,
          attempts: attempt + 1,
          durationMs: Date.now() - startedAt,
        };
      } catch (err) {
        lastError = err;
        const isTimeout = err instanceof HttpTimeoutError || err.code === 'REQUEST_TIMEOUT';
        const isTransientNet = Boolean(err.code && TRANSIENT_NET_CODES.has(err.code));
        const shouldRetryErr = canRetry && (isTimeout || isTransientNet);

        if (shouldRetryErr && attempt < retries) {
          const delay = this._computeDelay(attempt);
          await sleep(delay);
          attempt += 1;
          continue;
        }
        throw err;
      }
    }

    throw lastError || new Error('Request failed unexpectedly');
  }
}

/**
 * Promise sleep helper.
 * @param {number} ms
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
