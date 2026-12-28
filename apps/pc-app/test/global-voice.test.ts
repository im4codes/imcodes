import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import {
  buildVoiceHudHintItems,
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
  planWinOverlayFooterRows,
  resolveGlobalVoiceOverlayIconPath,
  sliceUnicodeSafe,
  stripLoneSurrogates,
  WIN_OVERLAY_HEIGHT,
  WIN_OVERLAY_MAX_HEIGHT,
  WIN_OVERLAY_MAX_WIDTH,
  WIN_OVERLAY_MIN_ACTIVE_WIDTH,
  WIN_OVERLAY_SPLIT_MAX_WIDTH,
  WIN_OVERLAY_WIDTH,
  type GlobalVoiceActiveTarget,
} from '../src/global-voice.js';
import { PC_APP_LOCALES, tPcApp } from '../src/i18n.js';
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
  stderr: PassThrough;
  stdinLines: string[];
  killCalls: Array<NodeJS.Signals | number | undefined>;
  emitExit: (code?: number | null) => void;
  emitClose: (code?: number | null) => void;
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
    stderr,
    stdinLines,
    killCalls,
    emitExit: (code = 0) => {
      emitter.emit('exit', code, null);
    },
    emitClose: (code = 0) => {
      emitter.emit('close', code, null);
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
    expect(body).toContain('private let maxSplitPanelWidth: CGFloat = 820');
    expect(body).toContain('private let maxPanelHeightCap: CGFloat = 580');
    expect(body).toContain('leftPaneView');
    expect(body).toContain('dividerView');
    expect(body).toContain('rightPaneView');
    expect(body).toContain('recentContextTitleLabel');
    expect(body).toContain('dictationBoxView');
    expect(body).toContain('dictationScrollView');
    expect(body).toContain('dictationTextView');
    expect(body).toContain('contextScrollView');
    expect(body).toContain('contextFadeMaskLayer');
    expect(body).toContain('CAGradientLayer');
    expect(body).toContain('sessionPillView');
    expect(body).toContain('let cellPad: CGFloat = 6.0');
    expect(body).toContain('hintBadgesContainer');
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
    expect(hotkeySection).toContain('getppid()');
    expect(hotkeySection).toContain('foregroundAppHandled');
    expect(hotkeySection).toContain('NSWorkspace.shared.frontmostApplication?.processIdentifier == coordinator.parentPid');
    expect(hotkeySection).toContain('NSEvent.addGlobalMonitorForEvents');
    const fallbackSection = swift.slice(swift.indexOf('Graceful read-only fallback when Accessibility is not yet granted'), swift.indexOf('signal(SIGTERM, SIG_IGN)'));
    expect(fallbackSection).toContain('coordinator.isDictationActive()');
    expect(fallbackSection).toContain('!event.isARepeat');
    expect(fallbackSection).toContain('NSWorkspace.shared.frontmostApplication?.processIdentifier != coordinator.parentPid');
    expect(fallbackSection).toContain('tab_press');
    expect(fallbackSection).toContain('confirm_space');
    expect(fallbackSection).toContain('cancel_esc');

    const cppPath = resolve(testDir, '../native/win/imcodes-speech-win.cpp');
    const cpp = readFileSync(cppPath, 'utf8');
    expect(cpp).toContain('g_dictation_active');
    expect(cpp).toContain('g_parent_pid');
    expect(cpp).toContain('find_parent_process_id');
    expect(cpp).toContain('is_parent_foreground_window');
    expect(cpp).toContain('foreground_app_handled');
    expect(cpp).toContain('is_down && !key_state.down && is_parent_foreground_window()');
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
    expect(PC_APP_VOICE_CHANNELS.setEnginePreference).toBe(GLOBAL_VOICE_IPC_CHANNELS.setEnginePreference);
    expect(PC_APP_VOICE_CHANNELS.globalDictationCommand).toBe(GLOBAL_VOICE_IPC_CHANNELS.globalDictationCommand);
    expect(PC_APP_VOICE_CHANNELS.globalDictationEvent).toBe(GLOBAL_VOICE_IPC_CHANNELS.globalDictationEvent);
    expect(PC_APP_VOICE_CHANNELS.ackGlobalDictation).toBe(GLOBAL_VOICE_IPC_CHANNELS.ackGlobalDictation);

    const testDir = dirname(fileURLToPath(import.meta.url));
    const preload = readFileSync(resolve(testDir, '../src/preload.cts'), 'utf8');
    expect(preload).toContain(PC_APP_VOICE_CHANNELS.setActiveTarget);
    expect(preload).toContain(PC_APP_VOICE_CHANNELS.sendToActive);
    expect(preload).toContain(PC_APP_VOICE_CHANNELS.ackSendToActive);
    // New delegation channels live canonically in shared/pc-voice-global.ts and are injected into dist/src/preload.cjs at build time.
    expect(preload).not.toContain(GLOBAL_VOICE_IPC_CHANNELS.setEnginePreference);
    expect(preload).not.toContain(GLOBAL_VOICE_IPC_CHANNELS.globalDictationCommand);
    expect(preload).not.toContain(GLOBAL_VOICE_IPC_CHANNELS.globalDictationEvent);
    expect(preload).not.toContain(GLOBAL_VOICE_IPC_CHANNELS.ackGlobalDictation);
    expect(preload).toContain('__IMCODES_SHARED_GLOBAL_VOICE_SET_ENGINE_PREFERENCE__');
    expect(preload).toContain('__IMCODES_SHARED_GLOBAL_VOICE_GLOBAL_DICTATION_COMMAND__');
    expect(preload).toContain('__IMCODES_SHARED_GLOBAL_VOICE_GLOBAL_DICTATION_EVENT__');
    expect(preload).toContain('__IMCODES_SHARED_GLOBAL_VOICE_ACK_GLOBAL_DICTATION__');
    const builtPreloadPath = resolve(testDir, '../dist/src/preload.cjs');
    if (existsSync(builtPreloadPath)) {
      const builtPreload = readFileSync(builtPreloadPath, 'utf8');
      expect(builtPreload).toContain(GLOBAL_VOICE_IPC_CHANNELS.setEnginePreference);
      expect(builtPreload).toContain(GLOBAL_VOICE_IPC_CHANNELS.globalDictationCommand);
      expect(builtPreload).toContain(GLOBAL_VOICE_IPC_CHANNELS.globalDictationEvent);
      expect(builtPreload).toContain(GLOBAL_VOICE_IPC_CHANNELS.ackGlobalDictation);
      expect(builtPreload).not.toContain('__IMCODES_SHARED_GLOBAL_VOICE_');
    }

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
    expect(expandedLayout.width).toBe(WIN_OVERLAY_SPLIT_MAX_WIDTH);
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

  it('enforces surrogate-safe slicing, UTF-8 65535-byte chunk decode, and in-app preemption end event', async () => {
    const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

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

    const preemptRes = await voiceCtrl.startListening({ source: 'in-app' });
    expect(preemptRes).toEqual({ ok: true });
    expect(voiceEvents.some((e) => e.type === 'end')).toBe(true);
    await voiceCtrl.dispose();
  });

  it('hides collapsed context when only user messages exist and omits hardcoded role fallbacks', () => {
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
  });

  it('locks single starting action, releases hotkeys on abort/rejection, and preserves null->A snapshot isolation', async () => {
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

    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: true }));
    currentOnEvent?.({ type: 'result', text: 'early confirm text', isFinal: true });
    hk.stdout.write('{"type":"confirm_space"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));
    expect(stopCalls).toBe(0);
    hk.stdout.write('{"type":"confirm_space"}\n');
    currentOnEvent?.({ type: 'ready' });
    expect(stopCalls).toBe(0);
    resolveStart!({ ok: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(stopCalls).toBe(1);
    resolveStop!();
    await new Promise((r) => setTimeout(r, 15));
    expect(runPasteHelper).toHaveBeenCalledTimes(1);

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

    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 10));
    rejectStart!(new Error('boom_start'));
    await new Promise((r) => setTimeout(r, 15));
    expect(onError).toHaveBeenCalledWith('start_failed', 'boom_start');
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));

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

  it('drains trailing stdout 65535-byte split final frames when helper exits BEFORE stdout.end/close across Space, double-Tab, and null-target fallback', async () => {
    const userDataDir = makeTempDir('imcodes-gv-exit-drain-');
    const voiceDir = makeTempDir('imcodes-voice-exit-drain-');
    let speechProc: FakeHelperProcess | null = null;
    let hotkeyProc: FakeHelperProcess | null = null;
    let overlayProc: FakeHelperProcess | null = null;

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
        speechProc = createFakeHelper();
        return speechProc.proc;
      },
    });

    const sendToActiveSession = vi.fn(async (req: { text: string; target: GlobalVoiceActiveTarget | null }) => (
      req.target ? { ok: true, sessionLabel: req.target.label } : { ok: false, error: 'no_active_session' }
    ));
    const runPasteHelper = vi.fn(async () => '{"type":"ok"}\n');
    const onSendToActiveFallback = vi.fn();
    const onError = vi.fn();

    let clock = 80_000;
    const ctrl = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: (opts) => voiceCtrl.startListening(opts),
        stopListening: (opts) => voiceCtrl.stopListening(opts),
      },
      spawnHelper: (_bin, args) => {
        const h = createFakeHelper();
        if (args[0] === 'hotkey') hotkeyProc = h;
        else if (args[0] === 'overlay') overlayProc = h;
        return h.proc;
      },
      runPasteHelper,
      sendToActiveSession,
      onSendToActiveFallback,
      onError,
      now: () => clock,
    });
    ctrl.start();
    const hk = hotkeyProc!;
    const expectedTail = `${'汉'.repeat(22_000)}🚀完`;
    expect(expectedTail.length).toBe(22_003);
    const fullLineBuf = Buffer.from(`${JSON.stringify({ type: 'result', text: expectedTail, isFinal: true })}\n`, 'utf8');
    const splitPoint = 65535;
    expect((fullLineBuf[splitPoint]! & 0b1100_0000) === 0b1000_0000).toBe(true);

    // Control order: stdout.end() BEFORE exit(0) on double-Tab null-target fallback
    ctrl.setActiveTarget(null);
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p1 = speechProc!;
    p1.stdout.write('{"type":"start"}\n{"type":"result","text":"短中间片段","isFinal":false}\n');
    await new Promise((r) => setTimeout(r, 15));
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 15));
    p1.stdout.write(fullLineBuf.subarray(0, splitPoint));
    p1.stdout.write(fullLineBuf.subarray(splitPoint));
    p1.stdout.write('{"type":"end"}\n');
    p1.stdout.end();
    p1.stderr.end();
    p1.emitExit(0);
    p1.emitClose(0);
    await new Promise((r) => setTimeout(r, 25));
    expect(onSendToActiveFallback).toHaveBeenCalledTimes(1);
    expect(onSendToActiveFallback).toHaveBeenLastCalledWith(expectedTail, 'no_active_session');

    // Counterexample order (exit(0) BEFORE trailing chunk + stdout.end + close) for null-target fallback
    onSendToActiveFallback.mockClear();
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p2 = speechProc!;
    p2.stdout.write('{"type":"start"}\n{"type":"result","text":"短中间片段","isFinal":false}\n');
    await new Promise((r) => setTimeout(r, 15));
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 15));
    p2.stdout.write(fullLineBuf.subarray(0, splitPoint));
    p2.emitExit(0);
    await new Promise((r) => setTimeout(r, 5));
    expect(onSendToActiveFallback).not.toHaveBeenCalled();
    p2.stdout.write(fullLineBuf.subarray(splitPoint));
    p2.stdout.write('{"type":"end"}\n');
    p2.stdout.end();
    p2.stderr.end();
    p2.emitClose(0);
    await new Promise((r) => setTimeout(r, 25));
    expect(onSendToActiveFallback).toHaveBeenCalledTimes(1);
    expect(onSendToActiveFallback).toHaveBeenLastCalledWith(expectedTail, 'no_active_session');
    const overlayShownTexts = overlayProc!.stdinLines
      .map((line) => JSON.parse(line) as { cmd?: string; text?: string })
      .filter((msg) => msg.cmd === 'show' && typeof msg.text === 'string' && msg.text.length > 0)
      .map((msg) => msg.text!);
    expect(overlayShownTexts).toContain(expectedTail);

    // Counterexample order (exit(0) FIRST) for double-Tab send to active session AND Space paste
    ctrl.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'Srv',
      sessionName: 'deck_app_brain',
      label: 'App Brain',
      isSub: false,
      state: 'idle',
      recentMessages: [],
    });
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p3 = speechProc!;
    p3.stdout.write('{"type":"start"}\n{"type":"result","text":"短中间片段","isFinal":false}\n');
    await new Promise((r) => setTimeout(r, 15));
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 15));
    p3.stdout.write(fullLineBuf.subarray(0, splitPoint));
    p3.emitExit(0);
    await new Promise((r) => setTimeout(r, 5));
    p3.stdout.write(fullLineBuf.subarray(splitPoint));
    p3.stdout.write('{"type":"end"}\n');
    p3.stdout.end();
    p3.stderr.end();
    p3.emitClose(0);
    await new Promise((r) => setTimeout(r, 25));
    expect(sendToActiveSession).toHaveBeenCalledTimes(1);
    expect(sendToActiveSession.mock.calls[0]![0]).toMatchObject({ text: expectedTail });

    // Space paste with exit(0) FIRST
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p4 = speechProc!;
    p4.stdout.write('{"type":"start"}\n{"type":"result","text":"短中间片段","isFinal":false}\n');
    await new Promise((r) => setTimeout(r, 15));
    hk.stdout.write('{"type":"confirm_space"}\n');
    await new Promise((r) => setTimeout(r, 15));
    p4.stdout.write(fullLineBuf.subarray(0, splitPoint));
    p4.emitExit(0);
    await new Promise((r) => setTimeout(r, 5));
    p4.stdout.write(fullLineBuf.subarray(splitPoint));
    p4.stdout.end();
    p4.stderr.end();
    p4.emitClose(0);
    await new Promise((r) => setTimeout(r, 25));
    expect(runPasteHelper).toHaveBeenCalledTimes(1);
    expect(runPasteHelper).toHaveBeenCalledWith('/usr/local/bin/imcodes-speech', ['paste', '--stdin'], expectedTail);
    expect(onError).not.toHaveBeenCalled();

    await ctrl.dispose();
    await voiceCtrl.dispose();
  });

  it('preserves confirmed text for single clipboard fallback without accidental send or double alerts on non-zero exit and error->end', async () => {
    const userDataDir = makeTempDir('imcodes-gv-err-fallback-');
    const voiceDir = makeTempDir('imcodes-voice-err-fallback-');
    let speechProc: FakeHelperProcess | null = null;
    let hotkeyProc: FakeHelperProcess | null = null;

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
        speechProc = createFakeHelper();
        return speechProc.proc;
      },
    });

    const sendToActiveSession = vi.fn(async () => ({ ok: true, sessionLabel: 'App Brain' }));
    const onSendToActiveFallback = vi.fn();
    const onError = vi.fn();
    let clock = 90_000;

    const ctrl = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'en',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        startListening: (opts) => voiceCtrl.startListening(opts),
        stopListening: (opts) => voiceCtrl.stopListening(opts),
      },
      spawnHelper: (_bin, args) => {
        const h = createFakeHelper();
        if (args[0] === 'hotkey') hotkeyProc = h;
        return h.proc;
      },
      runPasteHelper: vi.fn(async () => '{"type":"ok"}\n'),
      sendToActiveSession,
      onSendToActiveFallback,
      onError,
      now: () => clock,
    });
    ctrl.start();
    const hk = hotkeyProc!;

    // 1. Null-target double-Tab + helper exit(1) during draining -> clipboard fallback ONCE, no double onError, clean restart
    ctrl.setActiveTarget(null);
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p1 = speechProc!;
    p1.stdout.write('{"type":"start"}\n{"type":"result","text":"已识别片段","isFinal":false}\n');
    await new Promise((r) => setTimeout(r, 15));
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 15));
    expect(hk.stdinLines.at(-1)).toBe(JSON.stringify({ cmd: 'dictation_state', active: false }));
    p1.stdout.end();
    p1.stderr.write('exit failure');
    p1.stderr.end();
    p1.emitExit(1);
    p1.emitClose(1);
    await new Promise((r) => setTimeout(r, 25));
    expect(sendToActiveSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onSendToActiveFallback).toHaveBeenCalledTimes(1);
    expect(onSendToActiveFallback).toHaveBeenCalledWith('已识别片段', 'no_active_session');

    // 2. Active-target double-Tab + helper error -> end during draining -> fallback ONCE with send_failed, NEVER sends!
    onSendToActiveFallback.mockClear();
    ctrl.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'Srv',
      sessionName: 'deck_app_brain',
      label: 'App Brain',
      isSub: false,
      state: 'idle',
      recentMessages: [],
    });
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p2 = speechProc!;
    p2.stdout.write('{"type":"start"}\n{"type":"result","text":"第二段完整识别","isFinal":false}\n');
    await new Promise((r) => setTimeout(r, 15));
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 15));
    p2.stdout.write('{"type":"error","code":"audio_capture_failed","message":"mic died"}\n{"type":"end"}\n');
    p2.stdout.end();
    p2.stderr.end();
    p2.emitExit(0);
    p2.emitClose(0);
    await new Promise((r) => setTimeout(r, 25));
    expect(sendToActiveSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onSendToActiveFallback).toHaveBeenCalledTimes(1);
    expect(onSendToActiveFallback).toHaveBeenCalledWith('第二段完整识别', 'send_failed', 'App Brain', 'mic died');

    // 3. Esc cancel still discards text cleanly without fallback, and next recording starts with empty buffer
    onSendToActiveFallback.mockClear();
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p3 = speechProc!;
    p3.stdout.write('{"type":"start"}\n{"type":"result","text":"cancelled text","isFinal":false}\n');
    await new Promise((r) => setTimeout(r, 15));
    hk.stdout.write('{"type":"cancel_esc"}\n');
    await new Promise((r) => setTimeout(r, 15));
    expect(onSendToActiveFallback).not.toHaveBeenCalled();
    expect(sendToActiveSession).not.toHaveBeenCalled();

    // 4. Clean restart sends only new utterance text (zero cross-recording leakage)
    hk.stdout.write('{"type":"double_tap"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const p4 = speechProc!;
    p4.stdout.write('{"type":"start"}\n{"type":"result","text":"fresh text","isFinal":true}\n');
    await new Promise((r) => setTimeout(r, 15));
    clock += 1_000;
    hk.stdout.write('{"type":"tab_press"}\n');
    clock += 100;
    hk.stdout.write('{"type":"tab_press"}\n');
    await new Promise((r) => setTimeout(r, 15));
    p4.stdout.write('{"type":"end"}\n');
    p4.stdout.end();
    p4.stderr.end();
    p4.emitExit(0);
    p4.emitClose(0);
    await new Promise((r) => setTimeout(r, 25));
    expect(sendToActiveSession).toHaveBeenCalledTimes(1);
    expect(sendToActiveSession.mock.calls[0]![0]).toMatchObject({ text: 'fresh text' });

    await ctrl.dispose();
    await voiceCtrl.dispose();
  });

  it('prevents stop timeout from preempting already-exited helper stdio drain across exit(1), exit(0), never-ending stdout, and restart isolation', async () => {
    vi.useFakeTimers();
    try {
      const userDataDir = makeTempDir('imcodes-gv-stop-race-');
      const voiceDir = makeTempDir('imcodes-voice-stop-race-');
      let speechProc: FakeHelperProcess | null = null;
      let hotkeyProc: FakeHelperProcess | null = null;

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
          speechProc = createFakeHelper();
          return speechProc.proc;
        },
      });

      const sendToActiveSession = vi.fn(async (req: { text: string; target: GlobalVoiceActiveTarget | null }) => (
        req.target ? { ok: true, sessionLabel: req.target.label } : { ok: false, error: 'no_active_session' }
      ));
      const onSendToActiveFallback = vi.fn();
      const onError = vi.fn();

      const ctrl = createPcAppGlobalVoice({
        platform: 'darwin',
        userDataDir,
        iconPath: null,
        getLocale: () => 'en',
        getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
        getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
        voice: {
          startListening: (opts) => voiceCtrl.startListening(opts),
          stopListening: (opts) => voiceCtrl.stopListening(opts),
        },
        spawnHelper: (_bin, args) => {
          const h = createFakeHelper();
          if (args[0] === 'hotkey') hotkeyProc = h;
          return h.proc;
        },
        runPasteHelper: vi.fn(async () => '{"type":"ok"}\n'),
        sendToActiveSession,
        onSendToActiveFallback,
        onError,
      });
      ctrl.start();
      ctrl.setActiveTarget({
        serverId: 'srv-1',
        serverName: 'Srv',
        sessionName: 'deck_app_brain',
        label: 'App Brain',
        isSub: false,
        state: 'idle',
        recentMessages: [],
      });
      const hk = hotkeyProc!;
      const expectedTail = `${'汉'.repeat(22_000)}🚀完`;
      const fullLineBuf = Buffer.from(`${JSON.stringify({ type: 'result', text: expectedTail, isFinal: true })}\n`, 'utf8');
      const splitPoint = 65535;

      // Case A: Active target, interim 5 chars, exit(1) at 2170ms (30ms before 2200ms stop limit), remaining chunk + close 55ms later (2225ms)
      hk.stdout.write('{"type":"double_tap"}\n');
      await vi.advanceTimersByTimeAsync(10);
      const p1 = speechProc!;
      p1.stdout.write('{"type":"start"}\n{"type":"result","text":"短中间片段","isFinal":false}\n');
      await vi.advanceTimersByTimeAsync(200);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(100);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(2_170);
      p1.stdout.write(fullLineBuf.subarray(0, splitPoint));
      p1.emitExit(1);
      await vi.advanceTimersByTimeAsync(35); // Past 2200ms stop limit: MUST NOT send partial 5-char fragment!
      expect(sendToActiveSession).not.toHaveBeenCalled();
      expect(onSendToActiveFallback).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20); // 55ms after exit
      p1.stdout.write(fullLineBuf.subarray(splitPoint));
      p1.stdout.write('{"type":"end"}\n');
      p1.stdout.end();
      p1.stderr.end();
      p1.emitClose(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(sendToActiveSession).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onSendToActiveFallback).toHaveBeenCalledTimes(1);
      expect(onSendToActiveFallback).toHaveBeenCalledWith(expectedTail, 'send_failed', 'App Brain', 'helper_exited');

      // Case B: Same timing (exit(0) at 2170ms, trailing chunk 55ms later at 2225ms) -> sends full 22,003-char text cleanly
      onSendToActiveFallback.mockClear();
      hk.stdout.write('{"type":"double_tap"}\n');
      await vi.advanceTimersByTimeAsync(10);
      const p2 = speechProc!;
      p2.stdout.write('{"type":"start"}\n{"type":"result","text":"短中间片段","isFinal":false}\n');
      await vi.advanceTimersByTimeAsync(200);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(100);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(2_170);
      p2.stdout.write(fullLineBuf.subarray(0, splitPoint));
      p2.emitExit(0);
      await vi.advanceTimersByTimeAsync(35);
      expect(sendToActiveSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      p2.stdout.write(fullLineBuf.subarray(splitPoint));
      p2.stdout.write('{"type":"end"}\n');
      p2.stdout.end();
      p2.stderr.end();
      p2.emitClose(0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sendToActiveSession).toHaveBeenCalledTimes(1);
      expect(sendToActiveSession.mock.calls[0]![0]).toMatchObject({ text: expectedTail });
      expect(onSendToActiveFallback).not.toHaveBeenCalled();

      // Case C: exit(0) at 2170ms, stdout NEVER closes -> bounded return at post-exit drain guard with fallback ONCE (zero send)
      sendToActiveSession.mockClear();
      hk.stdout.write('{"type":"double_tap"}\n');
      await vi.advanceTimersByTimeAsync(10);
      const p3 = speechProc!;
      p3.stdout.write('{"type":"start"}\n{"type":"result","text":"断流前最后完整句","isFinal":false}\n');
      await vi.advanceTimersByTimeAsync(200);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(100);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(2_170);
      p3.emitExit(0);
      await vi.advanceTimersByTimeAsync(2_010);
      expect(sendToActiveSession).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onSendToActiveFallback).toHaveBeenCalledTimes(1);
      expect(onSendToActiveFallback).toHaveBeenCalledWith(
        '断流前最后完整句',
        'send_failed',
        'App Brain',
        'Speech helper output stream did not close before drain deadline',
      );

      // Case D: Clean restart isolation after drain_timeout
      onSendToActiveFallback.mockClear();
      hk.stdout.write('{"type":"double_tap"}\n');
      await vi.advanceTimersByTimeAsync(10);
      const p4 = speechProc!;
      p4.stdout.write('{"type":"start"}\n{"type":"result","text":"新会话句子","isFinal":true}\n');
      await vi.advanceTimersByTimeAsync(200);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(100);
      hk.stdout.write('{"type":"tab_press"}\n');
      await vi.advanceTimersByTimeAsync(10);
      p4.stdout.write('{"type":"end"}\n');
      p4.stdout.end();
      p4.stderr.end();
      p4.emitExit(0);
      p4.emitClose(0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sendToActiveSession).toHaveBeenCalledTimes(1);
      expect(sendToActiveSession.mock.calls[0]![0]).toMatchObject({ text: '新会话句子' });

      await ctrl.dispose();
      await voiceCtrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('implements horizontal split-deck layout (Plan C), keycap badges across all 7 locales, and compact collapse when context is hidden', () => {
    const html = decodeURIComponent(buildWinOverlayDataUri(null).replace('data:text/html;charset=utf-8,', ''));
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch).not.toBeNull();

    interface FakeEl {
      id: string;
      tagName: string;
      className: string;
      textContent: string;
      style: Record<string, string>;
      scrollTop: number;
      scrollHeight: number;
      parentElement: FakeEl | null;
      readonly nextElementSibling: FakeEl | null;
      children: FakeEl[];
      appendChild: (child: FakeEl) => FakeEl;
      insertBefore: (node: FakeEl, ref: FakeEl | null) => FakeEl;
      set innerHTML(val: string);
      get innerHTML(): string;
    }

    const elementsById = new Map<string, FakeEl>();
    const makeEl = (tagName: string, id = ''): FakeEl => {
      const el: FakeEl = {
        id,
        tagName,
        className: '',
        textContent: '',
        style: {},
        scrollTop: 0,
        scrollHeight: 120,
        parentElement: null,
        get nextElementSibling() {
          if (!this.parentElement) return null;
          const idx = this.parentElement.children.indexOf(this);
          return idx >= 0 ? (this.parentElement.children[idx + 1] ?? null) : null;
        },
        children: [],
        appendChild(child: FakeEl) {
          if (child.parentElement) {
            child.parentElement.children = child.parentElement.children.filter((c) => c !== child);
          }
          child.parentElement = this;
          this.children.push(child);
          return child;
        },
        insertBefore(node: FakeEl, ref: FakeEl | null) {
          if (node.parentElement) {
            node.parentElement.children = node.parentElement.children.filter((c) => c !== node);
          }
          node.parentElement = this;
          const idx = ref ? this.children.indexOf(ref) : -1;
          if (idx >= 0) {
            this.children.splice(idx, 0, node);
          } else {
            this.children.push(node);
          }
          return node;
        },
        set innerHTML(val: string) {
          if (val === '') {
            for (const c of this.children) c.parentElement = null;
            this.children = [];
            this.textContent = '';
          }
        },
        get innerHTML() {
          return this.children.map((c) => c.textContent).join('');
        },
      };
      if (id) elementsById.set(id, el);
      return el;
    };

    const pillEl = makeEl('div', 'pill');
    const leftPane = makeEl('div', 'left-pane');
    const leftHeader = makeEl('div', 'left-header');
    const dotEl = makeEl('span', 'dot');
    const titleEl = makeEl('div', 'title');
    const sessionPill = makeEl('div', 'session-pill');
    const sessionDot = makeEl('span', 'session-dot');
    const sessionText = makeEl('span', 'session-text');
    const barsEl = makeEl('div', 'bars');
    const liveBox = makeEl('div', 'live-box');
    const textEl = makeEl('div', 'text');
    const footer = makeEl('div', 'footer');
    const rightPane = makeEl('div', 'right-pane');
    const rightHeader = makeEl('div', 'right-header');
    const recentLabel = makeEl('span', 'recent-context-label');
    const contextEl = makeEl('div', 'context');

    pillEl.appendChild(leftPane);
    pillEl.appendChild(rightPane);
    leftPane.appendChild(leftHeader);
    leftPane.appendChild(liveBox);
    leftPane.appendChild(footer);
    leftHeader.appendChild(dotEl);
    leftHeader.appendChild(titleEl);
    leftHeader.appendChild(sessionPill);
    leftHeader.appendChild(barsEl);
    sessionPill.appendChild(sessionDot);
    sessionPill.appendChild(sessionText);
    liveBox.appendChild(textEl);
    rightPane.appendChild(rightHeader);
    rightPane.appendChild(contextEl);
    rightHeader.appendChild(recentLabel);

    const winSandbox: Record<string, unknown> = {
      document: {
        getElementById: (id: string) => elementsById.get(id) ?? null,
        createElement: (tag: string) => makeEl(tag),
      },
    };
    winSandbox.window = winSandbox;
    vm.runInNewContext(scriptMatch![1]!, winSandbox);
    const updateFn = winSandbox.__imcodesWinVoiceOverlayUpdate as (payload: Record<string, unknown>) => void;

    // 1. Split mode with active session + context -> .pill.split, session pill in #right-header, borderless top-faded #context, keycap .kbd badges
    const hintItemsZh = buildVoiceHudHintItems('zh-CN', true, false);
    expect(hintItemsZh.map((h) => h.key)).toEqual(['Space', '2×Tab', 'Tab', 'Esc']);
    updateFn({
      cmd: 'show',
      state: 'listening',
      title: tPcApp('zh-CN', 'voiceHud.listening'),
      text: '正在测试左右分栏工作台显示',
      level: 0.4,
      overlayWidth: 760,
      textMaxHeight: 120,
      contextMaxHeight: 96,
      activeSession: { label: 'cd', state: 'running', stateLabel: tPcApp('zh-CN', 'voiceHud.sessionState.running'), isSub: false },
      noSessionLabel: tPcApp('zh-CN', 'voiceHud.noActiveSession'),
      previewExpanded: false,
      recentMessages: [
        { role: 'assistant', roleLabel: tPcApp('zh-CN', 'voiceHud.role.assistant'), text: '已经完成上一轮语音验证' },
      ],
      recentContextLabel: tPcApp('zh-CN', 'voiceHud.recentContext'),
      hintText: tPcApp('zh-CN', 'voiceHud.hint.withTargetCollapsed'),
      hintItems: hintItemsZh,
    });

    expect(pillEl.className).toBe('pill split');
    expect(sessionPill.parentElement).toBe(rightHeader);
    expect(sessionText.textContent).toBe('cd · 运行中');
    expect(recentLabel.textContent).toBe(tPcApp('zh-CN', 'voiceHud.recentContext'));
    expect(liveBox.className).toBe('live-box');
    const collectKbds = (root: FakeEl): FakeEl[] =>
      root.children.flatMap((c) => (c.tagName === 'kbd' ? [c, ...collectKbds(c)] : collectKbds(c)));
    expect(collectKbds(footer)).toHaveLength(4);
    expect(html).toContain('mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0.32)');
    expect(html).not.toContain('border: 1px solid rgba(148, 163, 184, 0.14)');

    // 2. Collapse back to single-column when no context / user-only collapsed / narrow workArea
    updateFn({
      cmd: 'show',
      state: 'listening',
      title: tPcApp('en', 'voiceHud.listening'),
      text: 'Single column mode',
      level: 0.2,
      overlayWidth: 440,
      textMaxHeight: 80,
      contextMaxHeight: 0,
      activeSession: null,
      noSessionLabel: tPcApp('en', 'voiceHud.noActiveSession'),
      previewExpanded: false,
      recentMessages: [],
      recentContextLabel: tPcApp('en', 'voiceHud.recentContext'),
      hintText: tPcApp('en', 'voiceHud.hint.noTarget'),
      hintItems: buildVoiceHudHintItems('en', false, false),
    });
    expect(pillEl.className).toBe('pill');
    expect(sessionPill.parentElement).toBe(leftHeader);
    expect(barsEl.className).toBe('bars');
    expect(contextEl.parentElement).toBe(leftPane);
    expect(collectKbds(footer)).toHaveLength(2);

    // 2b. Narrow single-column previewExpanded keeps #context inside #left-pane before #live-box, hides #bars on loading, and restores #right-pane on wide split
    updateFn({
      cmd: 'show',
      state: 'loading',
      title: tPcApp('zh-CN', 'voiceHud.loading'),
      text: '窄屏展开上下文与加载态',
      level: 0,
      overlayWidth: 328,
      textMaxHeight: 40,
      contextMaxHeight: 110,
      activeSession: { label: 'cd', state: 'running', stateLabel: tPcApp('zh-CN', 'voiceHud.sessionState.running'), isSub: false },
      noSessionLabel: tPcApp('zh-CN', 'voiceHud.noActiveSession'),
      previewExpanded: true,
      recentMessages: [
        { role: 'user', roleLabel: tPcApp('zh-CN', 'voiceHud.role.user'), text: '检查构建' },
        { role: 'assistant', roleLabel: tPcApp('zh-CN', 'voiceHud.role.assistant'), text: '全部通过' },
      ],
      recentContextLabel: tPcApp('zh-CN', 'voiceHud.recentContext'),
      hintText: tPcApp('zh-CN', 'voiceHud.hint.withTargetExpanded'),
      hintItems: buildVoiceHudHintItems('zh-CN', true, true),
    });
    expect(pillEl.className).toBe('pill narrow-bars');
    expect(leftPane.className).toBe('left-pane has-body');
    expect(barsEl.className).toBe('bars hidden');
    expect(contextEl.parentElement).toBe(leftPane);
    expect(contextEl.className).toBe('context visible');
    expect(leftPane.children.indexOf(contextEl)).toBeLessThan(leftPane.children.indexOf(liveBox));

    // Switch back to wide split -> #context returns to #right-pane
    updateFn({
      cmd: 'show',
      state: 'listening',
      title: tPcApp('zh-CN', 'voiceHud.listening'),
      text: '切回分栏',
      level: 0.3,
      overlayWidth: 760,
      textMaxHeight: 120,
      contextMaxHeight: 140,
      activeSession: { label: 'cd', state: 'running', stateLabel: tPcApp('zh-CN', 'voiceHud.sessionState.running'), isSub: false },
      noSessionLabel: tPcApp('zh-CN', 'voiceHud.noActiveSession'),
      previewExpanded: true,
      recentMessages: [{ role: 'assistant', roleLabel: tPcApp('zh-CN', 'voiceHud.role.assistant'), text: '全部通过' }],
      recentContextLabel: tPcApp('zh-CN', 'voiceHud.recentContext'),
      hintText: tPcApp('zh-CN', 'voiceHud.hint.withTargetExpanded'),
      hintItems: buildVoiceHudHintItems('zh-CN', true, true),
    });
    expect(pillEl.className).toBe('pill split');
    expect(contextEl.parentElement).toBe(rightPane);
    expect(sessionPill.parentElement).toBe(rightHeader);

    // 3. Narrow screen bounds, single-column chrome reservation, and CSS/Swift narrow-header guards
    const shortNoTarget = computeWinOverlayLayout('说说说', { x: 0, y: 0, width: 1280, height: 800 }, {
      hasFooterHint: true,
      hasActiveSession: false,
      previewExpanded: false,
      recentMessages: [],
    });
    expect(shortNoTarget.height).toBeGreaterThanOrEqual(114);
    expect(shortNoTarget.height - shortNoTarget.textMaxHeight).toBeGreaterThanOrEqual(92);

    const longSingleNoCtx = computeWinOverlayLayout(
      '语音输入超长测试内容验证边界与自动滚动行为不会遮挡底部快捷键。'.repeat(25),
      { x: 0, y: 0, width: 1280, height: 800 },
      { hasFooterHint: true, hasActiveSession: true, previewExpanded: false, recentMessages: [] },
    );
    expect(longSingleNoCtx.height).toBeLessThanOrEqual(520);
    expect(longSingleNoCtx.height - longSingleNoCtx.textMaxHeight).toBeGreaterThanOrEqual(92);

    expect(html).toContain('.live-box {');
    expect(html).toContain('overflow: hidden;');
    expect(html).toContain('.bars.hidden { display: none; }');
    expect(html.indexOf("footer.innerHTML = '';")).toBeLessThan(html.indexOf('text.scrollTop = text.scrollHeight;'));

    const swiftPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', 'imcodes-speech.swift');
    const swiftSrc = readFileSync(swiftPath, 'utf8');
    expect(swiftSrc).toContain('let barsWidth = showBars ? (CGFloat(activeBarCount) * 5.0 - 2.5) : 0.0');
    expect(swiftSrc).toContain('let maxPillWidth = max(0.0, pillRightX - pillX)');
    expect(swiftSrc).not.toContain('let maxPillWidth = max(60.0, barsStartX - pillX - 8.0)');

    const narrow360 = computeWinOverlayLayout('窄屏测试超长连续语音文本不应该超出可用宽度', { x: 0, y: 0, width: 360, height: 640 }, {
      hasFooterHint: true,
      hasActiveSession: true,
      previewExpanded: true,
      recentMessages: [{ role: 'assistant', text: 'Reply inside narrow screen fallback' }],
    });
    expect(narrow360.width).toBeLessThanOrEqual(360 - 32);

    const narrow600 = computeWinOverlayLayout('600px split clamp test', { x: 0, y: 0, width: 600, height: 800 }, {
      hasFooterHint: true,
      hasActiveSession: true,
      previewExpanded: false,
      recentMessages: [{ role: 'assistant', text: 'Latest reply fits split' }],
    });
    expect(narrow600.width).toBeLessThanOrEqual(600 - 32);
    expect(narrow600.contextMaxHeight).toBeGreaterThan(0);

    const noActiveSession = computeWinOverlayLayout('dictating', { x: 0, y: 0, width: 1280, height: 800 }, {
      hasFooterHint: true,
      hasActiveSession: false,
      previewExpanded: true,
      recentMessages: [{ role: 'assistant', text: 'Should stay hidden without active session' }],
    });
    expect(noActiveSession.contextMaxHeight).toBe(0);

    // 4. All 7 locales produce complete keycap hints & recentContext labels, and footer wrapping never starves live-box text below 20px
    for (const locale of PC_APP_LOCALES) {
      expect(tPcApp(locale, 'voiceHud.recentContext').length).toBeGreaterThan(0);
      const targetHints = buildVoiceHudHintItems(locale, true, false);
      expect(targetHints).toHaveLength(4);
      expect(buildVoiceHudHintItems(locale, true, true)[2]?.label).toBe(tPcApp(locale, 'voiceHud.keycap.collapse'));
      expect(buildVoiceHudHintItems(locale, false, false)).toHaveLength(2);

      for (const workAreaW of [360, 422, 519, 552, 1280]) {
        for (const expanded of [false, true]) {
          const hints = buildVoiceHudHintItems(locale, true, expanded);
          const recent = expanded || workAreaW >= 552 ? [{ role: 'assistant' as const, text: 'Recent message' }] : [];
          const bounds = computeWinOverlayLayout('说说说', { x: 0, y: 0, width: workAreaW, height: 800 }, {
            hasFooterHint: true,
            previewExpanded: expanded,
            recentMessages: recent,
            hasActiveSession: true,
            locale,
            hintItems: hints,
          });
          expect(bounds.height).toBeLessThanOrEqual(520);
          expect(bounds.textMaxHeight).toBeGreaterThanOrEqual(20);
          const isSplit = recent.length > 0 && workAreaW - 32 >= 520;
          const footerInner = isSplit ? Math.floor((bounds.width - 2) * 0.46) - 28 : Math.max(120, bounds.width - 30);
          const footerRows = planWinOverlayFooterRows(hints, footerInner);
          const expectedFooterH = footerRows.length * 18 + Math.max(0, footerRows.length - 1) * 4;
          const minHeaderAndLive = isSplit ? (26 + 24 + 8 + 38 + 8) : (46 + 24 + 20 + 6);
          expect(bounds.height).toBeGreaterThanOrEqual(minHeaderAndLive + expectedFooterH);
        }
      }
    }

    // Specific Russian counterexamples at critical boundaries (422x800 single-col 2-row footer; 552x800 split 3-row footer)
    const ruCollapsed422 = computeWinOverlayLayout('说说说', { x: 0, y: 0, width: 422, height: 800 }, {
      hasFooterHint: true,
      previewExpanded: false,
      recentMessages: [],
      hasActiveSession: true,
      locale: 'ru',
      hintItems: buildVoiceHudHintItems('ru', true, false),
    });
    expect(ruCollapsed422.width).toBe(390);
    expect(ruCollapsed422.height).toBeGreaterThanOrEqual(136);
    expect(ruCollapsed422.textMaxHeight).toBeGreaterThanOrEqual(20);

    const ruExpanded552 = computeWinOverlayLayout('说说说', { x: 0, y: 0, width: 552, height: 800 }, {
      hasFooterHint: true,
      previewExpanded: true,
      recentMessages: [{ role: 'assistant', text: 'Recent message' }],
      hasActiveSession: true,
      locale: 'ru',
      hintItems: buildVoiceHudHintItems('ru', true, true),
    });
    expect(ruExpanded552.width).toBe(520);
    expect(ruExpanded552.height).toBeGreaterThanOrEqual(166);
    expect(ruExpanded552.textMaxHeight).toBeGreaterThanOrEqual(20);
  });

  it('handles foreground Tab/Space/Esc in IM.codes window across starting and listening while preserving modifiers, IME, auto-repeat, and idle pass-through', async () => {
    const userDataDir = makeTempDir('imcodes-gv-fg-keys-');
    const helpers: FakeHelperProcess[] = [];
    const spawnHelper = vi.fn((_bin: string, _args: string[]) => {
      const h = createFakeHelper();
      helpers.push(h);
      return h.proc;
    });
    const runPasteHelper = vi.fn(async () => '{"type":"ok"}\n');
    const sendToActiveSession = vi.fn(async (req: { requestId: string; text: string; target: GlobalVoiceActiveTarget | null }) => ({
      ok: true,
      sessionLabel: req.target?.label ?? 'Brain',
    }));

    let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
    let resolveStart: ((res: { ok: boolean }) => void) | undefined;
    const stopListening = vi.fn(async () => {
      capturedOnEvent?.({ type: 'end' });
    });
    const startListening = vi.fn((opts?: { onEvent?: (e: PcAppVoiceEvent) => void }) => {
      capturedOnEvent = opts?.onEvent;
      return new Promise<{ ok: boolean }>((resolve) => {
        resolveStart = resolve;
      });
    });

    let clock = 20_000;
    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'zh-CN',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => true }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: { startListening, stopListening },
      spawnHelper,
      runPasteHelper,
      sendToActiveSession,
      now: () => clock,
    });

    controller.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'MainSrv',
      sessionName: 'deck_app_brain',
      label: 'Brain',
      isSub: false,
      state: 'running',
      recentMessages: [{ role: 'assistant', text: 'Reply context' }],
    });
    controller.start();

    // Idle -> Tab / Space / Escape must pass through untouched
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab' })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: ' ', code: 'Space' })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape' })).toBe(false);

    // Start via toggleDictation (phase === 'starting', startListening still pending) -> Tab already captured!
    const startPromise = controller.toggleDictation();
    const overlay1 = helpers[1]!;

    // Disallowed modifiers (including alt:true & altGraphActive), IME composing, keyUp, and unrelated keys pass through
    expect(controller.handleForegroundKeyInput({ type: 'keyUp', key: 'Tab', code: 'Tab' })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab', shift: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab', alt: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: ' ', code: 'Space', alt: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape', alt: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: ['control'] })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: ['altgr'] })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab' }, { altGraphActive: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: ' ', code: 'Space' }, { altGraphActive: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape' }, { altGraphActive: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: ' ', code: 'Space', isComposing: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Process', code: 'Space' })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape', meta: true })).toBe(false);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'a', code: 'KeyA' })).toBe(false);

    // Single Tab during starting toggles previewExpanded=true and updates hintItems
    clock += 500;
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab' })).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    let lastShow = JSON.parse(overlay1.stdinLines[overlay1.stdinLines.length - 1]!);
    expect(lastShow.previewExpanded).toBe(true);
    expect(lastShow.hintItems[2]?.label).toBe(tPcApp('zh-CN', 'voiceHud.keycap.collapse'));

    // Auto-repeat Tab is swallowed (returns true) and NEVER turns single Tab into 2xTab send
    clock += 50;
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab', isAutoRepeat: true })).toBe(true);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: ['isAutoRepeat'] })).toBe(true);
    expect(sendToActiveSession).not.toHaveBeenCalled();

    // Settle startListening -> listening phase
    resolveStart?.({ ok: true });
    await startPromise;
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: '在主窗口直接预览并发送', isFinal: true });

    // Second Tab after >300ms toggles previewExpanded back to false
    clock += 500;
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab' })).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    lastShow = JSON.parse(overlay1.stdinLines[overlay1.stdinLines.length - 1]!);
    expect(lastShow.previewExpanded).toBe(false);
    expect(lastShow.hintItems[2]?.label).toBe(tPcApp('zh-CN', 'voiceHud.keycap.preview'));

    // 2xTab within 300ms sends directly to active session
    clock += 100;
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab' })).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(stopListening).toHaveBeenCalledTimes(1);
    expect(sendToActiveSession).toHaveBeenCalledTimes(1);
    expect(sendToActiveSession.mock.calls[0]![0].text).toBe('在主窗口直接预览并发送');
    expect(runPasteHelper).not.toHaveBeenCalled();

    // Space confirms & pastes without Enter
    const start2 = controller.toggleDictation();
    resolveStart?.({ ok: true });
    await start2;
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: '空格上屏内容', isFinal: true });
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: ' ', code: 'Space' })).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(runPasteHelper).toHaveBeenCalledWith('/usr/local/bin/imcodes-speech', ['paste', '--stdin'], '空格上屏内容');

    // Escape cancels cleanly without pasting or sending
    const start3 = controller.toggleDictation();
    resolveStart?.({ ok: true });
    await start3;
    capturedOnEvent?.({ type: 'start' });
    capturedOnEvent?.({ type: 'result', text: 'cancelled text', isFinal: false });
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape' })).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(stopListening).toHaveBeenLastCalledWith({ abort: true });
    expect(runPasteHelper).toHaveBeenCalledTimes(1);
    expect(sendToActiveSession).toHaveBeenCalledTimes(1);
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape' })).toBe(false);

    await controller.dispose();
  });

  it('logs Windows hotkey helper NTSTATUS exits (-1073741515 / unsigned equivalent), dedupes repeats, and skips normal teardown', async () => {
    vi.useFakeTimers();
    try {
      const userDataDir = makeTempDir('imcodes-gv-hotkey-ntstatus-');
      const procs: FakeHelperProcess[] = [];
      const logs: string[] = [];
      const controller = createPcAppGlobalVoice({
        platform: 'win32',
        userDataDir,
        iconPath: null,
        getLocale: () => 'en',
        getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
        getSpeechHelperPath: () => 'C:\\IM.codes\\resources\\imcodes-speech-win.exe',
        voice: {
          startListening: vi.fn(async () => ({ ok: true })),
          stopListening: vi.fn(async () => {}),
        },
        spawnHelper: () => {
          const fake = createFakeHelper();
          procs.push(fake);
          return fake.proc;
        },
        log: (msg) => logs.push(msg),
      });

      await controller.setEnabled(true);
      controller.start();
      expect(procs).toHaveLength(1);

      // 1. Signed -1073741515 logs 0xC0000135 STATUS_DLL_NOT_FOUND without negative hex and restarts
      procs[0]!.emitExit(-1073741515, null);
      expect(logs).toEqual([
        'hotkey helper exit code=-1073741515 (0xC0000135 STATUS_DLL_NOT_FOUND) signal=null',
      ]);
      expect(logs[0]).not.toContain('-0x');

      // 2. Repeated identical -1073741515 exit within 60s is deduped
      await vi.advanceTimersByTimeAsync(1_500);
      expect(procs).toHaveLength(2);
      procs[1]!.emitExit(-1073741515, null);
      expect(logs).toHaveLength(1);

      // 3. Unsigned equivalent 3221225781 also formats cleanly as 0xC0000135 STATUS_DLL_NOT_FOUND
      await vi.advanceTimersByTimeAsync(1_500);
      expect(procs).toHaveLength(3);
      procs[2]!.emitExit(3221225781, null);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toBe(
        'hotkey helper exit code=3221225781 (0xC0000135 STATUS_DLL_NOT_FOUND) signal=null',
      );

      // 4. Spawn/process error event logs NTSTATUS code
      await vi.advanceTimersByTimeAsync(1_500);
      expect(procs).toHaveLength(4);
      const err = Object.assign(new Error('spawn failed'), { code: -1073741515 });
      procs[3]!.proc.emit('error', err);
      expect(logs).toHaveLength(3);
      expect(logs[2]).toContain('hotkey helper failed code=-1073741515 (0xC0000135 STATUS_DLL_NOT_FOUND)');

      // 5. Normal teardown (setEnabled(false) -> SIGTERM) does NOT log a spurious error
      await vi.advanceTimersByTimeAsync(1_500);
      expect(procs).toHaveLength(5);
      const countBeforeStop = logs.length;
      await controller.setEnabled(false);
      procs[4]!.emitExit(null, 'SIGTERM');
      expect(logs).toHaveLength(countBeforeStop);

      await controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows voiceHud.starting instead of voiceHud.loading when resident local model is ready, and switches to loading only when cold or on ev.loading', async () => {
    const userDataDir = makeTempDir('imcodes-gv-hud-starting-');
    const helpers: FakeHelperProcess[] = [];
    let modelReady = true;
    let capturedOnEvent: ((ev: PcAppVoiceEvent) => void) | undefined;
    let resolveStart: ((v: { ok: boolean }) => void) | undefined;
    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir,
      iconPath: null,
      getLocale: () => 'zh-CN',
      getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => true }),
      getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
      voice: {
        isLocalModelReadySync: () => modelReady,
        startListening: vi.fn((opts) => {
          capturedOnEvent = opts?.onEvent;
          return new Promise<{ ok: boolean }>((resolve) => { resolveStart = resolve; });
        }),
        stopListening: vi.fn(async () => {
          capturedOnEvent?.({ type: 'end' });
        }),
      },
      spawnHelper: () => {
        const h = createFakeHelper();
        helpers.push(h);
        return h.proc;
      },
    });
    controller.setActiveTarget({
      serverId: 'srv-1',
      serverName: 'MainSrv',
      sessionName: 'deck_cd_brain',
      label: 'cd',
      state: 'running',
      isSub: false,
      recentMessages: [],
    });
    controller.start();

    // 1. Warm ready model -> shows voiceHud.starting, never voiceHud.loading
    const p1 = controller.toggleDictation();
    const overlay = helpers[1]!;
    let show = JSON.parse(overlay.stdinLines[overlay.stdinLines.length - 1]!);
    expect(show.state).toBe('loading');
    expect(show.title).toBe(tPcApp('zh-CN', 'voiceHud.starting'));
    expect(show.title).not.toBe(tPcApp('zh-CN', 'voiceHud.loading'));

    // Re-render during starting (e.g. Tab preview toggle) preserves voiceHud.starting
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Tab', code: 'Tab' })).toBe(true);
    show = JSON.parse(overlay.stdinLines[overlay.stdinLines.length - 1]!);
    expect(show.title).toBe(tPcApp('zh-CN', 'voiceHud.starting'));

    // If backend emits explicit loading event, HUD switches to voiceHud.loading
    capturedOnEvent?.({ type: 'loading' });
    show = JSON.parse(overlay.stdinLines[overlay.stdinLines.length - 1]!);
    expect(show.title).toBe(tPcApp('zh-CN', 'voiceHud.loading'));

    resolveStart?.({ ok: true });
    await p1;
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape' })).toBe(true);
    await new Promise((r) => setTimeout(r, 10));

    // 2. Cold model -> shows voiceHud.loading immediately
    modelReady = false;
    const p2 = controller.toggleDictation();
    show = JSON.parse(overlay.stdinLines[overlay.stdinLines.length - 1]!);
    expect(show.title).toBe(tPcApp('zh-CN', 'voiceHud.loading'));
    resolveStart?.({ ok: true });
    await p2;

    await controller.dispose();
  });

  it('routes global dictation to remote engine when selected, preserves voiceHud.starting, falls back to local when unavailable, and routes stop/abort cleanly', async () => {
    const dir = makeTempDir('imcodes-gv-remote-');
    const helpers: FakeHelperProcess[] = [];
    let localStarts = 0;
    let localStops = 0;
    const remoteStops: Array<{ sessionId: string; abort?: boolean }> = [];
    const pasted: string[] = [];
    let remoteOnEvent: ((ev: PcAppVoiceEvent) => void) | null = null;
    let remoteMode: 'ok' | 'fallback' | 'in_app_busy' = 'ok';
    let preferredEngine: { mode: 'local' } | { mode: 'remote'; providerId: string } = {
      mode: 'remote',
      providerId: 'official-asr',
    };

    const controller = createPcAppGlobalVoice({
      platform: 'darwin',
      userDataDir: dir,
      iconPath: null,
      getLocale: () => 'zh-CN',
      getMainWindow: () => ({ isFocused: () => false, isDestroyed: () => false }),
      getSpeechHelperPath: () => '/fake/imcodes-speech',
      voice: {
        isLocalModelReadySync: () => true,
        startListening: async (opts) => {
          localStarts += 1;
          opts?.onEvent?.({ type: 'start' });
          opts?.onEvent?.({ type: 'result', text: '本地回退内容', isFinal: true });
          return { ok: true, target: 'speech' };
        },
        stopListening: async () => {
          localStops += 1;
        },
      },
      remoteDictation: {
        getPreferredEngine: () => preferredEngine,
        start: async ({ onEvent }) => {
          if (remoteMode === 'fallback') {
            return { ok: false, fallbackLocal: true, error: 'renderer_unavailable' };
          }
          if (remoteMode === 'in_app_busy') {
            return { ok: false, error: 'in_app_voice_active' };
          }
          remoteOnEvent = onEvent;
          onEvent({ type: 'start' });
          return { ok: true };
        },
        stop: async (opts) => {
          remoteStops.push(opts);
          if (!opts.abort) {
            remoteOnEvent?.({ type: 'result', text: '官方识别结果', isFinal: true });
            remoteOnEvent?.({ type: 'end' });
          }
        },
      },
      spawnHelper: () => {
        const h = createFakeHelper();
        helpers.push(h);
        return h.proc;
      },
      runPasteHelper: async (_bin, _args, text) => {
        pasted.push(text);
        return 'ok';
      },
    });
    await controller.setEnabled(true);

    // 1. Remote engine selected -> uses remoteDictation, shows voiceHud.starting (NOT loading), pastes final text, never calls local
    expect(controller.isActive()).toBe(false);
    await controller.toggleDictation();
    expect(controller.isActive()).toBe(true);
    const overlay = helpers.find((h) => h.stdinLines.length > 0)!;
    const firstShow = JSON.parse(overlay.stdinLines[0]!);
    expect(firstShow.title).toBe(tPcApp('zh-CN', 'voiceHud.starting'));
    expect(localStarts).toBe(0);
    remoteOnEvent?.({ type: 'level', value: 0.4 });
    remoteOnEvent?.({ type: 'result', text: '官方识别', isFinal: false });
    await controller.toggleDictation();
    expect(controller.isActive()).toBe(false);
    expect(remoteStops).toHaveLength(1);
    expect(remoteStops[0]?.abort).toBeUndefined();
    expect(localStops).toBe(0);
    expect(pasted).toEqual(['官方识别结果']);

    // 2. Remote unavailable (fallbackLocal: true) -> seamlessly falls back to local native voice
    remoteMode = 'fallback';
    await controller.toggleDictation();
    expect(localStarts).toBe(1);
    await controller.toggleDictation();
    expect(localStops).toBe(1);
    expect(pasted).toEqual(['官方识别结果', '本地回退内容']);

    // 3. In-app voice active -> hides overlay cleanly without hijacking or falling back to local
    remoteMode = 'in_app_busy';
    await controller.toggleDictation();
    expect(controller.isActive()).toBe(false);
    expect(localStarts).toBe(1);

    // 4. Local selected -> goes directly to local without invoking remoteDictation.start
    preferredEngine = { mode: 'local' };
    await controller.toggleDictation();
    expect(localStarts).toBe(2);
    await controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape' });
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.isActive()).toBe(false);

    // 5. Cancel during remote dictation aborts the remote session (not local)
    preferredEngine = { mode: 'remote', providerId: 'official-asr' };
    remoteMode = 'ok';
    await controller.toggleDictation();
    expect(controller.handleForegroundKeyInput({ type: 'keyDown', key: 'Escape', code: 'Escape' })).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(remoteStops[remoteStops.length - 1]?.abort).toBe(true);
    expect(controller.isActive()).toBe(false);

    await controller.dispose();
  });

  it('cancels sendToActive if server, relayOrigin, accountUserId, sessionName, or active target changes during draining', async () => {
    const cases: Array<{
      label: string;
      initial: GlobalVoiceActiveTarget;
      nextDuringDrain: GlobalVoiceActiveTarget | null;
    }> = [
      {
        label: 'switch serverId',
        initial: { relayOrigin: 'https://relay-a.example', accountUserId: 'u1', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
        nextDuringDrain: { relayOrigin: 'https://relay-a.example', accountUserId: 'u1', serverId: 'srv-2', serverName: 'S2', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
      },
      {
        label: 'switch relayOrigin',
        initial: { relayOrigin: 'https://relay-a.example', accountUserId: 'u1', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
        nextDuringDrain: { relayOrigin: 'https://relay-b.example', accountUserId: 'u1', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
      },
      {
        label: 'switch accountUserId',
        initial: { relayOrigin: 'https://relay-a.example', accountUserId: 'u1', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
        nextDuringDrain: { relayOrigin: 'https://relay-a.example', accountUserId: 'u2', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
      },
      {
        label: 'switch sessionName',
        initial: { relayOrigin: 'https://relay-a.example', accountUserId: 'u1', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
        nextDuringDrain: { relayOrigin: 'https://relay-a.example', accountUserId: 'u1', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_b', label: 'B', isSub: false, state: 'idle', recentMessages: [] },
      },
      {
        label: 'clear target',
        initial: { relayOrigin: 'https://relay-a.example', accountUserId: 'u1', serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a', label: 'A', isSub: false, state: 'idle', recentMessages: [] },
        nextDuringDrain: null,
      },
    ];

    for (const tc of cases) {
      const userDataDir = makeTempDir('imcodes-gv-drain-switch-');
      const helpers: FakeHelperProcess[] = [];
      let capturedOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
      let releaseStop!: () => void;
      let markStopStarted!: () => void;
      const stopStartedP = new Promise<void>((r) => { markStopStarted = r; });
      const stopGate = new Promise<void>((r) => { releaseStop = r; });
      const sendToActiveSession = vi.fn(async () => ({ ok: true, sessionLabel: 'A' }));
      const onSendToActiveFallback = vi.fn();

      let clock = 50_000;
      const controller = createPcAppGlobalVoice({
        platform: 'darwin',
        userDataDir,
        iconPath: null,
        getLocale: () => 'en',
        getMainWindow: () => ({ isDestroyed: () => false, isFocused: () => false }),
        getSpeechHelperPath: () => '/usr/local/bin/imcodes-speech',
        voice: {
          startListening: async (opts) => {
            capturedOnEvent = opts?.onEvent;
            return { ok: true };
          },
          stopListening: async () => {
            markStopStarted();
            await stopGate;
            capturedOnEvent?.({ type: 'end' });
          },
        },
        spawnHelper: () => {
          const h = createFakeHelper();
          helpers.push(h);
          return h.proc;
        },
        runPasteHelper: async () => '{"type":"ok"}\n',
        sendToActiveSession,
        onSendToActiveFallback,
        now: () => clock,
      });

      controller.setActiveTarget(tc.initial);
      controller.start();
      const hotkey = helpers[0]!;
      hotkey.stdout.write('{"type":"double_tap"}\n');
      await new Promise((r) => setTimeout(r, 10));
      capturedOnEvent?.({ type: 'start' });
      capturedOnEvent?.({ type: 'result', text: 'old dictation text', isFinal: false });

      // Double-Tab to enter draining -> send_active
      clock += 500;
      hotkey.stdout.write('{"type":"tab_press"}\n');
      await new Promise((r) => setTimeout(r, 10));
      clock += GLOBAL_VOICE_TAB_DOUBLE_TAP_MS - 50;
      hotkey.stdout.write('{"type":"tab_press"}\n');
      await stopStartedP;

      // Switch target during draining before stopListening settles
      controller.setActiveTarget(tc.nextDuringDrain);
      releaseStop();
      await new Promise((r) => setTimeout(r, 25));

      expect(sendToActiveSession, tc.label).not.toHaveBeenCalled();
      expect(onSendToActiveFallback, tc.label).toHaveBeenCalledWith(
        'old dictation text',
        'no_active_session',
        undefined,
        'target_changed',
      );
      await controller.dispose();
    }
  });
});
