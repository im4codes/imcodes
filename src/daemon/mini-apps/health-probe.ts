/**
 * Bounded loopback HTTP health and schema probes for Mini-Apps.
 * Uses `node:http` directly so proxy env vars never hijack 127.0.0.1 traffic.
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
}

function requestLoopbackJson(
  port: number,
  path: string,
  opts: MiniAppProbeOptions = {},
): Promise<MiniAppHealthResult> {
  const host = opts.host ?? MINI_APPS_LOOPBACK_HOST;
  const timeoutMs = opts.timeoutMs ?? MINI_APPS_LIMITS.HEALTH_PROBE_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MINI_APPS_LIMITS.HEALTH_PROBE_MAX_BYTES;
  const startedAt = Date.now();

  return new Promise<MiniAppHealthResult>((resolve) => {
    let settled = false;
    const finish = (result: MiniAppHealthResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        host,
        port,
        path,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        const statusCode = res.statusCode ?? null;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncated = false;

        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            truncated = true;
            res.destroy();
            finish({
              ok: false,
              statusCode,
              latencyMs: Date.now() - startedAt,
              body: null,
              error: `Response exceeded ${maxBytes} bytes`,
            });
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (truncated) return;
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
            latencyMs: Date.now() - startedAt,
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

    req.on('timeout', () => {
      req.destroy(new Error(`Probe timed out after ${timeoutMs}ms`));
    });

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
