import { TASK_PAIR_DECISION_MSG } from '../../shared/task-pair-decision.js';
import { EventEmitter } from 'node:events';
import { ASK_ANSWER_COMMAND, ASK_CANCEL_COMMAND } from '../../shared/ask-answer.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WsBridge,
  __setShareBridgeClockForTests,
} from '../src/ws/bridge.js';
import { sha256Hex } from '../src/security/crypto.js';
import {
  SHARE_REASONS,
  SHARE_SCOPED_COMMAND_POLICY,
  SHARE_WS_COMMAND_POLICY_INVENTORY,
  evaluateShareCommand,
  filterShareDaemonMessage,
  shareTargetKey,
  type EffectiveCoverage,
  type ShareTarget,
} from '../src/ws/share-policy.js';
import { TRANSPORT_MSG } from '../../shared/transport-events.js';
import { TRANSPORT_SESSION_AGENT_TYPES } from '../../shared/agent-types.js';
import { FS_TRANSPORT_MSG } from '../../shared/fs-transport-messages.js';
import { P2P_WORKFLOW_MSG } from '../../shared/p2p-workflow-messages.js';
import { P2P_CONFIG_MSG } from '../../shared/p2p-config-events.js';
import { getShareScopedCommandPolicy } from '../../shared/tab-sharing.js';
import { REPO_MSG } from '../../shared/repo-types.js';
import { FS_SESSION_ROOT_PATH } from '../../src/shared/transport/fs.js';
import { resetSharedCommandRateLimitsForTests } from '../src/share/share-rate-limit.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import { TASK_PAIR_TIMELINE_EVENT } from '../../shared/task-pair.js';
import {
  DIRECT_FILE_TRANSFER_DIRECTION,
  DIRECT_FILE_TRANSFER_MSG,
  DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
} from '../../shared/direct-file-transfer.js';
import { MSG_COMMAND_ACK } from '../../shared/ack-protocol.js';
import { TRANSPORT_QUEUE_COMMANDS } from '../../shared/transport-queue-types.js';
import { OPENSPEC_AUTO_DELIVER_MSG } from '../../shared/openspec-auto-deliver-constants.js';
import { CC_PRESET_MSG } from '../../shared/cc-presets.js';
import { SUPERVISION_TASK_CONSOLE_MSG } from '../../shared/supervision-task-console.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { SESSION_GROUP_CLONE_CAPABILITY_V1, SESSION_GROUP_CLONE_MSG } from '../../shared/session-group-clone.js';
import { SESSION_INCOGNITO_CAPABILITY } from '../../shared/session-incognito-types.js';
import { encodeSessionIdentityDirectHandle } from '../../shared/session-identity.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import { TURN_AUTHORITY_REVOKE_CAPABILITY_V1 } from '../../shared/shared-machine-authority.js';

function emitTurnAuthorityHello(daemon: MockWs, serverId: string, sentAt = Date.now(), extraCaps: string[] = []): void {
  daemon.emit('message', JSON.stringify({
    type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
    daemonId: serverId,
    helloEpoch: 1,
    sentAt,
    capabilities: [TURN_AUTHORITY_REVOKE_CAPABILITY_V1, ...extraCaps],
  }));
}

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;
  closeCode: number | undefined;
  closeReason: string | undefined;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      callback?.(err);
      if (!callback) throw err;
      return;
    }
    this.sent.push(data);
    callback?.();
  }

  close(code?: number, reason?: string) {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit('close');
  }

  get sentJson(): Record<string, unknown>[] {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .flatMap((item) => {
        try {
          return [JSON.parse(item) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
  }
}

type AuditInsert = {
  actorUserId: string | null;
  effectiveActorRole: string;
  targetKind: string;
  targetRef: string;
  actionType: string;
  decision: string;
  reason: string | null;
  actionId: string | null;
  idempotencyKey: string;
};

function makeDb(
  runtimeType: 'process' | 'transport' | null = null,
  auditRows: AuditInsert[] = [],
  options: {
    subSessions?: Array<{ id: string; parent_session: string | null }>;
    ownerUserId?: string;
  } = {},
) {
  const discussionComments = new Map<string, Record<string, unknown>>();
  const db = {
    queryOne: async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO sub_sessions') && sql.includes('RETURNING')) {
        return {
          id: params?.[0],
          server_id: params?.[1],
          transport_config: typeof params?.[19] === 'string' ? JSON.parse(params[19] as string) : {},
          updated_at: Number(params?.[14] ?? 1000),
        };
      }
      if (sql.includes('SELECT token_hash')) return { token_hash: sha256Hex('t'), owner_status: 'active', ...(options.ownerUserId ? { user_id: options.ownerUserId } : {}) };
      if (sql.includes('runtime_type')) return { runtime_type: runtimeType };
      if (sql.includes('SELECT 1 FROM sessions')) return { exists: 1 };
      if (sql.includes('SELECT 1 FROM sub_sessions')) return { exists: 1 };
      if (sql.includes('SELECT project_name FROM sessions')) return { project_name: 'proj' };
      if (sql.includes('FROM sub_sessions ss') && sql.includes('JOIN sessions')) {
        const id = String(params?.[1] ?? '');
        const row = (options.subSessions ?? []).find((candidate) => candidate.id === id);
        return row ? { project_name: 'proj', parent_session: row.parent_session } : null;
      }
      if (sql.includes('FROM users')) return { id: 'shared-user', display_name: 'Shared User', username: 'shared-user' };
      if (sql.includes('SELECT * FROM discussion_comments')) return discussionComments.get(String(params?.[0] ?? '')) ?? null;
      return null;
    },
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO sub_sessions') && sql.includes('RETURNING') && params) {
        return Array.from({ length: Math.floor(params.length / 21) }, (_, idx) => {
          const offset = idx * 21;
          return {
            id: params[offset],
            transport_config: typeof params[offset + 19] === 'string' ? JSON.parse(params[offset + 19] as string) : {},
            updated_at: Number(params[offset + 14] ?? 1000),
          };
        });
      }
      if (sql.includes('FROM sub_sessions')) {
        const serverIdParam = params?.[0];
        const parentSessionParam = params?.[1];
        return (options.subSessions ?? [])
          .filter((row) => (
            typeof serverIdParam !== 'string'
            || typeof parentSessionParam !== 'string'
            || row.parent_session === parentSessionParam
          ));
      }
      return [];
    },
    execute: async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO discussion_comments') && params) {
        discussionComments.set(String(params[0]), {
          id: params[0],
          server_id: params[1],
          thread_id: params[2],
          scope_kind: params[3],
          scope_server_id: params[4],
          scope_session_name: params[5],
          scope_sub_session_id: params[6],
          created_by_user_id: params[7],
          actor_envelope: params[8],
          authorization_snapshot: params[9],
          primary_share_id: params[10],
          covering_share_ids: params[11],
          visible_after_ms: params[12],
          history_cutoff_at_ms: params[13],
          body: params[14],
          created_at: params[15],
        });
      }
      if (sql.includes('INSERT INTO share_audit_events') && params) {
        auditRows.push({
          actorUserId: typeof params[3] === 'string' ? params[3] : null,
          effectiveActorRole: String(params[5]),
          targetKind: String(params[6]),
          targetRef: String(params[7]),
          actionType: String(params[8]),
          decision: String(params[9]),
          reason: typeof params[10] === 'string' ? params[10] : null,
          actionId: typeof params[13] === 'string' ? params[13] : null,
          idempotencyKey: String(params[14]),
        });
      }
      return { changes: 1 };
    },
    exec: async () => {},
    transaction: async <T>(fn: (tx: import('../src/db/client.js').Database) => Promise<T>) => fn(db as unknown as import('../src/db/client.js').Database),
    close: () => {},
  };
  return db as unknown as import('../src/db/client.js').Database;
}

function coverage(target: ShareTarget, role: 'viewer' | 'participant', now: number, expiresAt: number | null = null): EffectiveCoverage {
  return {
    target,
    effectiveRole: role,
    historyCutoffAt: now - 1_000,
    nextCoverageRecheckAt: expiresAt,
    coveringShareIds: ['share-1'],
    primaryShareId: 'share-1',
    authorizedAt: now,
  };
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('WsBridge share-scoped sockets', () => {
  let serverId: string;
  let now: number;

  beforeEach(() => {
    serverId = `share-srv-${Math.random().toString(36).slice(2)}`;
    now = 1_000_000;
    __setShareBridgeClockForTests(() => now);
    resetSharedCommandRateLimitsForTests();
  });

  it('maps direct upload to covered participant FILE_WRITE and preview download to covered FILE_READ', () => {
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const makeState = (role: 'viewer' | 'participant') => ({
      userId: 'shared-user',
      actorDisplayName: 'Shared User',
      ticketId: `ticket-${role}`,
      target,
      snapshot: coverage(target, role, now),
      connectedAt: now,
    });
    const init = {
      type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId,
      browserTabId: 'browser-tab-a1',
      leaseId: 'lease-id-a1',
      leaseGeneration: 1,
      daemonGeneration: 1,
      requestId: '123e4567-e89b-12d3-a456-426614174000',
      attemptId: '123e4567-e89b-12d3-a456-426614174002',
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: '123e4567-e89b-12d3-a456-426614174001',
      clientUploadId: '123e4567-e89b-12d3-a456-426614174001',
      filename: 'shared.bin',
      size: 10,
      sessionName: 'deck_proj_brain',
    };

    expect(evaluateShareCommand({
      msg: init,
      state: makeState('participant'),
      now,
      runtimeType: 'transport',
      activeDispatchId: null,
    })).toMatchObject({ allowed: true });
    expect(evaluateShareCommand({
      msg: init,
      state: makeState('viewer'),
      now,
      runtimeType: 'transport',
      activeDispatchId: null,
    })).toEqual({ allowed: false, reason: SHARE_REASONS.ROLE_DENIED });
    expect(evaluateShareCommand({
      msg: { ...init, sessionName: 'deck_other_brain' },
      state: makeState('participant'),
      now,
      runtimeType: 'transport',
      activeDispatchId: null,
    })).toEqual({ allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED });

    const download = {
      ...init,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
      clientDownloadId: init.operationId,
      previewHandle: 'preview-handle-1',
    };
    delete (download as { clientUploadId?: string; filename?: string; size?: number }).clientUploadId;
    delete (download as { filename?: string }).filename;
    delete (download as { size?: number }).size;
    expect(evaluateShareCommand({
      msg: download,
      state: makeState('viewer'),
      now,
      runtimeType: 'transport',
      activeDispatchId: null,
    })).toEqual({ allowed: true });
  });

  it('P0: identity handles over the direct-file surface -- viewers denied for read and write, covered participants pass the policy gate, uncovered sessions and ordinary files behave as before', () => {
    // tsk_cd_identity_p2p_authz. Mirrors the HTTP identity routes
    // (session-mgmt.ts resolveSupervisorDefaultsOwner): a share PARTICIPANT
    // covering the session may read and write; a viewer may do neither. The
    // canonical-scope-key pin lives in WsBridge (see the RESOLVE_QUERY and
    // router-hook tests below), because only the bridge knows the key.
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const makeState = (role: 'viewer' | 'participant') => ({
      userId: 'shared-user',
      actorDisplayName: 'Shared User',
      ticketId: `ticket-identity-${role}`,
      target,
      snapshot: coverage(target, role, now),
      connectedAt: now,
    });
    const identityHandle = encodeSessionIdentityDirectHandle('project', 'any-project');
    const uploadInit = {
      type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId,
      browserTabId: 'browser-tab-identity',
      leaseId: 'lease-id-identity',
      leaseGeneration: 1,
      daemonGeneration: 1,
      requestId: '123e4567-e89b-12d3-a456-426614174010',
      attemptId: '123e4567-e89b-12d3-a456-426614174012',
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: '123e4567-e89b-12d3-a456-426614174011',
      clientUploadId: '123e4567-e89b-12d3-a456-426614174011',
      filename: identityHandle,
      size: 10,
      sessionName: 'deck_proj_brain',
    };
    const downloadInit = {
      ...uploadInit,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
      clientDownloadId: uploadInit.operationId,
      previewHandle: identityHandle,
    };
    delete (downloadInit as { clientUploadId?: string; filename?: string; size?: number }).clientUploadId;
    delete (downloadInit as { filename?: string }).filename;
    delete (downloadInit as { size?: number }).size;
    const decide = (msg: Record<string, unknown>, role: 'viewer' | 'participant') => evaluateShareCommand({
      msg, state: makeState(role), now, runtimeType: 'transport', activeDispatchId: null,
    });

    // Viewer: denied for read AND write (a viewer may still download an ordinary preview).
    expect(decide(uploadInit, 'viewer')).toEqual({ allowed: false, reason: SHARE_REASONS.ROLE_DENIED });
    expect(decide(downloadInit, 'viewer')).toEqual({ allowed: false, reason: SHARE_REASONS.ROLE_DENIED });
    // Covered participant: passes the policy gate for read and write.
    expect(decide(uploadInit, 'participant')).toMatchObject({ allowed: true });
    expect(decide(downloadInit, 'participant')).toMatchObject({ allowed: true });
    // A session the participant does not cover is still denied, identity handle or not.
    for (const msg of [uploadInit, downloadInit]) {
      expect(decide({ ...msg, sessionName: 'deck_other_brain' }, 'participant'))
        .toEqual({ allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED });
    }
    // Counter-example: ordinary files are unchanged.
    expect(decide({ ...uploadInit, filename: 'shared.bin' }, 'participant')).toMatchObject({ allowed: true });
    expect(decide({ ...uploadInit, filename: 'shared.bin' }, 'viewer')).toEqual({ allowed: false, reason: SHARE_REASONS.ROLE_DENIED });
    expect(decide({ ...downloadInit, previewHandle: 'preview-handle-1' }, 'viewer')).toEqual({ allowed: true });
  });

  it('P0: session_identity.resolve_query follows the HTTP identity policy -- members and covered participants get the canonical key, viewers and uncovered sessions get nothing', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const daemon = new MockWs();
    const db = makeDb(null, [], { ownerUserId: 'owner-user' });
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_proj_brain', runtimeType: 'transport', contextNamespace: { projectId: 'proj-a' } },
        { name: 'deck_other_brain', runtimeType: 'transport', contextNamespace: { projectId: 'proj-b' } },
      ],
    }));
    await flushAsync();

    bridge.setShareCoverageResolverForTests(async ({ userId }) => coverage(target, userId === 'viewer-user' ? 'viewer' : 'participant', now));
    const connectShare = async (role: 'viewer' | 'participant') => {
      const socket = new MockWs();
      bridge.handleShareBrowserConnection(socket as never, `${role}-user`, db, {
        ticketId: `ticket-resolve-${role}`, target, snapshot: coverage(target, role, now),
      });
      await flushAsync();
      return socket;
    };
    const member = new MockWs();
    bridge.handleBrowserConnection(member as never, 'owner-user', db);
    const participant = await connectShare('participant');
    const viewer = await connectShare('viewer');
    await flushAsync();

    const resolve = async (socket: MockWs, scope: 'project' | 'session', sessionName: string) => {
      const requestId = `resolve-${Math.random().toString(36).slice(2)}`;
      socket.sent.length = 0;
      socket.emit('message', JSON.stringify({ type: SESSION_IDENTITY_WS.RESOLVE_QUERY, requestId, scope, sessionName }));
      for (let i = 0; i < 6; i += 1) await flushAsync();
      return {
        response: socket.sentJson.find((msg) => msg.type === SESSION_IDENTITY_WS.RESOLVE_RESPONSE && msg.requestId === requestId),
        error: socket.sentJson.find((msg) => msg.type === 'error' && msg.originalType === SESSION_IDENTITY_WS.RESOLVE_QUERY),
      };
    };

    // Member: canonical session key succeeds; project scope returns ok=false (server-authoritative / HTTP RPC).
    expect((await resolve(member, 'session', 'deck_proj_brain')).response).toMatchObject({ ok: true, scopeKey: `${serverId}:deck_proj_brain` });
    expect((await resolve(member, 'project', 'deck_proj_brain')).response).toMatchObject({ ok: false });
    // Covered participant: same behavior (session gets direct key, project forces HTTP relay).
    expect((await resolve(participant, 'session', 'deck_proj_brain')).response).toMatchObject({ ok: true, scopeKey: `${serverId}:deck_proj_brain` });
    expect((await resolve(participant, 'project', 'deck_proj_brain')).response).toMatchObject({ ok: false });
    // A participant asking about a session/project outside the share: rejected by the policy gate, no key disclosed.
    const outside = await resolve(participant, 'project', 'deck_other_brain');
    expect(outside.response).toBeUndefined();
    expect(outside.error).toMatchObject({ code: SHARE_REASONS.DIRECT_SURFACE_DENIED });
    // Viewer: denied for the covered session too.
    const viewerAttempt = await resolve(viewer, 'project', 'deck_proj_brain');
    expect(viewerAttempt.response).toBeUndefined();
    expect(viewerAttempt.error).toMatchObject({ code: SHARE_REASONS.ROLE_DENIED });
  });

  it('P0: the router pins an identity handle to the canonical scope key of the covered session for participants, and to nothing else', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const daemon = new MockWs();
    const db = makeDb(null, [], { ownerUserId: 'owner-user' });
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_proj_brain', runtimeType: 'transport', contextNamespace: { projectId: 'proj-a' } },
        { name: 'deck_other_brain', runtimeType: 'transport', contextNamespace: { projectId: 'proj-b' } },
      ],
    }));
    await flushAsync();
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', db, {
      ticketId: 'ticket-pin', target, snapshot: coverage(target, 'participant', now),
    });
    await flushAsync();
    const member = new MockWs();
    bridge.handleBrowserConnection(member as never, 'owner-user', db);

    const authorize = (socket: MockWs, scope: 'project' | 'session', scopeKey: string, sessionName: string | undefined) => (
      (bridge as unknown as {
        directFileTransferRouter: { hooks: { authorizeIdentityOperation: (s: unknown, sc: string, k: string, n: string | undefined) => boolean } };
      }).directFileTransferRouter.hooks.authorizeIdentityOperation(socket, scope, scopeKey, sessionName)
    );
    // Participant on its covered session's canonical keys: allowed.
    expect(authorize(participant, 'project', 'proj-a', 'deck_proj_brain')).toBe(true);
    expect(authorize(participant, 'session', `${serverId}:deck_proj_brain`, 'deck_proj_brain')).toBe(true);
    // Any other key -- another project, another session's key, an outside session -- rejected.
    expect(authorize(participant, 'project', 'proj-b', 'deck_proj_brain')).toBe(false);
    expect(authorize(participant, 'session', `${serverId}:deck_other_brain`, 'deck_proj_brain')).toBe(false);
    expect(authorize(participant, 'project', 'proj-b', 'deck_other_brain')).toBe(false);
    expect(authorize(participant, 'project', 'proj-a', undefined)).toBe(false);
    // Member/owner: unaffected on the session's canonical keys.
    expect(authorize(member, 'project', 'proj-a', 'deck_proj_brain')).toBe(true);
    expect(authorize(member, 'project', 'proj-b', 'deck_other_brain')).toBe(true);
    expect(authorize(member, 'project', 'proj-b', 'deck_proj_brain')).toBe(false);
  });

  it('distinguishes server-share owner-equivalent commands from tab-share participant limits', () => {
    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const tabTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const decide = (target: ShareTarget, role: 'viewer' | 'participant', msg: Record<string, unknown>) => evaluateShareCommand({
      msg,
      state: {
        userId: 'shared-user',
        actorDisplayName: 'Shared User',
        ticketId: `ticket-${target.kind}-${role}`,
        target,
        snapshot: coverage(target, role, now),
        connectedAt: now,
      },
      now,
      runtimeType: 'transport',
      activeDispatchId: null,
    });

    for (const msg of [
      { type: 'session.stop', sessionName: 'deck_proj_brain' },
      { type: 'subsession.stop', sessionName: 'deck_sub_child' },
      { type: TRANSPORT_MSG.PROVIDER_STATUS },
      { type: TRANSPORT_MSG.LIST_SESSIONS },
      { type: SESSION_GROUP_CLONE_MSG.START, serverId, idempotencyKey: 'clone-1' },
    ]) {
      expect(decide(serverTarget, 'participant', msg), String(msg.type)).toMatchObject({
        allowed: true,
        stampedMessage: {
          sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant' },
        },
      });
      expect(decide(tabTarget, 'participant', msg), String(msg.type)).toMatchObject({ allowed: false });
      expect(decide(serverTarget, 'viewer', msg), String(msg.type)).toMatchObject({ allowed: false });
    }

    expect(decide(serverTarget, 'participant', { type: 'future.unclassified.command' }))
      .toEqual({ allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED });
  });

  it('projects daemon status to participants without widening tab scope or leaking unknown fields', () => {
    const stats = {
      type: 'daemon.stats',
      daemonVersion: '1.2.3',
      cpu: 12,
      memUsed: 20,
      memTotal: 100,
      load1: 1,
      load5: 2,
      load15: 3,
      uptime: 45,
      disks: [{ mount: '/', totalBytes: 100, usedBytes: 20, usedPercent: 20, secret: 'nested-secret' }],
      shortRefHealth: {
        stage: 'persist_store', failures: 1, lastFailureAt: 123, lastError: 'token=nested-secret',
      },
      token: 'must-not-leak',
      secret: { value: 'must-not-leak' },
    };
    const project = (target: ShareTarget, role: 'viewer' | 'participant') => filterShareDaemonMessage(stats, {
      userId: 'shared-user',
      actorDisplayName: 'Shared User',
      ticketId: `ticket-${target.kind}-${role}`,
      target,
      snapshot: coverage(target, role, now),
      connectedAt: now,
    });

    const tabProjection = project({ kind: 'main', serverId, sessionName: 'deck_proj_brain' }, 'participant');
    expect(tabProjection).toMatchObject({ type: 'daemon.stats', daemonVersion: '1.2.3', cpu: 12, uptime: 45 });
    expect(tabProjection).not.toHaveProperty('disks');
    expect(tabProjection).not.toHaveProperty('token');
    expect(tabProjection).not.toHaveProperty('secret');

    const serverProjection = project({ kind: 'server', serverId }, 'participant');
    expect(serverProjection).toMatchObject({
      type: 'daemon.stats',
      disks: [{ mount: '/', totalBytes: 100, usedBytes: 20, usedPercent: 20 }],
      shortRefHealth: { stage: 'persist_store', failures: 1, lastFailureAt: 123 },
    });
    expect(JSON.stringify(serverProjection)).not.toContain('secret');
    expect(serverProjection).not.toHaveProperty('token');
    expect(serverProjection).not.toHaveProperty('secret');
    expect(project({ kind: 'server', serverId }, 'viewer')).toBeNull();
    expect(project({ kind: 'main', serverId, sessionName: 'deck_proj_brain' }, 'viewer')).toBeNull();
  });

  it('lets a whole-server participant browse, create folders and list presets/models before any session exists', async () => {
    // The new-session dialog's directory picker, folder creation, preset and
    // model lists carry no session: the owner may send them, and a whole-server
    // participant has the owner's authority over every (future) session.
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'server', serverId };
    const serverCoverage = { ...coverage(target, 'participant', now), serverParticipantAuthority: true };
    bridge.setShareCoverageResolverForTests(async () => serverCoverage);
    const db = makeDb();
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'server-picker-ticket',
      target,
      snapshot: serverCoverage,
    });
    shared.emit('message', JSON.stringify({ type: 'fs.ls', requestId: 'pick-ls', path: '~', includeFiles: false }));
    shared.emit('message', JSON.stringify({ type: 'fs.mkdir', requestId: 'pick-mkdir', path: '~/new-project' }));
    shared.emit('message', JSON.stringify({ type: CC_PRESET_MSG.LIST }));
    shared.emit('message', JSON.stringify({ type: TRANSPORT_MSG.LIST_MODELS, requestId: 'pick-models', agentType: 'codex-sdk' }));
    await flushAsync();

    expect(daemon.sentJson).toContainEqual(expect.objectContaining({ type: 'fs.ls', requestId: 'pick-ls', path: '~' }));
    expect(daemon.sentJson).toContainEqual(expect.objectContaining({ type: 'fs.mkdir', requestId: 'pick-mkdir' }));
    expect(daemon.sentJson).toContainEqual(expect.objectContaining({ type: CC_PRESET_MSG.LIST }));
    expect(daemon.sentJson).toContainEqual(expect.objectContaining({
      type: TRANSPORT_MSG.LIST_MODELS, requestId: 'pick-models', agentType: 'codex-sdk',
    }));
  });

  it('still requires a covered session for a tab-share participant\'s file browsing', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const tabCoverage = coverage(target, 'participant', now);
    bridge.setShareCoverageResolverForTests(async () => tabCoverage);
    const db = makeDb();
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'tab-picker-ticket',
      target,
      snapshot: tabCoverage,
    });
    shared.emit('message', JSON.stringify({ type: 'fs.ls', requestId: 'tab-ls', path: '~', includeFiles: false }));
    await flushAsync();

    expect(daemon.sentJson.some((msg: Record<string, unknown>) => msg.type === 'fs.ls')).toBe(false);
  });

  it('forwards whole-server lifecycle control even when its ticket requested one session', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const serverCoverage = { ...coverage(target, 'participant', now), serverParticipantAuthority: true };
    bridge.setShareCoverageResolverForTests(async () => serverCoverage);
    const db = makeDb();
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'server-operator-ticket',
      target,
      snapshot: serverCoverage,
    });
    shared.emit('message', JSON.stringify({ type: 'session.stop', project: 'proj', commandId: 'stop-1' }));
    shared.emit('message', JSON.stringify({
      type: 'fs.git_status',
      requestId: 'other-session-status',
      sessionName: 'deck_other_brain',
      path: '/other',
    }));
    await flushAsync();

    expect(daemon.sentJson).toContainEqual(expect.objectContaining({
      type: 'session.stop',
      project: 'proj',
      sharedActor: expect.objectContaining({
        actorUserId: 'shared-user',
        origin: 'shared-server',
        effectiveActorRole: 'participant',
        actionId: 'stop-1',
      }),
    }));
    expect(daemon.sentJson).toContainEqual(expect.objectContaining({
      type: 'fs.git_status',
      requestId: 'other-session-status',
      sessionName: 'deck_other_brain',
    }));
  });

  afterEach(() => {
    WsBridge.getAll().clear();
    __setShareBridgeClockForTests(null);
    resetSharedCommandRateLimitsForTests();
    vi.useRealTimers();
  });

  it('filters bootstrap/global daemon state and redacts session lists to the shared tab', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));

    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({ type: TRANSPORT_MSG.PROVIDER_STATUS, providerId: 'qwen', connected: true }));
    await flushAsync();

    const member = new MockWs();
    bridge.handleBrowserConnection(member as never, 'member-user', makeDb());
    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', makeDb(), {
      ticketId: 'share-ticket-status-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    expect(member.sentJson.some((msg) => msg.type === TRANSPORT_MSG.PROVIDER_STATUS)).toBe(true);
    expect(shared.sentJson.some((msg) => msg.type === TRANSPORT_MSG.PROVIDER_STATUS)).toBe(false);

    daemon.emit('message', JSON.stringify({
      type: 'daemon.stats', daemonVersion: '1.2.3', cpu: 1, memUsed: 2, memTotal: 3,
      load1: 4, load5: 5, load15: 6, uptime: 7, secret: 'never-forward',
    }));
    await flushAsync();
    expect(participant.sentJson.find((msg) => msg.type === 'daemon.stats')).toEqual({
      type: 'daemon.stats', daemonVersion: '1.2.3', latestDaemonVersion: null, cpu: 1, memUsed: 2, memTotal: 3,
      load1: 4, load5: 5, load15: 6, uptime: 7,
    });
    expect(shared.sentJson.some((msg) => msg.type === 'daemon.stats')).toBe(false);

    participant.close();
    const reconnectedParticipant = new MockWs();
    bridge.handleShareBrowserConnection(reconnectedParticipant as never, 'participant-user', makeDb(), {
      ticketId: 'share-ticket-status-2',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    daemon.emit('message', JSON.stringify({
      type: 'daemon.stats', daemonVersion: '1.2.4', cpu: 8, memUsed: 9, memTotal: 10,
      load1: 11, load5: 12, load15: 13, uptime: 14,
    }));
    await flushAsync();
    expect(reconnectedParticipant.sentJson.find((msg) => msg.type === 'daemon.stats')).toMatchObject({
      type: 'daemon.stats', daemonVersion: '1.2.4', cpu: 8, uptime: 14,
    });

    member.sent.length = 0;
    shared.sent.length = 0;
    reconnectedParticipant.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        {
          name: 'deck_proj_brain',
          runtimeType: 'transport',
          projectDir: '/owner/project',
          transportConfig: {
            provider: { privateToken: 'must-not-leak' },
            supervision: {
              mode: 'supervised_audit',
              backend: 'codex-sdk',
              model: 'gpt-5.6-sol',
              timeoutMs: 30_000,
              promptVersion: 'supervision_decision_v1',
              maxParseRetries: 1,
              maxAutoContinueStreak: 2,
              maxAutoContinueTotal: 0,
              maxAuditLoops: 2,
              taskRunPromptVersion: 'task_run_status_v1',
            },
          },
          supervisionHeartbeat: {
            state: 'armed', kind: 'audit', nextHeartbeatAt: 2_000, updatedAt: 1_000,
          },
          quotaLabel: '7d 55% 5d05h 9/26 18:39',
          quotaMeta: {
            primary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_790_419_157 },
          },
          codexCreditsBalance: '99.00',
          effort: 'max',
        },
        { name: 'deck_other_brain', runtimeType: 'transport' },
      ],
    }));
    await flushAsync();

    const memberList = member.sentJson.find((msg) => msg.type === 'session_list');
    const sharedList = shared.sentJson.find((msg) => msg.type === 'session_list');
    const participantList = reconnectedParticipant.sentJson.find((msg) => msg.type === 'session_list');
    expect((memberList?.sessions as unknown[])).toHaveLength(2);
    expect(sharedList?.sessions).toEqual([{
      name: 'deck_proj_brain',
      runtimeType: 'transport',
      projectDir: '/owner/project',
      supervisionMode: 'supervised_audit',
      supervisionHeartbeat: {
        state: 'armed', kind: 'audit', nextHeartbeatAt: 2_000, updatedAt: 1_000,
      },
    }]);
    expect(participantList?.sessions).toEqual([{
      name: 'deck_proj_brain',
      runtimeType: 'transport',
      projectDir: '/owner/project',
      activeDispatchId: null,
      effort: 'max',
      supervisionMode: 'supervised_audit',
      supervisionHeartbeat: {
        state: 'armed', kind: 'audit', nextHeartbeatAt: 2_000, updatedAt: 1_000,
      },
      quotaLabel: '7d 55% 5d05h 9/26 18:39',
      quotaMeta: {
        primary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_790_419_157 },
      },
    }]);
    expect((participantList?.sessions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('codexCreditsBalance');
    expect((sharedList?.sessions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('transportConfig');
    for (const effort of ['xhigh', 'medium', 'max']) {
      daemon.emit('message', JSON.stringify({ type:'session_list', sessions:[{name:'deck_proj_brain',agentType:'codex-sdk',effort}] }));
      await flushAsync();
      const latest = reconnectedParticipant.sentJson.filter(msg=>msg.type==='session_list').at(-1);
      expect((latest?.sessions as Array<Record<string,unknown>>)[0].effort).toBe(effort);
      const viewer = shared.sentJson.filter(msg=>msg.type==='session_list').at(-1);
      expect((viewer?.sessions as Array<Record<string,unknown>>)[0]).not.toHaveProperty('effort');
    }
  });

  it('projects only supervision mode for a covered shared sub-session event', () => {
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const state = {
      userId: 'shared-user',
      actorDisplayName: 'Shared User',
      ticketId: 'subsession-mode-ticket',
      target,
      snapshot: coverage(target, 'participant', now),
      connectedAt: now,
      coveredSessionNames: ['deck_proj_brain', 'deck_sub_child'],
    };
    const filtered = filterShareDaemonMessage({
      type: 'subsession.created',
      id: 'child',
      sessionName: 'deck_sub_child',
      parentSession: 'deck_proj_brain',
      sessionType: 'codex-sdk',
      transportConfig: {
        provider: { privateToken: 'must-not-leak' },
        supervision: { mode: 'supervised' },
      },
      providerId: 'private-provider',
      requestedModel: 'private-model',
      quotaLabel: '7d 55% 5d05h 9/26 18:39',
      quotaMeta: {
        primary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_790_419_157 },
      },
      codexCreditsBalance: '99.00',
      supervisionHeartbeat: {
        state: 'paused_needs_input', updatedAt: 1_000,
      },
    }, state);

    expect(filtered).toMatchObject({
      type: 'subsession.created',
      id: 'child',
      sessionName: 'deck_sub_child',
      supervisionMode: 'supervised',
      supervisionHeartbeat: {
        state: 'paused_needs_input', updatedAt: 1_000,
      },
      quotaLabel: '7d 55% 5d05h 9/26 18:39',
      quotaMeta: {
        primary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_790_419_157 },
      },
    });
    expect(filtered).not.toHaveProperty('transportConfig');
    expect(filtered).not.toHaveProperty('providerId');
    expect(filtered).not.toHaveProperty('requestedModel');
    expect(filtered).not.toHaveProperty('codexCreditsBalance');

    const viewer = filterShareDaemonMessage({
      type: 'subsession.created',
      id: 'child',
      sessionName: 'deck_sub_child',
      parentSession: 'deck_proj_brain',
      sessionType: 'codex-sdk',
      quotaLabel: '7d 55% 5d05h 9/26 18:39',
      quotaMeta: {
        primary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_790_419_157 },
      },
    }, {
      ...state,
      snapshot: coverage(target, 'viewer', now),
    });
    expect(viewer).not.toHaveProperty('quotaLabel');
    expect(viewer).not.toHaveProperty('quotaMeta');
  });

  it('relays sub-session quota and the original supervision heartbeat badge projection to participants', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', makeDb(), {
      ticketId: 'subsession-projection-ticket',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    participant.sent.length = 0;

    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'child',
      parentSession: 'deck_proj_brain',
      sessionType: 'codex-sdk',
      state: 'idle',
      effort: 'xhigh',
      quotaLabel: '7d 55% 5d05h 9/26 18:39',
      quotaMeta: {
        primary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_790_419_157 },
      },
      transportConfig: { supervision: { mode: 'supervised_audit' } },
      supervisionHeartbeat: { state: 'armed', kind: 'audit', nextHeartbeatAt: 12_000, updatedAt: 2_000 },
    }));
    await flushAsync();
    await flushAsync();

    expect(participant.sentJson.find((msg) => msg.type === 'subsession.created')).toMatchObject({
      sessionName: 'deck_sub_child',
      effort: 'xhigh',
      quotaLabel: '7d 55% 5d05h 9/26 18:39',
      supervisionMode: 'supervised_audit',
      supervisionHeartbeat: { state: 'armed', kind: 'audit', nextHeartbeatAt: 12_000, updatedAt: 2_000 },
    });
  });

  it('bridges task-console reads to shared MAIN and whole-server viewers/participants, never to sub-session or other-tab shares', async () => {
    const bridge = WsBridge.get(serverId);
    const mainTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async ({ userId, target }) => coverage(
      target,
      userId === 'participant-user' || userId === 'server-participant-user' ? 'participant' : 'viewer',
      now,
    ));
    const daemon = new MockWs();
    const db = makeDb();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', db, {
      ticketId: 'task-console-viewer',
      target: mainTarget,
      snapshot: coverage(mainTarget, 'viewer', now),
    });
    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', db, {
      ticketId: 'task-console-participant',
      target: mainTarget,
      snapshot: coverage(mainTarget, 'participant', now),
    });
    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const serverShare = new MockWs();
    bridge.handleShareBrowserConnection(serverShare as never, 'server-share-user', db, {
      ticketId: 'task-console-server',
      target: serverTarget,
      snapshot: coverage(serverTarget, 'viewer', now),
    });
    // The owner's real-world case: a whole-server PARTICIPANT (owner-equivalent
    // operator) who could previously subscribe but never got a frame back.
    const serverParticipant = new MockWs();
    bridge.handleShareBrowserConnection(serverParticipant as never, 'server-participant-user', db, {
      ticketId: 'task-console-server-participant',
      target: serverTarget,
      snapshot: { ...coverage(serverTarget, 'participant', now), serverParticipantAuthority: true },
    });
    const subTarget: ShareTarget = { kind: 'subsession', serverId, subSessionId: 'child' };
    const subShare = new MockWs();
    bridge.handleShareBrowserConnection(subShare as never, 'sub-share-user', db, {
      ticketId: 'task-console-sub',
      target: subTarget,
      snapshot: coverage(subTarget, 'participant', now),
    });
    // A MAIN share of ANOTHER project's Brain must not read this project's pairs.
    const otherMainTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_other_brain' };
    const otherMain = new MockWs();
    bridge.handleShareBrowserConnection(otherMain as never, 'other-main-user', db, {
      ticketId: 'task-console-other-main',
      target: otherMainTarget,
      snapshot: coverage(otherMainTarget, 'participant', now),
    });

    const subscribe = {
      type: SUPERVISION_TASK_CONSOLE_MSG.SUBSCRIBE,
      subscriptionId: 'task-console-subscription',
      scope: { projectName: 'proj', coordinatorSessionName: 'deck_proj_brain' },
      afterEventId: null,
      reason: 'initial',
    };
    viewer.emit('message', JSON.stringify(subscribe));
    participant.emit('message', JSON.stringify({ ...subscribe, subscriptionId: 'participant-subscription' }));
    serverShare.emit('message', JSON.stringify({ ...subscribe, subscriptionId: 'server-subscription' }));
    serverParticipant.emit('message', JSON.stringify({ ...subscribe, subscriptionId: 'server-participant-subscription' }));
    subShare.emit('message', JSON.stringify({ ...subscribe, subscriptionId: 'subsession-subscription' }));
    otherMain.emit('message', JSON.stringify({ ...subscribe, subscriptionId: 'other-main-subscription' }));
    await flushAsync();

    expect(daemon.sentJson.filter((msg) => msg.type === SUPERVISION_TASK_CONSOLE_MSG.SUBSCRIBE))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ subscriptionId: 'task-console-subscription' }),
        expect.objectContaining({ subscriptionId: 'participant-subscription' }),
        expect.objectContaining({ subscriptionId: 'server-subscription' }),
        expect.objectContaining({ subscriptionId: 'server-participant-subscription' }),
      ]));
    expect(daemon.sentJson.some((msg) => (
      msg.subscriptionId === 'subsession-subscription' || msg.subscriptionId === 'other-main-subscription'
    ))).toBe(false);

    const feedback = { type: TASK_PAIR_DECISION_MSG.FEEDBACK, sessionName: 'deck_proj_brain',
      scope: subscribe.scope, taskId: 'blocked-pair', requestId: 'human-reply', feedback: 'Approved fixture only' };
    viewer.emit('message', JSON.stringify({ ...feedback, requestId: 'viewer-reply' }));
    participant.emit('message', JSON.stringify(feedback));
    otherMain.emit('message', JSON.stringify({ ...feedback, requestId: 'foreign-reply' }));
    await flushAsync();
    expect(daemon.sentJson.filter((msg) => msg.type === TASK_PAIR_DECISION_MSG.FEEDBACK))
      .toEqual([expect.objectContaining({ requestId: 'human-reply' })]);

    const frames = [
      { type: SUPERVISION_TASK_CONSOLE_MSG.SNAPSHOT, tasks: [], assignments: [], pools: [] },
      { type: SUPERVISION_TASK_CONSOLE_MSG.PAIR_DELTA, upserts: [], removals: [] },
      { type: SUPERVISION_TASK_CONSOLE_MSG.UNAVAILABLE, reason: 'unauthorized' },
    ];
    for (const frame of frames) {
      daemon.emit('message', JSON.stringify({
        ...frame,
        subscriptionId: 'task-console-subscription',
        scope: subscribe.scope,
        projectionVersion: 0,
      }));
    }
    await flushAsync();

    for (const type of frames.map((frame) => frame.type)) {
      for (const receiver of [viewer, participant, serverShare, serverParticipant]) {
        expect(receiver.sentJson.some((msg) => msg.type === type)).toBe(true);
      }
      for (const blocked of [subShare, otherMain]) {
        expect(blocked.sentJson.some((msg) => msg.type === type)).toBe(false);
      }
    }
  });

  it('persists and broadcasts share discussion comments without daemon relay', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'server', serverId };
    const auditRows: AuditInsert[] = [];
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const db = makeDb(null, auditRows);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'viewer', now),
    });

    shared.emit('message', JSON.stringify({
      type: 'discussion.comment',
      requestId: 'comment-1',
      body: 'Human note, not agent input.',
    }));
    await flushAsync();
    await flushAsync();

    expect(daemon.sentJson.some((msg) => msg.type === 'discussion.comment')).toBe(false);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'discussion.comment.created',
        requestId: 'comment-1',
        targetRef: serverId,
        comment: expect.objectContaining({
          body: 'Human note, not agent input.',
          created_by_user_id: 'shared-user',
        }),
      }),
    ]));
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorUserId: 'shared-user',
        targetKind: 'server',
        targetRef: serverId,
        actionType: 'discussion.comment',
        decision: 'accepted',
        reason: null,
        actionId: 'comment-1',
      }),
    ]));
  });

  it('delivers full share-scoped chat history for the covered target without invite-time cutoff', () => {
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const delivered = filterShareDaemonMessage({
      type: TRANSPORT_MSG.CHAT_HISTORY,
      sessionId: 'deck_proj_brain',
      messages: [
        { id: 'old', ts: now - 1_001, role: 'user', content: 'before invite' },
        { id: 'visible', ts: now - 999, role: 'assistant', content: 'after invite' },
      ],
    }, {
      userId: 'shared-user',
      target,
      connectedAt: now,
      ticketId: 'share-ticket-1',
      snapshot: coverage(target, 'viewer', now),
    });

    expect(delivered?.messages).toEqual([
      { id: 'old', ts: now - 1_001, role: 'user', content: 'before invite' },
      { id: 'visible', ts: now - 999, role: 'assistant', content: 'after invite' },
    ]);
  });

  it('drops unknown daemon messages for share sockets while preserving member broadcast behavior', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'server', serverId };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const member = new MockWs();
    const shared = new MockWs();
    bridge.handleBrowserConnection(member as never, 'member-user', makeDb());
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'viewer', now),
    });

    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({ type: 'unlisted.daemon.message', secret: true }));
    await flushAsync();

    expect(member.sentJson.some((msg) => msg.type === 'unlisted.daemon.message')).toBe(true);
    expect(shared.sentJson.some((msg) => msg.type === 'unlisted.daemon.message')).toBe(false);
  });

  it('forwards a participant queue append and keeps it away from viewers', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-append-participant',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    participant.emit('message', JSON.stringify({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      commandId: 'cmd-append-participant',
      sessionName: 'deck_proj_brain',
      clientMessageIds: ['queued-1'],
    }));
    await flushAsync();

    // A participant may steer already-queued text into the running turn.
    expect(daemon.sentJson.some((msg) => (
      msg.type === TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES && msg.commandId === 'cmd-append-participant'
    ))).toBe(true);

    // A viewer may not, and the denial must carry the commandId so the browser
    // can roll its optimistic queue mutation back instead of silently losing
    // the row: a bare `error` frame has no commandId to match on.
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', makeDb(), {
      ticketId: 'share-ticket-append-viewer',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    daemon.sent.length = 0;
    viewer.emit('message', JSON.stringify({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      commandId: 'cmd-append-viewer',
      sessionName: 'deck_proj_brain',
      clientMessageIds: ['queued-1'],
    }));
    await flushAsync();

    expect(viewer.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: MSG_COMMAND_ACK,
        commandId: 'cmd-append-viewer',
        status: 'error',
      }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.type === TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES)).toBe(false);
  });

  it('timeline.delete is the owner\'s: a shared participant or viewer gets a coded ack (not a silent drop) and the daemon never sees it', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();

    for (const role of ['participant', 'viewer'] as const) {
      bridge.setShareCoverageResolverForTests(async () => coverage(target, role, now));
      const shared = new MockWs();
      bridge.handleShareBrowserConnection(shared as never, `${role}-user`, makeDb(), {
        ticketId: `share-ticket-delete-${role}`,
        target,
        snapshot: coverage(target, role, now),
      });
      daemon.sent.length = 0;
      shared.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.DELETE,
        sessionName: 'deck_proj_brain',
        eventId: 'evt-1',
        eventIds: ['evt-1', 'evt-2'],
        commandId: `cmd-delete-${role}`,
      }));
      await flushAsync();

      // The web maps this `error` (a SHARE_DENIAL_REASONS member) to a readable
      // "only the owner can delete" text instead of the generic "please retry".
      expect(shared.sentJson).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: MSG_COMMAND_ACK,
          commandId: `cmd-delete-${role}`,
          status: 'error',
          error: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        }),
      ]));
      expect(daemon.sentJson.some((msg) => msg.type === TIMELINE_MESSAGES.DELETE)).toBe(false);
    }
  });

  it('timeline.delete from the owner reaches the daemon whole and the daemon\'s ack comes back to the sender', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const owner = new MockWs();
    bridge.handleBrowserConnection(owner as never, 'owner-user', makeDb());
    owner.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.DELETE,
      sessionName: 'deck_proj_brain',
      eventId: 'evt-1',
      eventIds: ['evt-1', 'evt-2'],
      eventTypes: { 'evt-1': 'assistant.text', 'evt-2': 'assistant.text' },
      commandId: 'cmd-delete-owner',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: TIMELINE_MESSAGES.DELETE,
        sessionName: 'deck_proj_brain',
        eventIds: ['evt-1', 'evt-2'],
        commandId: 'cmd-delete-owner',
      }),
    ]));

    // The sender never subscribed to the session; the ack must still find it.
    daemon.emit('message', JSON.stringify({
      type: MSG_COMMAND_ACK,
      session: 'deck_proj_brain',
      commandId: 'cmd-delete-owner',
      status: 'accepted',
    }));
    await flushAsync();
    expect(owner.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: MSG_COMMAND_ACK, commandId: 'cmd-delete-owner', status: 'accepted' }),
    ]));
  });

  it('forwards identity refresh for a covered participant and rejects a viewer', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const db = makeDb();
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'shared-user', db, {
      ticketId: 'share-ticket-identity-participant',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    participant.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SESSION_IDENTITY_REFRESH,
      commandId: 'identity-refresh-participant',
      sessionName: 'deck_proj_brain',
    }));
    await flushAsync();
    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: DAEMON_COMMAND_TYPES.SESSION_IDENTITY_REFRESH,
        commandId: 'identity-refresh-participant',
        sessionName: 'deck_proj_brain',
      }),
    ]));

    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', db, {
      ticketId: 'share-ticket-identity-viewer',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    daemon.sent.length = 0;
    viewer.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SESSION_IDENTITY_REFRESH,
      commandId: 'identity-refresh-viewer',
      sessionName: 'deck_proj_brain',
    }));
    await flushAsync();
    expect(daemon.sentJson.some((message) => message.type === DAEMON_COMMAND_TYPES.SESSION_IDENTITY_REFRESH)).toBe(false);
  });

  it('denies unknown commands and participant-only controls to viewers before daemon forwarding', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'viewer', now),
    });

    shared.emit('message', JSON.stringify({ type: 'unknown.command', requestId: 'u1' }));
    shared.emit('message', JSON.stringify({ type: 'session.resize', requestId: 'r1', session: 'deck_proj_brain' }));
    shared.emit('message', JSON.stringify({ type: 'session.send', commandId: 'cmd-viewer', sessionName: 'deck_proj_brain' }));
    await flushAsync();

    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: 'unknown.command' }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.ROLE_DENIED, originalType: 'session.resize' }),
      expect.objectContaining({ type: 'command.failed', commandId: 'cmd-viewer', reason: SHARE_REASONS.ROLE_DENIED }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.type === 'unknown.command' || msg.type === 'session.resize' || msg.type === 'session.send')).toBe(false);
  });

  it('keeps ask.answer owner-only (not widened to participants) and reports the refusal so the answer is not lost', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-ask',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    shared.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND, sessionName: 'deck_proj_brain', answer: 'A', commandId: 'ans-share', toolUseId: 'toolu_1',
    }));
    await flushAsync();

    // The browser is told (the answer text stays with the user), and nothing reached the daemon.
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'command.ack', commandId: 'ans-share', status: 'error', error: SHARE_REASONS.DIRECT_SURFACE_DENIED }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.type === ASK_ANSWER_COMMAND)).toBe(false);

    // Shared participants are likewise denied direct ASK_CANCEL_COMMAND.
    shared.emit('message', JSON.stringify({
      type: ASK_CANCEL_COMMAND, sessionName: 'deck_proj_brain', commandId: 'cancel-share', toolUseId: 'toolu_1',
    }));
    await flushAsync();
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'command.ack', commandId: 'cancel-share', status: 'error', error: SHARE_REASONS.DIRECT_SURFACE_DENIED }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.type === ASK_CANCEL_COMMAND)).toBe(false);
  });

  it('allows a participant to start a covered sub-session and OpenSpec run while denying viewers', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', makeDb(), {
      ticketId: 'share-ticket-participant-controls',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    participant.emit('message', JSON.stringify({
      type: 'subsession.start',
      id: 'new-child',
      sessionType: 'codex-sdk',
      parentSession: 'deck_proj_brain',
    }));
    participant.emit('message', JSON.stringify({
      type: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH,
      requestId: 'openspec-launch-participant',
      sessionName: 'deck_proj_brain',
      changeName: 'participant-change',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'subsession.start', id: 'new-child', parentSession: 'deck_proj_brain' }),
      expect.objectContaining({
        type: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH,
        requestId: 'openspec-launch-participant',
        sessionName: 'deck_proj_brain',
        serverId,
      }),
    ]));

    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', makeDb(), {
      ticketId: 'share-ticket-viewer-controls',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    daemon.sent.length = 0;
    viewer.emit('message', JSON.stringify({
      type: 'subsession.start',
      id: 'blocked-child',
      sessionType: 'codex-sdk',
      parentSession: 'deck_proj_brain',
    }));
    viewer.emit('message', JSON.stringify({
      type: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH,
      requestId: 'openspec-launch-viewer',
      sessionName: 'deck_proj_brain',
      changeName: 'blocked-change',
    }));
    await flushAsync();

    expect(daemon.sentJson.some((msg) => msg.id === 'blocked-child' || msg.requestId === 'openspec-launch-viewer')).toBe(false);
    expect(viewer.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ originalType: 'subsession.start', code: SHARE_REASONS.ROLE_DENIED }),
      expect.objectContaining({ originalType: OPENSPEC_AUTO_DELIVER_MSG.LAUNCH, code: SHARE_REASONS.ROLE_DENIED }),
    ]));
  });

  it('keeps the bridge command policy inventory aligned with the shared share policy', () => {
    expect(SHARE_WS_COMMAND_POLICY_INVENTORY.length).toBe(SHARE_SCOPED_COMMAND_POLICY.size);
    expect(new Set(SHARE_WS_COMMAND_POLICY_INVENTORY.map((entry) => entry.bridgeCommand)).size)
      .toBe(SHARE_WS_COMMAND_POLICY_INVENTORY.length);

    for (const entry of SHARE_WS_COMMAND_POLICY_INVENTORY) {
      const actualPolicy = SHARE_SCOPED_COMMAND_POLICY.get(entry.bridgeCommand);
      const sharedPolicy = getShareScopedCommandPolicy(entry.sharedCommand);
      expect(actualPolicy).toEqual(entry.policy);

      if (actualPolicy?.kind === 'server-participant-action') {
        expect(sharedPolicy.disposition).toBe('deny');
      } else if (actualPolicy?.kind === 'deny') {
        if (sharedPolicy.disposition === 'deny') {
          expect(sharedPolicy.reason).toBe(actualPolicy.reason);
        } else {
          // A conceptual surface may be shared while one legacy bridge command
          // for that surface remains intentionally unsupported.
          expect(sharedPolicy.disposition).toBe('allow');
        }
      } else if (
        actualPolicy?.kind === 'participant-send'
        || actualPolicy?.kind === 'participant-model-switch'
        || actualPolicy?.kind === 'participant-model-list'
        || actualPolicy?.kind === 'participant-preset-list'
        || actualPolicy?.kind === 'participant-cancel'
        || actualPolicy?.kind === 'participant-discussion-start'
        || actualPolicy?.kind === 'participant-covered-action'
        || actualPolicy?.kind === 'participant-bound-action'
      ) {
        expect(sharedPolicy).toMatchObject({
          disposition: 'allow',
          minRole: 'participant',
        });
      } else {
        expect(sharedPolicy.disposition).toBe('allow');
        if (actualPolicy?.kind === 'allow-covered-read') {
          expect(actualPolicy.requireTarget).toBe(sharedPolicy.scope === 'concrete-tab');
        }
      }
    }
  });

  it('denies targetless shared terminal and chat read commands before daemon forwarding', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'viewer', now),
    });

    const targetlessReadCommands = [
      'terminal.subscribe',
      'terminal.unsubscribe',
      'terminal.snapshot_request',
      TRANSPORT_MSG.CHAT_SUBSCRIBE,
      TRANSPORT_MSG.CHAT_UNSUBSCRIBE,
      TRANSPORT_MSG.CHAT_HISTORY,
      TIMELINE_MESSAGES.SUBSCRIBE,
      TIMELINE_MESSAGES.UNSUBSCRIBE,
      TIMELINE_MESSAGES.HISTORY_REQUEST,
      TIMELINE_MESSAGES.REPLAY_REQUEST,
      TIMELINE_MESSAGES.PAGE_REQUEST,
      TIMELINE_MESSAGES.DETAIL_REQUEST,
    ];
    for (const [index, type] of targetlessReadCommands.entries()) {
      shared.emit('message', JSON.stringify({ type, requestId: `targetless-${index}` }));
      await flushAsync();
    }

    for (const type of targetlessReadCommands) {
      expect(shared.sentJson).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'error',
          code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
          originalType: type,
        }),
      ]));
    }
    expect(daemon.sentJson.some((msg) => targetlessReadCommands.includes(String(msg.type)))).toBe(false);
  });

  it('covers direct-surface bridge commands and denies unknown commands by inventory', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    const deniedCommands = SHARE_WS_COMMAND_POLICY_INVENTORY.filter((entry) => entry.policy.kind === 'deny');
    for (const entry of deniedCommands) {
      shared.emit('message', JSON.stringify({
        type: entry.bridgeCommand,
        requestId: `req-${entry.bridgeCommand}`,
        session: 'deck_proj_brain',
        sessionName: 'deck_proj_brain',
        sessionId: 'deck_proj_brain',
      }));
      await flushAsync();
    }
    shared.emit('message', JSON.stringify({ type: 'future.unclassified.command', requestId: 'unknown-1' }));
    await flushAsync();

    for (const entry of deniedCommands) {
      expect(shared.sentJson).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'error',
          code: entry.policy.reason,
          originalType: entry.bridgeCommand,
        }),
      ]));
    }
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: 'future.unclassified.command',
      }),
    ]));
    expect(daemon.sentJson.some((msg) => deniedCommands.some((entry) => entry.bridgeCommand === msg.type) || msg.type === 'future.unclassified.command')).toBe(false);
  });

  it('allows covered participant file operations while keeping unscoped and global surfaces denied', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    for (const msg of [
      { type: 'fs.ls', requestId: 'fs-ls-1', sessionName: 'deck_proj_brain', path: '/repo' },
      { type: 'fs.read', requestId: 'fs-read-1', sessionName: 'deck_proj_brain', path: '/repo/a.ts' },
      { type: 'fs.write', requestId: 'fs-write-1', sessionName: 'deck_proj_brain', path: '/repo/a.ts', content: 'x' },
      { type: FS_TRANSPORT_MSG.RENAME, requestId: 'fs-rename-1', sessionName: 'deck_proj_brain', path: '/repo/a.ts', newPath: '/repo/b.ts' },
      { type: 'fs.mkdir', requestId: 'fs-mkdir-1', sessionName: 'deck_proj_brain', path: '/repo/new' },
      { type: 'fs.edit', requestId: 'fs-edit-1', sessionName: 'deck_proj_brain' },
      { type: FS_TRANSPORT_MSG.DELETE, requestId: 'fs-delete-1', sessionName: 'deck_proj_brain', path: '/repo/a.ts' },
      { type: 'fs.patch', requestId: 'fs-patch-1', sessionName: 'deck_proj_brain' },
      { type: 'fs.git_status', requestId: 'git-status-1', sessionName: 'deck_proj_brain', path: '/repo' },
      { type: 'fs.git_diff', requestId: 'git-diff-1', sessionName: 'deck_proj_brain', path: '/repo/a.ts' },
      { type: 'file.search', requestId: 'file-search-1', sessionName: 'deck_proj_brain', projectDir: '/repo', query: 'a' },
      { type: REPO_MSG.DETECT, requestId: 'repo-detect-1' },
      { type: REPO_MSG.LIST_BRANCHES, requestId: 'repo-branches-1' },
      { type: REPO_MSG.CHECKOUT_BRANCH, requestId: 'repo-checkout-1', branch: 'main' },
      { type: REPO_MSG.LIST_COMMITS, requestId: 'repo-commits-1' },
      { type: REPO_MSG.LIST_ISSUES, requestId: 'repo-issues-1' },
      { type: REPO_MSG.LIST_PRS, requestId: 'repo-prs-1' },
      { type: REPO_MSG.LIST_ACTIONS, requestId: 'repo-actions-1' },
      { type: 'memory.skill.query', requestId: 'memory-1' },
      { type: 'provider.sync_sessions', requestId: 'provider-1' },
    ]) {
      shared.emit('message', JSON.stringify(msg));
      await flushAsync();
    }

    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.DETECT }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.LIST_BRANCHES }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.CHECKOUT_BRANCH }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.LIST_COMMITS }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.LIST_ISSUES }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.LIST_PRS }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.LIST_ACTIONS }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: 'memory.skill.query' }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: 'provider.sync_sessions' }),
    ]));
    expect(daemon.sentJson.some((msg) => [
      REPO_MSG.DETECT,
      REPO_MSG.LIST_BRANCHES,
      REPO_MSG.CHECKOUT_BRANCH,
      REPO_MSG.LIST_COMMITS,
      REPO_MSG.LIST_ISSUES,
      REPO_MSG.LIST_PRS,
      REPO_MSG.LIST_ACTIONS,
      'memory.skill.query',
      'provider.sync_sessions',
    ].includes(String(msg.type)))).toBe(false);
    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'fs.ls', requestId: 'fs-ls-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'fs.read', requestId: 'fs-read-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'fs.write', requestId: 'fs-write-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: FS_TRANSPORT_MSG.RENAME, requestId: 'fs-rename-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'fs.mkdir', requestId: 'fs-mkdir-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'fs.edit', requestId: 'fs-edit-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'fs.patch', requestId: 'fs-patch-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: FS_TRANSPORT_MSG.DELETE, requestId: 'fs-delete-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'fs.git_status', requestId: 'git-status-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'fs.git_diff', requestId: 'git-diff-1', sessionName: 'deck_proj_brain' }),
      expect.objectContaining({ type: 'file.search', requestId: 'file-search-1', sessionName: 'deck_proj_brain' }),
    ]));
  });

  it('allows covered viewer file reads but rejects writes and out-of-scope reads', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'viewer-user', makeDb(), {
      ticketId: 'share-ticket-viewer-files',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    shared.emit('message', JSON.stringify({ type: 'fs.ls', requestId: 'viewer-list', sessionName: 'deck_proj_brain', path: '/repo' }));
    shared.emit('message', JSON.stringify({ type: 'fs.write', requestId: 'viewer-write', sessionName: 'deck_proj_brain', path: '/repo/a.ts', content: 'x' }));
    shared.emit('message', JSON.stringify({ type: 'fs.read', requestId: 'viewer-outside', sessionName: 'deck_other_brain', path: '/other/a.ts' }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'fs.ls', requestId: 'viewer-list', sessionName: 'deck_proj_brain' }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.requestId === 'viewer-write' || msg.requestId === 'viewer-outside')).toBe(false);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.ROLE_DENIED, originalType: 'fs.write' }),
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: 'fs.read' }),
    ]));
  });

  it('single-casts covered repository reads and permits checkout only for participants', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', makeDb(), {
      ticketId: 'repo-participant', target, snapshot: coverage(target, 'participant', now),
    });
    const member = new MockWs();
    bridge.handleBrowserConnection(member as never, 'member-user', makeDb());
    member.sent.length = 0;

    participant.emit('message', JSON.stringify({
      type: REPO_MSG.DETECT,
      requestId: 'repo-shared-detect',
      projectDir: FS_SESSION_ROOT_PATH,
      sessionName: 'deck_proj_brain',
    }));
    participant.emit('message', JSON.stringify({
      type: REPO_MSG.CHECKOUT_BRANCH,
      requestId: 'repo-shared-checkout',
      projectDir: FS_SESSION_ROOT_PATH,
      sessionId: 'deck_proj_brain',
      branch: 'feature/shared',
    }));
    participant.emit('message', JSON.stringify({
      type: REPO_MSG.LIST_COMMITS,
      requestId: 'repo-host-path-bypass',
      projectDir: '/owner/other-project',
      sessionName: 'deck_proj_brain',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: REPO_MSG.DETECT, requestId: 'repo-shared-detect' }),
      expect.objectContaining({ type: REPO_MSG.CHECKOUT_BRANCH, requestId: 'repo-shared-checkout' }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.requestId === 'repo-host-path-bypass')).toBe(false);
    expect(participant.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: REPO_MSG.LIST_COMMITS }),
    ]));

    daemon.emit('message', JSON.stringify({
      type: REPO_MSG.DETECT_RESPONSE,
      requestId: 'repo-shared-detect',
      projectDir: '/owner/project',
      status: 'ok',
    }));
    await flushAsync();
    expect(participant.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: REPO_MSG.DETECT_RESPONSE, requestId: 'repo-shared-detect' }),
    ]));
    expect(member.sentJson.some((msg) => msg.requestId === 'repo-shared-detect')).toBe(false);

    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', makeDb(), {
      ticketId: 'repo-viewer', target, snapshot: coverage(target, 'viewer', now),
    });
    viewer.emit('message', JSON.stringify({
      type: REPO_MSG.CHECKOUT_BRANCH,
      requestId: 'repo-viewer-checkout',
      projectDir: FS_SESSION_ROOT_PATH,
      sessionId: 'deck_proj_brain',
      branch: 'main',
    }));
    await flushAsync();
    expect(viewer.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.ROLE_DENIED, originalType: REPO_MSG.CHECKOUT_BRANCH }),
    ]));
  });

  it('delivers repo.detected broadcasts to shared server participants and viewers', async () => {
    const bridge = WsBridge.get(serverId);
    const serverTarget: ShareTarget = { kind: 'server', serverId };
    bridge.setShareCoverageResolverForTests(async () => coverage(serverTarget, 'viewer', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const serverViewer = new MockWs();
    bridge.handleShareBrowserConnection(serverViewer as never, 'viewer-user', makeDb(), {
      ticketId: 'server-viewer',
      target: serverTarget,
      snapshot: coverage(serverTarget, 'viewer', now),
    });

    // Whole-server viewer can run repo.detect without sessionName and with a host path
    serverViewer.emit('message', JSON.stringify({
      type: REPO_MSG.DETECT,
      requestId: 'server-viewer-detect',
      projectDir: '/work/repo-alpha',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: REPO_MSG.DETECT, requestId: 'server-viewer-detect', projectDir: '/work/repo-alpha' }),
    ]));

    // Daemon broadcasts repo.detected — should reach server viewer
    daemon.emit('message', JSON.stringify({
      type: REPO_MSG.DETECTED,
      projectDir: '/work/repo-alpha',
      context: { status: 'ok', owner: 'org', repo: 'alpha', currentBranch: 'feature/alpha' },
    }));
    await flushAsync();

    expect(serverViewer.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: REPO_MSG.DETECTED,
        projectDir: '/work/repo-alpha',
        context: expect.objectContaining({ currentBranch: 'feature/alpha' }),
      }),
    ]));
  });

  it('delivers repo.detected push to tab share participant only for covered projectDir', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();

    // Daemon sends session_list announcing deck_proj_brain with projectDir /work/brain
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_proj_brain', project: 'brain', projectDir: '/work/brain', state: 'idle' },
        { name: 'deck_proj_other', project: 'other', projectDir: '/work/other', state: 'idle' },
      ],
    }));
    await flushAsync();
    daemon.sent.length = 0;

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', makeDb(), {
      ticketId: 'tab-participant',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    await flushAsync();

    // Daemon pushes repo.detected for covered projectDir
    daemon.emit('message', JSON.stringify({
      type: REPO_MSG.DETECTED,
      projectDir: '/work/brain',
      context: { status: 'ok', owner: 'org', repo: 'brain', currentBranch: 'main' },
    }));
    // Daemon pushes repo.detected for UNCOVERED projectDir
    daemon.emit('message', JSON.stringify({
      type: REPO_MSG.DETECTED,
      projectDir: '/work/other',
      context: { status: 'ok', owner: 'org', repo: 'other', currentBranch: 'secret-branch' },
    }));
    await flushAsync();

    // Covered projectDir reaches participant
    expect(participant.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: REPO_MSG.DETECTED,
        projectDir: '/work/brain',
        context: expect.objectContaining({ currentBranch: 'main' }),
      }),
    ]));
    // Uncovered projectDir is NOT delivered to tab share participant
    expect(participant.sentJson.some((m) => m.projectDir === '/work/other')).toBe(false);
  });

  it('allows whole-server participant to checkout branch using host projectDir', async () => {
    const bridge = WsBridge.get(serverId);
    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const serverParticipant = new MockWs();
    const serverSnap: EffectiveCoverage = {
      ...coverage(serverTarget, 'participant', now),
      serverParticipantAuthority: true,
    };
    bridge.setShareCoverageResolverForTests(async () => serverSnap);
    bridge.handleShareBrowserConnection(serverParticipant as never, 'sp-user', makeDb(), {
      ticketId: 'sp-ticket',
      target: serverTarget,
      snapshot: serverSnap,
    });
    await flushAsync();

    serverParticipant.emit('message', JSON.stringify({
      type: REPO_MSG.CHECKOUT_BRANCH,
      requestId: 'sp-checkout',
      projectDir: '/work/repo-alpha',
      sessionId: 'deck_proj_brain',
      branch: 'release/v1',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: REPO_MSG.CHECKOUT_BRANCH,
        requestId: 'sp-checkout',
        projectDir: '/work/repo-alpha',
        branch: 'release/v1',
      }),
    ]));
  });

  it('allows participant send for a covered concrete tab and stamps a server-authored actor envelope', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    await flushAsync();

    shared.emit('message', JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-participant',
      sessionName: 'deck_proj_brain',
      text: '/model gpt-5.4',
      sharedActor: { actorUserId: 'spoofed' },
    }));
    await flushAsync();

    const forwarded = daemon.sentJson.find((msg) => msg.type === 'session.send');
    expect(forwarded).toMatchObject({
      commandId: 'cmd-participant',
      text: '/model gpt-5.4',
      sharedActor: {
        actorUserId: 'shared-user',
        actorDisplayName: 'Shared User',
        effectiveActorRole: 'participant',
        actionId: 'cmd-participant',
        origin: 'shared-tab',
      },
    });
  });

  it('allows only participants to switch a covered sub-session model and strips client paths', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'subsession', serverId, subSessionId: 'child_1' };
    const auditRows: AuditInsert[] = [];
    const db = makeDb(null, auditRows);
    bridge.setShareCoverageResolverForTests(async ({ userId }) => coverage(
      target,
      userId === 'viewer-user' ? 'viewer' : 'participant',
      now,
    ));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', db, {
      ticketId: 'model-participant',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    await flushAsync();

    participant.emit('message', JSON.stringify({
      type: 'subsession.set_model',
      sessionName: 'deck_sub_child_1',
      model: ' gpt-5.4 ',
      cwd: '/untrusted/browser/path',
    }));
    participant.emit('message', JSON.stringify({
      type: 'subsession.set_model',
      sessionName: 'deck_sub_outside',
      model: 'gpt-5.4',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'subsession.set_model',
        sessionName: 'deck_sub_child_1',
        model: 'gpt-5.4',
      }),
    ]));
    const forwarded = daemon.sentJson.find((msg) => msg.type === 'subsession.set_model');
    expect(forwarded).not.toHaveProperty('cwd');
    expect(daemon.sentJson.some((msg) => msg.sessionName === 'deck_sub_outside')).toBe(false);
    expect(participant.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: 'subsession.set_model',
      }),
    ]));

    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', db, {
      ticketId: 'model-viewer',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    viewer.emit('message', JSON.stringify({
      type: 'subsession.set_model',
      sessionName: 'deck_sub_child_1',
      model: 'gpt-5.4',
    }));
    await flushAsync();

    expect(viewer.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.ROLE_DENIED,
        originalType: 'subsession.set_model',
      }),
    ]));
    expect(daemon.sentJson.filter((msg) => msg.type === 'subsession.set_model')).toHaveLength(1);

    participant.emit('message', JSON.stringify({
      type: TRANSPORT_MSG.LIST_MODELS,
      sessionName: 'deck_sub_child_1',
      agentType: 'qwen',
      requestId: 'models-participant',
      force: true,
      ccPreset: 'MiniMax Owner Preset',
      unexpected: 'drop-me',
    }));
    viewer.emit('message', JSON.stringify({
      type: TRANSPORT_MSG.LIST_MODELS,
      sessionName: 'deck_sub_child_1',
      agentType: 'grok-sdk',
      requestId: 'models-viewer',
    }));
    await flushAsync();

    const modelRequests = daemon.sentJson.filter((msg) => msg.type === TRANSPORT_MSG.LIST_MODELS);
    expect(modelRequests).toEqual([{
      type: TRANSPORT_MSG.LIST_MODELS,
      sessionName: 'deck_sub_child_1',
      agentType: 'qwen',
      requestId: 'models-participant',
      ccPreset: 'MiniMax Owner Preset',
      force: true,
    }]);
    participant.sent.length = 0;
    viewer.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      sessionName: 'deck_sub_child_1',
      agentType: 'qwen',
      ccPreset: 'MiniMax Owner Preset',
      requestId: 'models-participant',
      models: [{ id: 'MiniMax-M2.7' }],
      error: 'private endpoint https://private.example failed',
      unexpected: 'drop-me',
    }));
    await flushAsync();

    expect(participant.sentJson).toEqual(expect.arrayContaining([
      {
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        sessionName: 'deck_sub_child_1',
        agentType: 'qwen',
        ccPreset: 'MiniMax Owner Preset',
        requestId: 'models-participant',
        models: [{ id: 'MiniMax-M2.7' }],
      },
    ]));
    expect(JSON.stringify(participant.sentJson)).not.toContain('private endpoint');
    expect(viewer.sentJson.some((msg) => msg.type === TRANSPORT_MSG.MODELS_RESPONSE)).toBe(false);

    participant.sent.length = 0;
    viewer.sent.length = 0;
    participant.emit('message', JSON.stringify({
      type: CC_PRESET_MSG.LIST,
      sessionName: 'deck_sub_child_1',
      requestId: 'presets-participant',
      unexpected: 'drop-me',
    }));
    viewer.emit('message', JSON.stringify({
      type: CC_PRESET_MSG.LIST,
      sessionName: 'deck_sub_child_1',
      requestId: 'presets-viewer',
    }));
    await flushAsync();

    expect(daemon.sentJson.filter((msg) => msg.type === CC_PRESET_MSG.LIST)).toEqual([{
      type: CC_PRESET_MSG.LIST,
      sessionName: 'deck_sub_child_1',
      requestId: 'presets-participant',
    }]);
    daemon.emit('message', JSON.stringify({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      sessionName: 'deck_sub_child_1',
      requestId: 'presets-participant',
      presets: [{
        name: 'MiniMax Owner Preset',
        env: {
          ANTHROPIC_API_KEY: 'owner-secret',
          ANTHROPIC_BASE_URL: 'https://private.example',
          ANTHROPIC_MODEL: 'MiniMax-M2.7',
        },
        availableModels: [{ id: 'MiniMax-M2.7', name: 'MiniMax 2.7' }],
        initMessage: 'private owner prompt',
        modelDiscoveryError: 'private endpoint detail',
      }],
    }));
    await flushAsync();

    expect(participant.sentJson).toContainEqual({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      sessionName: 'deck_sub_child_1',
      requestId: 'presets-participant',
      presets: [{
        name: 'MiniMax Owner Preset',
        env: {},
        defaultModel: 'MiniMax-M2.7',
        availableModels: [{ id: 'MiniMax-M2.7', name: 'MiniMax 2.7' }],
      }],
    });
    expect(JSON.stringify(participant.sentJson)).not.toContain('owner-secret');
    expect(JSON.stringify(participant.sentJson)).not.toContain('private.example');
    expect(JSON.stringify(participant.sentJson)).not.toContain('private owner prompt');
    expect(viewer.sentJson.some((msg) => msg.type === CC_PRESET_MSG.LIST_RESPONSE)).toBe(false);
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ actionType: 'session.send', decision: 'accepted', actorUserId: 'participant-user' }),
      expect.objectContaining({ actionType: 'session.send', decision: 'rejected', actorUserId: 'participant-user', reason: SHARE_REASONS.DIRECT_SURFACE_DENIED }),
      expect.objectContaining({ actionType: 'session.send', decision: 'rejected', actorUserId: 'viewer-user', reason: SHARE_REASONS.ROLE_DENIED }),
    ]));
  });

  it('treats a shared main tab as covering its existing child sub-sessions over WS', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const db = makeDb('transport', [], {
      subSessions: [{ id: 'child_1', parent_session: 'deck_proj_brain' }],
    });
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    await flushAsync();

    shared.emit('message', JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-child',
      sessionName: 'deck_sub_child_1',
      text: 'hello child',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'session.send',
        commandId: 'cmd-child',
        sessionName: 'deck_sub_child_1',
        sharedActor: expect.objectContaining({ actorUserId: 'shared-user' }),
      }),
    ]));

    shared.emit('message', JSON.stringify({
      type: TRANSPORT_MSG.CHAT_SUBSCRIBE,
      sessionId: 'deck_sub_child_1',
    }));
    await flushAsync();
    shared.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: 'chat.delta',
      sessionId: 'deck_sub_child_1',
      text: 'child output',
    }));
    await flushAsync();

    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'chat.delta',
        sessionId: 'deck_sub_child_1',
        text: 'child output',
      }),
    ]));

    const requestId = 'shared-child-history';
    shared.sent.length = 0;
    shared.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      requestId,
      sessionName: 'deck_sub_child_1',
      limit: 50,
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: TIMELINE_MESSAGES.HISTORY_REQUEST,
        requestId,
        sessionName: 'deck_sub_child_1',
      }),
    ]));

    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId,
      sessionName: 'deck_sub_child_1',
      epoch: 1,
      events: [{ eventId: 'child-history-1', sessionId: 'deck_sub_child_1', ts: 1, type: 'assistant.text', payload: { text: 'history' } }],
    }));
    await flushAsync();
    await flushAsync();

    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: TIMELINE_MESSAGES.HISTORY,
        requestId,
        sessionName: 'deck_sub_child_1',
        events: [expect.objectContaining({ eventId: 'child-history-1' })],
      }),
    ]));

    daemon.sent.length = 0;
    shared.sent.length = 0;
    shared.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      requestId: 'outside-history',
      sessionName: 'deck_sub_outside',
    }));
    await flushAsync();

    expect(daemon.sentJson.some((msg) => msg.requestId === 'outside-history')).toBe(false);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: TIMELINE_MESSAGES.HISTORY_REQUEST,
        requestId: 'outside-history',
      }),
    ]));
  });

  it('validates share-scoped P2P routing extras before participant session.send forwarding', async () => {
    const bridge = WsBridge.get(serverId);
    const tabTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async ({ target: requested }) => coverage(requested, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);
    await flushAsync();
    daemon.sent.length = 0;

    const tabShare = new MockWs();
    bridge.handleShareBrowserConnection(tabShare as never, 'tab-user', makeDb(), {
      ticketId: 'share-ticket-tab',
      target: tabTarget,
      snapshot: coverage(tabTarget, 'participant', now),
    });

    tabShare.emit('message', JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-p2p-outside',
      sessionName: 'deck_proj_brain',
      text: 'dispatch outside',
      p2pAtTargets: [{ session: 'deck_other_brain', mode: 'review' }],
    }));
    await flushAsync();
    tabShare.emit('message', JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-p2p-implicit',
      sessionName: 'deck_proj_brain',
      text: 'implicit team',
      p2pMode: 'review',
    }));
    await flushAsync();

    expect(tabShare.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'command.failed', commandId: 'cmd-p2p-outside', reason: SHARE_REASONS.DIRECT_SURFACE_DENIED }),
      expect.objectContaining({ type: 'command.failed', commandId: 'cmd-p2p-implicit', reason: SHARE_REASONS.DIRECT_SURFACE_DENIED }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.commandId === 'cmd-p2p-outside' || msg.commandId === 'cmd-p2p-implicit')).toBe(false);

    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const serverShare = new MockWs();
    bridge.handleShareBrowserConnection(serverShare as never, 'server-user', makeDb(), {
      ticketId: 'share-ticket-server',
      target: serverTarget,
      snapshot: coverage(serverTarget, 'participant', now),
    });
    serverShare.emit('message', JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-p2p-server',
      sessionName: 'deck_proj_brain',
      text: 'server-wide team',
      p2pMode: 'review',
    }));
    await flushAsync();
    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'session.send', commandId: 'cmd-p2p-server', p2pMode: 'review' }),
    ]));

    tabShare.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.RUN_STARTED,
      runId: 'run-covered',
      session: 'deck_proj_brain',
    }));
    await flushAsync();
    expect(tabShare.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: P2P_WORKFLOW_MSG.RUN_STARTED, runId: 'run-covered' }),
    ]));

    tabShare.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.RUN_STARTED,
      runId: 'run-outside',
      session: 'deck_other_brain',
    }));
    await flushAsync();
    expect(tabShare.sentJson.some((msg) => msg.type === P2P_WORKFLOW_MSG.RUN_STARTED)).toBe(false);

    tabShare.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.RUN_UPDATE,
      run: {
        id: 'run-update-covered',
        shareScope: { target: tabTarget },
      },
    }));
    await flushAsync();
    expect(tabShare.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: P2P_WORKFLOW_MSG.RUN_UPDATE }),
    ]));

    tabShare.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.RUN_UPDATE,
      run: {
        id: 'run-update-outside',
        shareScope: { target: { kind: 'main', serverId, sessionName: 'deck_other_brain' } },
      },
    }));
    await flushAsync();
    expect(tabShare.sentJson.some((msg) => msg.type === P2P_WORKFLOW_MSG.RUN_UPDATE)).toBe(false);
  });

  it('allows share participants to start scoped Team discussions and filters scoped discussion broadcasts', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const otherTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_other_brain' };
    const auditRows: AuditInsert[] = [];
    bridge.setShareCoverageResolverForTests(async ({ target: requested }) => (
      coverage(requested, requested.kind === 'main' && requested.sessionName === 'deck_viewer_brain' ? 'viewer' : 'participant', now)
    ));
    const db = makeDb(null, auditRows);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    const otherShared = new MockWs();
    bridge.handleShareBrowserConnection(otherShared as never, 'other-shared-user', db, {
      ticketId: 'share-ticket-2',
      target: otherTarget,
      snapshot: coverage(otherTarget, 'participant', now),
    });
    const member = new MockWs();
    bridge.handleBrowserConnection(member as never, 'member-user', db);

    shared.emit('message', JSON.stringify({
      type: 'discussion.start',
      requestId: 'disc-1',
      topic: 'Scoped discussion',
      cwd: '/tmp/project',
      participants: [
        { agentType: 'codex', roleId: 'review', sessionName: 'deck_proj_brain' },
        { agentType: 'codex', roleId: 'plan', sessionName: 'deck_proj_brain' },
      ],
      sharedActor: { actorUserId: 'spoofed' },
    }));
    await flushAsync();

    const forwarded = daemon.sentJson.find((msg) => msg.type === 'discussion.start');
    expect(forwarded).toMatchObject({
      requestId: 'disc-1',
      sharedActor: {
        actorUserId: 'shared-user',
        effectiveActorRole: 'participant',
        actionId: 'disc-1',
        origin: 'shared-tab',
      },
      shareScope: {
        target,
        primaryShareId: 'share-1',
      },
    });
    expect((forwarded?.participants as unknown[])).toHaveLength(2);
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorUserId: 'shared-user',
        effectiveActorRole: 'participant',
        targetKind: 'main',
        targetRef: 'deck_proj_brain',
        actionType: 'p2p.orchestration',
        decision: 'accepted',
        reason: null,
        actionId: 'disc-1',
      }),
    ]));

    shared.sent.length = 0;
    otherShared.sent.length = 0;
    member.sent.length = 0;
    daemon.emit('message', JSON.stringify({
      type: 'discussion.started',
      requestId: 'disc-1',
      discussionId: 'discussion-1',
      topic: 'Scoped discussion',
      maxRounds: 2,
      filePath: '',
      participants: [],
      sharedActor: forwarded?.sharedActor,
      shareScope: forwarded?.shareScope,
    }));
    await flushAsync();

    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'discussion.started', discussionId: 'discussion-1' }),
    ]));
    expect(member.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'discussion.started', discussionId: 'discussion-1' }),
    ]));
    expect(otherShared.sentJson.some((msg) => msg.type === 'discussion.started')).toBe(false);
  });

  it('allows participants to save only covered Team config and denies viewers or outside session entries', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const auditRows: AuditInsert[] = [];
    let role: 'viewer' | 'participant' = 'participant';
    bridge.setShareCoverageResolverForTests(async () => coverage(target, role, now));
    const db = makeDb(null, auditRows, {
      subSessions: [{ id: 'child_1', parent_session: 'deck_proj_brain' }],
    });
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', db, {
      ticketId: 'share-team-config',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    participant.emit('message', JSON.stringify({
      type: P2P_CONFIG_MSG.SAVE,
      requestId: 'team-config-covered',
      scopeSession: 'deck_proj_brain',
      config: {
        sessions: { deck_sub_child_1: { enabled: true, mode: 'review' } },
        rounds: 2,
      },
      sharedActor: { actorUserId: 'spoofed' },
      unexpected: 'drop-me',
    }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: P2P_CONFIG_MSG.SAVE,
        requestId: 'team-config-covered',
        scopeSession: 'deck_proj_brain',
        config: {
          sessions: { deck_sub_child_1: { enabled: true, mode: 'review' } },
          rounds: 2,
        },
      }),
    ]));
    const forwarded = daemon.sentJson.find((msg) => msg.requestId === 'team-config-covered');
    expect(forwarded).not.toHaveProperty('unexpected');
    expect(forwarded).not.toHaveProperty('sharedActor');
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorUserId: 'participant-user',
        actionType: 'p2p.orchestration',
        decision: 'accepted',
        actionId: 'team-config-covered',
      }),
    ]));

    daemon.sent.length = 0;
    participant.emit('message', JSON.stringify({
      type: P2P_CONFIG_MSG.SAVE,
      requestId: 'team-config-outside',
      scopeSession: 'deck_proj_brain',
      config: {
        sessions: { deck_other_worker: { enabled: true, mode: 'review' } },
        rounds: 1,
      },
    }));
    await flushAsync();
    expect(participant.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: P2P_CONFIG_MSG.SAVE,
      }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.requestId === 'team-config-outside')).toBe(false);

    participant.emit('message', JSON.stringify({
      type: P2P_CONFIG_MSG.SAVE,
      requestId: 'team-config-nested-outside',
      scopeSession: 'deck_proj_brain',
      config: {
        sessions: {},
        rounds: 1,
        workflowDraft: {
          participants: [{ sessionName: 'deck_other_worker' }],
        },
      },
    }));
    await flushAsync();
    expect(participant.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: P2P_CONFIG_MSG.SAVE,
        requestId: 'team-config-nested-outside',
      }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.requestId === 'team-config-nested-outside')).toBe(false);

    role = 'viewer';
    now += 1;
    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', db, {
      ticketId: 'share-team-config-viewer',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    viewer.emit('message', JSON.stringify({
      type: P2P_CONFIG_MSG.SAVE,
      requestId: 'team-config-viewer',
      scopeSession: 'deck_proj_brain',
      config: { sessions: {}, rounds: 1 },
    }));
    await flushAsync();
    expect(viewer.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.ROLE_DENIED,
        originalType: P2P_CONFIG_MSG.SAVE,
      }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.requestId === 'team-config-viewer')).toBe(false);
  });

  it('denies viewer and out-of-scope share Team discussion starts before daemon forwarding', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const auditRows: AuditInsert[] = [];
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const db = makeDb(null, auditRows);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'viewer-user', db, {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    viewer.emit('message', JSON.stringify({
      type: 'discussion.start',
      requestId: 'disc-viewer',
      topic: 'Denied viewer discussion',
      cwd: '/tmp/project',
      participants: [
        { agentType: 'codex', roleId: 'review', sessionName: 'deck_proj_brain' },
        { agentType: 'codex', roleId: 'plan' },
      ],
    }));
    await flushAsync();
    expect(viewer.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.ROLE_DENIED, originalType: 'discussion.start' }),
    ]));
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorUserId: 'viewer-user',
        actionType: 'p2p.orchestration',
        decision: 'rejected',
        reason: SHARE_REASONS.ROLE_DENIED,
        actionId: 'disc-viewer',
      }),
    ]));

    now += 1;
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-user', db, {
      ticketId: 'share-ticket-2',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    participant.emit('message', JSON.stringify({
      type: 'discussion.start',
      requestId: 'disc-outside',
      topic: 'Outside target',
      cwd: '/tmp/project',
      participants: [
        { agentType: 'codex', roleId: 'review', sessionName: 'deck_other_brain' },
        { agentType: 'codex', roleId: 'plan' },
      ],
    }));
    await flushAsync();
    expect(participant.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: SHARE_REASONS.DIRECT_SURFACE_DENIED, originalType: 'discussion.start' }),
    ]));
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorUserId: 'participant-user',
        actionType: 'p2p.orchestration',
        decision: 'rejected',
        reason: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        actionId: 'disc-outside',
      }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.type === 'discussion.start')).toBe(false);
  });

  it('rate-limits share participant sends by per-actor pending depth before daemon forwarding', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const auditRows: AuditInsert[] = [];
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const db = makeDb(null, auditRows);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    for (let index = 0; index < 11; index += 1) {
      shared.emit('message', JSON.stringify({
        type: 'session.send',
        commandId: `cmd-${index}`,
        sessionName: 'deck_proj_brain',
        text: `message ${index}`,
      }));
      await flushAsync();
    }

    expect(daemon.sentJson.filter((msg) => msg.type === 'session.send')).toHaveLength(10);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'command.failed',
        commandId: 'cmd-10',
        reason: SHARE_REASONS.RATE_LIMITED,
      }),
    ]));
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorUserId: 'shared-user',
        targetKind: 'main',
        targetRef: 'deck_proj_brain',
        actionType: 'session.send',
        decision: 'accepted',
        reason: null,
        actionId: 'cmd-0',
      }),
      expect.objectContaining({
        actorUserId: 'shared-user',
        targetKind: 'main',
        targetRef: 'deck_proj_brain',
        actionType: 'session.send',
        decision: 'rejected',
        reason: SHARE_REASONS.RATE_LIMITED,
        actionId: 'cmd-10',
      }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.commandId === 'cmd-10')).toBe(false);
  });

  it('rate-limits share participant cancel attempts separately from sends', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const auditRows: AuditInsert[] = [];
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const db = makeDb('transport', auditRows);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_proj_brain', runtimeType: 'transport' }],
    }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', db, {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    shared.emit('message', JSON.stringify({ type: 'session.send', commandId: 'cmd-active', sessionName: 'deck_proj_brain', text: 'run' }));
    await flushAsync();

    for (let index = 0; index < 11; index += 1) {
      shared.emit('message', JSON.stringify({
        type: 'session.cancel',
        commandId: `cancel-${index}`,
        sessionName: 'deck_proj_brain',
        observedDispatchId: 'cmd-active',
      }));
      await flushAsync();
    }

    expect(daemon.sentJson.filter((msg) => msg.type === 'session.cancel')).toHaveLength(10);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'command.failed',
        commandId: 'cancel-10',
        reason: SHARE_REASONS.RATE_LIMITED,
      }),
    ]));
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorUserId: 'shared-user',
        targetKind: 'main',
        targetRef: 'deck_proj_brain',
        actionType: 'session.cancel',
        decision: 'accepted',
        reason: null,
        actionId: 'cancel-0',
      }),
      expect.objectContaining({
        actorUserId: 'shared-user',
        targetKind: 'main',
        targetRef: 'deck_proj_brain',
        actionType: 'session.cancel',
        decision: 'rejected',
        reason: SHARE_REASONS.RATE_LIMITED,
        actionId: 'cancel-10',
      }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.commandId === 'cancel-10')).toBe(false);
  });

  it('enforces transport cancel observedDispatchId and process cancel unsupported', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_proj_brain', runtimeType: 'transport' }],
    }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    shared.emit('message', JSON.stringify({ type: 'session.send', commandId: 'cmd-active', sessionName: 'deck_proj_brain', text: 'run' }));
    await flushAsync();

    shared.emit('message', JSON.stringify({ type: 'session.cancel', commandId: 'cancel-stale', sessionName: 'deck_proj_brain', observedDispatchId: 'wrong' }));
    await flushAsync();
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'command.failed', commandId: 'cancel-stale', reason: SHARE_REASONS.DISPATCH_CHANGED, activeDispatchId: 'cmd-active' }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.commandId === 'cancel-stale')).toBe(false);

    shared.emit('message', JSON.stringify({ type: 'session.cancel', commandId: 'cancel-ok', sessionName: 'deck_proj_brain', observedDispatchId: 'cmd-active' }));
    await flushAsync();
    expect(daemon.sentJson.some((msg) => msg.type === 'session.cancel' && msg.commandId === 'cancel-ok')).toBe(true);

    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [{ name: 'deck_proj_brain', runtimeType: 'process' }],
    }));
    await flushAsync();
    shared.emit('message', JSON.stringify({ type: 'session.cancel', commandId: 'cancel-process', sessionName: 'deck_proj_brain', observedDispatchId: 'cmd-active' }));
    await flushAsync();
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'command.failed', commandId: 'cancel-process', reason: SHARE_REASONS.CANCEL_UNSUPPORTED }),
    ]));
  });

  it('sweeps expired share sockets and stops later delivery', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    let live = true;
    bridge.setShareCoverageResolverForTests(async () => live ? coverage(target, 'viewer', now, now + 10) : null);
    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'viewer', now, now + 10),
    });

    now += 11;
    live = false;
    await bridge.sweepShareSocketsForTests();

    expect(shared.closed).toBe(true);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'share.teardown', reason: SHARE_REASONS.EXPIRED }),
    ]));
  });

  it('rejects stale share commands after revoke or target deletion before daemon forwarding', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    let liveCoverage: EffectiveCoverage | null = coverage(target, 'participant', now);
    bridge.setShareCoverageResolverForTests(async () => liveCoverage);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb('transport'), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb('transport'), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    liveCoverage = null;
    shared.emit('message', JSON.stringify({ type: 'session.send', commandId: 'cmd-after-revoke', sessionName: 'deck_proj_brain', text: 'run' }));
    await flushAsync();

    expect(shared.closed).toBe(true);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'command.failed', commandId: 'cmd-after-revoke', reason: SHARE_REASONS.REVOKED }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.commandId === 'cmd-after-revoke')).toBe(false);
  });

  it('rejects stale share commands after role downgrade without closing the socket', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    let liveCoverage = coverage(target, 'participant', now);
    bridge.setShareCoverageResolverForTests(async () => liveCoverage);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb('transport'), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb('transport'), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    liveCoverage = coverage(target, 'viewer', now);
    shared.emit('message', JSON.stringify({ type: 'session.send', commandId: 'cmd-after-downgrade', sessionName: 'deck_proj_brain', text: 'run' }));
    await flushAsync();

    expect(shared.closed).toBe(false);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'share.role_changed', reason: SHARE_REASONS.ROLE_CHANGED, effectiveRole: 'viewer' }),
      expect.objectContaining({ type: 'command.failed', commandId: 'cmd-after-downgrade', reason: SHARE_REASONS.ROLE_DENIED }),
    ]));
    expect(daemon.sentJson.some((msg) => msg.commandId === 'cmd-after-downgrade')).toBe(false);
  });

  it('proactively revalidates share sockets for manager-driven role changes and revokes', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    let liveCoverage: EffectiveCoverage | null = coverage(target, 'participant', now);
    bridge.setShareCoverageResolverForTests(async () => liveCoverage);
    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb('transport'), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    liveCoverage = coverage(target, 'viewer', now);
    await bridge.revalidateShareSocketsForUser('shared-user');

    expect(shared.closed).toBe(false);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'share.role_changed', reason: SHARE_REASONS.ROLE_CHANGED, effectiveRole: 'viewer' }),
    ]));

    liveCoverage = null;
    await bridge.revalidateShareSocketsForUser('shared-user');

    expect(shared.closed).toBe(true);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'share.teardown', reason: SHARE_REASONS.REVOKED }),
    ]));
  });

  it('proactively revalidates only sockets covered by a deleted concrete target', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const otherTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_other_brain' };
    const live = new Map<string, EffectiveCoverage | null>([
      [shareTargetKey(target), coverage(target, 'participant', now)],
      [shareTargetKey(otherTarget), coverage(otherTarget, 'participant', now)],
    ]);
    bridge.setShareCoverageResolverForTests(async ({ target: requested }) => live.get(shareTargetKey(requested)) ?? null);

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb('transport'), {
      ticketId: 'share-ticket-1',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    const otherShared = new MockWs();
    bridge.handleShareBrowserConnection(otherShared as never, 'other-shared-user', makeDb('transport'), {
      ticketId: 'share-ticket-2',
      target: otherTarget,
      snapshot: coverage(otherTarget, 'participant', now),
    });

    live.set(shareTargetKey(target), null);
    await bridge.revalidateShareSocketsForTarget(target);

    expect(shared.closed).toBe(true);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'share.teardown', reason: SHARE_REASONS.REVOKED }),
    ]));
    expect(otherShared.closed).toBe(false);
    expect(otherShared.sentJson.some((msg) => msg.type === 'share.teardown')).toBe(false);
  });

  it('stops an idle shared terminal stream on expiry sweep within the bridge interval', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    let liveCoverage: EffectiveCoverage | null = coverage(target, 'viewer', now, now + 30_000);
    bridge.setShareCoverageResolverForTests(async () => liveCoverage);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-user', makeDb(), {
      ticketId: 'share-ticket-terminal',
      target,
      snapshot: coverage(target, 'viewer', now, now + 30_000),
    });
    shared.emit('message', JSON.stringify({ type: 'terminal.subscribe', session: 'deck_proj_brain', raw: true }));
    await flushAsync();

    daemon.emit('message', JSON.stringify({ type: 'terminal_update', diff: { sessionName: 'deck_proj_brain', text: 'after invite' } }));
    await flushAsync();
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'terminal.diff', diff: expect.objectContaining({ text: 'after invite' }) }),
    ]));

    shared.sent.length = 0;
    daemon.sent.length = 0;
    now += 30_000;
    liveCoverage = null;
    await bridge.sweepShareSocketsForTests();

    expect(shared.closed).toBe(true);
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'share.teardown', reason: SHARE_REASONS.EXPIRED }),
    ]));
    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'terminal.unsubscribe', session: 'deck_proj_brain' }),
    ]));

    shared.sent.length = 0;
    daemon.emit('message', JSON.stringify({ type: 'terminal_update', diff: { sessionName: 'deck_proj_brain', text: 'too late' } }));
    await flushAsync();
    expect(shared.sentJson.some((msg) => msg.type === 'terminal.diff')).toBe(false);
  });

  it('does not apply share direct-surface denials to ordinary member sockets', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const member = new MockWs();
    bridge.handleBrowserConnection(member as never, 'member-user', makeDb());
    member.emit('message', JSON.stringify({ type: 'session.resize', sessionName: 'deck_proj_brain', cols: 120, rows: 30 }));
    member.emit('message', JSON.stringify({ type: 'fs.ls', requestId: 'member-fs-ls', path: '/repo' }));
    member.emit('message', JSON.stringify({ type: 'fs.git_status', requestId: 'member-git-status', projectDir: '/repo' }));
    await flushAsync();

    expect(member.sentJson.some((msg) => msg.code === SHARE_REASONS.DIRECT_SURFACE_DENIED)).toBe(false);
    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'session.resize', sessionName: 'deck_proj_brain', cols: 120, rows: 30 }),
      expect.objectContaining({ type: 'fs.ls', requestId: 'member-fs-ls', path: '/repo' }),
      expect.objectContaining({ type: 'fs.git_status', requestId: 'member-git-status', projectDir: '/repo' }),
    ]));
  });

  it('allows covered viewer/participant timeline.subscribe and timeline.unsubscribe in full and summary modes with share redaction', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'viewer', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const viewerSummary = new MockWs();
    bridge.handleShareBrowserConnection(viewerSummary as never, 'shared-viewer-summary', makeDb(), {
      ticketId: 'share-ticket-tl-summary',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    const viewerFull = new MockWs();
    bridge.handleShareBrowserConnection(viewerFull as never, 'shared-viewer-full', makeDb(), {
      ticketId: 'share-ticket-tl-full',
      target,
      snapshot: coverage(target, 'viewer', now),
    });

    viewerSummary.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_proj_brain',
      mode: 'summary',
    }));
    viewerFull.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_proj_brain',
      mode: 'full',
    }));
    await flushAsync();
    await flushAsync();

    expect(viewerSummary.sentJson.some((msg) => msg.type === 'error')).toBe(false);
    expect(viewerFull.sentJson.some((msg) => msg.type === 'error')).toBe(false);
    expect(daemon.sentJson.some((msg) => msg.type === TIMELINE_MESSAGES.SUBSCRIBE)).toBe(false);

    // 1. Streaming assistant delta: full receives it, summary drops it
    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-stream-1',
        sessionId: 'deck_proj_brain',
        seq: 1,
        epoch: 1,
        ts: now + 1,
        type: 'assistant.text',
        payload: { text: 'streaming chunk', streaming: true },
      },
    }));
    // 2. Final assistant text + 3. Tool result (summarized in summary mode) + 4. Private pair event (redacted for viewer)
    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-tool-2',
        sessionId: 'deck_proj_brain',
        seq: 2,
        epoch: 1,
        ts: now + 2,
        type: 'tool.result',
        payload: { name: 'bash', status: 'ok', output: 'A'.repeat(300) },
      },
    }));
    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-pair-3',
        sessionId: 'deck_proj_brain',
        seq: 3,
        epoch: 1,
        ts: now + 3,
        type: TASK_PAIR_TIMELINE_EVENT,
        payload: { taskId: 'tsk_secret', verb: 'DISPATCH', title: 'Secret Title', executorModel: 'secret-model' },
      },
    }));
    // 4. Uncovered session must never reach either viewer
    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-other-4',
        sessionId: 'deck_other_brain',
        seq: 1,
        epoch: 1,
        ts: now + 4,
        type: 'assistant.text',
        payload: { text: 'other session secret', streaming: false },
      },
    }));
    await flushAsync();
    await flushAsync();

    const fullEvents = viewerFull.sentJson
      .filter((msg) => msg.type === TIMELINE_MESSAGES.EVENT)
      .map((msg) => msg.event as Record<string, unknown>);
    expect(fullEvents.map((e) => e.eventId)).toEqual(['evt-stream-1', 'evt-tool-2', 'evt-pair-3']);
    const fullTool = fullEvents.find((e) => e.eventId === 'evt-tool-2') as { payload: Record<string, unknown> };
    expect(fullTool.payload.output).toBe('A'.repeat(300));
    const fullPair = fullEvents.find((e) => e.eventId === 'evt-pair-3') as { payload: Record<string, unknown> };
    expect(fullPair.payload.taskId).toBe('tsk_secret');
    expect(fullPair.payload).not.toHaveProperty('title');
    expect(fullPair.payload).not.toHaveProperty('executorModel');

    const summaryEvents = viewerSummary.sentJson
      .filter((msg) => msg.type === TIMELINE_MESSAGES.EVENT)
      .map((msg) => msg.event as Record<string, unknown>);
    expect(summaryEvents.map((e) => e.eventId)).toEqual(['evt-tool-2', 'evt-pair-3']);
    expect(summaryEvents[0]!.summary).toBe(true);
    expect(summaryEvents[0]!.detailAvailable).toBe(true);
    expect(((summaryEvents[0]!.payload as Record<string, unknown>).preview as Record<string, unknown>).output).toBe(`${'A'.repeat(256)}…`);
    const summaryPair = summaryEvents.find((e) => e.eventId === 'evt-pair-3') as { payload: Record<string, unknown> };
    expect(summaryPair.payload).not.toHaveProperty('title');
    expect(summaryPair.payload).not.toHaveProperty('executorModel');

    // Unsubscribe stops further live delivery without forwarding unsubscribe to daemon
    viewerFull.sent.length = 0;
    viewerFull.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.UNSUBSCRIBE,
      sessionName: 'deck_proj_brain',
    }));
    await flushAsync();
    expect(viewerFull.sentJson.some((msg) => msg.type === 'error')).toBe(false);
    expect(daemon.sentJson.some((msg) => msg.type === TIMELINE_MESSAGES.UNSUBSCRIBE)).toBe(false);

    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-after-unsub-5',
        sessionId: 'deck_proj_brain',
        seq: 4,
        epoch: 1,
        ts: now + 5,
        type: 'assistant.text',
        payload: { text: 'after unsubscribe', streaming: false },
      },
    }));
    await flushAsync();
    await flushAsync();
    expect(viewerFull.sentJson.some((msg) => msg.type === TIMELINE_MESSAGES.EVENT)).toBe(false);
  });

  it('denies timeline.subscribe/unsubscribe for uncovered sessions and revoked/expired shares', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'subsession', serverId, subSessionId: 'covered_sub' };
    let liveCoverage: EffectiveCoverage | null = coverage(target, 'participant', now, now + 60_000);
    bridge.setShareCoverageResolverForTests(async () => liveCoverage);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const shared = new MockWs();
    bridge.handleShareBrowserConnection(shared as never, 'shared-sub', makeDb(), {
      ticketId: 'share-ticket-sub-tl',
      target,
      snapshot: coverage(target, 'participant', now, now + 60_000),
    });

    shared.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_proj_brain',
      mode: 'full',
      requestId: 'uncovered-sub',
    }));
    shared.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.UNSUBSCRIBE,
      sessionName: 'deck_sub_other',
      requestId: 'uncovered-unsub',
    }));
    await flushAsync();

    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: TIMELINE_MESSAGES.SUBSCRIBE,
        requestId: 'uncovered-sub',
      }),
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: TIMELINE_MESSAGES.UNSUBSCRIBE,
        requestId: 'uncovered-unsub',
      }),
    ]));

    // Revoked share denies and closes socket once hot-path cache refreshes
    shared.sent.length = 0;
    liveCoverage = null;
    now += 5_000;
    shared.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_sub_covered_sub',
      mode: 'full',
      requestId: 'revoked-sub',
    }));
    await flushAsync();
    expect(shared.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.REVOKED,
        originalType: TIMELINE_MESSAGES.SUBSCRIBE,
        requestId: 'revoked-sub',
      }),
    ]));
    expect(shared.closed).toBe(true);

    // Expired share denies with SHARE_REASONS.EXPIRED and closes socket
    const expiredSocket = new MockWs();
    bridge.handleShareBrowserConnection(expiredSocket as never, 'shared-expired', makeDb(), {
      ticketId: 'share-ticket-expired-tl',
      target,
      snapshot: coverage(target, 'viewer', now, now + 10_000),
    });
    now += 10_000;
    expiredSocket.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_sub_covered_sub',
      mode: 'summary',
      requestId: 'expired-sub',
    }));
    await flushAsync();
    expect(expiredSocket.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.EXPIRED,
        originalType: TIMELINE_MESSAGES.SUBSCRIBE,
        requestId: 'expired-sub',
      }),
    ]));
    expect(expiredSocket.closed).toBe(true);
  });

  it('requires canonical non-blank sessionName across main/subsession/server viewer/participant timeline.subscribe and timeline.unsubscribe', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const scopes: Array<{ label: string; target: ShareTarget; canonicalSession: string }> = [
      { label: 'main', target: { kind: 'main', serverId, sessionName: 'deck_proj_brain' }, canonicalSession: 'deck_proj_brain' },
      { label: 'subsession', target: { kind: 'subsession', serverId, subSessionId: 'sub_cov' }, canonicalSession: 'deck_sub_sub_cov' },
      { label: 'server', target: { kind: 'server', serverId }, canonicalSession: 'deck_proj_brain' },
    ];
    const invalidPayloads: Array<{ caseName: string; fields: Record<string, unknown> }> = [
      { caseName: 'missing', fields: {} },
      { caseName: 'empty', fields: { sessionName: '' } },
      { caseName: 'whitespace', fields: { sessionName: '   ' } },
      { caseName: 'padded', fields: { sessionName: ' deck_proj_brain ' } },
      { caseName: 'number', fields: { sessionName: 123 } },
      { caseName: 'null', fields: { sessionName: null } },
      { caseName: 'alias-session', fields: { session: 'deck_proj_brain' } },
      { caseName: 'alias-sessionId', fields: { sessionId: 'deck_sub_sub_cov' } },
      { caseName: 'alias-parentSession', fields: { parentSession: 'deck_proj_brain' } },
    ];

    for (const scope of scopes) {
      for (const role of ['viewer', 'participant'] as const) {
        const snap = coverage(scope.target, role, now);
        bridge.setShareCoverageResolverForTests(async () => snap);
        const ws = new MockWs();
        bridge.handleShareBrowserConnection(ws as never, `shared-${scope.label}-${role}`, makeDb(), {
          ticketId: `ticket-${scope.label}-${role}`,
          target: scope.target,
          snapshot: snap,
        });

        for (const cmd of [TIMELINE_MESSAGES.SUBSCRIBE, TIMELINE_MESSAGES.UNSUBSCRIBE] as const) {
          for (const invalid of invalidPayloads) {
            const state = {
              userId: `shared-${scope.label}-${role}`,
              actorDisplayName: 'Shared',
              ticketId: `ticket-${scope.label}-${role}`,
              target: scope.target,
              snapshot: snap,
              connectedAt: now,
            };
            expect(evaluateShareCommand({
              msg: { type: cmd, ...invalid.fields, ...(cmd === TIMELINE_MESSAGES.SUBSCRIBE ? { mode: 'summary' } : {}) },
              state,
              now,
            })).toEqual({ allowed: false, reason: SHARE_REASONS.DIRECT_SURFACE_DENIED });

            const requestId = `${scope.label}-${role}-${cmd}-${invalid.caseName}`;
            ws.sent.length = 0;
            ws.emit('message', JSON.stringify({
              type: cmd,
              requestId,
              ...(cmd === TIMELINE_MESSAGES.SUBSCRIBE ? { mode: 'summary' } : {}),
              ...invalid.fields,
            }));
            await flushAsync();
            expect(ws.sentJson).toEqual(expect.arrayContaining([
              expect.objectContaining({
                type: 'error',
                code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
                originalType: cmd,
                requestId,
              }),
            ]));
          }
        }

        // Canonical non-blank sessionName works cleanly (subscribe + unsubscribe) on the same socket
        ws.sent.length = 0;
        ws.emit('message', JSON.stringify({
          type: TIMELINE_MESSAGES.SUBSCRIBE,
          sessionName: scope.canonicalSession,
          mode: 'summary',
        }));
        await flushAsync();
        expect(ws.sentJson.some((m) => m.type === 'error')).toBe(false);

        ws.emit('message', JSON.stringify({
          type: TIMELINE_MESSAGES.UNSUBSCRIBE,
          sessionName: scope.canonicalSession,
        }));
        await flushAsync();
        expect(ws.sentJson.some((m) => m.type === 'error')).toBe(false);
      }
    }

    expect(daemon.sentJson.some((m) => m.type === TIMELINE_MESSAGES.SUBSCRIBE || m.type === TIMELINE_MESSAGES.UNSUBSCRIBE)).toBe(false);
  });

  it('allows covered subsession participant timeline.subscribe (full and summary) and timeline.unsubscribe', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'subsession', serverId, subSessionId: 'part_sub' };
    bridge.setShareCoverageResolverForTests(async () => coverage(target, 'participant', now));
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const participantFull = new MockWs();
    bridge.handleShareBrowserConnection(participantFull as never, 'shared-part-full', makeDb(), {
      ticketId: 'ticket-part-full',
      target,
      snapshot: coverage(target, 'participant', now),
    });
    const participantSummary = new MockWs();
    bridge.handleShareBrowserConnection(participantSummary as never, 'shared-part-summary', makeDb(), {
      ticketId: 'ticket-part-summary',
      target,
      snapshot: coverage(target, 'participant', now),
    });

    participantFull.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_sub_part_sub',
      mode: 'full',
    }));
    participantSummary.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_sub_part_sub',
      mode: 'summary',
    }));
    await flushAsync();
    await flushAsync();

    expect(participantFull.sentJson.some((m) => m.type === 'error')).toBe(false);
    expect(participantSummary.sentJson.some((m) => m.type === 'error')).toBe(false);

    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-sub-stream',
        sessionId: 'deck_sub_part_sub',
        seq: 1,
        epoch: 1,
        ts: now + 1,
        type: 'assistant.text',
        payload: { text: 'delta', streaming: true },
      },
    }));
    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-sub-final',
        sessionId: 'deck_sub_part_sub',
        seq: 2,
        epoch: 1,
        ts: now + 2,
        type: 'assistant.text',
        payload: { text: 'done', streaming: false },
      },
    }));
    await flushAsync();
    await flushAsync();

    const fullIds = participantFull.sentJson
      .filter((m) => m.type === TIMELINE_MESSAGES.EVENT)
      .map((m) => (m.event as Record<string, unknown>).eventId);
    const summaryIds = participantSummary.sentJson
      .filter((m) => m.type === TIMELINE_MESSAGES.EVENT)
      .map((m) => (m.event as Record<string, unknown>).eventId);
    expect(fullIds).toEqual(['evt-sub-stream', 'evt-sub-final']);
    expect(summaryIds).toEqual(['evt-sub-final']);

    participantFull.sent.length = 0;
    participantFull.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.UNSUBSCRIBE,
      sessionName: 'deck_sub_part_sub',
    }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        eventId: 'evt-sub-after-unsub',
        sessionId: 'deck_sub_part_sub',
        seq: 3,
        epoch: 1,
        ts: now + 3,
        type: 'assistant.text',
        payload: { text: 'should not arrive', streaming: false },
      },
    }));
    await flushAsync();
    await flushAsync();

    expect(participantFull.sentJson.some((m) => m.type === TIMELINE_MESSAGES.EVENT)).toBe(false);
    expect(daemon.sentJson.some((m) => m.type === TIMELINE_MESSAGES.SUBSCRIBE || m.type === TIMELINE_MESSAGES.UNSUBSCRIBE)).toBe(false);
  });

  it('blocks browser WS capability.* frames in both isBrowserForbiddenDaemonCommandType and sendToDaemon while allowing server-originated capability dispatch', async () => {
    const { CAPABILITY_OPERATION_MSG, CAPABILITY_SYNC_MSG } = await import('../../shared/capability-management.js');
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    const db = makeDb(null, [], { ownerUserId: 'owner-user' });
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const browser = new MockWs();
    bridge.handleBrowserConnection(browser as never, 'member-user', db);
    await flushAsync();
    browser.sent.length = 0;

    browser.emit('message', JSON.stringify({
      type: CAPABILITY_OPERATION_MSG.INSTALL,
      requestId: 'cap-req-1',
      operationId: 'op-evil',
      ownerId: 'member-user',
      revision: 1,
    }));
    browser.emit('message', JSON.stringify({
      type: CAPABILITY_SYNC_MSG.REQUEST,
      requestId: 'cap-req-2',
    }));
    await flushAsync();

    expect(browser.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'error', code: 'server_only_command', originalType: CAPABILITY_OPERATION_MSG.INSTALL, requestId: 'cap-req-1' }),
      expect.objectContaining({ type: 'error', code: 'server_only_command', originalType: CAPABILITY_SYNC_MSG.REQUEST, requestId: 'cap-req-2' }),
    ]));
    expect(daemon.sentJson.some((m) => typeof m.type === 'string' && m.type.startsWith('capability.'))).toBe(false);

    // Generic sendToDaemon also drops capability.* frames unconditionally.
    bridge.sendToDaemon(JSON.stringify({ type: CAPABILITY_OPERATION_MSG.INSTALL, operationId: 'op-direct-bypass' }));
    await flushAsync();
    expect(daemon.sentJson.some((m) => m.operationId === 'op-direct-bypass')).toBe(false);

    // Legitimate server-originated capability route dispatch delivers directly to daemonWs.
    const ok = bridge.dispatchCapabilityInstall('owner-user', {
      type: CAPABILITY_OPERATION_MSG.INSTALL,
      operationId: 'op-legit',
      ownerId: 'owner-user',
      revision: 1,
      request: { kind: 'mcp', scope: 'local', source: { kind: 'url', value: 'https://example.com/mcp' } },
    } as never);
    expect(ok).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === CAPABILITY_OPERATION_MSG.INSTALL && m.operationId === 'op-legit')).toBe(true);
  });

  it('canonicalizes sessionName and strips client allowedRoot for non-server share fs.*/file.search frames while preserving whole-server picker', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, makeDb(), { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();

    // 1. Tab-share viewer using sessionId without sessionName + malicious allowedRoot
    const tabTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    bridge.setShareCoverageResolverForTests(async (params) => (
      params.target.kind === 'server'
        ? coverage({ kind: 'server', serverId }, 'participant', now)
        : coverage(tabTarget, params.userId.includes('part') ? 'participant' : 'viewer', now)
    ));

    const viewerWs = new MockWs();
    bridge.handleShareBrowserConnection(viewerWs as never, 'tab-viewer-user', makeDb(), {
      ticketId: 'tkt-tab-viewer',
      target: tabTarget,
      snapshot: coverage(tabTarget, 'viewer', now),
    });
    daemon.sent.length = 0;

    viewerWs.emit('message', JSON.stringify({
      type: 'fs.read',
      sessionId: 'deck_proj_brain',
      allowedRoot: '/etc',
      path: '/etc/passwd',
      requestId: 'fs-viewer-read-1',
    }));
    viewerWs.emit('message', JSON.stringify({
      type: 'file.search',
      parentSession: 'deck_proj_brain',
      allowedRoot: '/',
      projectDir: '/',
      query: 'secret',
      requestId: 'fs-viewer-search-1',
    }));
    await flushAsync();

    const readMsg = daemon.sentJson.find((m) => m.requestId === 'fs-viewer-read-1');
    expect(readMsg).toBeDefined();
    expect(readMsg?.sessionName).toBe('deck_proj_brain');
    expect(readMsg?.allowedRoot).toBeUndefined();
    expect((readMsg?.sharedActor as { origin?: string; effectiveActorRole?: string })?.origin).toBe('shared-tab');
    expect((readMsg?.sharedActor as { origin?: string; effectiveActorRole?: string })?.effectiveActorRole).toBe('viewer');

    const searchMsg = daemon.sentJson.find((m) => m.requestId === 'fs-viewer-search-1');
    expect(searchMsg).toBeDefined();
    expect(searchMsg?.sessionName).toBe('deck_proj_brain');
    expect(searchMsg?.allowedRoot).toBeUndefined();
    expect((searchMsg?.sharedActor as { origin?: string })?.origin).toBe('shared-tab');

    // 2. Tab-share participant using parentSession without sessionName + malicious allowedRoot
    const partWs = new MockWs();
    bridge.handleShareBrowserConnection(partWs as never, 'tab-part-user', makeDb(), {
      ticketId: 'tkt-tab-part',
      target: tabTarget,
      snapshot: coverage(tabTarget, 'participant', now),
    });
    daemon.sent.length = 0;

    partWs.emit('message', JSON.stringify({
      type: 'fs.write',
      parentSession: 'deck_proj_brain',
      allowedRoot: '/tmp',
      path: '/tmp/evil.txt',
      content: 'x',
      requestId: 'fs-part-write-1',
    }));
    await flushAsync();

    const writeMsg = daemon.sentJson.find((m) => m.requestId === 'fs-part-write-1');
    expect(writeMsg).toBeDefined();
    expect(writeMsg?.sessionName).toBe('deck_proj_brain');
    expect(writeMsg?.allowedRoot).toBeUndefined();
    expect((writeMsg?.sharedActor as { origin?: string; effectiveActorRole?: string })?.origin).toBe('shared-tab');

    // 3. Whole-server participant directory picker (targetless fs.ls) remains allowed
    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const serverPartWs = new MockWs();
    bridge.handleShareBrowserConnection(serverPartWs as never, 'srv-part-user', makeDb(), {
      ticketId: 'tkt-srv-part',
      target: serverTarget,
      snapshot: coverage(serverTarget, 'participant', now),
    });
    daemon.sent.length = 0;

    serverPartWs.emit('message', JSON.stringify({
      type: 'fs.ls',
      path: '~',
      requestId: 'fs-srv-picker-1',
    }));
    await flushAsync();
    expect(serverPartWs.sentJson.some((m) => m.type === 'error')).toBe(false);
    expect(daemon.sentJson.some((m) => m.requestId === 'fs-srv-picker-1')).toBe(true);
  });

  it('refreshes share covered sessions on live subsession.sync for covered children/removals while blocking execution clones and other-main subs', async () => {
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const subRows: Array<{ id: string; parent_session: string | null }> = [];
    const db = makeDb(null, [], { subSessions: subRows });
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-test-signing-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();

    const viewer = new MockWs();
    bridge.handleShareBrowserConnection(viewer as never, 'live-sub-viewer', db, {
      ticketId: 'live-sub-ticket',
      target,
      snapshot: coverage(target, 'viewer', now),
    });
    await flushAsync();
    viewer.sent.length = 0;

    // 1. Live subsession.sync creates covered child -> forwarded and added to coveredSessionNames
    subRows.push({ id: 'live_child', parent_session: 'deck_proj_brain' });
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'live_child',
      parentSession: 'deck_proj_brain',
      sessionType: 'codex-sdk',
      state: 'running',
      label: 'Live Child',
    }));
    await flushAsync();
    await flushAsync();
    expect(viewer.sentJson.some((m) => m.type === 'subsession.created' && m.id === 'live_child')).toBe(true);

    // 2. Live nested sub-session under live_child -> forwarded because live_child coverage refreshed
    subRows.push({ id: 'live_nested', parent_session: 'deck_sub_live_child' });
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'live_nested',
      parentSession: 'deck_sub_live_child',
      sessionType: 'shell',
      state: 'idle',
      label: 'Live Nested',
    }));
    await flushAsync();
    await flushAsync();
    expect(viewer.sentJson.some((m) => m.type === 'subsession.created' && m.id === 'live_nested')).toBe(true);

    // 3. Execution clone under covered main session must NEVER leak via live subsession.created
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'live_clone',
      parentSession: 'deck_proj_brain',
      sessionType: 'codex',
      executionCloneMetadata: { kind: 'execution_clone', parentRunId: 'run-clone-1' },
    }));
    await flushAsync();
    await flushAsync();
    expect(viewer.sentJson.some((m) => m.id === 'live_clone')).toBe(false);

    // 4. Unrelated main session's sub-session must NEVER leak
    subRows.push({ id: 'other_child', parent_session: 'deck_other_main' });
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'other_child',
      parentSession: 'deck_other_main',
      sessionType: 'shell',
    }));
    await flushAsync();
    await flushAsync();
    expect(viewer.sentJson.some((m) => m.id === 'other_child')).toBe(false);

    // 4b. Incognito sub-session under covered main session must NEVER leak via created or removed frames
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'incog_child',
      parentSession: 'deck_proj_brain',
      sessionType: 'codex-sdk',
      runtimeType: 'transport',
      requestedModel: 'gpt-6.2-astra',
      activeModel: 'gpt-6.2-astra',
      modelDisplay: 'gpt-6.2-astra',
      incognito: true,
    }));
    daemon.emit('message', JSON.stringify({
      type: 'subsession.closed',
      id: 'incog_child',
      sessionName: 'deck_sub_incog_child',
      incognito: true,
    }));
    await flushAsync();
    await flushAsync();
    expect(viewer.sentJson.some((m) => m.id === 'incog_child' || m.sessionName === 'deck_sub_incog_child')).toBe(false);

    // 5. subsession.removed for live_child (no parentSession on wire) reaches viewer because coverage refreshed
    daemon.emit('message', JSON.stringify({
      type: 'subsession.closed',
      id: 'live_child',
      sessionName: 'deck_sub_live_child',
    }));
    await flushAsync();
    await flushAsync();
    expect(viewer.sentJson.some((m) => m.type === 'subsession.removed' && m.id === 'live_child')).toBe(true);
  });

  it('blocks BOTH tab-share and whole-server-share participants from creating, starting, restarting, or sending input to shell/script sessions over WS', async () => {
    const now = Date.now();
    const daemon = new MockWs();
    const bridge = WsBridge.get(serverId);
    const subRows: Array<{ id: string; parent_session: string | null }> = [
      { id: 'sh1', parent_session: 'deck_proj_brain' },
      { id: 'sc1', parent_session: 'deck_proj_brain' },
    ];
    const db = makeDb(null, [], { subSessions: subRows });
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-shell-ws-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    emitTurnAuthorityHello(daemon, serverId, now);

    // Sync one LLM main session and two shell/script sub-sessions so targetAgentType is known.
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_proj_brain', project: 'proj', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
      ],
    }));
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'sh1',
      parentSession: 'deck_proj_brain',
      sessionType: 'shell',
      runtimeType: 'process',
      state: 'idle',
    }));
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'sc1',
      parentSession: 'deck_proj_brain',
      sessionType: 'script',
      runtimeType: 'process',
      state: 'idle',
    }));
    await flushAsync();

    const mainTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_brain' };
    const serverTarget: ShareTarget = { kind: 'server', serverId };

    for (const [label, target, cov] of [
      ['tab-share', mainTarget, coverage(mainTarget, 'participant', now)],
      ['server-share', serverTarget, { ...coverage(serverTarget, 'participant', now), serverParticipantAuthority: true }],
    ] as const) {
      bridge.setShareCoverageResolverForTests(async () => cov);
      const sock = new MockWs();
      bridge.handleShareBrowserConnection(sock as never, `participant-${label}`, db, {
        ticketId: `ticket-${label}`,
        target,
        snapshot: cov,
      });
      daemon.sent.length = 0;

      sock.sent.length = 0;

      // Shell/script commands now allowed within covered participant scope with stamped sharedActor
      sock.emit('message', JSON.stringify({ type: 'session.input', sessionName: 'deck_sub_sh1', data: 'whoami\r' }));
      sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_sub_sc1', text: 'ls', commandId: `send-${label}` }));
      sock.emit('message', JSON.stringify({ type: 'session.start', project: 'newsh', dir: '/tmp/newsh', agentType: 'shell' }));
      sock.emit('message', JSON.stringify({ type: 'session.restart', sessionName: 'deck_proj_brain', agentType: 'script' }));
      sock.emit('message', JSON.stringify({ type: 'subsession.start', id: `newsh_${label}`, sessionType: 'shell', parentSession: 'deck_proj_brain' }));
      sock.emit('message', JSON.stringify({ type: 'subsession.start', id: `newsc_${label}`, sessionType: 'script', parentSession: 'deck_proj_brain' }));
      sock.emit('message', JSON.stringify({ type: 'subsession.restart', sessionName: 'deck_sub_sh1' }));
      await flushAsync();

      const expectedOrigin = label === 'server-share' ? 'shared-server' : 'shared-tab';
      for (const cmdType of ['session.input', 'session.send', 'session.restart', 'subsession.start', 'subsession.restart']) {
        const relayed = daemon.sentJson.find((m) => m.type === cmdType);
        expect(relayed, `${label}:${cmdType}`).toBeDefined();
        expect(relayed?.sharedActor).toMatchObject({
          effectiveActorRole: 'participant',
          origin: expectedOrigin,
        });
      }
      if (label === 'server-share') {
        expect(daemon.sentJson.some((m) => m.type === 'session.start' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
      } else {
        expect(daemon.sentJson.some((m) => m.type === 'session.start')).toBe(false);
        expect(sock.sentJson.some((m) => m.type === 'error' && m.code === SHARE_REASONS.DIRECT_SURFACE_DENIED)).toBe(true);
      }

      // Permitted LLM session commands keep working normally and carry stamped sharedActor
      daemon.sent.length = 0;
      sock.sent.length = 0;
      sock.emit('message', JSON.stringify({
        type: 'session.input',
        sessionName: 'deck_proj_brain',
        data: '\x1b',
        sharedActor: { effectiveActorRole: 'owner' },
      }));
      sock.emit('message', JSON.stringify({
        type: 'subsession.start',
        id: `ok_${label}`,
        sessionType: 'codex-sdk',
        parentSession: 'deck_proj_brain',
        sharedActor: { effectiveActorRole: 'owner' },
      }));
      sock.emit('message', JSON.stringify({
        type: 'subsession.restart',
        sessionName: 'deck_proj_brain',
        parentSession: 'deck_proj_brain',
        agentType: 'claude-code-sdk',
      }));
      sock.emit('message', JSON.stringify({
        type: 'session.start',
        project: 'okllm',
        dir: '/tmp/okllm',
        agentType: 'claude-code-sdk',
        sharedActor: { effectiveActorRole: 'owner' },
      }));
      sock.emit('message', JSON.stringify({
        type: 'session.restart',
        sessionName: 'deck_proj_brain',
        agentType: 'claude-code',
      }));
      await flushAsync();
      const expectedCommands = label === 'server-share'
        ? ['session.input', 'subsession.start', 'subsession.restart', 'session.start', 'session.restart']
        : ['session.input', 'subsession.start', 'subsession.restart', 'session.restart'];
      for (const cmdType of expectedCommands) {
        const relayed = daemon.sentJson.find((m) => m.type === cmdType);
        expect(relayed, cmdType).toBeDefined();
        expect(relayed?.sharedActor).toMatchObject({
          effectiveActorRole: 'participant',
          origin: expectedOrigin,
        });
      }
    }

    // Viewer stays strictly read-only on shell/script commands
    const viewerCov = coverage(mainTarget, 'viewer', now);
    bridge.setShareCoverageResolverForTests(async () => viewerCov);
    const viewerSock = new MockWs();
    bridge.handleShareBrowserConnection(viewerSock as never, 'viewer-shell-deny', db, {
      ticketId: 'ticket-viewer-sh',
      target: mainTarget,
      snapshot: viewerCov,
    });
    daemon.sent.length = 0;
    viewerSock.emit('message', JSON.stringify({ type: 'session.input', sessionName: 'deck_sub_sh1', data: 'whoami\r' }));
    viewerSock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_sub_sc1', text: 'ls', commandId: 'viewer-send-sh' }));
    viewerSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'viewer_sh', sessionType: 'shell', parentSession: 'deck_proj_brain' }));
    await flushAsync();
    expect(daemon.sentJson).toHaveLength(0);
    expect(viewerSock.sentJson.some((m) => m.type === 'command.failed' && m.commandId === 'viewer-send-sh' && m.reason === SHARE_REASONS.ROLE_DENIED)).toBe(true);
    expect(viewerSock.sentJson.some((m) => m.type === 'error' && m.code === SHARE_REASONS.ROLE_DENIED)).toBe(true);
  });

  it('enforces canonical lifecycle target & server-known sub-session ownership for share participants without breaking authorized creates/restarts or incognito semantics', async () => {
    const now = Date.now();
    const daemon = new MockWs();
    const bridge = WsBridge.get(serverId);
    const subRows: Array<{ id: string; parent_session: string | null; closed_at?: number | null; execution_clone_metadata?: unknown }> = [
      { id: 'owned_db_sh', parent_session: 'deck_proj_alpha_brain' },
      { id: 'other_db_sh', parent_session: 'deck_other_brain' },
      { id: 'orphan_sub', parent_session: null },
    ];
    let throwSubSessionLookup = false;
    const baseDb = makeDb(null, [], { subSessions: subRows });
    const db = {
      ...baseDb,
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND closed_at IS NULL')) {
          return subRows.filter((r) => !r.closed_at && !r.execution_clone_metadata);
        }
        return (baseDb as { query: (s: string, p?: unknown[]) => Promise<unknown[]> }).query(sql, params);
      },
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM sub_sessions WHERE id = $1 AND server_id = $2')) {
          if (throwSubSessionLookup) throw new Error('db_lookup_error');
          const row = subRows.find((r) => r.id === params[0]);
          return row ? { id: row.id, parent_session: row.parent_session } : null;
        }
        return (baseDb as { queryOne: (s: string, p?: unknown[]) => Promise<unknown> }).queryOne(sql, params);
      },
    } as never;

    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-lifecycle-scope-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
      daemonId: serverId,
      capabilities: [SESSION_INCOGNITO_CAPABILITY],
      helloEpoch: 1,
      sentAt: now,
    }));
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_proj_alpha_brain', project: 'Proj Alpha', role: 'brain', state: 'idle', agentType: 'shell', runtimeType: 'process' },
        { name: 'deck_other_brain', project: 'other', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
      ],
    }));
    daemon.emit('message', JSON.stringify({
      type: 'subsession.sync',
      id: 'other_live_sh',
      parentSession: 'deck_other_brain',
      sessionType: 'shell',
      runtimeType: 'process',
      state: 'idle',
    }));
    await flushAsync();

    // Owner creates an existing incognito sub-session; share participants must not hijack its ID.
    const ownerWs = new MockWs();
    bridge.handleBrowserConnection(ownerWs as never, 'owner-user', db);
    ownerWs.emit('message', JSON.stringify({
      type: 'subsession.start',
      id: 'owner_incog',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_proj_alpha_brain',
      incognito: true,
    }));
    await flushAsync();
    expect(bridge.isIncognitoSessionName('deck_sub_owner_incog')).toBe(true);

    const mainTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_proj_alpha_brain' };
    const mainCov: EffectiveCoverage = {
      ...coverage(mainTarget, 'participant', now),
      coveredSessionNames: ['deck_proj_alpha_brain', 'deck_sub_owned_db_sh'],
    };
    bridge.setShareCoverageResolverForTests(async () => mainCov);
    const tabSock = new MockWs();
    bridge.handleShareBrowserConnection(tabSock as never, 'tab-participant-lifecycle', db, {
      ticketId: 'ticket-tab-lifecycle',
      target: mainTarget,
      snapshot: mainCov,
    });
    await flushAsync();
    daemon.sent.length = 0;
    tabSock.sent.length = 0;

    // 1) Bifurcated / out-of-scope lifecycle attempts MUST all be rejected cleanly without reaching daemon.
    const deniedPayloads: Array<Record<string, unknown>> = [
      // session.start spoofing covered sessionName while project resolves to uncovered deck_victim_brain
      { type: 'session.start', sessionName: 'deck_proj_alpha_brain', project: 'victim', agentType: 'shell' },
      // session.restart without sessionName (whole-project teardown+restart) is server-participant only
      { type: 'session.restart', project: 'Proj Alpha' },
      // session.restart spoofing `session` alias while restarting `project`
      { type: 'session.restart', session: 'deck_proj_alpha_brain', project: 'other' },
      // session.restart targeting uncovered session while smuggling covered project/parentSession
      { type: 'session.restart', sessionName: 'deck_other_brain', project: 'Proj Alpha' },
      // subsession.start spoofing covered sessionName while id/parentSession target uncovered session
      { type: 'subsession.start', id: 'victim_new', sessionName: 'deck_proj_alpha_brain', parentSession: 'deck_other_brain', sessionType: 'shell' },
      // subsession.start against DB-known existing subsession belonging to deck_other_brain with spoofed parentSession
      { type: 'subsession.start', id: 'other_db_sh', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' },
      // subsession.start against live-synced existing subsession belonging to deck_other_brain with spoofed parentSession
      { type: 'subsession.start', id: 'other_live_sh', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' },
      // subsession.start against existing subsession with null/unconfirmable parent ownership
      { type: 'subsession.start', id: 'orphan_sub', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' },
      // subsession.start against owner's existing incognito sub-session
      { type: 'subsession.start', id: 'owner_incog', sessionType: 'claude-code-sdk', parentSession: 'deck_proj_alpha_brain' },
      // subsession.start with non-canonical double-prefixed id
      { type: 'subsession.start', id: 'deck_sub_owned_db_sh', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' },
      // subsession.start creating a new subsession under an uncovered parent
      { type: 'subsession.start', id: 'new_uncovered_parent', sessionType: 'shell', parentSession: 'deck_other_brain' },
      // subsession.restart with mismatched id or spoofed session alias
      { type: 'subsession.restart', sessionName: 'deck_sub_owned_db_sh', id: 'other_db_sh' },
      { type: 'subsession.restart', sessionName: 'deck_sub_other_db_sh', session: 'deck_sub_owned_db_sh' },
      { type: 'subsession.restart', sessionName: 'deck_sub_owner_incog' },
    ];
    for (const payload of deniedPayloads) {
      tabSock.emit('message', JSON.stringify(payload));
    }
    await flushAsync();
    expect(daemon.sentJson).toEqual([]);
    expect(tabSock.sentJson.filter((m) => m.type === 'error' && m.code === SHARE_REASONS.DIRECT_SURFACE_DENIED)).toHaveLength(deniedPayloads.length);

    // DB lookup failure while resolving existing subsession ownership must fail closed
    throwSubSessionLookup = true;
    tabSock.sent.length = 0;
    tabSock.emit('message', JSON.stringify({
      type: 'subsession.start',
      id: 'maybe_db_sub',
      sessionType: 'shell',
      parentSession: 'deck_proj_alpha_brain',
    }));
    await flushAsync();
    expect(daemon.sentJson).toEqual([]);
    expect(tabSock.sentJson.some((m) => m.type === 'error' && m.code === SHARE_REASONS.DIRECT_SURFACE_DENIED)).toBe(true);
    throwSubSessionLookup = false;

    // 2) Authorized tab-share participant lifecycle operations forward exact validated canonical target
    tabSock.sent.length = 0;
    daemon.sent.length = 0;
    tabSock.emit('message', JSON.stringify({ type: 'session.start', project: 'Proj Alpha', agentType: 'shell' }));
    tabSock.emit('message', JSON.stringify({ type: 'session.restart', sessionName: 'deck_proj_alpha_brain', agentType: 'shell' }));
    tabSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'owned_db_sh', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' }));
    tabSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'new_tab_sh', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' }));
    tabSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'tab_incog_child', sessionType: 'claude-code-sdk', parentSession: 'deck_proj_alpha_brain', incognito: true }));
    tabSock.emit('message', JSON.stringify({ type: 'subsession.restart', sessionName: 'deck_sub_owned_db_sh' }));
    await flushAsync();

    expect(daemon.sentJson).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'session.start', project: 'Proj Alpha', sharedActor: expect.objectContaining({ origin: 'shared-tab', effectiveActorRole: 'participant' }) }),
      expect.objectContaining({ type: 'session.restart', sessionName: 'deck_proj_alpha_brain', sharedActor: expect.objectContaining({ origin: 'shared-tab' }) }),
      expect.objectContaining({ type: 'subsession.start', id: 'owned_db_sh', parentSession: 'deck_proj_alpha_brain', sharedActor: expect.objectContaining({ origin: 'shared-tab' }) }),
      expect.objectContaining({ type: 'subsession.start', id: 'new_tab_sh', parentSession: 'deck_proj_alpha_brain', sharedActor: expect.objectContaining({ origin: 'shared-tab' }) }),
      expect.objectContaining({ type: 'subsession.start', id: 'tab_incog_child', parentSession: 'deck_proj_alpha_brain', incognito: true, sharedActor: expect.objectContaining({ origin: 'shared-tab' }) }),
      expect.objectContaining({ type: 'subsession.restart', sessionName: 'deck_sub_owned_db_sh', sharedActor: expect.objectContaining({ origin: 'shared-tab' }) }),
    ]));
    expect(bridge.isIncognitoSessionName('deck_sub_tab_incog_child')).toBe(true);

    // 2b) Fresh 5s coverage cache window + immediate POST /sub-sessions persistence:
    // Both Shell and Agent subsession.start MUST refresh live coverage and succeed under covered parent,
    // while execution clones persisted under the same parent remain filtered and rejected.
    subRows.push(
      { id: 'post_created_sh', parent_session: 'deck_proj_alpha_brain' },
      { id: 'post_created_llm', parent_session: 'deck_proj_alpha_brain' },
      { id: 'post_created_clone', parent_session: 'deck_proj_alpha_brain', execution_clone_metadata: { parentRunId: 'run-1' } },
    );
    tabSock.sent.length = 0;
    daemon.sent.length = 0;
    tabSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'post_created_sh', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' }));
    tabSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'post_created_llm', sessionType: 'claude-code-sdk', parentSession: 'deck_proj_alpha_brain' }));
    tabSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'post_created_clone', sessionType: 'claude-code-sdk', parentSession: 'deck_proj_alpha_brain' }));
    await flushAsync();

    expect(daemon.sentJson).toEqual([
      expect.objectContaining({ type: 'subsession.start', id: 'post_created_sh', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain', sharedActor: expect.objectContaining({ origin: 'shared-tab', effectiveActorRole: 'participant' }) }),
      expect.objectContaining({ type: 'subsession.start', id: 'post_created_llm', sessionType: 'claude-code-sdk', parentSession: 'deck_proj_alpha_brain', sharedActor: expect.objectContaining({ origin: 'shared-tab', effectiveActorRole: 'participant' }) }),
    ]);
    expect(tabSock.sentJson.some((m) => m.type === 'error' && m.code === SHARE_REASONS.DIRECT_SURFACE_DENIED)).toBe(true);

    // 3) Whole-server participant allows project-level session.restart, yet still rejects mismatched targets & orphan sub-session
    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const serverCov: EffectiveCoverage = { ...coverage(serverTarget, 'participant', now), serverParticipantAuthority: true };
    bridge.setShareCoverageResolverForTests(async () => serverCov);
    const serverSock = new MockWs();
    bridge.handleShareBrowserConnection(serverSock as never, 'server-participant-lifecycle', db, {
      ticketId: 'ticket-srv-lifecycle',
      target: serverTarget,
      snapshot: serverCov,
    });
    await flushAsync();
    daemon.sent.length = 0;
    serverSock.sent.length = 0;

    serverSock.emit('message', JSON.stringify({ type: 'session.restart', project: 'other' }));
    serverSock.emit('message', JSON.stringify({ type: 'session.restart', project: 'other', session: 'deck_proj_alpha_brain' }));
    serverSock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'orphan_sub', sessionType: 'shell', parentSession: 'deck_proj_alpha_brain' }));
    await flushAsync();

    expect(daemon.sentJson).toEqual([
      expect.objectContaining({
        type: 'session.restart',
        project: 'other',
        sharedActor: expect.objectContaining({ origin: 'shared-server', effectiveActorRole: 'participant' }),
      }),
    ]);
    expect(serverSock.sentJson.filter((m) => m.type === 'error' && m.code === SHARE_REASONS.DIRECT_SURFACE_DENIED)).toHaveLength(2);
  });

  it('relays shell/script subsession.start, mixed-project session.restart, group-clone, P2P targets, and keeps cache invalidation fresh', async () => {
    const now = Date.now();
    const daemon = new MockWs();
    const bridge = WsBridge.get(serverId);
    const subRows: Array<{ id: string; parent_session: string | null; type?: string; closed_at?: number | null }> = [
      { id: 'sh1', parent_session: 'deck_proj_brain', type: 'shell', closed_at: null },
      { id: 'llm1', parent_session: 'deck_proj_brain', type: 'codex-sdk', closed_at: null },
      { id: 'mix_sh', parent_session: 'deck_mixproj_brain', type: 'script', closed_at: null },
    ];
    const baseDb = makeDb(null, [], { subSessions: subRows });
    const db = {
      ...baseDb,
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM server_shares')) {
          return [{
            target_kind: 'server',
            id: 'share-1',
            server_id: serverId,
            session_name: null,
            sub_session_id: null,
            target_user_id: 'participant-server-2',
            role: 'participant',
            created_by: 'owner-user',
            created_at: now - 1000,
            updated_at: now - 1000,
            expires_at: null,
            revoked_at: null,
          }];
        }
        if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND parent_session = $2')) {
          return subRows.filter((r) => r.parent_session === params[1] && !r.closed_at).map((r) => ({ id: r.id, type: r.type ?? 'codex-sdk' }));
        }
        if (sql.includes('FROM sessions WHERE server_id = $1 AND (project_name = $2')) {
          if (params[1] === 'mixproj') {
            return [
              { name: 'deck_mixproj_brain', agent_type: 'claude-code' },
              { name: 'deck_mixproj_w1', agent_type: 'shell' },
            ];
          }
          if (params[1] === 'purellm') {
            return [{ name: 'deck_purellm_brain', agent_type: 'claude-code' }];
          }
          return [];
        }
        return (baseDb as { query: (s: string, p?: unknown[]) => Promise<unknown[]> }).query(sql, params);
      },
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT EXISTS')) {
          return { exists: true };
        }
        if (sql.includes('actor_status')) {
          return { user_id: 'owner-user', owner_status: 'active', actor_status: 'active' };
        }
        if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND id = $2')) {
          const hit = subRows.find((r) => r.id === params[1]);
          return hit ? { agent_type: hit.type ?? null } : null;
        }
        if (sql.includes('FROM sessions WHERE server_id = $1 AND name = $2')) {
          if (params[1] === 'deck_proj_brain') return { agent_type: 'claude-code' };
          if (params[1] === 'deck_mixproj_brain') return { agent_type: 'claude-code' };
          if (params[1] === 'deck_purellm_brain') return { agent_type: 'claude-code' };
          if (params[1] === 'deck_shellmain_brain') return { agent_type: 'shell' };
        }
        return (baseDb as { queryOne: (s: string, p?: unknown[]) => Promise<unknown> }).queryOne(sql, params);
      },
    } as never;

    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-shell-ws-key-2' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
      daemonId: serverId,
      capabilities: [SESSION_GROUP_CLONE_CAPABILITY_V1, TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      helloEpoch: 1,
      sentAt: now,
    }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_proj_brain', project: 'proj', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_mixproj_brain', project: 'mixproj', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_mixproj_w1', project: 'mixproj', role: 'w1', state: 'idle', agentType: 'shell', runtimeType: 'process' },
        { name: 'deck_purellm_brain', project: 'purellm', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
      ],
    }));
    daemon.emit('message', JSON.stringify({ type: 'subsession.sync', id: 'sh1', parentSession: 'deck_proj_brain', sessionType: 'shell', runtimeType: 'process', state: 'idle' }));
    daemon.emit('message', JSON.stringify({ type: 'subsession.sync', id: 'llm1', parentSession: 'deck_proj_brain', sessionType: 'codex-sdk', runtimeType: 'transport', state: 'idle' }));
    await flushAsync();

    // Cache invalidation: updating DB type and invalidating refreshes resolveSessionAgentType cleanly
    expect(await bridge.resolveSessionAgentType('deck_sub_llm1')).toBe('codex-sdk');
    subRows[1]!.type = 'shell';
    bridge.invalidateSessionAgentTypeCache('deck_sub_llm1');
    expect(await bridge.resolveSessionAgentType('deck_sub_llm1')).toBe('shell');
    subRows[1]!.type = 'codex-sdk';
    bridge.invalidateSessionAgentTypeCache('deck_sub_llm1');
    expect(await bridge.resolveSessionAgentType('deck_sub_llm1')).toBe('codex-sdk');

    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const cov = { ...coverage(serverTarget, 'participant', now), serverParticipantAuthority: true };
    bridge.setShareCoverageResolverForTests(async () => cov);
    const sock = new MockWs();
    bridge.handleShareBrowserConnection(sock as never, 'participant-server-2', db, {
      ticketId: 'ticket-server-2',
      target: serverTarget,
      snapshot: cov,
    });
    daemon.sent.length = 0;

    // 1) Shell/script subsession.start, mixed-project restart, shell/mix group clone, and shell P2P sends all relay with stamped sharedActor
    sock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'sh1', sessionType: 'shell', parentSession: 'deck_proj_brain' }));
    sock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'dual1', agentType: 'claude-code-sdk', sessionType: 'script', parentSession: 'deck_proj_brain' }));
    sock.emit('message', JSON.stringify({ type: 'session.restart', project: 'mixproj' }));
    sock.emit('message', JSON.stringify({ type: SESSION_GROUP_CLONE_MSG.START, serverId, sourceMainSessionName: 'deck_mixproj_brain', idempotencyKey: 'clone-mix-1' }));
    sock.emit('message', JSON.stringify({ type: SESSION_GROUP_CLONE_MSG.START, serverId, sourceMainSessionName: 'deck_shellmain_brain', idempotencyKey: 'clone-sh-1' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_proj_brain', text: '@@discuss(deck_sub_sh1, audit)', commandId: 'p2p-text-sh' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_proj_brain', text: 'hi', p2pAtTargets: [{ session: 'deck_sub_sh1', mode: 'audit' }], commandId: 'p2p-at-sh' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_proj_brain', text: 'hi', p2pSessionConfig: { deck_sub_sh1: { enabled: true, mode: 'audit' } }, commandId: 'p2p-cfg-sh' }));
    await flushAsync();

    expect(daemon.sentJson.some((m) => m.type === 'subsession.start' && m.id === 'sh1' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'subsession.start' && m.id === 'dual1' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'session.restart' && m.project === 'mixproj' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === SESSION_GROUP_CLONE_MSG.START && m.sourceMainSessionName === 'deck_mixproj_brain' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === SESSION_GROUP_CLONE_MSG.START && m.sourceMainSessionName === 'deck_shellmain_brain' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    for (const cmdId of ['p2p-text-sh', 'p2p-at-sh', 'p2p-cfg-sh']) {
      expect(daemon.sentJson.some((m) => m.type === 'session.send' && m.commandId === cmdId && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    }

    // 2) Pure-LLM subsession.start, pure-LLM group-clone, and pure-LLM P2P send succeed with stamped sharedActor
    sock.emit('message', JSON.stringify({ type: 'subsession.start', id: 'llm_new', sessionType: 'codex-sdk', parentSession: 'deck_proj_brain' }));
    sock.emit('message', JSON.stringify({ type: SESSION_GROUP_CLONE_MSG.START, serverId, sourceMainSessionName: 'deck_purellm_brain', idempotencyKey: 'clone-llm-1' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_proj_brain', text: 'hi', p2pAtTargets: [{ session: 'deck_sub_llm1', mode: 'audit' }], commandId: 'p2p-llm-ok' }));
    await flushAsync();

    expect(daemon.sentJson.some((m) => m.type === 'subsession.start' && m.id === 'llm_new' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === SESSION_GROUP_CLONE_MSG.START && m.sourceMainSessionName === 'deck_purellm_brain' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'session.send' && m.commandId === 'p2p-llm-ok' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
  });

  it('fences stale in-flight DB reads on newer sync and allows whole-server participant shell/script restarts, inputs, group clones, and P2P sends', async () => {
    const now = Date.now();
    const daemon = new MockWs();
    const bridge = WsBridge.get(serverId);
    const subRows: Array<{ id: string; parent_session: string | null; type?: string; closed_at?: number | null }> = [
      { id: 'stoppedsh', parent_session: 'deck_stopshclone_brain', type: 'shell', closed_at: null },
      { id: 'okclone', parent_session: 'deck_stopshclone_brain', type: 'codex-sdk', closed_at: null },
      { id: 'mixbsh', parent_session: 'deck_mixbc_brain', type: 'shell', closed_at: null },
      { id: 'mixbllm', parent_session: 'deck_mixbc_brain', type: 'codex-sdk', closed_at: null },
      { id: 'purebllm', parent_session: 'deck_purebc_brain', type: 'codex-sdk', closed_at: null },
    ];
    let resolveInflightQuery!: (val: { agent_type: string | null } | null) => void;
    const inflightPromise = new Promise<{ agent_type: string | null } | null>((resolve) => {
      resolveInflightQuery = resolve;
    });

    const baseDb = makeDb(null, [], { subSessions: subRows });
    const db = {
      ...baseDb,
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM server_shares')) {
          return [{
            target_kind: 'server',
            id: 'share-1',
            server_id: serverId,
            session_name: null,
            sub_session_id: null,
            target_user_id: 'participant-server-3',
            role: 'participant',
            created_by: 'owner-user',
            created_at: now - 1000,
            updated_at: now - 1000,
            expires_at: null,
            revoked_at: null,
          }];
        }
        if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND parent_session = $2')) {
          return subRows.filter((r) => r.parent_session === params[1] && !r.closed_at).map((r) => ({ id: r.id, type: r.type ?? 'codex-sdk' }));
        }
        if (sql.includes('FROM sessions WHERE server_id = $1 AND (project_name = $2 OR project_name = $3)')) {
          if (params[1] === 'app' || params[2] === 'app') return [{ name: 'deck_app_brain', agent_type: 'claude-code', state: 'idle' }];
          if (params[1] === 'app_v2' || params[2] === 'app_v2') return [{ name: 'deck_app_v2_shell', agent_type: 'shell', state: 'idle' }];
          if (params[1] === 'mixbc') return [{ name: 'deck_mixbc_brain', agent_type: 'claude-code', state: 'idle' }];
          if (params[1] === 'purebc') return [{ name: 'deck_purebc_brain', agent_type: 'claude-code', state: 'idle' }];
          return [];
        }
        return (baseDb as { query: (s: string, p?: unknown[]) => Promise<unknown[]> }).query(sql, params);
      },
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT EXISTS')) return { exists: true };
        if (sql.includes('actor_status')) return { user_id: 'owner-user', owner_status: 'active', actor_status: 'active' };
        if (sql.includes('FROM sessions WHERE server_id = $1 AND name = $2') && params[1] === 'deck_inflight_brain') {
          if (sql.includes('project_name')) return { project_name: 'inflight' };
          return inflightPromise;
        }
        if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND id = $2')) {
          const hit = subRows.find((r) => r.id === params[1]);
          return hit ? { agent_type: hit.type ?? null } : null;
        }
        if (sql.includes('FROM sessions WHERE server_id = $1 AND name = $2')) {
          if (params[1] === 'deck_app_brain') return { agent_type: 'claude-code', project_name: 'app' };
          if (params[1] === 'deck_app_v2_shell') return { agent_type: 'shell', project_name: 'app_v2' };
          if (params[1] === 'deck_stopshclone_brain') return { agent_type: 'claude-code', project_name: 'stopshclone' };
          if (params[1] === 'deck_mixbc_brain') return { agent_type: 'claude-code', project_name: 'mixbc' };
          if (params[1] === 'deck_purebc_brain') return { agent_type: 'claude-code', project_name: 'purebc' };
        }
        return (baseDb as { queryOne: (s: string, p?: unknown[]) => Promise<unknown> }).queryOne(sql, params);
      },
    } as never;

    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-shell-ws-key-3' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
      daemonId: serverId,
      capabilities: [SESSION_GROUP_CLONE_CAPABILITY_V1, TURN_AUTHORITY_REVOKE_CAPABILITY_V1],
      helloEpoch: 1,
      sentAt: now,
    }));
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_app_brain', project: 'app', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_app_v2_shell', project: 'app_v2', role: 'w1', state: 'idle', agentType: 'shell', runtimeType: 'process' },
        { name: 'deck_stopshclone_brain', project: 'stopshclone', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_mixbc_brain', project: 'mixbc', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_purebc_brain', project: 'purebc', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
      ],
    }));
    daemon.emit('message', JSON.stringify({ type: 'subsession.sync', id: 'stoppedsh', parentSession: 'deck_stopshclone_brain', sessionType: 'shell', runtimeType: 'process', state: 'stopped' }));
    daemon.emit('message', JSON.stringify({ type: 'subsession.sync', id: 'okclone', parentSession: 'deck_stopshclone_brain', sessionType: 'codex-sdk', runtimeType: 'transport', state: 'idle' }));
    daemon.emit('message', JSON.stringify({ type: 'subsession.sync', id: 'mixbsh', parentSession: 'deck_mixbc_brain', sessionType: 'shell', runtimeType: 'process', state: 'idle' }));
    daemon.emit('message', JSON.stringify({ type: 'subsession.sync', id: 'mixbllm', parentSession: 'deck_mixbc_brain', sessionType: 'codex-sdk', runtimeType: 'transport', state: 'idle' }));
    daemon.emit('message', JSON.stringify({ type: 'subsession.sync', id: 'purebllm', parentSession: 'deck_purebc_brain', sessionType: 'codex-sdk', runtimeType: 'transport', state: 'idle' }));
    await flushAsync();

    // 1) In-flight DB read returning stale claude-code must NOT override newer session_list ('shell')
    const inflightResolvePromise = bridge.resolveSessionAgentType('deck_inflight_brain');
    await Promise.resolve();
    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_app_brain', project: 'app', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_app_v2_shell', project: 'app_v2', role: 'w1', state: 'idle', agentType: 'shell', runtimeType: 'process' },
        { name: 'deck_stopshclone_brain', project: 'stopshclone', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_mixbc_brain', project: 'mixbc', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_purebc_brain', project: 'purebc', role: 'brain', state: 'idle', agentType: 'claude-code', runtimeType: 'process' },
        { name: 'deck_inflight_brain', project: 'inflight', role: 'brain', state: 'idle', agentType: 'shell', runtimeType: 'process' },
      ],
    }));
    resolveInflightQuery({ agent_type: 'claude-code' });
    expect(await inflightResolvePromise).toBe('shell');

    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const cov = { ...coverage(serverTarget, 'participant', now), serverParticipantAuthority: true };
    bridge.setShareCoverageResolverForTests(async () => cov);
    const sock = new MockWs();
    bridge.handleShareBrowserConnection(sock as never, 'participant-server-3', db, {
      ticketId: 'ticket-server-3',
      target: serverTarget,
      snapshot: cov,
    });
    daemon.sent.length = 0;

    // 2) Same-prefix independent project: 'app' restarts cleanly while 'app_v2' is blocked; 'inflight' ('shell') is blocked
    sock.emit('message', JSON.stringify({ type: 'session.restart', project: 'app' }));
    sock.emit('message', JSON.stringify({ type: 'session.restart', project: 'app_v2' }));
    sock.emit('message', JSON.stringify({ type: 'session.input', sessionName: 'deck_inflight_brain', data: 'whoami\r' }));

    // 3) Group clone allows inactive stopped shell child under pure LLM group
    sock.emit('message', JSON.stringify({ type: SESSION_GROUP_CLONE_MSG.START, serverId, sourceMainSessionName: 'deck_stopshclone_brain', idempotencyKey: 'clone-stopped-sh' }));

    // 4) Unbounded P2P broadcasts (@@all / p2pMode / __all__) in mixed domain still relay with sharedActor so daemon excludes shell & delivers to LLM; explicit shell targets still reject
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_mixbc_brain', text: '@@all(audit)', commandId: 'bc-mix-all' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_mixbc_brain', text: 'hi', p2pMode: 'audit', commandId: 'bc-mix-mode' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_mixbc_brain', text: 'hi', p2pAtTargets: [{ session: '__all__', mode: 'audit' }], commandId: 'bc-mix-star' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_mixbc_brain', text: '@@discuss(deck_sub_mixbsh, audit)', commandId: 'bc-mix-named-text' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_mixbc_brain', text: 'hi', p2pAtTargets: [{ session: 'deck_sub_mixbsh', mode: 'audit' }], commandId: 'bc-mix-named-at' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_mixbc_brain', text: 'hi', p2pSessionConfig: { deck_sub_mixbsh: { enabled: true, mode: 'audit' } }, commandId: 'bc-mix-named-cfg' }));
    sock.emit('message', JSON.stringify({ type: 'session.send', sessionName: 'deck_purebc_brain', text: 'hi', p2pMode: 'audit', commandId: 'bc-pure-mode' }));
    await flushAsync();

    expect(daemon.sentJson.some((m) => m.type === 'session.restart' && m.project === 'app' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'session.restart' && m.project === 'app_v2' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'session.input' && m.sessionName === 'deck_inflight_brain' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === SESSION_GROUP_CLONE_MSG.START && m.sourceMainSessionName === 'deck_stopshclone_brain' && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    for (const cmdId of ['bc-mix-all', 'bc-mix-mode', 'bc-mix-star', 'bc-pure-mode', 'bc-mix-named-text', 'bc-mix-named-at', 'bc-mix-named-cfg']) {
      expect(daemon.sentJson.some((m) => m.type === 'session.send' && m.commandId === cmdId && (m.sharedActor as any)?.effectiveActorRole === 'participant')).toBe(true);
    }
  });

  it('forwards get_sessions from share sockets and delivers scoped session_list without leaking incognito sessions', async () => {
    const now = 1_800_000_000_000;
    const bridge = WsBridge.get(serverId);
    const db = makeDb();
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-get-sessions-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();

    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const mainTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_app_brain' };
    const serverParticipantCov = { ...coverage(serverTarget, 'participant', now), serverParticipantAuthority: true };
    const mainViewerCov = coverage(mainTarget, 'viewer', now);

    const serverSock = new MockWs();
    bridge.handleShareBrowserConnection(serverSock as never, 'participant-get-sessions', db, {
      ticketId: 'ticket-get-sessions-srv',
      target: serverTarget,
      snapshot: serverParticipantCov,
    });
    const mainSock = new MockWs();
    bridge.handleShareBrowserConnection(mainSock as never, 'viewer-get-sessions', db, {
      ticketId: 'ticket-get-sessions-main',
      target: mainTarget,
      snapshot: mainViewerCov,
    });

    daemon.sent.length = 0;
    serverSock.sent.length = 0;
    mainSock.sent.length = 0;

    bridge.setShareCoverageResolverForTests(async () => serverParticipantCov);
    serverSock.emit('message', JSON.stringify({ type: 'get_sessions' }));
    await flushAsync();

    bridge.setShareCoverageResolverForTests(async () => mainViewerCov);
    mainSock.emit('message', JSON.stringify({ type: 'get_sessions' }));
    await flushAsync();

    const forwardedGetSessions = daemon.sentJson.filter((m) => m.type === 'get_sessions');
    expect(forwardedGetSessions.length).toBe(2);
    expect(serverSock.sentJson.some((m) => m.type === 'error')).toBe(false);
    expect(mainSock.sentJson.some((m) => m.type === 'error')).toBe(false);

    daemon.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_app_brain', project: 'app', state: 'idle', agentType: 'claude-code' },
        { name: 'deck_second_brain', project: 'second', state: 'running', agentType: 'codex-sdk' },
        { name: 'deck_secret_brain', project: 'secret', state: 'running', agentType: 'claude-code-sdk', incognito: true },
      ],
    }));
    await flushAsync();

    const serverList = serverSock.sentJson.find((m) => m.type === 'session_list') as { sessions?: Array<{ name: string }> } | undefined;
    expect(serverList?.sessions?.map((s) => s.name)).toEqual(['deck_app_brain', 'deck_second_brain']);

    const mainList = mainSock.sentJson.find((m) => m.type === 'session_list') as { sessions?: Array<{ name: string }> } | undefined;
    expect(mainList?.sessions?.map((s) => s.name)).toEqual(['deck_app_brain']);
  });

  it('allows TRANSPORT_MSG.LIST_MODELS for all TRANSPORT_SESSION_AGENT_TYPES (including agy-sdk) while rejecting invalid/process agent types', async () => {
    const now = 1_800_000_000_000;
    const bridge = WsBridge.get(serverId);
    const target: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_agy_brain' };
    const participantCov = coverage(target, 'participant', now);
    bridge.setShareCoverageResolverForTests(async () => participantCov);
    const db = makeDb();
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-list-models-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();
    daemon.sent.length = 0;

    const participant = new MockWs();
    bridge.handleShareBrowserConnection(participant as never, 'participant-models', db, {
      ticketId: 'ticket-models-all',
      target,
      snapshot: participantCov,
    });

    for (const agentType of TRANSPORT_SESSION_AGENT_TYPES) {
      resetSharedCommandRateLimitsForTests();
      const requestId = `req-${agentType}`;
      participant.emit('message', JSON.stringify({
        type: TRANSPORT_MSG.LIST_MODELS,
        sessionName: 'deck_agy_brain',
        agentType,
        requestId,
      }));
      await flushAsync();
      expect(daemon.sentJson).toContainEqual({
        type: TRANSPORT_MSG.LIST_MODELS,
        sessionName: 'deck_agy_brain',
        agentType,
        requestId,
      });
    }

    // Boundary check: process/unknown agent types must still fail closed with share-direct-surface-denied
    participant.sent.length = 0;
    daemon.sent.length = 0;
    for (const invalidType of ['shell', 'script', '__invalid__', '']) {
      resetSharedCommandRateLimitsForTests();
      participant.emit('message', JSON.stringify({
        type: TRANSPORT_MSG.LIST_MODELS,
        sessionName: 'deck_agy_brain',
        agentType: invalidType,
        requestId: `bad-${invalidType || 'empty'}`,
      }));
      await flushAsync();
      expect(participant.sentJson).toContainEqual(expect.objectContaining({
        type: 'error',
        code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
        originalType: TRANSPORT_MSG.LIST_MODELS,
      }));
    }
    expect(daemon.sentJson.some((m) => m.type === TRANSPORT_MSG.LIST_MODELS)).toBe(false);
  });

  it('allows targetless LIST_REQUEST for whole-server shares and restricts covered rows, while requiring sessionName on concrete shares', async () => {
    const now = 1_800_000_000_000;
    const bridge = WsBridge.get(serverId);
    const db = makeDb();
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, { JWT_SIGNING_KEY: 'share-ws-openspec-list-key' } as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 't' }));
    await flushAsync();

    bridge.rememberOpenSpecAutoDeliverProjectionForTests({
      runId: 'run-covered-a',
      changeName: 'change-a',
      owningMainSessionName: 'deck_app_brain',
      targetImplementationSessionName: 'deck_app_brain',
      projectionVersion: 1,
      generation: 1,
      status: 'implementation_task_loop',
      stage: 'implementation_task_loop',
    });
    bridge.rememberOpenSpecAutoDeliverProjectionForTests({
      runId: 'run-uncovered-b',
      changeName: 'change-b',
      owningMainSessionName: 'deck_other_brain',
      targetImplementationSessionName: 'deck_other_brain',
      projectionVersion: 1,
      generation: 1,
      status: 'implementation_task_loop',
      stage: 'implementation_task_loop',
    });

    const serverTarget: ShareTarget = { kind: 'server', serverId };
    const serverCov = { ...coverage(serverTarget, 'participant', now), serverParticipantAuthority: true };
    bridge.setShareCoverageResolverForTests(async () => serverCov);
    const serverSock = new MockWs();
    bridge.handleShareBrowserConnection(serverSock as never, 'srv-part', db, {
      ticketId: 'ticket-srv-part',
      target: serverTarget,
      snapshot: serverCov,
    });
    serverSock.sent.length = 0;

    serverSock.emit('message', JSON.stringify({
      type: OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST,
      requestId: 'req-srv-list',
    }));
    await flushAsync();

    const srvResp = serverSock.sentJson.find((m) => m.type === OPENSPEC_AUTO_DELIVER_MSG.LIST_RESPONSE);
    expect(srvResp).toMatchObject({
      requestId: 'req-srv-list',
      rows: expect.arrayContaining([
        expect.objectContaining({ runId: 'run-covered-a' }),
        expect.objectContaining({ runId: 'run-uncovered-b' }),
      ]),
    });

    const mainTarget: ShareTarget = { kind: 'main', serverId, sessionName: 'deck_app_brain' };
    const mainCov = coverage(mainTarget, 'participant', now);
    bridge.setShareCoverageResolverForTests(async () => mainCov);
    const mainSock = new MockWs();
    bridge.handleShareBrowserConnection(mainSock as never, 'main-part', db, {
      ticketId: 'ticket-main-part',
      target: mainTarget,
      snapshot: mainCov,
    });
    mainSock.sent.length = 0;

    mainSock.emit('message', JSON.stringify({
      type: OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST,
      requestId: 'req-main-covered',
      sessionName: 'deck_app_brain',
    }));
    mainSock.emit('message', JSON.stringify({
      type: OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST,
      requestId: 'req-main-uncovered',
      sessionName: 'deck_other_brain',
    }));
    await flushAsync();

    expect(mainSock.sentJson).toContainEqual(expect.objectContaining({
      type: OPENSPEC_AUTO_DELIVER_MSG.LIST_RESPONSE,
      requestId: 'req-main-covered',
      rows: [expect.objectContaining({ runId: 'run-covered-a' })],
    }));
    expect(mainSock.sentJson).toContainEqual(expect.objectContaining({
      type: 'error',
      code: SHARE_REASONS.DIRECT_SURFACE_DENIED,
      originalType: OPENSPEC_AUTO_DELIVER_MSG.LIST_REQUEST,
    }));
  });
});
