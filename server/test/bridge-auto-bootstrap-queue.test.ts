import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('../src/security/crypto.js', () => ({
  sha256Hex: (_s: string) => 'valid-hash',
  randomHex: (bytes: number) => 'a'.repeat(bytes * 2),
  signJwt: (payload: Record<string, unknown>) => `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`,
  verifyJwt: () => null,
}));

vi.mock('../src/routes/push.js', () => ({
  dispatchPush: vi.fn(),
}));

import {
  WsBridge,
  DAEMON_QUEUE_MAX_SIZE,
  DAEMON_DEFERRED_AUTO_BOOTSTRAP_MAX_SIZE,
} from '../src/ws/bridge.js';

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      callback?.(new Error('closed'));
      return;
    }
    this.sent.push(data);
    callback?.();
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
}

describe('WsBridge auto-bootstrap start queue & reconnect semantics', () => {
  let serverId: string;

  beforeEach(() => {
    serverId = `srv-autosh-${Math.random().toString(36).slice(2)}`;
  });

  afterEach(() => {
    WsBridge.getAll().clear();
    vi.restoreAllMocks();
  });

  function createDb(
    subRows: Map<string, { id: string; closed_at: number | null } | null>,
    onSubLookup?: (id: string) => Promise<{ id: string; closed_at: number | null } | null> | undefined,
  ) {
    return {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM sub_sessions WHERE')) {
          const id = String(params[0] ?? '');
          if (onSubLookup) {
            const custom = await onSubLookup(id);
            if (custom !== undefined) return custom;
          }
          return subRows.get(id) ?? null;
        }
        return {
          token_hash: 'valid-hash',
          owner_status: 'active',
          node_role: 'full',
          os: null,
          revoked_at: null,
          user_id: 'u1',
        };
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(createDb(subRows, onSubLookup)),
      close: () => {},
    };
  }

  it('queues exactly one subsession.start while daemon is offline across initial + reused calls and replays once when daemon reconnects with an open DB row', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subopen1', { id: 'subopen1', closed_at: null }],
    ]);
    const db = createDb(subRows);
    const bridge = WsBridge.get(serverId);
    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'u1', db as never);
    await flushAsync();

    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subopen1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');
    expect(bridge.hasQueuedAutoBootstrapStart('subopen1')).toBe(true);

    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subopen1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');

    expect(bridge.sendToDaemon(JSON.stringify({
      type: 'subsession.start',
      id: 'subopen1',
      sessionType: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    }))).toBe(true);

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'secret-token' }));
    await flushAsync();

    const startFrames = daemonWs.sent
      .map((raw) => JSON.parse(String(raw)))
      .filter((msg) => msg.type === 'subsession.start' && msg.id === 'subopen1');
    expect(startFrames).toHaveLength(1);
    expect(startFrames[0]).toMatchObject({
      type: 'subsession.start',
      id: 'subopen1',
      sessionType: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    });
    expect(bridge.hasQueuedAutoBootstrapStart('subopen1')).toBe(false);
  });

  it('drops queued auto-bootstrap replay on daemon reconnect when deleted via route cleanup, closed, or missing in DB', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subclosed', { id: 'subclosed', closed_at: Date.now() - 500 }],
      ['subdeleted', null],
      // Even if a stale DB snapshot still appears open, route cleanup clearAutoBootstrapStartState must cancel it permanently
      ['subdelroute', { id: 'subdelroute', closed_at: null }],
    ]);
    const db = createDb(subRows);
    const bridge = WsBridge.get(serverId);

    for (const id of ['subclosed', 'subdeleted', 'subdelroute']) {
      expect(bridge.dispatchAutoBootstrapSubSessionStart({
        id,
        type: 'shell',
        shellBin: '/bin/bash',
        parentSession: 'deck_proj_brain',
      })).toBe('queued');
    }

    // Production DELETE route cleanup cancels queued item directly
    bridge.clearAutoBootstrapStartState('subdelroute');
    expect(bridge.hasQueuedAutoBootstrapStart('subdelroute')).toBe(false);

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'secret-token' }));
    await flushAsync();

    const startFrames = daemonWs.sent
      .map((raw) => JSON.parse(String(raw)))
      .filter((msg) => msg.type === 'subsession.start');
    expect(startFrames).toHaveLength(0);
    expect(bridge.hasQueuedAutoBootstrapStart('subclosed')).toBe(false);
    expect(bridge.hasQueuedAutoBootstrapStart('subdeleted')).toBe(false);
    expect(bridge.hasQueuedAutoBootstrapStart('subdelroute')).toBe(false);
  });

  it('fails closed when DB verification throws on daemon reconnect and replays once on retry after DB recovers', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subretry1', { id: 'subretry1', closed_at: null }],
    ]);
    let lookupAttempts = 0;
    const db = createDb(subRows, async (id) => {
      if (id === 'subretry1') {
        lookupAttempts += 1;
        if (lookupAttempts === 1) {
          throw new Error('transient_pg_error');
        }
      }
      return undefined;
    });
    const bridge = WsBridge.get(serverId);

    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subretry1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'secret-token' }));
    await flushAsync();

    // Immediately after reconnect, transient DB failure must NOT release unverified start frame
    expect(lookupAttempts).toBe(1);
    expect(daemonWs.sent.map((raw) => JSON.parse(String(raw))).filter((m) => m.type === 'subsession.start')).toHaveLength(0);

    // Retry timer fires after ~250ms, DB lookup succeeds -> exactly 1 verified start frame sent
    await new Promise((resolve) => setTimeout(resolve, 350));
    await flushAsync();

    expect(lookupAttempts).toBe(2);
    const startFrames = daemonWs.sent
      .map((raw) => JSON.parse(String(raw)))
      .filter((msg) => msg.type === 'subsession.start' && msg.id === 'subretry1');
    expect(startFrames).toHaveLength(1);
  });

  it('recovers deferred auto-bootstrap after full generic queue drains when initial browser vanished before reconnect, and rejects only past deferred cap', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subfull1', { id: 'subfull1', closed_at: null }],
    ]);
    const db = createDb(subRows);
    const bridge = WsBridge.get(serverId);
    const browserWs1 = new MockWs();
    const browserWs2 = new MockWs();
    bridge.handleBrowserConnection(browserWs1 as never, 'u1', db as never);
    bridge.handleBrowserConnection(browserWs2 as never, 'u1', db as never);
    await flushAsync();

    // Saturate generic queue to MAX_QUEUE_SIZE
    for (let i = 0; i < DAEMON_QUEUE_MAX_SIZE; i += 1) {
      expect(bridge.sendToDaemon(JSON.stringify({ type: 'session.ping', seq: i }))).toBe(false);
    }

    // Concurrent requests from page 1 & page 2 both succeed via server-owned deferred queue, then page 1 disconnects
    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subfull1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');
    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subfull1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');
    browserWs1.close();
    await flushAsync();

    // Also verify true rejection when even deferred capacity is exhausted or disallowed
    for (let i = 1; i < DAEMON_DEFERRED_AUTO_BOOTSTRAP_MAX_SIZE; i += 1) {
      const id = `subcap_${i}`;
      subRows.set(id, { id, closed_at: Date.now() - 100 }); // closed, so reconnect skips without starting
      expect(bridge.dispatchAutoBootstrapSubSessionStart({
        id,
        type: 'shell',
        parentSession: 'deck_proj_brain',
      })).toBe('queued');
    }
    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subovercap',
      type: 'shell',
      parentSession: 'deck_proj_brain',
    })).toBe('rejected');

    // Daemon reconnects without any client re-POST -> drains 100 generic pings, then sends 1 start frame for open subfull1
    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'secret-token' }));
    await flushAsync();

    const sentMsgs = daemonWs.sent.map((raw) => JSON.parse(String(raw)));
    expect(sentMsgs.filter((m) => m.type === 'session.ping')).toHaveLength(DAEMON_QUEUE_MAX_SIZE);
    const startFrames = sentMsgs.filter((m) => m.type === 'subsession.start');
    expect(startFrames).toHaveLength(1);
    expect(startFrames[0]).toMatchObject({ type: 'subsession.start', id: 'subfull1' });
  });
});
