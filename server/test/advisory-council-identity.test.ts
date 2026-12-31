import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { ADVISORY_COUNCIL_API_PATH } from '../../shared/advisory-council.js';
import {
  advisoryCouncilRoutes,
  setAdvisoryCouncilRouteDepsForTests,
} from '../src/routes/advisory-council.js';
import { WsBridge } from '../src/ws/bridge.js';
import { handleAdvisoryCouncilWsMessage } from '../src/ws/advisory-council-rpc.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_SECRET = 'test-council-identity-jwt-secret-0123456789';

function createTestDb() {
  return {
    queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      const userStatus = activeUserAnswer(s);
      if (userStatus) return userStatus as T;
      if (s.startsWith('SELECT id, user_id FROM servers WHERE id = $1')) {
        return { id: String(params[0]), user_id: 'u_owner' } as T;
      }
      if (s.startsWith('SELECT id, server_id FROM sessions WHERE server_id = $1')) {
        return { id: 'sess_1', server_id: String(params[0]) } as T;
      }
      if (s.startsWith('SELECT advisory_council_json, transport_config FROM sessions')) {
        return { advisory_council_json: null, transport_config: {} } as T;
      }
      if (s.startsWith('UPDATE sessions')) {
        return { name: String(params[1]) } as T;
      }
      if (s.startsWith('SELECT name FROM sessions')) {
        return { name: String(params[1]) } as T;
      }
      return null;
    },
    query: async <T>(): Promise<T[]> => [],
    execute: async (): Promise<void> => {},
  } as unknown as Database;
}

function createTestApp(db: Database) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db, JWT_SIGNING_KEY: JWT_SECRET, ENVIRONMENT: 'test' } as unknown as Env;
    await next();
  });
  app.route(ADVISORY_COUNCIL_API_PATH, advisoryCouncilRoutes);
  return app;
}

describe('server advisory-council /identities route validation & real WsBridge RPC forwarding', () => {
  afterEach(() => {
    setAdvisoryCouncilRouteDepsForTests(null);
  });

  it('forwards sharedIdentity (incl. empty clear), roleGuidance (incl. empty clear), apply, adopt, and get_identities through real WsBridge.sendAdvisoryCouncilRpc (P0 #1)', async () => {
    const db = createTestDb();
    const outboundFrames: Array<Record<string, unknown>> = [];
    const fakeBridge = Object.create(WsBridge.prototype) as WsBridge & {
      serverId: string;
      sendToDaemon: (payload: string) => boolean;
    };
    fakeBridge.serverId = 'srv_1';
    fakeBridge.sendToDaemon = (payload: string) => {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      outboundFrames.push(parsed);
      const requestId = String(parsed.requestId);
      const action = parsed.action;
      queueMicrotask(() => {
        void handleAdvisoryCouncilWsMessage(db, 'srv_1', {
          type: 'advisory_council.apply_result',
          requestId,
          result: {
            ok: true,
            config: {
              templateId: null,
              slots: [],
              ...(typeof parsed.sharedIdentity === 'string' && parsed.sharedIdentity
                ? { sharedIdentity: parsed.sharedIdentity }
                : {}),
              updatedAt: 2000,
            },
            ...(action === 'get_identities'
              ? {
                  slotIdentities: {
                    slot_1: { content: 'Custom adopted text', source: 'custom', overLimit: false },
                  },
                }
              : {}),
          },
        });
      });
      return true;
    };

    setAdvisoryCouncilRouteDepsForTests({
      getBridge: () => fakeBridge,
    });

    const app = createTestApp(db);
    const token = signJwt({ sub: 'u_owner', role: 'owner', type: 'web' }, JWT_SECRET, 3600);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Missing both sharedIdentity and slotId -> 400
    const badEmpty = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain' }),
    });
    expect(badEmpty.status).toBe(400);

    // Over-limit sharedIdentity (>4000 chars) -> 400
    const tooLongShared = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', sharedIdentity: 'x'.repeat(4001) }),
    });
    expect(tooLongShared.status).toBe(400);

    // Over-limit individual identity (>2000 chars) -> 400
    const tooLongInd = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', slotId: 'slot_1', roleGuidance: 'y'.repeat(2001) }),
    });
    expect(tooLongInd.status).toBe(400);

    // Clear sharedIdentity ("") through real WsBridge.sendAdvisoryCouncilRpc.
    const clrRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', sharedIdentity: '' }),
    });
    expect(clrRes.status).toBe(200);
    expect(outboundFrames.at(-1)).toMatchObject({
      type: 'advisory_council.apply_request',
      action: 'update_identities',
      sessionName: 'deck_app_brain',
      sharedIdentity: '',
    });

    // Update & clear individual roleGuidance through real WsBridge.sendAdvisoryCouncilRpc (including alias).
    const aliasRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', slotId: 'slot_1', individualIdentity: 'Check SQL locks.' }),
    });
    expect(aliasRes.status).toBe(200);
    expect(outboundFrames.at(-1)).toMatchObject({
      action: 'update_identities',
      slotId: 'slot_1',
      roleGuidance: 'Check SQL locks.',
    });

    const clrIndRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', slotId: 'slot_1', roleGuidance: '' }),
    });
    expect(clrIndRes.status).toBe(200);
    expect(outboundFrames.at(-1)).toMatchObject({
      action: 'update_identities',
      slotId: 'slot_1',
      roleGuidance: '',
    });

    // apply preserves sharedIdentity (including explicit "") and omits it when absent.
    const applyWithShared = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', templateId: 'lightweight_1', sharedIdentity: '' }),
    });
    expect(applyWithShared.status).toBe(200);
    expect(outboundFrames.at(-1)).toMatchObject({
      action: 'apply',
      sharedIdentity: '',
    });

    const applyWithoutShared = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', templateId: 'lightweight_1' }),
    });
    expect(applyWithoutShared.status).toBe(200);
    expect('sharedIdentity' in (outboundFrames.at(-1) ?? {})).toBe(false);

    // adopt preserves roleGuidance.
    const adoptRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/adopt?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionName: 'deck_app_brain',
        subSessionName: 'deck_sub_worker',
        roleGuidance: 'Adopted focus.',
      }),
    });
    expect(adoptRes.status).toBe(200);
    expect(outboundFrames.at(-1)).toMatchObject({
      action: 'adopt_subsession',
      subSessionName: 'deck_sub_worker',
      roleGuidance: 'Adopted focus.',
    });

    // GET /config?includeIdentities=1 fetches live slotIdentities via real WsBridge
    // and MUST NOT persist config or broadcast even if daemon returns a config payload (R3 P0 #2).
    let configWrites = 0;
    const trackingDb = {
      queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('UPDATE sessions')) configWrites += 1;
        return db.queryOne<T>(sql, params);
      },
      query: db.query,
      execute: db.execute,
    } as unknown as Database;
    const broadcasts: Array<Record<string, unknown>> = [];
    const roBridge = Object.create(WsBridge.prototype) as WsBridge & {
      serverId: string;
      sendToDaemon: (payload: string) => boolean;
    };
    roBridge.serverId = 'srv_1';
    roBridge.sendToDaemon = (payload: string) => {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      outboundFrames.push(parsed);
      queueMicrotask(() => {
        void handleAdvisoryCouncilWsMessage(
          trackingDb,
          'srv_1',
          {
            type: 'advisory_council.apply_result',
            requestId: String(parsed.requestId),
            result: {
              ok: true,
              config: { templateId: null, slots: [], updatedAt: 99999 },
              slotIdentities: {
                slot_1: { content: 'Custom adopted text', source: 'custom', overLimit: false, sessionName: 'deck_sub_1' },
              },
            },
          },
          (frame) => { broadcasts.push(frame); },
        );
      });
      return true;
    };
    setAdvisoryCouncilRouteDepsForTests({ getBridge: () => roBridge });

    const cfgRes = await app.request(
      `${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain&includeIdentities=1`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(cfgRes.status).toBe(200);
    expect(outboundFrames.at(-1)).toMatchObject({
      action: 'get_identities',
      sessionName: 'deck_app_brain',
    });
    const cfgBody = await cfgRes.json() as { slotIdentities?: Record<string, { content: string; sessionName?: string }> };
    expect(cfgBody.slotIdentities?.slot_1?.content).toBe('Custom adopted text');
    expect(configWrites).toBe(0);
    expect(broadcasts).toHaveLength(0);
  });
});
