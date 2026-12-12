import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { encryptBotConfig, sha256Hex, signJwt } from '../src/security/crypto.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { P2P_WORKFLOW_MSG } from '../../shared/p2p-workflow-messages.js';
import { TIMELINE_HISTORY_LIMITS } from '../../shared/timeline-history-limits.js';
import { TIMELINE_HISTORY_CANCEL_CAPABILITY, TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import { activeUserAnswer } from './helpers/user-status.js';
import { webhookRoutes } from '../src/routes/webhook.js';
import {
  clearServerDocStateCoalesceForTests,
  getDocCommitMutexSizeForTests,
  getServerDocStateCoalesceSizeForTests,
  lockDocumentCommitForTests,
  onlyofficeRoutes,
} from '../src/routes/onlyoffice.js';
import {
  clearVerifiedExternalSharePinsForTests,
  getVerifiedExternalSharePinCacheSizeForTests,
  hasVerifiedExternalSharePin,
  recordVerifiedExternalSharePin,
} from '../src/db/document-sharing.js';
import { WsBridge } from '../src/ws/bridge.js';
import { cronApiRoutes } from '../src/routes/cron-api.js';
import { serverRoutes } from '../src/routes/server.js';
import { tabSharingRoutes } from '../src/routes/tab-sharing.js';
import { sharedContextRoutes } from '../src/routes/shared-context.js';
import { listCloudDocSummaryBatchPlan } from '../src/db/cloud-docs.js';
import { clampIntLimit } from '../src/util/clamp-int-limit.js';
import {
  MEMORY_FEATURE_CONFIG_PREF_KEY,
  MEMORY_FEATURE_FLAGS_BY_NAME,
} from '../../shared/feature-flags.js';

vi.mock('../src/security/daemon-token-policy.js', async () => {
  const actual = await vi.importActual<typeof import('../src/security/daemon-token-policy.js')>('../src/security/daemon-token-policy.js');
  return {
    ...actual,
    enforceDaemonTokenRoute: (req: Parameters<typeof actual.enforceDaemonTokenRoute>[0], ...rest: [string, 'full' | 'controlled']) => {
      if (req.path.endsWith('/shared-context/owner-private/search')) return;
      return actual.enforceDaemonTokenRoute(req, ...rest);
    },
  };
});

const SIGNING_KEY = 'stability-test-signing-key-32chars!';
const BOT_KEY = 'stability-test-bot-key-32chars!!';

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) {
        callback(err);
        return;
      }
      throw err;
    }
    this.sent.push(data);
    callback?.();
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }

  get sentStrings(): string[] {
    return this.sent.filter((s): s is string => typeof s === 'string');
  }
}

function makeEnv(db: Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: SIGNING_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
    ALLOWED_ORIGINS: '*',
    NODE_ENV: 'test',
    ...extra,
  } as unknown as Env;
}

describe('Feishu webhook double body read (webhookRoutes)', () => {
  it('returns HTTP 200 { challenge } on Feishu url_verification without TypeError: Body has already been used', async () => {
    const encrypted = encryptBotConfig({ appId: 'app-1', appSecret: 'sec-1', encryptKey: 'enc-key-1' }, BOT_KEY);
    const db = {
      queryOne: async (sql: string) => {
        const active = activeUserAnswer(sql);
        if (active) return active;
        if (sql.trimStart().toLowerCase().startsWith('select status from users')) {
          return { id: 'usr-1', status: 'active' };
        }
        if (sql.includes('FROM platform_bots')) {
          return { id: 'bot-1', user_id: 'usr-1', platform: 'feishu', config_encrypted: encrypted };
        }
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.route('/webhook', webhookRoutes);

    const res = await app.request('/webhook/feishu/bot-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'url_verification', challenge: 'feishu-challenge-ok', token: 't' }),
    }, makeEnv(db));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'feishu-challenge-ok' });
  });

  it('rejects empty Feishu webhook body with 401 cleanly instead of 500', async () => {
    const encrypted = encryptBotConfig({ appId: 'app-1', appSecret: 'sec-1', encryptKey: 'enc-key-1' }, BOT_KEY);
    const db = {
      queryOne: async (sql: string) => {
        const active = activeUserAnswer(sql);
        if (active) return active;
        if (sql.trimStart().toLowerCase().startsWith('select status from users')) {
          return { id: 'usr-1', status: 'active' };
        }
        if (sql.includes('FROM platform_bots')) {
          return { id: 'bot-1', user_id: 'usr-1', platform: 'feishu', config_encrypted: encrypted };
        }
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.route('/webhook', webhookRoutes);

    const res = await app.request('/webhook/feishu/bot-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '',
    }, makeEnv(db));

    expect(res.status).toBe(401);
  });
});

describe('OnlyOffice docCommitMutex and expired cache eviction', () => {
  beforeEach(() => {
    clearVerifiedExternalSharePinsForTests();
    clearServerDocStateCoalesceForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearVerifiedExternalSharePinsForTests();
    clearServerDocStateCoalesceForTests();
  });

  it('deletes docCommitMutex entries after sequential, concurrent, and rejected runs', async () => {
    const order: string[] = [];

    // Sequential
    await lockDocumentCommitForTests('doc-seq', async () => { order.push('seq'); });
    expect(getDocCommitMutexSizeForTests()).toBe(0);

    // Concurrent including one rejection — order preserved and mutex cleaned after final waiter
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });

    const p1 = lockDocumentCommitForTests('doc-conc', async () => {
      order.push('start-1');
      await gate;
      order.push('end-1');
      return 1;
    });
    const p2 = lockDocumentCommitForTests('doc-conc', async () => {
      order.push('fail-2');
      throw new Error('boom-2');
    });
    const p3 = lockDocumentCommitForTests('doc-conc', async () => {
      order.push('ok-3');
      return 3;
    });

    expect(getDocCommitMutexSizeForTests()).toBe(1);
    releaseFirst();

    await expect(p1).resolves.toBe(1);
    await expect(p2).rejects.toThrow('boom-2');
    await expect(p3).resolves.toBe(3);

    expect(order).toEqual(['seq', 'start-1', 'end-1', 'fail-2', 'ok-3']);
    expect(getDocCommitMutexSizeForTests()).toBe(0);
  });

  it('sweeps expired entries from verifiedExternalPinTokens across repeated distinct keys', () => {
    const baseNow = 1_700_000_000_000;
    for (let i = 0; i < 20; i++) {
      recordVerifiedExternalSharePin(`share-${i}`, 'hash-1', `tok-${i}`, 100, baseNow);
    }
    expect(getVerifiedExternalSharePinCacheSizeForTests()).toBe(20);

    // Zero or negative TTL is not retained
    recordVerifiedExternalSharePin('share-neg', 'hash-1', 'tok-neg', 0, baseNow);
    expect(hasVerifiedExternalSharePin('share-neg', 'hash-1', 'tok-neg', baseNow)).toBe(false);

    // After TTL expires, recording one new distinct key sweeps all 20 expired keys
    recordVerifiedExternalSharePin('share-fresh', 'hash-1', 'tok-fresh', 5_000, baseNow + 200);
    expect(getVerifiedExternalSharePinCacheSizeForTests()).toBe(1);
    expect(hasVerifiedExternalSharePin('share-fresh', 'hash-1', 'tok-fresh', baseNow + 200)).toBe(true);
    expect(hasVerifiedExternalSharePin('share-0', 'hash-1', 'tok-0', baseNow + 200)).toBe(false);
  });

  it('sweeps expired entries from serverDocStateCoalesceMap across distinct document paths', async () => {
    vi.useFakeTimers();
    const serverId = `srv-oo-${Math.random().toString(36).slice(2, 8)}`;
    const daemonWs = new MockWs();
    const bridge = WsBridge.get(serverId);
    const db = {
      queryOne: async (sql: string) => {
        const active = activeUserAnswer(sql);
        if (active) return active;
        if (sql.includes('token_hash')) {
          return { token_hash: sha256Hex('tok-oo'), owner_status: 'active', user_id: 'usr-oo', node_role: 'full', revoked_at: null };
        }
        if (sql.includes('FROM servers')) {
          return { id: serverId, user_id: 'usr-oo', owner_status: 'active', actor_status: 'active', revoked_at: null, node_role: 'full' };
        }
        if (sql.includes('FROM onlyoffice_rooms')) return null;
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    } as unknown as Database;

    bridge.handleDaemonConnection(daemonWs as never, db, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok-oo' }));
    await vi.advanceTimersByTimeAsync(0);

    const origSend = bridge.sendToDaemon.bind(bridge);
    bridge.sendToDaemon = (raw: string) => {
      origSend(raw);
      const msg = JSON.parse(raw) as { type: string; requestId: string };
      if (msg.type === 'fs.read') {
        queueMicrotask(() => {
          daemonWs.emit('message', JSON.stringify({
            type: 'fs.read_response',
            requestId: msg.requestId,
            status: 'ok',
            size: 4,
            mtime: 1000,
            sha256: 'deadbeef',
          }));
        });
      }
    };

    const jwt = await signJwt({ sub: 'usr-oo', role: 'user', scope: 'session', sva: 0 }, SIGNING_KEY, 3600);
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', onlyofficeRoutes);

    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(1_700_000_000_000 + i * 500);
      const reqPromise = app.request(
        `/api/onlyoffice/doc-state?serverId=${serverId}&path=${encodeURIComponent(`/repo/file-${i}.docx`)}`,
        { headers: { Authorization: `Bearer ${jwt}` } },
        makeEnv(db),
      );
      await vi.advanceTimersByTimeAsync(10);
      const res = await reqPromise;
      expect(res.status).toBe(200);
    }

    // Expired entries from i=0..3 were swept, leaving only the latest key
    expect(getServerDocStateCoalesceSizeForTests()).toBe(1);
    daemonWs.close();
  });
});

describe('WsBridge timeline deduplication alias disconnect and cancellation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setupBridge(serverId: string) {
    const bridge = WsBridge.get(serverId);
    const daemonWs = new MockWs();
    const db = {
      queryOne: async (sql: string) => {
        const active = activeUserAnswer(sql);
        if (active) return active;
        if (sql.includes('token_hash')) {
          return { token_hash: sha256Hex('tok-br'), owner_status: 'active', user_id: 'usr-br', node_role: 'full', revoked_at: null };
        }
        if (sql.includes('FROM servers')) {
          return { id: serverId, user_id: 'usr-br', owner_status: 'active', actor_status: 'active', revoked_at: null, node_role: 'full' };
        }
        if (sql.includes('FROM sessions') || sql.includes('FROM sub_sessions')) {
          return { ok: 1 };
        }
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 1 }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    } as unknown as Database;

    bridge.handleDaemonConnection(daemonWs as never, db, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok-br' }));
    daemonWs.emit('message', JSON.stringify({
      type: P2P_WORKFLOW_MSG.DAEMON_HELLO,
      daemonId: serverId,
      capabilities: [TIMELINE_HISTORY_CANCEL_CAPABILITY],
      helloEpoch: 1,
      sentAt: Date.now(),
    }));
    return { bridge, daemonWs, db };
  }

  it('delivers reply to surviving alias sockets when primary requester disconnects first, without cancelling upstream', async () => {
    const serverId = `srv-alias-1-${Math.random().toString(36).slice(2, 8)}`;
    const { bridge, daemonWs, db } = setupBridge(serverId);
    await new Promise((r) => setTimeout(r, 10));

    const wsA = new MockWs();
    const wsB = new MockWs();
    const wsC = new MockWs();
    bridge.handleBrowserConnection(wsA as never, 'usr-br', db);
    bridge.handleBrowserConnection(wsB as never, 'usr-br', db);
    bridge.handleBrowserConnection(wsC as never, 'usr-br', db);
    await new Promise((r) => setTimeout(r, 10));

    wsA.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_proj_brain',
      requestId: 'req-a',
      limit: 50,
    }));
    wsB.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_proj_brain',
      requestId: 'req-b',
      limit: 50,
    }));
    wsC.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_proj_brain',
      requestId: 'req-c',
      limit: 50,
    }));
    await new Promise((r) => setTimeout(r, 10));

    // Only one canonical history_request forwarded to daemon
    const histReqs = daemonWs.sentStrings
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === TIMELINE_MESSAGES.HISTORY_REQUEST);
    expect(histReqs).toHaveLength(1);
    expect(histReqs[0].requestId).toBe('req-a');

    // Canonical requester disconnects while wsB and wsC are still waiting
    wsA.close();
    await new Promise((r) => setTimeout(r, 10));

    const cancelsAfterA = daemonWs.sentStrings
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === TIMELINE_MESSAGES.HISTORY_CANCEL);
    expect(cancelsAfterA).toHaveLength(0);

    // Daemon responds with canonical primary requestId 'req-a' -> surviving aliases still receive reply
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY,
      sessionName: 'deck_proj_brain',
      requestId: 'req-a',
      events: [{ eventId: 'evt-1', type: 'assistant.text', ts: 1000, seq: 1 }],
      epoch: 1,
    }));
    await new Promise((r) => setTimeout(r, 20));

    const wsBMessages = wsB.sentStrings.map((s) => JSON.parse(s)).filter((m) => m.type === TIMELINE_MESSAGES.HISTORY);
    const wsCMessages = wsC.sentStrings.map((s) => JSON.parse(s)).filter((m) => m.type === TIMELINE_MESSAGES.HISTORY);
    expect(wsBMessages).toHaveLength(1);
    expect(wsBMessages[0].requestId).toBe('req-b');
    expect(wsCMessages).toHaveLength(1);
    expect(wsCMessages[0].requestId).toBe('req-c');
    const wsAMessages = wsA.sentStrings.map((s) => JSON.parse(s)).filter((m) => m.type === TIMELINE_MESSAGES.HISTORY);
    expect(wsAMessages).toHaveLength(0);

    daemonWs.close();
  });

  it('cancels upstream using canonical requestId only when the last surviving alias disconnects', async () => {
    const serverId = `srv-alias-2-${Math.random().toString(36).slice(2, 8)}`;
    const { bridge, daemonWs, db } = setupBridge(serverId);
    await new Promise((r) => setTimeout(r, 10));

    const wsA = new MockWs();
    const wsB = new MockWs();
    bridge.handleBrowserConnection(wsA as never, 'usr-br', db);
    bridge.handleBrowserConnection(wsB as never, 'usr-br', db);
    await new Promise((r) => setTimeout(r, 10));

    wsA.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_proj_brain',
      requestId: 'req-primary',
      limit: 50,
    }));
    wsB.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_proj_brain',
      requestId: 'req-alias',
      limit: 50,
    }));
    await new Promise((r) => setTimeout(r, 10));

    // Disconnect primary -> no cancel yet
    wsA.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(daemonWs.sentStrings.some((s) => s.includes(TIMELINE_MESSAGES.HISTORY_CANCEL))).toBe(false);

    // Disconnect last alias -> cancels with canonical 'req-primary'
    wsB.close();
    await new Promise((r) => setTimeout(r, 10));
    const cancels = daemonWs.sentStrings
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === TIMELINE_MESSAGES.HISTORY_CANCEL);
    expect(cancels).toEqual([{ type: TIMELINE_MESSAGES.HISTORY_CANCEL, requestId: 'req-primary' }]);

    daemonWs.close();
  });

  it('preserves surviving alias when canonical HTTP request aborts before daemon replies', async () => {
    const serverId = `srv-alias-3-${Math.random().toString(36).slice(2, 8)}`;
    const { bridge, daemonWs, db } = setupBridge(serverId);
    await new Promise((r) => setTimeout(r, 10));

    const wsB = new MockWs();
    bridge.handleBrowserConnection(wsB as never, 'usr-br', db);
    await new Promise((r) => setTimeout(r, 10));

    const abortController = new AbortController();
    const httpPromise = bridge.requestTimelineHistory({
      sessionName: 'deck_proj_brain',
      limit: 50,
      abortSignal: abortController.signal,
    });
    const httpReq = daemonWs.sentStrings
      .map((s) => JSON.parse(s))
      .find((m) => m.type === TIMELINE_MESSAGES.HISTORY_REQUEST)!;
    expect(httpReq).toBeTruthy();

    // Browser B issues deduplicated alias with matching normalized bounds
    wsB.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_proj_brain',
      requestId: 'req-browser-b',
      limit: 50,
      budgetBytes: TIMELINE_HISTORY_LIMITS.MAX_BYTES,
    }));
    await new Promise((r) => setTimeout(r, 10));
    expect(
      daemonWs.sentStrings.map((s) => JSON.parse(s)).filter((m) => m.type === TIMELINE_MESSAGES.HISTORY_REQUEST),
    ).toHaveLength(1);

    // Abort HTTP caller while browser B survives -> no daemon cancel, browser B receives reply
    const rejected = expect(httpPromise).rejects.toThrow();
    abortController.abort();
    await rejected;
    expect(daemonWs.sentStrings.some((s) => s.includes(TIMELINE_MESSAGES.HISTORY_CANCEL))).toBe(false);

    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.HISTORY,
      sessionName: 'deck_proj_brain',
      requestId: httpReq.requestId,
      events: [{ eventId: 'evt-http-alias', type: 'assistant.text', ts: 2000, seq: 1 }],
      epoch: 1,
    }));
    await new Promise((r) => setTimeout(r, 20));

    const bMsgs = wsB.sentStrings.map((s) => JSON.parse(s)).filter((m) => m.type === TIMELINE_MESSAGES.HISTORY);
    expect(bMsgs).toHaveLength(1);
    expect(bMsgs[0].requestId).toBe('req-browser-b');

    daemonWs.close();
  });
});

describe('SQL LIMIT integer validation (clampIntLimit + routes)', () => {
  it('clampIntLimit handles NaN, Infinity, floats, negatives, zero, and non-numeric strings cleanly', () => {
    expect(clampIntLimit('abc', 50, 1, 200)).toBe(50);
    expect(clampIntLimit('10.7', 50, 1, 200)).toBe(10);
    expect(clampIntLimit(10.7, 50, 1, 200)).toBe(10);
    expect(clampIntLimit(Number.NaN, 50, 1, 200)).toBe(50);
    expect(clampIntLimit(Number.POSITIVE_INFINITY, 50, 1, 200)).toBe(50);
    expect(clampIntLimit(Number.NEGATIVE_INFINITY, 50, 1, 200)).toBe(50);
    expect(clampIntLimit(-5, 50, 1, 200)).toBe(1);
    expect(clampIntLimit('0', 50, 1, 200)).toBe(1);
    expect(clampIntLimit('999', 50, 1, 200)).toBe(200);
    expect(clampIntLimit('10abc', 50, 1, 200)).toBe(50);
  });

  it('sanitizes SQL LIMIT parameters in cron-api, tab-sharing, and shared-context routes', async () => {
    const capturedLimits: Array<{ route: string; limit: unknown }> = [];
    const ownerJwt = await signJwt({ sub: 'usr-limit', role: 'user', scope: 'session', sva: 0 }, SIGNING_KEY, 3600);
    const authHeaders = { Authorization: `Bearer ${ownerJwt}` };
    const daemonHeaders = daemonServerAuthHeaders('srv-limit', 'tok-limit');

    const db = {
      queryOne: async (sql: string) => {
        const active = activeUserAnswer(sql);
        if (active) return active;
        if (sql.includes('token_hash')) {
          return { token_hash: sha256Hex('tok-limit'), owner_status: 'active', user_id: 'usr-limit', node_role: 'full', revoked_at: null };
        }
        if (sql.includes('FROM cron_jobs WHERE id')) {
          return {
            id: 'job-1',
            user_id: 'usr-limit',
            server_id: 'srv-limit',
            project_name: null,
            name: 'job1',
            cron_expr: '* * * * *',
            target_role: 'brain',
            target_session_name: null,
            action: '{}',
            status: 'active',
          };
        }
        if (sql.includes('FROM servers')) {
          return { id: 'srv-limit', user_id: 'usr-limit', owner_status: 'active', actor_status: 'active', node_role: 'full', revoked_at: null, shared_context_runtime_config: null };
        }
        if (sql.includes('COUNT(*)')) {
          return { total_records: 0, recent_summary_count: 0, durable_candidate_count: 0, project_count: 0 };
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM cron_executions') && sql.includes('LIMIT $4')) {
          capturedLimits.push({ route: 'cron-executions-all', limit: params[3] });
        } else if (sql.includes('FROM cron_executions') && sql.includes('LIMIT $2')) {
          capturedLimits.push({ route: 'cron-job-executions', limit: params[1] });
        } else if (sql.includes('FROM share_audit_events')) {
          capturedLimits.push({ route: 'share-audit', limit: params[1] });
        } else if (sql.includes('FROM shared_context_projections')) {
          const limitIdx = sql.match(/LIMIT \$(\d+)/)?.[1];
          if (limitIdx) capturedLimits.push({ route: 'shared-context-search', limit: params[Number(limitIdx) - 1] });
        }
        return [];
      },
      execute: async () => ({ changes: 1 }),
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.route('/api/cron', cronApiRoutes);
    app.route('/api', tabSharingRoutes);
    app.route('/api', sharedContextRoutes);
    const env = makeEnv(db);

    for (const url of [
      '/api/cron/executions?mode=all&limit=abc',
      '/api/cron/executions?mode=all&limit=10.7',
      '/api/cron/executions?mode=all&limit=-5',
      '/api/cron/job-1/executions?limit=abc',
      '/api/cron/job-1/executions?limit=15.9',
      '/api/server/srv-limit/share-audit?limit=abc',
      '/api/server/srv-limit/share-audit?limit=10.5',
    ]) {
      const res = await app.request(url, { headers: authHeaders }, env);
      expect(res.status, `${url}: ${await res.clone().text()}`).toBe(200);
    }
    for (const body of [{ mode: 'list', limit: 16.8 }, { mode: 'list', limit: null }]) {
      const res = await app.request('/api/memory/search', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, env);
      expect(res.status, `memory/search: ${await res.clone().text()}`).toBe(200);
    }

    expect(capturedLimits).toEqual([
      { route: 'cron-executions-all', limit: 50 },
      { route: 'cron-executions-all', limit: 10 },
      { route: 'cron-executions-all', limit: 1 },
      { route: 'cron-job-executions', limit: 20 },
      { route: 'cron-job-executions', limit: 15 },
      { route: 'share-audit', limit: 50 },
      { route: 'share-audit', limit: 10 },
      { route: 'shared-context-search', limit: 64 },
      { route: 'shared-context-search', limit: 80 },
    ]);
    for (const entry of capturedLimits) {
      expect(Number.isSafeInteger(entry.limit)).toBe(true);
    }
  });

  it('clamps fractional limit to integer before SQL on POST /api/server/:id/shared-context/owner-private/search while keeping schema validation', async () => {
    const capturedOwnerPrivateLimits: unknown[] = [];
    const daemonHeaders = {
      ...daemonServerAuthHeaders('srv-limit', 'tok-limit'),
      'Content-Type': 'application/json',
    };

    const db = {
      queryOne: async (sql: string) => {
        const active = activeUserAnswer(sql);
        if (active) return active;
        if (sql.includes('from user_preferences') || sql.includes('FROM user_preferences')) {
          return {
            value: JSON.stringify({
              [MEMORY_FEATURE_FLAGS_BY_NAME.userPrivateSync]: true,
            }),
          };
        }
        if (sql.includes('token_hash')) {
          return {
            id: 'srv-limit',
            team_id: null,
            token_hash: sha256Hex('tok-limit'),
            owner_status: 'active',
            user_id: 'usr-limit',
            node_role: 'full',
            revoked_at: null,
          };
        }
        if (sql.includes('FROM servers')) {
          return {
            id: 'srv-limit',
            user_id: 'usr-limit',
            owner_status: 'active',
            actor_status: 'active',
            node_role: 'full',
            revoked_at: null,
          };
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM owner_private_memories')) {
          capturedOwnerPrivateLimits.push(params[params.length - 1]);
        }
        return [];
      },
      execute: async () => ({ changes: 1 }),
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.route('/api/server', serverRoutes);
    const env = makeEnv(db);

    for (const payload of [
      { query: 'ordinary project notes', limit: 10.5 },
      { query: 'ordinary project notes' },
      { query: 'ordinary project notes', limit: 25 },
    ]) {
      const res = await app.request('/api/server/srv-limit/shared-context/owner-private/search', {
        method: 'POST',
        headers: daemonHeaders,
        body: JSON.stringify(payload),
      }, env);
      expect(res.status, `owner-private/search ${JSON.stringify(payload)}: ${await res.clone().text()}`).toBe(200);
    }

    expect(capturedOwnerPrivateLimits).toEqual([10, 20, 25]);
    for (const lim of capturedOwnerPrivateLimits) {
      expect(Number.isSafeInteger(lim)).toBe(true);
    }

    const beforeInvalidCount = capturedOwnerPrivateLimits.length;
    for (const badPayload of [
      { query: 'ordinary project notes', limit: 'abc' },
      { query: 'ordinary project notes', limit: 101 },
    ]) {
      const res = await app.request('/api/server/srv-limit/shared-context/owner-private/search', {
        method: 'POST',
        headers: daemonHeaders,
        body: JSON.stringify(badPayload),
      }, env);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_body' });
    }
    expect(capturedOwnerPrivateLimits.length).toBe(beforeInvalidCount);
  });

  it('sanitizes non-integer and NaN limits in listCloudDocSummaryBatchPlan before SQL LIMIT', async () => {
    const capturedBatchLimits: unknown[] = [];
    const db = {
      queryOne: async () => ({ total: 0, skipped_unchanged: 0 }),
      query: async (_sql: string, params: unknown[] = []) => {
        capturedBatchLimits.push(params[params.length - 1]);
        return [];
      },
      execute: async () => ({ changes: 0 }),
    } as unknown as Database;

    await listCloudDocSummaryBatchPlan(db, { userId: 'usr-1', folderId: null, limit: 10.5 });
    await listCloudDocSummaryBatchPlan(db, { userId: 'usr-1', folderId: null, limit: Number.NaN });
    expect(capturedBatchLimits).toEqual([11, 101]);
  });
});
