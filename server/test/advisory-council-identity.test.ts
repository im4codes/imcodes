import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { ADVISORY_COUNCIL_API_PATH } from '../../shared/advisory-council.js';
import {
  advisoryCouncilRoutes,
  setAdvisoryCouncilRouteDepsForTests,
} from '../src/routes/advisory-council.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_SECRET = 'test-council-identity-jwt-secret-0123456789';

function createTestApp() {
  const db = {
    queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      const userStatus = activeUserAnswer(s);
      if (userStatus) return userStatus as T;
      if (s.startsWith('SELECT id, user_id FROM servers WHERE id = $1')) {
        return { id: String(params[0]), user_id: 'u_owner' } as T;
      }
      if (s.startsWith('SELECT advisory_council_json, transport_config FROM sessions')) {
        return { advisory_council_json: null, transport_config: {} } as T;
      }
      return null;
    },
    query: async <T>(): Promise<T[]> => [],
  } as unknown as Database;

  const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: db, JWT_SIGNING_KEY: JWT_SECRET, ENVIRONMENT: 'test' } as unknown as Env;
    await next();
  });
  app.route(ADVISORY_COUNCIL_API_PATH, advisoryCouncilRoutes);
  return app;
}

describe('server advisory-council /identities route validation & RPC forwarding', () => {
  afterEach(() => {
    setAdvisoryCouncilRouteDepsForTests(null);
  });

  it('validates bounds and forwards update_identities including empty clear to daemon RPC', async () => {
    const rpcSpy = vi.fn(async (params) => ({
      ok: true,
      config: {
        templateId: null,
        slots: [],
        ...(params.sharedIdentity ? { sharedIdentity: params.sharedIdentity } : {}),
        updatedAt: 2000,
      },
    }));
    setAdvisoryCouncilRouteDepsForTests({
      getBridge: () => ({ sendAdvisoryCouncilRpc: rpcSpy }),
    });

    const app = createTestApp();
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

    // Valid sharedIdentity clear ("") forwarded verbatim so daemon distinguishes clear from omit.
    const clrRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', sharedIdentity: '' }),
    });
    expect(clrRes.status).toBe(200);
    expect(rpcSpy).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_app_brain',
      action: 'update_identities',
      sharedIdentity: '',
    }));

    // individualIdentity alias maps cleanly to roleGuidance.
    const aliasRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/identities?serverId=srv_1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionName: 'deck_app_brain', slotId: 'slot_1', individualIdentity: 'Check SQL locks.' }),
    });
    expect(aliasRes.status).toBe(200);
    expect(rpcSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'update_identities',
      slotId: 'slot_1',
      roleGuidance: 'Check SQL locks.',
    }));
  });
});
