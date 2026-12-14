import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  normalizeSupervisorDefaultConfig,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';
import { buildSupervisionExecutionCapabilityId } from '../../shared/supervision-execution-pool.js';
import { __resetSupervisionDefaultsSyncForTests } from '../src/util/supervision-defaults-sync.js';

const mockResolveSharedMachineAuthority = vi.fn();
const mockIsSharedOrContributedServer = vi.fn<() => Promise<boolean>>();
const mockIsHostCliControlEnabled = vi.fn<() => Promise<boolean>>();
const mockSendToDaemon = vi.fn(() => true);
const mockBridges = new Map<string, {
  isFullDaemonConnected: () => boolean;
  isDaemonConnected: () => boolean;
  sendToDaemon: (payload: string) => boolean;
}>();
const prefsStore = new Map<string, string>();
const serverList = [
  { id: 'srv-shared', user_id: 'owner-1', name: 'Shared Host' },
  { id: 'srv-other', user_id: 'owner-1', name: 'Other Host' },
];

vi.mock('../src/security/daemon-auth.js', () => ({
  authenticateDaemonServer: vi.fn(async (_c: unknown, serverId: string) => ({
    ok: true,
    auth: { serverId, userId: 'owner-1', role: 'owner', nodeRole: NODE_ROLE.FULL },
  })),
  daemonAuthFailure: vi.fn((c: { json: (body: unknown, status: number) => Response }) => c.json({ error: 'unauthorized' }, 401)),
}));

vi.mock('../src/share/shared-machine-authority.js', () => ({
  resolveSharedMachineAuthority: (...args: unknown[]) => mockResolveSharedMachineAuthority(...args),
}));

vi.mock('../src/security/daemon-scope.js', async () => {
  const actual = await vi.importActual<typeof import('../src/security/daemon-scope.js')>('../src/security/daemon-scope.js');
  return {
    ...actual,
    isSharedOrContributedServer: (...args: unknown[]) => mockIsSharedOrContributedServer(...args as []),
  };
});

vi.mock('../src/share/host-cli-control.js', async () => {
  const actual = await vi.importActual<typeof import('../src/share/host-cli-control.js')>('../src/share/host-cli-control.js');
  return {
    ...actual,
    isHostCliControlEnabled: (...args: unknown[]) => mockIsHostCliControlEnabled(...args as []),
  };
});

vi.mock('../src/db/queries.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db/queries.js')>('../src/db/queries.js');
  return {
    ...actual,
    getUserPref: vi.fn(async (_db: unknown, userId: string, key: string) => prefsStore.get(`${userId}:${key}`) ?? null),
    setUserPref: vi.fn(async (_db: unknown, userId: string, key: string, value: string) => {
      prefsStore.set(`${userId}:${key}`, value);
    }),
    getFullServersByUserId: vi.fn(async () => serverList),
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    find: vi.fn((id: string) => mockBridges.get(id)),
    get: vi.fn((id: string) => mockBridges.get(id) ?? { sendToDaemon: mockSendToDaemon }),
  },
}));

function makeConfig(model: string, role: 'executor' | 'auditor' | 'both' = 'both') {
  const base = {
    agentType: 'codex-sdk',
    providerFamily: 'openai',
    runtimeType: 'transport' as const,
    model,
  };
  return normalizeSupervisorDefaultConfig({
    backend: 'codex-sdk',
    model,
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [{ ...base, role, capabilityId: buildSupervisionExecutionCapabilityId(base) }],
        controls: { maxConcurrency: 8 },
      },
      economyTaskPool: { configs: [], controls: { maxConcurrency: 2 } },
    },
  });
}

describe('daemon supervision defaults participant device-override routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSupervisionDefaultsSyncForTests();
    prefsStore.clear();
    mockBridges.clear();
    for (const srv of serverList) {
      mockBridges.set(srv.id, {
        isFullDaemonConnected: () => true,
        isDaemonConnected: () => true,
        sendToDaemon: vi.fn((payload: string) => {
          mockSendToDaemon(srv.id, payload);
          return true;
        }),
      });
    }
    mockIsSharedOrContributedServer.mockResolvedValue(true);
    mockIsHostCliControlEnabled.mockResolvedValue(false);
    mockResolveSharedMachineAuthority.mockResolvedValue({
      kind: 'participant',
      actorUserId: 'participant-1',
      sessionName: 'deck_proj_brain',
      rootSessionName: 'deck_proj_brain',
      projectName: 'proj',
      shareTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_proj_brain' },
      actionId: 'act-1',
      tokenHash: 'hash-1',
      grantCreatedAt: 1,
    });
  });

  async function buildTestApp() {
    const { serverRoutes } = await import('../src/routes/server.js');
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.env = {
        DB: {
          queryOne: vi.fn(async () => null),
          query: vi.fn(async () => []),
          execute: vi.fn(async () => ({ changes: 1 })),
        } as never,
        JWT_SIGNING_KEY: 'secret-key-at-least-32-chars-long!',
      } as never;
      await next();
    });
    app.route('/api/server', serverRoutes);
    return app;
  }

  it('allows valid participant authority to read and write device-local overrides without touching owner account defaults or other owner servers', async () => {
    const app = await buildTestApp();
    const accountDefaults = makeConfig('gpt-6-luna', 'both');
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(accountDefaults));

    // 1. Participant GET sees effective account defaults + writableScope='device' + supportedScopes=['device'] without leaking accountDefaults
    const getRes = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_part_1' },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json() as Record<string, unknown>;
    expect(getBody).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      deviceOverrideEnabled: false,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      supportedScopes: [SUPERVISION_DEFAULTS_SCOPE.DEVICE],
      revision: 0,
      defaults: { model: 'gpt-6-luna' },
    });
    expect(getBody).not.toHaveProperty('accountDefaults');

    // 2. Participant first write from account->device (with expectedRevision=0, expectedScope='account')
    //    must NOT falsely 409, must write device override only, and must NOT push to srv-other.
    const deviceDefaults1 = makeConfig('gpt-6-sol', 'executor');
    const put1 = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_part_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaults: deviceDefaults1,
        expectedRevision: 0,
        expectedScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      }),
    });
    expect(put1.status).toBe(200);
    expect(await put1.json()).toMatchObject({
      ok: true,
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      deviceOverrideEnabled: true,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      revision: 1,
      defaults: { model: 'gpt-6-sol' },
    });
    expect(JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(accountDefaults);
    expect(JSON.parse(prefsStore.get(`owner-1:${supervisorServerOverridePrefKey('srv-shared')}`)!)).toEqual({
      enabled: true,
      defaults: deviceDefaults1,
    });
    expect(mockSendToDaemon).toHaveBeenCalledTimes(1);
    expect(mockSendToDaemon.mock.calls[0]?.[0]).toBe('srv-shared');

    // 3. Subsequent participant write with explicit scope='device' updates override only
    const deviceDefaults2 = makeConfig('gpt-6-sol', 'auditor');
    const put2 = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_part_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaults: deviceDefaults2,
        expectedRevision: 1,
        expectedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
        scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      }),
    });
    expect(put2.status).toBe(200);
    expect(await put2.json()).toMatchObject({
      ok: true,
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      deviceOverrideEnabled: true,
      revision: 2,
    });
    expect(JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(accountDefaults);
    expect(mockSendToDaemon).toHaveBeenCalledTimes(2);
    expect(mockSendToDaemon.mock.calls[1]?.[0]).toBe('srv-shared');

    // 4. Participant explicit scope='account' MUST be rejected 403 and leave both prefs untouched
    const forbiddenAccount = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_part_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaults: makeConfig('opus', 'both'),
        scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      }),
    });
    expect(forbiddenAccount.status).toBe(403);
    expect(await forbiddenAccount.json()).toMatchObject({
      error: 'forbidden',
      reason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
    });
    expect(JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(accountDefaults);
    expect(JSON.parse(prefsStore.get(`owner-1:${supervisorServerOverridePrefKey('srv-shared')}`)!)).toEqual({
      enabled: true,
      defaults: deviceDefaults2,
    });

    // 5. Real concurrency conflict still returns 409 supervision_conflict
    const conflictRes = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_part_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaults: deviceDefaults1,
        expectedRevision: 1,
        expectedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      error: 'supervision_conflict',
      revision: 2,
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
    });
  });

  it('preserves shared-host absent/invalid 403 rejections and supports owner explicit scope=device vs default account', async () => {
    const app = await buildTestApp();

    // Absent authority on shared host with CLI control disabled -> 403
    mockResolveSharedMachineAuthority.mockResolvedValueOnce({ kind: 'absent' });
    const absentGet = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon');
    expect(absentGet.status).toBe(403);
    expect(await absentGet.json()).toMatchObject({ reason: 'shared_host_daemon_authority_required' });

    // Invalid authority -> 403
    mockResolveSharedMachineAuthority.mockResolvedValueOnce({ kind: 'invalid' });
    const invalidPut = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'forged', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: makeConfig('gpt-6-luna') }),
    });
    expect(invalidPut.status).toBe(403);
    expect(await invalidPut.json()).toMatchObject({ reason: 'shared_machine_authority_invalid' });

    // Invalid scope enum -> 400
    mockResolveSharedMachineAuthority.mockResolvedValueOnce({ kind: 'owner', actorUserId: 'owner-1' });
    const invalidScope = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: makeConfig('gpt-6-luna'), scope: 'global' }),
    });
    expect(invalidScope.status).toBe(400);

    // Owner without scope writes account defaults and fans out to srv-other
    const ownerAccount = makeConfig('gpt-6-luna', 'both');
    mockResolveSharedMachineAuthority.mockResolvedValue({ kind: 'owner', actorUserId: 'owner-1' });
    const ownerAccountPut = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: ownerAccount }),
    });
    expect(ownerAccountPut.status).toBe(200);
    expect(await ownerAccountPut.json()).toMatchObject({
      ok: true,
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      deviceOverrideEnabled: false,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
    });
    expect(JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(ownerAccount);
    expect(mockSendToDaemon.mock.calls.map((c) => c[0])).toEqual(['srv-shared', 'srv-other']);

    // Owner with explicit scope='device' updates only srv-shared override and preserves account defaults
    mockSendToDaemon.mockClear();
    const ownerDevice = makeConfig('gpt-6-sol', 'executor');
    const ownerDevicePut = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: ownerDevice, scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE }),
    });
    expect(ownerDevicePut.status).toBe(200);
    expect(await ownerDevicePut.json()).toMatchObject({
      ok: true,
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      deviceOverrideEnabled: true,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
    });
    expect(JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(ownerAccount);
    expect(JSON.parse(prefsStore.get(`owner-1:${supervisorServerOverridePrefKey('srv-shared')}`)!)).toEqual({
      enabled: true,
      defaults: ownerDevice,
    });
    expect(mockSendToDaemon.mock.calls.map((c) => c[0])).toEqual(['srv-shared']);
  });

  it('owner PUT with explicit scope="account" while device override is enabled updates account without leaking device override or overwriting local cache', async () => {
    const accountInitial = { ...makeConfig('gpt-6-luna', 'both'), pairMaxConcurrency: 2 };
    const deviceInitial = { ...makeConfig('gpt-6-sol', 'executor'), pairMaxConcurrency: 2 };
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(accountInitial));
    prefsStore.set(
      `owner-1:${supervisorServerOverridePrefKey('srv-shared')}`,
      JSON.stringify({ enabled: true, defaults: deviceInitial }),
    );
    mockResolveSharedMachineAuthority.mockResolvedValue({ kind: 'owner', actorUserId: 'owner-1' });
    const app = await buildTestApp();

    const getRes = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner' },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json() as {
      defaults: { model: string; pairMaxConcurrency?: number };
      accountDefaults?: { model: string; pairMaxConcurrency?: number };
      scope: string;
      deviceOverrideEnabled: boolean;
      supportedScopes: string[];
      revision: number;
    };
    expect(getBody.scope).toBe(SUPERVISION_DEFAULTS_SCOPE.DEVICE);
    expect(getBody.deviceOverrideEnabled).toBe(true);
    expect(getBody.supportedScopes).toEqual([SUPERVISION_DEFAULTS_SCOPE.ACCOUNT, SUPERVISION_DEFAULTS_SCOPE.DEVICE]);
    expect(getBody.defaults).toMatchObject({ model: 'gpt-6-sol', pairMaxConcurrency: 2 });
    expect(getBody.accountDefaults).toMatchObject({ model: 'gpt-6-luna', pairMaxConcurrency: 2 });

    const accountUpdated = { ...makeConfig('gpt-6-luna', 'both'), pairMaxConcurrency: 7 };
    const putRes = await app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaults: accountUpdated,
        scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
        expectedRevision: getBody.revision,
        expectedScope: getBody.scope,
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json() as {
      ok: boolean;
      scope: string;
      savedScope: string;
      deviceOverrideEnabled: boolean;
      defaults: { model: string; pairMaxConcurrency?: number };
      savedDefaults: { model: string; pairMaxConcurrency?: number };
      accountDefaults?: { model: string; pairMaxConcurrency?: number };
      supportedScopes: string[];
    };
    expect(putBody).toMatchObject({
      ok: true,
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      savedScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      deviceOverrideEnabled: true,
      supportedScopes: [SUPERVISION_DEFAULTS_SCOPE.ACCOUNT, SUPERVISION_DEFAULTS_SCOPE.DEVICE],
    });
    expect(putBody.defaults).toMatchObject({ model: 'gpt-6-sol', pairMaxConcurrency: 2 });
    expect(putBody.savedDefaults).toMatchObject({ model: 'gpt-6-luna', pairMaxConcurrency: 7 });
    expect(putBody.accountDefaults).toMatchObject({ model: 'gpt-6-luna', pairMaxConcurrency: 7 });

    // Persisted account defaults updated to 7; persisted device override untouched at 2
    expect(JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(accountUpdated);
    expect(JSON.parse(prefsStore.get(`owner-1:${supervisorServerOverridePrefKey('srv-shared')}`)!)).toEqual({
      enabled: true,
      defaults: deviceInitial,
    });

    // Fan-out pushes accountDefaults (7) to srv-other, while srv-shared stays at device override (2)
    expect(mockSendToDaemon).toHaveBeenCalledTimes(2);
    const sentByServer = new Map(mockSendToDaemon.mock.calls.map((c) => [c[0] as string, JSON.parse(c[1] as string)]));
    expect(sentByServer.get('srv-other').defaults).toMatchObject({ model: 'gpt-6-luna', pairMaxConcurrency: 7 });
    expect(sentByServer.get('srv-shared').defaults).toMatchObject({ model: 'gpt-6-sol', pairMaxConcurrency: 2 });
  });
});
