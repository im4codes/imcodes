import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_REGIONS,
} from '../../shared/codebuddy.js';
import { AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES } from '../../shared/agent-delegation.js';
import { PROVIDER_ERROR_CODES, type ProviderError } from '../../src/agent/transport-provider.js';
import {
  __setCodeBuddyDiscoveryDepsForTests,
  CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE,
  CodeBuddyChinaProvider,
  CodeBuddyInternationalProvider,
} from '../../src/agent/providers/codebuddy.js';

interface FakeSharedSpawn {
  id: number;
  env: Record<string, string | undefined> | undefined;
  child: EventEmitter & {
    killed: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdin: { end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  connection: {
    newSession: ReturnType<typeof vi.fn>;
    loadSession: ReturnType<typeof vi.fn>;
    unstable_setSessionModel: ReturnType<typeof vi.fn>;
    prompt: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    closeSession: ReturnType<typeof vi.fn>;
  };
}

function makeFakeChild(id: number): FakeSharedSpawn['child'] {
  const child = new EventEmitter() as FakeSharedSpawn['child'];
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
  Object.defineProperty(child, 'pid', { value: 20_000 + id });
  return child;
}

function installFakeSharedSpawner(
  provider: CodeBuddyChinaProvider | CodeBuddyInternationalProvider,
  handlers?: {
    onPrompt?: (spawn: FakeSharedSpawn, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onSetModel?: (spawn: FakeSharedSpawn, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  },
) {
  const spawns: FakeSharedSpawn[] = [];
  const tornDownIds: number[] = [];
  let sessionSeq = 0;
  const internals = provider as unknown as {
    child: FakeSharedSpawn['child'] | null;
    connection: FakeSharedSpawn['connection'] | null;
    initPromise: Promise<void> | null;
    sharedConnectInFlight: Promise<void> | null;
    pendingSharedRecycle: boolean;
    pendingSharedAuthReset: boolean;
    cachedModels: Array<{ id: string }> | null;
    cachedDefaultModel: string | null;
    sessions: Map<string, { acpSessionId?: string; hasSuccessfulTurn?: boolean; loaded?: boolean; promptInFlight?: boolean }>;
    config: Record<string, unknown> | null;
    resolveEffectiveEnv: (
      state: unknown,
      ctx: { config: Record<string, unknown>; isolated?: boolean },
    ) => Record<string, string | undefined>;
    startAcpServer: (config: Record<string, unknown>, isolatedFor?: unknown) => Promise<void>;
    recycleSharedAcpServer: (reason: 'binary_changed' | 'worker_spawn_enoent' | 'deferred_drain' | 'auth_refreshed') => Promise<void>;
    teardownChild: () => Promise<void>;
    waitForAcpWrite: () => Promise<boolean>;
  };

  vi.spyOn(internals, 'waitForAcpWrite').mockResolvedValue(true);
  vi.spyOn(internals, 'teardownChild').mockImplementation(async () => {
    const active = spawns.find((s) => s.child === internals.child);
    if (active) {
      tornDownIds.push(active.id);
      active.child.kill();
    }
    internals.child = null;
    internals.connection = null;
    internals.initPromise = null;
  });

  const startSpy = vi.spyOn(internals, 'startAcpServer').mockImplementation(async (config, isolatedFor) => {
    if (isolatedFor) {
      throw new Error('Unexpected isolatedFor when CodeBuddy uses shared single-ACP mode');
    }
    const id = spawns.length + 1;
    const child = makeFakeChild(id);
    const connection: FakeSharedSpawn['connection'] = {
      newSession: vi.fn(async () => {
        sessionSeq += 1;
        return {
          sessionId: `cb-shared-${id}-${sessionSeq}`,
          models: {
            currentModelId: 'hy4std',
            availableModels: [
              { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
              { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
            ],
          },
        };
      }),
      loadSession: vi.fn(async (params: Record<string, unknown>) => ({
        sessionId: String(params.sessionId),
        models: {
          currentModelId: 'hy4std',
          availableModels: [
            { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
            { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
          ],
        },
      })),
      unstable_setSessionModel: vi.fn(async (params: Record<string, unknown>) => {
        if (handlers?.onSetModel) return handlers.onSetModel(spawn, params);
        return {};
      }),
      prompt: vi.fn(async (params: Record<string, unknown>) => {
        if (handlers?.onPrompt) return handlers.onPrompt(spawn, params);
        return { stopReason: 'end_turn' };
      }),
      cancel: vi.fn(async () => ({})),
      closeSession: vi.fn(async () => ({})),
    };
    const spawn: FakeSharedSpawn = {
      id,
      env: internals.resolveEffectiveEnv(undefined, { config, isolated: false }),
      child,
      connection,
    };
    spawns.push(spawn);
    internals.child = child;
    internals.connection = connection;
    internals.initPromise = Promise.resolve();
  });

  return { spawns, tornDownIds, internals, startSpy };
}

afterEach(() => {
  __setCodeBuddyDiscoveryDepsForTests(null);
  vi.restoreAllMocks();
});

describe('CodeBuddy shared single-ACP multi-session mode', () => {
  it('disables perSessionTransport and perSessionModelProbe on both regions while keeping separate pinned processes and Windows env dedup', async () => {
    const china = new CodeBuddyChinaProvider();
    const intl = new CodeBuddyInternationalProvider();

    expect((china as unknown as { profile: { perSessionTransport?: boolean; perSessionModelProbe?: boolean; defaultModel?: string } }).profile).toMatchObject({
      defaultModel: CODEBUDDY_CHINA_DEFAULT_MODEL,
    });
    expect((china as unknown as { profile: { perSessionTransport?: boolean } }).profile.perSessionTransport).toBeFalsy();
    expect((china as unknown as { profile: { perSessionModelProbe?: boolean } }).profile.perSessionModelProbe).toBeFalsy();
    expect((intl as unknown as { profile: { perSessionTransport?: boolean } }).profile.perSessionTransport).toBeFalsy();
    expect((intl as unknown as { profile: { perSessionModelProbe?: boolean } }).profile.perSessionModelProbe).toBeFalsy();
    expect(china.capabilities.activeDelegationNotification).toBe(AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE);
    expect(intl.capabilities.activeDelegationNotification).toBe(AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE);

    const cnHarness = installFakeSharedSpawner(china);
    const intlHarness = installFakeSharedSpawner(intl);

    // Connect both regions with conflicting caller env vars (including Windows case variants).
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await china.connect({
        binaryPath: '/opt/codebuddy-cn',
        env: {
          codebuddy_internet_environment: CODEBUDDY_REGIONS.INTERNATIONAL,
          CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'true',
          CUSTOM_FLAG: 'cn-1',
        },
      });
      await intl.connect({
        binaryPath: '/opt/codebuddy-intl',
        env: {
          codebuddy_internet_environment: CODEBUDDY_REGIONS.CHINA,
          codebuddy_code_message_queue_deferred_dispatch: 'true',
          CUSTOM_FLAG: 'intl-1',
        },
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }

    expect(cnHarness.spawns).toHaveLength(1);
    expect(intlHarness.spawns).toHaveLength(1);
    expect(cnHarness.spawns[0]!.env?.[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.CHINA);
    expect(cnHarness.spawns[0]!.env?.[CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]).toBe('false');
    expect(cnHarness.spawns[0]!.env?.CUSTOM_FLAG).toBe('cn-1');
    expect(Object.keys(cnHarness.spawns[0]!.env ?? {}).filter((k) => k.toUpperCase() === CODEBUDDY_ENVIRONMENT_VARIABLE.toUpperCase())).toEqual([CODEBUDDY_ENVIRONMENT_VARIABLE]);

    expect(intlHarness.spawns[0]!.env?.[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.INTERNATIONAL);
    expect(intlHarness.spawns[0]!.env?.[CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]).toBe('false');
    expect(intlHarness.spawns[0]!.env?.CUSTOM_FLAG).toBe('intl-1');
    expect(Object.keys(intlHarness.spawns[0]!.env ?? {}).filter((k) => k.toUpperCase() === CODEBUDDY_ENVIRONMENT_VARIABLE.toUpperCase())).toEqual([CODEBUDDY_ENVIRONMENT_VARIABLE]);

    // Multiple concurrent sessions + listModels() on the same provider MUST reuse the single shared ACP process.
    const [s1, s2] = await Promise.all([
      china.createSession({ sessionKey: 'cn-s1', cwd: '/tmp/cn-1', fresh: true }),
      china.createSession({ sessionKey: 'cn-s2', cwd: '/tmp/cn-2', fresh: true }),
    ]);
    expect(s1).toBeTruthy();
    expect(s2).toBeTruthy();
    const models = await china.listModels(true);
    expect(models.models.length).toBeGreaterThan(0);
    expect(cnHarness.spawns).toHaveLength(1);
    expect(intlHarness.spawns).toHaveLength(1);
  });

  it('isolates cancel() to the target session on the shared ACP process without killing sibling sessions', async () => {
    const provider = new CodeBuddyChinaProvider();
    let resolveA!: (val: Record<string, unknown>) => void;
    let resolveB!: (val: Record<string, unknown>) => void;
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (_spawn, params) => {
        const sAAcpId = harness.internals.sessions.get('sA')?.acpSessionId;
        if (params.sessionId === sAAcpId) {
          return new Promise((r) => { resolveA = r; });
        }
        return new Promise((r) => { resolveB = r; });
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 'sA', cwd: '/tmp/a', fresh: true });
    await provider.createSession({ sessionKey: 'sB', cwd: '/tmp/b', fresh: true });

    await provider.send('sA', 'long turn A');
    await provider.send('sB', 'long turn B');

    const sAAcpId = harness.internals.sessions.get('sA')?.acpSessionId;
    const sBAcpId = harness.internals.sessions.get('sB')?.acpSessionId;
    expect(sAAcpId).toBeTruthy();
    expect(sBAcpId).toBeTruthy();
    expect(sAAcpId).not.toBe(sBAcpId);

    await provider.cancel('sA');
    expect(harness.spawns[0]!.connection.cancel).toHaveBeenCalledTimes(1);
    expect(harness.spawns[0]!.connection.cancel).toHaveBeenCalledWith({ sessionId: sAAcpId });
    expect(harness.tornDownIds).toEqual([]);
    expect(harness.spawns[0]!.child.killed).toBe(false);

    // Sibling turn B resolves normally on the same shared child.
    resolveA({ stopReason: 'cancelled' });
    resolveB({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(1));
  });

  it('recycles shared ACP server on both login and retry refreshAuthAfterLogin, deferring safely while a sibling turn is active', async () => {
    const provider = new CodeBuddyChinaProvider();
    let resolveBusy!: (val: Record<string, unknown>) => void;
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (spawn, params) => {
        const s1AcpId = harness.internals.sessions.get('s1')?.acpSessionId;
        if (spawn.id === 1 && s1AcpId && params.sessionId === s1AcpId) {
          return new Promise((r) => { resolveBusy = r; });
        }
        return { stopReason: 'end_turn' };
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    await provider.createSession({ sessionKey: 's2', cwd: '/tmp/2', fresh: true });
    await provider.listModels(true);
    expect(harness.internals.cachedModels?.length).toBeGreaterThan(0);
    expect(harness.spawns).toHaveLength(1);

    // 1. Busy sibling turn -> refreshAuthAfterLogin({ source: 'retry' }) clears model cache and DEFERS recycle.
    await provider.send('s1', 'working');
    await vi.waitFor(() => expect(resolveBusy).toBeTypeOf('function'));
    await provider.refreshAuthAfterLogin({ source: 'retry' });
    expect(harness.internals.cachedModels).toBeNull();
    expect(harness.internals.pendingSharedRecycle).toBe(true);
    expect(harness.internals.pendingSharedAuthReset).toBe(true);
    expect(harness.tornDownIds).toEqual([]);
    expect(harness.spawns).toHaveLength(1);

    // Once active turn drains, deferred recycle runs automatically on the shared server.
    resolveBusy({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(2));
    expect(harness.tornDownIds).toEqual([1]);
    expect(harness.internals.pendingSharedRecycle).toBe(false);
    expect(harness.internals.pendingSharedAuthReset).toBe(false);

    // 2. Idle -> refreshAuthAfterLogin({ source: 'login' }) recycles immediately.
    await provider.refreshAuthAfterLogin({ source: 'login' });
    expect(harness.spawns).toHaveLength(3);
    expect(harness.tornDownIds).toEqual([1, 2]);
  });

  it('preserves pendingSharedAuthReset when auth_refreshed recycle defers after awaiting sharedConnectInFlight', async () => {
    const provider = new CodeBuddyChinaProvider();
    const harness = installFakeSharedSpawner(provider);
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    const s1 = harness.internals.sessions.get('s1')!;
    s1.acpSessionId = 'unsucceeded-stale-id';
    s1.hasSuccessfulTurn = false;

    let releaseConnect!: () => void;
    harness.internals.sharedConnectInFlight = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const recyclePromise = harness.internals.recycleSharedAcpServer('auth_refreshed');
    s1.promptInFlight = true;
    releaseConnect();
    await recyclePromise;

    expect(harness.internals.pendingSharedRecycle).toBe(true);
    expect(harness.internals.pendingSharedAuthReset).toBe(true);
    expect(harness.spawns).toHaveLength(1);

    // Draining now must clear the unsucceeded session ID on recycle.
    s1.promptInFlight = false;
    await harness.internals.recycleSharedAcpServer('deferred_drain');
    expect(harness.spawns).toHaveLength(2);
    expect(s1.acpSessionId).toBeUndefined();
    expect(harness.internals.pendingSharedRecycle).toBe(false);
    expect(harness.internals.pendingSharedAuthReset).toBe(false);
  });

  it('settles AUTH_FAILED cleanly on shared prompt without hanging subsequent post-login retry', async () => {
    const provider = new CodeBuddyChinaProvider();
    const errors: ProviderError[] = [];
    provider.onError((_sid, err) => errors.push(err));
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (spawn) => {
        if (spawn.id === 1) {
          throw Object.assign(new Error('401 Unauthorized: refresh token revoked (12153)'), { status: 401 });
        }
        return { stopReason: 'end_turn' };
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });

    await provider.send('s1', 'hello');
    await vi.waitFor(() => expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true));

    await provider.refreshAuthAfterLogin({ source: 'retry' });
    expect(harness.spawns).toHaveLength(2);
    // Unsucceeded session ID was cleared on auth reset, so next send gets a fresh session on the recycled server.
    expect(harness.internals.sessions.get('s1')?.acpSessionId).toBeUndefined();

    await provider.send('s1', 'hello after login');
    await vi.waitFor(() => expect(harness.spawns[1]!.connection.prompt).toHaveBeenCalledTimes(1));
  });

  it('settles AUTH_FAILED cleanly on shared model-set without hanging subsequent post-login retry', async () => {
    const provider = new CodeBuddyChinaProvider();
    const errors: ProviderError[] = [];
    provider.onError((_sid, err) => errors.push(err));
    const harness = installFakeSharedSpawner(provider, {
      onSetModel: async (spawn) => {
        if (spawn.id === 1) {
          throw Object.assign(new Error('401 Unauthorized: refresh token revoked (12153)'), { status: 401 });
        }
        return {};
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true, agentId: 'hy4flash-free' });

    await expect(provider.send('s1', 'hello with model')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
    });
    expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true);
    expect(harness.spawns[0]!.connection.prompt).not.toHaveBeenCalled();
    expect(harness.internals.sessions.get('s1')?.promptInFlight).toBe(false);

    await provider.refreshAuthAfterLogin({ source: 'retry' });
    expect(harness.spawns).toHaveLength(2);
    expect(harness.internals.sessions.get('s1')?.acpSessionId).toBeUndefined();

    await provider.send('s1', 'retry after login');
    await vi.waitFor(() => expect(harness.spawns[1]!.connection.prompt).toHaveBeenCalledTimes(1));
  });
});
