import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { SUBSESSION_PIN_WIRE_MSG } from '../../shared/subsession-pin.js';

const mockPatchSubSessionPinned = vi.fn();
const mockGetSubSessionById = vi.fn();
const mockUpdateSubSession = vi.fn();
const mockSendToDaemon = vi.fn();
const mockBroadcastPinUpdated = vi.fn();
const mockResolveMember = vi.fn();

vi.mock('../src/db/queries.js', () => ({
  getSubSessionsByServer: vi.fn(async () => []),
  getSubSessionById: (...args: unknown[]) => mockGetSubSessionById(...args),
  createSubSession: vi.fn(),
  updateSubSession: (...args: unknown[]) => mockUpdateSubSession(...args),
  patchSubSessionPinned: (...args: unknown[]) => mockPatchSubSessionPinned(...args),
  deleteSubSession: vi.fn(),
  reorderSubSessions: vi.fn(),
}));

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-1');
    c.set('role', 'owner');
    await next();
  },
  resolveServerRole: vi.fn(async () => 'owner'),
  resolveServerMembershipRole: vi.fn(async () => 'owner'),
}));

vi.mock('../src/routes/share-http-auth.js', () => ({
  resolveServerMemberAccessOrShareDeny: (...args: unknown[]) => mockResolveMember(...args),
  resolveHttpShareAccess: vi.fn(async () => ({ membership: 'owner', actor: { kind: 'server-member', effectiveActorRole: 'server-manager' } })),
  resolveHttpShareAccessForCoveredSession: vi.fn(async () => ({ membership: 'owner', actor: { kind: 'server-member', effectiveActorRole: 'server-manager' } })),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      sendToDaemon: (...args: unknown[]) => mockSendToDaemon(...args),
      broadcastSubSessionPinUpdated: (...args: unknown[]) => mockBroadcastPinUpdated(...args),
    }),
  },
}));

import {
  clearPendingIncognitoPinsForHost,
  handleBrowserIncognitoTransportConfigUpdate,
  handleDaemonSubSessionPinAck,
  handleDaemonSubSessionPinSync,
  resetPendingIncognitoPinsForTests,
  type SubSessionPinSyncHost,
} from '../src/ws/subsession-pin-sync.js';
import { subSessionRoutes } from '../src/routes/sub-sessions.js';

function createHost(overrides: Partial<SubSessionPinSyncHost> = {}) {
  const daemonFrames: Array<Record<string, unknown>> = [];
  const browserFrames: Array<Record<string, unknown>> = [];
  const host: SubSessionPinSyncHost = {
    db: {} as never,
    serverId: 'srv-1',
    daemonNodeRole: NODE_ROLE.HOST,
    incognitoSessions: new Set(),
    incognitoSubSessionMetadata: new Map(),
    runSerializedSessionDbMutation: async (_session, fn) => fn(),
    sendToDaemon: (payload) => { daemonFrames.push(JSON.parse(payload)); return true; },
    broadcastToBrowsers: (payload) => { browserFrames.push(JSON.parse(payload)); },
    ...overrides,
  };
  return { host, daemonFrames, browserFrames };
}

describe('subsession-pin-sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPendingIncognitoPinsForTests();
    mockResolveMember.mockResolvedValue({ ok: true, role: 'owner' });
    mockGetSubSessionById.mockResolvedValue({ id: 'sub123', server_id: 'srv-1', transport_config: { uiLocale: 'zh-CN' } });
  });

  it('atomically patches pinned via patchSubSessionPinned, echoes committed config + configVersion, and broadcasts to browsers', async () => {
    mockPatchSubSessionPinned.mockResolvedValue({
      updated: true,
      transportConfig: { uiLocale: 'ja', customFlag: 1, pinned: true },
      transportConfigVersion: 42,
    });

    const { host, daemonFrames, browserFrames } = createHost();
    const handled = handleDaemonSubSessionPinSync(host, {
      type: SUBSESSION_PIN_WIRE_MSG.SYNC,
      id: 'sub123',
      sessionName: 'deck_sub_sub123',
      opId: 'pin_op_1',
      instanceId: 'inst_1',
      pinned: true,
    });
    expect(handled).toBe(true);
    await vi.waitFor(() => {
      expect(browserFrames).toHaveLength(1);
    });

    expect(mockPatchSubSessionPinned).toHaveBeenCalledWith(host.db, 'sub123', 'srv-1', true);
    expect(mockUpdateSubSession).not.toHaveBeenCalled();
    expect(daemonFrames).toEqual([{
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_sub_sub123',
      transportConfig: { uiLocale: 'ja', customFlag: 1, pinned: true },
      configVersion: 42,
      pinOpId: 'pin_op_1',
      pinInstanceId: 'inst_1',
    }]);
    expect(browserFrames).toEqual([{
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'sub123',
      sessionName: 'deck_sub_sub123',
      pinned: true,
      transportConfig: { uiLocale: 'ja', customFlag: 1, pinned: true },
      transportConfigVersion: 42,
    }]);
  });

  it('clears last key to null cleanly on unpin and does NOT echo on DB failure so daemon retains retry', async () => {
    mockPatchSubSessionPinned.mockResolvedValueOnce({
      updated: true,
      transportConfig: null,
      transportConfigVersion: 43,
    });
    const okHost = createHost();
    handleDaemonSubSessionPinSync(okHost.host, {
      type: SUBSESSION_PIN_WIRE_MSG.SYNC,
      id: 'sub999',
      sessionName: 'deck_sub_sub999',
      pinned: false,
    });
    await vi.waitFor(() => {
      expect(okHost.browserFrames).toHaveLength(1);
    });
    expect(okHost.daemonFrames[0]).toMatchObject({ transportConfig: null, configVersion: 43 });
    expect(okHost.browserFrames[0]).toMatchObject({ pinned: false, transportConfig: null, transportConfigVersion: 43 });

    // DB failure: NO daemon echo, NO browser broadcast
    mockPatchSubSessionPinned.mockRejectedValueOnce(new Error('pg_down'));
    const failHost = createHost();
    handleDaemonSubSessionPinSync(failHost.host, {
      type: SUBSESSION_PIN_WIRE_MSG.SYNC,
      id: 'sub999',
      sessionName: 'deck_sub_sub999',
      pinned: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(failHost.daemonFrames).toHaveLength(0);
    expect(failHost.browserFrames).toHaveLength(0);
  });

  it('ignores controlled nodes and keeps incognito pin_sync strictly in memory with zero DB calls', () => {
    const controlled = createHost({ daemonNodeRole: NODE_ROLE.CONTROLLED });
    expect(handleDaemonSubSessionPinSync(controlled.host, {
      type: SUBSESSION_PIN_WIRE_MSG.SYNC,
      id: 'sub1',
      sessionName: 'deck_sub_sub1',
      pinned: true,
    })).toBe(true);
    expect(mockPatchSubSessionPinned).not.toHaveBeenCalled();

    const incog = createHost({
      incognitoSessions: new Set(['deck_sub_inc1']),
      incognitoSubSessionMetadata: new Map([['deck_sub_inc1', { label: 'Temp', transportConfig: { uiLocale: 'en' } }]]),
    });
    expect(handleDaemonSubSessionPinSync(incog.host, {
      type: SUBSESSION_PIN_WIRE_MSG.SYNC,
      id: 'inc1',
      sessionName: 'deck_sub_inc1',
      pinned: true,
    })).toBe(true);
    expect(mockPatchSubSessionPinned).not.toHaveBeenCalled();
    expect(incog.host.incognitoSubSessionMetadata.get('deck_sub_inc1')?.transportConfig).toEqual({
      uiLocale: 'en',
      pinned: true,
    });
    expect(incog.daemonFrames).toEqual([{
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_sub_inc1',
      transportConfig: { uiLocale: 'en', pinned: true },
    }]);
  });

  it('atomically updates only pinned for browser incognito updates preserving siblings and blocking share actors', () => {
    const incog = createHost({
      incognitoSessions: new Set(['deck_sub_inc2']),
      incognitoSubSessionMetadata: new Map([['deck_sub_inc2', { label: 'Temp2', transportConfig: { uiLocale: 'ja' } }]]),
    });
    expect(handleBrowserIncognitoTransportConfigUpdate(incog.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'inc2',
      sessionName: 'deck_sub_inc2',
      pinned: true,
      transportConfig: { uiLocale: 'en', pinned: true },
    }, { isShareActor: true })).toBe(true);
    expect(incog.daemonFrames).toHaveLength(0);

    // Passing stale uiLocale='en' alongside pinned=true must preserve live uiLocale='ja',
    // use non-queueing sendToDaemonDirect, and wait for daemon subsession.pin_ack before committing!
    const directFrames: Array<Record<string, unknown>> = [];
    const queuedFrames: Array<Record<string, unknown>> = [];
    const directHost = createHost({
      incognitoSessions: new Set(['deck_sub_inc2']),
      incognitoSubSessionMetadata: new Map([['deck_sub_inc2', { label: 'Temp2', transportConfig: { uiLocale: 'ja' } }]]),
      sendToDaemon: (p) => { queuedFrames.push(JSON.parse(p)); return true; },
      sendToDaemonDirect: (p) => { directFrames.push(JSON.parse(p)); return true; },
    });
    expect(handleBrowserIncognitoTransportConfigUpdate(directHost.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'inc2',
      sessionName: 'deck_sub_inc2',
      pinned: true,
      pinOpId: 'inc_op_1',
      transportConfig: { uiLocale: 'en', pinned: true },
    }, { isShareActor: false })).toBe(true);
    expect(queuedFrames).toHaveLength(0);
    const relayedOpId = directFrames[0]?.pinOpId;
    expect(typeof relayedOpId).toBe('string');
    expect(relayedOpId).not.toBe('inc_op_1');
    expect(directFrames[0]).toEqual({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_sub_inc2',
      transportConfig: { uiLocale: 'ja', pinned: true },
      incognito: true,
      pinExplicit: true,
      pinOpId: relayedOpId,
    });
    // Before daemon ack: metadata NOT yet mutated, NO ok:true broadcast!
    expect(directHost.host.incognitoSubSessionMetadata.get('deck_sub_inc2')?.transportConfig).toEqual({ uiLocale: 'ja' });
    expect(directHost.browserFrames).toHaveLength(0);

    // Daemon confirms application -> commits metadata and broadcasts ok:true with ORIGINAL client pinOpId
    expect(handleDaemonSubSessionPinAck(directHost.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'inc2',
      sessionName: 'deck_sub_inc2',
      pinOpId: relayedOpId,
      ok: true,
      pinned: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
    })).toBe(true);
    expect(directHost.host.incognitoSubSessionMetadata.get('deck_sub_inc2')?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });
    expect(directHost.browserFrames[0]).toEqual({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'inc2',
      sessionName: 'deck_sub_inc2',
      pinned: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
      incognito: true,
      applied: true,
      ok: true,
      pinOpId: 'inc_op_1',
    });

    // Daemon negative ack (e.g. session removed on daemon) -> leaves metadata unchanged & broadcasts unapplied failure (no stale snapshot)
    const negFrames: Array<Record<string, unknown>> = [];
    const negHost = createHost({
      incognitoSessions: new Set(['deck_sub_inc4']),
      incognitoSubSessionMetadata: new Map([['deck_sub_inc4', { label: 'Temp4', transportConfig: { uiLocale: 'en' } }]]),
      sendToDaemonDirect: (p) => { negFrames.push(JSON.parse(p)); return true; },
    });
    handleBrowserIncognitoTransportConfigUpdate(negHost.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'inc4',
      sessionName: 'deck_sub_inc4',
      pinned: true,
      pinOpId: 'inc_op_neg',
    }, { isShareActor: false });
    handleDaemonSubSessionPinAck(negHost.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'inc4',
      sessionName: 'deck_sub_inc4',
      pinOpId: negFrames[0]?.pinOpId,
      ok: false,
      error: 'session_not_found',
    });
    expect(negHost.host.incognitoSubSessionMetadata.get('deck_sub_inc4')?.transportConfig).toEqual({ uiLocale: 'en' });
    expect(negHost.browserFrames[0]).toEqual({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'inc4',
      sessionName: 'deck_sub_inc4',
      incognito: true,
      ok: false,
      applied: false,
      error: 'session_not_found',
      pinOpId: 'inc_op_neg',
    });

    // P0-C: when sendToDaemonDirect returns false (offline), NEVER queues and emits unapplied ok:false immediately
    const queuedOnOffline: unknown[] = [];
    const failedRelay = createHost({
      incognitoSessions: new Set(['deck_sub_inc3']),
      incognitoSubSessionMetadata: new Map([['deck_sub_inc3', { label: 'Temp3', transportConfig: { uiLocale: 'en' } }]]),
      sendToDaemon: (p) => { queuedOnOffline.push(p); return false; },
      sendToDaemonDirect: () => false,
    });
    expect(handleBrowserIncognitoTransportConfigUpdate(failedRelay.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'inc3',
      sessionName: 'deck_sub_inc3',
      pinned: true,
      pinOpId: 'inc_op_fail',
    }, { isShareActor: false })).toBe(true);
    expect(queuedOnOffline).toHaveLength(0);
    expect(failedRelay.host.incognitoSubSessionMetadata.get('deck_sub_inc3')?.transportConfig).toEqual({ uiLocale: 'en' });
    expect(failedRelay.browserFrames[0]).toEqual({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'inc3',
      sessionName: 'deck_sub_inc3',
      incognito: true,
      ok: false,
      applied: false,
      error: 'daemon_unavailable',
      pinOpId: 'inc_op_fail',
    });
  });

  it('PATCH /sub-sessions/:subId accepts atomic pinned for owner/admin and rejects regular group members', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      (c as unknown as { env: { DB: object } }).env = { DB: {} };
      await next();
    });
    app.route('/api/server', subSessionRoutes);

    mockPatchSubSessionPinned.mockResolvedValue({
      updated: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
      transportConfigVersion: 55,
    });
    const okRes = await app.request('/api/server/srv-1/sub-sessions/sub123', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
      transportConfigVersion: 55,
    });
    expect(mockPatchSubSessionPinned).toHaveBeenCalledWith(expect.anything(), 'sub123', 'srv-1', true);
    expect(mockSendToDaemon).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockSendToDaemon.mock.calls[0]![0] as string)).toMatchObject({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_sub_sub123',
      transportConfig: { uiLocale: 'ja', pinned: true },
      pinExplicit: true,
      configVersion: 55,
    });
    expect(mockBroadcastPinUpdated).toHaveBeenCalledWith({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'sub123',
      sessionName: 'deck_sub_sub123',
      pinned: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
      transportConfigVersion: 55,
    });

    mockResolveMember.mockResolvedValueOnce({ ok: true, role: 'member' });
    const memberRes = await app.request('/api/server/srv-1/sub-sessions/sub123', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(memberRes.status).toBe(403);
  });

  it('audit pin ack isolation: isolates identical client pinOpId across hosts, sessions, generations, disconnects, and rejects mismatched applied state', () => {
    const framesA: Array<Record<string, unknown>> = [];
    const framesB: Array<Record<string, unknown>> = [];
    const hostA = createHost({
      serverId: 'srv-a',
      daemonGeneration: 1,
      incognitoSessions: new Set(['deck_sub_a']),
      incognitoSubSessionMetadata: new Map([['deck_sub_a', { transportConfig: { uiLocale: 'ja' } }]]),
      sendToDaemonDirect: (p) => { framesA.push(JSON.parse(p)); return true; },
    });
    const hostB = createHost({
      serverId: 'srv-b',
      daemonGeneration: 1,
      incognitoSessions: new Set(['deck_sub_b']),
      incognitoSubSessionMetadata: new Map([['deck_sub_b', { transportConfig: { uiLocale: 'es' } }]]),
      sendToDaemonDirect: (p) => { framesB.push(JSON.parse(p)); return true; },
    });

    handleBrowserIncognitoTransportConfigUpdate(hostA.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'a',
      sessionName: 'deck_sub_a',
      pinned: true,
      pinOpId: 'same_client_op',
    }, { isShareActor: false });
    handleBrowserIncognitoTransportConfigUpdate(hostB.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'b',
      sessionName: 'deck_sub_b',
      pinned: true,
      pinOpId: 'same_client_op',
    }, { isShareActor: false });

    const relayA = framesA[0]?.pinOpId as string;
    const relayB = framesB[0]?.pinOpId as string;
    expect(relayA).not.toBe(relayB);
    expect(relayA).not.toBe('same_client_op');
    expect(relayB).not.toBe('same_client_op');

    // Negative ACK using raw client id or wrong host/session NEVER touches A or leaks B.
    handleDaemonSubSessionPinAck(hostA.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'b',
      sessionName: 'deck_sub_b',
      pinOpId: relayB,
      ok: false,
      error: 'wrong_host',
    });
    handleDaemonSubSessionPinAck(hostA.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'b',
      sessionName: 'deck_sub_b',
      pinOpId: relayA,
      ok: false,
      error: 'wrong_session',
    });
    handleDaemonSubSessionPinAck(hostA.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'a',
      sessionName: 'deck_sub_a',
      pinOpId: 'same_client_op',
      ok: false,
      error: 'raw_client_id',
    });
    expect(hostA.browserFrames).toHaveLength(0);
    expect(hostB.browserFrames).toHaveLength(0);

    // Real negative ACK on B reaches ONLY B with original clientOpId and B's own uiLocale.
    handleDaemonSubSessionPinAck(hostB.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'b',
      sessionName: 'deck_sub_b',
      pinOpId: relayB,
      ok: false,
      error: 'session_not_found',
    });
    expect(hostA.browserFrames).toHaveLength(0);
    expect(hostB.browserFrames).toEqual([{
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'b',
      sessionName: 'deck_sub_b',
      incognito: true,
      ok: false,
      applied: false,
      error: 'session_not_found',
      pinOpId: 'same_client_op',
    }]);

    // Disconnect on generation 1 clears A's pending entry and fails immediately without stale snapshot.
    expect(clearPendingIncognitoPinsForHost(hostA.host, 'daemon_disconnected', 1)).toBe(1);
    expect(hostA.browserFrames).toEqual([{
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'a',
      sessionName: 'deck_sub_a',
      incognito: true,
      ok: false,
      applied: false,
      error: 'daemon_disconnected',
      pinOpId: 'same_client_op',
    }]);

    // Stale generation ACK is ignored & discarded.
    hostA.host.daemonGeneration = 1;
    handleBrowserIncognitoTransportConfigUpdate(hostA.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'a',
      sessionName: 'deck_sub_a',
      pinned: true,
      pinOpId: 'gen_op',
    }, { isShareActor: false });
    const gen1Relay = framesA[1]?.pinOpId as string;
    hostA.host.daemonGeneration = 2;
    hostA.browserFrames.length = 0;
    handleDaemonSubSessionPinAck(hostA.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'a',
      sessionName: 'deck_sub_a',
      pinOpId: gen1Relay,
      ok: true,
      pinned: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
    });
    expect(hostA.browserFrames).toHaveLength(0);
    expect(hostA.host.incognitoSubSessionMetadata.get('deck_sub_a')?.transportConfig).toEqual({ uiLocale: 'ja' });

    // Applied state mismatch (requested false, daemon applied true) -> ok:false + pin_state_mismatch + syncs true state.
    handleBrowserIncognitoTransportConfigUpdate(hostA.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'a',
      sessionName: 'deck_sub_a',
      pinned: false,
      pinOpId: 'mismatch_op',
    }, { isShareActor: false });
    expect(framesA[2]?.pinExplicit).toBe(true);
    handleDaemonSubSessionPinAck(hostA.host, {
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'a',
      sessionName: 'deck_sub_a',
      pinOpId: framesA[2]?.pinOpId,
      ok: true,
      pinned: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
    });
    expect(hostA.host.incognitoSubSessionMetadata.get('deck_sub_a')?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });
    expect(hostA.browserFrames[0]).toEqual({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: 'a',
      sessionName: 'deck_sub_a',
      pinned: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
      incognito: true,
      applied: true,
      ok: false,
      error: 'pin_state_mismatch',
      pinOpId: 'mismatch_op',
    });

    // Ordinary incognito config update without boolean `pinned` does NOT emit `pinExplicit: true`.
    handleBrowserIncognitoTransportConfigUpdate(hostA.host, {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'a',
      sessionName: 'deck_sub_a',
      transportConfig: { uiLocale: 'de' },
    }, { isShareActor: false });
    expect(framesA[3]?.pinExplicit).toBeUndefined();
  });

  it('Round 5 P0: timeout/negative/stale ACK after retry success never reverts committed incognito pin or sibling uiLocale', () => {
    vi.useFakeTimers();
    try {
      const sent: Array<Record<string, unknown>> = [];
      const { host, browserFrames } = createHost({
        serverId: 'srv-retry',
        daemonGeneration: 1,
        incognitoSessions: new Set(['deck_sub_r1']),
        incognitoSubSessionMetadata: new Map([['deck_sub_r1', { transportConfig: { uiLocale: 'en' } }]]),
        sendToDaemonDirect: (p) => { sent.push(JSON.parse(p)); return true; },
      });

      // t=0: attempt 1 (pin=true) sent, ACK lost
      handleBrowserIncognitoTransportConfigUpdate(host, {
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinned: true,
        pinOpId: 'retry_op_1',
      }, { isShareActor: false });

      // t=5100ms: user retries (pin=true) and daemon confirms with newer uiLocale='ja'
      vi.advanceTimersByTime(5100);
      handleBrowserIncognitoTransportConfigUpdate(host, {
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinned: true,
        pinOpId: 'retry_op_2',
      }, { isShareActor: false });
      handleDaemonSubSessionPinAck(host, {
        type: SUBSESSION_PIN_WIRE_MSG.ACK,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinOpId: sent[1]?.pinOpId,
        ok: true,
        pinned: true,
        transportConfig: { uiLocale: 'ja', pinned: true },
      });
      expect(host.incognitoSubSessionMetadata.get('deck_sub_r1')?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });
      expect(browserFrames[0]).toEqual({
        type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinned: true,
        transportConfig: { uiLocale: 'ja', pinned: true },
        incognito: true,
        applied: true,
        ok: true,
        pinOpId: 'retry_op_2',
      });

      // t=15100ms: attempt 1 TTL expires -> emits unapplied failure ONLY (no stale prevConfig / pinned:false!)
      vi.advanceTimersByTime(10000);
      expect(host.incognitoSubSessionMetadata.get('deck_sub_r1')?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });
      expect(browserFrames[1]).toEqual({
        type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        incognito: true,
        ok: false,
        applied: false,
        error: 'pin_ack_timeout',
        pinOpId: 'retry_op_1',
      });

      // Also verify out-of-order late ok:true ACK from an older requestSeq cannot overwrite newer committed state!
      handleBrowserIncognitoTransportConfigUpdate(host, {
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinned: false,
        pinOpId: 'seq_old',
      }, { isShareActor: false });
      handleBrowserIncognitoTransportConfigUpdate(host, {
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinned: true,
        pinOpId: 'seq_new',
      }, { isShareActor: false });
      const beforeNew = browserFrames.length;
      handleDaemonSubSessionPinAck(host, {
        type: SUBSESSION_PIN_WIRE_MSG.ACK,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinOpId: sent[3]?.pinOpId,
        ok: true,
        pinned: true,
        transportConfig: { uiLocale: 'ko', pinned: true },
      });
      handleDaemonSubSessionPinAck(host, {
        type: SUBSESSION_PIN_WIRE_MSG.ACK,
        id: 'r1',
        sessionName: 'deck_sub_r1',
        pinOpId: sent[2]?.pinOpId,
        ok: true,
        pinned: false,
        transportConfig: { uiLocale: 'en' },
      });
      expect(browserFrames).toHaveLength(beforeNew + 1);
      expect(host.incognitoSubSessionMetadata.get('deck_sub_r1')?.transportConfig).toEqual({ uiLocale: 'ko', pinned: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
