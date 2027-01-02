import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';

const getSubSessionsByServerMock = vi.hoisted(() => vi.fn());
const resolveServerMemberAccessOrShareDenyMock = vi.hoisted(() => vi.fn());
const getActiveSubSessionStateMock = vi.hoisted(() => vi.fn());
const wsBridgeFindMock = vi.hoisted(() => vi.fn());

vi.mock('../src/db/queries.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db/queries.js')>('../src/db/queries.js');
  return {
    ...actual,
    getSubSessionsByServer: getSubSessionsByServerMock,
  };
});

vi.mock('../src/routes/share-http-auth.js', async () => {
  const actual = await vi.importActual<typeof import('../src/routes/share-http-auth.js')>('../src/routes/share-http-auth.js');
  return {
    ...actual,
    resolveServerMemberAccessOrShareDeny: resolveServerMemberAccessOrShareDenyMock,
  };
});

vi.mock('../src/security/authorization.js', async () => {
  const actual = await vi.importActual<typeof import('../src/security/authorization.js')>('../src/security/authorization.js');
  return {
    ...actual,
    requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
      c.set('userId', 'u-1');
      c.set('role', 'user');
      await next();
    },
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    find: wsBridgeFindMock,
  },
}));

import { subSessionRoutes } from '../src/routes/sub-sessions.js';

describe('GET /api/server/:id/sub-sessions live state enrichment', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('attaches live WS state per sub-session when available and omits state when absent', async () => {
    resolveServerMemberAccessOrShareDenyMock.mockResolvedValue({ ok: true, role: 'owner' });
    getSubSessionsByServerMock.mockResolvedValue([
      { id: 'live1', server_id: 'srv-B', type: 'codex', created_at: 1, updated_at: 2 },
      { id: 'cold2', server_id: 'srv-B', type: 'shell', created_at: 1, updated_at: 2 },
    ]);
    getActiveSubSessionStateMock.mockImplementation((name: string) => (
      name === 'deck_sub_live1' ? 'running' : null
    ));
    wsBridgeFindMock.mockReturnValue({ getActiveSubSessionState: getActiveSubSessionStateMock });

    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u-1');
      c.set('role', 'user');
      await next();
    });
    app.route('/api/server', subSessionRoutes);

    const res = await app.request('/api/server/srv-B/sub-sessions', {}, { DB: {} } as Env);
    expect(res.status).toBe(200);
    const body = await res.json() as { subSessions: Array<{ id: string; state?: string }> };
    expect(body.subSessions).toHaveLength(2);
    expect(body.subSessions[0]).toMatchObject({ id: 'live1', state: 'running' });
    expect(body.subSessions[1]?.id).toBe('cold2');
    expect('state' in body.subSessions[1]!).toBe(false);
    expect(wsBridgeFindMock).toHaveBeenCalledWith('srv-B');
    expect(getActiveSubSessionStateMock).toHaveBeenCalledWith('deck_sub_live1');
    expect(getActiveSubSessionStateMock).toHaveBeenCalledWith('deck_sub_cold2');
  });
});
