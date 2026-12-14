import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildWinOverlayDataUri,
  computeWinOverlayLayout,
  createPcAppGlobalVoice,
  GLOBAL_VOICE_LEVEL_MIN_INTERVAL_MS,
  GLOBAL_VOICE_OVERLAY_FALLBACK_MAX_HEIGHT,
  GLOBAL_VOICE_OVERLAY_MAX_HEIGHT,
  GLOBAL_VOICE_RECENT_MESSAGES_MAX,
  GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS,
  GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS,
  GLOBAL_VOICE_TAB_DOUBLE_TAP_MS,
  normalizeGlobalVoiceActiveTarget,
  PcAppGlobalVoiceStore,
  resolveGlobalVoiceOverlayIconPath,
  sliceUnicodeSafe,
  stripLoneSurrogates,
  WIN_OVERLAY_HEIGHT,
  WIN_OVERLAY_MAX_HEIGHT,
  WIN_OVERLAY_MAX_WIDTH,
  WIN_OVERLAY_MIN_ACTIVE_WIDTH,
  WIN_OVERLAY_WIDTH,
  type GlobalVoiceActiveTarget,
} from '../src/global-voice.js';
import { createPcAppVoiceController, PC_APP_VOICE_CHANNELS } from '../src/voice-ipc.js';
import {
  GLOBAL_VOICE_IPC_CHANNELS,
  GLOBAL_VOICE_OVERLAY_MAX_HEIGHT as SHARED_OVERLAY_MAX_HEIGHT,
  GLOBAL_VOICE_RECENT_MESSAGES_MAX as SHARED_RECENT_MAX,
  GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS as SHARED_RECENT_CHARS,
  GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS as SHARED_SEND_ACK_TIMEOUT_MS,
  GLOBAL_VOICE_TAB_DOUBLE_TAP_MS as SHARED_TAB_DOUBLE_TAP_MS,
  truncateUnicodeSafe as sharedTruncateUnicodeSafe,
} from '../../../shared/pc-voice-global.js';
import { tPcApp } from '../src/i18n.js';
import type { PcAppVoiceEvent } from '../src/voice-ipc.js';

interface FakeHelperProcess {
  proc: ChildProcess;
  stdout: PassThrough;
  stdinLines: string[];
  killCalls: Array<NodeJS.Signals | number | undefined>;
  emitExit: (code?: number | null) => void;
}

function createFakeHelper(): FakeHelperProcess {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinLines: string[] = [];
  let stdinBuffer = '';
  const stdin = {
    write: vi.fn((chunk: string | Buffer) => {
      stdinBuffer += String(chunk);
      let idx = stdinBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = stdinBuffer.slice(0, idx).trim();
        stdinBuffer = stdinBuffer.slice(idx + 1);
        idx = stdinBuffer.indexOf('\n');
        if (line) stdinLines.push(line);
      }
      return true;
    }),
    end: vi.fn(() => {
      if (stdinBuffer.trim()) {
        stdinLines.push(stdinBuffer.trim());
        stdinBuffer = '';
      }
    }),
  };
  const killCalls: Array<NodeJS.Signals | number | undefined> = [];
  const proc = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    killed: false,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      killCalls.push(signal);
      (proc as { killed: boolean }).killed = true;
      return true;
    }),
  }) as unknown as ChildProcess;

  return {
    proc,
    stdout,
    stdinLines,
    killCalls,
    emitExit: (code = 0) => {
      emitter.emit('exit', code, null);
    },
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveGlobalVoiceOverlayIconPath', () => {
  it('prefers resourcesPath/icon.icns and falls back to resourcesPath/build/icon.png then dev build/icon.png', () => {
    const resourcesDir = makeTempDir('imcodes-gv-res-');
    const devModuleDir = makeTempDir('imcodes-gv-dev-');
    const devBuildDir = join(devModuleDir, 'build');
    mkdirSync(join(resourcesDir, 'build'), { recursive: true });
    mkdirSync(devBuildDir, { recursive: true });

    const devIcon = join(devBuildDir, 'icon.png');
    writeFileSync(devIcon, 'dev-png');
    expect(
      resolveGlobalVoiceOverlayIconPath({
        resourcesPath: resourcesDir,
        moduleDir: join(devModuleDir, 'dist'),
      }),
    ).toBe(devIcon);

    const resPng = join(resourcesDir, 'build', 'icon.png');
    writeFileSync(resPng, 'res-png');
    expect(
      resolveGlobalVoiceOverlayIconPath({
        resourcesPath: resourcesDir,
        moduleDir: join(devModuleDir, 'dist'),
      }),
    ).toBe(resPng);

    const resIcns = join(resourcesDir, 'icon.icns');
    writeFileSync(resIcns, 'res-icns');
    expect(
      resolveGlobalVoiceOverlayIconPath({
        resourcesPath: resourcesDir,
        moduleDir: join(devModuleDir, 'dist'),
      }),
    ).toBe(resIcns);
  });

  it('ignores .asar archive paths and resolves disk resourcesPath/icon.icns instead', async () => {
    const resourcesDir = makeTempDir('imcodes-gv-asar-');
    const asarDir = join(resourcesDir, 'app.asar', 'build');
    mkdirSync(asarDir, { recursive: true });
    const asarIcon = join(asarDir, 'icon.png');
    writeFileSync(asarIcon, 'asar-png');

    expect(
      resolveGlobalVoiceOverlayIconPath({
        resourcesPath: resourcesDir,
        moduleDir: join(resourcesDir, 'app.asar', 'dist', 'src'),
      }),
    ).toBeNull();

    const diskIcns = join(resourcesDir, 'icon.icns');
    writeFileSync(diskIcns, 'disk-icns');
    expect(
      resolveGlobalVoiceOverlayIconPath({
        resourcesPath: resourcesDir,
        moduleDir: join(resourcesDir, 'app.asar', 'dist', 'src'),
      }),
    ).toBe(diskIcns);

    const overlay = createFakeHelper();
    const spawnedArgs: string[][] = [];
    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir: makeTempDir('imcodes-gv-asar-ctrl-'),
      resourcesPath: resourcesDir,
      iconPath: asarIcon,
      getLocale: () => 'en',
      getMainWindow: () => null,
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: vi.fn(async () => ({ ok: true })),
        stopListening: vi.fn(async () => {}),
      },
      spawnHelper: (_bin, args) => {
        spawnedArgs.push(args);
        return overlay.proc;
      },
    });
    await controller.toggleDictation();
    expect(spawnedArgs).toContainEqual(['overlay', '--icon', diskIcns]);
    await controller.dispose();
  });

  it('re-audit P0 regressions: UTF-8 chunk split, surrogate boundaries, collapsed assistant-only, starting lock/abort/rejection, target snapshot, and zero hardcoded role text', async () => {
    const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

    // 1. Surrogate-safe slicing + shared parity
    expect(GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS).toBe(SHARED_SEND_ACK_TIMEOUT_MS);
    const label127PlusEmoji = `${'a'.repeat(127)}\u{1F680}tail`;
    const msg358CjkPlusEmoji = `${'汉'.repeat(358)}\u{1F680}尾文`;
    expect(hasLoneSurrogate(sharedTruncateUnicodeSafe(msg358CjkPlusEmoji, 360, '…'))).toBe(false);
    expect(sharedTruncateUnicodeSafe(msg358CjkPlusEmoji, 360, '…').length).toBeLessThanOrEqual(360);
    expect(hasLoneSurrogate(sliceUnicodeSafe(label127PlusEmoji, 128))).toBe(false);
    expect(sliceUnicodeSafe(label127PlusEmoji, 128)).toBe('a'.repeat(127));
    expect(stripLoneSurrogates('hi\uD83Dthere\uDC00!')).toBe('hithere!');

    const normalizedSurrogate = normalizeGlobalVoiceActiveTarget({
      serverId: 'srv-1',
      serverName: `${'s'.repeat(127)}\u{1F680}`,
      sessionName: 'deck_app_brain',
      label: `${'x'.repeat(127)}\u{1F680}`,
      isSub: false,
      state: 'idle',
      recentMessages: [
        { role: 'assistant', text: msg358CjkPlusEmoji },
        { role: 'user', text: 'bad\uD83Dtext' },
      ],
    });
    expect(hasLoneSurrogate(normalizedSurrogate!.label)).toBe(false);
    expect(hasLoneSurrogate(normalizedSurrogate!.serverName)).toBe(false);
    expect(hasLoneSurrogate(normalizedSurrogate!.recentMessages[0]!.text)).toBe(false);
    expect(normalizedSurrogate!.recentMessages[1]!.text).toBe('badtext');

    // 2. Multi-byte UTF-8 split at 65535-byte boundary in voice-ipc stdout + in-app preemption emits end to global onEvent
    const voiceDir = makeTempDir('imcodes-gv-utf8-');
    const spawnChildren: FakeHelperProcess[] = [];
    const voiceEvents: PcAppVoiceEvent[] = [];
    const voiceCtrl = createPcAppVoiceController({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: voiceDir,
      speechHelperPath: '/Applications/IM.codes.app/Contents/Resources/imcodes-speech',
      isMainWebContents: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      getActiveOrigin: () => 'https://app.im.codes',
      getTrustedOrigins: () => new Set(['https://app.im.codes']),
      getSenderUrl: () => 'https://app.im.codes/',
      sendToRenderer: () => {},
      getMediaAccessStatus: () => 'granted',
      askForMediaAccess: async () => true,
      runHelperAsync: async () => JSON.stringify({ mic: 'authorized', speech: 'authorized', speechAvailable: true }),
      isMlxSupported: async () => false,
      spawnHelper: () => {
        const h = createFakeHelper();
        spawnChildren.push(h);
        return h.proc;
      },
    });
    const bigText = `${'你'.repeat(21_844)}好🚀测试结尾`;
    const fullLineBuf = Buffer.from(`${JSON.stringify({ type: 'result', text: bigText, isFinal: true })}\n`, 'utf8');
    const splitPoint = 65535;
    expect((fullLineBuf[splitPoint]! & 0b1100_0000) === 0b1000_0000).toBe(true);

    const startGlobalRes = await voiceCtrl.startListening({
      source: 'global',
      onEvent: (ev) => voiceEvents.push(ev),
    });
    expect(startGlobalRes).toEqual({ ok: true });
    expect(spawnChildren).toHaveLength(1);
    spawnChildren[0]!.stdout.write(fullLineBuf.subarray(0, splitPoint));
    spawnChildren[0]!.stdout.write(fullLineBuf.subarray(splitPoint));
    await new Promise((r) => setTimeout(r, 15));
    const resEv = voiceEvents.find((e) => e.type === 'result') as Extract<PcAppVoiceEvent, { type: 'result' }> | undefined;
    expect(resEv?.text).toBe(bigText);
    expect(resEv?.text).not.toContain('\uFFFD');

    // In-app startListening preempting active global child emits { type: 'end' } to global callback
    const preemptRes = await voiceCtrl.startListening({ source: 'in-app' });
    expect(preemptRes).toEqual({ ok: true });
    expect(voiceEvents.some((e) => e.type === 'end')).toBe(true);
    await voiceCtrl.dispose();

    // 3. Collapsed context MUST hide when only user messages exist, and Windows HTML + Swift omit hardcoded You/AI fallbacks
    const userOnlyCollapsed = computeWinOverlayLayout('dictating', { x: 0, y: 0, width: 1280, height: 800 }, {
      hasFooterHint: true,
      hasActiveSession: true,
      previewExpanded: false,
      recentMessages: [{ role: 'user', text: 'Only user message should stay hidden when collapsed' }],
    });
    expect(userOnlyCollapsed.contextMaxHeight).toBe(0);

    const html = decodeURIComponent(buildWinOverlayDataUri(null).replace('data:text/html;charset=utf-8,', ''));
    expect(html).not.toContain("'You'");
    expect(html).not.toContain("'AI'");
    expect(html).toContain('roleLabel');

    const testDir = dirname(fileURLToPath(import.meta.url));
    const swift = readFileSync(resolve(testDir, '../native/imcodes-speech.swift'), 'utf8');
    expect(swift).not.toContain('role == "user" ? "You" : "AI"');
    expect(swift).not.toContain('?? messages.last');

    // 4. Starting-state single-action lock, immediate dictation_state release, rejection/abort safety, and null->A snapshot isolation
    const userDataDir = makeTempDir('imcodes-gv-rework-p0-');
    const helpers: FakeHelperProcess[] = [];
    let currentOnEvent: ((ev: PcAppVoiceEvent) => void) | undefined;
    let resolveStart: ((v: { ok: boolean }) => void) | null = null;
    let rejectStart: ((e: Error) => void) | null = null;
    let resolveStop: (() => void) | null = null;
    let stopCalls = 0;

    const sendToActiveSession = vi.fn(async (req: { requestId: string; text: string; target: GlobalVoiceActiveTarget | null }) => (
      req.target ? { ok: true, sessionLabel: req.target.label } : { ok: false, error: 'no_active_session' }
    ));
    const runPasteHelper = vi.fn(async () => '{"type":"ok"}\n');
    const onError = vi.fn();
    const onSendToActiveFallback = vi.fn();

    let clock = 50_000;
    const ctrl = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: vi.fn((opts?: { onEvent?: (e: PcAppVoiceEvent) => void }) => new Promise<{ ok: boolean }>((res, rej) => {
          currentOnEvent = opts?.onEvent;
          resolveStart = res;
          rejectStart = rej;
        })),
        stopListening: vi.fn(async () => {
          stopCalls += 1;
          await new Promise<void>((res) => {
            resolveStop = res;
          });
        }),
      },
      spawnHelper: () => {
        const h = createFakeHelper();
        helpers.push(h);
        return h.proc;
      },
      runPasteHelper,
      sendToActiveSession,
      onSendToActiveFallback,
      onError,
      now: () => clock,
    });
    ctrl.start();
    const hk = helpers[0]!;

    // 4a. Confirm Space while in starting (before ready AND before startListening resolves): releases dictation_state immediately and runs stop ONCE
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: true }));
    currentOnEvent?.({ type: 'result', text: 'early confirm text', isFinal: true });
    hk.stdout.write('{"type":"confirm_space"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));
    expect(stopCalls).toBe(0);
    // Second Space ignored
    hk.stdout.write('{"type":"confirm_space"}\n');
    currentOnEvent?.({ type: 'ready' });
    expect(stopCalls).toBe(0);
    resolveStart!({ ok: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(stopCalls).toBe(1);
    resolveStop!();
    await new Promise((r) => setTimeout(r, 15));
    expect(runPasteHelper).toHaveBeenCalledTimes(1);

    // 4b. Double-Tab with activeTarget=null, then setActiveTarget(sessionA) arrives while stopListening is draining -> MUST fallback, NEVER send to sessionA
    ctrl.setActiveTarget(null);
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    resolveStart!({ ok: true });
    currentOnEvent?.({ type: 'start' });
    currentOnEvent?.({ type: 'result', text: 'must stay preserved', isFinal: true });
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 10));
    // Switch target to sessionA mid-drain
    ctrl.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'Srv',
      sessionName: 'deck_late_opened',
      label: 'Late Session',
      isSub: false,
      state: 'idle',
      recentMessages: [],
    });
    resolveStop!();
    await new Promise((r) => setTimeout(r, 15));
    expect(sendToActiveSession).not.toHaveBeenCalled();
    expect(onSendToActiveFallback).toHaveBeenCalledWith('must stay preserved', 'no_active_session');

    // 4c. startListening rejection releases hotkeys and allows subsequent start
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    rejectStart!(new Error('boom_start'));
    await new Promise((r) => setTimeout(r, 15));
    expect(onError).toHaveBeenCalledWith('start_failed', 'boom_start');
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));

    // Can restart cleanly after rejection & hung abort releases hotkeys immediately before stopListening finishes
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: true }));
    resolveStart!({ ok: true });
    currentOnEvent?.({ type: 'start' });
    hk.stdout.write('{"type":"cancel_esc"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));
    resolveStop?.();

    await ctrl.dispose();
  });
});

describe('createPcAppGlobalVoice', () => {
  it('ignores single-tap and double-tap Shift when the IM.codes main window is focused, and ignores single-tap when idle', async () => {
    const userDataDir = makeTempDir('imcodes-gv-focus-');
    const hotkey = createFakeHelper();
    const spawnHelper = vi.fn(() => hotkey.proc);
    const startListening = vi.fn();

    let focused = true;
    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: '/tmp/robot-icon.png',
      getLocale: () => 'en',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => focused }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening,
        stopListening: vi.fn(async () => {}),
      },
      spawnHelper,
    });

    controller.start();
    expect(spawnHelper).toHaveBeenCalledWith('/usr/local/bin/imcodes-speech', ['hotkey']);

    hotkey.stdout.write('{"type":"single_tap"}\n');
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(startListening).not.toHaveBeenCalled();

    // Unfocused while idle: single_tap is ignored, double_tap starts dictation
    focused = false;
    hotkey.stdout.write('{"type":"single_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(startListening).not.toHaveBeenCalled();

    await controller.dispose();
  });

  it('starts on double_tap, stops and pastes without Enter on single_tap, and pastes with --enter on double_tap when active', async () => {
    const userDataDir = makeTempDir('imcodes-gv-flow-');
    const hotkey = createFakeHelper();
    const overlay = createFakeHelper();
    const spawnedArgs: string[][] = [];
    const spawnHelper = vi.fn((_bin: string, args: string[]) => {
      spawnedArgs.push(args);
      if (args[0] === 'hotkey') return hotkey.proc;
      if (args[0] === 'overlay') return overlay.proc;
      throw new Error(`Unexpected subcommand: ${args.join(' ')}`);
    });
    const runPasteHelper = vi.fn(async () => '{"type":"ok","length":11}\n');

    let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
    const startListening = vi.fn(async (opts?: { source?: 'in-app' | 'global'; locale?: string; onEvent?: (e: PcAppVoiceEvent) => void }) => {
      capturedOnEvent = opts?.onEvent;
      return { ok: true };
    });
    const stopListening = vi.fn(async () => {
      capturedOnEvent?.({ type: 'end' });
    });

    let clock = 1_000;
    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: '/opt/imcodes/icon.icns',
      getLocale: () => 'zh-CN',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: { startListening, stopListening },
      spawnHelper,
      runPasteHelper,
      now: () => clock,
    });

    controller.start();
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));

    expect(startListening).toHaveBeenCalledWith(
      expect.objectContaining({
        locale: 'zh-CN',
        source: 'global',
        onEvent: expect.any(Function),
      }),
    );
    expect(spawnedArgs).toContainEqual(['overlay', '--icon', '/opt/imcodes/icon.icns']);

    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'level', value: 0.4 });
    clock += GLOBAL_VOICE_LEVEL_MIN_INTERVAL_MS - 10;
    capturedOnEvent?.({ type: 'level', value: 0.8 });
    clock += 20;
    capturedOnEvent?.({ type: 'level', value: 0.9 });
    capturedOnEvent?.({ type: 'result', text: 'hello', isFinal: false });
    capturedOnEvent?.({ type: 'result', text: 'hello world', isFinal: true });

    // Single-tap Shift stops and pastes WITHOUT --enter.
    hotkey.stdout.write('{"type":"single_tap"}\n');
    await new Promise((r) => setTimeout(r, 20));

    expect(stopListening).toHaveBeenCalledTimes(1);
    expect(runPasteHelper).toHaveBeenCalledWith(
      '/usr/local/bin/imcodes-speech',
      ['paste', '--stdin'],
      'hello world',
    );

    const parsedOverlayCmds = overlay.stdinLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsedOverlayCmds[0]).toMatchObject({
      cmd: 'show',
      state: 'loading',
      title: tPcApp('zh-CN', 'voiceHud.loading'),
      iconPath: '/opt/imcodes/icon.icns',
    });
    const levelShowCmds = parsedOverlayCmds.filter(
      (cmd) => cmd.cmd === 'show' && cmd.state === 'listening' && cmd.text === '' && Number(cmd.level) > 0,
    );
    expect(levelShowCmds.map((c) => c.level)).toEqual([0.4, 0.9]);
    expect(parsedOverlayCmds.some((cmd) => cmd.cmd === 'show' && cmd.state === 'draining')).toBe(true);
    expect(parsedOverlayCmds[parsedOverlayCmds.length - 1]).toEqual({ cmd: 'hide' });

    // Second session: double_tap starts, then double_tap while listening stops and pastes WITH --enter.
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'send now', isFinal: true });
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 20));

    expect(stopListening).toHaveBeenCalledTimes(2);
    expect(runPasteHelper).toHaveBeenLastCalledWith(
      '/usr/local/bin/imcodes-speech',
      ['paste', '--stdin', '--enter'],
      'send now',
    );

    await controller.dispose();
  });

  it('hides overlay and reports onError on start failure, voice error event, and accessibility_denied paste error', async () => {
    const userDataDir = makeTempDir('imcodes-gv-err-');
    const hotkey = createFakeHelper();
    const overlay = createFakeHelper();
    const spawnHelper = vi.fn((_bin: string, args: string[]) => (args[0] === 'hotkey' ? hotkey.proc : overlay.proc));
    const onError = vi.fn();
    const onAccessibilityDenied = vi.fn();

    let mode: 'start-fail' | 'voice-error' | 'paste-denied' = 'start-fail';
    let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
    const startListening = vi.fn(async (opts?: { onEvent?: (e: PcAppVoiceEvent) => void }) => {
      capturedOnEvent = opts?.onEvent;
      if (mode === 'start-fail') {
        return { ok: false, error: 'mic_denied' };
      }
      return { ok: true };
    });
    const stopListening = vi.fn(async () => {});
    const runPasteHelper = vi.fn(async () =>
      JSON.stringify({ type: 'error', code: 'accessibility_denied', message: 'Grant Accessibility permission' }),
    );

    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => null,
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: { startListening, stopListening },
      spawnHelper,
      runPasteHelper,
      onError,
      onAccessibilityDenied,
    });

    await controller.toggleDictation();
    expect(onError).toHaveBeenCalledWith('mic_denied');

    mode = 'voice-error';
    await controller.toggleDictation();
    capturedOnEvent?.({ type: 'error', code: 'speech_denied', message: 'Speech denied' });
    expect(onError).toHaveBeenCalledWith('speech_denied', 'Speech denied');

    mode = 'paste-denied';
    await controller.toggleDictation();
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: '  secret text  ', isFinal: true });
    await controller.toggleDictation();
    expect(onAccessibilityDenied).toHaveBeenCalledWith('secret text');
    expect(onError).toHaveBeenCalledWith('accessibility_denied', 'Grant Accessibility permission');

    const overlayCmds = overlay.stdinLines.map((line) => JSON.parse(line) as { cmd: string });
    expect(overlayCmds.filter((c) => c.cmd === 'hide').length).toBeGreaterThanOrEqual(3);

    await controller.dispose();
  });

  it('persists enabled state via PcAppGlobalVoiceStore, cleans up helpers on disable/dispose, and no-ops off darwin', async () => {
    const userDataDir = makeTempDir('imcodes-gv-store-');
    const hotkey = createFakeHelper();
    const overlay = createFakeHelper();
    const spawnHelper = vi.fn((_bin: string, args: string[]) => (args[0] === 'hotkey' ? hotkey.proc : overlay.proc));
    const onStateChanged = vi.fn();

    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => null,
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: vi.fn(async () => ({ ok: true })),
        stopListening: vi.fn(async () => {}),
      },
      spawnHelper,
      onStateChanged,
    });

    expect(controller.isEnabled()).toBe(true);
    controller.start();
    await controller.toggleDictation();

    expect(await controller.setEnabled(false)).toBe(false);
    expect(new PcAppGlobalVoiceStore(userDataDir).load()).toBe(false);
    expect(onStateChanged).toHaveBeenCalledWith(false);
    expect(hotkey.killCalls).toEqual(['SIGTERM']);
    expect(overlay.killCalls).toEqual(['SIGTERM']);

    const controllerReloaded = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => null,
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: vi.fn(async () => ({ ok: true })),
        stopListening: vi.fn(async () => {}),
      },
      spawnHelper,
    });
    expect(controllerReloaded.isEnabled()).toBe(false);
    controllerReloaded.start();
    expect(spawnHelper).toHaveBeenCalledTimes(2); // did not respawn when disabled
    await controllerReloaded.dispose();

    const linuxController = createPcAppGlobalVoice({
      platform: 'linux',
      userDataDir: makeTempDir('imcodes-gv-linux-'),
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => null,
      getSpeechHelperPath: () => null,
      voice: {
        startListening: vi.fn(async () => ({ ok: true })),
        stopListening: vi.fn(async () => {}),
      },
      spawnHelper,
    });
    expect(linuxController.isEnabled()).toBe(false);
    linuxController.start();
    expect(await linuxController.setEnabled(true)).toBe(false);
    await linuxController.dispose();
  });

  it('enables win32 double-tap Shift with non-activating click-through BrowserWindow overlay, robot logo, and UIPI fallback', async () => {
    const userDataDir = makeTempDir('imcodes-gv-win32-');
    const iconFile = join(userDataDir, 'robot.png');
    writeFileSync(iconFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const hotkey = createFakeHelper();
    const spawnHelper = vi.fn(() => hotkey.proc);
    const runPasteHelper = vi.fn(async () =>
      JSON.stringify({ type: 'error', code: 'uipi_elevated_target', message: 'Elevated window focused' }),
    );
    const onUipiDenied = vi.fn();
    const onError = vi.fn();

    let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
    const startListening = vi.fn(async (opts?: { source?: 'in-app' | 'global'; onEvent?: (e: PcAppVoiceEvent) => void }) => {
      capturedOnEvent = opts?.onEvent;
      return { ok: true };
    });
    const stopListening = vi.fn(async () => {
      capturedOnEvent?.({ type: 'end' });
    });

    const loadedUrls: string[] = [];
    const execScripts: string[] = [];
    const overlayWindowOptions: unknown[] = [];
    const showInactiveSpy = vi.fn();
    const showSpy = vi.fn();
    const hideSpy = vi.fn();
    const destroySpy = vi.fn();
    const setAlwaysOnTopSpy = vi.fn();
    const setIgnoreMouseEventsSpy = vi.fn();

    const controller = createPcAppGlobalVoice({
      platform: 'win32',
      userDataDir,
      iconPath: iconFile,
      getLocale: () => 'en',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => 'C:\\IM.codes\\resources\\imcodes-speech-win.exe',
      voice: { startListening, stopListening },
      getOverlayWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1040 }),
      createOverlayWindow: (opts) => {
        overlayWindowOptions.push(opts);
        return {
          loadURL: (url: string) => {
            loadedUrls.push(url);
          },
          showInactive: showInactiveSpy,
          hide: hideSpy,
          destroy: destroySpy,
          setAlwaysOnTop: setAlwaysOnTopSpy,
          setIgnoreMouseEvents: setIgnoreMouseEventsSpy,
          webContents: {
            isDestroyed: () => false,
            isLoading: () => false,
            executeJavaScript: async (code: string) => {
              execScripts.push(code);
            },
          },
          show: showSpy,
        } as unknown as import('../src/global-voice.js').GlobalVoiceOverlayWindowLike;
      },
      spawnHelper,
      runPasteHelper,
      onUipiDenied,
      onError,
    });

    expect(controller.isEnabled()).toBe(true);
    controller.start();
    expect(spawnHelper).toHaveBeenCalledWith('C:\\IM.codes\\resources\\imcodes-speech-win.exe', ['hotkey']);

    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));

    expect(overlayWindowOptions).toHaveLength(1);
    expect(overlayWindowOptions[0]).toMatchObject({
      focusable: false,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
    });
    expect(setAlwaysOnTopSpy).toHaveBeenCalledWith(true, 'screen-saver');
    expect(setIgnoreMouseEventsSpy).toHaveBeenCalledWith(true, { forward: true });
    expect(showInactiveSpy).toHaveBeenCalled();
    expect(showSpy).not.toHaveBeenCalled();
    expect(loadedUrls[0]).toContain('data:text/html');
    expect(decodeURIComponent(loadedUrls[0]!)).toContain('data:image/png;base64,');

    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'hello windows', isFinal: true });
    expect(execScripts.some((s) => s.includes('hello windows'))).toBe(true);

    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 20));

    expect(runPasteHelper).toHaveBeenCalledWith(
      'C:\\IM.codes\\resources\\imcodes-speech-win.exe',
      ['paste', '--stdin', '--enter'],
      'hello windows',
    );
    expect(onUipiDenied).toHaveBeenCalledWith('hello windows');
    expect(onError).toHaveBeenCalledWith('uipi_elevated_target', 'Elevated window focused');
    expect(hideSpy).toHaveBeenCalled();

    await controller.dispose();
    expect(destroySpy).toHaveBeenCalled();
  });

  it('logs sanitized paste outcomes without leaking dictated text and preserves accessibility_denied clipboard fallback', async () => {
    const userDataDir = makeTempDir('imcodes-gv-log-');
    const hotkey = createFakeHelper();
    const overlay = createFakeHelper();
    const logs: string[] = [];
    const onAccessibilityDenied = vi.fn();
    const onError = vi.fn();
    let pasteResponse: () => Promise<string> = async () => '{"type":"ok","length":17,"trusted":true}\n';

    let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
    const startListening = vi.fn(async (opts?: { onEvent?: (e: PcAppVoiceEvent) => void }) => {
      capturedOnEvent = opts?.onEvent;
      return { ok: true };
    });
    const stopListening = vi.fn(async () => {
      capturedOnEvent?.({ type: 'end' });
    });

    let clock = 10_000;
    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'zh-CN',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: { startListening, stopListening },
      spawnHelper: (_bin, args) => (args[0] === 'hotkey' ? hotkey.proc : overlay.proc),
      runPasteHelper: async () => {
        clock += 155;
        return pasteResponse();
      },
      log: (msg) => logs.push(msg),
      onAccessibilityDenied,
      onError,
      now: () => clock,
    });

    controller.start();

    // 1. Successful paste logs sanitized ok summary with length, enter=0, and elapsedMs
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'SECRET_OK_DICTATION', isFinal: true });
    hotkey.stdout.write('{"type":"single_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));

    expect(logs[0]).toBe('global-voice paste ok len=19 enter=0 elapsedMs=155');
    expect(logs.join('\n')).not.toContain('SECRET_OK_DICTATION');
    expect(onAccessibilityDenied).not.toHaveBeenCalled();

    // 2. accessibility_denied triggers clipboard fallback and logs error code without raw text
    pasteResponse = async () => '{"type":"error","code":"accessibility_denied"}\n';
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'SECRET_DENIED_TEXT', isFinal: true });
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));

    expect(onAccessibilityDenied).toHaveBeenCalledWith('SECRET_DENIED_TEXT');
    expect(onError).toHaveBeenCalledWith('accessibility_denied', undefined);
    expect(logs[1]).toBe('global-voice paste error code=accessibility_denied len=18 enter=1 elapsedMs=155');
    expect(logs.join('\n')).not.toContain('SECRET_DENIED_TEXT');

    // 3. Helper failure logs paste_failed without raw text
    pasteResponse = async () => {
      throw new Error('helper exited 1');
    };
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'SECRET_THROW_TEXT', isFinal: true });
    hotkey.stdout.write('{"type":"single_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));

    expect(onError).toHaveBeenCalledWith('paste_failed', 'helper exited 1');
    expect(logs[2]).toBe('global-voice paste failed code=paste_failed len=17 enter=0 elapsedMs=155');
    expect(logs.join('\n')).not.toContain('SECRET_THROW_TEXT');

    await controller.dispose();
  });

  it('auto-widens and grows Windows overlay bounds across wrapped lines while clamping to workArea and avoiding redundant setBounds on level ticks', async () => {
    const workArea = { x: 100, y: 50, width: 1920, height: 1040 };

    // 1. Empty and short text keep compact 344x68 pill bounds
    const emptyLayout = computeWinOverlayLayout('', workArea);
    expect(emptyLayout).toEqual({
      width: WIN_OVERLAY_WIDTH,
      height: WIN_OVERLAY_HEIGHT,
      x: 100 + Math.round((1920 - 344) / 2),
      y: 50 + 1040 - 68 - 28,
      textMaxHeight: 0,
      contextMaxHeight: 0,
    });
    const shortLayout = computeWinOverlayLayout('hello world', workArea);
    expect(shortLayout.width).toBe(WIN_OVERLAY_WIDTH);
    expect(shortLayout.height).toBe(WIN_OVERLAY_HEIGHT);

    // 2. Medium-long English text widens progressively before wrapping across lines
    const wideSingleLine = computeWinOverlayLayout(
      'This is a wider spoken sentence that expands the floating overlay beyond 344px',
      workArea,
    );
    expect(wideSingleLine.width).toBeGreaterThan(WIN_OVERLAY_WIDTH);
    expect(wideSingleLine.width).toBeLessThanOrEqual(WIN_OVERLAY_MAX_WIDTH);

    // 3. Long English + CJK multi-sentence transcript hits capped width and expands multi-line height
    const longEnglish = 'One two three four five six seven eight '.repeat(14);
    const longLayout = computeWinOverlayLayout(longEnglish, workArea);
    expect(longLayout.width).toBe(WIN_OVERLAY_MAX_WIDTH);
    expect(longLayout.height).toBeGreaterThan(WIN_OVERLAY_HEIGHT);
    expect(longLayout.height).toBeLessThanOrEqual(WIN_OVERLAY_MAX_HEIGHT);
    expect(longLayout.x).toBe(100 + Math.round((1920 - longLayout.width) / 2));
    expect(longLayout.y).toBe(50 + 1040 - longLayout.height - 28);
    expect(longLayout.textMaxHeight).toBeGreaterThan(40);

    const longCjk = '今天我们需要把电脑客户端的全局语音输入浮窗改造成会随着识别文字增多自动加宽并且支持多行换行的样式，这样长句子才不会一直被折叠省略掉。'.repeat(2);
    const cjkLayout = computeWinOverlayLayout(longCjk, workArea);
    expect(cjkLayout.width).toBe(WIN_OVERLAY_MAX_WIDTH);
    expect(cjkLayout.height).toBeGreaterThan(WIN_OVERLAY_HEIGHT);
    expect(cjkLayout.height).toBeLessThanOrEqual(WIN_OVERLAY_MAX_HEIGHT);
    expect(cjkLayout.y!).toBeGreaterThanOrEqual(workArea.y);

    // 4. Narrow monitor (400x600) and ultra-small monitor (320x140) stay safely inside workArea
    const narrow = computeWinOverlayLayout(longCjk, { x: 20, y: 10, width: 400, height: 600 });
    expect(narrow.width).toBeLessThanOrEqual(400 - 32);
    expect(narrow.x!).toBeGreaterThanOrEqual(20);
    expect(narrow.y!).toBeGreaterThanOrEqual(10);

    const tiny = computeWinOverlayLayout(longCjk, { x: 0, y: 0, width: 320, height: 140 });
    expect(tiny.width).toBeLessThanOrEqual(320 - 32);
    expect(tiny.x!).toBeGreaterThanOrEqual(0);
    expect(tiny.y!).toBeGreaterThanOrEqual(0);
    expect(tiny.y! + tiny.height).toBeLessThanOrEqual(140);

    // 5. HTML template wraps .text cleanly without single-line nowrap/ellipsis truncation
    const html = decodeURIComponent(buildWinOverlayDataUri(null).replace('data:text/html;charset=utf-8,', ''));
    const textCssMatch = /\.text\s*\{([^}]+)\}/.exec(html);
    expect(textCssMatch).not.toBeNull();
    expect(textCssMatch![1]).toContain('white-space: pre-wrap');
    expect(textCssMatch![1]).toContain('overflow-wrap: anywhere');
    expect(textCssMatch![1]).toContain('word-break: break-word');
    expect(textCssMatch![1]).not.toContain('nowrap');
    expect(textCssMatch![1]).not.toContain('ellipsis');
    expect(html).toContain('text.scrollTop = text.scrollHeight');

    // 6. Controller skips redundant setBounds on 66ms level ticks and updates setBounds as text grows
    const userDataDir = makeTempDir('imcodes-gv-win-resize-');
    const hotkey = createFakeHelper();
    const spawnHelper = vi.fn(() => hotkey.proc);
    let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
    const setBoundsCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
    const execScripts: string[] = [];
    let clock = 1000;

    const controller = createPcAppGlobalVoice({
      platform: 'win32',
      userDataDir,
      iconPath: null,
      getLocale: () => 'zh-CN',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => 'C:\\IM.codes\\imcodes-speech-win.exe',
      voice: {
        startListening: vi.fn(async (opts?: { onEvent?: (e: PcAppVoiceEvent) => void }) => {
          capturedOnEvent = opts?.onEvent;
          return { ok: true };
        }),
        stopListening: vi.fn(async () => {
          capturedOnEvent?.({ type: 'end' });
        }),
      },
      getOverlayWorkArea: () => workArea,
      createOverlayWindow: () => ({
        loadURL: vi.fn(),
        showInactive: vi.fn(),
        hide: vi.fn(),
        destroy: vi.fn(),
        setBounds: vi.fn((b) => setBoundsCalls.push(b)),
        webContents: {
          isDestroyed: () => false,
          isLoading: () => false,
          executeJavaScript: async (code: string) => {
            execScripts.push(code);
          },
        },
      }),
      spawnHelper,
      runPasteHelper: async () => '{"type":"ok"}\n',
      now: () => clock,
    });

    controller.start();
    hotkey.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    expect(setBoundsCalls).toHaveLength(0);

    // High-frequency level events with empty text do not call setBounds needlessly
    for (let i = 0; i < 4; i += 1) {
      clock += GLOBAL_VOICE_LEVEL_MIN_INTERVAL_MS + 5;
      capturedOnEvent?.({ type: 'level', level: 0.4 + i * 0.1 });
    }
    expect(setBoundsCalls).toHaveLength(0);

    // Long growing partial transcript calls setBounds with expanded width and height
    capturedOnEvent?.({ type: 'result', text: longCjk, isFinal: false });
    expect(setBoundsCalls).toHaveLength(1);
    expect(setBoundsCalls[0]!.width).toBeGreaterThan(WIN_OVERLAY_WIDTH);
    expect(setBoundsCalls[0]!.height).toBeGreaterThan(WIN_OVERLAY_HEIGHT);
    expect(execScripts.some((s) => s.includes('"textMaxHeight":'))).toBe(true);

    // Level tick at same long text keeps exact bounds without extra setBounds calls
    clock += GLOBAL_VOICE_LEVEL_MIN_INTERVAL_MS + 5;
    capturedOnEvent?.({ type: 'level', level: 0.8 });
    expect(setBoundsCalls).toHaveLength(1);

    await controller.dispose();
  });

  it('dynamically widens and wraps macOS GlobalVoiceOverlayController panel without ... truncation and supports CGEventTap hotkeys', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const swiftPath = resolve(testDir, '../native/imcodes-speech.swift');
    const swift = readFileSync(swiftPath, 'utf8');
    const start = swift.indexOf('final class GlobalVoiceOverlayController');
    const end = swift.indexOf('func runOverlayCommand', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = swift.slice(start, end);

    expect(body).not.toContain('private let panelWidth: CGFloat = 364');
    expect(body).not.toContain('textLabel.maximumNumberOfLines = 2');
    expect(body).not.toContain('textLabel.lineBreakMode = .byTruncatingHead');
    expect(body).not.toContain('func fitTailTextIfNeeded');
    expect(body).not.toContain('maxTextHeight: CGFloat = 132');

    expect(body).toContain('private let minPanelWidth: CGFloat = 440');
    expect(body).toContain('private let maxPanelWidth: CGFloat = 680');
    expect(body).toContain('private let maxPanelHeightCap: CGFloat = 580');
    expect(body).toContain('dictationScrollView');
    expect(body).toContain('dictationTextView');
    expect(body).toContain('contextScrollView');
    expect(body).toContain('sessionPillView');
    expect(body).toContain('hintLabel');
    expect(body).toContain('scrollTextViewToBottom');
    expect(body).toContain('floor(screenFrame.height * 0.65)');

    const hotkeySection = swift.slice(swift.indexOf('private final class HotkeyTapCoordinator'), start);
    expect(hotkeySection).toContain('CGEvent.tapCreate');
    expect(hotkeySection).toContain('tapDisabledByTimeout');
    expect(hotkeySection).toContain('keyboardEventAutorepeat');
    expect(hotkeySection).toContain('confirm_space');
    expect(hotkeySection).toContain('tab_press');
    expect(hotkeySection).toContain('cancel_esc');
    expect(hotkeySection).toContain('dictation_state');
    expect(hotkeySection).toContain('NSEvent.addGlobalMonitorForEvents');

    const cppPath = resolve(testDir, '../native/win/imcodes-speech-win.cpp');
    const cpp = readFileSync(cppPath, 'utf8');
    expect(cpp).toContain('g_dictation_active');
    expect(cpp).toContain('any_dictation_action_modifier_held');
    expect(cpp).toContain('from_dictation');
    expect(cpp).toContain('confirm_space');
    expect(cpp).toContain('tab_press');
    expect(cpp).toContain('cancel_esc');
    expect(cpp).toContain('dictation_state');
  });

  it('keeps shared/preload IPC contracts in sync and enforces non-truncating long-text Windows overlay growth', () => {
    expect(GLOBAL_VOICE_TAB_DOUBLE_TAP_MS).toBe(SHARED_TAB_DOUBLE_TAP_MS);
    expect(GLOBAL_VOICE_RECENT_MESSAGES_MAX).toBe(SHARED_RECENT_MAX);
    expect(GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS).toBe(SHARED_RECENT_CHARS);
    expect(GLOBAL_VOICE_OVERLAY_MAX_HEIGHT).toBe(SHARED_OVERLAY_MAX_HEIGHT);
    expect(WIN_OVERLAY_MAX_HEIGHT).toBe(580);
    expect(GLOBAL_VOICE_OVERLAY_FALLBACK_MAX_HEIGHT).toBe(480);
    expect(PC_APP_VOICE_CHANNELS.setActiveTarget).toBe(GLOBAL_VOICE_IPC_CHANNELS.setActiveTarget);
    expect(PC_APP_VOICE_CHANNELS.sendToActive).toBe(GLOBAL_VOICE_IPC_CHANNELS.sendToActive);
    expect(PC_APP_VOICE_CHANNELS.ackSendToActive).toBe(GLOBAL_VOICE_IPC_CHANNELS.ackSendToActive);

    const testDir = dirname(fileURLToPath(import.meta.url));
    const preload = readFileSync(resolve(testDir, '../src/preload.cts'), 'utf8');
    expect(preload).toContain(PC_APP_VOICE_CHANNELS.setActiveTarget);
    expect(preload).toContain(PC_APP_VOICE_CHANNELS.sendToActive);
    expect(preload).toContain(PC_APP_VOICE_CHANNELS.ackSendToActive);

    const ultraLongCjk = '测试超长连续中文语音输入无空格不断行也不截断显示内容'.repeat(30);
    const workArea = { x: 0, y: 0, width: 1440, height: 900 };
    const expandedLayout = computeWinOverlayLayout(ultraLongCjk, workArea, {
      hasFooterHint: true,
      hasActiveSession: true,
      previewExpanded: true,
      recentMessages: [
        { role: 'user', text: 'msg1' },
        { role: 'assistant', text: 'reply1' },
        { role: 'user', text: 'msg2' },
        { role: 'assistant', text: 'reply2' },
        { role: 'assistant', text: 'reply3' },
      ],
    });
    expect(expandedLayout.width).toBe(WIN_OVERLAY_MAX_WIDTH);
    expect(expandedLayout.height).toBeGreaterThan(220);
    expect(expandedLayout.height).toBeLessThanOrEqual(580);
    expect(expandedLayout.contextMaxHeight).toBeGreaterThan(60);
    expect(expandedLayout.textMaxHeight).toBeGreaterThan(80);
    expect(computeWinOverlayLayout(ultraLongCjk, null).height).toBeLessThanOrEqual(480);

    const normalized = normalizeGlobalVoiceActiveTarget({
      serverId: 'srv-1',
      serverName: 'Work',
      sessionName: 'deck_proj_brain',
      label: 'Brain',
      isSub: false,
      state: 'waiting',
      recentMessages: [
        { role: 'user', text: '1' },
        { role: 'assistant', text: '2' },
        { role: 'user', text: '3' },
        { role: 'assistant', text: '4' },
        { role: 'user', text: '5' },
        { role: 'assistant', text: '6'.repeat(500) },
      ],
    });
    expect(normalized?.recentMessages).toHaveLength(5);
    expect(normalized?.recentMessages[0]?.text).toBe('2');
    expect(normalized?.recentMessages[4]?.text.length).toBe(360);
  });

  it('handles Scheme A hotkeys: dictation_state sync, Space paste, single-Tab preview without stopping, double-Tab sendToActive, Esc cancel, and restart resync', async () => {
    const userDataDir = makeTempDir('imcodes-gv-scheme-a-');
    const helpers: FakeHelperProcess[] = [];
    const spawnHelper = vi.fn((_bin: string, args: string[]) => {
      const h = createFakeHelper();
      helpers.push(h);
      void args;
      return h.proc;
    });
    const runPasteHelper = vi.fn(async () => '{"type":"ok"}\n');
    const sendToActiveSession = vi.fn(async (req: { requestId: string; text: string; target: GlobalVoiceActiveTarget | null }) => {
      if (!req.target) {
        return { ok: false, error: 'no_active_session' };
      }
      return {
        ok: true,
        sessionLabel: req.target.label,
      };
    });
    const onSendToActiveSuccess = vi.fn();
    const onSendToActiveFallback = vi.fn();

    let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
    const stopListening = vi.fn(async () => {
      capturedOnEvent?.({ type: 'end' });
    });
    const startListening = vi.fn(async (opts?: { onEvent?: (e: PcAppVoiceEvent) => void }) => {
      capturedOnEvent = opts?.onEvent;
      return { ok: true };
    });

    let clock = 10_000;
    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'zh-CN',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: { startListening, stopListening },
      spawnHelper,
      runPasteHelper,
      sendToActiveSession,
      onSendToActiveSuccess,
      onSendToActiveFallback,
      now: () => clock,
    });

    const targetMain: GlobalVoiceActiveTarget = {
      serverId: 'srv-1',
      serverName: 'MainSrv',
      sessionName: 'deck_app_brain',
      label: 'Brain',
      isSub: false,
      state: 'running',
      recentMessages: [
        { role: 'user', text: 'Question 1' },
        { role: 'assistant', text: 'Answer 1' },
        { role: 'assistant', text: 'Answer 2' },
      ],
    };
    controller.setActiveTarget(targetMain);
    controller.start();

    const hotkey1 = helpers[0]!;
    expect(hotkey1.stdinLines).toContain(JSON.stringify({ cmd: 'dictation_state', active: false }));

    // 1. Start dictation -> syncs active:true; Space pastes without Enter & resets active:false
    hotkey1.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hotkey1.stdinLines).toContain(JSON.stringify({ cmd: 'dictation_state', active: true }));
    capturedOnEvent?.({ type: 'start' });
    const overlay1 = helpers[1]!;
    const longSpoken = '这是一段很长的中文测试语音内容'.repeat(25);
    capturedOnEvent?.({ type: 'result', text: longSpoken, isFinal: false });
    const overlayPayloads = overlay1.stdinLines.map((l) => JSON.parse(l));
    const lastOverlayShow = [...overlayPayloads].reverse().find((p) => p.cmd === 'show');
    expect(lastOverlayShow.text).toBe(longSpoken);
    expect(lastOverlayShow.activeSession.label).toBe('Brain');
    expect(lastOverlayShow.previewExpanded).toBe(false);

    hotkey1.stdout.write('{"type":"confirm_space"}\n');
    await new Promise((r) => setTimeout(r, 15));
    expect(stopListening).toHaveBeenCalledTimes(1);
    expect(runPasteHelper).toHaveBeenCalledWith('/usr/local/bin/imcodes-speech', ['paste', '--stdin'], longSpoken);
    expect(hotkey1.stdinLines[hotkey1.stdinLines.length - 1]).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));

    // 2. Restart dictation -> single Tab toggles previewExpanded WITHOUT stopping listening -> live target update refreshes overlay -> double Tab sends to active session
    hotkey1.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: '发给当前子会话', isFinal: true });

    clock += 1_000;
    hotkey1.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(stopListening).toHaveBeenCalledTimes(1); // still listening!
    let latestShow = JSON.parse(overlay1.stdinLines[overlay1.stdinLines.length - 1]!);
    expect(latestShow.previewExpanded).toBe(true);
    expect(latestShow.recentMessages).toHaveLength(3);

    // Live active target switch while listening updates overlay immediately
    controller.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'MainSrv',
      sessionName: 'deck_sub_w1',
      label: 'Worker 1',
      isSub: true,
      state: 'waiting',
      recentMessages: [{ role: 'assistant', text: 'Waiting on your choice' }],
    });
    latestShow = JSON.parse(overlay1.stdinLines[overlay1.stdinLines.length - 1]!);
    expect(latestShow.activeSession.label).toBe('Worker 1');
    expect(latestShow.activeSession.state).toBe('waiting');

    // Second Tab within <=300ms (after resetting single tap preview timing >300ms first)
    clock += 500;
    hotkey1.stdout.write('{"type":"tab_press"}\n'); // collapses preview
    await new Promise((r) => setTimeout(r, 10));
    clock += GLOBAL_VOICE_TAB_DOUBLE_TAP_MS - 50;
    hotkey1.stdout.write('{"type":"tab_press"}\n'); // double-tap sends!
    await new Promise((r) => setTimeout(r, 20));

    expect(stopListening).toHaveBeenCalledTimes(2);
    expect(runPasteHelper).toHaveBeenCalledTimes(1); // NOT pasted on double-Tab!
    expect(sendToActiveSession).toHaveBeenCalledTimes(1);
    expect(sendToActiveSession.mock.calls[0]![0]).toMatchObject({
      text: '发给当前子会话',
      target: { sessionName: 'deck_sub_w1', label: 'Worker 1', isSub: true },
    });
    expect(onSendToActiveSuccess).toHaveBeenCalledWith('发给当前子会话', 'Worker 1');
    expect(hotkey1.stdinLines[hotkey1.stdinLines.length - 1]).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));

    // 3. Esc cancels cleanly without paste or send, and no-active-session double-Tab preserves text via fallback
    hotkey1.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'should be cancelled', isFinal: false });
    hotkey1.stdout.write('{"type":"cancel_esc"}\n');
    await new Promise((r) => setTimeout(r, 15));
    expect(stopListening).toHaveBeenLastCalledWith({ abort: true });
    expect(runPasteHelper).toHaveBeenCalledTimes(1);
    expect(sendToActiveSession).toHaveBeenCalledTimes(1);
    expect(hotkey1.stdinLines[hotkey1.stdinLines.length - 1]).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));

    // No active session double-Tab triggers fallback (clipboard safety)
    controller.setActiveTarget(null);
    hotkey1.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'preserve me', isFinal: true });
    clock += 1_000;
    hotkey1.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hotkey1.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 20));
    expect(onSendToActiveFallback).toHaveBeenCalledWith('preserve me', 'no_active_session');

    // Hotkey helper crash restart resyncs dictation_state while listening
    vi.useFakeTimers();
    try {
      hotkey1.stdout.write('{"type":"double_tap"}\n');
      await vi.advanceTimersByTimeAsync(10);
      hotkey1.emitExit(1);
      await vi.advanceTimersByTimeAsync(1_600);
      const restartedHotkey = helpers[helpers.length - 1]!;
      expect(restartedHotkey).not.toBe(hotkey1);
      expect(restartedHotkey.stdinLines).toContain(JSON.stringify({ cmd: 'dictation_state', active: true }));
    } finally {
      vi.useRealTimers();
    }

    await controller.dispose();
  });

  it('re-audit P0 regressions: UTF-8 chunk split, surrogate boundaries, collapsed assistant-only, starting lock/abort/rejection, target snapshot, and zero hardcoded role text', async () => {
    const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

    // 1. Surrogate-safe slicing + shared parity
    expect(GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS).toBe(SHARED_SEND_ACK_TIMEOUT_MS);
    const label127PlusEmoji = `${'a'.repeat(127)}\u{1F680}tail`;
    const msg358CjkPlusEmoji = `${'汉'.repeat(358)}\u{1F680}尾文`;
    expect(hasLoneSurrogate(sharedTruncateUnicodeSafe(msg358CjkPlusEmoji, 360, '…'))).toBe(false);
    expect(sharedTruncateUnicodeSafe(msg358CjkPlusEmoji, 360, '…').length).toBeLessThanOrEqual(360);
    expect(hasLoneSurrogate(sliceUnicodeSafe(label127PlusEmoji, 128))).toBe(false);
    expect(sliceUnicodeSafe(label127PlusEmoji, 128)).toBe('a'.repeat(127));
    expect(stripLoneSurrogates('hi\uD83Dthere\uDC00!')).toBe('hithere!');

    const normalizedSurrogate = normalizeGlobalVoiceActiveTarget({
      serverId: 'srv-1',
      serverName: `${'s'.repeat(127)}\u{1F680}`,
      sessionName: 'deck_app_brain',
      label: `${'x'.repeat(127)}\u{1F680}`,
      isSub: false,
      state: 'idle',
      recentMessages: [
        { role: 'assistant', text: msg358CjkPlusEmoji },
        { role: 'user', text: 'bad\uD83Dtext' },
      ],
    });
    expect(hasLoneSurrogate(normalizedSurrogate!.label)).toBe(false);
    expect(hasLoneSurrogate(normalizedSurrogate!.serverName)).toBe(false);
    expect(hasLoneSurrogate(normalizedSurrogate!.recentMessages[0]!.text)).toBe(false);
    expect(normalizedSurrogate!.recentMessages[1]!.text).toBe('badtext');

    // 2. Multi-byte UTF-8 split at 65535-byte boundary in voice-ipc stdout + in-app preemption emits end to global onEvent
    const voiceDir = makeTempDir('imcodes-gv-utf8-');
    const spawnChildren: FakeHelperProcess[] = [];
    const voiceEvents: PcAppVoiceEvent[] = [];
    const voiceCtrl = createPcAppVoiceController({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: voiceDir,
      speechHelperPath: '/Applications/IM.codes.app/Contents/Resources/imcodes-speech',
      isMainWebContents: () => true,
      getCurrentTrustedOrigin: () => 'https://app.im.codes',
      getActiveOrigin: () => 'https://app.im.codes',
      getTrustedOrigins: () => new Set(['https://app.im.codes']),
      getSenderUrl: () => 'https://app.im.codes/',
      sendToRenderer: () => {},
      getMediaAccessStatus: () => 'granted',
      askForMediaAccess: async () => true,
      runHelperAsync: async () => JSON.stringify({ mic: 'authorized', speech: 'authorized', speechAvailable: true }),
      isMlxSupported: async () => false,
      spawnHelper: () => {
        const h = createFakeHelper();
        spawnChildren.push(h);
        return h.proc;
      },
    });
    const bigText = `${'你'.repeat(21_844)}好🚀测试结尾`;
    const fullLineBuf = Buffer.from(`${JSON.stringify({ type: 'result', text: bigText, isFinal: true })}\n`, 'utf8');
    const splitPoint = 65535;
    expect((fullLineBuf[splitPoint]! & 0b1100_0000) === 0b1000_0000).toBe(true);

    const startGlobalRes = await voiceCtrl.startListening({
      source: 'global',
      onEvent: (ev) => voiceEvents.push(ev),
    });
    expect(startGlobalRes).toEqual({ ok: true });
    expect(spawnChildren).toHaveLength(1);
    spawnChildren[0]!.stdout.write(fullLineBuf.subarray(0, splitPoint));
    spawnChildren[0]!.stdout.write(fullLineBuf.subarray(splitPoint));
    await new Promise((r) => setTimeout(r, 15));
    const resEv = voiceEvents.find((e) => e.type === 'result') as Extract<PcAppVoiceEvent, { type: 'result' }> | undefined;
    expect(resEv?.text).toBe(bigText);
    expect(resEv?.text).not.toContain('\uFFFD');

    // In-app startListening preempting active global child emits { type: 'end' } to global callback
    const preemptRes = await voiceCtrl.startListening({ source: 'in-app' });
    expect(preemptRes).toEqual({ ok: true });
    expect(voiceEvents.some((e) => e.type === 'end')).toBe(true);
    await voiceCtrl.dispose();

    // 3. Collapsed context MUST hide when only user messages exist, and Windows HTML + Swift omit hardcoded You/AI fallbacks
    const userOnlyCollapsed = computeWinOverlayLayout('dictating', { x: 0, y: 0, width: 1280, height: 800 }, {
      hasFooterHint: true,
      hasActiveSession: true,
      previewExpanded: false,
      recentMessages: [{ role: 'user', text: 'Only user message should stay hidden when collapsed' }],
    });
    expect(userOnlyCollapsed.contextMaxHeight).toBe(0);

    const html = decodeURIComponent(buildWinOverlayDataUri(null).replace('data:text/html;charset=utf-8,', ''));
    expect(html).not.toContain("'You'");
    expect(html).not.toContain("'AI'");
    expect(html).toContain('roleLabel');

    const testDir = dirname(fileURLToPath(import.meta.url));
    const swift = readFileSync(resolve(testDir, '../native/imcodes-speech.swift'), 'utf8');
    expect(swift).not.toContain('role == "user" ? "You" : "AI"');
    expect(swift).not.toContain('?? messages.last');

    // 4. Starting-state single-action lock, immediate dictation_state release, rejection/abort safety, and null->A snapshot isolation
    const userDataDir = makeTempDir('imcodes-gv-rework-p0-');
    const helpers: FakeHelperProcess[] = [];
    let currentOnEvent: ((ev: PcAppVoiceEvent) => void) | undefined;
    let resolveStart: ((v: { ok: boolean }) => void) | null = null;
    let rejectStart: ((e: Error) => void) | null = null;
    let resolveStop: (() => void) | null = null;
    let stopCalls = 0;

    const sendToActiveSession = vi.fn(async (req: { requestId: string; text: string; target: GlobalVoiceActiveTarget | null }) => (
      req.target ? { ok: true, sessionLabel: req.target.label } : { ok: false, error: 'no_active_session' }
    ));
    const runPasteHelper = vi.fn(async () => '{"type":"ok"}\n');
    const onError = vi.fn();
    const onSendToActiveFallback = vi.fn();

    let clock = 50_000;
    const ctrl = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: vi.fn((opts?: { onEvent?: (e: PcAppVoiceEvent) => void }) => new Promise<{ ok: boolean }>((res, rej) => {
          currentOnEvent = opts?.onEvent;
          resolveStart = res;
          rejectStart = rej;
        })),
        stopListening: vi.fn(async () => {
          stopCalls += 1;
          await new Promise<void>((res) => {
            resolveStop = res;
          });
        }),
      },
      spawnHelper: () => {
        const h = createFakeHelper();
        helpers.push(h);
        return h.proc;
      },
      runPasteHelper,
      sendToActiveSession,
      onSendToActiveFallback,
      onError,
      now: () => clock,
    });
    ctrl.start();
    const hk = helpers[0]!;

    // 4a. Confirm Space while in starting (before ready AND before startListening resolves): releases dictation_state immediately and runs stop ONCE
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: true }));
    currentOnEvent?.({ type: 'result', text: 'early confirm text', isFinal: true });
    hk.stdout.write('{"type":"confirm_space"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));
    expect(stopCalls).toBe(0);
    // Second Space ignored
    hk.stdout.write('{"type":"confirm_space"}\n');
    currentOnEvent?.({ type: 'ready' });
    expect(stopCalls).toBe(0);
    resolveStart!({ ok: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(stopCalls).toBe(1);
    resolveStop!();
    await new Promise((r) => setTimeout(r, 15));
    expect(runPasteHelper).toHaveBeenCalledTimes(1);

    // 4b. Double-Tab with activeTarget=null, then setActiveTarget(sessionA) arrives while stopListening is draining -> MUST fallback, NEVER send to sessionA
    ctrl.setActiveTarget(null);
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    resolveStart!({ ok: true });
    currentOnEvent?.({ type: 'start' });
    currentOnEvent?.({ type: 'result', text: 'must stay preserved', isFinal: true });
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 10));
    // Switch target to sessionA mid-drain
    ctrl.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'Srv',
      sessionName: 'deck_late_opened',
      label: 'Late Session',
      isSub: false,
      state: 'idle',
      recentMessages: [],
    });
    resolveStop!();
    await new Promise((r) => setTimeout(r, 15));
    expect(sendToActiveSession).not.toHaveBeenCalled();
    expect(onSendToActiveFallback).toHaveBeenCalledWith('must stay preserved', 'no_active_session');

    // 4c. startListening rejection releases hotkeys and allows subsequent start
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    rejectStart!(new Error('boom_start'));
    await new Promise((r) => setTimeout(r, 15));
    expect(onError).toHaveBeenCalledWith('start_failed', 'boom_start');
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));

    // Can restart cleanly after rejection & hung abort releases hotkeys immediately before stopListening finishes
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: true }));
    resolveStart!({ ok: true });
    currentOnEvent?.({ type: 'start' });
    hk.stdout.write('{"type":"cancel_esc"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));
    resolveStop?.();

    await ctrl.dispose();
  });
});
