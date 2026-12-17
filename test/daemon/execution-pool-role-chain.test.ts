import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createExecutionPoolMcpToolHandlers } from '../../src/daemon/execution-pool-mcp-tools.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import {
  normalizeSupervisorDefaultConfig,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';
import { buildSupervisionExecutionCapabilityId, SUPERVISION_EXECUTION_POOL_ROLES } from '../../shared/supervision-execution-pool.js';
import { listTaskPairCandidates, roleEligibleProvisionConfig } from '../../src/daemon/task-pairs/pool.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  applyPushedSupervisorDefaults,
  refreshSupervisorDefaultsCache, updateSupervisorDefaultsCache, getCachedSupervisorDefaults,
  overlayCachedExecutionPools,
  __resetSupervisorDefaultsCacheForTests, __setCachedSupervisorDefaultsForTests,
  __reloadSupervisorDefaultsCacheFromDiskForTests,
} from '../../src/daemon/supervisor-defaults-cache.js';

const boundary = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  creds: vi.fn(),
  failSave: false,
  sharedHostCliDisabled: false,
  actorKind: 'share' as 'share' | 'owner',
  onSendToDaemon: null as ((payload: string) => void) | null,
}));
vi.mock('../../src/bind/bind-flow.js', () => ({ loadCredentials: boundary.creds }));
// Only external identities/DB transport are substituted. Both HTTP handlers,
// their normalization and the complete daemon/cache/MCP/picker are production.
vi.mock('../../server/src/security/authorization.js', async (original) => ({
  ...await original<object>(), requireAuth: () => async (c: any, next: () => Promise<void>) => {
    c.set('userId', boundary.actorKind === 'owner' ? 'pool-owner' : 'participant'); c.set('role', 'owner'); await next();
  },
}));
vi.mock('../../server/src/security/daemon-auth.js', () => ({
  authenticateDaemonServer: async (_c: unknown, id: string) => ({ ok: true, auth: { serverId: id, userId: id === 'other-server' ? 'other-owner' : 'pool-owner' } }),
  daemonAuthFailure: () => { throw new Error('unexpected auth failure'); },
}));
vi.mock('../../server/src/security/daemon-scope.js', async (original) => ({
  ...await original<object>(),
  isSharedOrContributedServer: async () => boundary.sharedHostCliDisabled,
}));
vi.mock('../../server/src/share/host-cli-control.js', async (original) => ({
  ...await original<object>(),
  isHostCliControlEnabled: async () => !boundary.sharedHostCliDisabled,
}));
vi.mock('../../server/src/routes/share-http-auth.js', async (original) => ({
  ...await original<object>(),
  resolveHttpShareAccessForCoveredSession: async () => ({
    membership: boundary.actorKind === 'owner' ? 'owner' : 'none',
    actor: boundary.actorKind === 'owner'
      ? { kind: 'server-member', effectiveActorRole: 'server-manager' }
      : { kind: 'share', effectiveActorRole: 'participant' },
  }),
}));
vi.mock('../../server/src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      sendToDaemon: (payload: string) => {
        boundary.onSendToDaemon?.(payload);
        return true;
      },
    }),
  },
}));
vi.mock('../../server/src/db/queries.js', async (original) => ({
  ...await original<object>(),
  getServerById: async (_db: unknown, id: string) => ({ id, user_id: id === 'other-server' ? 'other-owner' : 'pool-owner' }),
  getUserPref: (...args: unknown[]) => boundary.get(...args),
  setUserPref: (...args: unknown[]) => boundary.set(...args),
  getSubSessionsByServer: async () => [1, 2].map((n) => ({
    id: `e2e_poolroles_${n}`, parent_session: 'deck_e2e_poolroles_brain', type: 'codex-sdk',
    runtime_type: 'transport', active_model: 'gpt-6-luna', provider_id: 'openai', label: `Worker ${n}`,
  })),
}));
const serverId = 'pool-role-server';
const brain = 'deck_e2e_poolroles_brain';
const endpoint = `/api/server/${serverId}/sessions/${brain}/supervision/defaults`;
const config = { agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport' as const, model: 'gpt-6-luna' };
const capabilityId = buildSupervisionExecutionCapabilityId(config);
const caller = { sessionName: brain, projectName: 'e2e_poolroles', userId: 'pool-owner', serverId } as McpRuntimeCaller;
const defaults = (role?: 'executor' | 'auditor' | 'both') => normalizeSupervisorDefaultConfig({
  executionPools: { state: 'configured', primaryDevelopmentPool: { configs: [{ ...config, capabilityId, ...(role ? { role } : {}) }] }, economyTaskPool: { configs: [] } },
});
async function stack() {
  __resetSupervisorDefaultsCacheForTests();
  boundary.failSave = false;
  const sql = new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE prefs (owner TEXT, key TEXT, value TEXT, PRIMARY KEY(owner,key))');
  boundary.get.mockImplementation(async (_db, owner, key) => (sql.prepare('SELECT value FROM prefs WHERE owner=? AND key=?').get(owner, key) as any)?.value ?? null);
  boundary.set.mockImplementation(async (_db, owner, key, value) => {
    if (boundary.failSave) throw new Error('isolated persistence failure');
    sql.prepare('INSERT OR REPLACE INTO prefs VALUES (?,?,?)').run(owner, key, value);
  });
  await boundary.set({}, 'pool-owner', SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify(defaults()));
  const { sessionMgmtRoutes } = await import('../../server/src/routes/session-mgmt.js');
  const { serverRoutes } = await import('../../server/src/routes/server.js');
  const app = new Hono();
  app.use('*', async (c, next) => { (c as any).env = { DB: {} }; await next(); });
  app.route('/api/server', sessionMgmtRoutes);
  app.route('/api/server', serverRoutes);
  boundary.creds.mockResolvedValue({ workerUrl: 'http://pool-fixture', serverId, token: 'isolated-token' });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => app.request(new URL(url).pathname, init));
  const mcp = createExecutionPoolMcpToolHandlers(caller, {
    getDefaults: async () => { await refreshSupervisorDefaultsCache(); return getCachedSupervisorDefaults(); },
    setDefaults: (_caller, value) => updateSupervisorDefaultsCache(value), isProjectBrain: () => true,
  });
  return { app, sql, mcp };
}
function provePicking(role: 'executor' | 'auditor' | 'both') {
  // Cache is authoritative even with a stale Both session snapshot.
  const parent = { name: brain, role: 'brain', agentType: 'codex-sdk', projectName: 'e2e_poolroles', transportConfig: { supervision: { executionPools: defaults().executionPools } } } as SessionRecord;
  const worker = { ...parent, ...config, name: 'deck_sub_e2e_poolroles_1', parentSession: brain, role: 'w1', state: 'idle', activeModel: config.model, sessionInstanceId: 'i', runtimeEpoch: 'r', updatedAt: 1 } as SessionRecord;
  const deps = { listSessions: () => [parent, worker], getSession: (name: string) => name === brain ? parent : worker, hasPendingMessages: () => false };
  for (const pickRole of ['executor', 'auditor'] as const) {
    const allowed = role === 'both' || role === pickRole;
    expect(listTaskPairCandidates({ brain, role: pickRole, pool: 'primary', exclude: new Set() }, deps).map((s) => s.name)).toEqual(allowed ? [worker.name] : []);
    expect(!!roleEligibleProvisionConfig({ brain, role: pickRole, pool: 'primary' }, deps)).toBe(allowed);
  }
}
afterEach(() => {
  boundary.sharedHostCliDisabled = false;
  boundary.actorKind = 'share';
  boundary.onSendToDaemon = null;
  __resetSupervisorDefaultsCacheForTests();
  vi.unstubAllGlobals();
});
describe('owner preference HTTP → SQLite mirror → MCP → automatic pool selection', () => {
  it('preserves every role through both save paths, restart and scopes without read-side writes', async () => {
    const { app, sql, mcp } = await stack();
    try {
      for (const role of SUPERVISION_EXECUTION_POOL_ROLES) {
        const saved = await app.request(endpoint, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ defaults: defaults(role) }) });
        expect(saved.status).toBe(200);
        await refreshSupervisorDefaultsCache();
        __setCachedSupervisorDefaultsForTests(null);
        __reloadSupervisorDefaultsCacheFromDiskForTests();
        const writes = boundary.set.mock.calls.length;
        await expect(mcp.execution_pool_get()).resolves.toMatchObject({ entries: [{ role }] });
        expect(boundary.set.mock.calls.length).toBe(writes);
        provePicking(role);
        const other = await app.request(endpoint.replace(serverId, 'other-server'));
        expect(await other.json()).toMatchObject({ defaults: null });
        // Existing scope is server/account-resolved, not project-local.
        const sameOwner = await app.request(endpoint.replace(brain, 'deck_e2e_otherproject_brain'));
        expect(await sameOwner.json()).toMatchObject({ defaults: { executionPools: defaults(role).executionPools } });
        await expect(mcp.execution_pool_set({ entries: [{ model: config.model, provider: config.agentType, role }] })).resolves.toMatchObject({ status: 'ok', entries: [{ role }] });
        expect(await (await app.request(endpoint)).json()).toMatchObject({ defaults: { executionPools: defaults(role).executionPools } });
      }
      boundary.failSave = true;
      await expect(mcp.execution_pool_set({ entries: [{ model: config.model, provider: config.agentType, role: 'executor' }] })).resolves.toMatchObject({ status: 'error' });
    } finally { sql.close(); }
  });

  it('isolates per-server override from same-owner account defaults across HTTP, daemon cache, and MCP', async () => {
    const { app, sql, mcp } = await stack();
    try {
      const accountConfig = defaults('both');
      const overrideConfig = defaults('executor');
      await boundary.set({}, 'pool-owner', SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify(accountConfig));

      const enableOverride = await app.request(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaults: overrideConfig, deviceOverrideEnabled: true, scope: 'device' }),
      });
      expect(enableOverride.status).toBe(200);
      await expect(enableOverride.json()).resolves.toMatchObject({
        deviceOverrideEnabled: true,
        effectiveScope: 'device',
        defaults: { executionPools: overrideConfig.executionPools },
        accountDefaults: { executionPools: accountConfig.executionPools },
      });

      // Same-owner second server stays untouched on account-level defaults.
      const secondServerRes = await app.request(endpoint.replace(serverId, 'second-owner-server'));
      expect(secondServerRes.status).toBe(200);
      await expect(secondServerRes.json()).resolves.toMatchObject({
        deviceOverrideEnabled: false,
        effectiveScope: 'account',
        defaults: { executionPools: accountConfig.executionPools },
      });

      // Daemon cache and MCP read/write the override for pool-role-server without polluting account defaults.
      await refreshSupervisorDefaultsCache();
      await expect(mcp.execution_pool_get()).resolves.toMatchObject({ entries: [{ role: 'executor' }] });
      await expect(mcp.execution_pool_set({
        entries: [{ model: config.model, provider: config.agentType, role: 'auditor' }],
      })).resolves.toMatchObject({ status: 'ok', entries: [{ role: 'auditor' }] });
      expect(JSON.parse((await boundary.get({}, 'pool-owner', SUPERVISION_USER_DEFAULT_PREF_KEY)) as string))
        .toMatchObject({ executionPools: accountConfig.executionPools });
      expect(JSON.parse((await boundary.get({}, 'pool-owner', supervisorServerOverridePrefKey(serverId))) as string))
        .toMatchObject({ enabled: true, defaults: { executionPools: defaults('auditor').executionPools } });

      // Disabling the override reverts pool-role-server back to account defaults.
      const disableOverride = await app.request(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceOverrideEnabled: false }),
      });
      expect(disableOverride.status).toBe(200);
      await expect(disableOverride.json()).resolves.toMatchObject({
        deviceOverrideEnabled: false,
        effectiveScope: 'account',
        defaults: { executionPools: accountConfig.executionPools },
      });
      await refreshSupervisorDefaultsCache();
      await expect(mcp.execution_pool_get()).resolves.toMatchObject({ entries: [{ role: 'both' }] });
    } finally { sql.close(); }
  });

  it('syncs participant device override to shared-host daemon runtime when CLI control is disabled without weakening daemon REST auth', async () => {
    const { app, sql } = await stack();
    try {
      const accountConfig = defaults('both');
      const overrideConfig = defaults('executor');
      await boundary.set({}, 'pool-owner', SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify(accountConfig));
      // Pre-populate daemon cache with the previously synced account pool before CLI control is off / host is shared.
      __setCachedSupervisorDefaultsForTests(accountConfig);
      expect(overlayCachedExecutionPools({ executionPools: undefined as any }).executionPools).toEqual(accountConfig.executionPools);

      boundary.sharedHostCliDisabled = true;

      // Permission regression check: daemon-initiated REST GET/PUT without shared-machine authority stays 403.
      const deniedGet = await app.request(`/api/server/${serverId}/supervision/user-defaults/daemon`);
      expect(deniedGet.status).toBe(403);
      await expect(deniedGet.json()).resolves.toMatchObject({ reason: 'shared_host_daemon_authority_required' });
      const deniedPut = await app.request(`/api/server/${serverId}/supervision/user-defaults/daemon`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaults: overrideConfig }),
      });
      expect(deniedPut.status).toBe(403);

      // Periodic daemon GET refresh fails closed (403) and keeps existing cached account pool.
      await refreshSupervisorDefaultsCache();
      provePicking('both');

      // Wire trusted server->daemon WS frame into daemon command handler's defaults cache sink.
      const pushedFrames: Array<{ type: string; defaults?: unknown }> = [];
      boundary.onSendToDaemon = (raw) => {
        const parsed = JSON.parse(raw) as { type: string; defaults?: unknown };
        pushedFrames.push(parsed);
        if (parsed.type === 'supervisor_defaults.changed' && Object.prototype.hasOwnProperty.call(parsed, 'defaults')) {
          applyPushedSupervisorDefaults(parsed.defaults);
        }
      };

      // Share participant saves a device-level override from the authorized web session endpoint.
      const saveOverride = await app.request(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaults: overrideConfig, deviceOverrideEnabled: true, scope: 'device' }),
      });
      expect(saveOverride.status).toBe(200);
      expect(pushedFrames).toHaveLength(1);
      expect(pushedFrames[0]?.type).toBe('supervisor_defaults.changed');

      // Daemon runtime pool selection updates immediately to executor-only (even across 403 poll ticks and across projects on this host).
      await refreshSupervisorDefaultsCache();
      provePicking('executor');
      const otherProjectSnapshot = overlayCachedExecutionPools({
        executionPools: accountConfig.executionPools,
      });
      expect(otherProjectSnapshot.executionPools).toEqual(overrideConfig.executionPools);

      // Other machines owned by the same user retain the original account-level config.
      const secondServerRes = await app.request(endpoint.replace(serverId, 'second-owner-server'));
      expect(secondServerRes.status).toBe(200);
      await expect(secondServerRes.json()).resolves.toMatchObject({
        deviceOverrideEnabled: false,
        effectiveScope: 'account',
        defaults: { executionPools: accountConfig.executionPools },
      });
    } finally { sql.close(); }
  });

  it('stably persists agy executor and codex-sdk sol auditor roles and enforces scheduler selection priority', async () => {
    const { sql, mcp } = await stack();
    try {
      const entries = [
        { model: 'gemini-3.8-flash-high', provider: 'agy-sdk', role: 'executor' as const },
        { model: 'gpt-6.1-sol', provider: 'codex-sdk', role: 'auditor' as const },
        { model: 'sonnet', provider: 'claude-code-sdk', role: 'both' as const },
      ];
      const setResult = await mcp.execution_pool_set({ entries });
      expect(setResult).toMatchObject({
        status: 'ok',
        entries: [
          { model: 'gemini-3.8-flash-high', role: 'executor' },
          { model: 'gpt-6.1-sol', role: 'auditor' },
          { model: 'sonnet', role: 'both' },
        ],
      });

      await refreshSupervisorDefaultsCache();
      __setCachedSupervisorDefaultsForTests(null);
      __reloadSupervisorDefaultsCacheFromDiskForTests();

      const getResult = await mcp.execution_pool_get();
      expect(getResult).toMatchObject({
        status: 'ok',
        entries: [
          { model: 'gemini-3.8-flash-high', role: 'executor' },
          { model: 'gpt-6.1-sol', role: 'auditor' },
          { model: 'sonnet', role: 'both' },
        ],
      });

      const currentDefaults = getCachedSupervisorDefaults()!;
      const parent = {
        name: brain,
        role: 'brain',
        agentType: 'agy-sdk',
        projectName: 'e2e_poolroles',
        transportConfig: { supervision: { executionPools: currentDefaults.executionPools } },
      } as SessionRecord;

      const agWorker = {
        ...parent,
        name: 'deck_sub_ag10',
        parentSession: brain,
        agentType: 'agy-sdk',
        runtimeType: 'transport',
        providerId: 'google',
        role: 'w1',
        state: 'idle',
        activeModel: 'gemini-3.8-flash-high',
        agyNativeSessionState: 'unstarted',
        sessionInstanceId: 'i1',
        runtimeEpoch: 'r1',
        updatedAt: 100,
      } as SessionRecord;

      const solWorker = {
        ...parent,
        name: 'deck_sub_sol',
        parentSession: brain,
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        providerId: 'openai',
        role: 'w2',
        state: 'idle',
        activeModel: 'gpt-6.1-sol',
        sessionInstanceId: 'i2',
        runtimeEpoch: 'r2',
        updatedAt: 100,
      } as SessionRecord;

      const unconstrainedWorker = {
        ...parent,
        name: 'deck_sub_sonnet',
        parentSession: brain,
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        providerId: 'anthropic',
        role: 'w3',
        state: 'idle',
        activeModel: 'sonnet',
        sessionInstanceId: 'i3',
        runtimeEpoch: 'r3',
        updatedAt: 50, // older idle time than agWorker / solWorker
      } as SessionRecord;

      const sessions = [parent, agWorker, solWorker, unconstrainedWorker];
      const deps = {
        listSessions: () => sessions,
        getSession: (name: string) => sessions.find((s) => s.name === name),
        hasPendingMessages: () => false,
      };

      // Single-role executor comes first ahead of unconstrained worker
      const executorCandidates = listTaskPairCandidates({ brain, role: 'executor', pool: 'primary', exclude: new Set() }, deps);
      expect(executorCandidates.map((s) => s.name)).toEqual(['deck_sub_ag10', 'deck_sub_sonnet']);

      // Single-role auditor comes first ahead of unconstrained worker
      const auditorCandidates = listTaskPairCandidates({ brain, role: 'auditor', pool: 'primary', exclude: new Set() }, deps);
      expect(auditorCandidates.map((s) => s.name)).toEqual(['deck_sub_sol', 'deck_sub_sonnet']);
    } finally {
      sql.close();
    }
  });

  it('rejects stale GET->PUT cross-scope writes with 409 and retries on the live scope for ON->OFF and OFF->ON transitions', async () => {
    const { app, sql, mcp } = await stack();
    const accountDefaults = normalizeSupervisorDefaultConfig({
      backend: 'claude-code-sdk',
      model: 'sonnet',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'claude-code-sdk',
            providerFamily: 'anthropic',
            runtimeType: 'transport',
            model: 'sonnet',
            capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet',
          }],
        },
        economyTaskPool: { configs: [] },
      },
    });
    const deviceDefaults = normalizeSupervisorDefaultConfig({
      backend: 'codex-sdk',
      model: 'gpt-6-luna',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-6-luna',
            capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6-luna',
          }],
        },
        economyTaskPool: { configs: [] },
      },
    });
    boundary.actorKind = 'owner';
    try {
      // Seed account defaults + enabled device override on server-1 (srv-2 inherits account defaults).
      await boundary.set({}, 'pool-owner', SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify(accountDefaults));
      const enableRes = await app.request(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaults: deviceDefaults, deviceOverrideEnabled: true, scope: 'device' }),
      });
      expect(enableRes.status).toBe(200);

      // Intercept the first PUT after GET returns device override ('opus'), then flip override OFF mid-flight!
      const rawFetch = (url: string, init?: RequestInit) => app.request(new URL(url).pathname, init);
      let flippedToOff = false;
      const putStatuses: number[] = [];
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT' && !flippedToOff) {
          flippedToOff = true;
          const disableRes = await app.request(endpoint, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceOverrideEnabled: false, scope: 'account' }),
          });
          expect(disableRes.status).toBe(200);
        }
        const response = await rawFetch(url, init);
        if (init?.method === 'PUT') putStatuses.push(response.status);
        return response;
      });

      const offResult = await mcp.execution_pool_set({ concurrencyCap: 5 });
      expect(offResult).toMatchObject({ status: 'ok', concurrencyCap: 5 });
      expect(putStatuses).toEqual([409, 200]);

      // Daemon channel ALWAYS writes device override; account defaults remain untouched ('sonnet' without pairMaxConcurrency: 5),
      // while srv-1 override re-read the live 'sonnet' base on 409 retry and saved pairMaxConcurrency: 5 on device override!
      const savedAccount = JSON.parse(String(await boundary.get({}, 'pool-owner', SUPERVISION_USER_DEFAULT_PREF_KEY)));
      const savedOverride = JSON.parse(String(await boundary.get({}, 'pool-owner', supervisorServerOverridePrefKey(serverId))));
      expect(savedAccount).toEqual(accountDefaults);
      expect(savedOverride).toMatchObject({
        enabled: true,
        defaults: { backend: 'claude-code-sdk', model: 'sonnet', pairMaxConcurrency: 5 },
      });

      // Reset device override OFF via frontend API before testing reverse race (OFF -> ON mid-flight).
      const resetOffRes = await app.request(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceOverrideEnabled: false, scope: 'account' }),
      });
      expect(resetOffRes.status).toBe(200);

      // Reverse race (OFF -> ON mid-flight): GET reads account ('sonnet'), owner enables device override ('gpt-6-luna') before PUT.
      let flippedToOn = false;
      const reverseStatuses: number[] = [];
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT' && !flippedToOn) {
          flippedToOn = true;
          const reEnableRes = await app.request(endpoint, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ defaults: deviceDefaults, deviceOverrideEnabled: true, scope: 'device' }),
          });
          expect(reEnableRes.status).toBe(200);
        }
        const response = await rawFetch(url, init);
        if (init?.method === 'PUT') reverseStatuses.push(response.status);
        return response;
      });

      const onResult = await mcp.execution_pool_set({ concurrencyCap: 6 });
      expect(onResult).toMatchObject({ status: 'ok', concurrencyCap: 6 });
      expect(reverseStatuses).toEqual([409, 200]);

      const accountAfterReverse = JSON.parse(String(await boundary.get({}, 'pool-owner', SUPERVISION_USER_DEFAULT_PREF_KEY)));
      const overrideAfterReverse = JSON.parse(String(await boundary.get({}, 'pool-owner', supervisorServerOverridePrefKey(serverId))));
      expect(accountAfterReverse).toEqual(accountDefaults);
      expect(overrideAfterReverse).toMatchObject({
        enabled: true,
        defaults: { backend: 'codex-sdk', model: 'gpt-6-luna', pairMaxConcurrency: 6 },
      });

      // Legacy compatibility: direct PUT without expectedRevision/expectedScope succeeds without conflict.
      const legacyPut = await app.request(`/api/server/${serverId}/supervision/user-defaults/daemon`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaults: { ...deviceDefaults, pairMaxConcurrency: 7 } }),
      });
      expect(legacyPut.status).toBe(200);
    } finally {
      sql.close();
    }
  });

  it.runIf(!!process.env.IMC_POOL_ROLE_BROWSER_URL)('real browser selection/save/reload uses the same owner HTTP preference and MCP reader', async () => {
    const { app, sql, mcp } = await stack();
    const require = createRequire(resolve('web/package.json'));
    const { chromium } = require('@playwright/test') as typeof import('@playwright/test');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.on('pageerror', (error) => console.error('browser:', error.message));
      await page.addInitScript(() => { localStorage.setItem('i18nextLng', 'en'); });
      await page.route('**/api/**', async (route: any) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        if (path.endsWith('/supervision/defaults') || path.endsWith('/execution-pool-catalog')) {
          const response = await app.request(path, { method: req.method(), headers: req.headers(), ...(req.postData() ? { body: req.postData() } : {}) });
          await route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
        } else await route.fulfill({ json: { ok: true } });
      });
      const url = `${process.env.IMC_POOL_ROLE_BROWSER_URL}/src/fixtures/execution-pool/index.html`;
      for (const role of SUPERVISION_EXECUTION_POOL_ROLES) {
        await page.goto(url);
        const overrideToggle = page.getByTestId('device-override-toggle');
        if (!(await overrideToggle.isChecked())) {
          await overrideToggle.check();
        }
        const select = page.getByTestId(`supervision-execution-pool-role-${capabilityId}`);
        await select.selectOption(role);
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByTestId('settings-closed').waitFor({ state: 'attached' });
        await page.reload();
        await page.waitForFunction(({ id, role }) => (document.querySelector(`[data-testid="${id}"]`) as HTMLSelectElement)?.value === role,
          { id: `supervision-execution-pool-role-${capabilityId}`, role }, { timeout: 5000 });
        expect(await select.inputValue()).toBe(role);
        await expect(mcp.execution_pool_get()).resolves.toMatchObject({ entries: [{ role }] });
        __setCachedSupervisorDefaultsForTests(null);
        __reloadSupervisorDefaultsCacheFromDiskForTests();
        provePicking(role);
      }
      // A rejected real HTTP write stays in the dialog and displays its error.
      boundary.failSave = true;
      await page.getByTestId(`supervision-execution-pool-role-${capabilityId}`).selectOption('executor');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.locator('.session-settings-error').waitFor();
      expect(await page.getByTestId('settings-closed').count()).toBe(0);
      if (process.env.IMC_POOL_ROLE_SCREENSHOT) {
        mkdirSync(resolve(process.env.IMC_POOL_ROLE_SCREENSHOT, '..'), { recursive: true });
        await page.screenshot({ path: process.env.IMC_POOL_ROLE_SCREENSHOT, fullPage: true });
      }
    } finally { await browser.close(); sql.close(); }
  }, 60000);
});
