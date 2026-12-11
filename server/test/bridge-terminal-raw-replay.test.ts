/**
 * Integration tests for P0 #2:
 * - Multiple concurrent raw viewers receive unicast `terminal.raw_replay` routed ONLY to the requesting socket
 * - `terminal.subscribe` daemon ref-counting stays at 1 (0 -> 1)
 * - Share ACL rejects uncovered `terminal.snapshot_request` / `terminal.raw_replay` and allows covered viewers
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { WsBridge } from '../src/ws/bridge.js';

class MockWs extends EventEmitter {
  sent: string[] = [];
  sentBinary: Buffer[] = [];
  closed = false;
  readyState = 1;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) { callback(err); return; }
      throw err;
    }
    if (typeof data === 'string') this.sent.push(data);
    else this.sentBinary.push(Buffer.from(data));
    callback?.();
  }

  close(code?: number, reason?: string) {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', code, reason);
  }
}

vi.mock('../src/security/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/crypto.js')>();
  return {
    ...actual,
    sha256Hex: (_s: string) => 'valid-hash',
  };
});

vi.mock('../src/routes/push.js', () => ({
  dispatchPush: vi.fn(),
}));

function makeDb(ownedSessions = new Set<string>(['deck_shell_1', 'deck_sub_shell_1'])) {
  return {
    queryOne: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM servers')) {
        return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1' };
      }
      if (sql.includes('FROM sessions') && Array.isArray(params)) {
        const name = String(params[1] ?? '');
        if (ownedSessions.has(name)) {
          return { name, state: 'idle', agent_type: 'shell', runtime_type: 'process', label: 'Shell' };
        }
        return null;
      }
      if (sql.includes('FROM sub_sessions') && Array.isArray(params)) {
        const name = String(params[1] ?? '');
        if (ownedSessions.has(name)) {
          return { session_name: name, type: 'shell', runtime_type: 'process', parent_session: 'deck_shell_1' };
        }
        return null;
      }
      return null;
    },
    query: async () => [],
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    close: () => {},
  } as unknown as import('../src/db/client.js').Database;
}

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise((r) => process.nextTick(r));
}

afterEach(() => {
  WsBridge.disposeAll();
  vi.clearAllMocks();
});

describe('WsBridge unicast terminal.raw_replay routing (P0 #2)', () => {
  it('delivers terminal.raw_replay exclusively to the requesting browser across multiple raw subscribers while ref-counting terminal.subscribe once', async () => {
    const serverId = `srv-replay-${Math.random().toString(36).slice(2)}`;
    const bridge = WsBridge.get(serverId);
    const db = makeDb();

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'valid-token' }));
    await flush();

    const browser1 = new MockWs();
    const browser2 = new MockWs();
    bridge.handleBrowserConnection(browser1 as never, 'owner-1', db);
    bridge.handleBrowserConnection(browser2 as never, 'owner-1', db);
    daemonWs.sent.length = 0;
    browser1.sent.length = 0;
    browser2.sent.length = 0;

    // Browser 1 subscribes raw and requests snapshot replay
    browser1.emit('message', JSON.stringify({ type: 'terminal.subscribe', session: 'deck_shell_1', raw: true }));
    browser1.emit('message', JSON.stringify({ type: 'terminal.snapshot_request', sessionName: 'deck_shell_1', requestId: 'client-r1' }));
    await flush();

    const subFramesAfter1 = daemonWs.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'terminal.subscribe');
    expect(subFramesAfter1).toHaveLength(1);
    const snapReq1 = daemonWs.sent.map((s) => JSON.parse(s)).find((f) => f.type === 'terminal.snapshot_request');
    expect(snapReq1).toBeTruthy();
    expect(typeof snapReq1.requestId).toBe('string');

    // Daemon answers browser 1's snapshot_request
    daemonWs.emit('message', JSON.stringify({
      type: 'terminal.raw_replay',
      sessionName: 'deck_shell_1',
      data: Buffer.from('REPLAY_ONE\r\n').toString('base64'),
      requestId: snapReq1.requestId,
    }));
    await flush();

    expect(browser1.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: 'terminal.raw_replay',
      sessionName: 'deck_shell_1',
      data: Buffer.from('REPLAY_ONE\r\n').toString('base64'),
      requestId: 'client-r1',
    });
    expect(browser2.sent.some((s) => JSON.parse(s).type === 'terminal.raw_replay')).toBe(false);

    // Browser 2 subscribes raw (totalRefs 1->2: NO second terminal.subscribe to daemon) and requests replay
    browser1.sent.length = 0;
    daemonWs.sent.length = 0;
    browser2.emit('message', JSON.stringify({ type: 'terminal.subscribe', session: 'deck_shell_1', raw: true }));
    browser2.emit('message', JSON.stringify({ type: 'terminal.snapshot_request', sessionName: 'deck_shell_1', requestId: 'client-r2' }));
    await flush();

    expect(daemonWs.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'terminal.subscribe')).toHaveLength(0);
    const snapReq2 = daemonWs.sent.map((s) => JSON.parse(s)).find((f) => f.type === 'terminal.snapshot_request');
    expect(snapReq2?.requestId).toBeTruthy();
    expect(snapReq2?.requestId).not.toBe(snapReq1.requestId);

    daemonWs.emit('message', JSON.stringify({
      type: 'terminal.raw_replay',
      sessionName: 'deck_shell_1',
      data: Buffer.from('REPLAY_TWO\r\n').toString('base64'),
      requestId: snapReq2.requestId,
    }));
    await flush();

    expect(browser2.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: 'terminal.raw_replay',
      sessionName: 'deck_shell_1',
      data: Buffer.from('REPLAY_TWO\r\n').toString('base64'),
      requestId: 'client-r2',
    });
    // Browser 1 NEVER sees Browser 2's replay!
    expect(browser1.sent).toHaveLength(0);

    // Both receive subsequent live binary 0x01 output
    const sessionBuf = Buffer.from('deck_shell_1', 'utf8');
    const frame = Buffer.alloc(3 + sessionBuf.length + 4);
    frame[0] = 0x01;
    frame.writeUInt16BE(sessionBuf.length, 1);
    sessionBuf.copy(frame, 3);
    frame.write('LIVE', 3 + sessionBuf.length, 'utf8');
    daemonWs.emit('message', frame, true);
    await flush();

    expect(browser1.sentBinary).toHaveLength(1);
    expect(browser2.sentBinary).toHaveLength(1);

    // Untracked / spoofed replay frame with unknown requestId is never broadcast
    browser1.sent.length = 0;
    browser2.sent.length = 0;
    daemonWs.emit('message', JSON.stringify({
      type: 'terminal.raw_replay',
      sessionName: 'deck_shell_1',
      data: Buffer.from('LEAK').toString('base64'),
      requestId: 'unknown-req-id',
    }));
    await flush();
    expect(browser1.sent).toHaveLength(0);
    expect(browser2.sent).toHaveLength(0);
  });

  it('enforces share-session ACL on terminal.snapshot_request and terminal.raw_replay', async () => {
    const serverId = `srv-share-replay-${Math.random().toString(36).slice(2)}`;
    const bridge = WsBridge.get(serverId);
    const db = makeDb(new Set(['deck_shell_1', 'deck_other_private']));

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'valid-token' }));
    await flush();

    const shareSnapshot = {
      shareId: 'shr-1',
      serverId,
      ownerUserId: 'owner-1',
      target: { kind: 'main', serverId, sessionName: 'deck_shell_1' },
      effectiveRole: 'viewer',
      permission: 'read',
      historyCutoffAt: 0,
      nextCoverageRecheckAt: Date.now() + 60_000,
      coveringShareIds: ['shr-1'],
      primaryShareId: 'shr-1',
      serverParticipantAuthority: false,
    } as any;
    bridge.setShareCoverageResolverForTests(async () => shareSnapshot);

    const shareWs = new MockWs();
    bridge.handleShareBrowserConnection(shareWs as never, 'viewer-1', db, {
      ticketId: 'tick-1',
      target: { kind: 'main', serverId, sessionName: 'deck_shell_1' },
      snapshot: shareSnapshot,
    });
    await flush();
    daemonWs.sent.length = 0;
    shareWs.sent.length = 0;

    // Uncovered session must be blocked
    shareWs.emit('message', JSON.stringify({ type: 'terminal.snapshot_request', sessionName: 'deck_other_private' }));
    await flush();
    expect(daemonWs.sent.some((s) => JSON.parse(s).type === 'terminal.snapshot_request')).toBe(false);

    // Covered session succeeds unicast
    shareWs.emit('message', JSON.stringify({ type: 'terminal.snapshot_request', sessionName: 'deck_shell_1', requestId: 'shr-r1' }));
    await flush();
    const req = daemonWs.sent.map((s) => JSON.parse(s)).find((f) => f.type === 'terminal.snapshot_request');
    expect(req).toBeTruthy();

    daemonWs.emit('message', JSON.stringify({
      type: 'terminal.raw_replay',
      sessionName: 'deck_shell_1',
      data: Buffer.from('SHARED_OK').toString('base64'),
      requestId: req.requestId,
    }));
    await flush();

    expect(shareWs.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: 'terminal.raw_replay',
      sessionName: 'deck_shell_1',
      data: Buffer.from('SHARED_OK').toString('base64'),
      requestId: 'shr-r1',
    });
  });

  it('orders terminal.subscribe ahead of terminal.snapshot_request even across slow async DB ownership resolution', async () => {
    const serverId = `srv-order-${Math.random().toString(36).slice(2)}`;
    const bridge = WsBridge.get(serverId);
    let releaseFirstLookup!: () => void;
    const firstLookupBarrier = new Promise<void>((res) => { releaseFirstLookup = res; });
    let lookupCalls = 0;
    const slowDb = {
      queryOne: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM servers')) {
          return { token_hash: 'valid-hash', owner_status: 'active', user_id: 'owner-1' };
        }
        if (sql.includes('FROM sessions') && Array.isArray(params)) {
          lookupCalls += 1;
          if (lookupCalls === 1) await firstLookupBarrier;
          return { name: String(params[1] ?? ''), state: 'idle', agent_type: 'shell', runtime_type: 'process' };
        }
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      close: () => {},
    } as unknown as import('../src/db/client.js').Database;

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, slowDb, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'valid-token' }));
    await flush();

    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'owner-1', slowDb);
    daemonWs.sent.length = 0;

    browserWs.emit('message', JSON.stringify({ type: 'terminal.subscribe', session: 'deck_shell_1', raw: true }));
    browserWs.emit('message', JSON.stringify({ type: 'terminal.snapshot_request', sessionName: 'deck_shell_1', requestId: 'ord-1' }));
    await flush();

    // Release slow ownership lookup
    releaseFirstLookup();
    await flush();

    const sentTypes = daemonWs.sent.map((s) => JSON.parse(s).type);
    const subIdx = sentTypes.indexOf('terminal.subscribe');
    const snapIdx = sentTypes.indexOf('terminal.snapshot_request');
    expect(subIdx).toBeGreaterThan(-1);
    expect(snapIdx).toBeGreaterThan(subIdx);
  });
});
