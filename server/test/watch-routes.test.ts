import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import { IMCODES_POD_HEADER } from '../../shared/http-header-names.js';
import { TIMELINE_PAYLOAD_BUDGET_BYTES } from '../../shared/timeline-payload-budget.js';
import { TIMELINE_DETAIL_FIELD_PATHS } from '../../shared/timeline-protocol.js';
import { runNewestWindowBackfill } from '../../web/src/timeline/catchup/backfill-pager.js';

const mockResolveServerRole = vi.fn<() => Promise<string>>().mockResolvedValue('owner');
const mockGetFullServersByUserId = vi.fn();
const mockGetDbSessionsByServer = vi.fn();
const mockGetSubSessionsByServer = vi.fn();
const mockGetUserPref = vi.fn();
const mockGetSessionTextTailCache = vi.fn();
const mockReplaceSessionTextTailCache = vi.fn();
const mockRequestTimelineHistory = vi.fn();
const mockGetRecentText = vi.fn();
const mockGetRecentTextForWatch = vi.fn();
const mockGetActiveMainSessions = vi.fn();
const mockHasReceivedActiveMainSessionSnapshot = vi.fn();
const mockSendToDaemon = vi.fn();
const mockGetPodIdentity = vi.fn(() => 'pod-a');
const mockDbQueryOne = vi.fn();
const mockResolveHttpShareAccess = vi.fn();
const mockResolveHttpShareAccessForCoveredSession = vi.fn();

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (key: string, value: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-1');
    c.set('role', 'member');
    await next();
  },
  resolveServerRole: (...args: unknown[]) => mockResolveServerRole(...args as []),
}));

vi.mock('../src/db/queries.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/queries.js')>();
  return {
    ...actual,
    getFullServersByUserId: (...args: unknown[]) => mockGetFullServersByUserId(...args),
    getDbSessionsByServer: (...args: unknown[]) => mockGetDbSessionsByServer(...args),
    getSubSessionsByServer: (...args: unknown[]) => mockGetSubSessionsByServer(...args),
    getUserPref: (...args: unknown[]) => mockGetUserPref(...args),
    getSessionTextTailCache: (...args: unknown[]) => mockGetSessionTextTailCache(...args),
    replaceSessionTextTailCache: (...args: unknown[]) => mockReplaceSessionTextTailCache(...args),
    getServerById: vi.fn(async () => ({ id: 'srv-1' })),
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      requestTimelineHistory: (...args: unknown[]) => mockRequestTimelineHistory(...args),
      getRecentText: (...args: unknown[]) => mockGetRecentText(...args),
      getRecentTextForWatch: (...args: unknown[]) => mockGetRecentTextForWatch(...args),
      getActiveMainSessions: (...args: unknown[]) => mockGetActiveMainSessions(...args),
      hasReceivedActiveMainSessionSnapshot: (...args: unknown[]) => mockHasReceivedActiveMainSessionSnapshot(...args),
      sendToDaemon: (...args: unknown[]) => mockSendToDaemon(...args),
    }),
  },
}));

vi.mock('../src/util/pod-identity.js', () => ({
  getPodIdentity: () => mockGetPodIdentity(),
}));

vi.mock('../src/routes/share-http-auth.js', () => ({
  resolveHttpShareAccess: (...args: unknown[]) => mockResolveHttpShareAccess(...args),
  resolveHttpShareAccessForCoveredSession: (...args: unknown[]) => mockResolveHttpShareAccessForCoveredSession(...args),
}));

function makeEnv(): Env {
  return {
    DB: {
      queryOne: (...args: unknown[]) => mockDbQueryOne(...args),
    } as never,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'test',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    DATABASE_URL: '',
  } as Env;
}

async function buildTestApp() {
  const { watchRoutes } = await import('../src/routes/watch.js');
  const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');

  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    if (!c.env) (c as unknown as { env: Env }).env = {} as Env;
    Object.assign(c.env, makeEnv());
    await next();
  });
  app.route('/api', watchRoutes);
  app.route('/api/server', sessionMgmtRoutes);
  return app;
}

describe('Watch routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPodIdentity.mockReturnValue('pod-a');
    mockResolveServerRole.mockResolvedValue('owner');
    mockResolveHttpShareAccess.mockImplementation(async () => {
      const role = await mockResolveServerRole();
      return role === 'none'
        ? { membership: 'none', actor: { kind: 'none' } }
        : { membership: role, actor: { kind: 'server-member', effectiveActorRole: role === 'member' ? 'server-member' : 'server-manager' } };
    });
    mockResolveHttpShareAccessForCoveredSession.mockImplementation(
      (...args: unknown[]) => mockResolveHttpShareAccess(...args),
    );
    mockGetFullServersByUserId.mockResolvedValue([]);
    mockGetDbSessionsByServer.mockResolvedValue([]);
    mockGetSubSessionsByServer.mockResolvedValue([]);
    mockGetUserPref.mockResolvedValue(null);
    mockGetSessionTextTailCache.mockResolvedValue([]);
    mockReplaceSessionTextTailCache.mockResolvedValue(undefined);
    mockGetRecentText.mockReturnValue([]);
    mockGetRecentTextForWatch.mockResolvedValue([]);
    mockGetActiveMainSessions.mockReturnValue([]);
    mockHasReceivedActiveMainSessionSnapshot.mockReturnValue(false);
    mockRequestTimelineHistory.mockResolvedValue({ epoch: 7, events: [] });
    mockDbQueryOne.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM sessions')) {
        return { exists: params[1] === 'deck_proj_brain' };
      }
      if (sql.includes('FROM sub_sessions')) {
        return { exists: params[1] === 'abc123' };
      }
      return null;
    });
  });

  it('GET /api/watch/servers returns visible servers with baseUrl and isPinned', async () => {
    mockGetFullServersByUserId.mockResolvedValue([
      { id: 'srv-1', name: 'Alpha' },
      { id: 'srv-2', name: 'Beta' },
    ]);

    const app = await buildTestApp();
    const res = await app.request('/api/watch/servers');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      servers: [
        { id: 'srv-1', name: 'Alpha', baseUrl: 'https://app.im.codes', isPinned: false },
        { id: 'srv-2', name: 'Beta', baseUrl: 'https://app.im.codes', isPinned: false },
      ],
    });
  });

  it('GET /api/watch/servers sorts pinned servers first in server_pinned order, then server_order, then original order', async () => {
    mockGetFullServersByUserId.mockResolvedValue([
      { id: 'srv-a', name: 'Alpha' },
      { id: 'srv-b', name: 'Beta' },
      { id: 'srv-c', name: 'Gamma' },
      { id: 'srv-d', name: 'Delta' },
    ]);
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => {
      if (key === 'server_pinned') return JSON.stringify(JSON.stringify({ v: ['srv-c', 'srv-a'], t: 10 }));
      if (key === 'server_order') return JSON.stringify({ v: ['srv-d', 'srv-b'], t: 9 });
      return null;
    });

    const app = await buildTestApp();
    const res = await app.request('/api/watch/servers');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      servers: [
        { id: 'srv-c', name: 'Gamma', baseUrl: 'https://app.im.codes', isPinned: true },
        { id: 'srv-a', name: 'Alpha', baseUrl: 'https://app.im.codes', isPinned: true },
        { id: 'srv-d', name: 'Delta', baseUrl: 'https://app.im.codes', isPinned: false },
        { id: 'srv-b', name: 'Beta', baseUrl: 'https://app.im.codes', isPinned: false },
      ],
    });
  });

  it('GET /api/watch/sessions returns main and sub-session rows with recentText', async () => {
    mockGetDbSessionsByServer.mockResolvedValue([
      {
        name: 'deck_proj_brain',
        project_name: 'proj',
        label: 'Main',
        state: 'running',
        agent_type: 'claude-code',
      },
    ]);
    mockGetSubSessionsByServer.mockResolvedValue([
      {
        id: 'abc123',
        type: 'codex',
        label: 'Worker 1',
        parent_session: 'deck_proj_brain',
        closed_at: null,
      },
    ]);
    mockGetRecentTextForWatch.mockImplementation(async (sessionName: string) => (
      sessionName === 'deck_proj_brain'
        ? [{ eventId: 'e1', type: 'assistant.text', text: 'latest assistant text', ts: 100 }]
        : [{ eventId: 'e2', type: 'user.message', text: 'worker text', ts: 200 }]
    ));

    const app = await buildTestApp();
    const res = await app.request('/api/watch/sessions?serverId=srv-1');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      serverId: 'srv-1',
      sessions: [
        {
          serverId: 'srv-1',
          sessionName: 'deck_proj_brain',
          title: 'Main',
          state: 'working',
          agentBadge: 'cc',
          isSubSession: false,
          parentTitle: undefined,
          parentSessionName: undefined,
          isPinned: false,
          previewText: 'latest assistant text',
          previewUpdatedAt: 100,
          recentText: [{ eventId: 'e1', type: 'assistant.text', text: 'latest assistant text', ts: 100 }],
        },
        {
          serverId: 'srv-1',
          sessionName: 'deck_sub_abc123',
          title: 'Worker 1',
          state: 'working',
          agentBadge: 'cx',
          isSubSession: true,
          parentTitle: 'Main',
          parentSessionName: 'deck_proj_brain',
          isPinned: false,
          previewText: 'worker text',
          previewUpdatedAt: 200,
          recentText: [{ eventId: 'e2', type: 'user.message', text: 'worker text', ts: 200 }],
        },
      ],
    });
  });

  it('GET /api/watch/sessions prefers live active sessions, prunes stale DB rows, and orders pinned tabs first', async () => {
    mockHasReceivedActiveMainSessionSnapshot.mockReturnValue(true);
    mockGetActiveMainSessions.mockReturnValue([
      { name: 'deck_proj_two', project: 'proj-two', state: 'idle', agentType: 'codex', label: 'Two' },
      { name: 'deck_proj_one', project: 'proj-one', state: 'running', agentType: 'claude-code', label: 'One' },
    ]);
    mockGetDbSessionsByServer.mockResolvedValue([
      { name: 'deck_proj_old', project_name: 'old', label: 'Old', state: 'idle', agent_type: 'codex' },
    ]);
    mockGetSubSessionsByServer.mockResolvedValue([
      { id: 'sub-1', type: 'codex', label: 'Worker 1', parent_session: 'deck_proj_one', closed_at: null },
      { id: 'sub-old', type: 'codex', label: 'Old Worker', parent_session: 'deck_proj_old', closed_at: null },
    ]);
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => {
      if (key === 'tab_order') return JSON.stringify({ v: ['deck_proj_one', 'deck_proj_two'], t: 1 });
      if (key === 'tab_pinned') return JSON.stringify({ v: ['deck_proj_two'], t: 1 });
      return null;
    });

    const app = await buildTestApp();
    const res = await app.request('/api/watch/sessions?serverId=srv-1');

    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: Array<{ sessionName: string; isPinned?: boolean; parentSessionName?: string | null }> };
    expect(body.sessions.map((row) => row.sessionName)).toEqual([
      'deck_proj_two',
      'deck_proj_one',
      'deck_sub_sub-1',
    ]);
    expect(body.sessions[0]?.isPinned).toBe(true);
    expect(body.sessions[1]?.isPinned).toBe(false);
    expect(body.sessions[2]?.parentSessionName).toBe('deck_proj_one');
  });

  it('GET /api/watch/sessions backfills recent text for list previews when hot cache is empty', async () => {
    mockGetDbSessionsByServer.mockResolvedValue([
      {
        name: 'deck_proj_brain',
        project_name: 'proj',
        label: 'Main',
        state: 'running',
        agent_type: 'claude-code',
      },
    ]);
    mockGetSubSessionsByServer.mockResolvedValue([]);
    mockGetRecentTextForWatch.mockResolvedValue([
      { eventId: 'e-latest', type: 'assistant.text', text: 'backfilled summary', ts: 123 },
    ]);

    const app = await buildTestApp();
    const res = await app.request('/api/watch/sessions?serverId=srv-1');

    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: Array<{ previewText?: string; recentText?: Array<{ text: string }> }> };
    expect(body.sessions[0]?.previewText).toBe('backfilled summary');
    expect(body.sessions[0]?.recentText?.[0]?.text).toBe('backfilled summary');
    expect(mockGetRecentTextForWatch).toHaveBeenCalledWith('deck_proj_brain');
  });

  it('GET /api/watch/sessions fetches recentText for all <= 5 main sessions and their active sub-sessions', async () => {
    mockGetDbSessionsByServer.mockResolvedValue(
      Array.from({ length: 5 }, (_, idx) => ({
        name: `deck_proj_${idx + 1}`,
        project_name: `proj-${idx + 1}`,
        label: `Main ${idx + 1}`,
        state: 'idle',
        agent_type: 'codex',
      })),
    );
    mockGetSubSessionsByServer.mockResolvedValue([
      { id: 's5', type: 'shell', label: 'Sub 5', parent_session: 'deck_proj_5', closed_at: null },
    ]);
    mockGetRecentTextForWatch.mockImplementation(async (sessionName: string) => [
      { eventId: `e-${sessionName}`, type: 'assistant.text', text: `text-${sessionName}`, ts: 100 },
    ]);

    const app = await buildTestApp();
    const res = await app.request('/api/watch/sessions?serverId=srv-1');

    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: Array<{ sessionName: string; previewText?: string }> };
    expect(body.sessions).toHaveLength(6);
    expect(mockGetRecentTextForWatch).toHaveBeenCalledTimes(6);
    expect(body.sessions.every((row) => row.previewText === `text-${row.sessionName}`)).toBe(true);
  });

  it('GET /api/watch/sessions skips recentText for unpinned/non-included sessions when mainSessions > 5 while keeping metadata', async () => {
    mockGetDbSessionsByServer.mockResolvedValue(
      Array.from({ length: 7 }, (_, idx) => ({
        name: `deck_proj_${idx + 1}`,
        project_name: `proj-${idx + 1}`,
        label: `Main ${idx + 1}`,
        state: idx === 0 ? 'running' : 'idle',
        agent_type: 'claude-code',
      })),
    );
    mockGetSubSessionsByServer.mockResolvedValue([
      { id: 'pinned-sub', type: 'codex', label: 'Pinned Sub', parent_session: 'deck_proj_2', closed_at: null },
      { id: 'other-sub', type: 'shell', label: 'Other Sub', parent_session: 'deck_proj_4', closed_at: null },
    ]);
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => {
      if (key === 'tab_pinned') return JSON.stringify({ v: ['deck_proj_2'], t: 1 });
      return null;
    });
    mockGetRecentTextForWatch.mockImplementation(async (sessionName: string) => [
      { eventId: `e-${sessionName}`, type: 'assistant.text', text: `text-${sessionName}`, ts: 100 },
    ]);

    const app = await buildTestApp();

    // 1. Without includeSessions: only pinned main (deck_proj_2) + its sub (deck_sub_pinned-sub) fetch recentText
    const res = await app.request('/api/watch/sessions?serverId=srv-1');
    expect(res.status).toBe(200);
    const body = await res.json() as {
      sessions: Array<{
        sessionName: string;
        title: string;
        isSubSession: boolean;
        parentTitle?: string;
        isPinned: boolean;
        previewText?: string;
        recentText: unknown[];
      }>;
    };
    expect(body.sessions).toHaveLength(9);
    expect(mockGetRecentTextForWatch.mock.calls.map((c) => c[0])).toEqual([
      'deck_proj_2',
      'deck_sub_pinned-sub',
    ]);
    const pinnedRow = body.sessions.find((s) => s.sessionName === 'deck_proj_2')!;
    const pinnedSubRow = body.sessions.find((s) => s.sessionName === 'deck_sub_pinned-sub')!;
    const unpinnedRow = body.sessions.find((s) => s.sessionName === 'deck_proj_1')!;
    const unpinnedSubRow = body.sessions.find((s) => s.sessionName === 'deck_sub_other-sub')!;
    expect(pinnedRow.previewText).toBe('text-deck_proj_2');
    expect(pinnedSubRow.previewText).toBe('text-deck_sub_pinned-sub');
    expect(unpinnedRow.title).toBe('Main 1');
    expect(unpinnedRow.previewText).toBeUndefined();
    expect(unpinnedRow.recentText).toEqual([]);
    expect(unpinnedSubRow.title).toBe('Other Sub');
    expect(unpinnedSubRow.parentTitle).toBe('Main 4');
    expect(unpinnedSubRow.previewText).toBeUndefined();
    expect(unpinnedSubRow.recentText).toEqual([]);

    // 2. With includeSessions=deck_proj_4: pinned + explicitly requested main & its sub fetch recentText
    mockGetRecentTextForWatch.mockClear();
    const resIncluded = await app.request('/api/watch/sessions?serverId=srv-1&includeSessions=deck_proj_4');
    expect(resIncluded.status).toBe(200);
    expect(mockGetRecentTextForWatch.mock.calls.map((c) => c[0])).toEqual([
      'deck_proj_2',
      'deck_proj_4',
      'deck_sub_pinned-sub',
      'deck_sub_other-sub',
    ]);

    // 3. > 5 sessions with 0 pinned and no includeSessions makes 0 RPC calls
    mockGetRecentTextForWatch.mockClear();
    mockGetUserPref.mockResolvedValue(null);
    const resZeroPinned = await app.request('/api/watch/sessions?serverId=srv-1');
    expect(resZeroPinned.status).toBe(200);
    expect(mockGetRecentTextForWatch).not.toHaveBeenCalled();
    const zeroBody = await resZeroPinned.json() as { sessions: unknown[] };
    expect(zeroBody.sessions).toHaveLength(9);
  });

  it('GET /api/server/:id/timeline/history preserves event identity and pagination metadata', async () => {
    const events = [
      { eventId: 'e-old', sessionId: 'deck_proj_brain', ts: 100, type: 'user.message', payload: { text: 'older' } },
      { eventId: 'e-new', sessionId: 'deck_proj_brain', ts: 200, type: 'assistant.text', payload: { text: 'newer' } },
    ];
    const cursor = { epoch: 9, beforeTs: 100, direction: 'older' };
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 9,
      events,
      nextCursor: cursor,
      actualPayloadBytes: expect.any(Number),
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain&limit=2');

    expect(res.status).toBe(200);
    expect(res.headers.get(IMCODES_POD_HEADER)).toBe('pod-a');
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      epoch: 9,
      events,
      actualPayloadBytes: expect.any(Number),
      timelineCursor: cursor,
      hasMore: true,
      nextCursor: cursor,
      earliestTs: 100,
      legacyBeforeTs: 100,
    });
    expect(mockRequestTimelineHistory).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_proj_brain',
      limit: 2,
      budgetBytes: TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE,
      abortSignal: expect.any(AbortSignal),
    }));
  });

  it('GET /api/server/:id/timeline/history strips non-watch-safe payload fields instead of failing decode', async () => {
    const sharedActor = {
      actorUserId: 'user-shared',
      actorDisplayName: 'Ada Shared',
      effectiveActorRole: 'participant',
      origin: 'shared-tab',
      actionId: 'share-send-1',
      authorizedAt: 1,
      primaryShareId: 'share-1',
      snapshot: {
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        authorizedAt: 1,
        primaryShareId: 'share-1',
        coveringShareIds: ['share-1'],
        nextCoverageRecheckAt: null,
      },
    };
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 9,
      events: [
        {
          eventId: 'e-1',
          sessionId: 'deck_proj_brain',
          ts: 100,
          type: 'assistant.text',
          payload: { text: 'hello', nested: { complex: ['shape'] } },
          source: 'daemon',
        },
        {
          eventId: 'e-2',
          sessionId: 'deck_proj_brain',
          ts: 110,
          type: 'user.message',
          payload: { text: 'shared prompt', sharedActor, nested: { raw: 'dropped' } },
        },
        {
          bad: 'row',
        },
      ],
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain&limit=50');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      epoch: 9,
      events: [
        { eventId: 'e-1', sessionId: 'deck_proj_brain', ts: 100, type: 'assistant.text', payload: { text: 'hello' } },
        { eventId: 'e-2', sessionId: 'deck_proj_brain', ts: 110, type: 'user.message', payload: { text: 'shared prompt', sharedActor } },
      ],
      actualPayloadBytes: expect.any(Number),
      hasMore: false,
      nextCursor: null,
      earliestTs: 100,
      legacyBeforeTs: null,
    });
  });

  it('GET /api/server/:id/timeline/history enforces the final HTTP envelope budget', async () => {
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 9,
      events: Array.from({ length: 8 }, (_, index) => ({
        eventId: `e-${index}`,
        sessionId: 'deck_proj_brain',
        ts: 100 + index,
        type: 'assistant.text',
        payload: { text: `synthetic-${index}-${'x'.repeat(64 * 1024)}` },
      })),
      detailRefs: Array.from({ length: 8 }, (_, index) => ({
        eventId: `e-${index}`,
        fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_TEXT,
        detailId: `detail-${index}`,
      })),
      hasMore: false,
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain&limit=8');

    expect(res.status).toBe(200);
    const body = await res.json() as { actualPayloadBytes: number; payloadTruncated?: boolean; events: Array<{ eventId: string }>; detailRefs?: Array<{ eventId: string }> };
    expect(body.actualPayloadBytes).toBeLessThanOrEqual(TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE);
    expect(body.payloadTruncated).toBe(true);
    expect(body.events.length).toBeLessThan(8);
    const eventIds = new Set(body.events.map((event) => event.eventId));
    expect((body.detailRefs ?? []).every((ref) => eventIds.has(ref.eventId))).toBe(true);
  });

  it('GET /api/server/:id/timeline/history forwards beforeTs and reports no more history when the page is short', async () => {
    const events = [
      { eventId: 'e-1', sessionId: 'deck_proj_brain', ts: 90, type: 'assistant.text', payload: { text: 'only one' } },
    ];
    mockRequestTimelineHistory.mockResolvedValue({ epoch: 10, events });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain&limit=50&beforeTs=200');

    expect(res.status).toBe(200);
    expect(res.headers.get(IMCODES_POD_HEADER)).toBe('pod-a');
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      epoch: 10,
      events,
      actualPayloadBytes: expect.any(Number),
      hasMore: false,
      nextCursor: null,
      earliestTs: 90,
      legacyBeforeTs: null,
    });
    expect(mockRequestTimelineHistory).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_proj_brain',
      limit: 50,
      budgetBytes: TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE,
      beforeTs: 200,
      abortSignal: expect.any(AbortSignal),
    }));
  });

  it('GET /api/server/:id/timeline/history preserves share-scoped history before invite time', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    mockResolveHttpShareAccess.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'viewer',
        coverage: {
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
          effectiveRole: 'viewer',
          historyCutoffAt: 1_000,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-1'],
          primaryShareId: 'share-1',
          authorizedAt: 2_000,
        },
      },
    });
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 11,
      events: [
        { eventId: 'before-share', sessionId: 'deck_proj_brain', ts: 999, type: 'assistant.text', payload: { text: 'old' } },
        { eventId: 'visible', sessionId: 'deck_proj_brain', ts: 1_001, type: 'assistant.text', payload: { text: 'new' } },
      ],
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain&afterTs=500');

    expect(res.status).toBe(200);
    const body = await res.json() as { events: Array<{ eventId: string }> };
    expect(body.events).toEqual([
      { eventId: 'before-share', sessionId: 'deck_proj_brain', ts: 999, type: 'assistant.text', payload: { text: 'old' } },
      { eventId: 'visible', sessionId: 'deck_proj_brain', ts: 1_001, type: 'assistant.text', payload: { text: 'new' } },
    ]);
    expect(mockRequestTimelineHistory).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_proj_brain',
      afterTs: 500,
    }));
  });

  it('GET /api/server/:id/timeline/history authorizes a child through its shared parent main session', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    mockResolveHttpShareAccess.mockResolvedValue({ membership: 'none', actor: { kind: 'none' } });
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'viewer',
        coverage: {
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
          effectiveRole: 'viewer',
          historyCutoffAt: 0,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-main'],
          primaryShareId: 'share-main',
          authorizedAt: 2_000,
        },
      },
    });
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 2,
      events: [{ eventId: 'child-event', sessionId: 'deck_sub_abc123', ts: 2, type: 'assistant.text', payload: { text: 'child history' } }],
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_sub_abc123');

    expect(res.status).toBe(200);
    expect(mockResolveHttpShareAccessForCoveredSession).toHaveBeenCalledWith(
      expect.anything(),
      {
        serverId: 'srv-1',
        userId: 'user-1',
        target: { kind: 'subsession', serverId: 'srv-1', subSessionId: 'abc123' },
      },
    );
    expect(mockResolveHttpShareAccess).not.toHaveBeenCalled();
    expect(mockRequestTimelineHistory).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_sub_abc123',
    }));
  });

  it('GET /api/server/:id/timeline/history returns 503 when daemon is offline', async () => {
    mockRequestTimelineHistory.mockRejectedValue(new Error('daemon_offline'));
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain');
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: 'daemon_offline' });
  });

  it('GET /api/server/:id/timeline/history/full preserves structured cursor and payload metadata', async () => {
    const cursor = { epoch: 11, beforeTs: 500, direction: 'older' };
    const events = [
      { eventId: 'e-full', sessionId: 'deck_proj_brain', ts: 500, type: 'tool.result', payload: { output: 'full shape' } },
    ];
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 11,
      events,
      hasMore: true,
      nextCursor: cursor,
      actualPayloadBytes: expect.any(Number),
      payloadBytes: 400,
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=1');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      epoch: 11,
      events,
      payloadBytes: 400,
      actualPayloadBytes: expect.any(Number),
      timelineCursor: cursor,
      hasMore: true,
      nextCursor: cursor,
      earliestTs: 500,
      legacyBeforeTs: 500,
    });
    expect(mockRequestTimelineHistory).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_proj_brain',
      limit: 1,
      budgetBytes: TIMELINE_PAYLOAD_BUDGET_BYTES.EXPLICIT_PAGE_OR_DETAIL,
      includeDetails: true,
      abortSignal: expect.any(AbortSignal),
    }));
  });

  it('GET /api/server/:id/timeline/history/full handles recoverable flags and infers it for older daemons', async () => {
    const app = await buildTestApp();

    // 1. Explicit recoverable: true is preserved
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [],
      hasMore: false,
      status: 'error',
      errorReason: 'projection_busy',
      recoverable: true,
      payloadBytes: 2,
    });
    let res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=50');
    expect(res.status).toBe(200);
    let body = await res.json() as Record<string, unknown>;
    expect(body.status).toBe('error');
    expect(body.errorReason).toBe('projection_busy');
    expect(body.recoverable).toBe(true);

    // 2. Older daemon without recoverable field: inferred as recoverable: true for projection_busy
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [],
      hasMore: false,
      status: 'error',
      errorReason: 'projection_busy',
      payloadBytes: 2,
    });
    res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=50');
    expect(res.status).toBe(200);
    body = await res.json() as Record<string, unknown>;
    expect(body.status).toBe('error');
    expect(body.errorReason).toBe('projection_busy');
    expect(body.recoverable).toBe(true);

    // 3. Explicit recoverable: false is strictly preserved
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [],
      hasMore: false,
      status: 'error',
      errorReason: 'projection_busy',
      recoverable: false,
      payloadBytes: 2,
    });
    res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=50');
    expect(res.status).toBe(200);
    body = await res.json() as Record<string, unknown>;
    expect(body.recoverable).toBe(false);

    // 4. Genuine empty OK does not get recoverable
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [],
      hasMore: false,
      status: 'ok',
      payloadBytes: 2,
    });
    res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=50');
    expect(res.status).toBe(200);
    body = await res.json() as Record<string, unknown>;
    expect(body.status).toBe('ok');
    expect(body.recoverable).toBeUndefined();

    // 5. Non-recoverable error (e.g. internal_error) does not get recoverable
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [],
      hasMore: false,
      status: 'error',
      errorReason: 'internal_error',
      payloadBytes: 2,
    });
    res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=50');
    expect(res.status).toBe(200);
    body = await res.json() as Record<string, unknown>;
    expect(body.status).toBe('error');
    expect(body.recoverable).toBeUndefined();
  });

  it('GET /api/server/:id/timeline/history infers recoverable flag for older daemon busy responses', async () => {
    const app = await buildTestApp();

    // Older daemon without recoverable field on /timeline/history endpoint
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [],
      hasMore: false,
      status: 'error',
      errorReason: 'projection_busy',
      payloadBytes: 2,
    });
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain&limit=50');
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.status).toBe('error');
    expect(body.errorReason).toBe('projection_busy');
    expect(body.recoverable).toBe(true);
  });

  it('connects older-daemon HTTP error response to production pager and recovers without restart', async () => {
    const app = await buildTestApp();

    // 1. Initial attempt: older daemon emits projection_busy without recoverable
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [],
      hasMore: false,
      status: 'error',
      errorReason: 'projection_busy',
      payloadBytes: 2,
    });

    const errorRes = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=200');
    const errorPage = await errorRes.json() as any;

    // Verify pager marks page incomplete (terminal: 'truncated', NOT 'caught_up')
    const pagerResult1 = await runNewestWindowBackfill(100, {
      limit: 200,
      fetchPage: async () => errorPage,
      mergePage: async () => ({ candidateCount: 0, minTs: null, maxTs: null }),
    });
    expect(pagerResult1.terminal).toBe('truncated');

    // 2. Recovery: subsequent attempt succeeds once projection warms up
    mockRequestTimelineHistory.mockResolvedValueOnce({
      epoch: 11,
      events: [
        { eventId: 'e-rec-1', sessionId: 'deck_proj_brain', ts: 1050, type: 'user.message' },
      ],
      hasMore: false,
      status: 'ok',
      payloadBytes: 100,
    });

    const successRes = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=200');
    const successPage = await successRes.json() as any;

    const pagerResult2 = await runNewestWindowBackfill(100, {
      limit: 200,
      fetchPage: async () => successPage,
      mergePage: async () => ({ candidateCount: 1, minTs: 1050, maxTs: 1050 }),
    });
    expect(pagerResult2.terminal).toBe('caught_up');
    expect(pagerResult2.totalNew).toBe(1);
  });

  it('GET /api/server/:id/timeline/history/full clamps oversized pages to 200 events', async () => {
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 1,
      hasMore: false,
      events: Array.from({ length: 205 }, (_, index) => ({
        eventId: `event-${index}`,
        sessionId: 'deck_proj_brain',
        ts: index + 1,
        type: 'assistant.message',
        payload: { text: `message-${index}` },
      })),
    });
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=999');
    expect(res.status).toBe(200);
    const body = await res.json() as { events: unknown[]; hasMore: boolean };
    expect(body.events).toHaveLength(200);
    expect(body.hasMore).toBe(true);
    expect(mockRequestTimelineHistory).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_proj_brain',
      limit: 200,
    }));
  });

  it('GET /api/server/:id/timeline/history/full preserves share-scoped full history and detail refs before invite time', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    mockResolveHttpShareAccess.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'viewer',
        coverage: {
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
          effectiveRole: 'viewer',
          historyCutoffAt: 1_000,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-1'],
          primaryShareId: 'share-1',
          authorizedAt: 2_000,
        },
      },
    });
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 12,
      events: [
        { eventId: 'before-share', sessionId: 'deck_proj_brain', ts: 999, type: 'tool.result', payload: { output: 'old secret' } },
        { eventId: 'visible', sessionId: 'deck_proj_brain', ts: 1_001, type: 'tool.result', payload: { output: 'visible' } },
      ],
      detailRefs: [
        { eventId: 'before-share', fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_TEXT, detailId: 'detail-before-share' },
        { eventId: 'visible', fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_TEXT, detailId: 'detail-visible' },
      ],
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&afterTs=500');

    expect(res.status).toBe(200);
    const body = await res.json() as { events: Array<{ eventId: string }>; detailRefs?: Array<{ eventId: string }> };
    expect(body.events).toEqual([
      { eventId: 'before-share', sessionId: 'deck_proj_brain', ts: 999, type: 'tool.result', payload: { output: 'old secret' } },
      { eventId: 'visible', sessionId: 'deck_proj_brain', ts: 1_001, type: 'tool.result', payload: { output: 'visible' } },
    ]);
    expect(body.detailRefs).toEqual([
      { eventId: 'before-share', fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_TEXT, detailId: 'detail-before-share' },
      { eventId: 'visible', fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_TEXT, detailId: 'detail-visible' },
    ]);
    expect(mockRequestTimelineHistory).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'deck_proj_brain',
      afterTs: 500,
      includeDetails: true,
    }));
  });

  it('GET /api/server/:id/timeline/history/full enforces the final HTTP explicit-page budget', async () => {
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 11,
      events: Array.from({ length: 5 }, (_, index) => ({
        eventId: `full-${index}`,
        sessionId: 'deck_proj_brain',
        ts: 500 + index,
        type: 'tool.result',
        payload: { output: `synthetic-full-${index}-${'y'.repeat(320 * 1024)}` },
      })),
      hasMore: false,
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain&limit=5');

    expect(res.status).toBe(200);
    const body = await res.json() as { actualPayloadBytes: number; payloadTruncated?: boolean; events: unknown[] };
    expect(body.actualPayloadBytes).toBeLessThanOrEqual(TIMELINE_PAYLOAD_BUDGET_BYTES.EXPLICIT_PAGE_OR_DETAIL);
    expect(body.payloadTruncated).toBe(true);
    expect(body.events.length).toBeLessThan(5);
  });

  it('timeline HTTP routes reject sessions not owned by the current server before daemon/cache work', async () => {
    mockDbQueryOne.mockResolvedValue(null);
    const app = await buildTestApp();

    const historyRes = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_other_brain');
    const fullRes = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_other_brain');
    const tailRes = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_other_brain');

    expect(historyRes.status).toBe(403);
    expect(fullRes.status).toBe(403);
    expect(tailRes.status).toBe(403);
    expect(mockRequestTimelineHistory).not.toHaveBeenCalled();
    expect(mockGetSessionTextTailCache).not.toHaveBeenCalled();
  });

  it('GET /api/server/:id/timeline/text-tail returns cached entries', async () => {
    mockGetSessionTextTailCache.mockResolvedValue([
      { eventId: 'e1', ts: 100, type: 'user.message', text: 'hi' },
      { eventId: 'e2', ts: 200, type: 'assistant.text', text: 'hello', source: 'daemon', confidence: 'high' },
    ]);

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');

    expect(res.status).toBe(200);
    expect(res.headers.get(IMCODES_POD_HEADER)).toBe('pod-a');
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      events: [
        { eventId: 'e1', ts: 100, type: 'user.message', text: 'hi' },
        { eventId: 'e2', ts: 200, type: 'assistant.text', text: 'hello', source: 'daemon', confidence: 'high' },
      ],
      actualPayloadBytes: expect.any(Number),
      textTailTruncated: false,
    });
  });

  it('GET /api/server/:id/timeline/text-tail preserves cached and backfilled text before invite time', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    mockResolveHttpShareAccess.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'viewer',
        coverage: {
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
          effectiveRole: 'viewer',
          historyCutoffAt: 1_000,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-1'],
          primaryShareId: 'share-1',
          authorizedAt: 2_000,
        },
      },
    });
    mockGetSessionTextTailCache.mockResolvedValue([
      { eventId: 'cached-old', ts: 999, type: 'assistant.text', text: 'old cached secret' },
      { eventId: 'cached-visible', ts: 1_001, type: 'assistant.text', text: 'cached visible' },
    ]);
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 1,
      events: [
        { eventId: 'backfill-old', sessionId: 'deck_proj_brain', ts: 990, type: 'user.message', payload: { text: 'old backfill secret' } },
        { eventId: 'backfill-visible', sessionId: 'deck_proj_brain', ts: 1_010, type: 'assistant.text', payload: { text: 'backfill visible' } },
      ],
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      events: [
        { eventId: 'backfill-old', ts: 990, type: 'user.message', text: 'old backfill secret' },
        { eventId: 'cached-old', ts: 999, type: 'assistant.text', text: 'old cached secret' },
        { eventId: 'cached-visible', ts: 1_001, type: 'assistant.text', text: 'cached visible' },
        { eventId: 'backfill-visible', ts: 1_010, type: 'assistant.text', text: 'backfill visible' },
      ],
      actualPayloadBytes: expect.any(Number),
      textTailTruncated: false,
    });
    expect(mockReplaceSessionTextTailCache).toHaveBeenCalledWith(expect.anything(), 'srv-1', 'deck_proj_brain', [
      { eventId: 'backfill-old', ts: 990, type: 'user.message', text: 'old backfill secret' },
      { eventId: 'cached-old', ts: 999, type: 'assistant.text', text: 'old cached secret' },
      { eventId: 'cached-visible', ts: 1_001, type: 'assistant.text', text: 'cached visible' },
      { eventId: 'backfill-visible', ts: 1_010, type: 'assistant.text', text: 'backfill visible' },
    ]);
  });

  it('GET /api/server/:id/timeline/text-tail backfills missing recent text from daemon history and rewrites cache', async () => {
    mockGetSessionTextTailCache.mockResolvedValue([
      { eventId: 'e-old', ts: 100, type: 'user.message', text: 'old cached' },
    ]);
    mockRequestTimelineHistory.mockResolvedValue({
      epoch: 1,
      events: [
        { eventId: 'e-old', sessionId: 'deck_proj_brain', ts: 100, type: 'user.message', payload: { text: 'old cached' } },
        { eventId: 'e-new', sessionId: 'deck_proj_brain', ts: 200, type: 'assistant.text', payload: { text: 'new live text' } },
        { eventId: 'e-stream', sessionId: 'deck_proj_brain', ts: 210, type: 'assistant.text', payload: { text: 'ignore me', streaming: true } },
      ],
    });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      events: [
        { eventId: 'e-old', ts: 100, type: 'user.message', text: 'old cached' },
        { eventId: 'e-new', ts: 200, type: 'assistant.text', text: 'new live text' },
      ],
      actualPayloadBytes: expect.any(Number),
      textTailTruncated: false,
    });
    expect(mockReplaceSessionTextTailCache).toHaveBeenCalledWith(
      expect.anything(),
      'srv-1',
      'deck_proj_brain',
      [
        { eventId: 'e-old', ts: 100, type: 'user.message', text: 'old cached' },
        { eventId: 'e-new', ts: 200, type: 'assistant.text', text: 'new live text' },
      ],
    );
  });

  it('GET /api/server/:id/timeline/text-tail paginates daemon history until it collects 50 recent text events', async () => {
    mockGetSessionTextTailCache.mockResolvedValue([]);

    const pageOne = Array.from({ length: 500 }, (_, index) => {
      const ts = 1000 + index;
      if (index >= 475) {
        return {
          eventId: `text-${index - 475}`,
          sessionId: 'deck_proj_brain',
          ts,
          type: index % 2 === 0 ? 'user.message' : 'assistant.text',
          payload: { text: `page-one-${index - 475}` },
        };
      }
      return {
        eventId: `tool-${index}`,
        sessionId: 'deck_proj_brain',
        ts,
        type: 'tool.result',
        payload: { output: `tool-${index}` },
      };
    });
    const pageTwo = Array.from({ length: 500 }, (_, index) => {
      const ts = 500 + index;
      if (index >= 470) {
        return {
          eventId: `older-${index - 470}`,
          sessionId: 'deck_proj_brain',
          ts,
          type: index % 2 === 0 ? 'assistant.text' : 'user.message',
          payload: { text: `page-two-${index - 470}` },
        };
      }
      return {
        eventId: `state-${index}`,
        sessionId: 'deck_proj_brain',
        ts,
        type: 'session.state',
        payload: { state: 'idle' },
      };
    });

    mockRequestTimelineHistory
      .mockResolvedValueOnce({ epoch: 1, events: pageOne })
      .mockResolvedValueOnce({ epoch: 1, events: pageTwo });

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sessionName).toBe('deck_proj_brain');
    expect(body.events).toHaveLength(50);
    expect(body.events[0]).toEqual({ eventId: 'older-5', ts: 975, type: 'user.message', text: 'page-two-5' });
    expect(body.events.at(-1)).toEqual({ eventId: 'text-24', ts: 1499, type: 'assistant.text', text: 'page-one-24' });
    expect(mockRequestTimelineHistory).toHaveBeenCalledTimes(2);
    expect(mockRequestTimelineHistory).toHaveBeenNthCalledWith(1, {
      sessionName: 'deck_proj_brain',
      limit: 500,
      timeoutMs: 1500,
      budgetBytes: TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE,
    });
    expect(mockRequestTimelineHistory).toHaveBeenNthCalledWith(2, {
      sessionName: 'deck_proj_brain',
      limit: 500,
      timeoutMs: 1500,
      budgetBytes: TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE,
      beforeTs: 1001,
    });
    expect(mockReplaceSessionTextTailCache).toHaveBeenCalledWith(
      expect.anything(),
      'srv-1',
      'deck_proj_brain',
      expect.arrayContaining([
        { eventId: 'older-25', ts: 995, type: 'user.message', text: 'page-two-25' },
        { eventId: 'text-24', ts: 1499, type: 'assistant.text', text: 'page-one-24' },
      ]),
    );
  });

  it('GET /api/server/:id/timeline/text-tail returns empty list when no cache exists', async () => {
    mockGetSessionTextTailCache.mockResolvedValue([]);

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      events: [],
      actualPayloadBytes: expect.any(Number),
      textTailTruncated: false,
    });
  });

  it('GET /api/server/:id/timeline/text-tail isolates cache read failures', async () => {
    mockGetSessionTextTailCache.mockRejectedValue(new Error('db down'));

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'cache_read_failed' });
  });

  it('GET /api/server/:id/timeline/text-tail falls back to cached entries when daemon history backfill fails', async () => {
    mockGetSessionTextTailCache.mockResolvedValue([
      { eventId: 'e1', ts: 100, type: 'user.message', text: 'cached only' },
    ]);
    mockRequestTimelineHistory.mockRejectedValue(new Error('daemon_offline'));

    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      sessionName: 'deck_proj_brain',
      events: [{ eventId: 'e1', ts: 100, type: 'user.message', text: 'cached only' }],
      actualPayloadBytes: expect.any(Number),
      textTailTruncated: false,
    });
    expect(mockReplaceSessionTextTailCache).not.toHaveBeenCalled();
  });

  it('watch routes return 403 when the user has no access to the server', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    const app = await buildTestApp();

    const sessionsRes = await app.request('/api/watch/sessions?serverId=srv-1');
    const historyRes = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain');
    const tailRes = await app.request('/api/server/srv-1/timeline/text-tail?sessionName=deck_proj_brain');
    const sendRes = await app.request('/api/server/srv-1/session/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_proj_brain', text: 'hello' }),
    });

    expect(sessionsRes.status).toBe(403);
    await expect(sessionsRes.json()).resolves.toEqual({ error: 'forbidden' });

    expect(historyRes.status).toBe(403);
    await expect(historyRes.json()).resolves.toEqual({ error: 'forbidden' });

    expect(tailRes.status).toBe(403);
    await expect(tailRes.json()).resolves.toEqual({ error: 'forbidden' });

    expect(sendRes.status).toBe(403);
    await expect(sendRes.json()).resolves.toEqual({
      error: 'forbidden',
      reason: 'not_authorized_for_server',
    });
  });

  it('GET /api/server/:id/timeline/history returns 504 when relay times out', async () => {
    mockRequestTimelineHistory.mockRejectedValue(new Error('timeout'));
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain');
    expect(res.status).toBe(504);
    await expect(res.json()).resolves.toEqual({ error: 'timeline_timeout' });
  });

  it('POST /api/server/:id/session/send keeps commandId passthrough and stamps the authenticated userId', async () => {
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/session/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_proj_brain', text: 'hello', commandId: 'cmd-1' }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get(IMCODES_POD_HEADER)).toBe('pod-a');
    expect(mockSendToDaemon).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(mockSendToDaemon.mock.calls[0]?.[0]))).toEqual({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'hello',
      commandId: 'cmd-1',
      userId: 'user-1',
    });
  });

  it('live send/history routes expose the same pod identity header', async () => {
    mockRequestTimelineHistory.mockResolvedValue({ epoch: 9, events: [] });
    const app = await buildTestApp();
    const historyRes = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain');
    const sendRes = await app.request('/api/server/srv-1/session/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_proj_brain', text: 'smoke', commandId: 'cmd-2' }),
    });

    expect(historyRes.status).toBe(200);
    expect(sendRes.status).toBe(200);
    expect(historyRes.headers.get(IMCODES_POD_HEADER)).toBe('pod-a');
    expect(sendRes.headers.get(IMCODES_POD_HEADER)).toBe('pod-a');
  });

  it('GET /api/watch/sessions bounds concurrent getRecentTextForWatch calls to WATCH_RECENT_TEXT_CONCURRENCY', async () => {
    mockGetDbSessionsByServer.mockResolvedValue(
      Array.from({ length: 15 }, (_, m) => ({
        name: `deck_proj_${m}_brain`,
        project_name: `proj_${m}`,
        label: `Main ${m}`,
        state: 'idle',
        agent_type: 'claude-code-sdk',
      })),
    );
    mockGetSubSessionsByServer.mockResolvedValue(
      Array.from({ length: 45 }, (_, s) => ({
        id: `sub_${s}`,
        type: 'codex-sdk',
        label: `Sub ${s}`,
        parent_session: `deck_proj_${s % 15}_brain`,
        closed_at: null,
      })),
    );

    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => {
      if (key === 'tab_pinned') {
        return JSON.stringify({ v: Array.from({ length: 15 }, (_, m) => `deck_proj_${m}_brain`), t: 1 });
      }
      return null;
    });

    let active = 0;
    let peak = 0;
    mockGetRecentTextForWatch.mockImplementation(async () => {
      active += 1;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 8));
      active -= 1;
      return [{ eventId: 'ev1', type: 'assistant.text', text: 'ok', ts: 1 }];
    });

    const app = await buildTestApp();
    const res = await app.request('/api/watch/sessions?serverId=srv-1');
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: unknown[] };
    expect(body.sessions).toHaveLength(60);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(20);
  });

  it('redacts TASK_PAIR_TIMELINE_EVENT sensitive fields for viewer shares on HTTP timeline/history and timeline/history/full, while keeping participant and owner access', async () => {
    const { TASK_PAIR_TIMELINE_EVENT } = await import('../../shared/task-pair.js');
    const pairEvent = {
      eventId: 'evt-pair-1',
      sessionId: 'deck_proj_brain',
      seq: 10,
      epoch: 1,
      ts: 1_000,
      type: TASK_PAIR_TIMELINE_EVENT,
      payload: {
        taskId: 'tsk_secret_1',
        verb: 'DISPATCH',
        toStatus: 'working',
        round: 1,
        flags: [],
        title: 'Secret Task Title',
        brief: 'Confidential brief details',
        objective: 'Secret objective',
        executorModel: 'claude-opus-secret',
        auditorModel: 'gpt-secret',
        blockedNote: 'Internal blocker note',
        decisions: [{ summary: 'Secret decision' }],
        text: 'Leaked free-text quoting Secret Task Title and claude-opus-secret',
      },
    };
    mockRequestTimelineHistory.mockResolvedValue({ epoch: 1, events: [pairEvent] });
    const app = await buildTestApp();

    // 1. Tab-share viewer: full and watch history endpoints redact sensitive keys & free-text notice
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'viewer',
        coverage: { effectiveRole: 'viewer', primaryShareId: 'sh-v', coveringShareIds: ['sh-v'], shares: [] },
      },
    });
    const viewerFullRes = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain');
    expect(viewerFullRes.status).toBe(200);
    const viewerFullBody = await viewerFullRes.json() as { events: Array<{ payload: Record<string, unknown> }> };
    expect(viewerFullBody.events[0]?.payload).toEqual({
      taskId: 'tsk_secret_1',
      verb: 'DISPATCH',
      toStatus: 'working',
      round: 1,
      flags: [],
    });

    const viewerHistRes = await app.request('/api/server/srv-1/timeline/history?sessionName=deck_proj_brain');
    expect(viewerHistRes.status).toBe(200);
    const viewerHistBody = await viewerHistRes.json() as { events: Array<{ payload: Record<string, unknown> }> };
    expect(viewerHistBody.events[0]?.payload.text).toBeUndefined();

    // 2. Tab-share participant: retains pair brief/model/title fields matching WS policy
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'participant',
        coverage: { effectiveRole: 'participant', primaryShareId: 'sh-p', coveringShareIds: ['sh-p'], shares: [] },
      },
    });
    const partFullRes = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain');
    expect(partFullRes.status).toBe(200);
    const partFullBody = await partFullRes.json() as { events: Array<{ payload: Record<string, unknown> }> };
    expect(partFullBody.events[0]?.payload).toMatchObject({
      taskId: 'tsk_secret_1',
      title: 'Secret Task Title',
      brief: 'Confidential brief details',
      executorModel: 'claude-opus-secret',
    });

    // 3. Server member / owner: retains full unredacted fields
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      membership: 'owner',
      actor: { kind: 'server-member', effectiveActorRole: 'server-manager' },
    });
    const ownerFullRes = await app.request('/api/server/srv-1/timeline/history/full?sessionName=deck_proj_brain');
    expect(ownerFullRes.status).toBe(200);
    const ownerFullBody = await ownerFullRes.json() as { events: Array<{ payload: Record<string, unknown> }> };
    expect(ownerFullBody.events[0]?.payload).toMatchObject({
      title: 'Secret Task Title',
      brief: 'Confidential brief details',
      decisions: [{ summary: 'Secret decision' }],
    });
  });
});
