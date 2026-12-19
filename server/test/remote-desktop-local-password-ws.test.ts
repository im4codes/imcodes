import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { WsBridge } from '../src/ws/bridge.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { REMOTE_DESKTOP_ACCESS_MODE } from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR,
  REMOTE_DESKTOP_LOCAL_PASSWORD_MSG,
  REMOTE_DESKTOP_NODE_CONTEXT_MSG,
  REMOTE_DESKTOP_PASSWORD_POLICY,
} from '../../shared/remote-desktop-access.js';
import {
  LocalPasswordMutationError,
  type UnattendedPasswordKdf,
} from '../src/services/remote-desktop-unattended-password.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';

class MockWs extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  send(payload: string) {
    this.sent.push(payload);
  }
  close() {}
}

function makeBridgeWithControlledDaemon(input: {
  serverId: string;
  hostId: string;
  ownerUserId?: string;
  nodeRole?: string;
  generation?: number;
  authenticated?: boolean;
}) {
  const bridge = WsBridge.get(input.serverId);
  const ws = new MockWs();
  const state = {
    endpointHostId: input.hostId as string | null,
    endpointRole: 'controlled' as string,
    passwordRow: null as {
      verifier_version: string;
      verifier: string;
      salt: string;
      pepper_version: string;
      generation: number;
      changed_at: number;
      disabled_at: number | null;
      expires_at: number | null;
      use_policy: string;
      claimed_browser_key_hash: string | null;
      claimed_actor_user_id: string | null;
      claimed_at: number | null;
      flash_recover_until: number | null;
      password_source: string;
    } | null,
    audits: [] as Array<{ eventType: string; source: string; metadata: string }>,
    consentDispatched: [] as Record<string, unknown>[],
    consentApprovalId: null as string | null,
  };

  const mockDb = {
    async queryOne<T>(sql: string, params?: unknown[]): Promise<T | null> {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalized.includes('from remote_desktop_host_endpoints')) {
        if (params?.[0] !== input.serverId || !state.endpointHostId) return null;
        return {
          server_id: input.serverId,
          host_id: state.endpointHostId,
          endpoint_role: state.endpointRole,
        } as T;
      }
      if (normalized.includes('from remote_desktop_hosts')) {
        return {
          id: input.hostId,
          owner_user_id: input.ownerUserId ?? 'owner-1',
          merge_state: 'resolved',
        } as T;
      }
      if (normalized.includes('from remote_desktop_unattended_passwords')) {
        return state.passwordRow as T | null;
      }
      if (normalized.includes('from users where id')) {
        return {
          display_name: 'Alice Chen (Laptop)',
          username: 'alice',
        } as T;
      }
      if (normalized.includes('from _migrations')) {
        return { ee_count: 0, min_ee: null, max_ee: 0 } as T;
      }
      if (normalized.includes('clock_timestamp')) {
        return { now: Date.now(), now_ms: Date.now() } as T;
      }
      if (normalized.includes('from remote_desktop_attended_consents')) {
        return {
          approval_id: state.consentApprovalId ?? '00000000-0000-4000-8000-000000000001',
          host_id: input.hostId,
          actor_source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
          actor_audit_id: 'direct_' + 'a'.repeat(64),
          browser_key_hash: '0'.repeat(64),
          execution_server_id: input.serverId,
          endpoint_generation: 9,
          daemon_generation: 9,
          access_mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
          requester_label: 'Alice Chen (Laptop)',
          state: state.consentDispatched.length > 0 ? 'denied' : 'pending',
          node_decision: 'denied',
          node_cancel_reason: null,
          cancel_reason: null,
          cancel_trigger: null,
          created_at: 1_800_000_000_000,
          deadline_at: 1_800_000_030_000,
          resolved_at: 1_800_000_000_001,
          consumed_at: null,
          consumed_session_id: null,
        } as T;
      }
      return null;
    },
    async query<T>(): Promise<T[]> {
      return [] as T[];
    },
    async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('insert into remote_desktop_unattended_passwords')) {
        state.passwordRow = {
          verifier_version: String(params?.[1]),
          verifier: String(params?.[2]),
          salt: String(params?.[3]),
          pepper_version: String(params?.[4]),
          generation: Number(params?.[5]),
          changed_at: Number(params?.[6]),
          disabled_at: null,
          expires_at: (params?.[7] as number | null) ?? null,
          use_policy: String(params?.[8]),
          claimed_browser_key_hash: null,
          claimed_actor_user_id: null,
          claimed_at: null,
          flash_recover_until: null,
          password_source: 'local_machine',
        };
        return { changes: 1 };
      }
      if (normalized.startsWith('update remote_desktop_unattended_passwords')) {
        if (!state.passwordRow) return { changes: 0 };
        state.passwordRow = {
          ...state.passwordRow,
          generation: Number(params?.[1]),
          disabled_at: Number(params?.[2]),
          expires_at: null,
          use_policy: 'reusable',
          claimed_browser_key_hash: null,
          claimed_actor_user_id: null,
          claimed_at: null,
          flash_recover_until: null,
          password_source: 'local_machine',
        };
        return { changes: 1 };
      }
      if (normalized.startsWith('insert into remote_desktop_guest_audit')) {
        state.audits.push({
          eventType: String(params?.[3]),
          source: String(params?.[5]),
          metadata: String(params?.[6]),
        });
        return { changes: 1 };
      }
      if (normalized.startsWith('insert into remote_desktop_attended_consents')) {
        state.consentApprovalId = String(params?.[0]);
        state.consentDispatched.push({ requesterLabel: params?.[7] });
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      return fn(this as unknown as Database);
    },
  } as unknown as Database;

  const internals = bridge as unknown as {
    db: Database | null;
    pushEnv: Env | null;
    daemonWs: MockWs;
    authenticated: boolean;
    daemonGeneration: number;
    controlledNodeHeartbeatAckedGeneration: number;
    daemonNodeRole: string;
    remoteDesktopAuthorityReadyGeneration: number | null;
    localPasswordKdf?: UnattendedPasswordKdf;
    controlledNodeCapabilities: Set<string>;
    remoteDesktopNodeContextCache: { generation: number; hostId: string; checkedAt: number } | null;
    sendRemoteDesktopNodeContext(db: Database, socket: MockWs, gen: number): Promise<void>;
    handleRemoteDesktopLocalPasswordMessage(
      msg: Record<string, unknown>,
      socket: MockWs,
      gen: number,
    ): Promise<void>;
    requestRemoteDesktopAttendedConsent(input: {
      actor: Record<string, unknown>;
      sessionId: string;
      routeGeneration: number;
      daemonGeneration: number;
      mode: string;
    }): Promise<string>;
  };

  internals.db = mockDb;
  internals.pushEnv = {
    JWT_SIGNING_KEY: 'ws-bridge-local-password-test-jwt-secret-32b',
    BOT_ENCRYPTION_KEY: 'ws-bridge-local-password-test-bot-secret-32b',
  } as unknown as Env;
  internals.daemonWs = ws;
  internals.authenticated = input.authenticated ?? true;
  internals.daemonGeneration = input.generation ?? 4;
  internals.controlledNodeHeartbeatAckedGeneration = input.generation ?? 4;
  internals.daemonNodeRole = input.nodeRole ?? NODE_ROLE.CONTROLLED;
  internals.remoteDesktopAuthorityReadyGeneration = input.generation ?? 4;
  internals.controlledNodeCapabilities = new Set([REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY]);
  internals.remoteDesktopNodeContextCache = null;

  return { bridge, internals, ws, mockDb, state };
}

afterEach(() => {
  __setLoadedEnterpriseServerPluginForTests(null);
  vi.restoreAllMocks();
});

describe('WsBridge local password sync and attended consent requester label', () => {
  it('pushes initial local_password.state on node_context.current and handles set/query/clear without storing plaintext', async () => {
    const serverId = `srv-lp-${Date.now()}-1`;
    const hostId = 'host-00000000-0000-4000-8000-000000000101';
    const { internals, ws, mockDb, state } = makeBridgeWithControlledDaemon({ serverId, hostId, generation: 5 });

    await internals.sendRemoteDesktopNodeContext(mockDb, ws, 5);
    await new Promise((r) => setTimeout(r, 15));
    const initialFrames = ws.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(initialFrames.some((f) => f.type === REMOTE_DESKTOP_NODE_CONTEXT_MSG.CURRENT && f.hostId === hostId)).toBe(true);
    expect(initialFrames.some((f) => f.type === REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE && f.enabled === false && f.ok === true)).toBe(true);

    // SET 1h password
    ws.sent.length = 0;
    const rawSecret = 'LocalSecretPassword-2026!';
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-set-1h',
      hostId,
      daemonGeneration: 5,
      password: rawSecret,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONE_HOUR,
    }, ws, 5);

    expect(ws.sent).toHaveLength(1);
    const setReply = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
    expect(setReply).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      requestId: 'req-set-1h',
      ok: true,
      hostId,
      daemonGeneration: 5,
      enabled: true,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONE_HOUR,
      generation: 1,
      claimed: false,
    });
    expect(typeof setReply.expiresAt).toBe('number');
    expect(JSON.stringify(state.passwordRow)).not.toContain(rawSecret);
    expect(state.passwordRow?.password_source).toBe('local_machine');
    expect(state.passwordRow?.use_policy).toBe('reusable');

    // QUERY reflects enabled state
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
      daemonGeneration: 5,
    }, ws, 5);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      ok: true,
      enabled: true,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONE_HOUR,
      generation: 1,
    });

    // CLEAR disables password cleanly and bumps generation
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.CLEAR,
      requestId: 'req-clear-1',
      hostId,
      daemonGeneration: 5,
    }, ws, 5);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      requestId: 'req-clear-1',
      ok: true,
      enabled: false,
      generation: 2,
    });
    expect(state.passwordRow?.disabled_at).toEqual(expect.any(Number));
  });

  it('rejects spoofed hostId, stale daemonGeneration, non-controlled nodes, and enterprise-blocked hosts', async () => {
    const serverId = `srv-lp-${Date.now()}-2`;
    const hostId = 'host-00000000-0000-4000-8000-000000000102';
    const { internals, ws, state } = makeBridgeWithControlledDaemon({ serverId, hostId, generation: 8 });

    // Spoofed hostId rejected
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-spoof',
      hostId: 'host-00000000-0000-4000-8000-999999999999',
      daemonGeneration: 8,
      password: 'ValidLocalPassword-123',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONCE,
    }, ws, 8);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.HOST_MISMATCH,
    });
    expect(state.passwordRow).toBeNull();

    // Stale generation rejected
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-stale',
      hostId,
      daemonGeneration: 7,
      password: 'ValidLocalPassword-123',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONCE,
    }, ws, 8);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.STALE_GENERATION,
    });
    expect(state.passwordRow).toBeNull();

    // Enterprise plugin barrier rejects set cleanly
    __setLoadedEnterpriseServerPluginForTests({
      name: 'enterprise-test',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes: () => {},
      authorizeServerShareInTx: async () => ({
        allowed: false,
        status: 403,
        error: 'enterprise_external_share_forbidden',
      }),
    });
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-ee-deny',
      hostId,
      daemonGeneration: 8,
      password: 'ValidLocalPassword-123',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
    }, ws, 8);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      ok: false,
      error: 'enterprise_external_share_forbidden',
      enabled: false,
    });
    expect(state.passwordRow).toBeNull();

    // Non-controlled role is completely ignored
    __setLoadedEnterpriseServerPluginForTests(null);
    internals.daemonNodeRole = NODE_ROLE.FULL;
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-full-ignored',
      hostId,
      daemonGeneration: 8,
      password: 'ValidLocalPassword-123',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
    }, ws, 8);
    expect(ws.sent).toHaveLength(0);
    expect(state.passwordRow).toBeNull();
  });

  it('resolves authenticated requester display label on remote_desktop.consent.request', async () => {
    const serverId = `srv-local-pw-consent-${Date.now()}`;
    const hostId = 'host-00000000-0000-4000-8000-000000000103';
    const { internals, ws, mockDb } = makeBridgeWithControlledDaemon({ serverId, hostId, generation: 9 });
    await internals.sendRemoteDesktopNodeContext(mockDb, ws, 9);
    await new Promise((r) => setTimeout(r, 10));
    ws.sent.length = 0;

    const outcome = await internals.requestRemoteDesktopAttendedConsent({
      actor: {
        source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
        auditId: 'direct_' + 'a'.repeat(64),
        hostId,
        endpointGeneration: 9,
        modeCeiling: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        authorityGeneration: 1,
        expiryRevision: 0,
        expiresAt: 0,
        linkId: null,
        browserKeyThumbprint: Buffer.alloc(32, 3).toString('base64url'),
        actorUserId: 'user-requester-1',
      },
      sessionId: 'session-direct-00000001',
      routeGeneration: 9,
      daemonGeneration: 9,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    });
    expect(outcome).toBe('denied');
    expect(ws.sent).toHaveLength(1);
    const consentReq = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
    expect(consentReq.requesterLabel).toBe('Alice Chen (Laptop)');
  });

  it('blocks all local_password.state responses (QUERY, SET, malformed requestId, and push) until heartbeat_ack', async () => {
    const serverId = `srv-lp-preack-${Date.now()}`;
    const hostId = 'host-00000000-0000-4000-8000-000000000199';
    const { internals, ws, mockDb, state } = makeBridgeWithControlledDaemon({ serverId, hostId, generation: 7 });
    internals.controlledNodeHeartbeatAckedGeneration = 0;

    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
      requestId: 'req-preack-query',
      daemonGeneration: 7,
    }, ws, 7);
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-preack-invalid',
      hostId: 'not-valid',
      daemonGeneration: 7,
    }, ws, 7);
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-preack-set',
      hostId,
      daemonGeneration: 7,
      password: 'ValidLocalPassword-123',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
    }, ws, 7);
    await (internals as unknown as {
      pushRemoteDesktopLocalPasswordState(d: Database, s: MockWs, g: number, h: string): Promise<void>;
    }).pushRemoteDesktopLocalPasswordState(mockDb, ws, 7, hostId);
    expect(ws.sent).toHaveLength(0);
    expect(state.passwordRow).toBeNull();

    // Once heartbeat_ack is recorded for generation 7, both QUERY and invalid-request replies work normally.
    internals.controlledNodeHeartbeatAckedGeneration = 7;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
      requestId: 'req-postack-query',
      daemonGeneration: 7,
    }, ws, 7);
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-postack-invalid',
      hostId: 'not-valid',
      daemonGeneration: 7,
    }, ws, 7);
    const frames = ws.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE, requestId: 'req-postack-query', ok: true, enabled: false });
    expect(frames[1]).toMatchObject({ type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE, requestId: 'req-postack-invalid', ok: false, error: 'invalid_request' });
  });

  it('prevents a delayed-KDF request on a superseded generation from overwriting newer state', async () => {
    const serverId = `srv-lp-${Date.now()}-race`;
    const hostId = 'host-00000000-0000-4000-8000-000000000104';
    const { internals, ws: ws5, state } = makeBridgeWithControlledDaemon({ serverId, hostId, generation: 5 });

    let kdfStarted!: () => void;
    const kdfStartedPromise = new Promise<void>((resolve) => {
      kdfStarted = resolve;
    });
    let releaseSlowKdf!: () => void;
    const slowKdfGate = new Promise<void>((resolve) => {
      releaseSlowKdf = resolve;
    });

    internals.localPasswordKdf = {
      async hash(): Promise<string> {
        kdfStarted();
        await slowKdfGate;
        return `${'a'.repeat(64)}:${'b'.repeat(128)}`;
      },
      async verify(): Promise<boolean> {
        return true;
      },
    };

    const oldRequest = internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-old-gen5',
      hostId,
      daemonGeneration: 5,
      password: 'OldGenerationPassword-2026!',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONCE,
    }, ws5, 5);

    await kdfStartedPromise;

    // Supersede generation 5 with generation 6 while generation 5's KDF is in flight
    const ws6 = new MockWs();
    internals.daemonWs = ws6;
    internals.daemonGeneration = 6;
    internals.controlledNodeHeartbeatAckedGeneration = 6;
    internals.authenticated = true;
    internals.localPasswordKdf = {
      async hash(): Promise<string> {
        return `${'c'.repeat(64)}:${'d'.repeat(128)}`;
      },
      async verify(): Promise<boolean> {
        return true;
      },
    };

    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-new-gen6',
      hostId,
      daemonGeneration: 6,
      password: 'NewGenerationPassword-2026!',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
    }, ws6, 6);

    expect(ws6.sent).toHaveLength(1);
    expect(JSON.parse(ws6.sent[0]!)).toMatchObject({
      ok: true,
      daemonGeneration: 6,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      generation: 1,
    });
    const newerVerifier = state.passwordRow?.verifier;

    // Unblock generation 5's stale KDF: it MUST abort without mutating state or emitting on ws5/ws6
    releaseSlowKdf();
    await oldRequest;

    expect(ws5.sent).toHaveLength(0);
    expect(ws6.sent).toHaveLength(1);
    expect(state.passwordRow?.generation).toBe(1);
    expect(state.passwordRow?.use_policy).toBe('reusable');
    expect(state.passwordRow?.verifier).toBe(newerVerifier);
  });

  it('rejects endpoints whose role switched away from controlled and aborts stale QUERY before sending', async () => {
    const serverId = `srv-lp-${Date.now()}-rebind`;
    const hostId = 'host-00000000-0000-4000-8000-000000000105';
    const { internals, ws, mockDb, state } = makeBridgeWithControlledDaemon({ serverId, hostId, generation: 11 });

    // Endpoint changed to full before/during mutation -> HOST_MISMATCH
    state.endpointRole = 'full';
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-role-full',
      hostId,
      daemonGeneration: 11,
      password: 'ValidLocalPassword-123',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONE_DAY,
    }, ws, 11);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.HOST_MISMATCH,
    });
    expect(state.passwordRow).toBeNull();

    // Restore controlled role, then supersede generation mid-QUERY so no stale state leaks
    state.endpointRole = 'controlled';
    ws.sent.length = 0;
    const origQueryOne = mockDb.queryOne.bind(mockDb);
    let queryCount = 0;
    mockDb.queryOne = async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
      if (sql.toLowerCase().includes('from remote_desktop_unattended_passwords')) {
        queryCount += 1;
        internals.daemonGeneration = 12;
      }
      return origQueryOne<T>(sql, params);
    };
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
      daemonGeneration: 11,
    }, ws, 11);
    expect(queryCount).toBe(1);
    expect(ws.sent).toHaveLength(0);
    expect(LocalPasswordMutationError).toBeDefined();
  });

  it('rejects createIfUnconfigured auto-init when a disabled or concurrent web record already exists', async () => {
    const serverId = `srv-lp-${Date.now()}-cond`;
    const hostId = 'host-00000000-0000-4000-8000-000000000106';
    const { internals, ws, mockDb, state } = makeBridgeWithControlledDaemon({ serverId, hostId, generation: 15 });

    // 1. User cleared/disabled password earlier (generation=1, disabled_at != null):
    // QUERY reports generation=1 and createIfUnconfigured=true returns already_configured without overwriting DB.
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-init-user',
      hostId,
      daemonGeneration: 15,
      password: 'UserInitialPass12',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.ONCE,
    }, ws, 15);
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.CLEAR,
      requestId: 'req-clear-user',
      hostId,
      daemonGeneration: 15,
    }, ws, 15);
    expect(state.passwordRow?.generation).toBe(2);
    expect(state.passwordRow?.disabled_at).toEqual(expect.any(Number));

    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
      daemonGeneration: 15,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      ok: true,
      enabled: false,
      generation: 2,
    });

    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-auto-blocked-disabled',
      hostId,
      daemonGeneration: 15,
      password: 'AutoDefaultPass12',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      createIfUnconfigured: true,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      requestId: 'req-auto-blocked-disabled',
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.ALREADY_CONFIGURED,
      enabled: false,
      generation: 2,
    });
    expect(state.passwordRow?.generation).toBe(2);
    expect(state.passwordRow?.disabled_at).toEqual(expect.any(Number));

    // 2. Race: Web sets a password between daemon QUERY (unconfigured) and createIfUnconfigured SET -> Web password survives.
    state.passwordRow = null;
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
      daemonGeneration: 15,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ ok: true, enabled: false, generation: 0 });

    // Web sets password before auto-SET arrives
    const webVerifier = 'web-concurrent-verifier-hash';
    state.passwordRow = {
      verifier_version: 'v1',
      verifier: webVerifier,
      salt: 'web-salt',
      pepper_version: 'p1',
      generation: 1,
      changed_at: Date.now(),
      disabled_at: null,
      expires_at: Date.now() + 3_600_000,
      use_policy: 'reusable',
      claimed_browser_key_hash: null,
      claimed_actor_user_id: null,
      claimed_at: null,
      flash_recover_until: null,
      password_source: 'web',
    };

    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-auto-race-web',
      hostId,
      daemonGeneration: 15,
      password: 'AutoRacePass1234',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      createIfUnconfigured: true,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      requestId: 'req-auto-race-web',
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.ALREADY_CONFIGURED,
      enabled: true,
      policy: '1h',
      generation: 1,
    });
    expect(state.passwordRow?.generation).toBe(1);
    expect(state.passwordRow?.verifier).toBe(webVerifier);

    // 3. Paired verifier confirmation: Edge's own committed permanent auto-init succeeds idempotently
    //    on createIfUnconfigured retry without bumping generation, whereas Web's permanent password fails!
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-web-perm-conflict',
      hostId,
      daemonGeneration: 15,
      password: 'EdgeLostReplyPass12',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      createIfUnconfigured: true,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      requestId: 'req-web-perm-conflict',
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.ALREADY_CONFIGURED,
      enabled: true,
      generation: 1,
    });

    // Now simulate Edge itself having committed `generation: 1, permanent, password_source: 'local_machine'`
    // whose reply was lost -> reconnect re-sends SET { createIfUnconfigured: true } with same password -> ok: true!
    state.passwordRow = null;
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-edge-initial',
      hostId,
      daemonGeneration: 15,
      password: 'EdgeOwnAutoPass12',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      createIfUnconfigured: true,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ ok: true, enabled: true, generation: 1 });
    const edgeVerifier = state.passwordRow?.verifier;

    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-edge-retry-confirm',
      hostId,
      daemonGeneration: 15,
      password: 'EdgeOwnAutoPass12',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      createIfUnconfigured: true,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      requestId: 'req-edge-retry-confirm',
      ok: true,
      enabled: true,
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      generation: 1,
    });
    expect(state.passwordRow?.generation).toBe(1);
    expect(state.passwordRow?.verifier).toBe(edgeVerifier);

    // Wrong candidate against Edge-owned permanent row still returns ALREADY_CONFIGURED.
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.SET,
      requestId: 'req-edge-wrong-candidate',
      hostId,
      daemonGeneration: 15,
      password: 'DifferentCandidate9',
      policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
      createIfUnconfigured: true,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.ALREADY_CONFIGURED,
      generation: 1,
    });

    // 4. Transient DB error during QUERY emits STATE ok=false unavailable instead of swallowing silently.
    const origQueryOne = mockDb.queryOne.bind(mockDb);
    mockDb.queryOne = async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
      if (sql.toLowerCase().includes('from remote_desktop_unattended_passwords')) {
        throw new Error('transient_pg_error');
      }
      return origQueryOne<T>(sql, params);
    };
    ws.sent.length = 0;
    await internals.handleRemoteDesktopLocalPasswordMessage({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
      daemonGeneration: 15,
    }, ws, 15);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
      ok: false,
      error: REMOTE_DESKTOP_LOCAL_PASSWORD_ERROR.UNAVAILABLE,
      hostId,
      daemonGeneration: 15,
      enabled: false,
    });
  });

  it('pushes updated local_password.state to live controlled WsBridge after web rotation and disable', async () => {
    const serverId = `srv-lp-${Date.now()}-push`;
    const hostId = 'host-00000000-0000-4000-8000-000000000107';
    const { bridge, internals, ws, mockDb, state } = makeBridgeWithControlledDaemon({
      serverId,
      hostId,
      generation: 19,
    });
    const bridgeInternals = internals as unknown as {
      authenticated: boolean;
      daemonWs: MockWs | null;
    };
    const origQuery = mockDb.query.bind(mockDb);
    mockDb.query = async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
      if (sql.toLowerCase().includes('from remote_desktop_host_endpoints')) {
        return [{ server_id: serverId }] as T[];
      }
      return origQuery<T>(sql, params);
    };

    try {
      // Simulate Web rotating password to generation 2
      state.passwordRow = {
        verifier_version: 'v1',
        verifier: 'web-rotated-verifier',
        salt: 'salt2',
        pepper_version: 'p1',
        generation: 2,
        changed_at: Date.now(),
        disabled_at: null,
        expires_at: null,
        use_policy: 'reusable',
        claimed_browser_key_hash: null,
        claimed_actor_user_id: null,
        claimed_at: null,
        flash_recover_until: null,
        password_source: 'web',
      };
      ws.sent.length = 0;
      await WsBridge.notifyRemoteDesktopLocalPasswordStateChanged(mockDb, hostId);
      expect(ws.sent).toHaveLength(1);
      expect(JSON.parse(ws.sent[0]!)).toMatchObject({
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
        ok: true,
        hostId,
        daemonGeneration: 19,
        enabled: true,
        policy: REMOTE_DESKTOP_PASSWORD_POLICY.PERMANENT,
        generation: 2,
      });

      // Simulate Web disabling password at generation 3
      state.passwordRow = {
        ...state.passwordRow,
        generation: 3,
        disabled_at: Date.now(),
      };
      ws.sent.length = 0;
      await WsBridge.notifyRemoteDesktopLocalPasswordStateChanged(mockDb, hostId);
      expect(ws.sent).toHaveLength(1);
      expect(JSON.parse(ws.sent[0]!)).toMatchObject({
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
        ok: true,
        hostId,
        daemonGeneration: 19,
        enabled: false,
        generation: 3,
      });
      // Passive push must omit requestId while correlated QUERY echoes requestId and legacy QUERY omits it.
      expect(JSON.parse(ws.sent[0]!).requestId).toBeUndefined();

      ws.sent.length = 0;
      await internals.handleRemoteDesktopLocalPasswordMessage({
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
        daemonGeneration: 19,
        requestId: 'lpq-correlated-1',
      }, ws, 19);
      expect(JSON.parse(ws.sent[0]!)).toMatchObject({
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
        requestId: 'lpq-correlated-1',
        ok: true,
        hostId,
        daemonGeneration: 19,
        enabled: false,
        generation: 3,
      });

      ws.sent.length = 0;
      await internals.handleRemoteDesktopLocalPasswordMessage({
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.QUERY,
        daemonGeneration: 19,
      }, ws, 19);
      const legacyResp = JSON.parse(ws.sent[0]!);
      expect(legacyResp.requestId).toBeUndefined();
      expect(legacyResp).toMatchObject({
        type: REMOTE_DESKTOP_LOCAL_PASSWORD_MSG.STATE,
        ok: true,
        hostId,
        daemonGeneration: 19,
        enabled: false,
        generation: 3,
      });
    } finally {
      bridgeInternals.authenticated = false;
      bridgeInternals.daemonWs = null;
      void bridge;
    }
  });
});
