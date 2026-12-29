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
});
