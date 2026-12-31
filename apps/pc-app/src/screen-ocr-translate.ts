import { execFile, spawn, type ChildProcess } from 'node:child_process';
import dns from 'node:dns';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { guardChildStdin, safeEndChildStdin, safeWriteChildStdin } from './child-stdin.js';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT,
  DEFAULT_OLLAMA_LOOPBACK_ENDPOINT,
  PC_SCREEN_CAPTURE_LIMITS,
  isLoopbackIpAddress,
  validateLoopbackHttpUrl,
  type PcCaptureCapabilitiesQuery,
  type PcCaptureOcrHit,
  type PcCaptureOcrResult,
  type PcCaptureTranslateCapabilities,
  type PcCaptureTranslateEngine,
  type PcCaptureTranslateResult,
  type PcScreenCaptureConfig,
} from './shared-pc-screen-capture.js';

export interface VisionWorkerProcessLike {
  stdin: { write: (data: string) => boolean | void; end?: () => void } | null;
  stdout: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  on: (event: string, listener: (...args: any[]) => void) => unknown;
}

export interface LoopbackDnsAddress {
  address: string;
  family: number;
}

export type LoopbackDnsLookupFn = (hostname: string) => Promise<LoopbackDnsAddress[]>;

export interface LoopbackHttpRequestInput {
  protocol: 'http:' | 'https:';
  ip: string;
  family: number;
  port: number;
  hostHeader: string;
  servername?: string;
  path: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface LoopbackHttpResponse {
  statusCode: number;
  body: string;
}

export type LoopbackHttpRequestFn = (input: LoopbackHttpRequestInput) => Promise<LoopbackHttpResponse>;

export interface ScreenOcrTranslateDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string | null;
  visionOcrBinPath?: string | null;
  fetchImpl?: typeof fetch;
  dnsLookup?: LoopbackDnsLookupFn;
  httpRequest?: LoopbackHttpRequestFn;
  spawnWorker?: (binPath: string) => VisionWorkerProcessLike;
  runWindowsOcr?: (pngBuffer: Buffer, timeoutMs: number) => Promise<PcCaptureOcrResult>;
  ocrTimeoutMs?: number;
  translateTimeoutMs?: number;
  maxWorkerRequests?: number;
  workerIdleMs?: number;
}

export const DEFAULT_VISION_WORKER_MAX_REQUESTS = 200;
export const DEFAULT_VISION_WORKER_IDLE_MS = 120_000;

export interface ScreenOcrTranslateEngine {
  probeCapabilities: (
    config: PcScreenCaptureConfig,
    query?: PcCaptureCapabilitiesQuery,
  ) => Promise<PcCaptureTranslateCapabilities>;
  recognizePng: (
    pngBase64: string,
    opts?: { roi?: [number, number, number, number]; languages?: string[]; fast?: boolean },
  ) => Promise<PcCaptureOcrResult>;
  translateText: (
    text: string,
    config: PcScreenCaptureConfig,
    opts?: { sourceLang?: string; targetLang?: string; preferredEngine?: PcCaptureTranslateEngine },
  ) => Promise<PcCaptureTranslateResult>;
  dispose: () => void;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export function resolveScreenCaptureVisionOcrPath({
  explicitPath,
  env = process.env,
  platform = process.platform,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? null,
}: {
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resourcesPath?: string | null;
} = {}): string | null {
  if (platform !== 'darwin') return null;
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (env.IMCODES_VISION_OCR_BIN?.trim()) candidates.push(env.IMCODES_VISION_OCR_BIN.trim());
  if (resourcesPath?.trim()) {
    candidates.push(path.join(resourcesPath.trim(), 'imcodes-vision-ocr'));
  }
  // Dev-mode fallback: locate the helper compiled by `buildMacosVisionOcrHelper` in `dist-node-exe/speech-helper-macos/`.
  candidates.push(path.resolve(MODULE_DIR, '..', '..', '..', 'dist-node-exe', 'speech-helper-macos', 'imcodes-vision-ocr'));
  candidates.push(path.resolve(MODULE_DIR, '..', '..', '..', '..', 'dist-node-exe', 'speech-helper-macos', 'imcodes-vision-ocr'));
  return candidates.find((c) => existsSync(c)) ?? null;
}

function defaultDnsLookup(hostname: string): Promise<LoopbackDnsAddress[]> {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function defaultPinnedHttpRequest(input: LoopbackHttpRequestInput): Promise<LoopbackHttpResponse> {
  return new Promise<LoopbackHttpResponse>((resolve, reject) => {
    const client = input.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = client.request({
      host: input.ip,
      port: input.port,
      family: input.family,
      path: input.path,
      method: input.method,
      headers: {
        ...input.headers,
        host: input.hostHeader,
      },
      ...(input.protocol === 'https:'
        ? { servername: input.servername, rejectUnauthorized: true }
        : {}),
      // Pin socket lookup strictly to the already-validated loopback IP.
      lookup: (_host, _opts, cb) => {
        cb(null, input.ip, input.family);
      },
    }, (res) => {
      const statusCode = res.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400) {
        res.resume();
        finish(() => reject(new Error('redirect_blocked')));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > input.maxResponseBytes) {
          req.destroy();
          finish(() => reject(new Error('response_too_large')));
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        finish(() => resolve({ statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      res.on('error', (err) => finish(() => reject(err)));
    });
    const timer = setTimeout(() => {
      req.destroy(new Error('timeout'));
      finish(() => reject(new Error('timeout')));
    }, input.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('error', (err) => finish(() => reject(err)));
    if (input.body) {
      req.write(input.body);
    }
    req.end();
  });
}

interface PinnedLoopbackCandidate {
  protocol: 'http:' | 'https:';
  ip: string;
  family: number;
  port: number;
  hostHeader: string;
  servername?: string;
  path: string;
}

const PRE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EADDRNOTAVAIL',
  'EAFNOSUPPORT',
  'EPROTONOSUPPORT',
]);

function isPreConnectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && PRE_CONNECT_ERROR_CODES.has(code)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EADDRNOTAVAIL|EAFNOSUPPORT)\b/u.test(msg);
}

async function resolvePinnedLoopbackTargets(
  rawUrl: string,
  dnsLookup: LoopbackDnsLookupFn,
): Promise<{ ok: true; targets: PinnedLoopbackCandidate[] } | { ok: false; error: string }> {
  const validated = validateLoopbackHttpUrl(rawUrl);
  if (!validated) {
    return { ok: false, error: 'non_loopback_llm_endpoint' };
  }
  const parsed = new URL(validated);
  const protocol = parsed.protocol === 'https:' ? 'https:' : 'http:';
  const port = parsed.port ? Number(parsed.port) : (protocol === 'https:' ? 443 : 80);
  const hostHeader = parsed.host;
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  const reqPath = `${parsed.pathname || '/'}${parsed.search}`;

  if (isLoopbackIpAddress(rawHost)) {
    return {
      ok: true,
      targets: [{
        protocol,
        ip: rawHost,
        family: rawHost.includes(':') ? 6 : 4,
        port,
        hostHeader,
        servername: rawHost,
        path: reqPath,
      }],
    };
  }

  let resolved: LoopbackDnsAddress[];
  try {
    resolved = await dnsLookup(rawHost);
  } catch {
    return { ok: false, error: 'loopback_dns_failed' };
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    return { ok: false, error: 'loopback_dns_empty' };
  }
  // Every single returned address MUST be strictly loopback to prevent split/dual-stack SSRF.
  for (const addr of resolved) {
    if (!addr || typeof addr.address !== 'string' || !isLoopbackIpAddress(addr.address)) {
      return { ok: false, error: 'non_loopback_resolved_address' };
    }
  }
  const seen = new Set<string>();
  const targets: PinnedLoopbackCandidate[] = [];
  for (const addr of resolved) {
    if (seen.has(addr.address)) continue;
    seen.add(addr.address);
    targets.push({
      protocol,
      ip: addr.address,
      family: addr.family === 6 || addr.address.includes(':') ? 6 : 4,
      port,
      hostHeader,
      servername: rawHost,
      path: reqPath,
    });
  }
  return { ok: true, targets };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('response_too_large');
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

async function fetchLoopbackJson(
  url: string,
  init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string },
  timeoutMs: number,
  transport: {
    fetchImpl?: typeof fetch;
    dnsLookup: LoopbackDnsLookupFn;
    httpRequest: LoopbackHttpRequestFn;
  },
): Promise<{ ok: true; json: any } | { ok: false; error: string }> {
  const resolved = await resolvePinnedLoopbackTargets(url, transport.dnsLookup);
  if (!resolved.ok) {
    return resolved;
  }

  // When a caller explicitly injects fetchImpl (legacy unit mocks) without custom httpRequest,
  // still enforce the DNS loopback pin BEFORE calling fetchImpl.
  if (transport.fetchImpl) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await transport.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        redirect: 'error',
        signal: ctrl.signal,
      });
      if (res.redirected) return { ok: false, error: 'redirect_blocked' };
      if (!res.ok) return { ok: false, error: `http_${res.status}` };
      const text = await readBoundedText(res, PC_SCREEN_CAPTURE_LIMITS.maxLlmResponseBytes);
      try {
        return { ok: true, json: JSON.parse(text) };
      } catch {
        return { ok: false, error: 'invalid_json_response' };
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return { ok: false, error: 'timeout' };
      return { ok: false, error: err instanceof Error ? err.message : 'request_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  const deadline = Date.now() + timeoutMs;
  let lastError = 'request_failed';
  for (let i = 0; i < resolved.targets.length; i += 1) {
    const target = resolved.targets[i]!;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { ok: false, error: 'timeout' };
    }
    try {
      const res = await transport.httpRequest({
        protocol: target.protocol,
        ip: target.ip,
        family: target.family,
        port: target.port,
        hostHeader: target.hostHeader,
        servername: target.servername,
        path: target.path,
        method: init.method,
        headers: init.headers ?? {},
        body: init.body,
        timeoutMs: remainingMs,
        maxResponseBytes: PC_SCREEN_CAPTURE_LIMITS.maxLlmResponseBytes,
      });
      // Never retry once an HTTP response has been received.
      if (res.statusCode >= 300 && res.statusCode < 400) {
        return { ok: false, error: 'redirect_blocked' };
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return { ok: false, error: `http_${res.statusCode}` };
      }
      try {
        return { ok: true, json: JSON.parse(res.body) };
      } catch {
        return { ok: false, error: 'invalid_json_response' };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'request_failed';
      // Fall back to the next validated loopback family ONLY on pre-connect errors.
      if (!isPreConnectError(err) || i === resolved.targets.length - 1) {
        return { ok: false, error: lastError };
      }
    }
  }
  return { ok: false, error: lastError };
}

interface ProbeLlmResult {
  endpoint: string;
  kind: 'ollama' | 'openai';
  models: string[];
}

async function probeOneLlmEndpoint(
  endpoint: string,
  timeoutMs: number,
  transport: { fetchImpl?: typeof fetch; dnsLookup: LoopbackDnsLookupFn; httpRequest: LoopbackHttpRequestFn },
): Promise<ProbeLlmResult | null> {
  const safeBase = validateLoopbackHttpUrl(endpoint);
  if (!safeBase) return null;

  const ollamaRes = await fetchLoopbackJson(`${safeBase}/api/tags`, { method: 'GET' }, timeoutMs, transport);
  if (ollamaRes.ok && Array.isArray(ollamaRes.json?.models)) {
    const models = ollamaRes.json.models
      .map((m: any) => (typeof m?.name === 'string' ? m.name.trim() : ''))
      .filter(Boolean);
    if (models.length > 0) {
      return { endpoint: safeBase, kind: 'ollama', models };
    }
  }

  const openAiRes = await fetchLoopbackJson(`${safeBase}/v1/models`, { method: 'GET' }, timeoutMs, transport);
  if (openAiRes.ok && Array.isArray(openAiRes.json?.data)) {
    const models = openAiRes.json.data
      .map((m: any) => (typeof m?.id === 'string' ? m.id.trim() : ''))
      .filter(Boolean);
    if (models.length > 0) {
      return { endpoint: safeBase, kind: 'openai', models };
    }
  }

  return null;
}

async function defaultWindowsWinRtOcr(pngBuffer: Buffer, timeoutMs: number): Promise<PcCaptureOcrResult> {
  const tmpDir = path.join(os.tmpdir(), 'imcodes-screen-ocr');
  mkdirSync(tmpDir, { recursive: true });
  const tmpPath = path.join(tmpDir, `ocr-${randomUUID()}.png`);
  try {
    writeFileSync(tmpPath, pngBuffer, { mode: 0o600 });
    const escapedPath = tmpPath.replaceAll("'", "''");
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
      `$path = '${escapedPath}'`,
      '$fileOp = [Windows.Storage.StorageFile]::GetFileFromPathAsync($path)',
      "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
      '$file = $asTask.MakeGenericMethod([Windows.Storage.StorageFile]).Invoke($null, @($fileOp)).GetAwaiter().GetResult()',
      '$stream = $asTask.MakeGenericMethod([Windows.Storage.Streams.IRandomAccessStream]).Invoke($null, @($file.OpenAsync([Windows.Storage.FileAccessMode]::Read))).GetAwaiter().GetResult()',
      '$decoder = $asTask.MakeGenericMethod([Windows.Graphics.Imaging.BitmapDecoder]).Invoke($null, @([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream))).GetAwaiter().GetResult()',
      '$bitmap = $asTask.MakeGenericMethod([Windows.Graphics.Imaging.SoftwareBitmap]).Invoke($null, @($decoder.GetSoftwareBitmapAsync())).GetAwaiter().GetResult()',
      '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
      "if (-not $engine) { throw 'windows_ocr_no_language_pack' }",
      '$result = $asTask.MakeGenericMethod([Windows.Media.Ocr.OcrResult]).Invoke($null, @($engine.RecognizeAsync($bitmap))).GetAwaiter().GetResult()',
      '$w = [double]$bitmap.PixelWidth; $h = [double]$bitmap.PixelHeight',
      '$hits = @()',
      'foreach ($line in $result.Lines) {',
      '  if ($line.Words.Count -eq 0) { continue }',
      '  $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity; $maxX = 0.0; $maxY = 0.0',
      '  foreach ($word in $line.Words) {',
      '    $r = $word.BoundingRect',
      '    if ($r.X -lt $minX) { $minX = $r.X }',
      '    if ($r.Y -lt $minY) { $minY = $r.Y }',
      '    if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }',
      '    if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }',
      '  }',
      '  $hits += [PSCustomObject]@{ text = $line.Text; confidence = 0.9; bbox = @([float]($minX / $w), [float]($minY / $h), [float](($maxX - $minX) / $w), [float](($maxY - $minY) / $h)) }',
      '}',
      '@{ ok = $true; width = [int]$w; height = [int]$h; hits = $hits } | ConvertTo-Json -Compress -Depth 4',
    ].join('\n');

    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, out, stderr) => {
          if (err) {
            reject(new Error(String(stderr || err.message || 'windows_ocr_failed').trim()));
          } else {
            resolve(String(out ?? '').trim());
          }
        },
      );
    });
    if (!stdout) {
      return { ok: true, text: '', hits: [], engine: 'windows_winrt' };
    }
    const parsed = JSON.parse(stdout) as { ok?: boolean; width?: number; height?: number; hits?: PcCaptureOcrHit[] };
    const hits = Array.isArray(parsed.hits) ? parsed.hits : [];
    const text = hits.map((h) => h.text).join('\n').trim();
    return {
      ok: true,
      text,
      hits,
      engine: 'windows_winrt',
      width: typeof parsed.width === 'number' ? parsed.width : undefined,
      height: typeof parsed.height === 'number' ? parsed.height : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      text: '',
      hits: [],
      engine: 'windows_winrt',
      error: err instanceof Error ? err.message : 'windows_ocr_failed',
    };
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

export function createScreenOcrTranslateEngine(deps: ScreenOcrTranslateDeps = {}): ScreenOcrTranslateEngine {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const transport = {
    fetchImpl: deps.fetchImpl,
    dnsLookup: deps.dnsLookup ?? defaultDnsLookup,
    httpRequest: deps.httpRequest ?? defaultPinnedHttpRequest,
  };
  const ocrTimeoutMs = deps.ocrTimeoutMs ?? 30_000;
  const translateTimeoutMs = deps.translateTimeoutMs ?? PC_SCREEN_CAPTURE_LIMITS.llmTranslateTimeoutMs;
  const maxWorkerRequests = deps.maxWorkerRequests ?? DEFAULT_VISION_WORKER_MAX_REQUESTS;
  const workerIdleMs = deps.workerIdleMs ?? DEFAULT_VISION_WORKER_IDLE_MS;
  const spawnWorkerFn = deps.spawnWorker ?? ((bin: string) => (
    spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as ChildProcess & VisionWorkerProcessLike
  ));
  const winOcrFn = deps.runWindowsOcr ?? defaultWindowsWinRtOcr;

  let disposed = false;
  let workerGeneration = 0;
  let worker: VisionWorkerProcessLike | null = null;
  let workerRl: ReadlineInterface | null = null;
  let workerRequestCount = 0;
  let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let workerChain: Promise<unknown> = Promise.resolve();
  let pendingQueue: Array<{
    generation: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (value: any) => void;
    reject: (err: Error) => void;
  }> = [];

  const clearWorkerIdleTimer = (): void => {
    if (workerIdleTimer !== null) {
      clearTimeout(workerIdleTimer);
      workerIdleTimer = null;
    }
  };

  const scheduleWorkerIdleRecycle = (): void => {
    clearWorkerIdleTimer();
    if (disposed || !worker || workerIdleMs <= 0 || pendingQueue.length > 0) return;
    workerIdleTimer = setTimeout(() => {
      workerIdleTimer = null;
      if (disposed || !worker || pendingQueue.length > 0) return;
      resetWorker('vision_worker_idle_recycle', false);
    }, workerIdleMs);
    if (typeof workerIdleTimer.unref === 'function') workerIdleTimer.unref();
  };

  const rejectGenerationPending = (gen: number, reason: string): void => {
    const keep: typeof pendingQueue = [];
    for (const item of pendingQueue) {
      if (item.generation === gen) {
        clearTimeout(item.timer);
        item.reject(new Error(reason));
      } else {
        keep.push(item);
      }
    }
    pendingQueue = keep;
  };

  const resetWorker = (reason: string, forceKill = false): void => {
    clearWorkerIdleTimer();
    const deadGen = workerGeneration;
    workerGeneration += 1;
    workerRequestCount = 0;
    workerRl?.close();
    workerRl = null;
    const active = worker;
    worker = null;
    if (active) {
      safeEndChildStdin(active.stdin);
      try {
        active.kill(forceKill ? 'SIGKILL' : 'SIGTERM');
      } catch {
        // ignore
      }
    }
    rejectGenerationPending(deadGen, reason);
  };

  const ensureWorker = (): { proc: VisionWorkerProcessLike; generation: number } | null => {
    if (disposed) return null;
    if (worker && workerRequestCount >= maxWorkerRequests && !pendingQueue.some((p) => p.generation === workerGeneration)) {
      resetWorker('vision_worker_request_limit', false);
    }
    if (worker) {
      clearWorkerIdleTimer();
      return { proc: worker, generation: workerGeneration };
    }
    const binPath = resolveScreenCaptureVisionOcrPath({
      explicitPath: deps.visionOcrBinPath,
      env,
      platform,
      resourcesPath: deps.resourcesPath,
    });
    if (!binPath) return null;
    try {
      const gen = ++workerGeneration;
      workerRequestCount = 0;
      clearWorkerIdleTimer();
      const proc = spawnWorkerFn(binPath);
      guardChildStdin(proc.stdin);
      worker = proc;
      if (proc.stdout) {
        const rl = createInterface({ input: proc.stdout });
        workerRl = rl;
        rl.on('line', (line) => {
          // Ignore any stale output from a timed-out, poisoned, or replaced worker generation.
          if (gen !== workerGeneration || worker !== proc) return;
          const trimmed = line.trim();
          if (!trimmed) return;
          const idx = pendingQueue.findIndex((p) => p.generation === gen);
          if (idx < 0) return;
          const next = pendingQueue.splice(idx, 1)[0]!;
          clearTimeout(next.timer);
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            next.reject(new Error('invalid_worker_json'));
            // Protocol desync: poison and recycle the worker so subsequent lines cannot misalign.
            resetWorker('vision_worker_protocol_error', true);
            return;
          }
          workerRequestCount += 1;
          next.resolve(parsed);
          const hasRemainingForGen = pendingQueue.some((p) => p.generation === gen);
          if (!hasRemainingForGen) {
            if (workerRequestCount >= maxWorkerRequests) {
              resetWorker('vision_worker_request_limit', false);
            } else {
              scheduleWorkerIdleRecycle();
            }
          }
        });
      }
      proc.on('exit', () => {
        if (gen !== workerGeneration || worker !== proc) return;
        resetWorker('vision_worker_exited');
      });
      proc.on('error', () => {
        if (gen !== workerGeneration || worker !== proc) return;
        resetWorker('vision_worker_error', true);
      });
      return { proc, generation: gen };
    } catch {
      worker = null;
      return null;
    }
  };

  const sendWorkerRequest = <T>(payload: Record<string, unknown>, timeoutMs: number): Promise<T> => {
    const run = () => new Promise<T>((resolve, reject) => {
      if (disposed) {
        reject(new Error('vision_worker_stopped'));
        return;
      }
      const handle = ensureWorker();
      const stdin = handle?.proc?.stdin;
      if (!handle || !stdin) {
        reject(new Error('vision_ocr_unavailable'));
        return;
      }
      const { proc, generation } = handle;
      const timer = setTimeout(() => {
        if (generation !== workerGeneration || worker !== proc) {
          reject(new Error('vision_worker_timeout'));
          return;
        }
        // Kill and invalidate the generation on timeout so a late reply can NEVER resolve a successor request.
        resetWorker('vision_worker_timeout', true);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pendingQueue.push({ generation, timer, resolve, reject });
      if (!safeWriteChildStdin(stdin, `${JSON.stringify(payload)}\n`)) {
        resetWorker('vision_worker_write_failed', true);
      }
    });
    const next = workerChain.then(run, run);
    workerChain = next.catch(() => {});
    return next;
  };

  const probeLocalLlm = async (config: PcScreenCaptureConfig): Promise<ProbeLlmResult | null> => {
    const candidates: string[] = [];
    if (config.localLlmEndpoint.trim()) {
      const safe = validateLoopbackHttpUrl(config.localLlmEndpoint);
      if (!safe) return null;
      candidates.push(safe);
    } else {
      candidates.push(DEFAULT_OLLAMA_LOOPBACK_ENDPOINT, DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT);
    }
    for (const endpoint of candidates) {
      const hit = await probeOneLlmEndpoint(endpoint, PC_SCREEN_CAPTURE_LIMITS.llmProbeTimeoutMs, transport);
      if (hit) return hit;
    }
    return null;
  };

  const translateViaLocalLlm = async (
    text: string,
    targetLang: string,
    config: PcScreenCaptureConfig,
    probe: ProbeLlmResult,
  ): Promise<PcCaptureTranslateResult> => {
    const model = config.localLlmModel.trim() && probe.models.includes(config.localLlmModel.trim())
      ? config.localLlmModel.trim()
      : probe.models[0]!;
    const prompt = `Translate the following text into ${targetLang}. Output ONLY the translated text without quotes, notes, or explanations:\n\n${text}`;
    if (probe.kind === 'ollama') {
      const res = await fetchLoopbackJson(
        `${probe.endpoint}/api/generate`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, prompt, stream: false }),
        },
        translateTimeoutMs,
        transport,
      );
      if (!res.ok) {
        return { ok: false, targetLang, engine: 'local_llm', error: res.error };
      }
      const translatedText = typeof res.json?.response === 'string' ? res.json.response.trim() : '';
      if (!translatedText) {
        return { ok: false, targetLang, engine: 'local_llm', error: 'empty_translation' };
      }
      return { ok: true, translatedText, targetLang, engine: 'local_llm' };
    }
    const res = await fetchLoopbackJson(
      `${probe.endpoint}/v1/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: 'You are a precise translator. Output only the translated text.' },
            { role: 'user', content: prompt },
          ],
          temperature: 0.1,
        }),
      },
      translateTimeoutMs,
      transport,
    );
    if (!res.ok) {
      return { ok: false, targetLang, engine: 'local_llm', error: res.error };
    }
    const content = res.json?.choices?.[0]?.message?.content;
    const translatedText = typeof content === 'string' ? content.trim() : '';
    if (!translatedText) {
      return { ok: false, targetLang, engine: 'local_llm', error: 'empty_translation' };
    }
    return { ok: true, translatedText, targetLang, engine: 'local_llm' };
  };

  const probeCapabilities = async (
    config: PcScreenCaptureConfig,
    query?: PcCaptureCapabilitiesQuery,
  ): Promise<PcCaptureTranslateCapabilities> => {
    let ocrAvailable = false;
    let ocrEngine: PcCaptureTranslateCapabilities['ocrEngine'] = 'none';
    const availableEngines: PcCaptureTranslateEngine[] = [];
    const targetLang = (query?.targetLang || config.translateTargetLang || 'zh-Hans').trim();

    if (platform === 'darwin') {
      const binPath = resolveScreenCaptureVisionOcrPath({
        explicitPath: deps.visionOcrBinPath,
        env,
        platform,
        resourcesPath: deps.resourcesPath,
      });
      if (binPath) {
        ocrAvailable = true;
        ocrEngine = 'apple_vision';
        try {
          const cap = await sendWorkerRequest<{
            ok?: boolean;
            ocrAvailable?: boolean;
            availableEngines?: string[];
          }>({
            action: 'capabilities',
            targetLang,
            ...(query?.sourceLang ? { sourceLang: query.sourceLang } : {}),
            ...(query?.sourceText ? { sourceText: query.sourceText } : {}),
          }, 5_000);
          if (Array.isArray(cap?.availableEngines)) {
            for (const eng of cap.availableEngines) {
              if (
                (eng === 'apple_translation' || eng === 'apple_foundation_models')
                && !availableEngines.includes(eng)
              ) {
                availableEngines.push(eng);
              }
            }
          }
        } catch {
          // Older vision-ocr binary without capabilities action: OCR still works.
        }
      }
    } else if (platform === 'win32') {
      ocrAvailable = true;
      ocrEngine = 'windows_winrt';
    }

    const llmProbe = await probeLocalLlm(config);
    if (llmProbe) {
      availableEngines.push('local_llm');
    }

    return {
      ocrAvailable,
      ocrEngine,
      translateAvailable: availableEngines.length > 0,
      translateEngine: availableEngines[0] ?? null,
      availableEngines,
      localLlmEndpoint: llmProbe?.endpoint ?? null,
      localLlmModel: llmProbe
        ? (config.localLlmModel.trim() && llmProbe.models.includes(config.localLlmModel.trim())
            ? config.localLlmModel.trim()
            : llmProbe.models[0] ?? null)
        : null,
      localLlmModels: llmProbe?.models ?? [],
      error: null,
    };
  };

  const recognizePng: ScreenOcrTranslateEngine['recognizePng'] = async (pngBase64, opts = {}) => {
    const cleanBase64 = pngBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/u, '').trim();
    if (!cleanBase64) {
      return { ok: false, text: '', hits: [], engine: 'none', error: 'empty_image' };
    }
    const buf = Buffer.from(cleanBase64, 'base64');
    if (buf.byteLength === 0 || buf.byteLength > PC_SCREEN_CAPTURE_LIMITS.maxImageBytes) {
      return { ok: false, text: '', hits: [], engine: 'none', error: 'invalid_image_size' };
    }
    if (platform === 'darwin') {
      try {
        const res = await sendWorkerRequest<{
          ok?: boolean;
          hits?: PcCaptureOcrHit[];
          width?: number;
          height?: number;
          error?: string;
        }>({
          action: 'ocr',
          imageBase64: cleanBase64,
          ...(opts.roi ? { roi: opts.roi } : {}),
          ...(opts.languages ? { languages: opts.languages } : {}),
          fast: opts.fast ?? false,
        }, ocrTimeoutMs);
        if (!res?.ok) {
          return {
            ok: false,
            text: '',
            hits: [],
            engine: 'apple_vision',
            error: res?.error ?? 'vision_ocr_failed',
          };
        }
        const hits = Array.isArray(res.hits) ? res.hits : [];
        return {
          ok: true,
          text: hits.map((h) => h.text).join('\n').trim(),
          hits,
          engine: 'apple_vision',
          width: res.width,
          height: res.height,
        };
      } catch (err) {
        return {
          ok: false,
          text: '',
          hits: [],
          engine: 'apple_vision',
          error: err instanceof Error ? err.message : 'vision_ocr_failed',
        };
      }
    }
    if (platform === 'win32') {
      return winOcrFn(buf, ocrTimeoutMs);
    }
    return { ok: false, text: '', hits: [], engine: 'none', error: 'ocr_unsupported_platform' };
  };

  const translateText: ScreenOcrTranslateEngine['translateText'] = async (text, config, opts = {}) => {
    const trimmed = text.trim();
    const targetLang = (opts.targetLang || config.translateTargetLang || 'zh-Hans').trim();
    if (!trimmed) {
      return { ok: false, targetLang, error: 'empty_text' };
    }
    if (Buffer.byteLength(trimmed, 'utf8') > PC_SCREEN_CAPTURE_LIMITS.maxTextBytes) {
      return { ok: false, targetLang, error: 'text_too_large' };
    }

    if (config.localLlmEndpoint.trim() && !validateLoopbackHttpUrl(config.localLlmEndpoint)) {
      return { ok: false, targetLang, error: 'non_loopback_llm_endpoint' };
    }

    if (platform === 'darwin' && opts.preferredEngine !== 'local_llm') {
      try {
        const nativeRes = await sendWorkerRequest<{
          ok?: boolean;
          translatedText?: string;
          sourceLang?: string;
          targetLang?: string;
          engine?: PcCaptureTranslateEngine;
          error?: string;
        }>({
          action: 'translate',
          text: trimmed,
          targetLang,
          ...(opts.sourceLang ? { sourceLang: opts.sourceLang } : {}),
          ...(opts.preferredEngine ? { preferredEngine: opts.preferredEngine } : {}),
        }, translateTimeoutMs);
        if (nativeRes?.ok && nativeRes.translatedText) {
          return {
            ok: true,
            translatedText: nativeRes.translatedText,
            sourceLang: nativeRes.sourceLang ?? null,
            targetLang: nativeRes.targetLang || targetLang,
            engine: nativeRes.engine ?? 'apple_translation',
          };
        }
      } catch {
        // Fall through to local loopback LLM fallback.
      }
    }

    const llmProbe = await probeLocalLlm(config);
    if (llmProbe) {
      return translateViaLocalLlm(trimmed, targetLang, config, llmProbe);
    }

    return { ok: false, targetLang, engine: null, error: 'no_translation_engine' };
  };

  return {
    probeCapabilities,
    recognizePng,
    translateText,
    dispose: () => {
      disposed = true;
      resetWorker('vision_worker_stopped', true);
    },
  };
}
