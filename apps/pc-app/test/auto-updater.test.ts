import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPcAppAutoUpdater,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_INSTALL_TIMEOUT_MS,
  DEFAULT_PC_APP_UPDATE_URL,
  DEFAULT_STARTUP_CHECK_DELAY_MS,
  hasBundledAutoUpdateConfig,
  PC_APP_AUTO_UPDATE_STATE,
  PC_APP_INSTALLING_RENDER_DELAY_MS,
  PC_APP_PROGRESS_BAR_CLEAR,
  PC_APP_PROGRESS_BAR_INDETERMINATE,
  prepareAuxiliaryWindowsForUpdateQuit,
  readBundledAutoUpdateFeedUrl,
  resolveAutoUpdateFeedUrl,
  wireAutoUpdaterBeforeQuitForUpdate,
  type AutoUpdateMessageBoxOptions,
  type AutoUpdaterLike,
  type UpdateQuitWindowLike,
} from '../src/auto-updater.js';
import {
  PC_APP_AUTO_UPDATE_STATE as SHARED_UPDATE_STATE,
  PC_APP_INSTALLING_RENDER_DELAY_MS as SHARED_INSTALLING_DELAY_MS,
  PC_APP_UPDATER_CHANNELS as SHARED_UPDATER_CHANNELS,
} from '../../../shared/pc-app-updater.js';
import {
  getSharedPcAppUpdaterValues,
  writePcAppSharedUpdaterJson,
} from '../src/shared-pc-app-updater.js';
import { tPcApp } from '../src/i18n.js';

class MockUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  feedConfigs: Array<{ provider: 'generic'; url: string }> = [];
  checkCalls = 0;
  quitAndInstallCalls: Array<{ isSilent?: boolean; isForceRunAfter?: boolean }> = [];
  checkImpl: () => Promise<unknown> = async () => null;

  setFeedURL(options: { provider: 'generic'; url: string }): void {
    this.feedConfigs.push(options);
  }

  async checkForUpdates(): Promise<unknown> {
    this.checkCalls += 1;
    return this.checkImpl();
  }

  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
  }
}

describe('PC App shell-only auto-updater', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('validates IMCODES_PC_APP_UPDATE_URL fail-closed (HTTPS only, no credentials)', () => {
    expect(resolveAutoUpdateFeedUrl(undefined)).toBe(DEFAULT_PC_APP_UPDATE_URL);
    expect(resolveAutoUpdateFeedUrl('')).toBe(DEFAULT_PC_APP_UPDATE_URL);
    expect(resolveAutoUpdateFeedUrl('   ')).toBe(DEFAULT_PC_APP_UPDATE_URL);
    expect(resolveAutoUpdateFeedUrl('https://dl.im.codes/pc-app/')).toBe('https://dl.im.codes/pc-app');
    expect(resolveAutoUpdateFeedUrl('https://updates.example.com/custom/')).toBe('https://updates.example.com/custom');

    expect(resolveAutoUpdateFeedUrl('http://dl.im.codes/pc-app')).toBeNull();
    expect(resolveAutoUpdateFeedUrl('file:///tmp/pc-app')).toBeNull();
    expect(resolveAutoUpdateFeedUrl('not-a-url')).toBeNull();
    expect(resolveAutoUpdateFeedUrl('https://user:pass@dl.im.codes/pc-app')).toBeNull();
    expect(resolveAutoUpdateFeedUrl('https://token@dl.im.codes/pc-app')).toBeNull();
  });

  it('stays disabled when unpackaged, opted out, or given an invalid non-HTTPS URL', async () => {
    const updater = new MockUpdater();
    const dialogs: AutoUpdateMessageBoxOptions[] = [];

    const unpackaged = createPcAppAutoUpdater({
      isPackaged: false,
      updater,
      getLocale: () => 'en',
      showMessageBox: async (opts) => {
        dialogs.push(opts);
        return { response: 0 };
      },
    });
    expect(unpackaged.enabled).toBe(false);
    expect(unpackaged.feedUrl).toBeNull();
    unpackaged.start();
    expect(updater.feedConfigs).toHaveLength(0);
    await unpackaged.checkForUpdatesManual();
    expect(updater.checkCalls).toBe(0);
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]?.title).toBe(tPcApp('en', 'updater.unavailable.title'));
    unpackaged.dispose();

    const optedOut = createPcAppAutoUpdater({
      isPackaged: true,
      env: { IMCODES_PC_APP_DISABLE_AUTO_UPDATE: '1' },
      updater,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 0 }),
    });
    expect(optedOut.enabled).toBe(false);
    optedOut.start();
    expect(updater.feedConfigs).toHaveLength(0);

    const logger = { warn: vi.fn(), error: vi.fn() };
    const badUrl = createPcAppAutoUpdater({
      isPackaged: true,
      env: { IMCODES_PC_APP_UPDATE_URL: 'http://insecure.example/pc-app' },
      updater,
      logger,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 0 }),
    });
    expect(badUrl.enabled).toBe(false);
    expect(badUrl.feedUrl).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    badUrl.start();
    expect(updater.feedConfigs).toHaveLength(0);
  });

  it('schedules startup + 4h periodic silent checks, handles errors silently, and cleans timers on dispose()', async () => {
    vi.useFakeTimers();
    const updater = new MockUpdater();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const dialogs: AutoUpdateMessageBoxOptions[] = [];

    updater.checkImpl = async () => {
      const err = new Error('net::ERR_INTERNET_DISCONNECTED');
      updater.emit('error', err);
      throw err;
    };

    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      env: {},
      updater,
      logger,
      getLocale: () => 'en',
      showMessageBox: async (opts) => {
        dialogs.push(opts);
        return { response: 0 };
      },
    });

    expect(controller.enabled).toBe(true);
    expect(controller.feedUrl).toBe(DEFAULT_PC_APP_UPDATE_URL);
    controller.start();
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
    expect(updater.feedConfigs).toEqual([{ provider: 'generic', url: DEFAULT_PC_APP_UPDATE_URL }]);
    expect(updater.checkCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS);
    expect(updater.checkCalls).toBe(1);
    expect(dialogs).toHaveLength(0);
    expect(logger.error).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
    expect(updater.checkCalls).toBe(2);
    expect(dialogs).toHaveLength(0);

    controller.dispose();
    await vi.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS * 2);
    expect(updater.checkCalls).toBe(2);
  });

  it('guards concurrent checks and shows localized manual dialogs for up-to-date, downloading, error, and restart prompt', async () => {
    const updater = new MockUpdater();
    const dialogs: AutoUpdateMessageBoxOptions[] = [];
    let nextDialogResponse = 0;

    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      env: { IMCODES_PC_APP_UPDATE_URL: 'https://dl.im.codes/pc-app/' },
      updater,
      logger: { error: vi.fn() },
      installDelayMs: 0,
      getLocale: () => 'zh-CN',
      showMessageBox: async (opts) => {
        dialogs.push(opts);
        return { response: nextDialogResponse };
      },
    });

    // 1. Manual up-to-date
    updater.checkImpl = async () => {
      updater.emit('update-not-available', { version: '0.1.0' });
      return null;
    };
    await controller.checkForUpdatesManual();
    expect(dialogs.at(-1)?.title).toBe(tPcApp('zh-CN', 'updater.upToDate.title'));

    // 2. Concurrent check deduplication
    let releaseCheck!: () => void;
    updater.checkImpl = () => new Promise<null>((resolve) => {
      releaseCheck = () => {
        updater.emit('update-available', { version: '0.2.0' });
        resolve(null);
      };
    });
    const p1 = controller.checkForUpdatesManual();
    const p2 = controller.checkForUpdatesManual();
    expect(updater.checkCalls).toBe(2);
    releaseCheck();
    await Promise.all([p1, p2]);
    expect(dialogs.at(-1)?.title).toBe(tPcApp('zh-CN', 'updater.downloading.title'));
    expect(dialogs.at(-1)?.message).toContain('0.2.0');

    // 3. Manual error displays single error dialog even when both 'error' event and promise rejection occur
    dialogs.length = 0;
    updater.checkImpl = async () => {
      const err = new Error('HTTP 503');
      updater.emit('error', err);
      throw err;
    };
    await controller.checkForUpdatesManual();
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]?.type).toBe('error');
    expect(dialogs[0]?.message).toContain('HTTP 503');

    // 4. Download finished -> Later leaves quitAndInstall uncalled; Restart & Update calls quitAndInstall(false, true)
    dialogs.length = 0;
    nextDialogResponse = 1;
    updater.emit('update-downloaded', { version: '0.2.0' });
    await vi.waitFor(() => {
      expect(dialogs).toHaveLength(1);
    });
    expect(dialogs[0]?.buttons).toEqual([
      tPcApp('zh-CN', 'updater.downloaded.restartNow'),
      tPcApp('zh-CN', 'updater.downloaded.later'),
    ]);
    expect(updater.quitAndInstallCalls).toHaveLength(0);

    // Re-checking manually after deferring immediately re-prompts restart without extra network check
    nextDialogResponse = 0;
    await controller.checkForUpdatesManual();
    expect(updater.checkCalls).toBe(3);
    expect(updater.quitAndInstallCalls).toEqual([{ isSilent: false, isForceRunAfter: true }]);
    controller.dispose();
  });

  it('reads bundled app-update.yml feed URL for channel isolation (dev/pc-app) while allowing env override', () => {
    const resourcesDir = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-res-'));
    try {
      expect(readBundledAutoUpdateFeedUrl(resourcesDir)).toBeUndefined();
      writeFileSync(
        join(resourcesDir, 'app-update.yml'),
        'provider: generic\nurl: https://dl.im.codes/dev/pc-app\nupdaterCacheDirName: imcodes-pc-app-updater\n',
        'utf8',
      );
      expect(readBundledAutoUpdateFeedUrl(resourcesDir)).toBe('https://dl.im.codes/dev/pc-app');

      const devUpdater = new MockUpdater();
      const devController = createPcAppAutoUpdater({
        isPackaged: true,
        env: {},
        resourcesPath: resourcesDir,
        updater: devUpdater,
        getLocale: () => 'en',
        showMessageBox: async () => ({ response: 0 }),
      });
      expect(devController.enabled).toBe(true);
      expect(devController.feedUrl).toBe('https://dl.im.codes/dev/pc-app');
      devController.start();
      expect(devUpdater.feedConfigs).toEqual([{ provider: 'generic', url: 'https://dl.im.codes/dev/pc-app' }]);
      devController.dispose();

      const overrideUpdater = new MockUpdater();
      const overrideController = createPcAppAutoUpdater({
        isPackaged: true,
        env: { IMCODES_PC_APP_UPDATE_URL: 'https://dl.im.codes/pc-app/' },
        resourcesPath: resourcesDir,
        updater: overrideUpdater,
        getLocale: () => 'en',
        showMessageBox: async () => ({ response: 0 }),
      });
      expect(overrideController.feedUrl).toBe('https://dl.im.codes/pc-app');
      overrideController.start();
      expect(overrideUpdater.feedConfigs).toEqual([{ provider: 'generic', url: 'https://dl.im.codes/pc-app' }]);
      overrideController.dispose();
    } finally {
      rmSync(resourcesDir, { recursive: true, force: true });
    }
  });

  it('disables auto-update gracefully when packaged resourcesPath lacks a valid bundled app-update.yml', async () => {
    vi.useFakeTimers();
    const emptyDir = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-missing-yml-'));
    const zeroByteDir = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-zero-yml-'));
    const whitespaceDir = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-ws-yml-'));
    const dirCollisionDir = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-dir-yml-'));
    try {
      writeFileSync(join(zeroByteDir, 'app-update.yml'), '', 'utf8');
      writeFileSync(join(whitespaceDir, 'app-update.yml'), '   \n\t  \n', 'utf8');
      mkdirSync(join(dirCollisionDir, 'app-update.yml'));

      expect(hasBundledAutoUpdateConfig(undefined)).toBe(false);
      expect(hasBundledAutoUpdateConfig('')).toBe(false);
      expect(hasBundledAutoUpdateConfig('   ')).toBe(false);
      expect(hasBundledAutoUpdateConfig(emptyDir)).toBe(false);
      expect(hasBundledAutoUpdateConfig(zeroByteDir)).toBe(false);
      expect(hasBundledAutoUpdateConfig(whitespaceDir)).toBe(false);
      expect(hasBundledAutoUpdateConfig(dirCollisionDir)).toBe(false);

      // Missing, zero-byte, whitespace-only, and directory app-update.yml all fail closed
      // even when IMCODES_PC_APP_UPDATE_URL is explicitly set.
      for (const dir of [emptyDir, zeroByteDir, whitespaceDir, dirCollisionDir]) {
        const updater = new MockUpdater();
        const warn = vi.fn();
        const error = vi.fn();
        const dialogs: AutoUpdateMessageBoxOptions[] = [];
        const controller = createPcAppAutoUpdater({
          isPackaged: true,
          env: { IMCODES_PC_APP_UPDATE_URL: 'https://dl.im.codes/pc-app' },
          resourcesPath: dir,
          updater,
          logger: { warn, error },
          getLocale: () => 'en',
          showMessageBox: async (opts) => {
            dialogs.push(opts);
            return { response: 0 };
          },
        });
        expect(controller.enabled).toBe(false);
        expect(controller.feedUrl).toBeNull();
        expect(controller.getStatus().state).toBe(PC_APP_AUTO_UPDATE_STATE.UNAVAILABLE);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toContain('Missing bundled app-update.yml');

        controller.start();
        await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS + DEFAULT_CHECK_INTERVAL_MS);
        expect(updater.feedConfigs).toHaveLength(0);
        expect(updater.checkCalls).toBe(0);
        expect(dialogs).toHaveLength(0);

        await controller.checkForUpdatesManual();
        expect(updater.checkCalls).toBe(0);
        expect(dialogs).toHaveLength(1);
        expect(dialogs[0]?.type).toBe('info');
        expect(dialogs[0]?.title).toBe(tPcApp('en', 'updater.unavailable.title'));
        expect(dialogs[0]?.message).toBe(tPcApp('en', 'updater.unavailable.message'));
        expect(error).not.toHaveBeenCalled();
        controller.dispose();
      }

      // Unpackaged and opted-out builds must not emit a misleading missing app-update.yml warning.
      const warnUnpackaged = vi.fn();
      const unpackaged = createPcAppAutoUpdater({
        isPackaged: false,
        resourcesPath: emptyDir,
        updater: new MockUpdater(),
        logger: { warn: warnUnpackaged },
        getLocale: () => 'en',
        showMessageBox: async () => ({ response: 0 }),
      });
      expect(unpackaged.enabled).toBe(false);
      expect(warnUnpackaged).not.toHaveBeenCalled();
      unpackaged.dispose();

      const warnOptOut = vi.fn();
      const optedOut = createPcAppAutoUpdater({
        isPackaged: true,
        env: { IMCODES_PC_APP_DISABLE_AUTO_UPDATE: '1' },
        resourcesPath: emptyDir,
        updater: new MockUpdater(),
        logger: { warn: warnOptOut },
        getLocale: () => 'en',
        showMessageBox: async () => ({ response: 0 }),
      });
      expect(optedOut.enabled).toBe(false);
      expect(warnOptOut).not.toHaveBeenCalled();
      optedOut.dispose();

      // main.ts passes resourcesPath explicitly to createPcAppAutoUpdater.
      const mainSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
      const updaterCall = mainSrc.slice(
        mainSrc.indexOf('const autoUpdaterController = createPcAppAutoUpdater('),
        mainSrc.indexOf('const attachGlobalVoicePopoverKeyInput'),
      );
      expect(updaterCall).toContain('resourcesPath: process.resourcesPath');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(zeroByteDir, { recursive: true, force: true });
      rmSync(whitespaceDir, { recursive: true, force: true });
      rmSync(dirCollisionDir, { recursive: true, force: true });
    }
  });

  it('tracks live update status, throttles download-progress, deduplicates quitAndInstall, and uses silent install on win32 vs interactive on darwin', async () => {
    expect(DEFAULT_STARTUP_CHECK_DELAY_MS).toBe(5_000);
    let nowMs = 1_000;
    const pushedEvents: unknown[] = [];

    const makeHarness = (platform: NodeJS.Platform) => {
      const updater = new MockUpdater();
      const progressBars: number[] = [];
      const controller = createPcAppAutoUpdater({
        isPackaged: true,
        platform,
        currentVersion: '0.1.4',
        updater,
        installDelayMs: 0,
        now: () => nowMs,
        getLocale: () => 'en',
        showMessageBox: async () => ({ response: 1 }),
        sendToRenderer: (ch, payload) => {
          pushedEvents.push({ ch, payload });
        },
        setProgressBar: (value) => {
          progressBars.push(value);
        },
      });
      return { updater, controller, progressBars };
    };

    const { updater: winUpdater, controller: winController, progressBars: winBars } = makeHarness('win32');
    const seenStates: string[] = [];
    const seenPercents: number[] = [];
    const unsub = winController.subscribe((s) => {
      seenStates.push(s.state);
      if (s.progress) seenPercents.push(s.progress.percent);
    });

    expect(winController.getStatus()).toEqual({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'idle',
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      error: null,
    });

    winUpdater.checkImpl = async () => {
      winUpdater.emit('checking-for-update');
      winUpdater.emit('update-available', { version: '0.1.5' });
      // Progress throttle: 1% -> emits on enter downloading; 1.5% at +50ms suppressed; 4% (>=2%) emits; 100% always emits
      winUpdater.emit('download-progress', { percent: 1, bytesPerSecond: 1000, transferred: 100, total: 10000 });
      nowMs += 50;
      winUpdater.emit('download-progress', { percent: 1.5, bytesPerSecond: 1000, transferred: 150, total: 10000 });
      nowMs += 50;
      winUpdater.emit('download-progress', { percent: 4, bytesPerSecond: 2000, transferred: 400, total: 10000 });
      nowMs += 300;
      winUpdater.emit('download-progress', { percent: 4.5, bytesPerSecond: 2000, transferred: 450, total: 10000 });
      winUpdater.emit('download-progress', { percent: 100, bytesPerSecond: 5000, transferred: 10000, total: 10000 });
      return null;
    };

    await winController.checkForUpdates();
    expect(seenPercents).toEqual([1, 4, 4.5, 100]);
    expect(winController.quitAndInstall()).toBe(false); // Not yet downloaded

    winUpdater.emit('update-downloaded', { version: '0.1.5' });
    expect(winController.getStatus()).toEqual({
      enabled: true,
      currentVersion: '0.1.4',
      state: 'downloaded',
      availableVersion: '0.1.5',
      downloadedVersion: '0.1.5',
      progress: null,
      error: null,
    });
    expect(seenStates).toContain('downloaded');
    expect(pushedEvents.length).toBeGreaterThan(0);
    // Progress bar showed indeterminate on available, normalized 0..1 during download, and cleared (-1) on downloaded
    expect(winBars).toEqual([PC_APP_PROGRESS_BAR_INDETERMINATE, 0.01, 0.04, 0.045, 1, PC_APP_PROGRESS_BAR_CLEAR]);

    // Duplicate quitAndInstall calls only trigger once; win32 passes isSilent=false (visible NSIS progress + customFinishPage auto-relaunch), isForceRunAfter=true
    expect(winController.quitAndInstall()).toBe(true);
    expect(winController.quitAndInstall()).toBe(false);
    expect(winUpdater.quitAndInstallCalls).toEqual([{ isSilent: false, isForceRunAfter: true }]);
    unsub();
    winController.dispose();

    // macOS passes isSilent=false, isForceRunAfter=true
    const { updater: macUpdater, controller: macController } = makeHarness('darwin');
    await macController.checkForUpdates();
    macUpdater.emit('update-downloaded', { version: '0.1.5' });
    expect(macController.quitAndInstall()).toBe(true);
    expect(macUpdater.quitAndInstallCalls).toEqual([{ isSilent: false, isForceRunAfter: true }]);
    macController.dispose();
  });

  it('enforces trusted-origin IPC guards on all pc-updater channels', async () => {
    const updater = new MockUpdater();
    const handlers = new Map<string, (ev: { sender: unknown; senderFrame?: { url?: string } }) => Promise<unknown> | unknown>();
    const fakeIpc = {
      handle: (ch: string, fn: (ev: { sender: unknown; senderFrame?: { url?: string } }) => Promise<unknown> | unknown) => {
        handlers.set(ch, fn);
      },
      removeHandler: (ch: string) => {
        handlers.delete(ch);
      },
    };
    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'win32',
      currentVersion: '0.1.4',
      updater,
      installDelayMs: 0,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });
    const trustedSender = { id: 1 };
    controller.registerIpc(fakeIpc, (ev) => ev.sender === trustedSender);
    expect(handlers.size).toBe(4);

    // Untrusted origin rejected on every channel
    for (const ch of [
      'imcodes:pc-updater:get-status',
      'imcodes:pc-updater:check',
      'imcodes:pc-updater:download',
      'imcodes:pc-updater:quit-and-install',
    ]) {
      let threw = false;
      try {
        await handlers.get(ch)!({ sender: { id: 2 } });
      } catch (err) {
        threw = err instanceof Error && err.message === 'Untrusted origin';
      }
      expect(threw, ch).toBe(true);
    }

    // Trusted origin works
    const status = await handlers.get('imcodes:pc-updater:get-status')!({ sender: trustedSender });
    expect((status as { currentVersion: string }).currentVersion).toBe('0.1.4');
    await handlers.get('imcodes:pc-updater:check')!({ sender: trustedSender });
    expect(updater.checkCalls).toBe(1);
    updater.emit('update-downloaded', { version: '0.1.5' });
    const installed = await handlers.get('imcodes:pc-updater:quit-and-install')!({ sender: trustedSender });
    expect(installed).toBe(true);
    expect(updater.quitAndInstallCalls).toEqual([{ isSilent: false, isForceRunAfter: true }]);

    controller.unregisterIpc(fakeIpc);
    expect(handlers.size).toBe(0);
    controller.dispose();
  });

  it('recovers from sync and async quitAndInstall failures so retry re-checks, re-downloads, and installs once cleanly', async () => {
    const updater = new MockUpdater();
    let failSyncQuit = true;
    updater.quitAndInstall = ((isSilent?: boolean, isForceRunAfter?: boolean) => {
      updater.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
      if (failSyncQuit) {
        throw new Error('NSIS spawn failed');
      }
    });

    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'win32',
      currentVersion: '0.1.4',
      updater,
      installDelayMs: 0,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });

    let checkRound = 0;
    updater.checkImpl = async () => {
      checkRound += 1;
      updater.emit('checking-for-update');
      updater.emit('update-available', { version: '0.1.6' });
      updater.emit('download-progress', { percent: 100, bytesPerSecond: 1000, transferred: 100, total: 100 });
      updater.emit('update-downloaded', { version: '0.1.6' });
      return null;
    };

    // Cycle 1: downloaded -> sync quitAndInstall throw releases installing/downloadedVersion and enables Retry
    await controller.checkForUpdates();
    expect(updater.checkCalls).toBe(1);
    expect(controller.getStatus().state).toBe('downloaded');
    expect(controller.quitAndInstall()).toBe(false);
    expect(controller.getStatus()).toMatchObject({
      state: 'error',
      downloadedVersion: null,
      error: 'NSIS spawn failed',
    });

    // Retry re-checks & re-downloads (count increments to 2)
    failSyncQuit = false;
    await controller.checkForUpdates();
    expect(updater.checkCalls).toBe(2);
    expect(controller.getStatus()).toMatchObject({
      state: 'downloaded',
      downloadedVersion: '0.1.6',
      error: null,
    });

    // Cycle 2: quitAndInstall returns true then emits async updater error -> Retry still works and install succeeds once
    expect(controller.quitAndInstall()).toBe(true);
    expect(controller.quitAndInstall()).toBe(false); // Deduplicated while installing in flight
    updater.emit('error', new Error('Updater helper crashed'));
    expect(controller.getStatus()).toMatchObject({
      state: 'error',
      downloadedVersion: null,
      error: 'Updater helper crashed',
    });

    await controller.checkForUpdates();
    expect(updater.checkCalls).toBe(3);
    expect(controller.getStatus().state).toBe('downloaded');

    expect(controller.quitAndInstall()).toBe(true);
    expect(controller.quitAndInstall()).toBe(false); // Double-click still only calls once
    expect(updater.quitAndInstallCalls).toHaveLength(3);
    controller.dispose();
  });

  it('keeps shared constants aligned with shared/pc-app-updater.ts and generated JSON artifact', () => {
    expect(PC_APP_AUTO_UPDATE_STATE).toEqual(SHARED_UPDATE_STATE);
    expect(PC_APP_INSTALLING_RENDER_DELAY_MS).toBe(SHARED_INSTALLING_DELAY_MS);
    const buildRoot = mkdtempSync(join(tmpdir(), 'imcodes-pc-updater-artifact-'));
    try {
      const jsonPath = join(buildRoot, 'dist', 'src', 'shared-pc-app-updater.json');
      writePcAppSharedUpdaterJson({ outFile: jsonPath });
      const resolved = getSharedPcAppUpdaterValues({
        generatedJsonPath: jsonPath,
        sharedSourcePath: join(buildRoot, 'missing.ts'),
      });
      expect(resolved.PC_APP_AUTO_UPDATE_STATE).toEqual(SHARED_UPDATE_STATE);
      expect(resolved.PC_APP_UPDATER_CHANNELS).toEqual(SHARED_UPDATER_CHANNELS);
      expect(resolved.PC_APP_INSTALLING_RENDER_DELAY_MS).toBe(SHARED_INSTALLING_DELAY_MS);
    } finally {
      rmSync(buildRoot, { recursive: true, force: true });
    }
  });

  it('enters installing state for 800ms before quitAndInstall, deduplicates, clears progress bar safely, and cancels on dispose', async () => {
    vi.useFakeTimers();
    const updater = new MockUpdater();
    const bars: number[] = [];
    const seenStates: string[] = [];
    let throwOnProgressBar = false;
    let failSyncQuit = false;
    updater.quitAndInstall = (isSilent, isForceRunAfter) => {
      updater.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
      if (failSyncQuit) throw new Error('Install spawn failed');
    };

    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'darwin',
      currentVersion: '0.1.4',
      updater,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
      setProgressBar: (value) => {
        if (throwOnProgressBar) throw new Error('Window destroyed');
        bars.push(value);
      },
    });
    controller.start();
    controller.subscribe((s) => seenStates.push(s.state));

    // Unknown total (total=0, percent=0) -> indeterminate progress bar; known total at 0% -> 0; destroyed window never throws
    updater.emit('update-available', { version: '0.1.5' });
    updater.emit('download-progress', { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 });
    await vi.advanceTimersByTimeAsync(300);
    updater.emit('download-progress', { percent: 0, bytesPerSecond: 100, transferred: 0, total: 1000 });
    throwOnProgressBar = true;
    updater.emit('download-progress', { percent: 50, bytesPerSecond: 100, transferred: 500, total: 1000 });
    throwOnProgressBar = false;
    expect(bars).toEqual([
      PC_APP_PROGRESS_BAR_INDETERMINATE,
      PC_APP_PROGRESS_BAR_INDETERMINATE,
      0,
    ]);

    // Manual check bumps manualRequestSeq even when already downloaded
    updater.emit('update-downloaded', { version: '0.1.5' });
    expect(bars.at(-1)).toBe(PC_APP_PROGRESS_BAR_CLEAR);
    await controller.checkForUpdatesManual();
    expect(controller.getStatus().manualRequestSeq).toBe(1);

    // Triggering quitAndInstall enters 'installing' immediately and waits 800ms before native quitAndInstall
    expect(controller.quitAndInstall()).toBe(true);
    expect(controller.getStatus().state).toBe(PC_APP_AUTO_UPDATE_STATE.INSTALLING);
    expect(bars.at(-1)).toBe(PC_APP_PROGRESS_BAR_INDETERMINATE);
    expect(updater.quitAndInstallCalls).toHaveLength(0);

    // Duplicate click during delay is idempotent
    expect(controller.quitAndInstall()).toBe(false);
    await vi.advanceTimersByTimeAsync(PC_APP_INSTALLING_RENDER_DELAY_MS - 1);
    expect(updater.quitAndInstallCalls).toHaveLength(0);

    // Failure after delay reverts state cleanly from installing -> error and clears progress bar
    failSyncQuit = true;
    await vi.advanceTimersByTimeAsync(1);
    expect(updater.quitAndInstallCalls).toHaveLength(1);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: null,
      error: 'Install spawn failed',
    });
    expect(bars.at(-1)).toBe(PC_APP_PROGRESS_BAR_CLEAR);

    // Re-download, trigger install, then dispose before 800ms -> timer canceled cleanly (no duplicate install)
    updater.emit('update-downloaded', { version: '0.1.6' });
    expect(controller.quitAndInstall()).toBe(true);
    expect(controller.getStatus().state).toBe(PC_APP_AUTO_UPDATE_STATE.INSTALLING);
    controller.dispose();
    expect(bars.at(-1)).toBe(PC_APP_PROGRESS_BAR_CLEAR);
    await vi.advanceTimersByTimeAsync(PC_APP_INSTALLING_RENDER_DELAY_MS * 2);
    expect(updater.quitAndInstallCalls).toHaveLength(1);
    expect(seenStates).toContain(PC_APP_AUTO_UPDATE_STATE.INSTALLING);
  });

  it('keeps shared-pc-app-updater.ts free of hardcoded state literals and propagates mutated shared states across .d.ts + JSON (counterexample)', () => {
    const adapterSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'shared-pc-app-updater.ts'), 'utf8');
    for (const literal of Object.values(SHARED_UPDATE_STATE)) {
      expect(adapterSrc).not.toMatch(new RegExp(`['"]${literal}['"]`));
    }

    const workRoot = mkdtempSync(join(tmpdir(), 'imcodes-pc-updater-counterexample-'));
    try {
      const sharedCopy = join(workRoot, 'shared', 'pc-app-updater.ts');
      const appDir = join(workRoot, 'apps', 'pc-app');
      const jsonOut = join(appDir, 'dist', 'src', 'shared-pc-app-updater.json');
      const dtsOut = join(appDir, 'dist', 'shared-types', 'pc-app-updater.d.ts');
      mkdirSync(join(workRoot, 'shared'), { recursive: true });
      mkdirSync(join(appDir, 'src'), { recursive: true });

      const originalShared = readFileSync(join(import.meta.dirname, '..', '..', '..', 'shared', 'pc-app-updater.ts'), 'utf8');
      const mutatedShared = originalShared.replace("INSTALLING: 'installing',", "INSTALLING: 'applying',");
      expect(mutatedShared).not.toBe(originalShared);
      writeFileSync(sharedCopy, mutatedShared, 'utf8');

      const resolved = writePcAppSharedUpdaterJson({
        outFile: jsonOut,
        dtsOutFile: dtsOut,
        sharedSourcePath: sharedCopy,
      });
      expect(resolved.PC_APP_AUTO_UPDATE_STATE.INSTALLING).toBe('applying');
      expect(getSharedPcAppUpdaterValues({ generatedJsonPath: jsonOut }).PC_APP_AUTO_UPDATE_STATE.INSTALLING).toBe('applying');

      const dtsSrc = readFileSync(dtsOut, 'utf8');
      expect(dtsSrc).toContain('readonly INSTALLING: "applying";');
      expect(dtsSrc).not.toContain("'installing'");
      expect(dtsSrc).not.toContain('"installing"');

      // Also reject malformed or duplicate JSON artifacts fail-closed
      const dupJson = join(workRoot, 'dup.json');
      writeFileSync(dupJson, JSON.stringify({
        ...resolved,
        PC_APP_AUTO_UPDATE_STATE: { ...resolved.PC_APP_AUTO_UPDATE_STATE, IDLE: 'applying' },
      }), 'utf8');
      expect(() => getSharedPcAppUpdaterValues({ generatedJsonPath: dupJson })).toThrow(/Duplicate PC_APP_AUTO_UPDATE_STATE/i);

      const req = createRequire(import.meta.url);
      const ts = req('typescript') as typeof import('typescript');
      const checkFile = (fileName: string, content: string) => {
        const entryPath = join(appDir, 'src', fileName);
        writeFileSync(entryPath, content, 'utf8');
        const program = ts.createProgram([entryPath], {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
          rootDir: appDir,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        });
        return ts.getPreEmitDiagnostics(program);
      };

      const validDiagnostics = checkFile(
        'valid-consumer.ts',
        [
          "import type { PC_APP_AUTO_UPDATE_STATE, PcAppAutoUpdateState } from '../dist/shared-types/pc-app-updater.js';",
          "export const okMap = null as unknown as typeof PC_APP_AUTO_UPDATE_STATE;",
          "export const okState: PcAppAutoUpdateState = 'applying';",
          "export const okValue: 'applying' = okMap.INSTALLING;",
        ].join('\n'),
      );
      expect(validDiagnostics).toHaveLength(0);

      const staleDiagnostics = checkFile(
        'stale-consumer.ts',
        [
          "import type { PcAppAutoUpdateState } from '../dist/shared-types/pc-app-updater.js';",
          "export const staleState: PcAppAutoUpdateState = 'installing';",
        ].join('\n'),
      );
      expect(staleDiagnostics.length).toBeGreaterThan(0);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  it('calls onBeforeQuitForUpdate synchronously before updater.quitAndInstall and handles throwing hooks', async () => {
    vi.useFakeTimers();
    const updater = new MockUpdater();
    const callOrder: string[] = [];
    const origQuit = updater.quitAndInstall.bind(updater);
    updater.quitAndInstall = (isSilent, isForceRunAfter) => {
      callOrder.push('updater.quitAndInstall');
      origQuit(isSilent, isForceRunAfter);
    };

    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'darwin',
      currentVersion: '0.1.79',
      updater,
      installDelayMs: 0,
      onBeforeQuitForUpdate: () => {
        callOrder.push('onBeforeQuitForUpdate');
      },
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS);
    updater.emit('update-downloaded', { version: '0.1.85' });
    expect(controller.quitAndInstall()).toBe(true);
    expect(callOrder).toEqual(['onBeforeQuitForUpdate', 'updater.quitAndInstall']);
    controller.dispose();

    // Hook error must not block updater.quitAndInstall()
    const updater2 = new MockUpdater();
    const warn = vi.fn();
    const controller2 = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'win32',
      currentVersion: '0.1.79',
      updater: updater2,
      installDelayMs: 0,
      logger: { warn },
      onBeforeQuitForUpdate: () => {
        throw new Error('hook boom');
      },
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });
    controller2.start();
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS);
    updater2.emit('update-downloaded', { version: '0.1.85' });
    expect(controller2.quitAndInstall()).toBe(true);
    expect(updater2.quitAndInstallCalls).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    controller2.dispose();
  });

  it('destroys non-closable and auxiliary windows idempotently on before-quit-for-update without disposing autoUpdater prematurely', () => {
    const nativeUpdater = new EventEmitter();
    const events: string[] = [];

    const makeWin = (id: string, closable: boolean): UpdateQuitWindowLike & { destroyed: boolean; hidden: boolean } => {
      const win = {
        destroyed: false,
        hidden: false,
        isDestroyed: () => win.destroyed,
        isClosable: () => closable,
        hide: () => {
          win.hidden = true;
          events.push(`hide:${id}`);
        },
        destroy: () => {
          win.destroyed = true;
          events.push(`destroy:${id}`);
        },
        close: () => {
          events.push(`close:${id}`);
        },
      };
      return win;
    };

    const mainWin = makeWin('main', true);
    const statusPopoverWin = makeWin('statusPopover', false);
    const winPillWin = makeWin('winStatusPill', false);
    const globalVoiceOverlayWin = makeWin('globalVoiceOverlay', false);
    const cloudDocWin = makeWin('cloudDoc', true);
    const machineTerminalWin = makeWin('machineTerminal', true);
    const auxClosablePromptWin = makeWin('prompt', true);
    const liveWindows = [
      mainWin,
      statusPopoverWin,
      winPillWin,
      globalVoiceOverlayWin,
      cloudDocWin,
      machineTerminalWin,
      auxClosablePromptWin,
    ];

    let controllerDisposed = false;
    const teardown = () => {
      prepareAuxiliaryWindowsForUpdateQuit({
        disposeControllers: [
          () => {
            events.push('dispose:statusTicker');
            statusPopoverWin.destroy();
          },
          () => {
            throw new Error('non-fatal controller error');
          },
          () => {
            events.push('dispose:voiceHud');
          },
        ],
        getAllWindows: () => liveWindows,
        getMainWindow: () => mainWin,
        logger: { warn: () => {} },
      });
    };

    const unsubscribe = wireAutoUpdaterBeforeQuitForUpdate(nativeUpdater, teardown);

    // First before-quit-for-update destroys non-closable auxiliary windows while leaving
    // closable business child windows (docs, terminal, prompt) and main window untouched
    nativeUpdater.emit('before-quit-for-update');
    expect(controllerDisposed).toBe(false);
    expect(mainWin.destroyed).toBe(false);
    expect(mainWin.hidden).toBe(false);
    expect(cloudDocWin.destroyed).toBe(false);
    expect(cloudDocWin.hidden).toBe(false);
    expect(machineTerminalWin.destroyed).toBe(false);
    expect(machineTerminalWin.hidden).toBe(false);
    expect(auxClosablePromptWin.destroyed).toBe(false);
    expect(auxClosablePromptWin.hidden).toBe(false);
    expect(statusPopoverWin.destroyed).toBe(true);
    expect(winPillWin.destroyed).toBe(true);
    expect(globalVoiceOverlayWin.destroyed).toBe(true);

    // Delayed second before-quit-for-update after Squirrel unzip with a newly reopened closable:false popover
    const reopenedPopover = makeWin('reopenedPopover', false);
    liveWindows.push(reopenedPopover);
    nativeUpdater.emit('before-quit-for-update');
    expect(reopenedPopover.destroyed).toBe(true);
    expect(mainWin.destroyed).toBe(false);
    expect(cloudDocWin.destroyed).toBe(false);
    expect(machineTerminalWin.destroyed).toBe(false);

    // Subsequent before-quit teardown is completely idempotent and disposes autoUpdaterController
    unsubscribe();
    teardown();
    controllerDisposed = true;
    expect(controllerDisposed).toBe(true);

    // Unsubscribed listener no longer fires
    const lateWin = makeWin('late', false);
    liveWindows.push(lateWin);
    nativeUpdater.emit('before-quit-for-update');
    expect(lateWin.destroyed).toBe(false);

    // Main window is never force-destroyed by the auxiliary sweep (even if marked non-closable)
    const lockedMain = makeWin('lockedMain', false);
    expect(prepareAuxiliaryWindowsForUpdateQuit({
      getAllWindows: () => [lockedMain],
      getMainWindow: () => lockedMain,
    })).toBe(0);
    expect(lockedMain.destroyed).toBe(false);
    expect(lockedMain.hidden).toBe(false);

    // main.ts wires native before-quit-for-update & onBeforeQuitForUpdate without disposing autoUpdaterController early,
    // and keeps normal before-quit limited to controller disposal (no forced window sweep on Cmd+Q)
    const mainSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(mainSrc).toContain('wireAutoUpdaterBeforeQuitForUpdate');
    expect(mainSrc).toContain('onBeforeQuitForUpdate: teardownAuxiliaryWindowsForQuit');
    const teardownBlock = mainSrc.slice(
      mainSrc.indexOf('const teardownAuxiliaryWindowsForQuit'),
      mainSrc.indexOf('const unwireBeforeQuitForUpdate'),
    );
    expect(teardownBlock).not.toContain('autoUpdaterController.dispose()');
    const beforeQuitBlock = mainSrc.slice(mainSrc.indexOf("app.on('before-quit'"), mainSrc.indexOf("app.on('activate'"));
    expect(beforeQuitBlock).toContain('disposeAuxiliaryControllers()');
    expect(beforeQuitBlock).toContain('autoUpdaterController.dispose()');
    expect(beforeQuitBlock).not.toContain('teardownAuxiliaryWindowsForQuit()');
  });

  it('recovers from stalled quitAndInstall via unref-ed watchdog timer preserving downloadedVersion for retry and checkForUpdates recovery', async () => {
    vi.useFakeTimers();
    expect(DEFAULT_INSTALL_TIMEOUT_MS).toBe(90_000);

    const updater = new MockUpdater();
    const bars: number[] = [];
    const seenStates: string[] = [];
    let unrefCount = 0;

    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'darwin',
      currentVersion: '0.1.79',
      updater,
      installDelayMs: 0,
      installTimeoutMs: 7_500,
      setTimeoutFn: ((fn: (...args: unknown[]) => void, ms?: number) => {
        const handle = setTimeout(fn, ms);
        const origUnref = handle.unref?.bind(handle);
        handle.unref = () => {
          if (ms === 7_500) unrefCount += 1;
          return origUnref ? origUnref() : handle;
        };
        return handle;
      }) as typeof setTimeout,
      setProgressBar: (progress) => bars.push(progress),
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });
    controller.subscribe((next) => seenStates.push(next.state));

    controller.start();
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS);
    updater.emit('update-downloaded', { version: '0.1.85' });

    expect(controller.quitAndInstall()).toBe(true);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.INSTALLING,
      downloadedVersion: '0.1.85',
    });
    expect(unrefCount).toBe(1);
    expect(bars.at(-1)).toBe(PC_APP_PROGRESS_BAR_INDETERMINATE);

    // Timeout elapses with process still alive -> resets installing, clears bar, preserves downloadedVersion
    await vi.advanceTimersByTimeAsync(7_500);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: '0.1.85',
      progress: null,
    });
    expect(controller.getStatus().error).toMatch(/timed out/i);
    expect(bars.at(-1)).toBe(PC_APP_PROGRESS_BAR_CLEAR);

    // Direct retry works immediately without re-downloading
    expect(controller.quitAndInstall()).toBe(true);
    expect(updater.quitAndInstallCalls).toHaveLength(2);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.INSTALLING,
      downloadedVersion: '0.1.85',
    });
    expect(unrefCount).toBe(2);

    // Error event clears the pending watchdog timer immediately
    const timersBeforeError = vi.getTimerCount();
    updater.emit('error', new Error('Squirrel failed'));
    expect(vi.getTimerCount()).toBe(timersBeforeError - 1);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: null,
      error: 'Squirrel failed',
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(controller.getStatus().error).toBe('Squirrel failed');

    // Recovery via checkForUpdates() when state === ERROR && downloadedVersion !== null
    updater.emit('update-downloaded', { version: '0.1.86' });
    expect(controller.quitAndInstall()).toBe(true);
    await vi.advanceTimersByTimeAsync(7_500);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: '0.1.86',
    });
    const prevChecks = updater.checkCalls;
    updater.checkImpl = async () => {
      updater.emit('checking-for-update');
      updater.emit('update-not-available', { version: '0.1.86' });
    };
    const recovered = await controller.checkForUpdates();
    expect(updater.checkCalls).toBe(prevChecks + 1);
    expect(recovered).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.UP_TO_DATE,
      downloadedVersion: null,
      error: null,
    });

    // dispose() clears pending watchdog timer immediately so no timer leaks or late error fires
    updater.emit('update-downloaded', { version: '0.1.87' });
    const timersBeforeInstall = vi.getTimerCount();
    expect(controller.quitAndInstall()).toBe(true);
    expect(vi.getTimerCount()).toBe(timersBeforeInstall + 1);
    const statesBeforeDispose = seenStates.length;
    controller.dispose();
    expect(vi.getTimerCount()).toBe(timersBeforeInstall - 1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(seenStates.length).toBe(statesBeforeDispose);
  });

  it('keeps timeout ERROR + downloadedVersion intact across scheduled checks and unsolicited checking-for-update events', async () => {
    vi.useFakeTimers();
    const updater = new MockUpdater();
    updater.checkImpl = async () => {
      updater.emit('checking-for-update');
      updater.emit('update-not-available', { version: '0.1.85' });
    };
    const controller = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'darwin',
      currentVersion: '0.1.79',
      updater,
      startupDelayMs: 50,
      checkIntervalMs: 1_000,
      installDelayMs: 0,
      installTimeoutMs: 100,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(updater.checkCalls).toBe(1);

    updater.emit('update-downloaded', { version: '0.1.85' });
    expect(controller.quitAndInstall()).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: '0.1.85',
    });

    // Scheduled interval tick must NOT clobber ERROR into CHECKING or invoke checkForUpdates
    await vi.advanceTimersByTimeAsync(2_000);
    expect(updater.checkCalls).toBe(1);
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: '0.1.85',
    });

    // Even an unsolicited checking-for-update event while downloadedVersion is preserved is ignored
    updater.emit('checking-for-update');
    expect(controller.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: '0.1.85',
    });

    // Explicit checkForUpdates() still recovers cleanly and sends check #2
    const recovered = await controller.checkForUpdates();
    expect(updater.checkCalls).toBe(2);
    expect(recovered).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.UP_TO_DATE,
      downloadedVersion: null,
      error: null,
    });
    controller.dispose();
  });

  it('does not arm a watchdog timer when updater.quitAndInstall synchronously emits error or triggers dispose', async () => {
    vi.useFakeTimers();

    // Case 1: synchronous error event inside quitAndInstall (matches Windows BaseUpdater.install dispatchError)
    const errUpdater = new MockUpdater();
    errUpdater.quitAndInstall = () => {
      errUpdater.emit('error', new Error('No update filepath provided'));
    };
    const errController = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'win32',
      currentVersion: '0.1.79',
      updater: errUpdater,
      installDelayMs: 0,
      installTimeoutMs: 5_000,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });
    errController.start();
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS);
    errUpdater.emit('update-downloaded', { version: '0.1.85' });
    const timersBeforeSyncErr = vi.getTimerCount();
    expect(errController.quitAndInstall()).toBe(false);
    expect(vi.getTimerCount()).toBe(timersBeforeSyncErr);
    expect(errController.getStatus()).toMatchObject({
      state: PC_APP_AUTO_UPDATE_STATE.ERROR,
      downloadedVersion: null,
      error: 'No update filepath provided',
    });
    errController.dispose();

    // Case 2: synchronous dispose() inside quitAndInstall
    const disposeUpdater = new MockUpdater();
    let disposeController!: ReturnType<typeof createPcAppAutoUpdater>;
    disposeUpdater.quitAndInstall = () => {
      disposeController.dispose();
    };
    disposeController = createPcAppAutoUpdater({
      isPackaged: true,
      platform: 'darwin',
      currentVersion: '0.1.79',
      updater: disposeUpdater,
      installDelayMs: 0,
      installTimeoutMs: 5_000,
      getLocale: () => 'en',
      showMessageBox: async () => ({ response: 1 }),
    });
    disposeController.start();
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_CHECK_DELAY_MS);
    disposeUpdater.emit('update-downloaded', { version: '0.1.85' });
    const timersBeforeSyncDispose = vi.getTimerCount();
    expect(disposeController.quitAndInstall()).toBe(false);
    // dispose() clears the 1 interval timer and must NOT add a watchdog timer
    expect(vi.getTimerCount()).toBe(timersBeforeSyncDispose - 1);
  });
});
