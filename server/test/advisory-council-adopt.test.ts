import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import {
  ADVISORY_COUNCIL_API_PATH,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_WIRE_MSG,
} from '../../shared/advisory-council.js';
import {
  advisoryCouncilRoutes,
  setAdvisoryCouncilRouteDepsForTests,
} from '../src/routes/advisory-council.js';
import {
  __clearPendingAdvisoryCouncilRpcsForTests,
  handleAdvisoryCouncilWsMessage,
  setAdvisoryCouncilRpcDepsForTests,
} from '../src/ws/advisory-council-rpc.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_SECRET = 'test-advisory-council-adopt-secret-0123456789';

function createFakeDb() {
  const servers = new Map<string, { id: string; user_id: string }>([
    ['srv_1', { id: 'srv_1', user_id: 'u_owner' }],
  ]);
  const sessions = new Map<string, { advisory_council_json: string | null; transport_config: Record<string, unknown> }>([
    ['srv_1/deck_app_brain', { advisory_council_json: null, transport_config: {} }],
  ]);
  const quickCollabRows: Array<{ id: string; user_id: string; host_server_id: string; host_session_key: string; target_server_id: string; target_session_key: string }> = [];
  let failQuickCollabDelete = false;

  const queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, user_id FROM servers WHERE id = $1')) {
      return (servers.get(String(params[0])) ?? null) as T | null;
    }
    if (s.startsWith('SELECT advisory_council_json, transport_config FROM sessions')) {
      return (sessions.get(`${params[0]}/${params[1]}`) ?? null) as T | null;
    }
    if (s.startsWith('SELECT name FROM sessions WHERE server_id = $1 AND name = $2')) {
      return (sessions.has(`${params[0]}/${params[1]}`) ? { name: String(params[1]) } : null) as T | null;
    }
    if (s.startsWith('UPDATE sessions SET advisory_council_json = $3::text')) {
      const key = `${params[0]}/${params[1]}`;
      const row = sessions.get(key);
      if (!row) return null;
      const existingUpdatedAt = Number((row.transport_config?.advisoryCouncil as { updatedAt?: number } | undefined)?.updatedAt ?? 0);
      if (existingUpdatedAt > Number(params[4])) return null;
      row.advisory_council_json = String(params[2]);
      row.transport_config = { ...row.transport_config, advisoryCouncil: JSON.parse(String(params[3])) };
      return { name: String(params[1]) } as T;
    }
    return activeUserAnswer(sql) as T | null;
  };

  const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('DELETE FROM quick_collab_agents')) {
      if (failQuickCollabDelete) {
        throw new Error('simulated quick_collab_agents delete failure');
      }
      const serverId = String(params[0]);
      const hostSessionKey = String(params[1]);
      const targets = new Set(params.slice(2).map(String));
      const ownerId = servers.get(serverId)?.user_id;
      const deleted: Array<{ id: string; user_id: string }> = [];
      for (let i = quickCollabRows.length - 1; i >= 0; i -= 1) {
        const r = quickCollabRows[i]!;
        if (
          r.user_id === ownerId
          && r.host_server_id === serverId
          && r.host_session_key === hostSessionKey
          && r.target_server_id === serverId
          && targets.has(r.target_session_key)
        ) {
          deleted.push({ id: r.id, user_id: r.user_id });
          quickCollabRows.splice(i, 1);
        }
      }
      return deleted as T[];
    }
    return [];
  };

  const db = {
    queryOne,
    query,
    execute: async () => 1,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      // Snapshot state for atomic rollback on error.
      const prevSessions = new Map([...sessions.entries()].map(([k, v]) => [k, structuredClone(v)]));
      const prevRows = structuredClone(quickCollabRows);
      try {
        return await fn(db as unknown as Database);
      } catch (err) {
        sessions.clear();
        for (const [k, v] of prevSessions.entries()) sessions.set(k, v);
        quickCollabRows.splice(0, quickCollabRows.length, ...prevRows);
        throw err;
      }
    },
  } as unknown as Database;

  return {
    db,
    sessions,
    quickCollabRows,
    setFailQuickCollabDelete: (v: boolean) => { failQuickCollabDelete = v; },
  };
}

async function createApp(db: Database) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db, JWT_SIGNING_KEY: JWT_SECRET } as unknown as Env;
    await next();
  });
  app.route(ADVISORY_COUNCIL_API_PATH, advisoryCouncilRoutes);
  const ownerToken = await signJwt({ sub: 'u_owner' }, JWT_SECRET, 3600);
  const otherToken = await signJwt({ sub: 'u_other' }, JWT_SECRET, 3600);
  return { app, ownerToken, otherToken };
}

describe('server/routes/advisory-council adopt & detach', () => {
  afterEach(() => {
    setAdvisoryCouncilRouteDepsForTests(null);
    setAdvisoryCouncilRpcDepsForTests(null);
    __clearPendingAdvisoryCouncilRpcsForTests();
  });

  it('degrades gracefully when daemon is offline on GET /adoptable-subsessions', async () => {
    const { db } = createFakeDb();
    const { app, ownerToken } = await createApp(db);
    setAdvisoryCouncilRouteDepsForTests({ getBridge: () => null });

    const res = await app.request(
      `${ADVISORY_COUNCIL_API_PATH}/adoptable-subsessions?serverId=srv_1&sessionName=deck_app_brain`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    );
    expect(res.status).toBe(200);
    const json = await res.json() as { adoptableSubSessions: unknown[]; daemonOffline: boolean };
    expect(json.adoptableSubSessions).toEqual([]);
    expect(json.daemonOffline).toBe(true);
  });

  it('adopts a sub-session via RPC, cleans stale quick_collab_agents row, and maps conflict errors', async () => {
    const { db } = createFakeDb();
    const { app, ownerToken, otherToken } = await createApp(db);
    const cleanup = vi.fn(async () => 1);
    const rpcSpy = vi.fn(async (params: { action: string; subSessionName?: string }) => {
      if (params.subSessionName === 'deck_sub_busy') {
        return { ok: false, error: ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR, message: 'busy' };
      }
      if (params.subSessionName === 'deck_sub_dup') {
        return { ok: false, error: ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR, message: 'dup' };
      }
      return {
        ok: true,
        adoptedSessionName: params.subSessionName,
        config: {
          templateId: null,
          slots: [{ slotId: 'adopted_1', roleKey: 'custom_advisor', roleLabel: 'Scout', sessionName: params.subSessionName, adopted: true }],
          updatedAt: 2000,
        },
      };
    });
    setAdvisoryCouncilRouteDepsForTests({
      getBridge: () => ({ sendAdvisoryCouncilRpc: rpcSpy }),
      cleanupQuickCollabAgent: cleanup,
    });

    // Reject foreign user.
    const forbidden = await app.request(`${ADVISORY_COUNCIL_API_PATH}/adopt?serverId=srv_1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', subSessionName: 'deck_sub_1' }),
    });
    expect(forbidden.status).toBe(403);

    // Reject non-sub-session target.
    const nonSub = await app.request(`${ADVISORY_COUNCIL_API_PATH}/adopt?serverId=srv_1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', subSessionName: 'deck_other_brain' }),
    });
    expect(nonSub.status).toBe(400);

    // Maps in-open-pair to 409 without cleaning quick-collab row.
    const busy = await app.request(`${ADVISORY_COUNCIL_API_PATH}/adopt?serverId=srv_1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', subSessionName: 'deck_sub_busy' }),
    });
    expect(busy.status).toBe(409);
    expect(cleanup).not.toHaveBeenCalled();

    // Success calls cleanup for stale quick_collab_agents row.
    const ok = await app.request(`${ADVISORY_COUNCIL_API_PATH}/adopt?serverId=srv_1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', subSessionName: 'deck_sub_1', roleLabel: 'Scout' }),
    });
    expect(ok.status).toBe(200);
    expect(cleanup).toHaveBeenCalledWith(db, {
      userId: 'u_owner',
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      targetSessionKey: 'deck_sub_1',
    });
  });

  it('detaches a council slot via fallback sendToDaemon with preserved this-binding', async () => {
    const { db } = createFakeDb();
    const { app, ownerToken } = await createApp(db);

    const bridge = {
      tag: 'bound-bridge',
      sendToDaemon(this: { tag: string }, payload: string): boolean {
        if (this?.tag !== 'bound-bridge') return false;
        const parsed = JSON.parse(payload) as { requestId: string; action: string; slotId: string };
        expect(parsed.action).toBe('detach_slot');
        expect(parsed.slotId).toBe('adopted_1');
        queueMicrotask(() => {
          void handleAdvisoryCouncilWsMessage(db, 'srv_1', {
            type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
            requestId: parsed.requestId,
            sessionName: 'deck_app_brain',
            result: {
              ok: true,
              removedSlots: ['adopted_1'],
              config: { templateId: null, slots: [], updatedAt: 3000 },
            },
          });
        });
        return true;
      },
    };
    setAdvisoryCouncilRouteDepsForTests({ getBridge: () => bridge });

    const res = await app.request(`${ADVISORY_COUNCIL_API_PATH}/detach?serverId=srv_1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', slotId: 'adopted_1' }),
    });
    expect(res.status).toBe(200);
    const json = await res.json() as { ok: boolean; config: { slots: unknown[] } };
    expect(json.ok).toBe(true);
    expect(json.config.slots).toEqual([]);
  });

  it('cleans quick_collab_agents atomically on MCP CONFIG_SYNC, skips stale sync, rolls back on delete error, and surfaces POST /adopt cleanup error', async () => {
    const fake = createFakeDb();
    const { app, ownerToken } = await createApp(fake.db);
    fake.quickCollabRows.push({
      id: 'qca_1',
      user_id: 'u_owner',
      host_server_id: 'srv_1',
      host_session_key: 'deck_app_brain',
      target_server_id: 'srv_1',
      target_session_key: 'deck_sub_mcp',
    });
    const cleanedSpy = vi.fn(async () => undefined);
    setAdvisoryCouncilRpcDepsForTests({ onQuickCollabAgentsCleaned: cleanedSpy });

    // Stale delete failure rolls back session config update so retry can succeed cleanly.
    const broadcasts: Record<string, unknown>[] = [];
    fake.setFailQuickCollabDelete(true);
    await handleAdvisoryCouncilWsMessage(
      fake.db,
      'srv_1',
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC,
        sessionName: 'deck_app_brain',
        config: {
          templateId: null,
          slots: [{ slotId: 'adopted_1', roleKey: 'custom_advisor', roleLabel: 'MCP Sub', sessionName: 'deck_sub_mcp', adopted: true }],
          updatedAt: 5000,
        },
      },
      (frame) => broadcasts.push(frame),
    );
    expect(fake.sessions.get('srv_1/deck_app_brain')?.advisory_council_json).toBeNull();
    expect(fake.quickCollabRows).toHaveLength(1);
    expect(broadcasts).toHaveLength(0);

    // Retry succeeds atomically and deletes stale quick_collab_agents row + notifies.
    fake.setFailQuickCollabDelete(false);
    await handleAdvisoryCouncilWsMessage(
      fake.db,
      'srv_1',
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC,
        sessionName: 'deck_app_brain',
        config: {
          templateId: null,
          slots: [{ slotId: 'adopted_1', roleKey: 'custom_advisor', roleLabel: 'MCP Sub', sessionName: 'deck_sub_mcp', adopted: true }],
          updatedAt: 5000,
        },
      },
      (frame) => broadcasts.push(frame),
    );
    expect(fake.quickCollabRows).toHaveLength(0);
    expect(cleanedSpy).toHaveBeenCalledTimes(1);
    expect(broadcasts).toHaveLength(1);

    // Detaching afterward leaves zero resurrected @all rows.
    await handleAdvisoryCouncilWsMessage(fake.db, 'srv_1', {
      type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC,
      sessionName: 'deck_app_brain',
      config: { templateId: null, slots: [], updatedAt: 6000 },
    });
    expect(fake.quickCollabRows).toHaveLength(0);

    // Direct older CONFIG_SYNC does not touch newly added row.
    fake.quickCollabRows.push({
      id: 'qca_2',
      user_id: 'u_owner',
      host_server_id: 'srv_1',
      host_session_key: 'deck_app_brain',
      target_server_id: 'srv_1',
      target_session_key: 'deck_sub_newer',
    });
    await handleAdvisoryCouncilWsMessage(fake.db, 'srv_1', {
      type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC,
      sessionName: 'deck_app_brain',
      config: {
        templateId: null,
        slots: [{ slotId: 'adopted_2', roleKey: 'custom_advisor', roleLabel: 'Older', sessionName: 'deck_sub_newer', adopted: true }],
        updatedAt: 4000,
      },
    });
    expect(fake.quickCollabRows).toHaveLength(1);

    // POST /adopt propagates cleanup failure as HTTP 502 instead of swallowing.
    setAdvisoryCouncilRouteDepsForTests({
      getBridge: () => ({
        sendAdvisoryCouncilRpc: async () => ({
          ok: true,
          config: {
            templateId: null,
            slots: [{ slotId: 'adopted_3', roleKey: 'custom_advisor', roleLabel: 'Fail', sessionName: 'deck_sub_fail', adopted: true }],
            updatedAt: 7000,
          },
        }),
      }),
      cleanupQuickCollabAgent: async () => {
        throw new Error('cleanup exploded');
      },
    });
    const res = await app.request(`${ADVISORY_COUNCIL_API_PATH}/adopt?serverId=srv_1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', subSessionName: 'deck_sub_fail' }),
    });
    expect(res.status).toBe(502);
  });
});
