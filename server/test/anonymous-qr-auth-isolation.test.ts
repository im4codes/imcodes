import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { WsBridge } from '../src/ws/bridge.js';
import { DaemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';
import {
  ANONYMOUS_USER_ID,
  QR_AUTH_MSG,
  SERVER_CLAIM_STATE,
  buildQrAuthDeepLink,
  buildQrAuthUrl,
  parseQrAuthPayload,
} from '../../shared/anonymous-qr-auth.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../shared/remote-desktop.js';
import { REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY } from '../../shared/remote-desktop-access.js';
import { P2P_WORKFLOW_MSG } from '../../shared/p2p-workflow-messages.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { sha256Hex } from '../src/security/crypto.js';
import type { Database } from '../src/db/client.js';

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;
  closeCode: number | undefined;
  closeReason: string | undefined;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) { callback(err); return; }
      throw err;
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

  get sentStrings(): string[] {
    return this.sent.filter((item): item is string => typeof item === 'string');
  }

  parsedMessages(): Array<Record<string, unknown>> {
    return this.sentStrings
      .map((raw) => {
        try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
      })
      .filter((item): item is Record<string, unknown> => item !== null);
  }
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeBridgeDb(opts: {
  tokenHash: string;
  userId: string;
  ownerStatus: string;
  nodeRole: 'controlled' | 'full';
  claimState: 'unclaimed' | 'claimed';
  hostId?: string;
}) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    queryOne: async (sql?: string) => {
      if (sql?.includes('token_hash')) {
        return {
          token_hash: opts.tokenHash,
          user_id: opts.userId,
          name: 'Unclaimed Node',
          node_role: opts.nodeRole,
          revoked_at: null,
          os: 'windows',
          arch: 'x64',
          node_id: opts.nodeRole === 'controlled' ? '5123456789' : null,
          abi_profile: 'modern',
          claim_state: opts.claimState,
          owner_status: opts.ownerStatus,
        };
      }
      if (sql?.includes('FROM remote_desktop_host_endpoints') && opts.hostId) {
        return { host_id: opts.hostId };
      }
      return null;
    },
    query: async () => [],
    execute: async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params });
      return { changes: 1 };
    },
    exec: async () => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    close: () => {},
  } as unknown as Database;
  return { db, executed };
}

describe('Shared QR payload helpers & WsBridge unclaimed isolation', () => {
  const createdServers: string[] = [];

  beforeEach(() => {
    WsBridge.unclaimedInboundDropped = 0;
  });

  afterEach(() => {
    for (const id of createdServers.splice(0, createdServers.length)) {
      WsBridge.getAll().delete(id);
    }
  });

  it('builds and strictly parses HTTPS + deep-link QR payloads without leaking credentials', () => {
    const sid = '0123456789abcdef0123456789abcdef';
    const sec = 'QrSecretValue_0123456789abcdef';
    const url = buildQrAuthUrl('https://app.im.codes/ignore/path', sid, sec);
    expect(url).toBe(`https://app.im.codes/qr-auth?s=${sid}&t=${sec}`);
    expect(parseQrAuthPayload(url)).toEqual({
      sessionId: sid,
      qrSecret: sec,
      origin: 'https://app.im.codes',
    });

    const deep = buildQrAuthDeepLink(sid, sec);
    expect(deep).toBe(`imcodes://qr-auth?s=${sid}&t=${sec}`);
    expect(parseQrAuthPayload(deep)).toEqual({
      sessionId: sid,
      qrSecret: sec,
    });

    expect(parseQrAuthPayload(`https://app.im.codes/other?s=${sid}&t=${sec}`)).toBeNull();
    expect(parseQrAuthPayload('https://app.im.codes/qr-auth?s=short&t=short')).toBeNull();
    expect(parseQrAuthPayload('not-a-url')).toBeNull();
  });

  it('rejects malformed claim_state/sentinel combinations on WS auth', async () => {
    const token = 'daemon-token-value';
    const tokenHash = sha256Hex(token);

    // Mismatch 1: claim_state='unclaimed' with real user whose status='disabled' -> must fail closed!
    const s1 = `srv-bad-1-${Math.random().toString(36).slice(2)}`;
    createdServers.push(s1);
    const { db: db1 } = makeBridgeDb({
      tokenHash,
      userId: 'regular-disabled-user',
      ownerStatus: 'disabled',
      nodeRole: NODE_ROLE.CONTROLLED,
      claimState: SERVER_CLAIM_STATE.UNCLAIMED,
    });
    const ws1 = new MockWs();
    WsBridge.get(s1).handleDaemonConnection(ws1 as never, db1, {} as never);
    ws1.emit('message', JSON.stringify({ type: 'auth', serverId: s1, token, daemonVersion: '0.2.0', capabilities: [] }));
    await flushAsync();
    expect(ws1.closed).toBe(true);
    expect(WsBridge.get(s1).isAuthenticated).toBe(false);

    // Mismatch 2: claim_state='claimed' owned by sentinel -> must fail closed because sentinel is disabled!
    const s2 = `srv-bad-2-${Math.random().toString(36).slice(2)}`;
    createdServers.push(s2);
    const { db: db2 } = makeBridgeDb({
      tokenHash,
      userId: ANONYMOUS_USER_ID,
      ownerStatus: 'disabled',
      nodeRole: NODE_ROLE.FULL,
      claimState: SERVER_CLAIM_STATE.CLAIMED,
    });
    const ws2 = new MockWs();
    WsBridge.get(s2).handleDaemonConnection(ws2 as never, db2, {} as never);
    ws2.emit('message', JSON.stringify({ type: 'auth', serverId: s2, token, daemonVersion: '0.2.0' }));
    await flushAsync();
    expect(ws2.closed).toBe(true);
    expect(WsBridge.get(s2).isAuthenticated).toBe(false);
  });

  it('isolates unclaimed FULL and CONTROLLED nodes on WS and transitions live to claimed without dropping connection', async () => {
    const token = 'anon-node-secret-token';
    const tokenHash = sha256Hex(token);
    const serverId = `srv-anon-${Math.random().toString(36).slice(2)}`;
    createdServers.push(serverId);

    const { db, executed } = makeBridgeDb({
      tokenHash,
      userId: ANONYMOUS_USER_ID,
      ownerStatus: 'disabled',
      nodeRole: NODE_ROLE.FULL,
      claimState: SERVER_CLAIM_STATE.UNCLAIMED,
      hostId: 'host-anon-1',
    });

    const bridge = WsBridge.get(serverId);
    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db, {} as never);

    daemonWs.emit('message', JSON.stringify({
      type: 'auth',
      serverId,
      token,
      daemonVersion: '0.3.0',
    }));
    await flushAsync();

    expect(daemonWs.closed).toBe(false);
    expect(bridge.isAuthenticated).toBe(true);

    // Must NOT push cli_control.policy / memory / supervision_defaults / capability.snapshot / incognito ready while unclaimed!
    const preClaimTypes = daemonWs.parsedMessages().map((m) => m.type);
    expect(preClaimTypes).not.toContain('cli_control.policy');
    expect(preClaimTypes).not.toContain('memory.feature_config.apply');
    expect(preClaimTypes).not.toContain('supervisor.defaults.changed');
    expect(preClaimTypes).not.toContain('capability.snapshot');

    // Browser connections are refused while unclaimed
    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'user-1', db);
    expect(browserWs.closed).toBe(true);
    expect(browserWs.closeCode).toBe(1008);
    expect(browserWs.closeReason).toBe('server_unclaimed');

    // Binary frames are dropped while unclaimed
    daemonWs.emit('message', Buffer.from([0x01, 0x00, 0x03, 0x61, 0x62, 0x63, 0x64]), true);
    expect(WsBridge.unclaimedInboundDropped).toBe(1);

    // Heartbeat still gets heartbeat_ack
    daemonWs.emit('message', JSON.stringify({ type: 'heartbeat', seq: 1, daemonVersion: '0.3.0' }));
    await flushAsync();
    expect(daemonWs.parsedMessages().some((m) => m.type === 'heartbeat_ack')).toBe(true);

    // Full-node daemon.hello records RD capabilities into controlled_capabilities without broadcasting to browsers
    daemonWs.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
      daemonId: 'd-1',
      helloEpoch: 1,
      sentAt: Date.now(),
      capabilities: [REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY, 'exec.run'],
    }));
    await flushAsync();
    expect(bridge.hasDaemonCapability(REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY)).toBe(true);
    expect(executed.some((e) => e.sql.includes('controlled_capabilities'))).toBe(true);

    // Privileged frames (`session_list`, `machine_exec.result`, `machine_terminal.opened`, `cli_control.status`) are strictly dropped
    const beforeDrop = WsBridge.unclaimedInboundDropped;
    daemonWs.emit('message', JSON.stringify({ type: 'session_list', sessions: [{ name: 'deck_test' }] }));
    daemonWs.emit('message', JSON.stringify({ type: DAEMON_MSG.MACHINE_EXEC_RESULT, commandId: 'x' }));
    daemonWs.emit('message', JSON.stringify({ type: DAEMON_MSG.CLI_CONTROL_STATUS, status: 'active' }));
    daemonWs.emit('message', JSON.stringify({ type: 'terminal.snapshot', session: 'deck_test', lines: [] }));
    await flushAsync();
    expect(WsBridge.unclaimedInboundDropped).toBe(beforeDrop + 4);

    // Cross-pod claim notification transitions the SAME live socket to claimed and sends daemon.claim_updated
    const rebalancer = new DaemonPodRebalancer({
      podId: () => 'pod-b',
      findBridge: (id) => (id === serverId ? WsBridge.find(serverId) : undefined),
    });
    await rebalancer.start(undefined, db);
    const delivered = await rebalancer.handleClaimStatePayload(JSON.stringify({
      originPodId: 'pod-a',
      ts: Date.now(),
      serverId,
      userId: 'claimed-owner-user',
      teamId: 'team-1',
      nodeId: '6123456789',
      serverName: 'Claimed Desktop',
    }));
    expect(delivered).toBe(true);
    await flushAsync();

    expect(daemonWs.closed).toBe(false);
    const claimedPush = daemonWs.parsedMessages().find((m) => m.type === QR_AUTH_MSG.CLAIMED);
    expect(claimedPush).toMatchObject({
      type: QR_AUTH_MSG.CLAIMED,
      claimState: SERVER_CLAIM_STATE.CLAIMED,
      serverId,
      userId: 'claimed-owner-user',
      teamId: 'team-1',
      nodeId: '6123456789',
      serverName: 'Claimed Desktop',
    });

    // Post-claim: privileged frames & browser connections are now accepted on the same connection
    const postDropCount = WsBridge.unclaimedInboundDropped;
    daemonWs.emit('message', JSON.stringify({ type: 'session_list', sessions: [] }));
    await flushAsync();
    expect(WsBridge.unclaimedInboundDropped).toBe(postDropCount);

    const postClaimBrowser = new MockWs();
    bridge.handleBrowserConnection(postClaimBrowser as never, 'claimed-owner-user', db);
    expect(postClaimBrowser.closed).toBe(false);
  });
});
