import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PcAppSpeechModelManifest, PcAppSpeechVariant } from '../src/speech-models.js';
import {
  createPcAppVoiceController,
  PC_APP_VOICE_CHANNELS,
  type PcAppIpcInvokeEventLike,
  type PcAppIpcMainLike,
} from '../src/voice-ipc.js';

function createFakeChildProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = {
    write: vi.fn(),
    end: vi.fn(),
  };
  proc.kill = vi.fn(() => {
    queueMicrotask(() => proc.emit('exit', 0));
    return true;
  });
  return proc;
}

describe('voice-ipc fallbackReason logging and sanitization', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-voice-fallback-log-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function setup(opts: { mlx?: boolean } = {}) {
    const weights = Buffer.from('mlx-fallback-log-weights');
    const sha = createHash('sha256').update(weights).digest('hex');
    const manifests: Record<PcAppSpeechVariant, PcAppSpeechModelManifest> = {
      '0.6b': {
        choice: 'qwen3-0.6b',
        variant: '0.6b',
        repoId: 'aufklarer/test-fallback-0.6b',
        revision: 'rev06',
        files: [{ filename: 'config.json', expectedSize: weights.length, expectedSha256: sha }],
      },
      '1.7b': {
        choice: 'qwen3-1.7b',
        variant: '1.7b',
        repoId: 'aufklarer/test-fallback-1.7b',
        revision: 'rev17',
        files: [{ filename: 'config.json', expectedSize: weights.length, expectedSha256: sha }],
      },
    };
    const handlers = new Map<string, (ev: PcAppIpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown>();
    const ipcMain: PcAppIpcMainLike = {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    };
    const mainWc = { id: 'main-wc' };
    const event: PcAppIpcInvokeEventLike = {
      sender: mainWc,
      senderFrame: { url: 'https://app.im.codes/session/1' },
    };
    const children: Array<ReturnType<typeof createFakeChildProcess>> = [];

    const voice = createPcAppVoiceController({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: tempDir,
      speechHelperPath: '/Applications/IM.codes.app/Contents/Resources/imcodes-speech',
      mlxHelperPath: opts.mlx ? '/Applications/IM.codes.app/Contents/Resources/imcodes-speech-mlx' : undefined,
      isMlxSupported: () => Boolean(opts.mlx),
      useResidentMlxWorker: Boolean(opts.mlx),
      isMainWebContents: (sender) => sender === mainWc,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      getActiveOrigin: () => 'https://app.im.codes',
      getTrustedOrigins: () => new Set(['https://app.im.codes']),
      getSenderUrl: () => 'https://app.im.codes/session/1',
      sendToRenderer: () => {},
      getMediaAccessStatus: () => 'granted',
      manifests,
      mirrorOrigins: ['https://hf-mirror.com'],
      fetchModel: async () => new Response(new Uint8Array(weights), { status: 200 }),
      runHelperAsync: async () => JSON.stringify({ mic: 'authorized', speech: 'authorized', speechAvailable: true }),
      spawnHelper: (_bin, args) => {
        const child = createFakeChildProcess();
        children.push(child);
        if (opts.mlx && args[0] === 'serve') {
          child.stdin.write.mockImplementation((chunk: string) => {
            if (chunk.includes('"cmd":"abort"') || chunk.includes('"cmd":"stop"')) {
              queueMicrotask(() => {
                child.stdout.emit('data', `${JSON.stringify({ type: 'end' })}\n`);
              });
            }
            return true;
          });
          queueMicrotask(() => {
            child.stdout.emit('data', `${JSON.stringify({ type: 'ready', variant: '0.6b' })}\n`);
          });
        }
        return child as unknown as ChildProcess;
      },
    });
    voice.registerIpc(ipcMain);

    const readLogLines = () => readFileSync(path.join(tempDir, 'voice.log'), 'utf8').trim().split('\n');
    return { voice, handlers, event, children, readLogLines };
  }

  it('logs sanitized fallbackReason on system helper start and omits it when absent, blank, or non-string', async () => {
    const ctx = setup({ mlx: false });
    const startIpc = ctx.handlers.get(PC_APP_VOICE_CHANNELS.startListening)!;

    // 1. Normal start (omitted fallbackReason) must NOT log fallbackReason=
    expect(await startIpc(ctx.event, { locale: 'zh-CN' })).toEqual({ ok: true });
    await ctx.voice.stopListening({ abort: true });

    // 2. Whitespace-only & non-string fallbackReason must NOT log fallbackReason=
    expect(await startIpc(ctx.event, { locale: 'zh-CN', fallbackReason: '   \n\t  ' })).toEqual({ ok: true });
    await ctx.voice.stopListening({ abort: true });
    expect(await startIpc(ctx.event, { locale: 'zh-CN', fallbackReason: 12345 })).toEqual({ ok: true });
    await ctx.voice.stopListening({ abort: true });

    // 3. Multiline / C0 / C1 (U+0085 NEL, U+009B CSI) / U+2028 / oversized fallbackReason is sanitized to single line <= 120 chars.
    const dirty = `ws_open_timeout\r\ninjected=1\u0000\u0085nel\u009bcsi\u2028sep\t${'x'.repeat(200)}`;
    expect(await startIpc(ctx.event, { locale: 'zh-CN', fallbackReason: dirty })).toEqual({ ok: true });
    await ctx.voice.stopListening({ abort: true });

    const lines = ctx.readLogLines().filter((l) => l.includes('startListening model='));
    expect(lines).toHaveLength(4);
    expect(lines[0]).not.toContain('fallbackReason=');
    expect(lines[1]).not.toContain('fallbackReason=');
    expect(lines[2]).not.toContain('fallbackReason=');
    const match = lines[3]!.match(/fallbackReason=(.+)$/);
    expect(match).not.toBeNull();
    expect(match![1]!.length).toBeLessThanOrEqual(120);
    expect(match![1]).toContain('ws_open_timeout injected=1 nel csi sep');
    // eslint-disable-next-line no-control-regex
    expect(match![1]).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    await ctx.voice.dispose();
  });

  it('logs fallbackReason on mlx serve start and mlx serve finalizeOnly via IPC', async () => {
    const ctx = setup({ mlx: true });
    const startIpc = ctx.handlers.get(PC_APP_VOICE_CHANNELS.startListening)!;
    const finalizeIpc = ctx.handlers.get(PC_APP_VOICE_CHANNELS.finalizePcmListening)!;

    await ctx.voice.setSpeechModel('qwen3-0.6b');
    await vi.waitFor(async () => {
      expect((await ctx.voice.getSpeechModelStatus()).state).toBe('ready');
    });

    // Normal mlx start omits fallbackReason=
    expect(await startIpc(ctx.event, { locale: 'zh-CN' })).toEqual({ ok: true });
    await ctx.voice.stopListening({ abort: true });

    // Fallback mlx start logs fallbackReason=ws_open_timeout
    expect(await startIpc(ctx.event, { locale: 'zh-CN', fallbackReason: 'ws_open_timeout' })).toEqual({ ok: true });
    await ctx.voice.stopListening({ abort: true });

    // Fallback mlx finalizeOnly logs fallbackReason=provider_offline
    const pcmBase64 = Buffer.alloc(64, 1).toString('base64');
    expect(await finalizeIpc(ctx.event, { locale: 'zh-CN', pcmBase64, fallbackReason: 'provider_offline' })).toEqual({ ok: true });
    await ctx.voice.stopListening({ abort: true });

    const logLines = ctx.readLogLines();
    const startLines = logLines.filter((l) => l.includes('mlx serve start '));
    const finalizeLines = logLines.filter((l) => l.includes('mlx serve finalizeOnly '));

    expect(startLines).toHaveLength(2);
    expect(startLines[0]).not.toContain('fallbackReason=');
    expect(startLines[1]).toContain('fallbackReason=ws_open_timeout');
    expect(finalizeLines).toHaveLength(1);
    expect(finalizeLines[0]).toContain('fallbackReason=provider_offline');
    await ctx.voice.dispose();
  });
});
