import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { WsBridge } from '../src/ws/bridge.js';
import { QUICK_DATA_UPDATED_MSG } from '../../shared/quick-data.js';

const getQuickDataSnapshotMock = vi.fn();
const upsertQuickDataMock = vi.fn();
const upsertQuickDataConditionalMock = vi.fn();

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: any, next: any) => {
    c.set('userId', 'test-user');
    return next();
  },
}));

vi.mock('../src/db/queries.js', () => ({
  getQuickDataSnapshot: (...args: unknown[]) => getQuickDataSnapshotMock(...args),
  getQuickData: async (...args: unknown[]) => (await getQuickDataSnapshotMock(...args)).data,
  upsertQuickData: (...args: unknown[]) => upsertQuickDataMock(...args),
  upsertQuickDataConditional: (...args: unknown[]) => upsertQuickDataConditionalMock(...args),
}));

import { quickDataRoutes } from '../src/routes/quick-data.js';

const app = new Hono();
app.use('/*', async (c, next) => {
  (c as any).env = { DB: {} };
  return next();
});
app.route('/api/quick-data', quickDataRoutes);

describe('quick-data routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getQuickDataSnapshotMock.mockResolvedValue({
      data: {
        history: ['keep history'],
        sessionHistory: { 'deck_a': ['keep session'] },
        commands: ['/status'],
        phrases: ['old phrase', 'keep phrase'],
      },
      version: 'v1:initial',
    });
  });

  afterEach(() => {
    WsBridge.disposeAll();
  });

  it('replaces removed custom phrases instead of merging them back', async () => {
    const res = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['keep history'],
          sessionHistory: { 'deck_a': ['keep session'] },
          commands: ['/status'],
          phrases: ['keep phrase'],
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(upsertQuickDataMock).toHaveBeenCalledWith({}, 'test-user', {
      history: ['keep history'],
      sessionHistory: { 'deck_a': ['keep session'] },
      commands: ['/status'],
      phrases: ['keep phrase'],
    });
  });

  it('persists edited custom phrases as replacements', async () => {
    const res = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['keep history'],
          sessionHistory: { 'deck_a': ['keep session'] },
          commands: ['/status'],
          phrases: ['updated phrase'],
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(upsertQuickDataMock).toHaveBeenCalledWith({}, 'test-user', {
      history: ['keep history'],
      sessionHistory: { 'deck_a': ['keep session'] },
      commands: ['/status'],
      phrases: ['updated phrase'],
    });
  });

  it('accepts up to 200 global and per-session history entries and rejects 201', async () => {
    const entries200 = Array.from({ length: 200 }, (_, i) => `cmd-${i}`);
    const okRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: entries200,
          sessionHistory: { deck_a: entries200 },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(okRes.status).toBe(200);

    const overGlobalRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: [...entries200, 'cmd-200'],
          sessionHistory: {},
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(overGlobalRes.status).toBe(400);

    const overSessionRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: [],
          sessionHistory: { deck_a: [...entries200, 'cmd-200'] },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(overSessionRes.status).toBe(400);
  });

  it('persists valid last-sent timestamps, prunes stale timestamp keys, and rejects invalid timestamps', async () => {
    const res = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['deploy'],
          sessionHistory: { deck_a: ['deploy'] },
          historyTimestamps: { deploy: 1700000001000, evicted: 1700000000000 },
          sessionHistoryTimestamps: {
            deck_a: { deploy: 1700000002000, stale: 1699999999000 },
            deck_removed: { gone: 1699999999000 },
          },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(upsertQuickDataMock).toHaveBeenCalledWith({}, 'test-user', {
      history: ['deploy'],
      sessionHistory: { deck_a: ['deploy'] },
      historyTimestamps: { deploy: 1700000001000 },
      sessionHistoryTimestamps: { deck_a: { deploy: 1700000002000 } },
      commands: [],
      phrases: [],
    });

    const badTs = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['deploy'],
          sessionHistory: {},
          historyTimestamps: { deploy: -5 },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(badTs.status).toBe(400);
  });

  it('preserves prototype-sensitive history keys (__proto__, constructor, toString) on PUT and GET roundtrip', async () => {
    const rawBody = JSON.stringify({
      data: {
        history: ['__proto__', 'constructor', 'toString'],
        sessionHistory: { audit: ['__proto__', 'constructor'] },
        historyTimestamps: JSON.parse('{"__proto__":1234,"constructor":5678,"toString":9012}'),
        sessionHistoryTimestamps: {
          audit: JSON.parse('{"__proto__":2345,"constructor":6789}'),
        },
        commands: [],
        phrases: [],
      },
    });
    expect(rawBody).toContain('"__proto__":1234');

    const putRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    expect(putRes.status).toBe(200);
    const saved = upsertQuickDataMock.mock.calls[0][2] as Record<string, any>;
    expect(Object.hasOwn(saved.historyTimestamps, '__proto__')).toBe(true);
    expect(saved.historyTimestamps['__proto__']).toBe(1234);
    expect(saved.historyTimestamps['constructor']).toBe(5678);
    expect(saved.historyTimestamps['toString']).toBe(9012);
    expect(Object.hasOwn(saved.sessionHistoryTimestamps.audit, '__proto__')).toBe(true);
    expect(saved.sessionHistoryTimestamps.audit['__proto__']).toBe(2345);

    getQuickDataSnapshotMock.mockResolvedValueOnce({ data: saved, version: 'v1:proto' });
    const getRes = await app.request('/api/quick-data');
    expect(getRes.status).toBe(200);
    const getJsonText = await getRes.text();
    expect(getJsonText).toContain('"__proto__":1234');
    expect(getJsonText).toContain('"__proto__":2345');
  });

  it('returns version token on GET and enforces CAS version on PUT (200 on match, 409 with latest data/version on stale)', async () => {
    const getRes = await app.request('/api/quick-data');
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({ version: 'v1:initial' });

    const updatedData = {
      history: ['B', 'A'],
      sessionHistory: { s1: ['B', 'A'] },
      historyTimestamps: { B: 2000, A: 1000 },
      sessionHistoryTimestamps: { s1: { B: 2000, A: 1000 } },
      commands: [],
      phrases: [],
    };
    upsertQuickDataConditionalMock.mockResolvedValueOnce({
      ok: true,
      data: updatedData,
      version: 'v1:after-ba',
    });

    const casOk = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: updatedData, expectedVersion: 'v1:initial' }),
    });
    expect(casOk.status).toBe(200);
    expect(await casOk.json()).toEqual({ ok: true, version: 'v1:after-ba' });
    expect(upsertQuickDataConditionalMock).toHaveBeenCalledWith({}, 'test-user', updatedData, 'v1:initial');

    upsertQuickDataConditionalMock.mockResolvedValueOnce({
      ok: false,
      current: { data: updatedData, version: 'v1:after-ba' },
    });
    const stalePut = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { history: ['B'], sessionHistory: { s1: ['B'] }, commands: [], phrases: [] },
        expectedVersion: 'v1:initial',
      }),
    });
    expect(stalePut.status).toBe(409);
    expect(await stalePut.json()).toEqual({
      error: 'version_conflict',
      data: updatedData,
      version: 'v1:after-ba',
    });
  });

  it('drops >500-char global and session history entries (and their timestamp keys) on PUT while saving remaining valid entries', async () => {
    const overGlobal = 'g'.repeat(501);
    const overSession = 's'.repeat(501);
    const exact500Ascii = 'a'.repeat(500);
    // 250 emoji pairs = 500 UTF-16 code units -> must sync; adding 'x' makes 501 UTF-16 code units -> must drop
    const exact500Emoji = '😀'.repeat(250);
    const over501Emoji = `${exact500Emoji}x`;
    expect(exact500Emoji.length).toBe(500);
    expect(over501Emoji.length).toBe(501);

    const res = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: [overGlobal, exact500Ascii, exact500Emoji, 'valid global'],
          sessionHistory: {
            deck_a: [overSession, over501Emoji, 'valid session'],
          },
          historyTimestamps: {
            [overGlobal]: 1700000001000,
            [exact500Ascii]: 1700000002000,
            [exact500Emoji]: 1700000003000,
            'valid global': 1700000004000,
          },
          sessionHistoryTimestamps: {
            deck_a: {
              [overSession]: 1700000005000,
              [over501Emoji]: 1700000006000,
              'valid session': 1700000007000,
            },
          },
          commands: [],
          phrases: [],
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(upsertQuickDataMock).toHaveBeenCalledWith({}, 'test-user', {
      history: [exact500Ascii, exact500Emoji, 'valid global'],
      sessionHistory: {
        deck_a: ['valid session'],
      },
      historyTimestamps: {
        [exact500Ascii]: 1700000002000,
        [exact500Emoji]: 1700000003000,
        'valid global': 1700000004000,
      },
      sessionHistoryTimestamps: {
        deck_a: {
          'valid session': 1700000007000,
        },
      },
      commands: [],
      phrases: [],
    });
  });

  it('continues to reject non-strings, >200 remaining entries, bad timestamps, oversized commands/phrases, and keeps __proto__ keys safe alongside dropped >500 items', async () => {
    // 1. Non-string entry in history still returns 400
    const nonStringRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { history: ['x'.repeat(501), 123], sessionHistory: {}, commands: [], phrases: [] },
      }),
    });
    expect(nonStringRes.status).toBe(400);

    // 2. 201 valid entries still returns 400 even if >500 entries were stripped
    const valid201 = Array.from({ length: 201 }, (_, i) => `valid-${i}`);
    const over200AfterFilter = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['o'.repeat(501), ...valid201],
          sessionHistory: {},
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(over200AfterFilter.status).toBe(400);

    // 3. Non-integer / negative timestamps still return 400 (even on >500 keys)
    const floatTs = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['ok'],
          sessionHistory: {},
          historyTimestamps: { ok: 1234.5 },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(floatTs.status).toBe(400);

    const negLongTs = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['o'.repeat(501)],
          sessionHistory: {},
          historyTimestamps: { ['o'.repeat(501)]: -1 },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(negLongTs.status).toBe(400);

    // 4. Oversized commands/phrases (>500 or >200) still rejected as 400
    const badCmd = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { history: [], sessionHistory: {}, commands: ['c'.repeat(501)], phrases: [] },
      }),
    });
    expect(badCmd.status).toBe(400);

    const badPhrases = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { history: [], sessionHistory: {}, commands: [], phrases: Array.from({ length: 201 }, (_, i) => `p-${i}`) },
      }),
    });
    expect(badPhrases.status).toBe(400);

    // 5. Prototype keys survive alongside dropped >500 entries, plus max-scale payload (200 global + 3x200 sessions)
    const entries200 = Array.from({ length: 200 }, (_, i) => `m-${i}`);
    const protoAndScaleRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['z'.repeat(501), '__proto__', 'keep'],
          sessionHistory: {
            deck_a: ['y'.repeat(501), 'constructor'],
            deck_b: entries200,
            deck_c: entries200,
          },
          historyTimestamps: JSON.parse(`{"__proto__":111,"${'z'.repeat(501)}":222}`),
          sessionHistoryTimestamps: {
            deck_a: JSON.parse(`{"constructor":333,"${'y'.repeat(501)}":444}`),
          },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(protoAndScaleRes.status).toBe(200);
    const saved = upsertQuickDataMock.mock.calls[0][2] as Record<string, any>;
    expect(saved.history).toEqual(['__proto__', 'keep']);
    expect(Object.hasOwn(saved.historyTimestamps, '__proto__')).toBe(true);
    expect(saved.historyTimestamps['__proto__']).toBe(111);
    expect(Object.hasOwn(saved.historyTimestamps, 'z'.repeat(501))).toBe(false);
    expect(saved.sessionHistory.deck_b).toHaveLength(200);
    expect(saved.sessionHistory.deck_c).toHaveLength(200);
  });

  it('rejects raw >200 history lists even when overlong items would drop them <=200, accepts 199+1 overlong, and rejects orphan >500 timestamp keys', async () => {
    const overlong = 'x'.repeat(501);
    const valid199 = Array.from({ length: 199 }, (_, i) => `v-${i}`);
    const valid200 = Array.from({ length: 200 }, (_, i) => `w-${i}`);

    // Global: 200 valid + 1 overlong (201 raw) -> 400
    const global201Res = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { history: [...valid200, overlong], sessionHistory: {}, commands: [], phrases: [] },
      }),
    });
    expect(global201Res.status).toBe(400);

    // Session: 200 valid + 1 overlong (201 raw) -> 400
    const session201Res = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: { history: [], sessionHistory: { deck_over: [...valid200, overlong] }, commands: [], phrases: [] },
      }),
    });
    expect(session201Res.status).toBe(400);

    // Orphan >500 timestamp key without matching dropped history entry (global & session) -> 400
    const orphanGlobalTsRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: ['ok'],
          sessionHistory: {},
          historyTimestamps: { [overlong]: 1234 },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(orphanGlobalTsRes.status).toBe(400);

    const orphanSessionTsRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: [],
          sessionHistory: { deck_a: ['ok'] },
          sessionHistoryTimestamps: { deck_a: { [overlong]: 1234 } },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(orphanSessionTsRes.status).toBe(400);

    // Boundary 200 raw: 199 valid + 1 overlong (both global and session) -> 200 with 199 stored
    const boundary200Res = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          history: [...valid199, overlong],
          sessionHistory: { deck_a: [...valid199, overlong] },
          historyTimestamps: { [overlong]: 999, 'v-0': 100 },
          sessionHistoryTimestamps: { deck_a: { [overlong]: 999, 'v-0': 100 } },
          commands: [],
          phrases: [],
        },
      }),
    });
    expect(boundary200Res.status).toBe(200);
    const saved = upsertQuickDataMock.mock.calls[0][2] as Record<string, any>;
    expect(saved.history).toEqual(valid199);
    expect(saved.sessionHistory.deck_a).toEqual(valid199);
    expect(saved.historyTimestamps).toEqual({ 'v-0': 100 });
    expect(saved.sessionHistoryTimestamps).toEqual({ deck_a: { 'v-0': 100 } });
  });

  it('broadcasts quick_data.updated over WS ONLY to sockets of the saving userId (owner & shared participant), never to other users', async () => {
    class FakeBrowserWs extends EventEmitter {
      sent: string[] = [];
      readyState = 1;
      send(data: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void): void {
        if (typeof data === 'string') this.sent.push(data);
        cb?.();
      }
      close(): void {
        this.readyState = 3;
        this.emit('close');
      }
    }

    const dbStub = {
      queryOne: async () => null,
      query: async () => [],
      execute: async () => ({ changes: 0 }),
    } as never;

    const ownedBridge = WsBridge.get('srv-owned-qd');
    const sharedHostBridge = WsBridge.get('srv-host-other-qd');

    const userOwnSocket = new FakeBrowserWs();
    const userParticipantSocket = new FakeBrowserWs();
    const otherUserSocketSameBridge = new FakeBrowserWs();
    const otherUserOwnerSocket = new FakeBrowserWs();
    const closedUserSocket = new FakeBrowserWs();
    closedUserSocket.readyState = 3;

    ownedBridge.handleBrowserConnection(userOwnSocket as never, 'test-user', dbStub, false);
    ownedBridge.handleBrowserConnection(otherUserSocketSameBridge as never, 'other-user', dbStub, false);
    ownedBridge.handleBrowserConnection(closedUserSocket as never, 'test-user', dbStub, false);

    // Participant `test-user` connected to another owner's shared server bridge alongside that host owner
    sharedHostBridge.handleBrowserConnection(userParticipantSocket as never, 'test-user', dbStub, false);
    sharedHostBridge.handleBrowserConnection(otherUserOwnerSocket as never, 'host-owner', dbStub, false);

    const payload = {
      history: ['shared-prompt'],
      sessionHistory: { deck_shared_brain: ['shared-prompt'] },
      historyTimestamps: { 'shared-prompt': 1700000100000 },
      sessionHistoryTimestamps: { deck_shared_brain: { 'shared-prompt': 1700000100000 } },
      commands: [],
      phrases: [],
    };
    upsertQuickDataConditionalMock.mockResolvedValueOnce({
      ok: true,
      data: payload,
      version: 'v1:cas-ws',
    });

    const casRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: payload, expectedVersion: 'v1:initial' }),
    });
    expect(casRes.status).toBe(200);
    expect(await casRes.json()).toEqual({ ok: true, version: 'v1:cas-ws' });

    const expectedFrame = JSON.stringify({ type: QUICK_DATA_UPDATED_MSG, version: 'v1:cas-ws' });
    expect(userOwnSocket.sent).toEqual([expectedFrame]);
    expect(userParticipantSocket.sent).toEqual([expectedFrame]);
    expect(otherUserSocketSameBridge.sent).toEqual([]);
    expect(otherUserOwnerSocket.sent).toEqual([]);
    expect(closedUserSocket.sent).toEqual([]);

    // Unversioned PUT returning version also notifies only test-user sockets
    upsertQuickDataMock.mockResolvedValueOnce({ version: 'v1:unversioned-ws' });
    const unvRes = await app.request('/api/quick-data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: payload }),
    });
    expect(unvRes.status).toBe(200);
    expect(await unvRes.json()).toEqual({ ok: true, version: 'v1:unversioned-ws' });
    const expectedFrame2 = JSON.stringify({ type: QUICK_DATA_UPDATED_MSG, version: 'v1:unversioned-ws' });
    expect(userOwnSocket.sent).toEqual([expectedFrame, expectedFrame2]);
    expect(userParticipantSocket.sent).toEqual([expectedFrame, expectedFrame2]);
    expect(otherUserSocketSameBridge.sent).toEqual([]);
    expect(otherUserOwnerSocket.sent).toEqual([]);
  });
});
