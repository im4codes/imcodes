import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import type { DeliverableRecord } from '../../shared/deliverables.js';
import { DELIVERABLE_ERRORS, DELIVERABLE_LIMITS } from '../../shared/deliverables.js';

const listDeliverablesMock = vi.fn();
const getDeliverableMock = vi.fn();
const recordDeliverableMock = vi.fn();
const updateDeliverableMock = vi.fn();
const deleteDeliverableMock = vi.fn();
const resolveDaemonCallerAuthorityMock = vi.fn();

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (key: string, value: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-1');
    c.set('role', 'member');
    await next();
  },
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: (...args: unknown[]) => resolveDaemonCallerAuthorityMock(...args),
  daemonScopeFailure: (c: { json: (body: unknown, status: number) => Response }, res: { error: string; reason: string; status: number }) => (
    c.json({ error: res.error, reason: res.reason }, res.status)
  ),
}));

vi.mock('../src/db/deliverables.js', () => ({
  listDeliverables: (...args: unknown[]) => listDeliverablesMock(...args),
  getDeliverable: (...args: unknown[]) => getDeliverableMock(...args),
  recordDeliverable: (...args: unknown[]) => recordDeliverableMock(...args),
  updateDeliverable: (...args: unknown[]) => updateDeliverableMock(...args),
  deleteDeliverable: (...args: unknown[]) => deleteDeliverableMock(...args),
}));

function sampleDeliverable(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  return {
    id: 'del-1',
    serverId: 'srv-1',
    serverName: 'DevBox',
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    projectDir: '/home/k1/proj',
    sourceEventId: 'evt-1',
    sourceEventTs: 1000,
    title: 'Launch Video',
    summary: 'Final cut 1080p',
    tags: ['video'],
    dedupKey: 'single:srv-1:/out/launch.mp4',
    source: 'mcp',
    pinned: false,
    pinnedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
    items: [
      {
        id: 'item-1',
        deliverableId: 'del-1',
        sortOrder: 0,
        kind: 'local_file',
        name: 'launch.mp4',
        note: '',
        serverId: 'srv-1',
        serverName: 'DevBox',
        targetPath: '/out/launch.mp4',
        cloudDocId: null,
        targetUrl: null,
        mediaCategory: 'video',
        mimeType: 'video/mp4',
        sizeBytes: 123456,
        createdAt: 1000,
      },
    ],
    ...overrides,
  };
}

async function makeApp() {
  const { deliverablesRoutes } = await import('../src/routes/deliverables.js');
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    if (!c.env) (c as unknown as { env: Env }).env = {} as Env;
    Object.assign(c.env, { DB: {} });
    await next();
  });
  app.route('/api', deliverablesRoutes);
  return app;
}

describe('deliverables routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveDaemonCallerAuthorityMock.mockResolvedValue({
      ok: true,
      kind: 'interactive_user',
      isDaemon: false,
      userId: 'user-1',
      actorUserId: 'user-1',
    });
    listDeliverablesMock.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      counts: { total: 0, pinned: 0 },
    });
    getDeliverableMock.mockResolvedValue(null);
    deleteDeliverableMock.mockResolvedValue(false);
  });

  it('lists deliverables with scope, category, pinnedOnly, query, pagination, and counts', async () => {
    const app = await makeApp();
    listDeliverablesMock.mockResolvedValue({
      items: [sampleDeliverable()],
      total: 1,
      page: 2,
      pageSize: 10,
      totalPages: 1,
      counts: { total: 4, pinned: 1, currentSession: 2 },
    });
    const res = await app.request(
      '/api/deliverables?scope=session&serverId=srv-1&sessionName=deck_proj_brain&category=video&pinnedOnly=true&q=Launch&page=2&pageSize=10',
    );
    expect(res.status).toBe(200);
    expect(listDeliverablesMock).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-1',
      scope: 'session',
      serverId: 'srv-1',
      projectDir: undefined,
      sessionName: 'deck_proj_brain',
      category: 'video',
      pinnedOnly: true,
      query: 'Launch',
      page: 2,
      pageSize: 10,
      restrictServerId: undefined,
      restrictSessionName: undefined,
    });
    const body = await res.json() as { counts: { total: number; pinned: number; currentSession: number } };
    expect(body.counts).toEqual({ total: 4, pinned: 1, currentSession: 2 });
  });

  it('handles huge page numbers gracefully', async () => {
    const app = await makeApp();
    listDeliverablesMock.mockResolvedValue({
      items: [],
      total: 3,
      page: 9999,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 3, pinned: 0 },
    });
    const res = await app.request('/api/deliverables?page=9999');
    expect(res.status).toBe(200);
    const body = await res.json() as { items: unknown[]; total: number; totalPages: number };
    expect(body.items).toEqual([]);
    expect(body.total).toBe(3);
    expect(body.totalPages).toBe(1);
  });

  it('rejects invalid query params, empty title, unsafe URL, and out-of-range item counts', async () => {
    const app = await makeApp();
    expect((await app.request('/api/deliverables?scope=bad')).status).toBe(400);
    expect((await app.request('/api/deliverables?category=bad')).status).toBe(400);
    expect((await app.request('/api/deliverables?page=0')).status).toBe(400);
    expect((await app.request('/api/deliverables?pageSize=51')).status).toBe(400);
    expect((await app.request('/api/deliverables?pinnedOnly=maybe')).status).toBe(400);

    const emptyTitle = await app.request('/api/deliverables', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '   ',
        items: [{ kind: 'url', name: 'Site', targetUrl: 'https://im.codes' }],
      }),
    });
    expect(emptyTitle.status).toBe(400);

    const unsafeUrl = await app.request('/api/deliverables', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Bad URL',
        items: [{ kind: 'url', name: 'XSS', targetUrl: 'javascript:alert(1)' }],
      }),
    });
    expect(unsafeUrl.status).toBe(400);
    expect((await unsafeUrl.json() as { error: string }).error).toBe(DELIVERABLE_ERRORS.INVALID_PAYLOAD);

    const zeroItems = await app.request('/api/deliverables', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Empty', items: [] }),
    });
    expect(zeroItems.status).toBe(400);

    const tooManyItems = await app.request('/api/deliverables', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Huge',
        items: Array.from({ length: DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE + 1 }, (_, i) => ({
          kind: 'url',
          name: `u${i}`,
          targetUrl: `https://example.com/${i}`,
        })),
      }),
    });
    expect(tooManyItems.status).toBe(400);
  });

  it('creates, updates, toggles pin, and idempotently deletes deliverables', async () => {
    const app = await makeApp();
    const created = sampleDeliverable();
    recordDeliverableMock.mockResolvedValue({ status: 'ok', deliverable: created, created: true });
    const postRes = await app.request('/api/deliverables', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Launch Video',
        summary: 'Final cut 1080p',
        tags: ['Video', 'video'],
        sourceEventId: 'evt-1',
        sourceEventTs: 1000,
        items: [{ kind: 'local_file', name: 'launch.mp4', targetPath: '/out/launch.mp4', sizeBytes: 123456 }],
      }),
    });
    expect(postRes.status).toBe(201);
    expect(recordDeliverableMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: 'user-1',
      input: expect.objectContaining({
        title: 'Launch Video',
        tags: ['Video'],
        sourceEventId: 'evt-1',
        sourceEventTs: 1000,
      }),
    }));

    getDeliverableMock.mockResolvedValue(created);
    updateDeliverableMock.mockResolvedValue({ status: 'ok', deliverable: { ...created, pinned: true, pinnedAt: 5000 } });
    const patchRes = await app.request('/api/deliverables/del-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(patchRes.status).toBe(200);
    expect(updateDeliverableMock).toHaveBeenCalledWith(expect.anything(), {
      id: 'del-1',
      userId: 'user-1',
      patch: { pinned: true },
    });

    const emptyPatchItems = await app.request('/api/deliverables/del-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [] }),
    });
    expect(emptyPatchItems.status).toBe(400);

    deleteDeliverableMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const delMissing = await app.request('/api/deliverables/missing', { method: 'DELETE' });
    expect(delMissing.status).toBe(200);
    expect(await delMissing.json()).toEqual({ deleted: false });
    const delOk = await app.request('/api/deliverables/del-1', { method: 'DELETE' });
    expect(delOk.status).toBe(200);
    expect(await delOk.json()).toEqual({ deleted: true });
  });

  it('isolates participant_daemon strictly to its actor user, server, and session', async () => {
    const app = await makeApp();
    resolveDaemonCallerAuthorityMock.mockResolvedValue({
      ok: true,
      kind: 'participant_daemon',
      isDaemon: true,
      userId: 'owner-1',
      actorUserId: 'participant-1',
      sourceServerId: 'srv-shared',
      claims: {
        type: 'shared_machine_authority',
        sub: 'participant-1',
        sourceServerId: 'srv-shared',
        sessionName: 'deck_shared_s1',
        projectName: 'shared',
        shareTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_shared_s1' },
        actionId: 'act-1',
      },
    });

    const otherSessionList = await app.request('/api/deliverables?sessionName=deck_owner_private');
    expect(otherSessionList.status).toBe(403);

    const otherServerPost = await app.request('/api/deliverables', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Sneaky',
        serverId: 'srv-other',
        items: [{ kind: 'local_file', name: 'a.txt', targetPath: '/a.txt' }],
      }),
    });
    expect(otherServerPost.status).toBe(403);

    getDeliverableMock.mockResolvedValue(sampleDeliverable({
      serverId: 'srv-shared',
      sessionName: 'deck_owner_private',
    }));
    expect((await app.request('/api/deliverables/del-1')).status).toBe(403);
    expect((await app.request('/api/deliverables/del-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    })).status).toBe(403);
    expect((await app.request('/api/deliverables/del-1', { method: 'DELETE' })).status).toBe(403);
  });
});
