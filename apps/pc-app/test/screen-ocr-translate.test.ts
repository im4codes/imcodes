import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createScreenOcrTranslateEngine, type VisionWorkerProcessLike } from '../src/screen-ocr-translate.js';
import { createDefaultPcScreenCaptureConfig, isLoopbackIpAddress } from '../src/shared-pc-screen-capture.js';
import { buildMacosVisionOcrHelper } from '../../../scripts/build-pc-app.mjs';

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('screen OCR and multi-tier on-device/loopback translation engine', () => {
  it('pins localhost DNS lookups strictly to loopback IPs before connecting', async () => {
    expect(isLoopbackIpAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('127.10.20.30')).toBe(true);
    expect(isLoopbackIpAddress('::1')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('0.0.0.0')).toBe(false);
    expect(isLoopbackIpAddress('10.0.0.1')).toBe(false);
    expect(isLoopbackIpAddress('93.184.216.34')).toBe(false);
    expect(isLoopbackIpAddress('::ffff:192.168.1.5')).toBe(false);

    const httpReq = vi.fn(async () => ({ statusCode: 200, body: JSON.stringify({ models: [{ name: 'qwen3:4b' }] }) }));

    // Non-loopback DNS resolution rejected before opening any connection.
    const evilEngine = createScreenOcrTranslateEngine({
      platform: 'linux',
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      httpRequest: httpReq,
    });
    const evilCap = await evilEngine.probeCapabilities({
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://localhost:11434',
    });
    expect(evilCap.translateAvailable).toBe(false);
    expect(httpReq).not.toHaveBeenCalled();

    // Mixed [127.0.0.1, 10.0.0.1] DNS resolution rejected fail-closed.
    const mixedEngine = createScreenOcrTranslateEngine({
      platform: 'linux',
      dnsLookup: async () => [
        { address: '127.0.0.1', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ],
      httpRequest: httpReq,
    });
    const mixedTr = await mixedEngine.translateText('hello', {
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://localhost:11434',
    });
    expect(mixedTr.ok).toBe(false);
    expect(httpReq).not.toHaveBeenCalled();

    // Pure loopback DNS pins exact IP.
    const okEngine = createScreenOcrTranslateEngine({
      platform: 'linux',
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      httpRequest: httpReq,
    });
    const okCap = await okEngine.probeCapabilities({
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://localhost:11434',
    });
    expect(okCap.translateAvailable).toBe(true);
    expect(httpReq).toHaveBeenCalledWith(expect.objectContaining({ ip: '127.0.0.1', hostHeader: 'localhost:11434' }));

    // Dual-stack localhost fallback: ::1 ECONNREFUSED falls back to validated 127.0.0.1 (IPv4-only listener).
    const attemptedIps: string[] = [];
    const fallbackV4Engine = createScreenOcrTranslateEngine({
      platform: 'linux',
      dnsLookup: async () => [
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ],
      httpRequest: async (input) => {
        attemptedIps.push(input.ip);
        if (input.ip === '::1') {
          const e = new Error('connect ECONNREFUSED ::1:11434') as NodeJS.ErrnoException;
          e.code = 'ECONNREFUSED';
          throw e;
        }
        return { statusCode: 200, body: JSON.stringify({ models: [{ name: 'v4-only-model' }] }) };
      },
    });
    const fbV4Cap = await fallbackV4Engine.probeCapabilities({
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://localhost:11434',
    });
    expect(fbV4Cap.translateAvailable).toBe(true);
    expect(fbV4Cap.localLlmModel).toBe('v4-only-model');
    expect(attemptedIps).toEqual(['::1', '127.0.0.1']);

    // Reverse fallback: 127.0.0.1 ECONNREFUSED falls back to validated ::1 (IPv6-only listener).
    const attemptedV6Ips: string[] = [];
    const fallbackV6Engine = createScreenOcrTranslateEngine({
      platform: 'linux',
      dnsLookup: async () => [
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ],
      httpRequest: async (input) => {
        attemptedV6Ips.push(input.ip);
        if (input.ip === '127.0.0.1') {
          const e = new Error('connect ECONNREFUSED 127.0.0.1:11434') as NodeJS.ErrnoException;
          e.code = 'ECONNREFUSED';
          throw e;
        }
        return { statusCode: 200, body: JSON.stringify({ models: [{ name: 'v6-only-model' }] }) };
      },
    });
    const fbV6Cap = await fallbackV6Engine.probeCapabilities({
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://localhost:11434',
    });
    expect(fbV6Cap.translateAvailable).toBe(true);
    expect(fbV6Cap.localLlmModel).toBe('v6-only-model');
    expect(attemptedV6Ips).toEqual(['127.0.0.1', '::1']);

    // Non-pre-connect HTTP 500 must NOT retry on the second loopback address.
    const http500Calls: string[] = [];
    const noRetryEngine = createScreenOcrTranslateEngine({
      platform: 'linux',
      dnsLookup: async () => [
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ],
      httpRequest: async (input) => {
        http500Calls.push(`${input.ip}${input.path}`);
        return { statusCode: 500, body: 'boom' };
      },
    });
    const noRetryTr = await noRetryEngine.translateText('hi', {
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://localhost:11434',
    });
    expect(noRetryTr.ok).toBe(false);
    expect(http500Calls).toEqual(['::1/api/tags', '::1/v1/models']);

    evilEngine.dispose();
    mixedEngine.dispose();
    okEngine.dispose();
    fallbackV4Engine.dispose();
    fallbackV6Engine.dispose();
    noRetryEngine.dispose();
  });

  it('kills and rotates OCR worker on timeout so late responses never leak into successor requests, and blocks respawn after dispose', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-ocr-worker-gen-'));
    const fakeBin = path.join(tmpDir, 'imcodes-vision-ocr');
    writeFileSync(fakeBin, '#!/bin/sh\n');
    const spawned: Array<{ emitter: EventEmitter; stdout: PassThrough; killed: boolean; writes: string[] }> = [];

    const engine = createScreenOcrTranslateEngine({
      platform: 'darwin',
      visionOcrBinPath: fakeBin,
      ocrTimeoutMs: 40,
      fetchImpl: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
      spawnWorker: () => {
        const emitter = new EventEmitter();
        const stdout = new PassThrough();
        const entry = { emitter, stdout, killed: false, writes: [] as string[] };
        spawned.push(entry);
        const proc: VisionWorkerProcessLike = {
          stdin: {
            write: (data: string) => {
              entry.writes.push(data);
              if (spawned.length === 2) {
                setTimeout(() => {
                  stdout.write(`${JSON.stringify({ ok: true, hits: [{ text: 'SECOND', confidence: 1, bbox: [0, 0, 1, 1] }] })}\n`);
                }, 5);
              }
              return true;
            },
          },
          stdout,
          kill: () => {
            entry.killed = true;
            return true;
          },
          on: (ev, cb) => emitter.on(ev, cb),
        };
        return proc;
      },
    });

    try {
      const r1 = await engine.recognizePng(Buffer.from('img1').toString('base64'));
      expect(r1.ok).toBe(false);
      expect(r1.error).toBe('vision_worker_timeout');
      expect(spawned[0]!.killed).toBe(true);

      // Late stale response from dead worker #1 MUST be ignored completely.
      spawned[0]!.stdout.write(`${JSON.stringify({ ok: true, hits: [{ text: 'STALE_FROM_REQ_1', confidence: 1, bbox: [0, 0, 1, 1] }] })}\n`);

      const r2 = await engine.recognizePng(Buffer.from('img2').toString('base64'));
      expect(spawned).toHaveLength(2);
      expect(r2.ok).toBe(true);
      expect(r2.text).toBe('SECOND');

      // After dispose(), no new worker may be spawned.
      engine.dispose();
      const r3 = await engine.recognizePng(Buffer.from('img3').toString('base64'));
      expect(r3.ok).toBe(false);
      expect(spawned).toHaveLength(2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recycles OCR worker after maxWorkerRequests and after workerIdleMs', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-ocr-worker-recycle-'));
    const fakeBin = path.join(tmpDir, 'imcodes-vision-ocr');
    writeFileSync(fakeBin, '#!/bin/sh\n');
    const spawned: Array<{ killed: string[]; stdout: PassThrough }> = [];

    const engine = createScreenOcrTranslateEngine({
      platform: 'darwin',
      visionOcrBinPath: fakeBin,
      maxWorkerRequests: 2,
      workerIdleMs: 35,
      fetchImpl: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
      spawnWorker: () => {
        const emitter = new EventEmitter();
        const stdout = new PassThrough();
        const idx = spawned.length;
        const entry = { killed: [] as string[], stdout };
        spawned.push(entry);
        return {
          stdin: {
            write: () => {
              setTimeout(() => {
                stdout.write(`${JSON.stringify({ ok: true, hits: [{ text: `W${idx}`, confidence: 1, bbox: [0, 0, 1, 1] }] })}\n`);
              }, 2);
              return true;
            },
            end: () => {},
          },
          stdout,
          kill: (sig) => {
            entry.killed.push(String(sig ?? 'SIGTERM'));
            return true;
          },
          on: (ev, cb) => emitter.on(ev, cb),
        };
      },
    });

    try {
      const img = Buffer.from('img').toString('base64');
      const r1 = await engine.recognizePng(img);
      const r2 = await engine.recognizePng(img);
      expect(r1.text).toBe('W0');
      expect(r2.text).toBe('W0');
      // Worker #0 hit maxWorkerRequests=2 and was recycled cleanly.
      expect(spawned[0]!.killed).toEqual(['SIGTERM']);

      const r3 = await engine.recognizePng(img);
      expect(r3.text).toBe('W1');
      expect(spawned).toHaveLength(2);
      expect(spawned[1]!.killed).toEqual([]);

      // Wait past workerIdleMs so idle recycle terminates worker #1.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(spawned[1]!.killed).toEqual(['SIGTERM']);

      const r4 = await engine.recognizePng(img);
      expect(r4.text).toBe('W2');
      expect(spawned).toHaveLength(3);

      engine.dispose();
      expect(spawned[2]!.killed).toEqual(['SIGKILL']);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces loopback-only SSRF protection and blocks oversized LLM bodies', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ models: [{ name: 'qwen2.5:3b' }] }));
    const engine = createScreenOcrTranslateEngine({
      platform: 'linux',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const badCfg = {
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://192.168.1.99:11434',
    };
    const cap = await engine.probeCapabilities(badCfg);
    expect(cap.translateAvailable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const tr = await engine.translateText('hello', badCfg);
    expect(tr).toEqual({ ok: false, targetLang: 'zh-Hans', error: 'non_loopback_llm_endpoint' });
    expect(fetchMock).not.toHaveBeenCalled();

    const hugeFetch = vi.fn(async () => new Response('x'.repeat(300 * 1024), { status: 200 }));
    const hugeEngine = createScreenOcrTranslateEngine({
      platform: 'linux',
      fetchImpl: hugeFetch as unknown as typeof fetch,
    });
    const hugeCap = await hugeEngine.probeCapabilities({
      ...createDefaultPcScreenCaptureConfig(),
      localLlmEndpoint: 'http://127.0.0.1:11434',
    });
    expect(hugeCap.translateAvailable).toBe(false);

    engine.dispose();
    hugeEngine.dispose();
  });

  it('falls back cleanly from macOS worker to loopback Ollama and OpenAI-compatible LM Studio', async () => {
    const ollamaFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/tags')) return makeJsonResponse({ models: [{ name: 'qwen3:4b' }] });
      if (url.endsWith('/api/generate')) return makeJsonResponse({ response: '你好，世界' });
      return new Response('not found', { status: 404 });
    });

    const ollamaEngine = createScreenOcrTranslateEngine({
      platform: 'win32',
      fetchImpl: ollamaFetch as unknown as typeof fetch,
    });
    const cfg = createDefaultPcScreenCaptureConfig();
    const cap = await ollamaEngine.probeCapabilities(cfg);
    expect(cap.ocrAvailable).toBe(true);
    expect(cap.ocrEngine).toBe('windows_winrt');
    expect(cap.translateAvailable).toBe(true);
    expect(cap.translateEngine).toBe('local_llm');
    expect(cap.localLlmModel).toBe('qwen3:4b');

    const res = await ollamaEngine.translateText('Hello world', cfg);
    expect(res).toEqual({ ok: true, translatedText: '你好，世界', targetLang: 'zh-Hans', engine: 'local_llm' });
    ollamaEngine.dispose();

    const lmFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/models')) return makeJsonResponse({ data: [{ id: 'local-translator' }] });
      if (url.endsWith('/v1/chat/completions')) return makeJsonResponse({ choices: [{ message: { content: 'こんにちは' } }] });
      return new Response('not found', { status: 404 });
    });
    const lmEngine = createScreenOcrTranslateEngine({
      platform: 'win32',
      fetchImpl: lmFetch as unknown as typeof fetch,
    });
    const lmRes = await lmEngine.translateText('Hello', {
      ...cfg,
      translateTargetLang: 'ja',
      localLlmEndpoint: 'http://127.0.0.1:1234',
    });
    expect(lmRes).toEqual({ ok: true, translatedText: 'こんにちは', targetLang: 'ja', engine: 'local_llm' });
    lmEngine.dispose();
  });

  it('degrades smoothly when no translation engine is available while keeping Windows OCR functional', async () => {
    const engine = createScreenOcrTranslateEngine({
      platform: 'win32',
      fetchImpl: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
      runWindowsOcr: async () => ({
        ok: true,
        text: 'WinRT text',
        hits: [{ text: 'WinRT text', confidence: 0.9, bbox: [0, 0, 1, 1] }],
        engine: 'windows_winrt',
      }),
    });
    const cfg = createDefaultPcScreenCaptureConfig();
    const cap = await engine.probeCapabilities(cfg);
    expect(cap.ocrAvailable).toBe(true);
    expect(cap.translateAvailable).toBe(false);
    expect(cap.translateEngine).toBeNull();

    const ocr = await engine.recognizePng(Buffer.from('fake-png').toString('base64'));
    expect(ocr.ok).toBe(true);
    expect(ocr.text).toBe('WinRT text');

    const tr = await engine.translateText('Hello', cfg);
    expect(tr).toEqual({ ok: false, targetLang: 'zh-Hans', engine: null, error: 'no_translation_engine' });
    engine.dispose();
  });

  it.skipIf(process.platform !== 'darwin')(
    'builds imcodes-vision-ocr via buildMacosVisionOcrHelper with weak-linked frameworks, passes positive PNG OCR, and preserves backward-compatible protocol',
    async () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-vision-ocr-test-'));
      try {
        const binPath = path.join(tmpDir, 'imcodes-vision-ocr');
        buildMacosVisionOcrHelper({ outPath: binPath, arch: process.arch === 'x64' ? 'x64' : 'arm64' });

        const otoolOut = execFileSync('otool', ['-L', binPath], { encoding: 'utf8' });
        expect(otoolOut).toMatch(/Translation\.framework.*weak/);
        expect(otoolOut).toMatch(/FoundationModels\.framework.*weak/);

        const engine = createScreenOcrTranslateEngine({
          platform: 'darwin',
          visionOcrBinPath: binPath,
          fetchImpl: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
        });

        const cap = await engine.probeCapabilities(createDefaultPcScreenCaptureConfig());
        expect(cap.ocrAvailable).toBe(true);
        expect(cap.ocrEngine).toBe('apple_vision');

        // Generate a real high-contrast PNG with known text using AppKit/CoreGraphics and run positive OCR.
        const pngPath = path.join(tmpDir, 'known-text.png');
        const genSwift = [
          'import AppKit',
          'let w = 640, h = 160',
          'let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!',
          'NSGraphicsContext.saveGraphicsState()',
          'NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)',
          'NSColor.white.setFill()',
          'NSBezierPath.fill(NSRect(x: 0, y: 0, width: w, height: h))',
          'let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 48), .foregroundColor: NSColor.black]',
          '("IMCODES OCR 2026" as NSString).draw(at: NSPoint(x: 40, y: 50), withAttributes: attrs)',
          'NSGraphicsContext.restoreGraphicsState()',
          'let data = rep.representation(using: .png, properties: [:])!',
          `try data.write(to: URL(fileURLWithPath: "${pngPath.replaceAll('"', '\\"')}"))`,
        ].join('\n');
        execFileSync('swift', ['-e', genSwift], { timeout: 60_000 });
        const pngBase64 = readFileSync(pngPath).toString('base64');
        const ocrPos = await engine.recognizePng(pngBase64);
        expect(ocrPos).toMatchObject({ ok: true });
        expect(ocrPos.text).toContain('IMCODES');
        expect(ocrPos.text).toContain('2026');

        // Default OCR action omitted: returns original structured error on invalid bytes (backward compatibility).
        const ocrOut = execFileSync(binPath, [], {
          input: `${JSON.stringify({ imageBase64: Buffer.from('not-a-png').toString('base64') })}\n`,
          encoding: 'utf8',
        });
        expect(JSON.parse(ocrOut.trim())).toEqual({ ok: false, error: 'failed_to_load_image' });

        engine.dispose();
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
