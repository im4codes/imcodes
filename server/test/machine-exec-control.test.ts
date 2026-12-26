import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { MACHINE_ACTION, MACHINE_DENIAL_REASON } from '../../shared/machine-access-policy.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';
import { execRemoteList, execRemoteStop } from '../../src/daemon/machine-exec-client.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { createMachineExecRoutes, machineExecAuditIntentStore, type ExecIntentStore } from '../src/routes/machine-exec.js';
import {
  configureMachineExecAuditBufferForTests,
  flushMachineExecAuditBuffer,
  resetMachineExecAuditBuffersForTests,
} from '../src/security/machine-exec-audit.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import * as sharedMachineAuthority from '../src/share/shared-machine-authority.js';
import { WsBridge } from '../src/ws/bridge.js';
import { environment as daemonTokenEnv, headers as daemonHeaders, token as daemonToken } from './helpers/daemon-token-env.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

class MockDaemonWs extends EventEmitter {
  sentStrings: string[] = [];
  readyState = WebSocket.OPEN;
  send(data: string | Buffer) {
    this.sentStrings.push(typeof data === 'string' ? data : data.toString('utf8'));
  }
  close() {
    this.readyState = WebSocket.CLOSED;
  }
  ping() {}
}

function makeControlDb(opts: {
  sourceServerId: string;
  sourceTokenHash: string;
  sourceRole?: string;
  targetServerId: string;
  targetNodeId?: string;
  targetTokenHash?: string;
}): Database {
  const targetNodeId = opts.targetNodeId ?? '1234567890';
  const targetTokenHash = opts.targetTokenHash ?? sha256('target-secret');
  const queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
    const lower = sql.toLowerCase();
    if (lower.includes('from servers')) {
      const idParam = params[0];
      if (idParam === opts.sourceServerId) {
        return {
          owner_status: USER_STATUS.ACTIVE,
          id: opts.sourceServerId,
          token_hash: opts.sourceTokenHash,
          user_id: 'user-1',
          team_id: null,
          node_role: opts.sourceRole ?? NODE_ROLE.FULL,
          revoked_at: null,
        } as T;
      }
      if (idParam === opts.targetServerId || idParam === targetNodeId) {
        return {
          owner_status: USER_STATUS.ACTIVE,
          id: opts.targetServerId,
          node_id: targetNodeId,
          token_hash: targetTokenHash,
          user_id: 'user-1',
          team_id: null,
          node_role: NODE_ROLE.CONTROLLED,
          revoked_at: null,
        } as T;
      }
    }
    if (lower.includes('from users')) {
      return {
        id: 'user-1',
        username: 'owner',
        status: USER_STATUS.ACTIVE,
        sessions_valid_after: 0,
      } as T;
    }
    return null;
  };
  const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const lower = sql.toLowerCase();
    if (lower.includes('from servers')) {
      const row = await queryOne<T>(sql, params);
      return row ? [row] : [];
    }
    return [];
  };
  return {
    queryOne,
    query,
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;
}

function buildTestControlApp(db: Database, intentStore?: ExecIntentStore) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-jwt-signing-key-padding-32bytes',
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    await next();
  });
  app.route('/api/machine/exec', createMachineExecRoutes(undefined, intentStore));
  return app;
}

describe('machine exec list & stop routes + WsBridge round-trip', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetMachineActionGateForTests();
  });

  it('daemon-token policy admits FULL credentials and blocks CONTROLLED credentials on /list and /stop', async () => {
    for (const path of ['/api/machine/exec/list', '/api/machine/exec/stop']) {
      expect(matchDaemonTokenRoute('POST', path, NODE_ROLE.FULL)).toBeDefined();
      expect(matchDaemonTokenRoute('POST', path, NODE_ROLE.CONTROLLED)).toBeUndefined();
      const controlledApp = buildApp(daemonTokenEnv(NODE_ROLE.CONTROLLED));
      const denied = await controlledApp.request(path, {
        method: 'POST',
        headers: daemonHeaders,
        body: JSON.stringify(path.endsWith('/stop') ? { all: true } : {}),
      });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ ok: false, error: 'forbidden', reason: 'scoped_auth' });
    }
  });

  it('enforces MACHINE_ACTION.EXEC admission and strict workload target validation on /list and /stop', async () => {
    const sourceId = 'full-src-1';
    const targetId = 'ctl-tgt-1';
    const db = makeControlDb({
      sourceServerId: sourceId,
      sourceTokenHash: sha256(daemonToken),
      targetServerId: targetId,
    });
    const app = buildTestControlApp(db);
    const authHeaders = {
      'content-type': 'application/json',
      'X-Server-Id': sourceId,
      authorization: `Bearer ${daemonToken}`,
    };

    // Unauthenticated
    const unauth = await app.request(`/api/machine/exec/list?serverId=${targetId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauth.status).toBe(401);

    // Invalid workload targets rejected at HTTP boundary before dispatch
    for (const badBody of [
      {},
      { workload: 'imcodes-edge.service' },
      { workload: 'session-1.scope' },
      { workload: '../evil.scope' },
      { workload: 'corr-1', extra: true },
    ]) {
      const r = await app.request(`/api/machine/exec/stop?serverId=${targetId}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(badBody),
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ ok: false, reason: 'invalid_request' });
    }

    // Viewer / exec-disabled denied via MACHINE_ACTION.EXEC
    const admitSpy = vi.spyOn(sharedMachineAuthority, 'admitMachineActionCached');
    admitSpy.mockResolvedValue({
      ok: false,
      action: MACHINE_ACTION.EXEC,
      reason: MACHINE_DENIAL_REASON.NO_ACCESS,
      subject: null,
    });
    const viewerList = await app.request(`/api/machine/exec/list?serverId=${targetId}`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    expect(viewerList.status).toBe(403);
    expect(await viewerList.json()).toMatchObject({ ok: false, reason: 'target_forbidden' });

    admitSpy.mockResolvedValue({
      ok: false,
      action: MACHINE_ACTION.EXEC,
      reason: MACHINE_DENIAL_REASON.EXEC_DISABLED,
      subject: null,
    });
    const disabledStop = await app.request(`/api/machine/exec/stop?serverId=${targetId}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ all: true }),
    });
    expect(disabledStop.status).toBe(403);
    expect(await disabledStop.json()).toMatchObject({ ok: false, reason: 'exec_disabled' });
  });

  it('relays execRemoteList and execRemoteStop end-to-end over WsBridge and records durable intent', async () => {
    const sourceId = 'full-src-ws';
    const targetId = `ctl-tgt-ws-${Date.now()}`;
    const targetToken = 'target-ws-secret';
    const db = makeControlDb({
      sourceServerId: sourceId,
      sourceTokenHash: sha256(daemonToken),
      targetServerId: targetId,
      targetTokenHash: sha256(targetToken),
    });

    const recorded: Array<{ correlationId: string; shell: string }> = [];
    const settled: Array<{ correlationId: string; outcome: string }> = [];
    const intentStore: ExecIntentStore = {
      record: async (_db, intent) => {
        recorded.push({ correlationId: intent.correlationId, shell: intent.shell });
      },
      settle: async (_db, correlationId, outcome) => {
        settled.push({ correlationId, outcome });
      },
    };
    const mockAllow = {
      ok: true as const,
      action: MACHINE_ACTION.EXEC,
      subject: {
        accessRole: 'owner' as const,
        accessSource: 'owner' as const,
        execGranted: true,
        execEnabled: true,
        participantTurn: false,
      },
      target: {
        id: targetId,
        node_id: '1234567890',
        user_id: 'user-1',
        node_role: NODE_ROLE.CONTROLLED,
        exec_enabled: true,
        revoked_at: null,
        access_role: 'owner',
        access_source: 'owner',
        exec_granted: true,
      } as never,
    };
    vi.spyOn(sharedMachineAuthority, 'admitMachineActionCached').mockResolvedValue(mockAllow);
    vi.spyOn(sharedMachineAuthority, 'admitMachineActionFresh').mockResolvedValue(mockAllow);

    const app = buildTestControlApp(db, intentStore);

    // Offline target returns 503 target_unavailable
    const offlineList = await execRemoteList({
      serverUrl: 'http://relay.local',
      sourceServerId: sourceId,
      sourceToken: daemonToken,
      targetServerId: targetId,
      fetchImpl: (url, init) => app.request(new URL(String(url)).pathname + new URL(String(url)).search, init),
    });
    expect(offlineList).toMatchObject({ ok: false, reason: 'target_unavailable', httpStatus: 503 });

    // Connect mock controlled node to WsBridge
    const bridge = WsBridge.get(targetId);
    const daemonWs = new MockDaemonWs();
    bridge.handleDaemonConnection(daemonWs as never, db, {} as never);
    daemonWs.emit('message', JSON.stringify({ type: 'auth', serverId: targetId, token: targetToken }));
    await new Promise((r) => setTimeout(r, 20));

    // Auto-answer outbound machine.exec_list / machine.exec_stop frames
    const origSend = daemonWs.send.bind(daemonWs);
    daemonWs.send = (raw: string | Buffer) => {
      origSend(raw);
      const parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) as {
        type: string;
        correlationId: string;
        workload?: string;
      };
      if (parsed.type === DAEMON_COMMAND_TYPES.MACHINE_EXEC_LIST) {
        queueMicrotask(() => {
          daemonWs.emit('message', JSON.stringify({
            type: DAEMON_MSG.MACHINE_EXEC_LIST_RESULT,
            correlationId: parsed.correlationId,
            ok: true,
            workloads: [{
              id: 'run-1',
              unit: 'imcodes-exec-run-1.scope',
              shell: 'sh',
              commandPreview: 'python3 train.py',
              pid: 4321,
              rssBytes: 65536,
              elapsedMs: 2500,
              state: 'running',
              tracked: true,
            }],
            liveScopeCount: 1,
            maxLiveScopes: 16,
            sliceMemoryBytes: 65536,
            hostTotalRamBytes: 16_000_000_000,
            hostAvailableRamBytes: 8_000_000_000,
          }));
        });
      } else if (parsed.type === DAEMON_COMMAND_TYPES.MACHINE_EXEC_STOP) {
        queueMicrotask(() => {
          daemonWs.emit('message', JSON.stringify({
            type: DAEMON_MSG.MACHINE_EXEC_STOP_RESULT,
            correlationId: parsed.correlationId,
            ok: true,
            stopped: [parsed.workload ?? 'run-1'],
            notFound: [],
          }));
        });
      }
    };

    const fetchViaHono = ((url: string, init?: RequestInit) =>
      app.request(new URL(String(url)).pathname + new URL(String(url)).search, init)) as unknown as typeof fetch;

    const listOk = await execRemoteList({
      serverUrl: 'http://relay.local',
      sourceServerId: sourceId,
      sourceToken: daemonToken,
      targetServerId: targetId,
      fetchImpl: fetchViaHono,
    });
    expect(listOk).toMatchObject({
      ok: true,
      liveScopeCount: 1,
      maxLiveScopes: 16,
      workloads: [{ id: 'run-1', unit: 'imcodes-exec-run-1.scope', state: 'running', tracked: true }],
    });

    const stopOk = await execRemoteStop({
      serverUrl: 'http://relay.local',
      sourceServerId: sourceId,
      sourceToken: daemonToken,
      targetServerId: targetId,
      workload: 'imcodes-exec-run-1.scope',
      fetchImpl: fetchViaHono,
    });
    expect(stopOk).toEqual({ ok: true, stopped: ['imcodes-exec-run-1.scope'], notFound: [] });
    expect(recorded.map((r) => r.shell)).toEqual(['control_list', 'control_list', 'control_stop']);
    expect(settled.map((s) => s.outcome)).toEqual(['not_dispatched', 'completed', 'completed']);
  });

  it('retains auditHandle through admitControlRequest so evicted /list and /stop intents still upgrade pending -> terminal', async () => {
    resetMachineExecAuditBuffersForTests();
    const rowsByCorrelation = new Map<string, { shell: string; outcome: string }>();
    const sourceId = 'ctl-src-evict';
    const targetId = 'ctl-tgt-evict';
    const baseDb = makeControlDb({
      sourceServerId: sourceId,
      sourceTokenHash: sha256(daemonToken),
      targetServerId: targetId,
    });
    const trackingDb = Object.assign(Object.create(baseDb), {
      execute: async (sql: string, params: unknown[] = []) => {
        if (/INSERT INTO machine_exec_audit/i.test(sql)) {
          const colsPerRow = 18;
          const rowCount = params.length / colsPerRow;
          for (let i = 0; i < rowCount; i += 1) {
            const cid = String(params[i * colsPerRow]);
            const nextOutcome = String(params[i * colsPerRow + 7]);
            const prev = rowsByCorrelation.get(cid);
            if (prev && nextOutcome === 'pending' && prev.outcome !== 'pending') continue;
            rowsByCorrelation.set(cid, {
              shell: String(params[i * colsPerRow + 6]),
              outcome: nextOutcome,
            });
          }
          return { changes: rowCount };
        }
        return { changes: 0 };
      },
    }) as Database;
    configureMachineExecAuditBufferForTests(trackingDb, {
      maxBatchSize: 10,
      maxPendingIntents: 1,
      flushIntervalMs: 60_000,
    });
    const admittedTarget = {
      ok: true,
      target: {
        id: targetId,
        user_id: 'user-1',
        access_source: 'owner',
        exec_enabled: true,
        access_expires_at: null,
      },
    } as never;
    const admitSpy = vi.spyOn(sharedMachineAuthority, 'admitMachineActionCached').mockResolvedValue(admittedTarget);
    const admitFreshSpy = vi.spyOn(sharedMachineAuthority, 'admitMachineActionFresh').mockResolvedValue(admittedTarget);
    let releaseList!: () => void;
    let listStarted!: () => void;
    let didStartList = false;
    const listStartedPromise = new Promise<void>((resolve) => { listStarted = resolve; });
    const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = {
        DB: trackingDb,
        JWT_SIGNING_KEY: 'test-jwt-signing-key-padding-32bytes',
        BOT_ENCRYPTION_KEY: 'a'.repeat(32),
        TRUSTED_PROXIES: '',
        SERVER_URL: 'http://localhost',
      } as unknown as Env;
      await next();
    });
    app.route('/api/machine/exec', createMachineExecRoutes(undefined, machineExecAuditIntentStore, {
      list: async (_t, frame) => {
        didStartList = true;
        listStarted();
        await listGate;
        return {
          online: true,
          result: {
            type: DAEMON_MSG.MACHINE_EXEC_LIST_RESULT,
            correlationId: frame.correlationId,
            ok: true,
            workloads: [],
          },
        };
      },
      stop: async () => ({ online: false }),
    }));

    try {
      const reqHeaders = {
        'X-Server-Id': sourceId,
        authorization: `Bearer ${daemonToken}`,
        'content-type': 'application/json',
      };
      const listReq = app.request(`/api/machine/exec/list?serverId=${targetId}`, {
        method: 'POST',
        headers: reqHeaders,
        body: '{}',
      });
      await Promise.race([
        listStartedPromise,
        listReq.then(async (res) => {
          if (!didStartList) throw new Error(`list request exited early with ${res.status}: ${await res.text()}`);
        }),
      ]);
      // Second control request (/stop) evicts delayed /list from pendingIntents (maxPendingIntents=1).
      const stopRes = await app.request(`/api/machine/exec/stop?serverId=${targetId}`, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ all: true }),
      });
      expect(stopRes.status).toBe(503);
      await flushMachineExecAuditBuffer(trackingDb);
      const listEntryBefore = [...rowsByCorrelation.values()].find((r) => r.shell === 'control_list');
      expect(listEntryBefore?.outcome).toBe('pending');

      releaseList();
      const listRes = await listReq;
      expect(listRes.status).toBe(200);
      await flushMachineExecAuditBuffer(trackingDb);
      const outcomes = [...rowsByCorrelation.values()].sort((a, b) => a.shell.localeCompare(b.shell));
      expect(outcomes).toEqual([
        { shell: 'control_list', outcome: 'completed' },
        { shell: 'control_stop', outcome: 'not_dispatched' },
      ]);
    } finally {
      admitSpy.mockRestore();
      admitFreshSpy.mockRestore();
      resetMachineExecAuditBuffersForTests();
    }
  });
});
