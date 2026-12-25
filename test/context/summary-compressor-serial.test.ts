import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CompressionInput } from '../../src/context/summary-compressor.js';

/**
 * Regression: `compressWithSdk` MUST run one-at-a-time across the whole
 * daemon. The shared Codex sub-session used by the compression path only
 * accepts one `send` in flight at a time; concurrent callers used to race
 * the session, triggering `Codex SDK session is already busy` retries and
 * — with ~40 materialization targets firing on the 10 s cadence — self-
 * reinforcing stream-delta callback storms that pinned the main-thread
 * event loop at ~85 % CPU and made user message dispatch noticeably
 * laggy. This test pins the serialization contract so we can't regress
 * back into parallel compression.
 */

// Hoisted mock handle — the module under test imports the SDK lazily via
// `await import('@anthropic-ai/claude-agent-sdk')`, so the mock has to be
// in place before ANY compressWithSdk call resolves its dynamic import.
const queryMock = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => queryMock(...args),
}));

/**
 * Fabricate the minimal CompressionInput `compressWithSdk` needs to take
 * the claude-code-sdk path (which goes through `sendViaSdkQuery` → the
 * mocked `query()`).
 */
function makeInput(marker: string): CompressionInput {
  return {
    events: [
      // One event is enough to clear the "empty events" fast-path.
      { type: 'assistant.text', content: marker, createdAt: Date.now() } as unknown as CompressionInput['events'][number],
    ],
    modelConfig: {
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'test-model',
    } as unknown as CompressionInput['modelConfig'],
  };
}

/**
 * Fake `query()` that tracks how many invocations are running at once.
 * Each call stays "in flight" for `heldMs` before yielding its assistant
 * chunk — long enough for parallel callers to overlap if the gate is
 * missing. Returns an async iterable matching the Claude Agent SDK shape.
 */
function makeQueryMock(opts: {
  heldMs: number;
  state: { inFlight: number; peakInFlight: number; order: string[] };
}) {
  return vi.fn().mockImplementation(async function* (arg: { prompt: string }) {
    opts.state.inFlight += 1;
    opts.state.peakInFlight = Math.max(opts.state.peakInFlight, opts.state.inFlight);
    opts.state.order.push(`start:${arg.prompt.slice(-20)}`);
    try {
      await new Promise((r) => setTimeout(r, opts.heldMs));
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'SUMMARY' }],
        },
      };
    } finally {
      opts.state.inFlight -= 1;
      opts.state.order.push(`end:${arg.prompt.slice(-20)}`);
    }
  });
}

describe('summary-compressor — concurrent compressWithSdk calls serialize', () => {
  const originalCompressionTimeout = process.env.IMCODES_COMPRESSION_TIMEOUT_MS;

  beforeEach(async () => {
    queryMock.mockReset();
    if (originalCompressionTimeout === undefined) delete process.env.IMCODES_COMPRESSION_TIMEOUT_MS;
    else process.env.IMCODES_COMPRESSION_TIMEOUT_MS = originalCompressionTimeout;
    const { resetActiveCompressionRunsForTests, resumeAcceptingCompression } = await import('../../src/context/summary-compressor.js');
    resetActiveCompressionRunsForTests();
    resumeAcceptingCompression();
  }, 30_000);

  afterEach(async () => {
    if (originalCompressionTimeout === undefined) delete process.env.IMCODES_COMPRESSION_TIMEOUT_MS;
    else process.env.IMCODES_COMPRESSION_TIMEOUT_MS = originalCompressionTimeout;
    const { resetActiveCompressionRunsForTests } = await import('../../src/context/summary-compressor.js');
    resetActiveCompressionRunsForTests();
  });

  it('defaults to 240s globally and allows extending via IMCODES_COMPRESSION_TIMEOUT_MS up to 10m', async () => {
    const { getCompressionTimeoutMs } = await import('../../src/context/summary-compressor.js');

    delete process.env.IMCODES_COMPRESSION_TIMEOUT_MS;
    expect(getCompressionTimeoutMs()).toBe(240_000);

    process.env.IMCODES_COMPRESSION_TIMEOUT_MS = '   ';
    expect(getCompressionTimeoutMs()).toBe(240_000);

    process.env.IMCODES_COMPRESSION_TIMEOUT_MS = '360000';
    expect(getCompressionTimeoutMs()).toBe(360_000);

    process.env.IMCODES_COMPRESSION_TIMEOUT_MS = '120000';
    expect(getCompressionTimeoutMs()).toBe(120_000);

    process.env.IMCODES_COMPRESSION_TIMEOUT_MS = '1000';
    expect(getCompressionTimeoutMs()).toBe(5_000);

    process.env.IMCODES_COMPRESSION_TIMEOUT_MS = '999999999';
    expect(getCompressionTimeoutMs()).toBe(10 * 60_000);

    process.env.IMCODES_COMPRESSION_TIMEOUT_MS = 'not-a-number';
    expect(getCompressionTimeoutMs()).toBe(240_000);

    process.env.IMCODES_COMPRESSION_TIMEOUT_MS = '123.45';
    expect(getCompressionTimeoutMs()).toBe(240_000);
  });

  it('never runs two SDK query() calls concurrently, even with 3 callers firing at the same tick', async () => {
    const state = { inFlight: 0, peakInFlight: 0, order: [] as string[] };
    queryMock.mockImplementation(makeQueryMock({ heldMs: 30, state }));

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');

    // Three simultaneous callers. Without the serialization gate their
    // `await import(...)` resolve in parallel and `query()` fires 3
    // times back-to-back (peakInFlight === 3). With the gate, the second
    // waits for the first to release the lane before starting.
    const results = await Promise.all([
      compressWithSdk(makeInput('A')),
      compressWithSdk(makeInput('B')),
      compressWithSdk(makeInput('C')),
    ]);

    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.summary).toBe('## Done\nSUMMARY');
      expect(r.fromSdk).toBe(true);
    }

    expect(queryMock).toHaveBeenCalledTimes(3);
    // THE CONTRACT. Regressing to parallel compression would bump this.
    expect(state.peakInFlight).toBe(1);

    // Start/end must alternate strictly — no "start:X" while the prior
    // call hasn't emitted its "end:" event.
    let active = 0;
    for (const ev of state.order) {
      if (ev.startsWith('start:')) {
        active += 1;
        expect(active).toBeLessThanOrEqual(1);
      } else {
        active -= 1;
      }
    }
  });

  it('tracks session-bound active compression runs for stale-turn watchdogs and clears them on completion', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    queryMock.mockImplementation(async function* () {
      await released;
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'SUMMARY' }],
        },
      };
    });

    const {
      compressWithSdk,
      getActiveCompressionRuns,
      getStaleSessionCompressionRun,
      resolveSessionCompressionWatchRuns,
    } = await import('../../src/context/summary-compressor.js');

    const runPromise = compressWithSdk({
      ...makeInput('watchdog'),
      watchdogSessionName: 'deck_test_brain',
      watchdogTrigger: 'test-trigger',
      watchdogEventCount: 7,
    });

    for (let i = 0; i < 20 && getActiveCompressionRuns().length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const [run] = getActiveCompressionRuns();
    expect(run).toEqual(expect.objectContaining({
      sessionName: 'deck_test_brain',
      trigger: 'test-trigger',
      eventCount: 7,
      mode: 'auto',
    }));
    expect(run).toBeDefined();
    expect(getStaleSessionCompressionRun('deck_test_brain', run!.startedAt + 239_999, 240_000)).toBeNull();
    expect(getStaleSessionCompressionRun('deck_test_brain', run!.startedAt + 240_001, 240_000)).toEqual(expect.objectContaining({
      runId: run?.runId,
      sessionName: 'deck_test_brain',
    }));

    release();
    await runPromise;
    expect(getActiveCompressionRuns()).toEqual([]);
    expect(getStaleSessionCompressionRun('deck_test_brain', run!.startedAt + 240_001, 240_000)).toBeNull();
    resolveSessionCompressionWatchRuns('deck_test_brain');
    expect(getStaleSessionCompressionRun('deck_test_brain', run!.startedAt + 240_001, 240_000)).toBeNull();
  });

  it('releases the lane even when the current call throws, so the queue does not stall', async () => {
    const state = { inFlight: 0, peakInFlight: 0, order: [] as string[] };
    let callIndex = 0;
    queryMock.mockImplementation(async function* (arg: { prompt: string }) {
      const me = ++callIndex;
      state.inFlight += 1;
      state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
      state.order.push(`start:${me}`);
      try {
        await new Promise((r) => setTimeout(r, 10));
        if (me === 1) {
          // First caller blows up mid-stream. The gate MUST still let
          // the queued calls behind it run.
          throw new Error('simulated SDK explosion');
        }
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } };
      } finally {
        state.inFlight -= 1;
        state.order.push(`end:${me}`);
      }
    });

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');

    const results = await Promise.all([
      compressWithSdk(makeInput('x')),
      compressWithSdk(makeInput('y')),
    ]);

    // The contract this test pins: even when the first caller's
    // underlying SDK stream threw, the lane released so the second
    // caller ran — the queue did NOT stall. Both calls returned (sdk
    // retry or local fallback, either is acceptable), and at no point
    // did two SDK query() invocations overlap.
    expect(results).toHaveLength(2);
    expect(state.peakInFlight).toBe(1);
    // Second caller actually entered the SDK path (i.e. didn't get
    // stuck waiting forever on a broken queue).
    expect(state.order.some((e) => e.startsWith('start:'))).toBe(true);
    expect(state.order.filter((e) => e.startsWith('end:'))).toHaveLength(
      state.order.filter((e) => e.startsWith('start:')).length,
    );
  });


  it('passes a resolved Claude path into direct SDK compression on Windows', async () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origPathExt = process.env.PATHEXT;
    const origAppData = process.env.APPDATA;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-compressor-claude-path-'));
    const npmDir = path.join(tmpDir, 'npm');
    const scriptDir = path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, 'claude.js'), '#!/usr/bin/env node\n');
    fs.writeFileSync(
      path.join(npmDir, 'claude.cmd'),
      '@ECHO off\r\n' +
      'CALL :find_dp0\r\n' +
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.js" %*\r\n',
    );

    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = '';
    process.env.APPDATA = tmpDir;
    process.env.PATHEXT = '.com;.exe;.bat;.cmd';

    queryMock.mockImplementation(async function* (arg: { options?: Record<string, unknown> }) {
      expect(arg.options?.abortController).toBeInstanceOf(AbortController);
      expect(String(arg.options?.pathToClaudeCodeExecutable ?? '').replace(/\\/g, '/'))
        .toContain('node_modules/@anthropic-ai/claude-code/bin/claude.js');
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'SUMMARY' }],
        },
      };
    });

    try {
      const { compressWithSdk } = await import('../../src/context/summary-compressor.js');
      const result = await compressWithSdk(makeInput('windows-path'));
      expect(result.summary).toBe('## Done\nSUMMARY');
      expect(result.fromSdk).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
      if (origAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = origAppData;
      if (origPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = origPathExt;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects new compression work after admission is closed without entering the queue', async () => {
    const {
      compressWithSdk,
      getCompressionQueueState,
      stopAcceptingCompression,
      CompressionAdmissionClosedError,
    } = await import('../../src/context/summary-compressor.js');
    stopAcceptingCompression('shutdown');

    await expect(compressWithSdk(makeInput('closed'))).rejects.toBeInstanceOf(CompressionAdmissionClosedError);
    expect(queryMock).not.toHaveBeenCalled();
    expect(getCompressionQueueState()).toMatchObject({ activeCount: 0, queued: 0, idle: true });
  });

  it('awaitCompressionIdle reports the fresh queue state instead of a stale chain tail', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let firstStarted!: () => void;
    let secondStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
    const secondStartedPromise = new Promise<void>((resolve) => { secondStarted = resolve; });
    let call = 0;
    queryMock.mockImplementation(async function* () {
      call += 1;
      const current = call;
      if (current === 1) {
        firstStarted();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      } else {
        secondStarted();
        await new Promise<void>((resolve) => { releaseSecond = resolve; });
      }
      yield { type: 'assistant', message: { content: [{ type: 'text', text: `SUMMARY ${current}` }] } };
    });

    const { awaitCompressionIdle, compressWithSdk } = await import('../../src/context/summary-compressor.js');
    const first = compressWithSdk(makeInput('first'));
    await firstStartedPromise;
    const wait = awaitCompressionIdle(100);
    const second = compressWithSdk(makeInput('second'));
    releaseFirst();
    await secondStartedPromise;

    await expect(wait).resolves.toMatchObject({
      idle: false,
      state: expect.objectContaining({ idle: false }),
    });

    releaseSecond();
    await Promise.all([first, second]);
    await expect(awaitCompressionIdle(100)).resolves.toMatchObject({
      idle: true,
      state: expect.objectContaining({ idle: true }),
    });
  }, 15_000);
});
