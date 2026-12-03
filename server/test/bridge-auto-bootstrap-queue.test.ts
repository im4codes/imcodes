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

import { WsBridge, DAEMON_QUEUE_MAX_SIZE } from '../src/ws/bridge.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';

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

  function createDb(subRows: Map<string, { id: string; closed_at: number | null } | null>) {
    return {
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM sub_sessions WHERE')) {
          const id = String(params[0] ?? '');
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
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(createDb(subRows)),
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

    // First auto-bootstrap (201) while daemon is disconnected -> queued once
    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subopen1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');
    expect(bridge.hasQueuedAutoBootstrapStart('subopen1')).toBe(true);

    // Concurrent/reused auto-bootstrap attempt for same ID -> still queued once, no duplicate
    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subopen1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');

    // Even a stray/legacy browser subsession.start for that ID must not enqueue a duplicate
    expect(bridge.sendToDaemon(JSON.stringify({
      type: 'subsession.start',
      id: 'subopen1',
      sessionType: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    }))).toBe(true);

    // Daemon connects and authenticates -> receives exactly ONE subsession.start frame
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

  it('drops queued auto-bootstrap replay on daemon reconnect if sub-session was closed or deleted while offline', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subclosed', { id: 'subclosed', closed_at: Date.now() - 500 }],
      ['subdeleted', null],
    ]);
    const db = createDb(subRows);
    const bridge = WsBridge.get(serverId);

    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subclosed',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');
    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subdeleted',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('queued');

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
  });

  it('returns rejected when daemon queue is full so client/retry recovers cleanly once daemon reconnects', async () => {
    const subRows = new Map<string, { id: string; closed_at: number | null } | null>([
      ['subrej1', { id: 'subrej1', closed_at: null }],
    ]);
    const db = createDb(subRows);
    const bridge = WsBridge.get(serverId);
    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'u1', db as never);
    await flushAsync();

    for (let i = 0; i < DAEMON_QUEUE_MAX_SIZE; i += 1) {
      expect(bridge.sendToDaemon(JSON.stringify({ type: 'session.ping', seq: i }))).toBe(false);
    }

    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subrej1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('rejected');
    expect(bridge.hasQueuedAutoBootstrapStart('subrej1')).toBe(false);

    // Daemon connects -> queue drains and broadcasts daemon.reconnected to browser
    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db as never, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'secret-token' }));
    await flushAsync();

    const browserMsgs = browserWs.sent.map((raw) => JSON.parse(String(raw)));
    expect(browserMsgs.some((m) => m.type === DAEMON_MSG.RECONNECTED)).toBe(true);

    // Now either browser rebuild recovery OR server retry succeeds once without duplicates
    expect(bridge.dispatchAutoBootstrapSubSessionStart({
      id: 'subrej1',
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_proj_brain',
    })).toBe('sent');
    const startFrames = daemonWs.sent
      .map((raw) => JSON.parse(String(raw)))
      .filter((msg) => msg.type === 'subsession.start' && msg.id === 'subrej1');
    expect(startFrames).toHaveLength(1);
  });
});
