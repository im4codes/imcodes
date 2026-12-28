import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';

const mocks = vi.hoisted(() => ({
  normalizeTarget: vi.fn(),
  isControlled: vi.fn(),
  resolveCoverage: vi.fn(),
  getMainSessions: vi.fn(),
  getSubSessions: vi.fn(),
  incognitoSet: new Set<string>(),
}));

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('userId', 'viewer-1');
    c.set('authIssuedAt', 1_800_000_000);
    await next();
  },
  resolveServerMembershipRole: vi.fn(),
}));

vi.mock('../src/db/tab-sharing.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/db/tab-sharing.js')>();
  return {
    ...original,
    normalizeExistingShareTarget: (...args: unknown[]) => mocks.normalizeTarget(...args),
    resolveEffectiveShareCoverage: (...args: unknown[]) => mocks.resolveCoverage(...args),
  };
});

vi.mock('../src/db/queries.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/db/queries.js')>();
  return {
    ...original,
    getDbSessionsByServer: (...args: unknown[]) => mocks.getMainSessions(...args),
    getSubSessionsByServer: (...args: unknown[]) => mocks.getSubSessions(...args),
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      isIncognitoSessionName: (name: string) => mocks.incognitoSet.has(name),
      hasReceivedActiveMainSessionSnapshot: () => false,
      getActiveDispatchIdForSession: () => null,
      getActiveSubSessionState: () => 'idle',
      getPublicActiveMainSessions: () => [],
    }),
  },
}));

import { tabSharingRoutes } from '../src/routes/tab-sharing.js';

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/api', tabSharingRoutes);
  return app;
}

const env = {
  DB: {
    queryOne: vi.fn(async () => ({
      id: 'srv-share-open',
      name: 'Share Host',
      remark: null,
      status: 'offline',
      last_heartbeat_at: null,
    })),
  },
} as unknown as Env;

describe('POST /api/shares/open sticky serverId & incognito sub-session filtering (P1-02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.incognitoSet.clear();
    mocks.normalizeTarget.mockResolvedValue({ kind: 'server', serverId: 'srv-share-open' });
    mocks.isControlled.mockResolvedValue(false);
    mocks.resolveCoverage.mockResolvedValue({
      target: { kind: 'server', serverId: 'srv-share-open' },
      effectiveRole: 'participant',
      historyCutoffAt: 0,
      nextCoverageRecheckAt: null,
      coveringShareIds: ['s1'],
      primaryShareId: 's1',
      authorizedAt: 1_800_000_000_000,
    });
    mocks.getMainSessions.mockResolvedValue([
      { name: 'deck_pub_brain', project_name: 'pub', label: 'Pub', state: 'idle', agent_type: 'codex', transport_config: null },
      { name: 'deck_priv_brain', project_name: 'priv', label: 'Priv', state: 'idle', agent_type: 'codex', transport_config: null },
    ]);
    mocks.getSubSessions.mockResolvedValue([
      { id: 'pub_child', type: 'codex', label: 'Pub Child', parent_session: 'deck_pub_brain', transport_config: null },
      { id: 'direct_incog', type: 'codex', label: 'Direct Incog', parent_session: 'deck_pub_brain', transport_config: null },
      { id: 'nested_of_incog', type: 'codex', label: 'Nested Incog', parent_session: 'deck_sub_direct_incog', transport_config: null },
      { id: 'child_of_incog_main', type: 'codex', label: 'Child Priv Main', parent_session: 'deck_priv_brain', transport_config: null },
    ]);
    mocks.incognitoSet.add('deck_priv_brain');
    mocks.incognitoSet.add('deck_sub_direct_incog');
  });

  it('rejects mismatched ?serverId= query param with 403', async () => {
    const res = await makeApp().request('/api/shares/open?serverId=srv-other', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'server', serverId: 'srv-share-open' } }),
    }, env);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden', reason: 'share-target-unavailable' });
  });

  it('accepts both matching ?serverId= and legacy calls omitting ?serverId=, and filters all incognito main/sub-sessions', async () => {
    for (const path of ['/api/shares/open?serverId=srv-share-open', '/api/shares/open']) {
      const res = await makeApp().request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: { kind: 'server', serverId: 'srv-share-open' } }),
      }, env);
      expect(res.status).toBe(200);
      const data = await res.json() as {
        sessions: Array<{ sessionName: string }>;
        subSessions: Array<{ subSessionId: string }>;
      };
      expect(data.sessions.map((s) => s.sessionName)).toEqual(['deck_pub_brain']);
      expect(data.subSessions.map((s) => s.subSessionId)).toEqual(['pub_child']);
    }
  });
});
