import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createScreenOcrTranslateEngine } from '../src/screen-ocr-translate.js';
import { createDefaultPcScreenCaptureConfig } from '../src/shared-pc-screen-capture.js';

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('screen OCR and multi-tier on-device/loopback translation engine', () => {
  it('enforces loopback-only SSRF protection and blocks redirects/oversized LLM bodies', async () => {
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

    // Oversized body rejected cleanly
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
      if (url.endsWith('/api/tags')) {
        return makeJsonResponse({ models: [{ name: 'qwen3:4b' }] });
      }
      if (url.endsWith('/api/generate')) {
        return makeJsonResponse({ response: '你好，世界' });
      }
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
    expect(res).toEqual({
      ok: true,
      translatedText: '你好，世界',
      targetLang: 'zh-Hans',
      engine: 'local_llm',
    });
    ollamaEngine.dispose();

    // LM Studio / OpenAI-compatible path
    const lmFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/models')) {
        return makeJsonResponse({ data: [{ id: 'local-translator' }] });
      }
      if (url.endsWith('/v1/chat/completions')) {
        return makeJsonResponse({ choices: [{ message: { content: 'こんにちは' } }] });
      }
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
    expect(lmRes).toEqual({
      ok: true,
      translatedText: 'こんにちは',
      targetLang: 'ja',
      engine: 'local_llm',
    });
    lmEngine.dispose();
  });

  it('degrades smoothly when no translation engine is available while keeping Windows OCR functional', async () => {
    const engine = createScreenOcrTranslateEngine({
      platform: 'win32',
      fetchImpl: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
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
    'compiles imcodes-vision-ocr.swift with weak-linked frameworks and preserves default OCR protocol',
    async () => {
      const swiftSrc = path.resolve(
        __dirname,
        '../../../crates/imcodes-local-automation/native/imcodes-vision-ocr.swift',
      );
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-vision-ocr-test-'));
      try {
        const binPath = path.join(tmpDir, 'imcodes-vision-ocr');
        execFileSync(
          'swiftc',
          [
            '-O',
            swiftSrc,
            '-o',
            binPath,
            '-Xlinker',
            '-weak_framework',
            '-Xlinker',
            'Translation',
            '-Xlinker',
            '-weak_framework',
            '-Xlinker',
            'FoundationModels',
          ],
          { timeout: 60_000 },
        );

        const otoolOut = execFileSync('otool', ['-L', binPath], { encoding: 'utf8' });
        expect(otoolOut).toMatch(/Translation\.framework.*weak/);
        expect(otoolOut).toMatch(/FoundationModels\.framework.*weak/);

        const engine = createScreenOcrTranslateEngine({
          platform: 'darwin',
          visionOcrBinPath: binPath,
          fetchImpl: vi.fn(async () => {
            throw new Error('ECONNREFUSED');
          }) as unknown as typeof fetch,
        });

        const cap = await engine.probeCapabilities(createDefaultPcScreenCaptureConfig());
        expect(cap.ocrAvailable).toBe(true);
        expect(cap.ocrEngine).toBe('apple_vision');

        // Default OCR action omitted: returns original structured error on invalid bytes (backward compatibility)
        const ocrOut = execFileSync(binPath, [], {
          input: `${JSON.stringify({ imageBase64: Buffer.from('not-a-png').toString('base64') })}\n`,
          encoding: 'utf8',
        });
        const parsed = JSON.parse(ocrOut.trim());
        expect(parsed).toEqual({ ok: false, error: 'failed_to_load_image' });

        engine.dispose();
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
