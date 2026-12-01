/**
 * Bridge-level authorization & daemon-generation-bound unicast routing tests
 * for AGY Banked Quota Resets (`agy.banked_resets.*`).
 *
 * Verifies:
 * - Only the machine owner on a standard FULL WS (never group/team members,
 *   explicit share sockets, or controlled-node targets) may invoke
 *   set_opt_in, list, or consume.
 * - Offline / unauthenticated / controlled daemons fail closed without
 *   buffering account-level actions.
 * - Responses are delivered strictly via timed, daemon-generation-bound unicast
 *   to the originating socket (never broadcast to concurrent owner tabs or
 *   leaked across reconnects).
 *
 * @vitest-environment node
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WsBridge } from '../src/ws/bridge.js';
import {
  AGY_BANKED_RESETS_DAEMON_MSG,
  AGY_BANKED_RESETS_ERROR,
  AGY_BANKED_RESETS_MSG,
  AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS,
} from '../../shared/agy-banked-resets.js';

vi.mock('../src/security/crypto.js', () => ({
  sha256Hex: (_s: string) => 'valid-hash',
}));

vi.mock('../src/routes/push.js', () => ({
  dispatchPush: vi.fn(),
}));

class MockWs extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;
  closeCode: number | undefined;
  closeReason: string | undefined;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void): void {
    if (this.closed) {
      callback?.(new Error('socket closed'));
      return;
    }
    if (typeof data === 'string') {
      this.sent.push(data);
    }
    callback?.();
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit('close');
  }

  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

function makeDb(opts: { userId?: string; nodeRole?: string } = {}) {
  const tx = {
    queryOne: async () => null,
    query: async () => [],
    execute: async () => ({ changes: 0 }),
  };
  return {
    queryOne: async () => ({
      token_hash: 'valid-hash',
      user_id: opts.userId ?? 'owner-1',
      name: 'Test Server',
      owner_status: 'active',
      node_role: opts.nodeRole ?? 'full',
      revoked_at: null,
    }),
    query: async () => [],
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    transaction: async <T>(fn: (arg: typeof tx) => Promise<T>) => fn(tx),
    close: () => {},
  } as unknown as import('../src/db/client.js').Database;
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

describe('WsBridge AGY banked resets owner authorization & unicast routing', () => {
  let serverId: string;

  beforeEach(() => {
    serverId = `agy-auth-${Math.random().toString(36).slice(2)}`;
  });

  afterEach(() => {
    WsBridge.getAll().clear();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  async function setupAuthedDaemon(db = makeDb()) {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db as never, {} as never);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId,
      token: 'valid-token',
    })));
    await flushAsync();
    expect(bridge.isAuthenticated).toBe(true);
    return { bridge, daemon };
  }

  it('allows owner LIST/CONSUME/SET_OPT_IN and unicasts replies only to the originating owner socket', async () => {
    const { bridge, daemon } = await setupAuthedDaemon();
    const ownerTabA = new MockWs();
    const ownerTabB = new MockWs();
    const db = makeDb();

    bridge.handleBrowserConnection(ownerTabA as never, 'owner-1', db);
    bridge.handleBrowserConnection(ownerTabB as never, 'owner-1', db);

    ownerTabA.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.SET_OPT_IN,
      enabled: true,
    })));
    ownerTabA.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.LIST,
      requestId: 'req-list-1',
    })));
    ownerTabA.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.CONSUME,
      requestId: 'req-consume-1',
      creditId: 'rst_1',
      idempotencyKey: 'idem-1',
    })));
    await flushAsync();

    expect(daemon.sent.some((s) => s.includes(AGY_BANKED_RESETS_DAEMON_MSG.SET_OPT_IN))).toBe(true);
    expect(daemon.sent.some((s) => s.includes(AGY_BANKED_RESETS_DAEMON_MSG.LIST) && s.includes('req-list-1'))).toBe(true);
    expect(daemon.sent.some((s) => s.includes(AGY_BANKED_RESETS_DAEMON_MSG.CONSUME) && s.includes('req-consume-1'))).toBe(true);
    expect(daemon.sent.some((s) => s.includes(`"${AGY_BANKED_RESETS_MSG.SET_OPT_IN}"`))).toBe(false);
    expect(daemon.sent.some((s) => s.includes(`"${AGY_BANKED_RESETS_MSG.LIST}"`))).toBe(false);
    expect(daemon.sent.some((s) => s.includes(`"${AGY_BANKED_RESETS_MSG.CONSUME}"`))).toBe(false);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
      requestId: 'req-list-1',
      ok: true,
      optedIn: true,
      availableCount: 1,
      resets: [{ resetId: 'rst_1', displayLabel: 'Reset 1', claimable: true, remainingCount: 1, bucketIds: [] }],
    })));
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
      requestId: 'req-consume-1',
      ok: true,
      outcome: 'reset',
    })));
    await flushAsync();

    expect(ownerTabA.parsedSent().some((m) => m.requestId === 'req-list-1')).toBe(true);
    expect(ownerTabA.parsedSent().some((m) => m.requestId === 'req-consume-1')).toBe(true);
    // Concurrent second owner tab MUST NOT receive replies for another socket's requestId.
    expect(ownerTabB.parsedSent().some((m) => m.type === AGY_BANKED_RESETS_MSG.LIST_RESPONSE)).toBe(false);
    expect(ownerTabB.parsedSent().some((m) => m.type === AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE)).toBe(false);
  });

  it('rejects team/group members, different users, and explicit share sockets without forwarding to daemon', async () => {
    const { bridge, daemon } = await setupAuthedDaemon();
    const db = makeDb();
    const ownerTab = new MockWs();
    const groupMember = new MockWs();
    const otherUser = new MockWs();
    const shareSocket = new MockWs();

    bridge.handleBrowserConnection(ownerTab as never, 'owner-1', db);
    bridge.handleBrowserConnection(groupMember as never, 'group-member-1', db, false, false, 0, true);
    bridge.handleBrowserConnection(otherUser as never, 'other-user-1', db);
    bridge.handleShareBrowserConnection(shareSocket as never, 'share-user-1', db, {
      ticketId: 'ticket-1',
      target: { kind: 'server', serverId },
      snapshot: {
        allowed: true,
        role: 'participant',
        serverParticipantAuthority: true,
        coveredSessions: [],
        coveredProjectDirs: [],
        expiresAt: Date.now() + 60_000,
      } as never,
    });

    for (const badSocket of [groupMember, otherUser, shareSocket]) {
      badSocket.emit('message', Buffer.from(JSON.stringify({
        type: AGY_BANKED_RESETS_MSG.SET_OPT_IN,
        enabled: true,
      })));
      badSocket.emit('message', Buffer.from(JSON.stringify({
        type: AGY_BANKED_RESETS_MSG.LIST,
        requestId: `bad-list-${Math.random()}`,
      })));
      badSocket.emit('message', Buffer.from(JSON.stringify({
        type: AGY_BANKED_RESETS_MSG.CONSUME,
        requestId: `bad-consume-${Math.random()}`,
        creditId: 'rst_1',
        idempotencyKey: 'idem-bad',
      })));
    }
    await flushAsync();

    // Daemon MUST NOT receive any of the non-owner AGY frames.
    expect(daemon.sent.some((s) => s.includes('agy.banked_resets'))).toBe(false);
    expect(groupMember.parsedSent().some((m) => m.error === AGY_BANKED_RESETS_ERROR.UNAUTHORIZED)).toBe(true);
    expect(otherUser.parsedSent().some((m) => m.error === AGY_BANKED_RESETS_ERROR.UNAUTHORIZED)).toBe(true);
    expect(ownerTab.parsedSent().some((m) => m.type === AGY_BANKED_RESETS_MSG.LIST_RESPONSE)).toBe(false);
  });

  it('refuses AGY commands while daemon is offline without buffering and drops stale/late replies', async () => {
    const bridge = WsBridge.get(serverId);
    const owner = new MockWs();
    const otherTab = new MockWs();
    const db = makeDb();

    bridge.handleBrowserConnection(owner as never, 'owner-1', db);
    bridge.handleBrowserConnection(otherTab as never, 'owner-1', db);

    // Daemon is offline: must reject immediately and MUST NOT buffer for later replay.
    owner.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.SET_OPT_IN,
      enabled: true,
    })));
    owner.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.LIST,
      requestId: 'offline-list-1',
    })));
    owner.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.CONSUME,
      requestId: 'offline-consume-1',
      creditId: 'rst_1',
      idempotencyKey: 'idem-off',
    })));
    await flushAsync();

    expect(owner.parsedSent().some((m) => m.requestId === 'offline-list-1' && m.error === AGY_BANKED_RESETS_ERROR.OFFLINE)).toBe(true);
    expect(owner.parsedSent().some((m) => m.requestId === 'offline-consume-1' && m.error === AGY_BANKED_RESETS_ERROR.OFFLINE)).toBe(true);
    expect(otherTab.parsedSent().some((m) => m.type === AGY_BANKED_RESETS_MSG.LIST_RESPONSE)).toBe(false);

    // Connect daemon now — buffered frames must NOT appear!
    const { daemon } = await setupAuthedDaemon(db);
    expect(daemon.sent.some((s) => s.includes('agy.banked_resets'))).toBe(false);

    // Reserve a live route then reconnect daemon (bumping daemonGeneration):
    // old pending route fails closed as offline, and late response on new daemon is dropped (not broadcast).
    owner.sent = [];
    owner.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.LIST,
      requestId: 'gen-list-1',
    })));
    await flushAsync();

    const daemon2 = new MockWs();
    bridge.handleDaemonConnection(daemon2 as never, db as never, {} as never);
    daemon2.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId,
      token: 'valid-token',
    })));
    await flushAsync();

    expect(owner.parsedSent().some((m) => m.requestId === 'gen-list-1' && m.error === AGY_BANKED_RESETS_ERROR.OFFLINE)).toBe(true);

    daemon2.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
      requestId: 'gen-list-1',
      ok: true,
      resets: [],
    })));
    // Also unsolicited daemon reply with unknown requestId must be dropped, never broadcast.
    daemon2.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
      requestId: 'unsolicited-req',
      ok: true,
      outcome: 'reset',
    })));
    await flushAsync();

    expect(owner.parsedSent().some((m) => m.requestId === 'gen-list-1' && m.ok === true)).toBe(false);
    expect(otherTab.parsedSent().some((m) => m.type === AGY_BANKED_RESETS_MSG.LIST_RESPONSE || m.type === AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE)).toBe(false);
  });

  it('rejects browser-sent daemon.agy_banked_resets.* spoofing and keeps valid slow routes open across daemon budget until TTL expiry', async () => {
    const { bridge, daemon } = await setupAuthedDaemon();
    const db = makeDb();
    const owner = new MockWs();
    bridge.handleBrowserConnection(owner as never, 'owner-1', db);

    owner.emit('message', Buffer.from(JSON.stringify({
      type: AGY_BANKED_RESETS_DAEMON_MSG.LIST,
      requestId: 'spoof-1',
    })));
    await flushAsync();
    expect(owner.parsedSent().some((m) => m.type === 'error' && m.code === 'server_only_command')).toBe(true);
    expect(daemon.sent.some((s) => s.includes('spoof-1'))).toBe(false);

    vi.useFakeTimers();
    try {
      owner.sent = [];
      owner.emit('message', Buffer.from(JSON.stringify({
        type: AGY_BANKED_RESETS_MSG.CONSUME,
        requestId: 'slow-consume-1',
        creditId: 'rst_slow',
        idempotencyKey: 'idem-slow',
      })));
      owner.emit('message', Buffer.from(JSON.stringify({
        type: AGY_BANKED_RESETS_MSG.LIST,
        requestId: 'expired-list-1',
      })));

      // Slow operation finishes at 37s (< AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS = 50s): route must still be live!
      vi.advanceTimersByTime(37_000);
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
        requestId: 'slow-consume-1',
        ok: true,
        outcome: 'reset',
      })));
      expect(owner.parsedSent().some((m) => m.requestId === 'slow-consume-1' && m.ok === true)).toBe(true);

      // Past server TTL (50s), expired route must be evicted and late reply dropped.
      vi.advanceTimersByTime(AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS - 37_000 + 500);
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
        requestId: 'expired-list-1',
        ok: true,
        resets: [],
      })));
      expect(owner.parsedSent().some((m) => m.requestId === 'expired-list-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
