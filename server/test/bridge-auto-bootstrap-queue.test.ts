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
  DAEMON_QUEUE_REPLAY_MAX_AGE_MS,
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
    WsBridge.disposeAll();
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

  it('keeps WsBridge alive across last-browser close while auto-bootstrap work is pending, replays on reconnect, and cleans DB + bridge on expiration', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subpersist', { id: 'subpersist', closed_at: null }],
    ]);
    const deletedIds: string[] = [];
    const db = {
      ...createDb(subRows),
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('DELETE FROM sub_sessions WHERE id =')) {
          const id = String(params[0] ?? '');
          deletedIds.push(id);
          subRows.delete(id);
        }
        return { changes: 1 };
      },
    };
    const bridge = WsBridge.get(serverId);
    const browserWs1 = new MockWs();
    const browserWs2 = new MockWs();
    bridge.handleBrowserConnection(browserWs1 as never, 'u1', db as never);
    bridge.handleBrowserConnection(browserWs2 as never, 'u1', db as never);
    await flushAsync();

    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subpersist',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    }, { db: db as never })).toBe('queued');

    // Close ALL browsers while daemon is offline — bridge must NOT dispose or lose queued start
    browserWs1.close();
    browserWs2.close();
    await flushAsync();
    expect(WsBridge.getAll().get(serverId)).toBe(bridge);
    expect(bridge.hasQueuedAutoBootstrapStart('subpersist')).toBe(true);

    // Daemon reconnects via WsBridge.get(serverId) (same factory path index.ts uses) -> receives start frame once
    const daemonWs = new MockWs();
    WsBridge.get(serverId).handleDaemonConnection(daemonWs as never, db as never, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'secret-token' }));
    await flushAsync();

    const startFrames = daemonWs.sent
      .map((raw) => JSON.parse(String(raw)))
      .filter((msg) => msg.type === 'subsession.start' && msg.id === 'subpersist');
    expect(startFrames).toHaveLength(1);
    expect(deletedIds).toHaveLength(0);

    // Separate server: queue expired item, close all browsers, sweepExpiredAutoBootstrapStarts -> DB placeholder deleted & idle bridge disposed
    const expiredServerId = `${serverId}-exp`;
    const expRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subexp1', { id: 'subexp1', closed_at: null }],
    ]);
    const expDeleted: string[] = [];
    const expDb = {
      ...createDb(expRows),
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('DELETE FROM sub_sessions WHERE id =')) {
          const id = String(params[0] ?? '');
          expDeleted.push(id);
          expRows.delete(id);
        }
        return { changes: 1 };
      },
    };
    const expBridge = WsBridge.get(expiredServerId);
    const expBrowser = new MockWs();
    expBridge.handleBrowserConnection(expBrowser as never, 'u1', expDb as never);
    await flushAsync();
    expect(expBridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subexp1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    }, { db: expDb as never })).toBe('queued');
    expBrowser.close();
    await flushAsync();
    expect(WsBridge.getAll().has(expiredServerId)).toBe(true);

    const swept = await expBridge.sweepExpiredAutoBootstrapStarts(Date.now() + DAEMON_QUEUE_REPLAY_MAX_AGE_MS + 1_000);
    expect(swept).toBe(1);
    expect(expDeleted).toEqual(['subexp1']);
    expect(WsBridge.getAll().has(expiredServerId)).toBe(false);
  });

  it('retains deferred recovery via forceRegisterDeferredAutoBootstrapStart and cleans expired DB placeholders on daemon reconnect', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subrb1', { id: 'subrb1', closed_at: null }],
    ]);
    const deletedIds: string[] = [];
    const db = {
      ...createDb(subRows),
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('DELETE FROM sub_sessions WHERE id =')) {
          const id = String(params[0] ?? '');
          deletedIds.push(id);
          subRows.delete(id);
        }
        return { changes: 1 };
      },
    };
    const bridge = WsBridge.get(serverId);
    bridge.forceRegisterDeferredAutoBootstrapStart({
      id: 'subrb1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    }, db as never);
    expect(bridge.hasQueuedAutoBootstrapStart('subrb1')).toBe(true);

    // Simulate reconnect occurring after replay max age -> expired entry must clean unstarted DB row
    const realNow = Date.now;
    vi.spyOn(Date, 'now').mockReturnValue(realNow() + DAEMON_QUEUE_REPLAY_MAX_AGE_MS + 1_000);
    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'secret-token' }));
    await flushAsync();

    expect(daemonWs.sent.map((raw) => JSON.parse(String(raw))).filter((m) => m.type === 'subsession.start')).toHaveLength(0);
    expect(deletedIds).toEqual(['subrb1']);
  });
});
