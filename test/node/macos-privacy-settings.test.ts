import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV } from '../../shared/controlled-node-install.js';
import { MACOS_PRIVACY_PANE_URL, REMOTE_DESKTOP_LOCAL_PERMISSION } from '../../shared/remote-desktop-local-management.js';
import {
  consumeQueuedMacosPermissionOnboarding,
  MACOS_AIDESK_APPLICATION_PATH,
  MACOS_PERMISSION_ONBOARDING_PENDING_FILE,
  openMacosPermissionOnboarding,
  openMacosPrivacyPane,
  openOrQueueMacosPermissionOnboarding,
  openOrQueueMacosPermissionOnboardingForConsoleUser,
  probeMacosAideskAppPermissionReadiness,
  triggerStandaloneControlledNodePostInstallOnboarding,
} from '../../src/node/macos-privacy-settings.js';
import { MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH } from '../../src/node/macos-remote-desktop-responsible-spawn.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('macOS privacy panes', () => {
  it('maps every permission key to exactly one System Settings deep link', () => {
    expect(Object.keys(MACOS_PRIVACY_PANE_URL).sort()).toEqual(Object.values(REMOTE_DESKTOP_LOCAL_PERMISSION).sort());
    for (const url of Object.values(MACOS_PRIVACY_PANE_URL)) expect(url).toMatch(/^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_[A-Za-z]+$/u);
    expect(new Set(Object.values(MACOS_PRIVACY_PANE_URL)).size).toBe(3);
  });
  it('does nothing off macOS and refuses a key that is not in the table', async () => {
    for (const platform of ['win32', 'linux'] as const) expect(await openMacosPrivacyPane('accessibility', platform)).toBe(false);
    expect(await openMacosPrivacyPane('camera' as never, 'darwin')).toBe(false);
    expect(await openMacosPrivacyPane('toString' as never, 'darwin')).toBe(false);
  });

  it('launches aiDesk.to onboarding only on non-scoped macOS when bundle exists and swallows launch failures', () => {
    const launchApp = vi.fn();
    expect(openMacosPermissionOnboarding({ platform: 'linux', exists: () => true, launchApp })).toBe(false);
    expect(openMacosPermissionOnboarding({ platform: 'darwin', env: { IMCODES_HOME: '/tmp/scoped' }, exists: () => true, launchApp })).toBe(false);
    expect(openMacosPermissionOnboarding({ platform: 'darwin', env: {}, exists: () => false, launchApp })).toBe(false);
    expect(launchApp).not.toHaveBeenCalled();

    expect(openMacosPermissionOnboarding({
      platform: 'darwin',
      env: {},
      appPath: MACOS_AIDESK_APPLICATION_PATH,
      exists: () => true,
      launchApp,
    })).toBe(true);
    expect(launchApp).toHaveBeenCalledWith(MACOS_AIDESK_APPLICATION_PATH);

    expect(openMacosPermissionOnboarding({
      platform: 'darwin',
      env: {},
      exists: () => true,
      launchApp: () => { throw new Error('launch failed'); },
    })).toBe(false);
  });

  it('queues onboarding when no aiDesk.to bundle is present yet and consumes it once Application Support or Applications bundle appears', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-queue-'));
    tempDirs.push(fakeHome);
    const markerDir = join(fakeHome, '.imcodes');
    mkdirSync(markerDir, { recursive: true });
    const markerPath = join(markerDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const env = { HOME: fakeHome };
    const launchApp = vi.fn();
    let appSupportInstalled = false;
    const exists = (p: string) => (
      p === MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH
        ? appSupportInstalled
        : p === MACOS_AIDESK_APPLICATION_PATH
          ? false
          : existsSync(p)
    );
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: fakeHome, tempDir: fakeHome });
    const launchUserApp = (_user: unknown, appPath: string) => launchApp(appPath);

    // Missing bundle -> writes pending marker, does not launch.
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists, launchApp })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);
    expect(launchApp).not.toHaveBeenCalled();

    // Still no bundle when consume runs -> keeps marker.
    expect(await consumeQueuedMacosPermissionOnboarding({ platform: 'darwin', env, exists, resolveUser, launchUserApp })).toBe(false);
    expect(existsSync(markerPath)).toBe(true);

    // Delayed bundle installed into /Library/Application Support/aidesk -> consumes marker and launches onboarding.
    appSupportInstalled = true;
    expect(await consumeQueuedMacosPermissionOnboarding({ platform: 'darwin', env, exists, resolveUser, launchUserApp })).toBe(true);
    expect(existsSync(markerPath)).toBe(false);
    expect(launchApp).toHaveBeenCalledWith(MACOS_REMOTE_DESKTOP_RESPONSIBLE_APP_PATH);

    // Scoped IMCODES_HOME must never queue or consume onboarding.
    const scopedEnv = { HOME: fakeHome, IMCODES_HOME: join(fakeHome, 'scoped') };
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env: scopedEnv, exists: () => false, launchApp })).toBe('skipped');
    expect(existsSync(join(scopedEnv.IMCODES_HOME, MACOS_PERMISSION_ONBOARDING_PENDING_FILE))).toBe(false);
  });

  it('claims pending onboarding marker atomically under concurrent consumers and restores marker on launch failure', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-atomic-'));
    tempDirs.push(fakeHome);
    const stateDir = join(fakeHome, '.imcodes');
    mkdirSync(stateDir, { recursive: true });
    const markerPath = join(stateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const env = { HOME: fakeHome };
    const appExists = (p: string) => p === MACOS_AIDESK_APPLICATION_PATH;
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: fakeHome, tempDir: fakeHome });

    // Queue once, then race two concurrent consumers against the same real marker file.
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists: () => false })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);
    let launched = 0;
    const [r1, r2] = await Promise.all([
      consumeQueuedMacosPermissionOnboarding({
        platform: 'darwin',
        env,
        exists: appExists,
        resolveUser,
        launchUserApp: async () => {
          launched += 1;
          await new Promise((r) => setTimeout(r, 20));
        },
      }),
      consumeQueuedMacosPermissionOnboarding({
        platform: 'darwin',
        env,
        exists: appExists,
        resolveUser,
        launchUserApp: async () => {
          launched += 1;
        },
      }),
    ]);
    expect([r1, r2].sort()).toEqual([false, true]);
    expect(launched).toBe(1);
    expect(existsSync(markerPath)).toBe(false);

    // If open -a fails, marker MUST be restored so the next retry succeeds once user session accepts it.
    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists: () => false })).toBe('queued');
    let shouldFail = true;
    const retryLaunch = vi.fn(async () => {
      if (shouldFail) throw new Error('open_failed');
    });
    expect(await consumeQueuedMacosPermissionOnboarding({
      platform: 'darwin',
      env,
      exists: appExists,
      resolveUser,
      launchUserApp: retryLaunch,
    })).toBe(false);
    expect(existsSync(markerPath)).toBe(true);

    shouldFail = false;
    expect(await consumeQueuedMacosPermissionOnboarding({
      platform: 'darwin',
      env,
      exists: appExists,
      resolveUser,
      launchUserApp: retryLaunch,
    })).toBe(true);
    expect(existsSync(markerPath)).toBe(false);
    expect(retryLaunch).toHaveBeenCalledTimes(2);
  });

  it('probeMacosAideskAppPermissionReadiness reads quiet readiness directly from signed .pkg app bundle without remote-desktop-worker store', async () => {
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: '/Users/tester', tempDir: '/tmp' });
    let nextJson = JSON.stringify({ screenRecording: false, accessibility: false });
    const runAppCommand = vi.fn(async () => ({ stdout: nextJson, stderr: '' }));

    const r1 = await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,
      resolveUser,
      runAppCommand,
    });
    expect(r1).toEqual({ screenRecording: false, accessibility: false });
    expect(runAppCommand).toHaveBeenCalledWith(expect.objectContaining({
      appPath: MACOS_AIDESK_APPLICATION_PATH,
      args: ['--aidesk-permission-readiness'],
    }));

    nextJson = JSON.stringify({ screenRecording: true, accessibility: true });
    expect(await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,
      resolveUser,
      runAppCommand,
    })).toEqual({ screenRecording: true, accessibility: true });

    // Malformed output or missing bundle fails safely to null.
    expect(await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,
      resolveUser,
      runAppCommand: async () => ({ stdout: 'not-json', stderr: '' }),
    })).toBeNull();
    expect(await probeMacosAideskAppPermissionReadiness({
      platform: 'darwin',
      exists: () => false,
      resolveUser,
      runAppCommand,
    })).toBeNull();
  });

  it('recovers pending onboarding after a mid-launch process crash (exit 86) without leaving an orphaned claim', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-crash-'));
    tempDirs.push(fakeHome);
    const stateDir = join(fakeHome, '.imcodes');
    mkdirSync(stateDir, { recursive: true });
    const markerPath = join(stateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const claimPath = `${markerPath}.claiming`;
    const env = { HOME: fakeHome };
    const appExists = (p: string) => p === MACOS_AIDESK_APPLICATION_PATH;
    const resolveUser = async () => ({ name: 'tester', uid: 501, gid: 20, home: fakeHome, tempDir: fakeHome });

    expect(await openOrQueueMacosPermissionOnboarding({ platform: 'darwin', env, exists: () => false })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);

    const modUrl = new URL('../../src/node/macos-privacy-settings.ts', import.meta.url).href;
    const tsxLoaderUrl = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--import', tsxLoaderUrl, '--input-type=module', '-e',
        [
          `import { consumeQueuedMacosPermissionOnboarding, MACOS_AIDESK_APPLICATION_PATH } from ${JSON.stringify(modUrl)};`,
          `await consumeQueuedMacosPermissionOnboarding({`,
          `  platform: 'darwin',`,
          `  env: { HOME: ${JSON.stringify(fakeHome)} },`,
          `  exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,`,
          `  resolveUser: async () => ({ name: 'tester', uid: 501, gid: 20, home: ${JSON.stringify(fakeHome)}, tempDir: ${JSON.stringify(fakeHome)} }),`,
          `  launchUserApp: async () => { process.exit(86); },`,
          `});`,
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );
    expect(child.status).toBe(86);
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(claimPath)).toBe(true);

    // Restarted process detects dead claim PID and consumes the pending onboarding once cleanly.
    const postCrashLaunch = vi.fn(async () => {});
    expect(await consumeQueuedMacosPermissionOnboarding({
      platform: 'darwin',
      env,
      exists: appExists,
      resolveUser,
      launchUserApp: postCrashLaunch,
    })).toBe(true);
    expect(postCrashLaunch).toHaveBeenCalledTimes(1);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(claimPath)).toBe(false);
  });

  it('targets console-user state dir with user ownership under root/sudo, avoids concurrent double-launch, and skips invalid scopes', async () => {
    const fakeUserHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-console-user-'));
    tempDirs.push(fakeUserHome);
    const fakeRootHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-root-home-'));
    tempDirs.push(fakeRootHome);
    const consoleStateDir = join(fakeUserHome, '.imcodes');
    const markerPath = join(consoleStateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const user = { name: 'tester', uid: 501, gid: 20, home: fakeUserHome, tempDir: fakeUserHome };
    const rootEnv = { HOME: fakeRootHome };
    const chownCalls: Array<{ path: string; uid: number; gid: number }> = [];
    const chownHandle = vi.fn(async (path: string, handle: FileHandle, uid: number, gid: number) => {
      expect(handle.fd).toBeGreaterThanOrEqual(0);
      chownCalls.push({ path, uid, gid });
    });

    // Skip boundaries: non-macOS, headless profile, IMCODES_HOME, and missing console user session.
    const launchUserApp = vi.fn(async () => {});
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'linux',
      env: rootEnv,
      resolveUser: async () => user,
      launchUserApp,
    })).toBe('skipped');
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      headlessProfile: true,
      env: rootEnv,
      resolveUser: async () => user,
      launchUserApp,
    })).toBe('skipped');
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: { ...rootEnv, IMCODES_HOME: join(fakeRootHome, 'scoped') },
      resolveUser: async () => user,
      launchUserApp,
    })).toBe('skipped');
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: rootEnv,
      resolveUser: async () => { throw new Error('computer_use_no_active_gui_session'); },
      launchUserApp,
    })).toBe('skipped');
    expect(launchUserApp).not.toHaveBeenCalled();
    expect(existsSync(join(fakeRootHome, '.imcodes', MACOS_PERMISSION_ONBOARDING_PENDING_FILE))).toBe(false);

    // Symlink safety P0-1 counterexamples: existing symlink state dir, symlink marker, and existing regular marker
    // MUST NEVER have ownership changed or targets touched.
    const symlinkDirHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-symdir-'));
    tempDirs.push(symlinkDirHome);
    const outsideDir = mkdtempSync(join(tmpdir(), 'imcodes-onboard-outside-dir-'));
    tempDirs.push(outsideDir);
    symlinkSync(outsideDir, join(symlinkDirHome, '.imcodes'), 'dir');
    const symlinkChown = vi.fn(async () => {});
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: rootEnv,
      exists: () => false,
      resolveUser: async () => ({ ...user, home: symlinkDirHome }),
      getuid: () => 0,
      chownHandle: symlinkChown,
      launchUserApp,
    })).toBe('skipped');
    expect(symlinkChown).not.toHaveBeenCalled();
    expect(existsSync(join(outsideDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE))).toBe(false);

    const symlinkMarkerHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-symfile-'));
    tempDirs.push(symlinkMarkerHome);
    const symlinkMarkerDir = join(symlinkMarkerHome, '.imcodes');
    mkdirSync(symlinkMarkerDir, { recursive: true });
    const outsideFile = join(outsideDir, 'outside.txt');
    writeFileSync(outsideFile, 'untouched\n');
    symlinkSync(outsideFile, join(symlinkMarkerDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE), 'file');
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: rootEnv,
      exists: () => false,
      resolveUser: async () => ({ ...user, home: symlinkMarkerHome }),
      getuid: () => 0,
      chownHandle: symlinkChown,
      launchUserApp,
    })).toBe('skipped');
    expect(symlinkChown).not.toHaveBeenCalled();
    expect(readFileSync(outsideFile, 'utf8')).toBe('untouched\n');

    const existingNormalHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-existing-'));
    tempDirs.push(existingNormalHome);
    const existingNormalDir = join(existingNormalHome, '.imcodes');
    mkdirSync(existingNormalDir, { recursive: true });
    const existingMarkerFile = join(existingNormalDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    writeFileSync(existingMarkerFile, 'existing-marker\n');
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: rootEnv,
      exists: () => false,
      resolveUser: async () => ({ ...user, home: existingNormalHome }),
      getuid: () => 0,
      chownHandle: symlinkChown,
      launchUserApp,
    })).toBe('queued');
    expect(symlinkChown).not.toHaveBeenCalled();
    expect(readFileSync(existingMarkerFile, 'utf8')).toBe('existing-marker\n');

    // Root/sudo with app not yet extracted: creates user-owned console stateDir + marker via FileHandle.chown and returns 'queued'.
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: rootEnv,
      exists: () => false,
      resolveUser: async () => user,
      getuid: () => 0,
      chownHandle,
      launchUserApp,
    })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(join(fakeRootHome, '.imcodes', MACOS_PERMISSION_ONBOARDING_PENDING_FILE))).toBe(false);
    expect(chownCalls).toEqual([
      { path: consoleStateDir, uid: 501, gid: 20 },
      { path: markerPath, uid: 501, gid: 20 },
    ]);
    expect(launchUserApp).not.toHaveBeenCalled();

    // Once LaunchDaemon extracts the app and runs concurrently with installer onboarding, only one launch happens.
    let concurrentLaunches = 0;
    const appExists = (p: string) => p === MACOS_AIDESK_APPLICATION_PATH;
    const [installerResult, daemonResult] = await Promise.all([
      openOrQueueMacosPermissionOnboardingForConsoleUser({
        platform: 'darwin',
        env: rootEnv,
        exists: appExists,
        resolveUser: async () => user,
        getuid: () => 0,
        chownHandle,
        launchUserApp: async () => {
          concurrentLaunches += 1;
          await new Promise((r) => setTimeout(r, 20));
        },
      }),
      consumeQueuedMacosPermissionOnboarding({
        platform: 'darwin',
        env: rootEnv,
        exists: appExists,
        resolveUser: async () => user,
        launchUserApp: async () => {
          concurrentLaunches += 1;
        },
      }),
    ]);
    expect(concurrentLaunches).toBe(1);
    expect(installerResult === 'launched' || daemonResult).toBe(true);
    expect(existsSync(markerPath)).toBe(false);

    // Transient launch error keeps pending marker and returns 'queued' so LaunchDaemon refresh retries.
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: rootEnv,
      exists: appExists,
      resolveUser: async () => user,
      getuid: () => 0,
      chownHandle,
      launchUserApp: async () => { throw new Error('gui_unavailable'); },
    })).toBe('queued');
    expect(existsSync(markerPath)).toBe(true);

    // Subsequent clean run when app is present returns 'launched' and cleans up marker.
    expect(await openOrQueueMacosPermissionOnboardingForConsoleUser({
      platform: 'darwin',
      env: rootEnv,
      exists: appExists,
      resolveUser: async () => user,
      getuid: () => 0,
      chownHandle,
      launchUserApp,
    })).toBe('launched');
    expect(launchUserApp).toHaveBeenCalledTimes(1);
    expect(launchUserApp).toHaveBeenCalledWith(user, MACOS_AIDESK_APPLICATION_PATH);
    expect(existsSync(markerPath)).toBe(false);
  });

  it('prevents two-process duplicate launch when stale lock is read concurrently before another process reclaims and holds the new lock', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'imcodes-onboard-2proc-race-'));
    tempDirs.push(fakeHome);
    const stateDir = join(fakeHome, '.imcodes');
    mkdirSync(stateDir, { recursive: true });
    const markerPath = join(stateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    const claimPath = `${markerPath}.claiming`;
    const reclaimPath = `${claimPath}.reclaim`;
    const pausedFlag = join(fakeHome, 'child-paused-after-read.flag');
    const resumeFlag = join(fakeHome, 'resume-child.flag');
    writeFileSync(markerPath, `${Date.now()}\n`);
    writeFileSync(claimPath, JSON.stringify({
      pid: 999999,
      nonce: 'dead-nonce',
      claimId: 'dead-claim',
      createdAtMs: Date.now() - 120_000,
    }));

    const modUrl = new URL('../../src/node/macos-privacy-settings.ts', import.meta.url).href;
    const tsxLoaderUrl = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        '--import', tsxLoaderUrl, '--input-type=module', '-e',
        [
          `import { existsSync, writeFileSync } from 'node:fs';`,
          `import { consumeQueuedMacosPermissionOnboarding, MACOS_AIDESK_APPLICATION_PATH } from ${JSON.stringify(modUrl)};`,
          `let childLaunched = 0;`,
          `const consumed = await consumeQueuedMacosPermissionOnboarding({`,
          `  platform: 'darwin',`,
          `  env: { HOME: ${JSON.stringify(fakeHome)} },`,
          `  exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,`,
          `  resolveUser: async () => ({ name: 'tester', uid: 501, gid: 20, home: ${JSON.stringify(fakeHome)}, tempDir: ${JSON.stringify(fakeHome)} }),`,
          `  onBeforeReclaim: async () => {`,
          `    writeFileSync(${JSON.stringify(pausedFlag)}, '1');`,
          `    while (!existsSync(${JSON.stringify(resumeFlag)})) { await new Promise((r) => setTimeout(r, 10)); }`,
          `  },`,
          `  launchUserApp: async () => { childLaunched += 1; },`,
          `});`,
          `process.stdout.write(JSON.stringify({ consumed, childLaunched }));`,
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );
    let childStdout = '';
    child.stdout?.on('data', (chunk) => { childStdout += String(chunk); });
    const childDone = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });

    try {
      await vi.waitFor(() => expect(existsSync(pausedFlag)).toBe(true), { timeout: 5_000 });
      let parentLaunches = 0;
      let childExitDuringLaunch: number | null | undefined;
      const parentConsumed = await consumeQueuedMacosPermissionOnboarding({
        platform: 'darwin',
        env: { HOME: fakeHome },
        exists: (p) => p === MACOS_AIDESK_APPLICATION_PATH,
        resolveUser: async () => ({ name: 'tester', uid: 501, gid: 20, home: fakeHome, tempDir: fakeHome }),
        launchUserApp: async () => {
          parentLaunches += 1;
          writeFileSync(resumeFlag, '1');
          // Wait until the resumed child tries to reclaim while this parent is STILL holding the live lock.
          childExitDuringLaunch = await childDone;
        },
      });
      expect(parentConsumed).toBe(true);
      expect(parentLaunches).toBe(1);
      expect(childExitDuringLaunch).toBe(0);
      expect(JSON.parse(childStdout.trim())).toEqual({ consumed: false, childLaunched: 0 });
      expect(existsSync(markerPath)).toBe(false);
      expect(existsSync(claimPath)).toBe(false);
      expect(existsSync(reclaimPath)).toBe(false);
    } finally {
      if (!existsSync(resumeFlag)) writeFileSync(resumeFlag, '1');
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('triggers standalone controlled-node post-install onboarding only for non-pending, non-headless macOS installs and never throws', async () => {
    const openOrQueue = vi.fn(async () => 'queued' as const);
    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: false,
      disposition: 'handoff_complete',
      platform: 'darwin',
      env: {},
      openOrQueue,
    })).toBe('skipped');
    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: true,
      disposition: 'pending_setup',
      platform: 'darwin',
      env: {},
      openOrQueue,
    })).toBe('skipped');
    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: true,
      disposition: 'handoff_complete',
      platform: 'linux',
      env: {},
      openOrQueue,
    })).toBe('skipped');
    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: true,
      disposition: 'handoff_complete',
      platform: 'darwin',
      headlessProfile: true,
      env: {},
      openOrQueue,
    })).toBe('skipped');
    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: true,
      disposition: 'handoff_complete',
      platform: 'darwin',
      env: { IMCODES_HOME: '/tmp/scoped' },
      openOrQueue,
    })).toBe('skipped');
    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: true,
      disposition: 'handoff_complete',
      platform: 'darwin',
      env: { [CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV]: '1' },
      openOrQueue,
    })).toBe('skipped');
    expect(openOrQueue).not.toHaveBeenCalled();

    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: true,
      disposition: 'handoff_complete',
      platform: 'darwin',
      headlessProfile: false,
      env: {},
      openOrQueue,
    })).toBe('queued');
    expect(openOrQueue).toHaveBeenCalledTimes(1);

    expect(await triggerStandaloneControlledNodePostInstallOnboarding({
      installerLaunch: true,
      disposition: 'handoff_complete',
      platform: 'darwin',
      headlessProfile: false,
      env: {},
      openOrQueue: async () => { throw new Error('unexpected_onboarding_error'); },
    })).toBe('skipped');

    const entrySource = readFileSync(join(process.cwd(), 'src/node/index.ts'), 'utf8');
    const formatIdx = entrySource.indexOf('formatInstallSuccess(');
    const onboardingIdx = entrySource.indexOf('triggerStandaloneControlledNodePostInstallOnboarding(');
    const holdIdx = entrySource.indexOf('await holdConsoleForReader()', formatIdx);
    expect(formatIdx).toBeGreaterThan(-1);
    expect(onboardingIdx).toBeGreaterThan(formatIdx);
    expect(holdIdx).toBeGreaterThan(onboardingIdx);
  });
});
