import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSupervisionExecutionCapabilityId, DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS } from '../../shared/supervision-execution-pool.js';
import {
  DAEMON_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_MODE,
  normalizeSessionSupervisionSnapshot,
  normalizeSupervisorDefaultConfig,
} from '../../shared/supervision-config.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';

const loadCredentialsMock = vi.fn();

vi.mock('../../src/bind/bind-flow.js', () => ({
  loadCredentials: () => loadCredentialsMock(),
}));

const {
  __reloadSupervisorDefaultsCacheFromDiskForTests,
  __resetSupervisorDefaultsCacheForTests,
  __setCachedSupervisorDefaultsForTests,
  applyPushedSupervisorDefaults,
  getCachedSupervisorDefaults,
  getCachedSupervisorDefaultsMeta,
  getSupervisorDefaultsCacheAgeMs,
  overlayCachedExecutionPools,
  refreshSupervisorDefaultsCache,
  SupervisorDefaultsAuthorityError,
  SupervisorDefaultsUnsupportedScopeError,
  updateSupervisorDefaultsCache,
  updateSupervisorDefaultsCacheWithResult,
} = await import('../../src/daemon/supervisor-defaults-cache.js');

describe('supervisor defaults cache', () => {
  beforeEach(() => {
    __resetSupervisorDefaultsCacheForTests();
    loadCredentialsMock.mockReset();
    loadCredentialsMock.mockResolvedValue({
      workerUrl: 'https://worker.example',
      serverId: 'server-1',
      token: 'server-token',
    });
  });

  afterEach(() => {
    __resetSupervisorDefaultsCacheForTests();
    vi.unstubAllGlobals();
  });

  it('loads and normalizes the account-level primary and backup runtime', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        defaults: {
          backend: 'claude-code-sdk',
          model: 'haiku',
          preset: 'Claude Team',
          backupBackend: 'codex-sdk',
          backupModel: 'gpt-5.3-codex-spark',
          timeoutMs: 45_000,
          promptVersion: 'supervision_decision_v1',
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await refreshSupervisorDefaultsCache();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://worker.example/api/server/server-1/supervision/user-defaults/daemon',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer server-token', 'X-Server-Id': 'server-1' },
      }),
    );
    expect(getCachedSupervisorDefaults()).toMatchObject({
      backend: 'claude-code-sdk',
      model: 'haiku',
      preset: 'Claude Team',
      backupBackend: 'codex-sdk',
      backupModel: 'gpt-6-luna',
      timeoutMs: 45_000,
    });
  });

  it('does not roll back a saved role when an older poll finishes late, including on disk', async () => {
    let resolveOld!: (value: unknown) => void;
    const old = new Promise((r) => { resolveOld = r; });
    const fetchMock = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce({
      ok: true, json: async () => ({ defaults: { model: 'new' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const poll = refreshSupervisorDefaultsCache();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const normalized = (await import('../../shared/supervision-config.js')).normalizeSupervisorDefaultConfig({ model: 'new' });
    await updateSupervisorDefaultsCache(normalized);
    resolveOld({ ok: true, json: async () => ({ defaults: { model: 'old' } }) });
    await poll;
    expect(getCachedSupervisorDefaults()?.model).toBe('new');
    __setCachedSupervisorDefaultsForTests(null);
    __reloadSupervisorDefaultsCacheFromDiskForTests();
    expect(getCachedSupervisorDefaults()?.model).toBe('new');
  });

  it.each(['owner-authority', null])('uses the live authority on refresh and on mutation GET and PUT (%s)', async (authority) => {
    const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) => Response.json({ defaults: { model: 'saved' } }));
    vi.stubGlobal('fetch', fetchMock);
    const options = { loadSharedMachineAuthority: vi.fn(async () => authority) };
    await refreshSupervisorDefaultsCache(options);
    await updateSupervisorDefaultsCache((current) => current, options);

    const headers = {
      Authorization: 'Bearer server-token',
      'X-Server-Id': 'server-1',
      ...(authority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: authority } : {}),
    };
    expect(fetchMock.mock.calls.map(([, init]) => init)).toEqual([
      { method: 'GET', headers },
      expect.objectContaining({ method: 'GET', headers }),
      expect.objectContaining({ method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' } }),
    ]);
  });

  it('keeps background polls best-effort while a stale foreground refusal still fails closed', async () => {
    const writeResponse = Promise.withResolvers<Response>();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockReturnValueOnce(writeResponse.promise)
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    __setCachedSupervisorDefaultsForTests({ model: 'cached' });
    await refreshSupervisorDefaultsCache();
    expect(getCachedSupervisorDefaults()?.model).toBe('cached');

    const write = updateSupervisorDefaultsCache(normalizeSupervisorDefaultConfig({ model: 'saved' }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await expect(refreshSupervisorDefaultsCache({ loadSharedMachineAuthority: async () => null }))
      .rejects.toBeInstanceOf(SupervisorDefaultsAuthorityError);
    writeResponse.resolve(Response.json({ defaults: { model: 'saved' } }));
    await write;
    expect(getCachedSupervisorDefaults()?.model).toBe('saved');
  });

  it('does not send PUT after authority changes and releases the queue for the next mutation', async () => {
    const oldPollResponse = Promise.withResolvers<Response>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(oldPollResponse.promise)
      .mockResolvedValueOnce(Response.json({ defaults: { model: 'before' } }))
      .mockResolvedValueOnce(Response.json({ defaults: { model: 'next' } }));
    vi.stubGlobal('fetch', fetchMock);
    const latePoll = refreshSupervisorDefaultsCache();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const loadSharedMachineAuthority = vi.fn()
      .mockResolvedValueOnce('owner-authority')
      .mockRejectedValueOnce(new Error('shared_machine_authority_unavailable'));
    const refused = updateSupervisorDefaultsCache((current) => current, { loadSharedMachineAuthority });
    const next = updateSupervisorDefaultsCache(normalizeSupervisorDefaultConfig({ model: 'next' }));
    await expect(refused).rejects.toBeInstanceOf(SupervisorDefaultsAuthorityError);
    await expect(next).resolves.toMatchObject({ model: 'next' });
    oldPollResponse.resolve(Response.json({ defaults: { model: 'old' } }));
    await latePoll;
    expect(getCachedSupervisorDefaults()?.model).toBe('next');
    expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET', 'PUT']);
    expect(fetchMock.mock.calls[2]?.[1].headers).toEqual({
      Authorization: 'Bearer server-token',
      'X-Server-Id': 'server-1',
      'Content-Type': 'application/json',
    });
  });

  it.each(['GET', 'PUT'])('propagates HTTP refusal during mutation %s without changing the cache', async (method) => {
    const fetchMock = vi.fn(async (_path: unknown, init: RequestInit) => init.method === method
      ? new Response(null, { status: 403 })
      : Response.json({ defaults: { model: 'before' } }));
    vi.stubGlobal('fetch', fetchMock);
    __setCachedSupervisorDefaultsForTests({ model: 'cached' });
    await expect(updateSupervisorDefaultsCache((current) => ({ ...current, model: 'unconfirmed' })))
      .rejects.toBeInstanceOf(SupervisorDefaultsAuthorityError);
    expect(fetchMock).toHaveBeenCalledTimes(method === 'GET' ? 1 : 2);
    expect(getCachedSupervisorDefaults()?.model).toBe('cached');
  });

  it('does not poll a pre-commit snapshot during an outstanding write', async () => {
    let resolveWrite!: (value: unknown) => void;
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise((r) => { resolveWrite = r; })));
    const normalized = (await import('../../shared/supervision-config.js')).normalizeSupervisorDefaultConfig({ model: 'saved' });
    const write = updateSupervisorDefaultsCache(normalized);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await refreshSupervisorDefaultsCache();
    expect(fetch).toHaveBeenCalledOnce();
    resolveWrite({ ok: true, json: async () => ({ defaults: normalized }) });
    await write;
    expect(getCachedSupervisorDefaults()?.model).toBe('saved');
  });

  it('orders overlapping writes so an older response cannot replace the newer preference', async () => {
    let resolveFirst!: (value: unknown) => void;
    const first = new Promise((r) => { resolveFirst = r; });
    const fetchMock = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce({ ok: true, json: async () => ({ defaults: { model: 'new' } }) });
    vi.stubGlobal('fetch', fetchMock);
    const { normalizeSupervisorDefaultConfig: normalize } = await import('../../shared/supervision-config.js');
    const older = updateSupervisorDefaultsCache(normalize({ model: 'old' }));
    const newer = updateSupervisorDefaultsCache(normalize({ model: 'new' }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    resolveFirst({ ok: true, json: async () => ({ defaults: { model: 'old' } }) });
    await Promise.all([older, newer]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCachedSupervisorDefaults()?.model).toBe('new');
    __setCachedSupervisorDefaultsForTests(null);
    __reloadSupervisorDefaultsCacheFromDiskForTests();
    expect(getCachedSupervisorDefaults()?.model).toBe('new');
  });

  it('accepts a slow poll despite a newer in-flight poll, but never a superseded response', async () => {
    const resolves: Array<(value: unknown) => void> = [];
    const fetchMock = vi.fn(() => new Promise((r) => resolves.push(r)));
    vi.stubGlobal('fetch', fetchMock);
    const first = refreshSupervisorDefaultsCache();
    const second = refreshSupervisorDefaultsCache();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    resolves[0]({ ok: true, json: async () => ({ defaults: { model: 'first-slow' } }) });
    await first;
    expect(getCachedSupervisorDefaults()?.model).toBe('first-slow');
    resolves[1]({ ok: true, json: async () => ({ defaults: { model: 'second' } }) });
    await second;
    const older = refreshSupervisorDefaultsCache();
    const newer = refreshSupervisorDefaultsCache();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    resolves[3]({ ok: true, json: async () => ({ defaults: { model: 'newer' } }) });
    await newer;
    resolves[2]({ ok: true, json: async () => ({ defaults: { model: 'superseded' } }) });
    await older;
    expect(getCachedSupervisorDefaults()?.model).toBe('newer');
  });

  it('bounds a stuck write and releases the queue for the next preference', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const fetchMock = vi.fn()
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('timeout')))))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ defaults: { model: 'recovered' } }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { normalizeSupervisorDefaultConfig: normalize } = await import('../../shared/supervision-config.js');
      const stalled = updateSupervisorDefaultsCache(normalize({ model: 'stalled' }));
      const next = updateSupervisorDefaultsCache(normalize({ model: 'recovered' }));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      expect(timeout).toHaveBeenCalledWith(15000);
      controller.abort();
      expect(await stalled).toBeNull();
      expect((await next)?.model).toBe('recovered');
      expect(getCachedSupervisorDefaults()?.model).toBe('recovered');
    } finally { timeout.mockRestore(); }
  });

  describe('local SQLite mirror (survives a daemon restart)', () => {
    it('is empty before any successful fetch, exactly like a fresh install', () => {
      expect(getCachedSupervisorDefaults()).toBeNull();
      __reloadSupervisorDefaultsCacheFromDiskForTests();
      expect(getCachedSupervisorDefaults()).toBeNull();
    });

    it('recovers the last synced value from disk without a network round trip, simulating a restart', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ defaults: { backend: 'agy-sdk', model: 'gemini-3.8-flash-low', timeoutMs: 60_000 } }),
      });
      vi.stubGlobal('fetch', fetchMock);
      await refreshSupervisorDefaultsCache();
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'agy-sdk', model: 'gemini-3.8-flash-low' });

      // Simulate the process restarting: the in-memory value is gone, but a
      // fresh fetch has NOT happened yet (getSupervisorDefaultsCacheAgeMs
      // would report Infinity). The disk mirror must still answer.
      __setCachedSupervisorDefaultsForTests(null);
      expect(getSupervisorDefaultsCacheAgeMs()).toBe(Infinity);
      __reloadSupervisorDefaultsCacheFromDiskForTests();

      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'agy-sdk', model: 'gemini-3.8-flash-low', timeoutMs: 60_000 });
    });

    it('overwrites the disk mirror with each new synced value rather than accumulating stale rows', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ defaults: { backend: 'agy-sdk', model: 'gemini-3.8-flash-low' } }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ defaults: { backend: 'codex-sdk', model: 'gpt-5.6-sol' } }) });
      vi.stubGlobal('fetch', fetchMock);

      await refreshSupervisorDefaultsCache();
      await refreshSupervisorDefaultsCache();
      __reloadSupervisorDefaultsCacheFromDiskForTests();

      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-5.6-sol' });
    });

    it('does not overwrite the disk mirror on a failed fetch', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ defaults: { backend: 'agy-sdk', model: 'gemini-3.8-flash-low' } }),
      }));
      await refreshSupervisorDefaultsCache();

      vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('network down')));
      await refreshSupervisorDefaultsCache();

      __reloadSupervisorDefaultsCacheFromDiskForTests();
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'agy-sdk', model: 'gemini-3.8-flash-low' });
    });
  });

  describe('overlayCachedExecutionPools', () => {
    const sessionSnapshot = normalizeSessionSupervisionSnapshot({ mode: SUPERVISION_MODE.OFF });
    const claudeConfig = {
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport' as const,
      model: 'sonnet',
    };
    const accountConfiguredPools = {
      state: 'configured' as const,
      primaryDevelopmentPool: {
        configs: [{ ...claudeConfig, capabilityId: buildSupervisionExecutionCapabilityId(claudeConfig) }],
        controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.primary,
      },
      economyTaskPool: { configs: [], controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.economy },
    };

    it('leaves the snapshot untouched when nothing has been fetched yet', () => {
      expect(overlayCachedExecutionPools(sessionSnapshot)).toBe(sessionSnapshot);
    });

    it('leaves a real session-level pool alone when the account default was never configured', () => {
      const sessionWithOwnPool = { ...sessionSnapshot, executionPools: accountConfiguredPools };
      __setCachedSupervisorDefaultsForTests({ backend: 'codex-sdk', model: 'gpt-5.3-codex-spark' });
      expect(getCachedSupervisorDefaults()?.executionPools.state).toBe('legacy_unconfigured');
      expect(overlayCachedExecutionPools(sessionWithOwnPool).executionPools).toBe(sessionWithOwnPool.executionPools);
    });

    it('applies the account-level pool once it is genuinely configured, regardless of the session snapshot', () => {
      __setCachedSupervisorDefaultsForTests({
        backend: 'codex-sdk',
        model: 'gpt-5.6-sol',
        executionPools: accountConfiguredPools,
      });
      const result = overlayCachedExecutionPools(sessionSnapshot);
      expect(result.executionPools).toEqual(accountConfiguredPools);
      // Every other field survives untouched -- this helper only ever
      // touches executionPools, unlike enrichSnapshotWithGlobalDefaults.
      expect(result.mode).toBe(sessionSnapshot.mode);
    });

    it('retains executor/auditor roles across daemon sync and restart hydration', async () => {
      const roleConfig = {
        ...claudeConfig,
        model: 'gpt-6-luna',
        agentType: 'codex-sdk',
        providerFamily: 'openai',
        role: 'executor' as const,
      };
      const rolePools = {
        state: 'configured' as const,
        primaryDevelopmentPool: {
          configs: [{ ...roleConfig, capabilityId: buildSupervisionExecutionCapabilityId(roleConfig) }],
          controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.primary,
        },
        economyTaskPool: { configs: [], controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.economy },
      };
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ defaults: { backend: 'codex-sdk', model: 'gpt-6-luna', executionPools: rolePools } }),
      });
      vi.stubGlobal('fetch', fetchMock);
      await refreshSupervisorDefaultsCache();
      __setCachedSupervisorDefaultsForTests(null);
      __reloadSupervisorDefaultsCacheFromDiskForTests();
      expect(getCachedSupervisorDefaults()?.executionPools.primaryDevelopmentPool.configs[0]?.role).toBe('executor');
    });

    it('keeps unconfigured default gpt-6-luna pools legacy_unconfigured across server sync, SQLite reload, and overlay', async () => {
      const serverDefaults = JSON.parse(JSON.stringify(normalizeSupervisorDefaultConfig(null)));
      expect(serverDefaults.model).toBe('gpt-6-luna');
      expect(serverDefaults.executionPools.state).toBe('legacy_unconfigured');

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ defaults: serverDefaults }),
      });
      vi.stubGlobal('fetch', fetchMock);

      await refreshSupervisorDefaultsCache();
      expect(getCachedSupervisorDefaults()?.executionPools.state).toBe('legacy_unconfigured');
      expect(getCachedSupervisorDefaults()?.executionPools.primaryDevelopmentPool.configs).toEqual([]);

      __setCachedSupervisorDefaultsForTests(null);
      __reloadSupervisorDefaultsCacheFromDiskForTests();
      expect(getCachedSupervisorDefaults()?.executionPools.state).toBe('legacy_unconfigured');
      expect(getCachedSupervisorDefaults()?.executionPools.primaryDevelopmentPool.configs).toEqual([]);
      expect(overlayCachedExecutionPools(sessionSnapshot).executionPools.state).toBe('legacy_unconfigured');
    });

    it('recovers stale owner trg_ on 403 turn_authority_invalidated in refresh and update', async () => {
      let currentAuthority: string | null = 'trg_stale_defaults';
      const refreshCalls: Array<string | null> = [];
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(JSON.stringify({ reason: 'shared_machine_authority_invalid' }), {
            status: 403,
            headers: {
              'content-type': 'application/json',
              'x-imcodes-authority-denial': 'turn_authority_invalidated',
            },
          });
        }
        return new Response(JSON.stringify({ defaults: { backend: 'codex-sdk', model: 'gpt-6-luna' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }));
      await refreshSupervisorDefaultsCache({
        loadSharedMachineAuthority: async () => currentAuthority,
        refreshSharedMachineAuthority: async (used) => {
          refreshCalls.push(used);
          currentAuthority = null;
          return { retry: true, authority: null };
        },
      });
      expect(refreshCalls).toEqual(['trg_stale_defaults']);
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });
    });

    it('applies pushed server defaults immediately to memory and disk cache and invalidates stale in-flight polls', async () => {
      let resolveOldPoll!: (value: unknown) => void;
      const oldPollPromise = new Promise((r) => { resolveOldPoll = r; });
      const fetchMock = vi.fn().mockReturnValueOnce(oldPollPromise);
      vi.stubGlobal('fetch', fetchMock);

      const poll = refreshSupervisorDefaultsCache();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

      const pushed = normalizeSupervisorDefaultConfig({
        backend: 'codex-sdk',
        model: 'gpt-6-luna',
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: {
            configs: [{
              capabilityId: buildSupervisionExecutionCapabilityId({
                agentType: 'codex-sdk',
                providerFamily: 'openai',
                runtimeType: 'transport',
                model: 'gpt-6-luna',
              }),
              agentType: 'codex-sdk',
              providerFamily: 'openai',
              runtimeType: 'transport',
              model: 'gpt-6-luna',
              role: 'executor',
            }],
          },
          economyTaskPool: { configs: [] },
        },
      });
      expect(applyPushedSupervisorDefaults(pushed)).toBe(true);
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });

      // Stale in-flight HTTP GET finishes later and must NOT roll back the pushed defaults.
      resolveOldPoll({ ok: true, json: async () => ({ defaults: { backend: 'claude-code-sdk', model: 'sonnet' } }) });
      await poll;
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });

      // Disk cache persisted the pushed defaults as well.
      __setCachedSupervisorDefaultsForTests(null);
      __reloadSupervisorDefaultsCacheFromDiskForTests();
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });

      // Pushing null clears configured execution pools back to legacy_unconfigured.
      expect(applyPushedSupervisorDefaults(null)).toBe(true);
      expect(getCachedSupervisorDefaults()?.executionPools.state).toBe('legacy_unconfigured');
      expect(applyPushedSupervisorDefaults('invalid')).toBe(false);
    });

    it('buffers newer WS pushes arriving during pending HTTP PUT and rejects older revision polls or pushes', async () => {
      let releasePut!: (res: unknown) => void;
      const putPromise = new Promise((resolve) => { releasePut = resolve; });
      const fetchMock = vi.fn().mockReturnValueOnce(putPromise);
      vi.stubGlobal('fetch', fetchMock);

      const updatePromise = updateSupervisorDefaultsCache(
        normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'sonnet' }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

      // Newer WS push (revision 200) arrives while HTTP PUT (revision 150) is still in flight.
      expect(
        applyPushedSupervisorDefaults(
          normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-6-luna' }),
          200,
        ),
      ).toBe(true);

      // Even an older push (revision 180) must NOT overwrite the higher buffered revision 200.
      expect(
        applyPushedSupervisorDefaults(
          normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'haiku' }),
          180,
        ),
      ).toBe(true);

      // HTTP PUT resolves with older revision 150 -> buffered revision 200 MUST win.
      releasePut({
        ok: true,
        json: async () => ({
          defaults: { backend: 'claude-code-sdk', model: 'sonnet' },
          revision: 150,
        }),
      });
      const updated = await updatePromise;
      expect(updated).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });

      // Stale push (revision 190 < 200) and stale HTTP GET (revision 195 < 200) must not roll back revision 200.
      expect(
        applyPushedSupervisorDefaults(
          normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'opus' }),
          190,
        ),
      ).toBe(true);
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });

      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          defaults: { backend: 'claude-code-sdk', model: 'opus' },
          revision: 195,
        }),
      });
      await refreshSupervisorDefaultsCache();
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });

      // If an HTTP PUT fails after a newer WS push arrived mid-flight, finally commits the deferred push.
      let releaseFailedPut!: (err: Error) => void;
      fetchMock.mockReturnValueOnce(new Promise((_, reject) => { releaseFailedPut = reject; }));
      const failedUpdate = updateSupervisorDefaultsCache(
        normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'sonnet' }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(
        applyPushedSupervisorDefaults(
          normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'opus' }),
          250,
        ),
      ).toBe(true);
      releaseFailedPut(new Error('network timeout'));
      await expect(failedUpdate).resolves.toBeNull();
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'claude-code-sdk', model: 'opus' });
    });

    it('sends expectedRevision/expectedScope on mutation PUT and fails closed after repeated 409 conflicts', async () => {
      let attempt = 0;
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'GET') {
          attempt += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              defaults: { backend: 'claude-code-sdk', model: 'sonnet' },
              scope: 'account',
              revision: attempt * 10,
            }),
          };
        }
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: 'supervision_conflict',
            defaults: { backend: 'codex-sdk', model: 'gpt-6-luna' },
            scope: 'device',
            revision: 99,
          }),
        };
      });
      vi.stubGlobal('fetch', fetchMock);

      const res = await updateSupervisorDefaultsCache((current) => ({ ...current, model: 'opus' }));
      expect(res).toBeNull();
      // 4 attempts x (GET + PUT) = 8 calls.
      expect(fetchMock).toHaveBeenCalledTimes(8);
      const firstPutBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
      expect(firstPutBody).toMatchObject({ expectedRevision: 10, expectedScope: 'account' });
      expect(getCachedSupervisorDefaults()).toMatchObject({ backend: 'codex-sdk', model: 'gpt-6-luna' });
    });

    it('sends target scope on PUT, updates cached metadata, and converges across 409 retry when switching account->device', async () => {
      let getCount = 0;
      let putCount = 0;
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'GET') {
          getCount += 1;
          return Response.json({
            defaults: { backend: 'claude-code-sdk', model: 'sonnet' },
            scope: 'account',
            deviceOverrideEnabled: false,
            writableScope: 'device',
            supportedScopes: ['account', 'device'],
            revision: getCount === 1 ? 4 : 5,
          });
        }
        putCount += 1;
        if (putCount === 1) {
          return Response.json({
            error: 'supervision_conflict',
            defaults: { backend: 'claude-code-sdk', model: 'sonnet' },
            scope: 'account',
            deviceOverrideEnabled: false,
            supportedScopes: ['account', 'device'],
            revision: 5,
          }, { status: 409 });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: unknown };
        return Response.json({
          ok: true,
          defaults: body.defaults,
          savedDefaults: body.defaults,
          savedScope: 'device',
          scope: 'device',
          deviceOverrideEnabled: true,
          writableScope: 'device',
          supportedScopes: ['account', 'device'],
          revision: 6,
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      const res = await updateSupervisorDefaultsCacheWithResult(
        (current) => ({ ...current, model: 'opus' }),
        { scope: 'device' },
      );
      expect(res).toMatchObject({
        defaults: { model: 'opus' },
        effectiveDefaults: { model: 'opus' },
        savedScope: 'device',
        scope: 'device',
        deviceOverrideEnabled: true,
        writableScope: 'device',
      });
      expect(getCachedSupervisorDefaultsMeta()).toEqual({
        scope: 'device',
        savedScope: 'device',
        deviceOverrideEnabled: true,
        writableScope: 'device',
        supportedScopes: ['account', 'device'],
      });
      expect(putCount).toBe(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
        expectedRevision: 4,
        expectedScope: 'account',
        scope: 'device',
      });
      expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toMatchObject({
        expectedRevision: 5,
        expectedScope: 'account',
        scope: 'device',
      });
    });

    it('merges owner partial scope="account" against accountDefaults without leaking device override fields or corrupting local device cache', async () => {
      const deviceConfig = normalizeSupervisorDefaultConfig({
        backend: 'codex-sdk',
        model: 'device-model',
        pairMaxConcurrency: 2,
      });
      let serverAccountConfig = normalizeSupervisorDefaultConfig({
        backend: 'claude-code-sdk',
        model: 'account-model-v1',
        pairMaxConcurrency: 2,
      });
      let getCount = 0;
      let putCount = 0;
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'GET') {
          getCount += 1;
          if (getCount === 2) {
            serverAccountConfig = normalizeSupervisorDefaultConfig({
              backend: 'claude-code-sdk',
              model: 'account-model-v2',
              pairMaxConcurrency: 2,
            });
          }
          return Response.json({
            defaults: deviceConfig,
            accountDefaults: serverAccountConfig,
            deviceOverrideEnabled: true,
            scope: 'device',
            writableScope: 'account',
            supportedScopes: ['account', 'device'],
            revision: getCount === 1 ? 10 : 11,
          });
        }
        putCount += 1;
        if (putCount === 1) {
          return Response.json({ error: 'supervision_conflict', defaults: deviceConfig, revision: 11 }, { status: 409 });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: Record<string, unknown> };
        serverAccountConfig = normalizeSupervisorDefaultConfig(body.defaults ?? null);
        return Response.json({
          ok: true,
          defaults: deviceConfig,
          accountDefaults: serverAccountConfig,
          savedDefaults: serverAccountConfig,
          savedScope: 'account',
          deviceOverrideEnabled: true,
          scope: 'device',
          writableScope: 'account',
          supportedScopes: ['account', 'device'],
          revision: 12,
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      const res = await updateSupervisorDefaultsCacheWithResult(
        (current) => ({ ...current, pairMaxConcurrency: 7 }),
        { scope: 'account' },
      );
      expect(res).toMatchObject({
        defaults: { backend: 'claude-code-sdk', model: 'account-model-v2', pairMaxConcurrency: 7 },
        effectiveDefaults: { backend: 'codex-sdk', model: 'device-model', pairMaxConcurrency: 2 },
        savedScope: 'account',
        scope: 'device',
        deviceOverrideEnabled: true,
      });
      const firstPut = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
      expect(firstPut.defaults).toMatchObject({ backend: 'claude-code-sdk', model: 'account-model-v1', pairMaxConcurrency: 7 });
      const secondPut = JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body));
      expect(secondPut.defaults).toMatchObject({ backend: 'claude-code-sdk', model: 'account-model-v2', pairMaxConcurrency: 7 });
      expect(secondPut.scope).toBe('account');
      // Local device cache stays isolated on device-model / cap 2.
      expect(getCachedSupervisorDefaults()).toMatchObject({
        backend: 'codex-sdk',
        model: 'device-model',
        pairMaxConcurrency: 2,
      });
    });

    it('refuses explicit scope="device" and scope="account" before PUT against an old server lacking supportedScopes while keeping omitted scope compatible', async () => {
      const oldAccount = normalizeSupervisorDefaultConfig({
        backend: 'codex-sdk',
        model: 'old-account-model',
        pairMaxConcurrency: 2,
      });
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'GET') {
          return Response.json({
            defaults: oldAccount,
            deviceOverrideEnabled: false,
            scope: 'account',
            revision: 3,
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: Record<string, unknown> };
        return Response.json({
          ok: true,
          defaults: body.defaults,
          deviceOverrideEnabled: false,
          scope: 'account',
          revision: 4,
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        updateSupervisorDefaultsCacheWithResult((current) => ({ ...current, pairMaxConcurrency: 7 }), { scope: 'device' }),
      ).rejects.toBeInstanceOf(SupervisorDefaultsUnsupportedScopeError);
      await expect(
        updateSupervisorDefaultsCacheWithResult(normalizeSupervisorDefaultConfig({ model: 'override' }), { scope: 'device' }),
      ).rejects.toBeInstanceOf(SupervisorDefaultsUnsupportedScopeError);
      await expect(
        updateSupervisorDefaultsCacheWithResult((current) => ({ ...current, pairMaxConcurrency: 7 }), { scope: 'account' }),
      ).rejects.toBeInstanceOf(SupervisorDefaultsUnsupportedScopeError);
      // Zero PUTs were ever issued to the old server for explicit cross-scope writes.
      expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);

      // Omitting scope remains backwards-compatible with older servers (and omits auditSource when not passed).
      const compat = await updateSupervisorDefaultsCacheWithResult((current) => ({ ...current, pairMaxConcurrency: 5 }));
      expect(compat?.defaults).toMatchObject({ model: 'old-account-model', pairMaxConcurrency: 5 });
      const compatPutCall = fetchMock.mock.calls.at(-1);
      expect(compatPutCall?.[1]?.method).toBe('PUT');
      expect(JSON.parse(String(compatPutCall?.[1]?.body ?? '{}'))).not.toHaveProperty('auditSource');
    });

    it('forwards sanitized auditSource in daemon PUT payload when supplied', async () => {
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'GET') {
          return Response.json({
            defaults: normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-6-luna', pairMaxConcurrency: 2 }),
            deviceOverrideEnabled: false,
            scope: 'account',
            supportedScopes: ['account', 'device'],
            revision: 3,
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: Record<string, unknown> };
        return Response.json({
          ok: true,
          defaults: body.defaults,
          deviceOverrideEnabled: false,
          scope: 'account',
          savedScope: 'account',
          supportedScopes: ['account', 'device'],
          revision: 4,
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      await updateSupervisorDefaultsCacheWithResult(
        (current) => ({ ...current, pairMaxConcurrency: 6 }),
        {
          auditSource: {
            toolName: 'execution_pool_set',
            sourceSessionName: 'deck_app_brain',
            sourceProjectName: 'imcodes',
            extraSecret: 'drop-me',
          } as unknown as { toolName: string; sourceSessionName: string; sourceProjectName: string },
        },
      );
      const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
      const putBody = JSON.parse(String(putCall?.[1]?.body ?? '{}')) as Record<string, unknown>;
      expect(putBody.auditSource).toEqual({
        toolName: 'execution_pool_set',
        sourceSessionName: 'deck_app_brain',
        sourceProjectName: 'imcodes',
      });
    });

    it('downgrades explicit scope="account" to scope="device" when server only permits device writes and reports accountUpdateFailed + notice', async () => {
      const accountConfig = normalizeSupervisorDefaultConfig({
        backend: 'codex-sdk',
        model: 'account-model',
        pairMaxConcurrency: 2,
      });
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'GET') {
          return Response.json({
            defaults: accountConfig,
            deviceOverrideEnabled: false,
            scope: 'account',
            writableScope: 'device',
            supportedScopes: ['device'],
            revision: 5,
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: Record<string, unknown>; scope?: string };
        return Response.json({
          ok: true,
          defaults: body.defaults,
          savedDefaults: body.defaults,
          scope: 'device',
          savedScope: 'device',
          deviceOverrideEnabled: true,
          writableScope: 'device',
          supportedScopes: ['device'],
          revision: 6,
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      const res = await updateSupervisorDefaultsCacheWithResult(
        (current) => ({ ...current, pairMaxConcurrency: 9 }),
        { scope: 'account' },
      );
      expect(res).toMatchObject({
        defaults: { backend: 'codex-sdk', model: 'account-model', pairMaxConcurrency: 9 },
        effectiveDefaults: { backend: 'codex-sdk', model: 'account-model', pairMaxConcurrency: 9 },
        scope: 'device',
        savedScope: 'device',
        deviceOverrideEnabled: true,
        writableScope: 'device',
        accountUpdateFailed: true,
        downgradedFromScope: 'account',
        accountUpdateFailureReason: DAEMON_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
        notice: expect.stringContaining('device-local override'),
      });
      const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
      expect(JSON.parse(String(putCall?.[1]?.body ?? '{}')).scope).toBe('device');
      expect(getCachedSupervisorDefaults()).toMatchObject({ pairMaxConcurrency: 9 });
    });

    it('retries with scope="device" when an older server rejects scope="account" with 403 restriction reason, while still rejecting auth 403', async () => {
      const accountConfig = normalizeSupervisorDefaultConfig({
        backend: 'codex-sdk',
        model: 'account-model',
        pairMaxConcurrency: 2,
      });
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'GET') {
          return Response.json({
            defaults: accountConfig,
            accountDefaults: accountConfig,
            deviceOverrideEnabled: false,
            scope: 'account',
            writableScope: 'account',
            supportedScopes: ['account', 'device'],
            revision: 3,
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: Record<string, unknown>; scope?: string };
        if (body.scope === 'account') {
          return Response.json({
            error: 'forbidden',
            reason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
          }, { status: 403 });
        }
        return Response.json({
          ok: true,
          defaults: body.defaults,
          savedDefaults: body.defaults,
          scope: 'device',
          savedScope: 'device',
          deviceOverrideEnabled: true,
          writableScope: 'device',
          supportedScopes: ['device'],
          revision: 4,
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      const res = await updateSupervisorDefaultsCacheWithResult(
        (current) => ({ ...current, pairMaxConcurrency: 7 }),
        { scope: 'account' },
      );
      expect(res).toMatchObject({
        defaults: { pairMaxConcurrency: 7 },
        savedScope: 'device',
        accountUpdateFailed: true,
        downgradedFromScope: 'account',
        accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
        notice: expect.stringContaining('device-local override'),
      });
      const putScopes = fetchMock.mock.calls
        .filter(([, init]) => init?.method === 'PUT')
        .map(([, init]) => (JSON.parse(String(init?.body ?? '{}')) as { scope?: string }).scope);
      expect(putScopes).toEqual(['account', 'device']);

      // Unrelated auth 403 (e.g. shared_host_daemon_authority_required) still fails closed.
      const auth403Fetch = vi.fn(async () => Response.json({
        error: 'forbidden',
        reason: 'shared_host_daemon_authority_required',
      }, { status: 403 }));
      vi.stubGlobal('fetch', auth403Fetch);
      await expect(
        updateSupervisorDefaultsCacheWithResult((current) => ({ ...current, pairMaxConcurrency: 3 }), { scope: 'account' }),
      ).rejects.toBeInstanceOf(SupervisorDefaultsAuthorityError);
    });
  });
});
