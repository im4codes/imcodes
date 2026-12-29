import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT,
  DEFAULT_OLLAMA_LOOPBACK_ENDPOINT,
  PC_SCREEN_CAPTURE_LIMITS,
  validateLoopbackHttpUrl,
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

export interface ScreenOcrTranslateDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string | null;
  visionOcrBinPath?: string | null;
  fetchImpl?: typeof fetch;
  spawnWorker?: (binPath: string) => VisionWorkerProcessLike;
  runWindowsOcr?: (pngBuffer: Buffer, timeoutMs: number) => Promise<PcCaptureOcrResult>;
  ocrTimeoutMs?: number;
  translateTimeoutMs?: number;
}

export interface ScreenOcrTranslateEngine {
  probeCapabilities: (config: PcScreenCaptureConfig) => Promise<PcCaptureTranslateCapabilities>;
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
  return candidates.find((c) => existsSync(c)) ?? null;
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
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: true; json: any } | { ok: false; error: string }> {
  const validated = validateLoopbackHttpUrl(url);
  if (!validated) {
    return { ok: false, error: 'non_loopback_llm_endpoint' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchFn(validated, {
      ...init,
      redirect: 'error',
      signal: ctrl.signal,
    });
    if (res.redirected) {
      return { ok: false, error: 'redirect_blocked' };
    }
    if (!res.ok) {
      return { ok: false, error: `http_${res.status}` };
    }
    const text = await readBoundedText(res, PC_SCREEN_CAPTURE_LIMITS.maxLlmResponseBytes);
    try {
      return { ok: true, json: JSON.parse(text) };
    } catch {
      return { ok: false, error: 'invalid_json_response' };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, error: 'timeout' };
    }
    return { ok: false, error: msg || 'request_failed' };
  } finally {
    clearTimeout(timer);
  }
}

interface ProbeLlmResult {
  endpoint: string;
  kind: 'ollama' | 'openai';
  models: string[];
}

async function probeOneLlmEndpoint(
  fetchFn: typeof fetch,
  endpoint: string,
  timeoutMs: number,
): Promise<ProbeLlmResult | null> {
  const safeBase = validateLoopbackHttpUrl(endpoint);
  if (!safeBase) return null;

  // Try Ollama native `/api/tags`.
  const ollamaRes = await fetchLoopbackJson(fetchFn, `${safeBase}/api/tags`, { method: 'GET' }, timeoutMs);
  if (ollamaRes.ok && Array.isArray(ollamaRes.json?.models)) {
    const models = ollamaRes.json.models
      .map((m: any) => (typeof m?.name === 'string' ? m.name.trim() : ''))
      .filter(Boolean);
    if (models.length > 0) {
      return { endpoint: safeBase, kind: 'ollama', models };
    }
  }

  // Try OpenAI-compatible LM Studio `/v1/models`.
  const openAiRes = await fetchLoopbackJson(fetchFn, `${safeBase}/v1/models`, { method: 'GET' }, timeoutMs);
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
  const fetchFn = deps.fetchImpl ?? fetch;
  const ocrTimeoutMs = deps.ocrTimeoutMs ?? 15_000;
  const translateTimeoutMs = deps.translateTimeoutMs ?? PC_SCREEN_CAPTURE_LIMITS.llmTranslateTimeoutMs;
  const spawnWorkerFn = deps.spawnWorker ?? ((bin: string) => (
    spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as ChildProcess & VisionWorkerProcessLike
  ));
  const winOcrFn = deps.runWindowsOcr ?? defaultWindowsWinRtOcr;

  let worker: VisionWorkerProcessLike | null = null;
  let workerRl: ReadlineInterface | null = null;
  let workerChain: Promise<unknown> = Promise.resolve();
  let pendingQueue: Array<{
    timer: ReturnType<typeof setTimeout>;
    resolve: (value: any) => void;
    reject: (err: Error) => void;
  }> = [];

  const rejectAllWorkerPending = (reason: string): void => {
    const queue = pendingQueue;
    pendingQueue = [];
    for (const item of queue) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
  };

  const stopWorker = (): void => {
    workerRl?.close();
    workerRl = null;
    const active = worker;
    worker = null;
    if (active) {
      try {
        active.stdin?.end?.();
      } catch {
        // ignore
      }
      try {
        active.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    rejectAllWorkerPending('vision_worker_stopped');
  };

  const ensureWorker = (): VisionWorkerProcessLike | null => {
    if (worker) return worker;
    const binPath = resolveScreenCaptureVisionOcrPath({
      explicitPath: deps.visionOcrBinPath,
      env,
      platform,
      resourcesPath: deps.resourcesPath,
    });
    if (!binPath) return null;
    try {
      const proc = spawnWorkerFn(binPath);
      worker = proc;
      if (proc.stdout) {
        workerRl = createInterface({ input: proc.stdout });
        workerRl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          const next = pendingQueue.shift();
          if (!next) return;
          clearTimeout(next.timer);
          try {
            next.resolve(JSON.parse(trimmed));
          } catch {
            next.reject(new Error('invalid_worker_json'));
          }
        });
      }
      proc.on('exit', () => {
        if (worker !== proc) return;
        workerRl?.close();
        workerRl = null;
        worker = null;
        rejectAllWorkerPending('vision_worker_exited');
      });
      proc.on('error', () => {
        if (worker !== proc) return;
        workerRl?.close();
        workerRl = null;
        worker = null;
        rejectAllWorkerPending('vision_worker_error');
      });
      return worker;
    } catch {
      worker = null;
      return null;
    }
  };

  const sendWorkerRequest = <T>(payload: Record<string, unknown>, timeoutMs: number): Promise<T> => {
    const run = () => new Promise<T>((resolve, reject) => {
      const proc = ensureWorker();
      if (!proc?.stdin) {
        reject(new Error('vision_ocr_unavailable'));
        return;
      }
      const timer = setTimeout(() => {
        const idx = pendingQueue.findIndex((p) => p.timer === timer);
        if (idx >= 0) pendingQueue.splice(idx, 1);
        reject(new Error('vision_worker_timeout'));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pendingQueue.push({ timer, resolve, reject });
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        clearTimeout(timer);
        const idx = pendingQueue.findIndex((p) => p.timer === timer);
        if (idx >= 0) pendingQueue.splice(idx, 1);
        reject(new Error('vision_worker_write_failed'));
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
      const hit = await probeOneLlmEndpoint(fetchFn, endpoint, PC_SCREEN_CAPTURE_LIMITS.llmProbeTimeoutMs);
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
        fetchFn,
        `${probe.endpoint}/api/generate`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, prompt, stream: false }),
        },
        translateTimeoutMs,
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
      fetchFn,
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

  const probeCapabilities = async (config: PcScreenCaptureConfig): Promise<PcCaptureTranslateCapabilities> => {
    let ocrAvailable = false;
    let ocrEngine: PcCaptureTranslateCapabilities['ocrEngine'] = 'none';
    const availableEngines: PcCaptureTranslateEngine[] = [];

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
          }>({ action: 'capabilities' }, 5_000);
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

    // Validate explicit user endpoint fail-closed before calling any network engine.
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
    dispose: stopWorker,
  };
}
