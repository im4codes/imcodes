import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import {
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  normalizeSupervisorDefaultConfig,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';
import { buildSupervisionExecutionCapabilityId } from '../../shared/supervision-execution-pool.js';
import { createOrUpdateShare, updateShare } from '../src/db/tab-sharing.js';
import {
  acquireMachineGroupShareBoundaryLockTx,
} from '../src/security/server-share-boundary.js';
import { __resetSupervisionDefaultsSyncForTests } from '../src/util/supervision-defaults-sync.js';

type LockMode = 'share' | 'exclusive';

interface Waiter {
  mode: LockMode;
  txId: number;
  resolve: () => void;
}

/**
 * In-memory lock table modeling PostgreSQL Read Committed row locks (`FOR SHARE` / `FOR UPDATE`)
 * and `pg_advisory_xact_lock`, with independent transactions (no shared owner-prefs JS queue).
 */
class LockCoordinator {
  private nextTxId = 1;
  private holders = new Map<string, Set<{ txId: number; mode: LockMode }>>();
  private waiters = new Map<string, Waiter[]>();
  private txLocks = new Map<number, Set<string>>();

  beginTx(): number {
    const id = this.nextTxId++;
    this.txLocks.set(id, new Set());
    return id;
  }

  private canAcquire(key: string, txId: number, mode: LockMode): boolean {
    const current = this.holders.get(key);
    if (!current || current.size === 0) return true;
    for (const holder of current) {
      if (holder.txId === txId) continue;
      if (mode === 'exclusive' || holder.mode === 'exclusive') return false;
    }
    return true;
  }

  async acquire(txId: number, key: string, mode: LockMode): Promise<void> {
    const held = this.txLocks.get(txId);
    if (!held) throw new Error(`unknown tx ${txId}`);
    const existing = this.holders.get(key);
    if (existing) {
      for (const h of existing) {
        if (h.txId === txId && (h.mode === 'exclusive' || mode === 'share')) {
          return;
        }
      }
    }
    if (this.canAcquire(key, txId, mode)) {
      this.grant(txId, key, mode);
      return;
    }
    await new Promise<void>((resolve) => {
      const queue = this.waiters.get(key) ?? [];
      queue.push({ txId, mode, resolve });
      this.waiters.set(key, queue);
    });
    this.grant(txId, key, mode);
  }

  private grant(txId: number, key: string, mode: LockMode): void {
    const current = this.holders.get(key) ?? new Set();
    for (const h of current) {
      if (h.txId === txId) {
        if (mode === 'exclusive') h.mode = 'exclusive';
        return;
      }
    }
    current.add({ txId, mode });
    this.holders.set(key, current);
    this.txLocks.get(txId)?.add(key);
  }

  releaseAll(txId: number): void {
    const keys = this.txLocks.get(txId);
    if (!keys) return;
    this.txLocks.delete(txId);
    for (const key of keys) {
      const current = this.holders.get(key);
      if (current) {
        for (const h of current) {
          if (h.txId === txId) current.delete(h);
        }
        if (current.size === 0) this.holders.delete(key);
      }
      this.wake(key);
    }
  }

  private wake(key: string): void {
    const queue = this.waiters.get(key);
    if (!queue || queue.length === 0) return;
    const remaining: Waiter[] = [];
    for (const waiter of queue) {
      if (this.canAcquire(key, waiter.txId, waiter.mode)) {
        // Reserve immediately so another waiter in the same pass cannot violate exclusivity.
        this.grant(waiter.txId, key, waiter.mode);
        waiter.resolve();
      } else {
        remaining.push(waiter);
      }
    }
    if (remaining.length > 0) this.waiters.set(key, remaining);
    else this.waiters.delete(key);
  }
}

interface ShareState {
  hasDirectShare: boolean;
  hasGroupWithNonOwner: boolean;
  prefs: Map<string, string>;
  shareRows: Map<string, {
    id: string;
    server_id: string;
    target_user_id: string;
    role: 'viewer' | 'participant';
    created_by: string;
    created_at: number;
    updated_at: number;
    expires_at: number | null;
    revoked_at: number | null;
    exec_granted: boolean;
  }>;
  events: string[];
  lockLog: string[];
}

function makeCoordinatorDb(locks: LockCoordinator, state: ShareState): Database {
  const makeClient = (txId: number | null): Database => {
    const pendingPrefs = new Map<string, string>();
    const pendingFlags: { directShare?: boolean; groupWithNonOwner?: boolean } = {};
    const ensureTx = async <T>(fn: (id: number) => Promise<T>): Promise<T> => {
      if (txId !== null) return fn(txId);
      const id = locks.beginTx();
      try {
        return await fn(id);
      } finally {
        locks.releaseAll(id);
      }
    };
    const db = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes("to_regclass('machine_group_invalidation_epoch')")) {
          return { rel: 'machine_group_invalidation_epoch' };
        }
        if (s.includes('pg_advisory_xact_lock')) {
          const key = `adv:${String(params[0] ?? '')}`;
          state.lockLog.push(`adv:${String(params[0] ?? '')}`);
          await ensureTx((id) => locks.acquire(id, key, 'exclusive'));
          return { pg_advisory_xact_lock: '' };
        }
        if (s.includes('FROM server_shares') && s.includes('FOR UPDATE')) {
          const shareId = String(params[0]);
          const row = state.shareRows.get(shareId);
          return row ? { ...row, target_kind: 'server', session_name: null, sub_session_id: null } : null;
        }
        if (s.startsWith('INSERT INTO server_shares')) {
          const [id, serverId, targetUserId, role, createdBy, now, expiresAt, execGranted] = params as [
            string, string, string, 'viewer' | 'participant', string, number, number | null, boolean,
          ];
          const row = {
            id,
            server_id: serverId,
            target_user_id: targetUserId,
            role,
            created_by: createdBy,
            created_at: now,
            updated_at: now,
            expires_at: expiresAt,
            revoked_at: null,
            exec_granted: execGranted,
          };
          state.shareRows.set(id, row);
          pendingFlags.directShare = true;
          return { ...row, target_kind: 'server', session_name: null, sub_session_id: null };
        }
        if (s.startsWith('UPDATE server_shares SET role =')) {
          const [role, expiresAt, now, shareId, _serverId, execGranted] = params as [
            'viewer' | 'participant', number | null, number, string, string, boolean,
          ];
          const existing = state.shareRows.get(shareId);
          if (!existing) return null;
          const updated = { ...existing, role, expires_at: expiresAt, updated_at: now, exec_granted: execGranted };
          state.shareRows.set(shareId, updated);
          pendingFlags.directShare = true;
          return { ...updated, target_kind: 'server', session_name: null, sub_session_id: null };
        }
        if (s.includes('FROM user_preferences')) {
          const key = `${String(params[0])}:${String(params[1])}`;
          const value = pendingPrefs.has(key) ? pendingPrefs.get(key) : state.prefs.get(key);
          return value !== undefined ? { value } : null;
        }
        if (s.startsWith('SELECT id FROM servers WHERE id = $1')) {
          return { id: String(params[0]) };
        }
        if (s.startsWith('SELECT role FROM servers WHERE id = $1')) {
          return { role: 'owner' };
        }
        if (s.includes('FROM servers') && s.includes('user_id = $2')) {
          return { id: String(params[0]), user_id: String(params[1]) };
        }
        if (s.includes('FROM servers WHERE id = $1') && s.includes('user_id')) {
          return { id: String(params[0]), user_id: 'owner-1', node_role: NODE_ROLE.FULL, revoked_at: null };
        }
        if (s.includes('FROM team_members') && s.includes("role IN ('owner', 'admin')")) {
          return { role: 'owner' };
        }
        if (s.includes('FROM users WHERE id = $1')) {
          return { id: String(params[0]) };
        }
        if (s.includes('FROM teams WHERE id = $1')) {
          return { id: String(params[0]) };
        }
        if (s.includes('UPDATE team_invites SET used_at')) {
          return { id: 'inv-1', team_id: 'team-1', role: 'member' };
        }
        if (s.includes('SELECT team_id FROM team_invites')) {
          return { team_id: 'team-1' };
        }
        if (s.includes('SELECT id, username, display_name FROM users') || s.includes('SELECT id, email, username')) {
          return { id: 'member-2', username: 'member2', display_name: 'Member 2' };
        }
        if (s.includes('information_schema.columns')) {
          return { exists: false };
        }
        if (s.includes('FROM servers') && s.includes('EXISTS')) {
          return { shared: false };
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM machine_group_invalidation_epoch')) {
          const mode: LockMode = s.includes('FOR UPDATE') ? 'exclusive' : 'share';
          state.lockLog.push(`epoch:${mode}`);
          await ensureTx((id) => locks.acquire(id, 'epoch:singleton', mode));
          return [{ revision: 1 }];
        }
        if (s.includes('UNION ALL') && s.includes('server_shares')) {
          const shareId = String(params[1] ?? '');
          const row = state.shareRows.get(shareId);
          return row ? [{ ...row, target_kind: 'server', session_name: null, sub_session_id: null }] : [];
        }
        if (s.includes('AS shared') && s.includes('server_shares')) {
          // Read Committed snapshot: observes committed state from other transactions.
          const isShared = state.hasDirectShare || state.hasGroupWithNonOwner;
          return [{ shared: isShared }];
        }
        return [];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('INSERT INTO user_preferences') || s.includes('INTO user_preferences')) {
          const key = `${String(params[0])}:${String(params[1])}`;
          pendingPrefs.set(key, String(params[2]));
        }
        if (s.includes('UPDATE machine_group_invalidation_epoch')) {
          state.lockLog.push('epoch:exclusive');
          await ensureTx((id) => locks.acquire(id, 'epoch:singleton', 'exclusive'));
        }
        if (s.includes('INSERT INTO machine_groups') || s.includes('INSERT INTO team_members')) {
          pendingFlags.groupWithNonOwner = true;
        }
        return { changes: 1 };
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
        const id = locks.beginTx();
        const tx = makeClient(id);
        try {
          const res = await fn(tx);
          // Commit phase: expose staged mutations atomically while locks are still held.
          for (const [k, v] of (tx as unknown as { __pendingPrefs: Map<string, string> }).__pendingPrefs) {
            state.prefs.set(k, v);
          }
          const flags = (tx as unknown as { __pendingFlags: { directShare?: boolean; groupWithNonOwner?: boolean } }).__pendingFlags;
          if (flags.directShare) state.hasDirectShare = true;
          if (flags.groupWithNonOwner) state.hasGroupWithNonOwner = true;
          return res;
        } finally {
          locks.releaseAll(id);
        }
      },
      __pendingPrefs: pendingPrefs,
      __pendingFlags: pendingFlags,
    };
    return db as unknown as Database;
  };
  return makeClient(null);
}

const mockResolveSharedMachineAuthority = vi.fn();
const mockSendToDaemon = vi.fn(() => true);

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

vi.mock('../src/share/host-cli-control.js', async () => {
  const actual = await vi.importActual<typeof import('../src/share/host-cli-control.js')>('../src/share/host-cli-control.js');
  return { ...actual, isHostCliControlEnabled: vi.fn(async () => false) };
});

vi.mock('../src/security/authorization.js', async () => {
  const actual = await vi.importActual<typeof import('../src/security/authorization.js')>('../src/security/authorization.js');
  return {
    ...actual,
    requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
      c.set('userId', 'owner-1');
      c.set('role', 'user');
      await next();
    },
    resolveServerMembershipRole: vi.fn(async () => 'owner'),
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    find: vi.fn(() => undefined),
    get: vi.fn(() => ({
      sendToDaemon: mockSendToDaemon,
      revalidateShareSocketsForUser: vi.fn(async () => {}),
      revalidateMachineGroupAccess: vi.fn(async () => {}),
    })),
    getAll: vi.fn(() => new Map()),
  },
}));

vi.mock('../src/db/queries.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db/queries.js')>('../src/db/queries.js');
  return {
    ...actual,
    getUserPref: vi.fn(async (db: Database, userId: string, key: string) => {
      const row = await db.queryOne<{ value: string }>('SELECT value FROM user_preferences WHERE user_id = $1 AND key = $2', [userId, key]);
      return row?.value ?? null;
    }),
    setUserPref: vi.fn(async (db: Database, userId: string, key: string, value: string) => {
      await db.execute('INSERT INTO user_preferences (user_id, key, value) VALUES ($1, $2, $3)', [userId, key, value]);
    }),
    getFullServersByUserId: vi.fn(async () => [{ id: 'srv-shared', user_id: 'owner-1', name: 'Host' }]),
  };
});

vi.mock('../src/security/audit.js', () => ({
  logAudit: vi.fn(async () => {}),
}));

vi.mock('../src/services/global-task-hub.js', () => ({
  globalTaskHub: {
    handleMachineGroupInvalidation: vi.fn(async () => {}),
    notifyAccessChanged: vi.fn(async () => {}),
  },
}));

function makeConfig(model: string) {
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
        configs: [{ ...base, role: 'both', capabilityId: buildSupervisionExecutionCapabilityId(base) }],
        controls: { maxConcurrency: 8 },
      },
      economyTaskPool: { configs: [], controls: { maxConcurrency: 2 } },
    },
  });
}

describe('share-boundary serialization against daemon account defaults writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSupervisionDefaultsSyncForTests();
    mockResolveSharedMachineAuthority.mockResolvedValue({ kind: 'owner', actorUserId: 'owner-1' });
  });

  async function makeServerApp(db: Database) {
    const { serverRoutes } = await import('../src/routes/server.js');
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.env = { DB: db, JWT_SIGNING_KEY: 'secret-key-at-least-32-chars-long!' } as never;
      await next();
    });
    app.route('/api/server', serverRoutes);
    return app;
  }

  it('downgrades daemon account PUT to device when concurrent createOrUpdateShare commits first', async () => {
    const locks = new LockCoordinator();
    const initial = makeConfig('initial-account');
    const state: ShareState = {
      hasDirectShare: false,
      hasGroupWithNonOwner: false,
      prefs: new Map([[`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(initial)]]),
      shareRows: new Map(),
      events: [],
      lockLog: [],
    };
    const db = makeCoordinatorDb(locks, state);
    const app = await makeServerApp(db);

    let releaseShare!: () => void;
    let shareLocked!: () => void;
    const shareEntered = new Promise<void>((r) => { shareLocked = r; });
    const shareHold = new Promise<void>((r) => { releaseShare = r; });

    // Independent tx 1: direct server share grant holds server-share-boundary advisory lock.
    const shareTx = db.transaction(async (tx) => {
      await createOrUpdateShare(tx, {
        id: 'sh-1',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetUserId: 'part-1',
        role: 'participant',
        createdBy: 'owner-1',
        now: Date.now(),
      });
      state.events.push('share_locked');
      shareLocked();
      await shareHold;
      state.events.push('share_commit');
    });
    await shareEntered;

    // Independent tx 2: owner daemon PUT scope='account' waits on server-share-boundary lock,
    // then sees committed direct share and downgrades to device without changing account defaults.
    const daemonReq = app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: makeConfig('daemon-attempt'), scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT }),
    });
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 15));
    expect(state.events).toEqual(['share_locked']);

    releaseShare();
    await shareTx;
    const res = await daemonReq;
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      savedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      accountUpdateFailed: true,
      downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
    });
    expect(JSON.parse(state.prefs.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(initial);
    expect(JSON.parse(state.prefs.get(`owner-1:${supervisorServerOverridePrefKey('srv-shared')}`)!)).toMatchObject({
      enabled: true,
      defaults: { model: 'daemon-attempt' },
    });
  });

  it('downgrades daemon account PUT to device when concurrent updateShare renewal commits first', async () => {
    const locks = new LockCoordinator();
    const initial = makeConfig('initial-account');
    const state: ShareState = {
      hasDirectShare: false,
      hasGroupWithNonOwner: false,
      prefs: new Map([[`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(initial)]]),
      shareRows: new Map([[
        'sh-exp',
        {
          id: 'sh-exp',
          server_id: 'srv-shared',
          target_user_id: 'part-1',
          role: 'participant',
          created_by: 'owner-1',
          created_at: 1,
          updated_at: 1,
          expires_at: 2,
          revoked_at: null,
          exec_granted: false,
        },
      ]]),
      events: [],
      lockLog: [],
    };
    const db = makeCoordinatorDb(locks, state);
    const app = await makeServerApp(db);

    const origTransaction = db.transaction.bind(db);
    let releaseRenew!: () => void;
    let renewLocked!: () => void;
    const renewEntered = new Promise<void>((r) => { renewLocked = r; });
    const renewHold = new Promise<void>((r) => { releaseRenew = r; });

    // Pause updateShare right before its transaction commits (while holding server-share-boundary lock).
    db.transaction = async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => origTransaction(async (tx) => {
      const result = await fn(tx);
      if (state.events.length === 0) {
        state.events.push('renew_locked');
        renewLocked();
        await renewHold;
        state.events.push('renew_commit');
      }
      return result;
    });

    const renewPromise = updateShare(db, {
      shareId: 'sh-exp',
      serverId: 'srv-shared',
      expiresAt: null,
      now: Date.now(),
    });
    await renewEntered;

    const daemonReq = app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: makeConfig('daemon-after-renew'), scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT }),
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(state.events).toEqual(['renew_locked']);

    releaseRenew();
    await renewPromise;
    const res = await daemonReq;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      savedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      accountUpdateFailed: true,
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
    });
    expect(JSON.parse(state.prefs.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(initial);
  });

  it('serializes machine-group epoch lock so group commit before daemon downgrades to device and daemon commit precedes later group commit', async () => {
    const locks = new LockCoordinator();
    const initial = makeConfig('initial-account');
    const state: ShareState = {
      hasDirectShare: false,
      hasGroupWithNonOwner: false,
      prefs: new Map([[`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(initial)]]),
      shareRows: new Map(),
      events: [],
      lockLog: [],
    };
    const db = makeCoordinatorDb(locks, state);
    const app = await makeServerApp(db);

    // Direction A: group/member tx acquires epoch FOR UPDATE first -> daemon blocks -> sees group -> downgrades to device.
    let releaseGroup!: () => void;
    let groupLocked!: () => void;
    const groupEntered = new Promise<void>((r) => { groupLocked = r; });
    const groupHold = new Promise<void>((r) => { releaseGroup = r; });

    const groupTx = db.transaction(async (tx) => {
      await acquireMachineGroupShareBoundaryLockTx(tx, 'update');
      await tx.execute('INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3)', ['srv-shared', 't-1', Date.now()]);
      state.events.push('group_locked');
      groupLocked();
      await groupHold;
      state.events.push('group_commit');
    });
    await groupEntered;

    const daemonReq = app.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: makeConfig('daemon-after-group'), scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT }),
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(state.events).toEqual(['group_locked']);

    releaseGroup();
    await groupTx;
    const resA = await daemonReq;
    expect(resA.status).toBe(200);
    expect(await resA.json()).toMatchObject({
      savedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      accountUpdateFailed: true,
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
    });
    expect(JSON.parse(state.prefs.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toEqual(initial);

    // Direction B: on an unshared host, daemon holds epoch FOR SHARE -> group tx blocks until daemon commits account write.
    const stateB: ShareState = {
      hasDirectShare: false,
      hasGroupWithNonOwner: false,
      prefs: new Map([[`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(initial)]]),
      shareRows: new Map(),
      events: [],
      lockLog: [],
    };
    const locksB = new LockCoordinator();
    const dbB = makeCoordinatorDb(locksB, stateB);
    const daemonOrder: string[] = [];
    const origTxB = dbB.transaction.bind(dbB);
    let daemonInside!: () => void;
    let releaseDaemon!: () => void;
    const daemonEntered = new Promise<void>((r) => { daemonInside = r; });
    const daemonHold = new Promise<void>((r) => { releaseDaemon = r; });

    dbB.transaction = async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => origTxB(async (tx) => {
      const result = await fn(tx);
      if (daemonOrder.length === 0) {
        daemonOrder.push('daemon_locked');
        daemonInside();
        await daemonHold;
        daemonOrder.push('daemon_commit');
      }
      return result;
    });

    const appB = await makeServerApp(dbB);
    const daemonReqB = appB.request('/api/server/srv-shared/supervision/user-defaults/daemon', {
      method: 'PUT',
      headers: { [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaults: makeConfig('daemon-first'), scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT }),
    });
    await daemonEntered;

    const groupTxB = origTxB(async (tx) => {
      await acquireMachineGroupShareBoundaryLockTx(tx, 'update');
      daemonOrder.push('group_acquired');
      await tx.execute('INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4)', ['t-1', 'member-2', 'member', Date.now()]);
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(daemonOrder).toEqual(['daemon_locked']);

    releaseDaemon();
    const resB = await daemonReqB;
    await groupTxB;
    expect(resB.status).toBe(200);
    expect(await resB.json()).toMatchObject({ savedScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT });
    expect(daemonOrder).toEqual(['daemon_locked', 'daemon_commit', 'group_acquired']);
    expect(stateB.hasGroupWithNonOwner).toBe(true);
    expect(JSON.parse(stateB.prefs.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!)).toMatchObject({
      model: 'daemon-first',
    });

    // Verify canonical lock acquisition order in daemon PUT: supervision-defaults -> epoch:share -> server-share-boundary.
    const advIdxOwner = stateB.lockLog.findIndex((e) => e.includes('supervision-defaults'));
    const epochIdx = stateB.lockLog.findIndex((e) => e === 'epoch:share');
    const advIdxServer = stateB.lockLog.findIndex((e) => e.includes('server-share-boundary'));
    expect(advIdxOwner).toBeGreaterThanOrEqual(0);
    expect(epochIdx).toBeGreaterThan(advIdxOwner);
    expect(advIdxServer).toBeGreaterThan(epochIdx);
  });

  it('acquires epoch FOR UPDATE before row reads/writes in all team join/add-member routes', async () => {
    const { teamRoutes } = await import('../src/routes/team.js');
    const callRoutes = [
      { path: '/api/team/join/tok-1', body: {} },
      { path: '/api/team/team-1/join', body: { token: 'tok-1' } },
      { path: '/api/team/team-1/member', body: { user: 'member2', role: 'member' } },
    ];
    for (const tc of callRoutes) {
      const locks = new LockCoordinator();
      const state: ShareState = {
        hasDirectShare: false,
        hasGroupWithNonOwner: false,
        prefs: new Map(),
        shareRows: new Map(),
        events: [],
        lockLog: [],
      };
      const db = makeCoordinatorDb(locks, state);
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.env = { DB: db, JWT_SIGNING_KEY: 'secret-key-at-least-32-chars-long!' } as never;
        await next();
      });
      app.route('/api/team', teamRoutes);
      const res = await app.request(tc.path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tc.body),
      });
      expect([200, 201], tc.path).toContain(res.status);
      expect(state.lockLog[0], tc.path).toBe('epoch:exclusive');
      expect(state.hasGroupWithNonOwner, tc.path).toBe(true);
    }
  });

  it('acquires server-share-boundary lock in POST /api/server/:serverId/shares and epoch FOR UPDATE in POST /api/machines/desk-binding', async () => {
    const { tabSharingRoutes } = await import('../src/routes/tab-sharing.js');
    const { machinesRoutes } = await import('../src/routes/machines.js');

    const shareState: ShareState = {
      hasDirectShare: false,
      hasGroupWithNonOwner: false,
      prefs: new Map(),
      shareRows: new Map(),
      events: [],
      lockLog: [],
    };
    const shareDb = makeCoordinatorDb(new LockCoordinator(), shareState);
    const shareApp = new Hono();
    shareApp.use('*', async (c, next) => {
      c.env = { DB: shareDb, JWT_SIGNING_KEY: 'secret-key-at-least-32-chars-long!' } as never;
      await next();
    });
    shareApp.route('/api', tabSharingRoutes);
    const shareRes = await shareApp.request('/api/server/srv-shared/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUserId: 'member-2',
        target: { kind: 'server', serverId: 'srv-shared' },
        role: 'participant',
      }),
    });
    expect(shareRes.status).toBe(201);
    expect(shareState.lockLog[0]).toBe(`adv:${JSON.stringify(['server-share-boundary', 'srv-shared'])}`);
    expect(shareState.hasDirectShare).toBe(true);

    const groupState: ShareState = {
      hasDirectShare: false,
      hasGroupWithNonOwner: false,
      prefs: new Map(),
      shareRows: new Map(),
      events: [],
      lockLog: [],
    };
    const groupDb = makeCoordinatorDb(new LockCoordinator(), groupState);
    const groupApp = new Hono();
    groupApp.use('*', async (c, next) => {
      c.env = { DB: groupDb, JWT_SIGNING_KEY: 'secret-key-at-least-32-chars-long!' } as never;
      await next();
    });
    groupApp.route('/api/machines', machinesRoutes);
    const groupRes = await groupApp.request('/api/machines/desk-binding?serverId=srv-shared', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ teamId: 'team-1', member: true }),
    });
    expect(groupRes.status).toBe(200);
    expect(groupState.lockLog[0]).toBe('epoch:exclusive');
    expect(groupState.hasGroupWithNonOwner).toBe(true);
  });
});
