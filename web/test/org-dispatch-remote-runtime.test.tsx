/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/preact';
import { MSG_DAEMON_OFFLINE, MSG_DAEMON_ONLINE } from '@shared/ack-protocol.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { SUBSESSION_CREATED_BATCH_MSG } from '@shared/scale-limits.js';
import type { OrgDispatchRecord } from '@shared/org-dispatches.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import type { ServerMessage } from '../src/ws-client.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'opcHub.dispatchStrip.extraCount') return `+${params?.count}`;
      return key;
    },
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

const mockUnits: OrgUnitRecord[] = [
  {
    id: 'ou_hq',
    userId: 'u1',
    parentId: null,
    kind: 'group',
    name: 'Chairman Office',
    description: null,
    headServerId: 'srv-A',
    headSessionKey: 'deck_hq_brain',
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'ou_ops_b',
    userId: 'u1',
    parentId: 'ou_hq',
    kind: 'department',
    name: 'Remote Ops B',
    description: null,
    headServerId: 'srv-B',
    headSessionKey: 'deck_ops_brain',
    sortOrder: 1,
    createdAt: 1,
    updatedAt: 1,
  },
];

let mockDispatches: OrgDispatchRecord[] = [];
vi.mock('../src/stores/org-units-store.js', () => ({
  useOrgUnitsSnapshot: () => ({ units: mockUnits, loading: false, loaded: true, error: null }),
}));
vi.mock('../src/stores/org-dispatches-store.js', () => ({
  useOrgDispatches: () => ({ dispatches: mockDispatches, loading: false, loaded: true, error: null }),
}));

import { OrgDispatchChatStrip } from '../src/components/opc/OrgDispatchChatStrip.js';
import { __resetOpcHubStoreForTests, registerOpcAppBridge } from '../src/stores/opc-hub-store.js';
import { __resetOpcRemoteRuntimeWatcherForTests } from '../src/stores/opc-remote-runtime-watcher.js';
import {
  __resetOpcSessionRuntimeStoreForTests,
  applyOpcRemoteServerMessage,
  beginOpcRemoteMainSnapshot,
  beginOpcRemoteSubSnapshot,
  commitOpcRemoteMainSessionSnapshot,
  commitOpcRemoteSubSessionSnapshot,
  publishOpcSessionRuntimes,
  resolveOpcSessionLiveRuntime,
} from '../src/stores/opc-session-runtime-store.js';

function createFakeWs() {
  const handlers = new Set<(msg: ServerMessage) => void>();
  const requestSessionList = vi.fn();
  const release = vi.fn();
  return {
    ws: {
      connected: true,
      onMessage(handler: (msg: ServerMessage) => void) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      requestSessionList,
    },
    release,
    requestSessionList,
    emit(msg: ServerMessage) {
      for (const h of [...handlers]) h(msg);
    },
    listenerCount: () => handlers.size,
  };
}

function makeDispatch(overrides: Partial<OrgDispatchRecord> = {}): OrgDispatchRecord {
  return {
    id: 'row-r1',
    userId: 'u1',
    dispatchId: 'disp-r1',
    fromUnitId: 'ou_hq',
    targetUnitId: 'ou_ops_b',
    targetUnitName: 'Remote Ops B',
    fromServerId: 'srv-A',
    fromSessionKey: 'deck_hq_brain',
    targetServerId: 'srv-B',
    targetSessionKey: 'deck_ops_brain',
    title: 'Check remote cluster',
    summary: 'Inspect logs on B',
    resultSummary: null,
    taskId: null,
    status: 'dispatched',
    deliveredAt: 2000,
    completedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('Cross-server OPC dispatch live runtime tracking', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOpcRemoteRuntimeWatcherForTests();
    __resetOpcHubStoreForTests();
    __resetOpcSessionRuntimeStoreForTests();
    mockDispatches = [];
  });

  afterEach(() => {
    cleanup();
    __resetOpcRemoteRuntimeWatcherForTests();
    __resetOpcHubStoreForTests();
    __resetOpcSessionRuntimeStoreForTests();
  });

  it('tracks remote server B cold start, live stop, offline, reconnect with empty list, and stale HTTP response rejection while staying on A', async () => {
    const fakeWsB = createFakeWs();
    let resolveLateFetch!: (rows: Array<{ name: string; state: string }>) => void;
    const lateFetchPromise = new Promise<Array<{ name: string; state: string }>>((resolve) => {
      resolveLateFetch = resolve;
    });
    const fetchSpy = vi.fn()
      // 1st fetch (cold start on B): running
      .mockResolvedValueOnce([{ name: 'deck_ops_brain', state: 'running' }])
      // 2nd fetch (triggered after reconnect): stays pending to test late stale response vs reconnect
      .mockImplementationOnce(() => lateFetchPromise)
      // 3rd fetch (after fresh reconnect): empty list
      .mockResolvedValueOnce([]);

    registerOpcAppBridge({
      getSessionLiveRuntime: (sid, name) => resolveOpcSessionLiveRuntime(sid, name),
      acquireServerWs: async (sid) => (sid === 'srv-B' ? { ws: fakeWsB.ws, release: fakeWsB.release } : { ws: null, release: () => {} }),
      fetchRemoteServerSessions: fetchSpy,
    });

    // Always stay on server A; B is online and never visited.
    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'online' },
      ],
      sessions: [{ name: 'deck_ops_brain', state: 'stopped' }],
      subSessions: [],
    });

    // Immutable dispatch array reference throughout the entire test.
    const stableDispatches = [makeDispatch()];
    mockDispatches = stableDispatches;

    const view = render(<OrgDispatchChatStrip serverId="srv-A" sessionName="deck_hq_brain" />);

    // Cold-start remote fetch updates B to in_progress while A's same-name session is stopped.
    await waitFor(() => {
      expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');
    });
    expect(resolveOpcSessionLiveRuntime('srv-A', 'deck_ops_brain')).toEqual({ sessionOnline: false, sessionBusy: false });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({ sessionOnline: true, sessionBusy: true });

    // Live WS stop event on B flips badge back to pending_verify while staying on A.
    act(() => {
      fakeWsB.emit({ type: 'session.event', event: 'stopped', session: 'deck_ops_brain', state: 'stopped' } as ServerMessage);
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // Live WS session_list restarts it on B.
    act(() => {
      fakeWsB.emit({
        type: 'session_list',
        sessions: [{ name: 'deck_ops_brain', project: 'ops', role: 'brain', agentType: 'shell', state: 'running' }],
      } as ServerMessage);
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');

    // B goes offline -> clears stale running state immediately and bumps epoch.
    act(() => {
      publishOpcSessionRuntimes({
        activeServerId: 'srv-A',
        servers: [
          { id: 'srv-A', status: 'online' },
          { id: 'srv-B', status: 'offline' },
        ],
        sessions: [{ name: 'deck_ops_brain', state: 'stopped' }],
        subSessions: [],
      });
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // B reconnects online -> MUST NOT restore pre-offline in_progress before fresh list arrives!
    act(() => {
      publishOpcSessionRuntimes({
        activeServerId: 'srv-A',
        servers: [
          { id: 'srv-A', status: 'online' },
          { id: 'srv-B', status: 'online' },
        ],
        sessions: [{ name: 'deck_ops_brain', state: 'stopped' }],
        subSessions: [],
      });
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // Now B emits daemon.offline then daemon.online before the 2nd fetch resolves ->
    // the late 2nd fetch claiming 'running' MUST be rejected by epoch guard!
    act(() => {
      fakeWsB.emit({ type: MSG_DAEMON_OFFLINE, serverId: 'srv-B' } as unknown as ServerMessage);
      fakeWsB.emit({ type: MSG_DAEMON_ONLINE, serverId: 'srv-B' } as unknown as ServerMessage);
    });
    await act(async () => {
      resolveLateFetch([{ name: 'deck_ops_brain', state: 'running' }]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({
      sessionOnline: false,
      sessionBusy: false,
      targetUnstarted: true,
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // Unmount releases WS listener and handle cleanly.
    view.unmount();
    expect(fakeWsB.listenerCount()).toBe(0);
    expect(fakeWsB.release).toHaveBeenCalledTimes(1);
  });

  it('never restores stale in_progress after A->B->A switch, B offline, and B reconnect without a fresh B list', () => {
    // 1. User visits B where deck_ops_brain is running.
    publishOpcSessionRuntimes({
      activeServerId: 'srv-B',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'online' },
      ],
      sessions: [{ name: 'deck_ops_brain', state: 'running' }],
      subSessions: [],
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({ sessionOnline: true, sessionBusy: true });

    // 2. User returns to A; B stays known online.
    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'online' },
      ],
      sessions: [],
      subSessions: [],
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({ sessionOnline: true, sessionBusy: true });

    // 3. B goes offline -> clears B immediately.
    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'offline' },
      ],
      sessions: [],
      subSessions: [],
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({ sessionOnline: false, sessionBusy: false });

    // 4. B comes back online without any fresh B list -> MUST stay pending/unknown, NEVER in_progress!
    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'online' },
      ],
      sessions: [],
      subSessions: [],
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({ sessionOnline: false, sessionBusy: false });
  });

  it('tracks remote sub-sessions by (serverId, sessionName) and handles subsession.sync without explicit sessionName', async () => {
    const fakeWsB = createFakeWs();
    registerOpcAppBridge({
      getSessionLiveRuntime: (sid, name) => resolveOpcSessionLiveRuntime(sid, name),
      acquireServerWs: async () => ({ ws: fakeWsB.ws, release: fakeWsB.release }),
      fetchRemoteServerSessions: async () => [],
    });

    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'online' },
      ],
      sessions: [],
      subSessions: [{ serverId: 'srv-A', sessionName: 'deck_sub_same', state: 'stopped' }],
    });
    mockDispatches = [makeDispatch({ targetSessionKey: 'deck_sub_same' })];

    const view = render(<OrgDispatchChatStrip serverId="srv-A" sessionName="deck_hq_brain" />);
    await waitFor(() => {
      expect(fakeWsB.listenerCount()).toBe(1);
    });

    // Remote B starts same-name sub-session -> B becomes in_progress, A remains stopped.
    act(() => {
      fakeWsB.emit({
        type: 'subsession.created',
        id: 'same',
        sessionName: 'deck_sub_same',
        sessionType: 'codex',
        state: 'running',
      } as ServerMessage);
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');
    expect(resolveOpcSessionLiveRuntime('srv-A', 'deck_sub_same')).toEqual({ sessionOnline: false, sessionBusy: false });

    // subsession.sync omits sessionName -> resolved via remembered id map (and deck_sub_<id> fallback).
    act(() => {
      fakeWsB.emit({
        type: 'subsession.sync',
        id: 'same',
        state: 'stopped',
      } as ServerMessage);
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');
  });

  it('re-reconciles on remount after last observer unmounts, on grace-period daemon.disconnected/reconnected, and hydrates pre-running remote sub-sessions', async () => {
    const fakeWsB = createFakeWs();
    let mainRows: Array<{ name: string; state: string }> = [{ name: 'deck_ops_brain', state: 'running' }];
    let subRows: Array<{ sessionName: string; state?: string | null }> = [{ sessionName: 'deck_sub_pre', state: 'running' }];
    const fetchMainSpy = vi.fn(async () => mainRows);
    const fetchSubSpy = vi.fn(async () => subRows);

    registerOpcAppBridge({
      getActiveServerId: () => 'srv-A',
      getSessionLiveRuntime: (sid, name) => resolveOpcSessionLiveRuntime(sid, name),
      acquireServerWs: async () => ({ ws: fakeWsB.ws, release: fakeWsB.release }),
      fetchRemoteServerSessions: fetchMainSpy,
      fetchRemoteServerSubSessions: fetchSubSpy,
    });

    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'online' },
      ],
      sessions: [],
      subSessions: [],
    });

    // (1) Unmount last observer, B stops while unwatched, remount MUST re-reconcile and NOT keep stale in_progress.
    mockDispatches = [makeDispatch()];
    const first = render(<OrgDispatchChatStrip serverId="srv-A" sessionName="deck_hq_brain" />);
    await waitFor(() => {
      expect(first.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');
      expect(fakeWsB.requestSessionList).toHaveBeenCalled();
    });
    const mainCallsBeforeUnmount = fetchMainSpy.mock.calls.length;
    const wsCallsBeforeUnmount = fakeWsB.requestSessionList.mock.calls.length;
    first.unmount();

    // B stops while nobody is observing.
    mainRows = [];
    const second = render(<OrgDispatchChatStrip serverId="srv-A" sessionName="deck_hq_brain" />);
    await waitFor(() => {
      expect(fetchMainSpy.mock.calls.length).toBeGreaterThan(mainCallsBeforeUnmount);
      expect(fakeWsB.requestSessionList.mock.calls.length).toBeGreaterThan(wsCallsBeforeUnmount);
    });
    expect(second.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // (2) Grace-period disconnect + reconnect (even when online flips back or stays true) MUST invalidate and re-fetch.
    mainRows = [{ name: 'deck_ops_brain', state: 'running' }];
    act(() => {
      fakeWsB.emit({ type: 'session_list', sessions: [{ name: 'deck_ops_brain', project: 'ops', role: 'brain', agentType: 'shell', state: 'running' }] } as ServerMessage);
    });
    expect(second.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');

    const mainCallsBeforeReconnect = fetchMainSpy.mock.calls.length;
    const wsCallsBeforeReconnect = fakeWsB.requestSessionList.mock.calls.length;
    mainRows = [];
    act(() => {
      fakeWsB.emit({ type: DAEMON_MSG.DISCONNECTED, serverId: 'srv-B' } as unknown as ServerMessage);
    });
    expect(second.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    act(() => {
      fakeWsB.emit({ type: DAEMON_MSG.RECONNECTED, serverId: 'srv-B' } as unknown as ServerMessage);
    });
    await waitFor(() => {
      expect(fetchMainSpy.mock.calls.length).toBeGreaterThan(mainCallsBeforeReconnect);
      expect(fakeWsB.requestSessionList.mock.calls.length).toBeGreaterThan(wsCallsBeforeReconnect);
    });
    expect(second.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // Reconnect arriving directly while online===true (no prior disconnected frame) MUST also invalidate and re-fetch.
    act(() => {
      fakeWsB.emit({ type: 'session_list', sessions: [{ name: 'deck_ops_brain', project: 'ops', role: 'brain', agentType: 'shell', state: 'running' }] } as ServerMessage);
    });
    expect(second.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');
    const callsBeforeDirectReconnect = fetchMainSpy.mock.calls.length;
    act(() => {
      fakeWsB.emit({ type: DAEMON_MSG.RECONNECTED, serverId: 'srv-B' } as unknown as ServerMessage);
    });
    await waitFor(() => {
      expect(fetchMainSpy.mock.calls.length).toBeGreaterThan(callsBeforeDirectReconnect);
    });
    expect(second.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');
    second.unmount();

    // (3) Pre-running remote sub-session with NO new created/sync WS event MUST hydrate from sub-session snapshot.
    mockDispatches = [makeDispatch({ targetSessionKey: 'deck_sub_pre' })];
    const subView = render(<OrgDispatchChatStrip serverId="srv-A" sessionName="deck_hq_brain" />);
    await waitFor(() => {
      expect(subView.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_pre')).toEqual({ sessionOnline: true, sessionBusy: true });
    // Older server omitting state on sub-sessions leaves sub-list unknown instead of claiming targetUnstarted.
    subRows = [{ sessionName: 'deck_sub_other', state: null }];
    act(() => {
      fakeWsB.emit({ type: DAEMON_MSG.RECONNECTED, serverId: 'srv-B' } as unknown as ServerMessage);
    });
    await waitFor(() => {
      expect(fetchSubSpy.mock.calls.length).toBeGreaterThan(1);
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_missing')).toEqual({ sessionOnline: false, sessionBusy: false });
    subView.unmount();
  });

  it('merges same-epoch WS sub-session and main-session overlays (other create/batch, target delete on cold cache, target sync) onto in-flight HTTP snapshots while dropping cross-epoch responses', () => {
    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [
        { id: 'srv-A', status: 'online' },
        { id: 'srv-B', status: 'online' },
      ],
      sessions: [],
      subSessions: [],
    });

    // (1) Unrelated subsession.created / batch during in-flight fetch must NOT drop target's running state,
    // and newer WS state for the other sub-session must win over the older HTTP row.
    const t1 = beginOpcRemoteSubSnapshot('srv-B');
    applyOpcRemoteServerMessage('srv-B', {
      type: SUBSESSION_CREATED_BATCH_MSG,
      items: [
        { type: 'subsession.created', id: 'other', sessionName: 'deck_sub_other', sessionType: 'shell', state: 'idle' },
      ],
    } as ServerMessage);
    commitOpcRemoteSubSessionSnapshot(t1, [
      { sessionName: 'deck_sub_target', state: 'running' },
      { sessionName: 'deck_sub_other', state: 'stopped' },
    ]);
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_target')).toEqual({ sessionOnline: true, sessionBusy: true });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_other')).toEqual({ sessionOnline: true, sessionBusy: false });

    // (2) Cold-cache subsession.removed before HTTP resolves must NOT let the stale HTTP snapshot resurrect the target,
    // while preserving unaffected sub-sessions from the same snapshot.
    __resetOpcSessionRuntimeStoreForTests();
    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [{ id: 'srv-A', status: 'online' }, { id: 'srv-B', status: 'online' }],
      sessions: [],
      subSessions: [],
    });
    const t2 = beginOpcRemoteSubSnapshot('srv-B');
    applyOpcRemoteServerMessage('srv-B', {
      type: 'subsession.removed',
      id: 'target',
      sessionName: 'deck_sub_target',
    } as ServerMessage);
    commitOpcRemoteSubSessionSnapshot(t2, [
      { sessionName: 'deck_sub_target', state: 'running' },
      { sessionName: 'deck_sub_keep', state: 'running' },
    ]);
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_target')).toEqual({
      sessionOnline: false,
      sessionBusy: false,
      targetUnstarted: true,
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_keep')).toEqual({ sessionOnline: true, sessionBusy: true });

    // (3) Target subsession.sync (omitting sessionName) during in-flight fetch overrides the older HTTP state.
    const t3 = beginOpcRemoteSubSnapshot('srv-B');
    applyOpcRemoteServerMessage('srv-B', {
      type: 'subsession.sync',
      id: 'target',
      state: 'stopped',
    } as ServerMessage);
    commitOpcRemoteSubSessionSnapshot(t3, [
      { sessionName: 'deck_sub_target', state: 'running' },
    ]);
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_target')).toEqual({ sessionOnline: false, sessionBusy: false });

    // (4) Cold-cache main-session stopped event during in-flight HTTP snapshot prevents resurrection.
    const tm = beginOpcRemoteMainSnapshot('srv-B');
    applyOpcRemoteServerMessage('srv-B', {
      type: 'session.event',
      event: 'stopped',
      session: 'deck_ops_brain',
      state: 'stopped',
    } as ServerMessage);
    commitOpcRemoteMainSessionSnapshot(tm, [
      { name: 'deck_ops_brain', state: 'running' },
      { name: 'deck_keep_brain', state: 'running' },
    ]);
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({
      sessionOnline: false,
      sessionBusy: false,
      targetUnstarted: true,
    });
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_keep_brain')).toEqual({ sessionOnline: true, sessionBusy: true });

    // (5) Cross-epoch in-flight HTTP snapshot MUST still be dropped after disconnect/reconnect.
    const staleToken = beginOpcRemoteSubSnapshot('srv-B');
    applyOpcRemoteServerMessage('srv-B', { type: DAEMON_MSG.DISCONNECTED, serverId: 'srv-B' } as unknown as ServerMessage);
    applyOpcRemoteServerMessage('srv-B', { type: DAEMON_MSG.RECONNECTED, serverId: 'srv-B' } as unknown as ServerMessage);
    expect(commitOpcRemoteSubSessionSnapshot(staleToken, [
      { sessionName: 'deck_sub_target', state: 'running' },
    ])).toBe(false);
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_sub_target')).toEqual({ sessionOnline: false, sessionBusy: false });
  });

  it('prevents older overlapping HTTP snapshots from rolling back newer snapshots (reverse add/remove, in-order, and later failure fallback)', async () => {
    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const runScenario = async (opts: {
      req1: Array<{ sessionName: string; state?: string | null }>;
      req2: Array<{ sessionName: string; state?: string | null }>;
      order: 'reverse' | 'in-order' | 'req2-fails';
      expectedFinal: 'in_progress' | 'pending_verify';
    }) => {
      __resetOpcRemoteRuntimeWatcherForTests();
      __resetOpcHubStoreForTests();
      __resetOpcSessionRuntimeStoreForTests();

      const fakeWsB = createFakeWs();
      const d1 = createDeferred<Array<{ sessionName: string; state?: string | null }>>();
      const d2 = createDeferred<Array<{ sessionName: string; state?: string | null }>>();
      const fetchSubSpy = vi.fn()
        .mockReturnValueOnce(d1.promise)
        .mockReturnValueOnce(d2.promise);

      registerOpcAppBridge({
        getActiveServerId: () => 'srv-A',
        getSessionLiveRuntime: (sid, name) => resolveOpcSessionLiveRuntime(sid, name),
        acquireServerWs: async () => ({ ws: fakeWsB.ws, release: fakeWsB.release }),
        fetchRemoteServerSessions: async () => [],
        fetchRemoteServerSubSessions: fetchSubSpy,
      });

      publishOpcSessionRuntimes({
        activeServerId: 'srv-A',
        servers: [{ id: 'srv-A', status: 'online' }, { id: 'srv-B', status: 'online' }],
        sessions: [],
        subSessions: [],
      });
      mockDispatches = [makeDispatch({ targetSessionKey: 'deck_sub_race' })];

      const view = render(<OrgDispatchChatStrip serverId="srv-A" sessionName="deck_hq_brain" />);
      await waitFor(() => {
        expect(fetchSubSpy).toHaveBeenCalledTimes(2);
      });

      if (opts.order === 'reverse') {
        await act(async () => {
          d2.resolve(opts.req2);
          await Promise.resolve();
        });
        await act(async () => {
          d1.resolve(opts.req1);
          await Promise.resolve();
        });
      } else if (opts.order === 'in-order') {
        await act(async () => {
          d1.resolve(opts.req1);
          await Promise.resolve();
        });
        await act(async () => {
          d2.resolve(opts.req2);
          await Promise.resolve();
        });
      } else {
        await act(async () => {
          d1.resolve(opts.req1);
          await Promise.resolve();
        });
        await act(async () => {
          d2.reject(new Error('network blip'));
          await Promise.resolve();
        });
      }

      expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain(`opcHub.dispatchStatus.${opts.expectedFinal}`);
      view.unmount();
    };

    // Reverse order — target added before WS listener attached (req2 has it, older req1 is empty).
    await runScenario({
      req1: [],
      req2: [{ sessionName: 'deck_sub_race', state: 'running' }],
      order: 'reverse',
      expectedFinal: 'in_progress',
    });

    // Reverse order — target removed before WS listener attached (req2 is empty, older req1 has it running).
    await runScenario({
      req1: [{ sessionName: 'deck_sub_race', state: 'running' }],
      req2: [],
      order: 'reverse',
      expectedFinal: 'pending_verify',
    });

    // In-order — req1 lands first, req2 supersedes it.
    await runScenario({
      req1: [{ sessionName: 'deck_sub_race', state: 'running' }],
      req2: [],
      order: 'in-order',
      expectedFinal: 'pending_verify',
    });

    // Later request fails — usable result from req1 is preserved.
    await runScenario({
      req1: [{ sessionName: 'deck_sub_race', state: 'running' }],
      req2: [],
      order: 'req2-fails',
      expectedFinal: 'in_progress',
    });

    // Same ordering invariant applies to main-session snapshots.
    __resetOpcSessionRuntimeStoreForTests();
    publishOpcSessionRuntimes({
      activeServerId: 'srv-A',
      servers: [{ id: 'srv-A', status: 'online' }, { id: 'srv-B', status: 'online' }],
      sessions: [],
      subSessions: [],
    });
    const m1 = beginOpcRemoteMainSnapshot('srv-B');
    const m2 = beginOpcRemoteMainSnapshot('srv-B');
    commitOpcRemoteMainSessionSnapshot(m2, []);
    expect(commitOpcRemoteMainSessionSnapshot(m1, [{ name: 'deck_ops_brain', state: 'running' }])).toBe(false);
    expect(resolveOpcSessionLiveRuntime('srv-B', 'deck_ops_brain')).toEqual({
      sessionOnline: false,
      sessionBusy: false,
      targetUnstarted: true,
    });
  });
});
