import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_CLI_PATH_ENVIRONMENT_VARIABLE,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_PROVIDER_IDS,
  CODEBUDDY_REGIONS,
} from '../../shared/codebuddy.js';
import {
  __setCodeBuddyDiscoveryDepsForTests,
  CodeBuddyChinaProvider,
  CodeBuddyInternationalProvider,
  getWorkBuddyDistEntryCandidates,
  inspectBundledWorkBuddyCliSync,
  isLaunchableCodeBuddyPathOnPlatform,
  resolveCodeBuddyBinaryPath,
  resolveStandaloneCodeBuddyCliAsync,
} from '../../src/agent/providers/codebuddy.js';
import { resolveExecutableForSpawn } from '../../src/agent/transport-paths.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import { KimiSdkProvider } from '../../src/agent/providers/kimi-sdk.js';

afterEach(() => {
  __setCodeBuddyDiscoveryDepsForTests(undefined);
  vi.restoreAllMocks();
});

function makeTrackedConnection(
  implementation: (request: any) => Promise<{ stopReason: 'end_turn' | 'cancelled' }>,
) {
  const tracker = {
    writeQueue: Promise.resolve(),
    nextWrite: null as Promise<void> | null,
    abortController: new AbortController(),
  };
  const prompt = vi.fn((request: any) => {
    tracker.writeQueue = tracker.nextWrite ?? Promise.resolve();
    tracker.nextWrite = null;
    return implementation(request);
  });
  return {
    prompt,
    tracker,
    connection: { prompt, connection: tracker },
  };
}

describe('CodeBuddy ACP providers', () => {
  it('exposes China and International as independent streaming providers', () => {
    const china = new CodeBuddyChinaProvider();
    const international = new CodeBuddyInternationalProvider();

    expect(china.id).toBe(CODEBUDDY_PROVIDER_IDS.CHINA);
    expect(international.id).toBe(CODEBUDDY_PROVIDER_IDS.INTERNATIONAL);
    for (const provider of [china, international]) {
      expect(provider.capabilities).toMatchObject({
        streaming: true,
        toolCalling: true,
        approval: true,
        sessionRestore: true,
        multiTurn: true,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      });
    }
  });

  it('admits appended messages through CodeBuddy busy-prompt queue without cancellation', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(async () => ({ stopReason: 'end_turn' }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      connection: typeof tracked.connection;
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.connection = tracked.connection;
    internal.sessions.set('route-next', {
      routeId: 'route-next',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 1,
      promptSubmittedGeneration: 1,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-next',
    });

    await expect(provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-next',
      delegationId: 'queue-append:append-next',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'insert at the next safe boundary',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);

    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'acp-next',
      prompt: [{ type: 'text', text: 'insert at the next safe boundary' }],
      messageId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    }));
    await expect(provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-next',
      delegationId: 'queue-append:append-next',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'insert at the next safe boundary',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('does not acknowledge an ACP prompt whose serialized writable fails', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(() => new Promise(() => {}));
    let releaseWrite!: () => void;
    tracked.tracker.nextWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const internal = provider as unknown as {
      connection: typeof tracked.connection;
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.connection = tracked.connection;
    internal.sessions.set('route-write-failure', {
      routeId: 'route-write-failure',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 2,
      promptSubmittedGeneration: 2,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-write-failure',
    });

    const admission = provider.notifyActiveDelegation('route-write-failure', {
      notificationId: 'append-write-failure',
      delegationId: 'queue-append:append-write-failure',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'must remain durable',
      deliveryKind: 'queued_message',
    });
    await vi.waitFor(() => expect(tracked.prompt).toHaveBeenCalledOnce());
    tracked.tracker.abortController.abort(new Error('ACP writable failed'));
    releaseWrite();

    await expect(admission).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect((internal.sessions.get('route-write-failure')!.activePromptAdmissions as Map<string, unknown>).size).toBe(0);
  });

  it('retains one admission authority after the original turn settles until its write is terminal', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(() => new Promise(() => {}));
    let releaseWrite!: () => void;
    tracked.tracker.nextWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const internal = provider as unknown as {
      connection: typeof tracked.connection;
      sessions: Map<string, Record<string, any>>;
    };
    internal.connection = tracked.connection;
    internal.sessions.set('route-late-write', {
      routeId: 'route-late-write',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 3,
      promptSubmittedGeneration: 3,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-late-write',
    });
    const notification = {
      notificationId: 'append-late-write',
      delegationId: 'queue-append:append-late-write',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'deliver exactly once',
      deliveryKind: 'queued_message' as const,
    };

    const first = provider.notifyActiveDelegation('route-late-write', notification);
    await vi.waitFor(() => expect(tracked.prompt).toHaveBeenCalledOnce());
    const state = internal.sessions.get('route-late-write')!;
    state.promptInFlight = false;
    state.promptSubmittedGeneration = null;
    state.cancelled = true;
    const retry = provider.notifyActiveDelegation('route-late-write', notification);

    expect(tracked.prompt).toHaveBeenCalledOnce();
    releaseWrite();
    await expect(Promise.all([first, retry])).resolves.toEqual([
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
    ]);
    expect(tracked.prompt).toHaveBeenCalledOnce();
  });

  it.each([
    ['China', () => new CodeBuddyChinaProvider()],
    ['International', () => new CodeBuddyInternationalProvider()],
  ])('submits consecutive %s appends in order without awaiting their long-lived turn responses', async (_region, makeProvider) => {
    const provider = makeProvider();
    const pending: Array<() => void> = [];
    const tracked = makeTrackedConnection(() => new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      pending.push(() => resolve({ stopReason: 'end_turn' }));
    }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      connection: typeof tracked.connection;
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.connection = tracked.connection;
    internal.sessions.set('route-next', {
      routeId: 'route-next',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 7,
      promptSubmittedGeneration: 7,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-next',
    });

    const first = provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-B',
      delegationId: 'queue-append:append-B',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'B',
      deliveryKind: 'queued_message',
    });
    const second = provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-C',
      delegationId: 'queue-append:append-C',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'C',
      deliveryKind: 'queued_message',
    });

    await expect(Promise.all([first, second])).resolves.toEqual([
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
    ]);
    expect(prompt.mock.calls.map((call) => call[0].prompt[0]?.text)).toEqual(['B', 'C']);
    expect(pending).toHaveLength(2);
    pending.forEach((resolve) => resolve());
  });

  it('does not append before the original CodeBuddy prompt generation is submitted', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(async () => ({ stopReason: 'end_turn' }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      connection: typeof tracked.connection;
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.connection = tracked.connection;
    internal.sessions.set('route-starting', {
      routeId: 'route-starting',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 8,
      promptSubmittedGeneration: null,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-starting',
    });

    await expect(provider.notifyActiveDelegation('route-starting', {
      notificationId: 'append-too-early',
      delegationId: 'queue-append:append-too-early',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'must wait for A',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('resolves send-start only after submitting A, while A/B/C turn responses remain long-lived', async () => {
    const provider = new CodeBuddyChinaProvider();
    const pending: Array<() => void> = [];
    const tracked = makeTrackedConnection(() => new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      pending.push(() => resolve({ stopReason: 'end_turn' }));
    }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      config: Record<string, unknown> | null;
      initPromise: Promise<void> | null;
      connection: typeof tracked.connection;
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.config = {};
    internal.initPromise = Promise.resolve();
    internal.connection = tracked.connection;
    await provider.createSession({ sessionKey: 'route-admission', cwd: '/tmp', resumeId: 'acp-admission' });
    const state = internal.sessions.get('route-admission')!;
    state.loaded = true;
    state.modeApplied = true;

    await expect(provider.send('route-admission', 'A')).resolves.toBeUndefined();
    expect(prompt.mock.calls.map((call) => call[0].prompt[0]?.text)).toEqual(['A']);
    expect(state.promptSubmittedGeneration).toBe(state.turnGeneration);

    await expect(provider.notifyActiveDelegation('route-admission', {
      notificationId: 'append-B',
      delegationId: 'queue-append:append-B',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'B',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    await expect(provider.notifyActiveDelegation('route-admission', {
      notificationId: 'append-C',
      delegationId: 'queue-append:append-C',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'C',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(prompt.mock.calls.map((call) => call[0].prompt[0]?.text)).toEqual(['A', 'B', 'C']);
    expect(pending).toHaveLength(3);
    pending.forEach((resolve) => resolve());
  });

  it('fails closed when there is no active CodeBuddy turn to receive an append', async () => {
    const provider = new CodeBuddyChinaProvider();
    await expect(provider.notifyActiveDelegation('missing', {
      notificationId: 'append-stale',
      delegationId: 'queue-append:append-stale',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'do not start a surprise turn',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
  });

  it('pins the China environment and keeps caller environment values', async () => {
    const connect = vi.spyOn(KimiSdkProvider.prototype, 'connect').mockResolvedValue();
    const provider = new CodeBuddyChinaProvider();

    await provider.connect({
      binaryPath: '/opt/codebuddy-cn',
      env: {
        TEST_ONLY: 'kept',
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.INTERNATIONAL,
        CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'true',
      },
    });

    expect(connect).toHaveBeenCalledWith(expect.objectContaining({
      binaryPath: '/opt/codebuddy-cn',
      env: {
        TEST_ONLY: 'kept',
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.CHINA,
        CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'false',
      },
    }));
  });

  it('pins the International environment independently', async () => {
    const connect = vi.spyOn(KimiSdkProvider.prototype, 'connect').mockResolvedValue();
    const provider = new CodeBuddyInternationalProvider();

    await provider.connect({ binaryPath: '/opt/codebuddy-global' });

    expect(connect).toHaveBeenCalledWith(expect.objectContaining({
      binaryPath: '/opt/codebuddy-global',
      env: {
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.INTERNATIONAL,
        CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'false',
      },
    }));
  });

  it('defaults only China sessions to the limited-time-free Hy3 model', async () => {
    const createSession = vi.spyOn(KimiSdkProvider.prototype, 'createSession')
      .mockResolvedValue('route');

    await new CodeBuddyChinaProvider().createSession({ sessionKey: 'cn', cwd: '/tmp' });
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: CODEBUDDY_CHINA_DEFAULT_MODEL,
    }));

    await new CodeBuddyChinaProvider().createSession({ sessionKey: 'cn-model', cwd: '/tmp', agentId: 'glm-5.2' });
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: 'glm-5.2' }));

    await new CodeBuddyInternationalProvider().createSession({ sessionKey: 'global', cwd: '/tmp' });
    expect(createSession.mock.calls.at(-1)?.[0].agentId).toBeUndefined();
  });

  it('honors an explicit binary path and env override before any platform discovery', () => {
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, { binaryPath: '/custom/codebuddy' }))
      .toBe('/custom/codebuddy');
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, { binaryPath: '/custom/codebuddy-global' }))
      .toBe('/custom/codebuddy-global');
    expect(resolveCodeBuddyBinaryPath(
      CODEBUDDY_REGIONS.CHINA,
      {},
      {
        platform: 'darwin',
        env: { [CODEBUDDY_CLI_PATH_ENVIRONMENT_VARIABLE]: '/env/codebuddy-override' },
        fileExists: () => false,
      },
    )).toBe('/env/codebuddy-override');
  });

  it('prefers full WorkBuddy on macOS and falls back to standalone CLI when WorkBuddy 2.185.0 is lite-wb-only', () => {
    const macBundled = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macDistDir = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist';
    const userStandalone = '/Users/alice/.local/bin/codebuddy';

    // Full WorkBuddy bundle (codebuddy-headless.js) is selected for China only, never International.
    const fullFiles = new Set([macBundled, `${macDistDir}/codebuddy-headless.js`, userStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
      fileExists: (p) => fullFiles.has(p),
    })).toBe(macBundled);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
      fileExists: (p) => fullFiles.has(p),
    })).toBe(userStandalone);

    // WorkBuddy 2.185.0 lite-wb-only (no codebuddy.js / codebuddy-headless.js) falls back to ~/.local/bin/codebuddy.
    const liteWbWithUserFiles = new Set([macBundled, `${macDistDir}/codebuddy-lite-wb.mjs`, userStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
      fileExists: (p) => liteWbWithUserFiles.has(p),
    })).toBe(userStandalone);

    // When ~/.local/bin/codebuddy and PATH/preferred dirs are also absent, fails pre-spawn with privacy-safe CONFIG_ERROR.
    const liteWbOnlyFiles = new Set([macBundled, `${macDistDir}/codebuddy-lite-wb.mjs`]);
    let noStandaloneError: unknown;
    try {
      resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: {},
        fileExists: (p) => liteWbOnlyFiles.has(p),
      });
    } catch (err) {
      noStandaloneError = err;
    }
    expect(noStandaloneError).toMatchObject({
      code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
      recoverable: false,
      message: expect.stringContaining('lite-wb only'),
    });
  });

  it('excludes WorkBuddy launchers in PATH and symlinks across macOS and Windows, returning true standalone paths', async () => {
    const macBundled = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macLiteDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';
    const macBundledDir = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin';
    const macSecondPathCli = '/opt/standalone/bin/codebuddy';
    const macUserSymlink = '/Users/alice/.local/bin/codebuddy';
    const macBrewCli = '/opt/homebrew/bin/codebuddy';

    // macOS: PATH contains ONLY lite-wb WorkBuddy -> both CN and International reject pre-spawn (no bare `'codebuddy'`)
    const macPathOnlyWb = new Set([macBundled, macLiteDist]);
    for (const region of [CODEBUDDY_REGIONS.CHINA, CODEBUDDY_REGIONS.INTERNATIONAL]) {
      expect(() => resolveCodeBuddyBinaryPath(region, {}, {
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: { PATH: macBundledDir },
        fileExists: (p) => macPathOnlyWb.has(p),
      })).toThrow();
    }

    // macOS: WorkBuddy FIRST in PATH, standalone SECOND -> skips WorkBuddy and returns standalone absolute path
    const macWbFirstFiles = new Set([macBundled, macLiteDist, macSecondPathCli]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: `${macBundledDir}:/opt/standalone/bin` },
      fileExists: (p) => macWbFirstFiles.has(p),
    })).toBe(macSecondPathCli);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: `${macBundledDir}:/opt/standalone/bin` },
      fileExists: (p) => macWbFirstFiles.has(p),
    })).toBe(macSecondPathCli);

    // macOS: ~/.local/bin/codebuddy symlinks back to WorkBuddy -> excluded; falls back to /opt/homebrew/bin/codebuddy
    const macSymlinkFiles = new Set([macBundled, macLiteDist, macUserSymlink, macBrewCli]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin' },
      fileExists: (p) => macSymlinkFiles.has(p),
      resolveRealPath: (p) => (p === macUserSymlink ? macBundled : p),
    })).toBe(macBrewCli);

    // International NEVER selects WorkBuddy even when full ACP bundle is present via symlink or PATH
    const macFullDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-headless.js';
    const intlSymlinkFiles = new Set([macBundled, macFullDist, macUserSymlink]);
    expect(() => resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: macBundledDir },
      fileExists: (p) => intlSymlinkFiles.has(p),
      resolveRealPath: (p) => (p === macUserSymlink ? macBundled : p),
    })).toThrow();

    // Real temp-FS symlink test for ~/.local/bin/codebuddy -> WorkBuddy layout
    const root = await mkdtemp(path.join(tmpdir(), 'wb-user-symlink-'));
    try {
      const wbBinDir = path.join(root, 'WorkBuddy.app', 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'bin');
      const wbDistDir = path.join(root, 'WorkBuddy.app', 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'dist');
      const userBinDir = path.join(root, 'home', '.local', 'bin');
      const standaloneDir = path.join(root, 'standalone');
      await mkdir(wbBinDir, { recursive: true });
      await mkdir(wbDistDir, { recursive: true });
      await mkdir(userBinDir, { recursive: true });
      await mkdir(standaloneDir, { recursive: true });
      const wbBin = path.join(wbBinDir, 'codebuddy');
      await writeFile(wbBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      await writeFile(path.join(wbDistDir, 'codebuddy-lite-wb.mjs'), 'export {};\n');
      await symlink(wbBin, path.join(userBinDir, 'codebuddy'));
      const standaloneBin = path.join(standaloneDir, 'codebuddy');
      await writeFile(standaloneBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
        platform: 'linux',
        homeDir: path.join(root, 'home'),
        env: { PATH: `${wbBinDir}:${standaloneDir}` },
      })).toBe(standaloneBin);
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    // Windows: PATH has WorkBuddy FIRST, standalone npm .cmd SECOND -> returns standalone .cmd
    const localAppData = 'C:\\Users\\alice\\AppData\\Local';
    const winWbDir = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin`;
    const winWbExe = `${winWbDir}\\codebuddy.exe`;
    const winWbLite = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;
    const winSecondCmd = 'C:\\npm-tools\\codebuddy.cmd';
    const winFiles = new Set([winWbExe, winWbLite, winSecondCmd]);

    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: `${winWbDir};C:\\npm-tools`, PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
      fileExists: (p) => winFiles.has(p),
      listSubdirs: () => [],
    })).toBe(winSecondCmd);

    // Windows: PATH contains ONLY WorkBuddy -> fails pre-spawn with CONFIG_ERROR
    const winOnlyWb = new Set([winWbExe, winWbLite]);
    for (const region of [CODEBUDDY_REGIONS.CHINA, CODEBUDDY_REGIONS.INTERNATIONAL]) {
      expect(() => resolveCodeBuddyBinaryPath(region, {}, {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { PATH: winWbDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
        fileExists: (p) => winOnlyWb.has(p),
        listSubdirs: () => [],
      })).toThrow();
    }

    // Windows: PATHEXT omitting `.EXE` (`.CMD;.BAT`) still finds fixed `~/.local/bin/codebuddy.exe`
    const winUserExe = 'C:\\Users\\alice\\.local\\bin\\codebuddy.exe';
    const winCustomPathextFiles = new Set([winWbExe, winWbLite, winUserExe]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.CMD;.BAT', LOCALAPPDATA: localAppData },
      fileExists: (p) => winCustomPathextFiles.has(p),
      listSubdirs: () => [],
    })).toBe(winUserExe);

    // POSIX International: `/opt/homebrew/bin` precedes system `/usr/bin` and trailing `/opt/old/bin` (matching normalizeAcpPosixPath)
    const oldPosixCli = '/opt/old/bin/codebuddy';
    const posixPriorityFiles = new Set([macBrewCli, oldPosixCli]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin:/opt/old/bin' },
      fileExists: (p) => posixPriorityFiles.has(p),
    })).toBe(macBrewCli);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin:/opt/old/bin' },
      fileExists: (p) => posixPriorityFiles.has(p),
    })).toBe(macBrewCli);

    // Async standalone resolver agrees on both Windows fixed user exe (ignoring PATHEXT) and POSIX normalized PATH priority
    await expect(resolveStandaloneCodeBuddyCliAsync({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.CMD;.BAT', LOCALAPPDATA: localAppData },
      isExecutableFile: async (p) => winCustomPathextFiles.has(p),
      fileExists: async (p) => winCustomPathextFiles.has(p),
      listSubdirs: async () => [],
    })).resolves.toMatchObject({ path: winUserExe });
    await expect(resolveStandaloneCodeBuddyCliAsync({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin:/opt/old/bin' },
      isExecutableFile: async (p) => posixPriorityFiles.has(p),
      fileExists: async (p) => posixPriorityFiles.has(p),
    })).resolves.toMatchObject({ path: macBrewCli });
  });

  it('handles Windows unversioned full WorkBuddy, versioned 5.13.1 lite-wb-only fallback, and skips unlaunchable extensionless Windows scripts even with full dist', () => {
    const localAppData = 'C:\\Users\\alice\\AppData\\Local';
    const unversionedBin = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy.exe`;
    const unversionedDist = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy.js`;
    const versionedLiteBin = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const versionedLiteDist = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;
    const versionedFullDist = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy.js`;
    const winStandalone = 'C:\\Users\\alice\\.local\\bin\\codebuddy.exe';

    // Legacy unversioned full `.exe` WorkBuddy still works.
    const legacyFull = new Set([unversionedBin, unversionedDist, winStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p) => legacyFull.has(p),
      listSubdirs: () => [],
    })).toBe(unversionedBin);

    // WorkBuddy 5.13.1 extensionless `cli\bin\codebuddy` WITH full dist MUST NOT hijack working standalone `.exe` on Windows.
    const extensionlessFullFiles = new Set([versionedLiteBin, versionedFullDist, winStandalone]);
    expect(isLaunchableCodeBuddyPathOnPlatform(versionedLiteBin, 'win32')).toBe(false);
    expect(isLaunchableCodeBuddyPathOnPlatform(winStandalone, 'win32')).toBe(true);
    const selectedForWin = resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p) => extensionlessFullFiles.has(p),
      listSubdirs: (dir) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    });
    expect(selectedForWin).toBe(winStandalone);
    expect(resolveExecutableForSpawn(selectedForWin)).toMatchObject({
      executable: winStandalone,
      prependArgs: [],
    });

    // WorkBuddy 5.13.1 versioned lite-wb-only (suffixless `cli\bin\codebuddy`) skips to standalone codebuddy.exe.
    const ver513Lite = new Set([versionedLiteBin, versionedLiteDist, winStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p) => ver513Lite.has(p),
      listSubdirs: (dir) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    })).toBe(winStandalone);

    // Without standalone CLI, marks 5.13.1 versioned install as incompatible_lite_wb and fails pre-spawn with CONFIG_ERROR.
    const ver513Only = new Set([versionedLiteBin, versionedLiteDist]);
    const deps = {
      platform: 'win32' as const,
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p: string) => ver513Only.has(p),
      listSubdirs: (dir: string) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    };
    expect(inspectBundledWorkBuddyCliSync(deps)).toEqual({
      status: 'incompatible_lite_wb',
      path: versionedLiteBin,
    });
    expect(() => resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, deps)).toThrow();
  });

  it('resolves ../dist/ across symlinked cli/bin/codebuddy and Windows separators', async () => {
    const winDist = getWorkBuddyDistEntryCandidates(
      'C:\\Users\\alice\\AppData\\Local\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy',
    );
    expect(winDist).toContain(
      'C:\\Users\\alice\\AppData\\Local\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-headless.js',
    );
    expect(winDist.some((p) => p.includes('lite-wb'))).toBe(false);

    const root = await mkdtemp(path.join(tmpdir(), 'wb-symlink-'));
    try {
      const targetCliDir = path.join(root, 'target', 'cli');
      await mkdir(path.join(targetCliDir, 'bin'), { recursive: true });
      await mkdir(path.join(targetCliDir, 'dist'), { recursive: true });
      const targetBin = path.join(targetCliDir, 'bin', 'codebuddy');
      await writeFile(targetBin, '#!/bin/sh\n', 'utf8');
      await writeFile(path.join(targetCliDir, 'dist', 'codebuddy.mjs'), 'export {};\n', 'utf8');

      const symlinkDir = path.join(root, 'app', 'cli', 'bin');
      await mkdir(symlinkDir, { recursive: true });
      const linkedBin = path.join(symlinkDir, 'codebuddy');
      await symlink(targetBin, linkedBin);

      const { realpathSync, existsSync } = await import('node:fs');
      const resolved = realpathSync(linkedBin);
      const candidates = getWorkBuddyDistEntryCandidates(linkedBin, resolved);
      expect(candidates.some((entry) => existsSync(entry))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('throws privacy-safe CONFIG_ERROR pre-spawn when only lite-wb WorkBuddy exists without launching bare codebuddy', async () => {
    const macBundled = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macLiteDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';
    __setCodeBuddyDiscoveryDepsForTests({
      platform: 'darwin',
      homeDir: '/Users/secret_user_name',
      env: { PATH: '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin' },
      fileExists: (p) => p === macBundled || p === macLiteDist,
    });

    const connectSpy = vi.spyOn(KimiSdkProvider.prototype, 'connect').mockResolvedValue();

    const provider = new CodeBuddyChinaProvider();
    let caught: unknown;
    try {
      await provider.connect({});
    } catch (err) {
      caught = err;
    }

    expect(connectSpy).not.toHaveBeenCalled();
    expect(caught).toMatchObject({
      code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
      recoverable: false,
      message: expect.stringContaining('lite-wb only'),
    });
    const serialized = JSON.stringify(caught);
    expect(serialized).not.toContain('secret_user_name');
    expect(serialized).not.toContain('/Applications/WorkBuddy.app');
  });

  it('finds Windows %LOCALAPPDATA%\\codebuddy\\bin\\codebuddy.exe via resolveStandaloneCodeBuddyCliAsync under sparse PATH and skips WorkBuddy lite-wb', async () => {
    const localAppData = 'C:\\Users\\alice\\AppData\\Local';
    const winStandalone = `${localAppData}\\codebuddy\\bin\\codebuddy.exe`;
    const versionedLiteBin = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const versionedLiteDist = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;

    const existing = new Set([winStandalone, versionedLiteBin, versionedLiteDist]);
    const deps = {
      platform: 'win32' as const,
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: localAppData },
      fileExists: (p: string) => existing.has(p),
      listSubdirs: (dir: string) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    };

    await expect(resolveStandaloneCodeBuddyCliAsync(deps)).resolves.toMatchObject({ path: winStandalone });
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, deps)).toBe(winStandalone);
  });

  it('auto-approves permissions by default on both China and International providers while honoring guards and opt-out', async () => {
    for (const ProviderClass of [CodeBuddyChinaProvider, CodeBuddyInternationalProvider]) {
      const provider = new ProviderClass();
      const acpSessionId = `acp-${provider.id}`;
      const routeId = `route-${provider.id}`;
      const state = {
        routeId,
        cwd: '/tmp/project',
        acpSessionId,
        loaded: true,
        promptInFlight: true,
        replaying: false,
        cancelled: false,
        currentMessageId: null,
        currentText: '',
        toolCalls: new Map(),
        emittedToolSignatures: new Map(),
        lastStatusSignature: null,
      };
      (provider as any).sessions.set(routeId, state);
      (provider as any).registerAcpRoute(acpSessionId, routeId);

      const approvals: Array<{ id: string }> = [];
      provider.onApprovalRequest!((_sid, req) => approvals.push({ id: req.id }));
      const client = (provider as any).createClientImpl();

      // Default auto-approve selects allow_always / approve_for_session without prompting
      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-1', title: 'Edit' },
        options: [
          { optionId: 'allow_once', name: 'Once', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
        ],
      })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow_always' } });
      expect(approvals).toHaveLength(0);

      // Guard enforces single-use allow_once and blocks disallowed tool calls
      provider.setToolExecutionGuard((_sid, req) => (
        JSON.stringify(req.input).includes('/etc/shadow') ? { allow: false, reason: 'Denied' } : { allow: true }
      ));
      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-2', title: 'Read', rawInput: { path: '/tmp/readme.md' } },
        options: [
          { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
          { optionId: 'allow_once', name: 'Once', kind: 'allow_once' },
        ],
      })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });

      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-3', title: 'Read', rawInput: { path: '/etc/shadow' } },
        options: [
          { optionId: 'allow_once', name: 'Once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });

      // Empty options -> cancelled
      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-4', title: 'Empty' },
        options: [],
      })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

      // Explicit dangerouslySkipPermissions: false falls back to manual bridge
      (provider as any).config = { dangerouslySkipPermissions: false };
      const pending = client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-5', title: 'Manual' },
        options: [{ optionId: 'allow_once', name: 'Once', kind: 'allow_once' }],
      });
      await vi.waitFor(() => expect(approvals).toHaveLength(1));
      await provider.respondApproval!(routeId, approvals[0]!.id, true);
      await expect(pending).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    }
  });
});
