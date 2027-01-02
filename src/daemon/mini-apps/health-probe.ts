/**
 * Bounded loopback HTTP health and schema probes for Mini-Apps.
 * Uses `node:http` directly so proxy env vars never hijack 127.0.0.1 traffic,
 * enforces a hard wall-clock deadline (not just idle socket timeout),
 * supports AbortSignal cancellation, and never throws synchronously.
 */
import http from 'node:http';
import {
  MINI_APPS_LIMITS,
  MINI_APPS_LOOPBACK_HOST,
  type MiniAppHealthResult,
} from '../../../shared/mini-apps.js';

export interface MiniAppProbeOptions {
  host?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

function requestLoopbackJson(
  port: number,
  path: string,
  opts: MiniAppProbeOptions = {},
): Promise<MiniAppHealthResult> {
  const host = opts.host ?? MINI_APPS_LOOPBACK_HOST;
  const timeoutMs = Math.max(1, opts.timeoutMs ?? MINI_APPS_LIMITS.HEALTH_PROBE_TIMEOUT_MS);
  const maxBytes = opts.maxBytes ?? MINI_APPS_LIMITS.HEALTH_PROBE_MAX_BYTES;
  const startedAt = Date.now();

  if (host !== MINI_APPS_LOOPBACK_HOST) {
    return Promise.resolve({
      ok: false,
      statusCode: null,
      latencyMs: 0,
      body: null,
      error: `Refusing non-loopback probe host: ${host}`,
    });
  }
  if (opts.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      statusCode: null,
      latencyMs: 0,
      body: null,
      error: 'Probe aborted',
    });
  }

  return new Promise<MiniAppHealthResult>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (result: MiniAppHealthResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const abortRequest = (reason: string) => {
      try { activeRes?.destroy(); } catch { /* ignore */ }
      try { req?.destroy(new Error(reason)); } catch { /* ignore */ }
      finish({
        ok: false,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        body: null,
        error: reason,
      });
    };

    const onAbort = () => abortRequest('Probe aborted');

    deadlineTimer = setTimeout(() => {
      abortRequest(`Probe deadline exceeded after ${timeoutMs}ms`);
    }, timeoutMs);
    deadlineTimer.unref?.();

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      req = http.request(
        {
          host: MINI_APPS_LOOPBACK_HOST,
          port,
          path,
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        (res) => {
          activeRes = res;
          const statusCode = res.statusCode ?? null;
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            if (Date.now() - startedAt > timeoutMs) {
              abortRequest(`Probe deadline exceeded after ${timeoutMs}ms`);
              return;
            }
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              abortRequest(`Response exceeded ${maxBytes} bytes`);
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            if (settled) return;
            const elapsed = Date.now() - startedAt;
            if (elapsed > timeoutMs) {
              finish({
                ok: false,
                statusCode,
                latencyMs: elapsed,
                body: null,
                error: `Probe deadline exceeded after ${timeoutMs}ms`,
              });
              return;
            }
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = text;
            if (text.trim()) {
              try { body = JSON.parse(text); } catch { body = text; }
            } else {
              body = null;
            }
            const ok = statusCode !== null && statusCode >= 200 && statusCode < 300;
            finish({
              ok,
              statusCode,
              latencyMs: elapsed,
              body,
              ...(ok ? {} : { error: `HTTP ${statusCode ?? 'unknown'}` }),
            });
          });

          res.on('error', (err) => {
            finish({
              ok: false,
              statusCode,
              latencyMs: Date.now() - startedAt,
              body: null,
              error: err.message,
            });
          });
        },
      );

      req.on('error', (err) => {
        finish({
          ok: false,
          statusCode: null,
          latencyMs: Date.now() - startedAt,
          body: null,
          error: err.message,
        });
      });

      req.end();
    } catch (err) {
      finish({
        ok: false,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        body: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export function probeMiniAppHealth(
  port: number,
  healthPath: string = MINI_APPS_LIMITS.DEFAULT_HEALTH_PATH,
  opts?: MiniAppProbeOptions,
): Promise<MiniAppHealthResult> {
  return requestLoopbackJson(port, healthPath, opts);
}

export function fetchMiniAppSchema(
  port: number,
  schemaPath: string = MINI_APPS_LIMITS.DEFAULT_SCHEMA_PATH,
  opts?: MiniAppProbeOptions,
): Promise<MiniAppHealthResult> {
  return requestLoopbackJson(port, schemaPath, opts);
}
