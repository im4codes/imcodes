import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchVerifiedEdgeArtifactsForPcApp } from '../../scripts/build-pc-app.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWinEdgeFixture() {
  const exeBytes = Buffer.from('mock-win-edge-exe-bytes');
  const exeSha = createHash('sha256').update(exeBytes).digest('hex');
  const manifestJson = JSON.stringify({
    schemaVersion: 1,
    version: '0.1.99',
    artifacts: {
      'node:win:x64:edge': {
        asset: 'node',
        assetFilename: 'imcodes-edge-win-x64.exe',
        sha256: exeSha,
        sizeBytes: exeBytes.byteLength,
      },
    },
  });
  return { exeBytes, exeSha, manifestJson };
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('fetchVerifiedEdgeArtifactsForPcApp timeout handling', () => {
  it('uses 30s manifest timeout and 300s default binary download timeout', async () => {
    vi.useFakeTimers();
    const outDir = makeTempDir('imcodes-edge-timeout-default-');
    const { exeBytes, exeSha, manifestJson } = makeWinEdgeFixture();
    const spy = vi.spyOn(globalThis, 'setTimeout');

    const fetchFn = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('release-artifacts-manifest.json')) {
        return { ok: true, arrayBuffer: async () => Buffer.from(manifestJson) };
      }
      // Resolve after 120s — past the old 30s manifest timeout, well within 300s binary timeout.
      return await new Promise((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason ?? new Error('aborted'));
          return;
        }
        const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
        signal?.addEventListener('abort', onAbort, { once: true });
        setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ ok: true, arrayBuffer: async () => exeBytes });
        }, 120_000);
      });
    }) as unknown as typeof fetch;

    const settled = fetchVerifiedEdgeArtifactsForPcApp({
      channel: 'master',
      platform: 'win32',
      outDir,
      retryDelayMs: 0,
      fetchFn,
    }).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );

    await vi.advanceTimersByTimeAsync(120_000);
    const result = await settled;
    const delays = spy.mock.calls.map((call) => call[1]);
    spy.mockRestore();

    expect(delays).toContain(30_000);
    expect(delays).toContain(300_000);
    expect(result.ok, result.ok ? '' : String(result.error)).toBe(true);
    if (result.ok) {
      expect(result.value.sha256).toBe(exeSha);
    }
  });

  it('separates manifestTimeoutMs and requestTimeoutMs and aborts/retries stalled binary downloads', async () => {
    const outDir = makeTempDir('imcodes-edge-timeout-custom-');
    const { manifestJson } = makeWinEdgeFixture();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    let binaryAttempts = 0;

    const fetchFn = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('release-artifacts-manifest.json')) {
        return { ok: true, arrayBuffer: async () => Buffer.from(manifestJson) };
      }
      binaryAttempts += 1;
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        }, { once: true });
      });
    }) as unknown as typeof fetch;

    try {
      await expect(
        fetchVerifiedEdgeArtifactsForPcApp({
          channel: 'master',
          platform: 'win32',
          outDir,
          retryDelayMs: 0,
          manifestTimeoutMs: 12_345,
          requestTimeoutMs: 25,
          fetchFn,
        }),
      ).rejects.toThrow(
        /Failed to fetch .*imcodes-edge-win-x64\.exe after 3 attempts: Timed out fetching .*imcodes-edge-win-x64\.exe after 25ms/,
      );
    } finally {
      const delays = spy.mock.calls.map((call) => call[1]);
      spy.mockRestore();
      expect(delays).toContain(12_345);
      expect(delays.filter((d) => d === 25).length).toBe(3);
    }
    expect(binaryAttempts).toBe(3);
  });

  it('falls back to safe defaults for requestTimeoutMs: 0 without bypassing integrity checks', async () => {
    const outDir = makeTempDir('imcodes-edge-timeout-zero-');
    const { manifestJson } = makeWinEdgeFixture();
    const badBytes = Buffer.from('corrupt');
    const spy = vi.spyOn(globalThis, 'setTimeout');

    const fetchFn = (async (url: string) => {
      if (url.endsWith('release-artifacts-manifest.json')) {
        return { ok: true, arrayBuffer: async () => Buffer.from(manifestJson) };
      }
      return { ok: true, arrayBuffer: async () => badBytes };
    }) as unknown as typeof fetch;

    try {
      await expect(
        fetchVerifiedEdgeArtifactsForPcApp({
          channel: 'master',
          platform: 'win32',
          outDir,
          retryDelayMs: 0,
          manifestTimeoutMs: 0,
          requestTimeoutMs: 0,
          fetchFn,
        }),
      ).rejects.toThrow(/Size mismatch for imcodes-edge-win-x64\.exe/);
    } finally {
      const delays = spy.mock.calls.map((call) => call[1]);
      spy.mockRestore();
      expect(delays).toContain(30_000);
      expect(delays).toContain(300_000);
    }
  });
});
