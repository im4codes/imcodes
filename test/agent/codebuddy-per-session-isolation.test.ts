import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_REGIONS,
} from '../../shared/codebuddy.js';
import { AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES } from '../../shared/agent-delegation.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import {
  __setCodeBuddyDiscoveryDepsForTests,
  CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE,
  CodeBuddyChinaProvider,
  CodeBuddyInternationalProvider,
} from '../../src/agent/providers/codebuddy.js';

interface FakeIsolatedSlot {
  id: number;
  sessionId: string;
  env: Record<string, string | undefined> | undefined;
  child: EventEmitter & { killed: boolean; exitCode: number | null; signalCode: NodeJS.Signals | null; stdin: { end: ReturnType<typeof vi.fn> }; kill: ReturnType<typeof vi.fn> };
  connection: {
    newSession: ReturnType<typeof vi.fn>;
    loadSession: ReturnType<typeof vi.fn>;
    unstable_setSessionModel: ReturnType<typeof vi.fn>;
    prompt: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    closeSession: ReturnType<typeof vi.fn>;
  };
  transport: Record<string, unknown>;
}

function makeFakeChild(id: number): FakeIsolatedSlot['child'] {
  const child = new EventEmitter() as FakeIsolatedSlot['child'];
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn(() => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit('exit', 0, null));
    return true;
  });
  Object.defineProperty(child, 'pid', { value: 10_000 + id });
  return child;
}

function installFakePerSessionSpawner(
  provider: CodeBuddyChinaProvider | CodeBuddyInternationalProvider,
  handlers?: {
    onNewSession?: (slot: FakeIsolatedSlot, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onLoadSession?: (slot: FakeIsolatedSlot, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onPrompt?: (slot: FakeIsolatedSlot, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  },
) {
  const slots: FakeIsolatedSlot[] = [];
  const tornDown: FakeIsolatedSlot[] = [];
  const internals = provider as unknown as {
    sessions: Map<string, Record<string, unknown>>;
    config: Record<string, unknown> | null;
    startAcpServer: (
      config: Record<string, unknown>,
      isolatedFor?: { sessionId: string; state: Record<string, unknown>; transport: Record<string, unknown> },
    ) => Promise<void>;
    teardownIsolatedTransportSlot: (transport: Record<string, unknown>) => Promise<void>;
    waitForAcpWrite: () => Promise<boolean>;
    forceFailWedgedTurnOnStaleWatchdog: (
      sessionId: string,
      state: Record<string, unknown>,
      opts?: { expectedGeneration?: number; reason?: string; errorMessage?: string },
    ) => Promise<void>;
  };

  vi.spyOn(internals, 'waitForAcpWrite').mockResolvedValue(true);
  vi.spyOn(internals, 'teardownIsolatedTransportSlot').mockImplementation(async (transport) => {
    const slot = slots.find((s) => s.transport === transport);
    if (slot) {
      slot.child.kill();
      tornDown.push(slot);
    }
    transport.child = null;
    transport.connection = null;
    transport.initPromise = null;
  });

  const startSpy = vi.spyOn(internals, 'startAcpServer').mockImplementation(async (config, isolatedFor) => {
    if (!isolatedFor) {
      throw new Error('Expected isolatedFor when perSessionTransport is enabled');
    }
    const id = slots.length + 1;
    const child = makeFakeChild(id);
    const connection: FakeIsolatedSlot['connection'] = {
      newSession: vi.fn(async (params: Record<string, unknown>) => {
        if (handlers?.onNewSession) return await handlers.onNewSession(slot, params);
        return {
          sessionId: `cb-sess-${id}`,
          models: {
            currentModelId: 'hy4std',
            availableModels: [
              { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
              { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
              { modelId: 'hy4.1-flash', name: 'Hy4.1 flash', description: 'x0.03 credits' },
            ],
          },
        };
      }),
      loadSession: vi.fn(async (params: Record<string, unknown>) => {
        if (handlers?.onLoadSession) return await handlers.onLoadSession(slot, params);
        return {
          sessionId: String(params.sessionId),
          models: {
            currentModelId: 'hy4std',
            availableModels: [
              { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
              { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
              { modelId: 'hy4.1-flash', name: 'Hy4.1 flash', description: 'x0.03 credits' },
            ],
          },
        };
      }),
      unstable_setSessionModel: vi.fn(async () => ({})),
      prompt: vi.fn(async (params: Record<string, unknown>) => {
        if (handlers?.onPrompt) return await handlers.onPrompt(slot, params);
        return { stopReason: 'end_turn' };
      }),
      cancel: vi.fn(async () => ({})),
      closeSession: vi.fn(async () => ({})),
    };
    const slot: FakeIsolatedSlot = {
      id,
      sessionId: isolatedFor.sessionId,
      env: config.env as Record<string, string | undefined> | undefined,
      child,
      connection,
      transport: isolatedFor.transport,
    };
    slots.push(slot);
    isolatedFor.transport.child = child;
    isolatedFor.transport.connection = connection;
    isolatedFor.transport.initPromise = Promise.resolve();
  });

  return { slots, tornDown, internals, startSpy };
}

afterEach(() => {
  __setCodeBuddyDiscoveryDepsForTests(null);
  vi.restoreAllMocks();
});

describe('CodeBuddy per-session ACP isolation', () => {
  it('enables perSessionTransport and perSessionModelProbe on both China and International providers and preserves lazy env-pinned connect', async () => {
    const china = new CodeBuddyChinaProvider();
    const intl = new CodeBuddyInternationalProvider();

    expect((china as unknown as { profile: { perSessionTransport?: boolean; perSessionModelProbe?: boolean } }).profile).toMatchObject({
      perSessionTransport: true,
      perSessionModelProbe: true,
      defaultModel: CODEBUDDY_CHINA_DEFAULT_MODEL,
    });
    expect((intl as unknown as { profile: { perSessionTransport?: boolean; perSessionModelProbe?: boolean; defaultModel?: string } }).profile).toMatchObject({
      perSessionTransport: true,
      perSessionModelProbe: true,
    });
    expect((intl as unknown as { profile: { defaultModel?: string } }).profile.defaultModel).toBeUndefined();
    expect(china.capabilities.activeDelegationNotification).toBe(AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE);
    expect(intl.capabilities.activeDelegationNotification).toBe(AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE);

    const cnHarness = installFakePerSessionSpawner(china);
    const intlHarness = installFakePerSessionSpawner(intl);

    // Lazy connect must NOT spawn any process up front, yet still stores pinned env + binaryPath.
    await china.connect({ binaryPath: '/opt/codebuddy-cn', env: { CUSTOM_FLAG: '1' } });
    await intl.connect({ binaryPath: '/opt/codebuddy-intl' });
    expect(cnHarness.startSpy).not.toHaveBeenCalled();
    expect(intlHarness.startSpy).not.toHaveBeenCalled();
    expect(cnHarness.internals.config).toMatchObject({
      binaryPath: '/opt/codebuddy-cn',
      env: {
        CUSTOM_FLAG: '1',
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.CHINA,
        [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'false',
      },
    });
    expect(intlHarness.internals.config).toMatchObject({
      binaryPath: '/opt/codebuddy-intl',
      env: {
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.INTERNATIONAL,
        [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'false',
      },
    });

    await china.disconnect();
    await intl.disconnect();
  });

  it('spawns two completely isolated codebuddy --acp processes for two concurrent sessions (no shared AcpView or MCP eviction)', async () => {
    const provider = new CodeBuddyChinaProvider();
    const { slots, tornDown, internals } = installFakePerSessionSpawner(provider);

    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const sA = await provider.createSession({ sessionKey: 'cb-a', cwd: '/tmp', agentId: 'hy4.1-flash' });
    const sB = await provider.createSession({ sessionKey: 'cb-b', cwd: '/tmp', agentId: 'hy4std' });

    await Promise.all([provider.send(sA, 'hello A'), provider.send(sB, 'hello B')]);

    expect(slots).toHaveLength(2);
    expect(slots[0]!.sessionId).toBe('cb-a');
    expect(slots[1]!.sessionId).toBe('cb-b');
    expect(slots[0]!.child).not.toBe(slots[1]!.child);
    expect(slots[0]!.connection).not.toBe(slots[1]!.connection);
    // Each isolated process receives exactly one newSession call and its own model selection.
    expect(slots[0]!.connection.newSession).toHaveBeenCalledTimes(1);
    expect(slots[1]!.connection.newSession).toHaveBeenCalledTimes(1);
    expect(slots[0]!.env).toMatchObject({
      [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.CHINA,
      [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'false',
    });
    expect(slots[1]!.env).toMatchObject({
      [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.CHINA,
      [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'false',
    });
    expect(slots[0]!.connection.unstable_setSessionModel).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'cb-sess-1',
      modelId: 'hy4.1-flash',
    }));
    expect(slots[1]!.connection.unstable_setSessionModel).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'cb-sess-2',
      modelId: 'hy4std',
    }));
    expect(slots[0]!.connection.unstable_setSessionModel).toHaveBeenCalledTimes(1);
    expect(slots[1]!.connection.unstable_setSessionModel).toHaveBeenCalledTimes(1);
    expect(internals.sessions.get(sA)?.model).toBe('hy4.1-flash');
    expect(internals.sessions.get(sB)?.model).toBe('hy4std');

    // Ending session A disposes ONLY slot 1; sibling slot 2 remains alive and usable.
    await provider.endSession(sA);
    expect(tornDown).toEqual([slots[0]]);
    expect(slots[1]!.child.killed).toBe(false);

    await provider.send(sB, 'still alive');
    expect(slots[1]!.connection.prompt).toHaveBeenCalledTimes(2);
    expect(slots).toHaveLength(2);

    await provider.disconnect();
    expect(tornDown).toContain(slots[1]);
  });

  it('disposes ONLY session A on AUTH_FAILED prompt error (preserving resumeId after success, clearing before) and respawns fresh next turn', async () => {
    const provider = new CodeBuddyChinaProvider();
    let failSlot1Auth = false;
    let failSlot3Auth = false;
    const { slots, tornDown, internals } = installFakePerSessionSpawner(provider, {
      onPrompt: async (slot) => {
        if (slot.id === 1 && failSlot1Auth) {
          throw { code: -32000, message: '401 Authentication required' };
        }
        if (slot.id === 3 && failSlot3Auth) {
          throw { code: -32000, message: '401 Authentication required' };
        }
        return { stopReason: 'end_turn' };
      },
    });
    const errors: Array<{ sessionId: string; code: string }> = [];
    provider.onError((sid, err) => errors.push({ sessionId: sid, code: err.code }));

    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const sA = await provider.createSession({ sessionKey: 'cb-auth-a', cwd: '/tmp' });
    const sB = await provider.createSession({ sessionKey: 'cb-auth-b', cwd: '/tmp' });

    // Turn 1 succeeds on both sessions so hasSuccessfulTurn=true.
    await provider.send(sA, 'first A');
    await provider.send(sB, 'first B');
    expect(slots).toHaveLength(2);
    const originalResumeIdA = internals.sessions.get(sA)?.acpSessionId;
    expect(originalResumeIdA).toBe('cb-sess-1');

    // Session A hits 401 AUTH_FAILED -> ONLY slot 1 is disposed; resumeId preserved; slot 2 untouched.
    failSlot1Auth = true;
    await provider.send(sA, 'trigger 401');
    await vi.waitFor(() => expect(tornDown).toContain(slots[0]));
    expect(errors.some((e) => e.sessionId === sA && e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true);
    expect(internals.sessions.get(sA)?.acpSessionId).toBe(originalResumeIdA);
    expect(slots[1]!.child.killed).toBe(false);

    // Next turn on session A spawns a fresh isolated child (slot 3) and resumes history via loadSession.
    await provider.send(sA, 'after relogin');
    expect(slots).toHaveLength(3);
    expect(slots[2]!.sessionId).toBe('cb-auth-a');
    expect(slots[2]!.connection.loadSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: originalResumeIdA,
    }));

    // Sibling session B never respawned.
    await provider.send(sB, 'second B');
    expect(slots).toHaveLength(3);
    expect(slots[1]!.connection.prompt).toHaveBeenCalledTimes(2);

    // Unsucceeded session hitting AUTH_FAILED clears its poisoned acpSessionId and disposes its child.
    const sC = await provider.createSession({ sessionKey: 'cb-auth-c', cwd: '/tmp' });
    const failLoadProvider = new CodeBuddyChinaProvider();
    const failHarness = installFakePerSessionSpawner(failLoadProvider, {
      onNewSession: async () => {
        throw { code: -32000, message: '401 Authentication required' };
      },
    });
    await failLoadProvider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const sUnauth = await failLoadProvider.createSession({ sessionKey: 'cb-unauth', cwd: '/tmp' });
    await expect(failLoadProvider.send(sUnauth, 'boom')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
    });
    expect(failHarness.tornDown).toHaveLength(1);
    expect(failHarness.internals.sessions.get(sUnauth)?.acpSessionId).toBeUndefined();
    expect(sC).toBe('cb-auth-c');

    await failLoadProvider.disconnect();
    await provider.disconnect();
  });

  it('disposes ONLY the wedged isolated child on cancel-grace teardown while sibling keeps running', async () => {
    const provider = new CodeBuddyChinaProvider();
    const { slots, tornDown, internals } = installFakePerSessionSpawner(provider, {
      onPrompt: async (slot) => {
        if (slot.id === 1) {
          // Simulate wedged CodeBuddy AcpView loop that never resolves prompt RPC.
          return await new Promise<Record<string, unknown>>(() => {});
        }
        return { stopReason: 'end_turn' };
      },
    });

    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const sA = await provider.createSession({ sessionKey: 'cb-wedge-a', cwd: '/tmp', resumeId: 'hist-a' });
    const sB = await provider.createSession({ sessionKey: 'cb-healthy-b', cwd: '/tmp' });

    await provider.send(sA, 'hang me');
    await provider.send(sB, 'run fine');
    expect(slots).toHaveLength(2);

    const stateA = internals.sessions.get(sA)!;
    const genA = Number(stateA.turnGeneration);
    await internals.forceFailWedgedTurnOnStaleWatchdog(sA, stateA, { expectedGeneration: genA });

    expect(tornDown).toEqual([slots[0]]);
    expect(stateA.acpSessionId).toBe('hist-a');
    expect(slots[1]!.child.killed).toBe(false);

    // Next turn on A spawns a fresh isolated child (slot 3) and resumes hist-a cleanly.
    await provider.send(sA, 'recovered');
    expect(slots).toHaveLength(3);
    expect(slots[2]!.connection.loadSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'hist-a',
    }));

    await provider.disconnect();
  });

  it('probes models via a coalesced one-shot isolated child, tears it down immediately, and fences stale probes across refreshAuthAfterLogin/disconnect', async () => {
    const provider = new CodeBuddyChinaProvider();
    let releaseFirstProbe!: () => void;
    let probeCount = 0;
    const { slots, tornDown } = installFakePerSessionSpawner(provider, {
      onNewSession: async () => {
        probeCount += 1;
        if (probeCount === 1) {
          await new Promise<void>((resolve) => { releaseFirstProbe = resolve; });
          return {
            sessionId: 'probe-stale',
            models: {
              currentModelId: 'stale-model',
              availableModels: [{ modelId: 'stale-model', name: 'Stale' }],
            },
          };
        }
        return {
          sessionId: 'probe-fresh',
          models: {
            currentModelId: 'hy4std',
            availableModels: [
              { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
              { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
            ],
          },
        };
      },
    });

    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    // Two concurrent listModels() coalesce onto ONE isolated probe child.
    const p1 = provider.listModels();
    const p2 = provider.listModels();
    await vi.waitFor(() => expect(slots[0]?.connection.newSession).toHaveBeenCalledWith(expect.objectContaining({
      mcpServers: [],
    })));

    // Auth refresh while probe 1 is in flight invalidates modelCacheEpoch:
    // p1 MUST discard stale probe 1, while waiting p2 sees the new epoch and retries with fresh probe 2.
    await provider.refreshAuthAfterLogin();
    releaseFirstProbe();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(slots).toHaveLength(2);
    expect(tornDown).toHaveLength(2);
    const expectedFresh = {
      models: [
        { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
        { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', free: true },
      ],
      defaultModel: CODEBUDDY_CHINA_DEFAULT_MODEL,
      isAuthenticated: true,
    };
    // Neither call may ever return or cache the stale pre-login model.
    expect(JSON.stringify(r1)).not.toContain('stale-model');
    expect(JSON.stringify(r2)).not.toContain('stale-model');
    expect(r2).toEqual(expectedFresh);
    expect(provider.getCachedModels()).toEqual(expectedFresh);

    // Cached result avoids spawning a third process.
    const cached = await provider.listModels();
    expect(slots).toHaveLength(2);
    expect(cached.defaultModel).toBe(CODEBUDDY_CHINA_DEFAULT_MODEL);

    await provider.disconnect();
  });

  it('tears down an in-flight isolated model probe child on disconnect()', async () => {
    const provider = new CodeBuddyChinaProvider();
    let releaseProbe!: () => void;
    const { slots, tornDown } = installFakePerSessionSpawner(provider, {
      onNewSession: async () => {
        await new Promise<void>((resolve) => { releaseProbe = resolve; });
        return {
          sessionId: 'probe-after-disconnect',
          models: {
            currentModelId: 'hy4std',
            availableModels: [{ modelId: 'hy4std', name: 'Hy4' }],
          },
        };
      },
    });

    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const listP = provider.listModels();
    await vi.waitFor(() => expect(slots[0]?.connection.newSession).toHaveBeenCalledTimes(1));

    const disconnectP = provider.disconnect();
    await vi.waitFor(() => expect(tornDown).toHaveLength(1));
    releaseProbe();
    await Promise.all([disconnectP, listP]);
    expect(provider.getCachedModels()).toBeNull();
  });

  it('still rejects lite-wb WorkBuddy with privacy-safe CONFIG_ERROR pre-spawn under perSessionTransport', async () => {
    const macBundled = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macLiteDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';
    __setCodeBuddyDiscoveryDepsForTests({
      platform: 'darwin',
      homeDir: '/Users/secret_user_name',
      env: { PATH: '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin' },
      fileExists: (p) => p === macBundled || p === macLiteDist,
    });

    const provider = new CodeBuddyChinaProvider();
    const { startSpy } = installFakePerSessionSpawner(provider);
    await expect(provider.connect({})).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
      recoverable: false,
      message: expect.stringContaining('lite-wb only'),
    });
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('R2-P0-1: prevents conflicting session env from overriding pinned region and deferred-dispatch vars across both regions and Windows case variants', async () => {
    const china = new CodeBuddyChinaProvider();
    const intl = new CodeBuddyInternationalProvider();
    await china.connect({ binaryPath: '/opt/codebuddy-cn' });
    await intl.connect({ binaryPath: '/opt/codebuddy-intl' });

    const cnState = {
      routeId: 'cn-env',
      cwd: '/tmp',
      env: {
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.INTERNATIONAL,
        [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'true',
        KEEP_SESSION_VAR: 'cn-kept',
      },
    };
    const intlState = {
      routeId: 'intl-env',
      cwd: '/tmp',
      env: {
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.CHINA,
        [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'true',
        KEEP_SESSION_VAR: 'intl-kept',
      },
    };

    const cnEnv = (china as unknown as {
      resolveEffectiveEnv: (state: unknown, opts: { isolated: boolean }) => Record<string, string | undefined>;
      applyPinnedEnv: (env: Record<string, string | undefined>, platform?: NodeJS.Platform) => Record<string, string | undefined>;
    }).resolveEffectiveEnv(cnState, { isolated: true });
    expect(cnEnv[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.CHINA);
    expect(cnEnv[CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]).toBe('false');
    expect(cnEnv.KEEP_SESSION_VAR).toBe('cn-kept');

    const intlEnv = (intl as unknown as {
      resolveEffectiveEnv: (state: unknown, opts: { isolated: boolean }) => Record<string, string | undefined>;
    }).resolveEffectiveEnv(intlState, { isolated: true });
    expect(intlEnv[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.INTERNATIONAL);
    expect(intlEnv[CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]).toBe('false');
    expect(intlEnv.KEEP_SESSION_VAR).toBe('intl-kept');

    // Windows case-insensitive collision check
    const winEnv = (china as unknown as {
      applyPinnedEnv: (env: Record<string, string | undefined>, platform?: NodeJS.Platform) => Record<string, string | undefined>;
    }).applyPinnedEnv({
      codebuddy_internet_environment: 'external',
      codebuddy_code_message_queue_deferred_dispatch: 'true',
      KEEP_WIN: '1',
    }, 'win32');
    expect(winEnv[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.CHINA);
    expect(winEnv[CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]).toBe('false');
    expect('codebuddy_internet_environment' in winEnv).toBe(false);
    expect('codebuddy_code_message_queue_deferred_dispatch' in winEnv).toBe(false);
    expect(winEnv.KEEP_WIN).toBe('1');

    await china.disconnect();
    await intl.disconnect();
  });

  it('R2-P0-2: recycles poisoned isolated transport on AUTH_FAILED during pre-send or immediate unstable_setSessionModel, ignores stale callbacks, and preserves non-auth fallback', async () => {
    // (a) Pre-send AUTH_FAILED aborts prompt delivery, recycles slot 1, preserves resumeId, and respawns cleanly on next turn.
    const provider = new CodeBuddyChinaProvider();
    let rejectModelSet = false;
    const { slots, tornDown, internals } = installFakePerSessionSpawner(provider);
    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const sA = await provider.createSession({ sessionKey: 'cb-model-auth', cwd: '/tmp' });
    await provider.send(sA, 'turn 1');
    expect(slots).toHaveLength(1);
    const resumeId = internals.sessions.get(sA)?.acpSessionId;
    expect(resumeId).toBe('cb-sess-1');

    // Turn 1 already called unstable_setSessionModel once for default model.
    const initialModelCalls = slots[0]!.connection.unstable_setSessionModel.mock.calls.length;
    slots[0]!.connection.unstable_setSessionModel.mockImplementation(async () => {
      if (rejectModelSet) {
        throw { code: -32000, message: '401 Authentication required' };
      }
      return {};
    });

    // Trigger pre-send AUTH_FAILED: model switch succeeds immediately, then send() hits pre-send 401.
    provider.setSessionAgentId(sA, 'hy4.1-flash');
    await vi.waitFor(() => expect(slots[0]!.connection.unstable_setSessionModel).toHaveBeenCalledTimes(initialModelCalls + 1));
    rejectModelSet = true;
    await expect(provider.send(sA, 'turn 2 should abort')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
    });
    expect(slots[0]!.connection.prompt).toHaveBeenCalledTimes(1); // prompt was NOT delivered on poisoned child!
    expect(tornDown).toContain(slots[0]);
    expect(internals.sessions.get(sA)?.acpSessionId).toBe(resumeId);

    // Next turn spawns fresh slot 2 and resumes history cleanly with hy4.1-flash.
    rejectModelSet = false;
    await provider.send(sA, 'turn 3 recovered');
    expect(slots).toHaveLength(2);
    expect(slots[1]!.connection.loadSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: resumeId,
    }));
    expect(slots[1]!.connection.unstable_setSessionModel).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: resumeId,
      modelId: 'hy4.1-flash',
    }));
    expect(slots[1]!.connection.prompt).toHaveBeenCalledTimes(1);

    // (b) Non-AUTH_FAILED error stays best-effort and still delivers prompt.
    slots[1]!.connection.unstable_setSessionModel.mockRejectedValueOnce(new Error('method not found'));
    await provider.send(sA, 'turn 4 non-auth fallback');
    expect(slots[1]!.connection.prompt).toHaveBeenCalledTimes(2);
    expect(tornDown).not.toContain(slots[1]);

    // (c) Immediate AUTH_FAILED while busy marks pendingAuthRecycle without killing mid-turn,
    //     and recycles cleanly after turn drains.
    let resolveBusyPrompt!: (v: { stopReason: string }) => void;
    slots[1]!.connection.prompt.mockImplementationOnce(
      () => new Promise<{ stopReason: string }>((res) => { resolveBusyPrompt = res; }),
    );
    await provider.send(sA, 'turn 5 busy');
    slots[1]!.connection.unstable_setSessionModel.mockRejectedValueOnce({ code: -32000, message: '401 Authentication required' });
    provider.setSessionAgentId(sA, 'hy4std');
    await vi.waitFor(() => expect(internals.sessions.get(sA)?.pendingAuthRecycle).toBe(true));
    expect(tornDown).not.toContain(slots[1]);
    resolveBusyPrompt({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(tornDown).toContain(slots[1]));

    // (d) Immediate AUTH_FAILED while idle disposes slot 3 immediately and preserves resumeId.
    await provider.send(sA, 'turn 6 on slot 3');
    expect(slots).toHaveLength(3);
    slots[2]!.connection.unstable_setSessionModel.mockRejectedValueOnce({ code: -32000, message: '401 Authentication required' });
    provider.setSessionAgentId(sA, 'hy4.1-flash');
    await vi.waitFor(() => expect(tornDown).toContain(slots[2]));
    expect(internals.sessions.get(sA)?.acpSessionId).toBe(resumeId);

    // (e) Late stale AUTH_FAILED callback from old connection (slot 4) after recycle to slot 5 MUST NOT kill slot 5.
    await provider.send(sA, 'turn 7 on slot 4');
    expect(slots).toHaveLength(4);
    let rejectStaleSlot4!: (err: unknown) => void;
    slots[3]!.connection.unstable_setSessionModel.mockImplementationOnce(
      () => new Promise<void>((_res, rej) => { rejectStaleSlot4 = rej; }),
    );
    provider.setSessionAgentId(sA, 'hy4std');
    await vi.waitFor(() => expect(rejectStaleSlot4).toBeTypeOf('function'));
    await provider.refreshAuthAfterLogin({ source: 'login' });
    await vi.waitFor(() => expect(tornDown).toContain(slots[3]));
    await provider.send(sA, 'turn 8 on slot 5');
    expect(slots).toHaveLength(5);
    rejectStaleSlot4({ code: -32000, message: '401 Authentication required' });
    await new Promise((r) => setTimeout(r, 20));
    expect(tornDown).not.toContain(slots[4]);
    expect(slots[4]!.child.killed).toBe(false);

    await provider.disconnect();
  });

  it('R2-P0-3: refreshAuthAfterLogin({ source: "retry" }) leaves idle and busy sibling sessions and model cache untouched, while source: "login" still recycles', async () => {
    const provider = new CodeBuddyChinaProvider();
    let releaseBusyC!: (v: { stopReason: string }) => void;
    const { slots, tornDown, internals } = installFakePerSessionSpawner(provider, {
      onPrompt: async (slot) => {
        if (slot.id === 1 && failSlot1) {
          throw { code: -32000, message: '401 Authentication required' };
        }
        if (slot.id === 3) {
          return await new Promise<{ stopReason: string }>((res) => { releaseBusyC = res; });
        }
        return { stopReason: 'end_turn' };
      },
    });
    let failSlot1 = false;

    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const sA = await provider.createSession({ sessionKey: 'cb-retry-a', cwd: '/tmp' });
    const sB = await provider.createSession({ sessionKey: 'cb-idle-b', cwd: '/tmp' });
    const sC = await provider.createSession({ sessionKey: 'cb-busy-c', cwd: '/tmp' });

    await provider.send(sA, 'ok A');
    await provider.send(sB, 'ok B');
    await provider.send(sC, 'busy C');
    expect(slots).toHaveLength(3);
    expect(provider.getCachedModels()?.models.length).toBeGreaterThan(0);

    // Session A hits AUTH_FAILED -> ONLY slot 1 (A) recycled.
    failSlot1 = true;
    await provider.send(sA, '401 A');
    await vi.waitFor(() => expect(tornDown).toEqual([slots[0]]));

    // Runtime retry calls refreshAuthAfterLogin({ source: 'retry' }):
    // B (idle) and C (busy) MUST remain untouched and model cache MUST stay intact.
    await provider.refreshAuthAfterLogin({ source: 'retry' });
    expect(tornDown).toEqual([slots[0]]);
    expect(internals.sessions.get(sB)?.loaded).toBe(true);
    expect(internals.sessions.get(sB)?.pendingAuthRecycle).toBeFalsy();
    expect(internals.sessions.get(sC)?.pendingAuthRecycle).toBeFalsy();
    expect(slots[1]!.child.killed).toBe(false);
    expect(slots[2]!.child.killed).toBe(false);
    expect(provider.getCachedModels()?.models.length).toBeGreaterThan(0);

    // Confirmed login STILL clears model cache, recycles idle B, and marks busy C for deferred recycle.
    await provider.refreshAuthAfterLogin({ source: 'login' });
    expect(provider.getCachedModels()).toBeNull();
    expect(tornDown).toContain(slots[1]);
    expect(internals.sessions.get(sB)?.loaded).toBe(false);
    expect(internals.sessions.get(sC)?.pendingAuthRecycle).toBe(true);
    expect(tornDown).not.toContain(slots[2]);

    releaseBusyC({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(tornDown).toContain(slots[2]));
    await provider.disconnect();
  });

  it('R3-P0-2: blocks connection.prompt() when immediate setSessionAgentId AUTH_FAILED lands during send() preparation, recycles the poisoned transport, and recovers history on a fresh child', async () => {
    const provider = new CodeBuddyChinaProvider();
    const { slots, tornDown, internals } = installFakePerSessionSpawner(provider);
    const errors: Array<{ sessionId: string; code: string }> = [];
    provider.onError((sid, err) => errors.push({ sessionId: sid, code: err.code }));

    await provider.connect({ binaryPath: '/opt/codebuddy-cn' });
    const sA = await provider.createSession({ sessionKey: 'cb-prep-race', cwd: '/tmp' });
    await provider.send(sA, 'turn 1 succeeds');
    expect(slots).toHaveLength(1);
    const resumeId = internals.sessions.get(sA)?.acpSessionId;
    expect(resumeId).toBe('cb-sess-1');

    // Exact audit reproducer:
    // - call #2 (immediate setSessionAgentId) rejects 401 Authentication required
    // - call #3 (pre-send unstable_setSessionModel inside send()) succeeds
    // - call setSessionAgentId("hy4.1-flash") and send() back-to-back with NO await between them!
    let modelCallCount = 0;
    slots[0]!.connection.unstable_setSessionModel.mockImplementation(async () => {
      modelCallCount += 1;
      if (modelCallCount === 1) {
        throw { code: -32000, message: '401 Authentication required' };
      }
      return {};
    });

    provider.setSessionAgentId(sA, 'hy4.1-flash');
    await expect(provider.send(sA, 'turn 2 MUST NOT hit poisoned connection')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
    });

    // Poisoned connection MUST NOT receive a second prompt, MUST be disposed, and MUST emit AUTH_FAILED.
    expect(slots[0]!.connection.prompt).toHaveBeenCalledTimes(1);
    expect(tornDown).toContain(slots[0]);
    expect(errors.some((e) => e.sessionId === sA && e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true);
    expect(internals.sessions.get(sA)?.acpSessionId).toBe(resumeId);
    expect(internals.sessions.get(sA)?.promptInFlight).toBe(false);

    // Next turn spawns a brand-new healthy isolated child (slot 2) and resumes history with hy4.1-flash.
    await provider.send(sA, 'turn 3 recovers on fresh child');
    expect(slots).toHaveLength(2);
    expect(slots[1]!.connection.loadSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: resumeId,
    }));
    expect(slots[1]!.connection.unstable_setSessionModel).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: resumeId,
      modelId: 'hy4.1-flash',
    }));
    expect(slots[1]!.connection.prompt).toHaveBeenCalledTimes(1);

    await provider.disconnect();
  });
});
