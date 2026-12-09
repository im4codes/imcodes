/**
 * @vitest-environment jsdom
 */
import { useEffect, useRef } from 'preact/hooks';
import { render, cleanup, waitFor, act } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { useSubSessions } from '../src/hooks/useSubSessions.js';

const listSubSessions = vi.fn();
const createSubSessionMock = vi.fn();

vi.mock('../src/api.js', () => ({
  listSubSessions: (...args: any[]) => listSubSessions(...args),
  createSubSession: (...args: any[]) => createSubSessionMock(...args),
  patchSubSession: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('useSubSessions rebuild gating', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('does not rebuild stale sub-sessions before a fresh reconnect load completes', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const stale = [{ id: 'old1', type: 'shell', shellBin: null, cwd: null, label: null, parentSession: 'deck_reconntest8e1ile_w10', createdAt: Date.now(), updatedAt: Date.now() }];
    listSubSessions.mockResolvedValueOnce(stale);

    function Harness(props: { connected: boolean }) {
      useSubSessions('srv1', ws, props.connected, null);
      return null;
    }

    const view = render(<Harness connected={true} />);
    await waitFor(() => expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1));

    view.rerender(<Harness connected={false} />);

    const fresh = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(fresh.promise);
    view.rerender(<Harness connected={true} />);

    await new Promise((r) => setTimeout(r, 0));
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);

    fresh.resolve([]);
    await waitFor(() => expect(listSubSessions).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);
  });

  it('preserves transport runtime metadata in rebuild payloads', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    listSubSessions.mockResolvedValueOnce([{
      id: 'q1',
      serverId: 'srv1',
      type: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'qwen-session-1',
      shellBin: null,
      cwd: '/tmp/project',
      label: 'qwen worker',
      parentSession: 'deck_proj_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }]);

    function Harness() {
      useSubSessions('srv1', ws, true, 'deck_proj_brain');
      return null;
    }

    render(<Harness />);

    await waitFor(() => expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1));
    expect(ws.subSessionRebuildAll).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'q1',
        type: 'qwen',
        runtimeType: 'transport',
        providerId: 'qwen',
        providerSessionId: 'qwen-session-1',
      }),
    ]);
  });

  it('infers copilot-sdk as transport when persisted runtimeType is missing', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    listSubSessions.mockResolvedValueOnce([{
      id: 'cp1',
      serverId: 'srv1',
      type: 'copilot-sdk',
      runtimeType: null,
      providerId: null,
      providerSessionId: null,
      shellBin: null,
      cwd: '/tmp/project',
      label: 'copilot worker',
      parentSession: 'deck_proj_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }]);

    function Harness() {
      useSubSessions('srv1', ws, true, 'deck_proj_brain');
      return null;
    }

    render(<Harness />);

    await waitFor(() => expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1));
    expect(ws.subSessionRebuildAll).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'cp1',
        type: 'copilot-sdk',
        runtimeType: 'transport',
      }),
    ]);
  });

  // Regression: a half-open socket healed by a ping/pong probe arrives as a
  // `connected`/`probe_recovered` event WITHOUT the `connected` boolean ever
  // flipping. Sub-session reload + rebuild (→ subsession.sync carrying fresh
  // runtime state) must still re-fire, otherwise a sub-session that went idle
  // while the frontend was away stays stuck on `running` (perpetual card pulse).
  it('does not refetch sub-sessions on probe recovery when the socket stays open', async () => {
    const handlers: Array<(msg: any) => void> = [];
    const ws = {
      subSessionRebuildAll: vi.fn(),
      onMessage: vi.fn((cb: (msg: any) => void) => { handlers.push(cb); return () => {}; }),
    } as any;
    const fire = (msg: any) => { for (const h of [...handlers]) h(msg); };
    const sub = { id: 's1', type: 'shell', shellBin: null, cwd: null, label: null, parentSession: 'deck_probetest_w1', createdAt: Date.now(), updatedAt: Date.now() };
    listSubSessions.mockResolvedValue([sub]); // same membership on every load

    function Harness() {
      // `connected` stays true the whole test — a probe recovery never flips it.
      useSubSessions('srv1', ws, true, null);
      return null;
    }
    render(<Harness />);

    await waitFor(() => expect(listSubSessions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1));

    await act(async () => {
      fire({ type: 'session.event', event: 'connected', session: '', state: 'connected', reason: 'probe_recovered' });
    });

    // Probe recovery is not a reconnect. The existing list remains valid and
    // must not trigger a control-plane request storm.
    await new Promise((r) => setTimeout(r, 10));
    expect(listSubSessions).toHaveBeenCalledTimes(1);
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);

    // A burst of duplicate probe-recovery notices must not turn one socket
    // recovery into an API storm while the sub-session windows are streaming.
    await act(async () => {
      fire({ type: 'session.event', event: 'connected', session: '', state: 'connected', reason: 'probe_recovered' });
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(listSubSessions).toHaveBeenCalledTimes(1);
  });

  // The trigger is precise: only `probe_recovered` (where the boolean can't flip)
  // re-syncs. A `probe_start` (`probing`) event must NOT reload, or every flaky
  // probe cycle would hammer the API.
  it('does not resync on a probe-start event', async () => {
    const handlers: Array<(msg: any) => void> = [];
    const ws = {
      subSessionRebuildAll: vi.fn(),
      onMessage: vi.fn((cb: (msg: any) => void) => { handlers.push(cb); return () => {}; }),
    } as any;
    const fire = (msg: any) => { for (const h of [...handlers]) h(msg); };
    listSubSessions.mockResolvedValue([{ id: 's1', type: 'shell', shellBin: null, cwd: null, label: null, parentSession: 'deck_probetest_w1', createdAt: Date.now(), updatedAt: Date.now() }]);

    function Harness() {
      useSubSessions('srv1', ws, true, null);
      return null;
    }
    render(<Harness />);
    await waitFor(() => expect(listSubSessions).toHaveBeenCalledTimes(1));

    await act(async () => {
      fire({ type: 'session.event', event: 'probing', session: '', state: 'probing', reason: 'probe_start' });
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(listSubSessions).toHaveBeenCalledTimes(1);
  });

  it('clears loadedServerId across server switches and hides visibleSubSessions while activeSession is null', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    listSubSessions.mockResolvedValueOnce([
      {
        id: 's1',
        serverId: 'srv1',
        type: 'shell',
        shellBin: null,
        cwd: null,
        label: 'S1',
        parentSession: 'deck_srv1_brain',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: 'orphan',
        serverId: 'srv1',
        type: 'shell',
        shellBin: null,
        cwd: null,
        label: 'Orphan',
        parentSession: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);

    let state!: ReturnType<typeof useSubSessions>;
    function Harness(props: { serverId: string; activeSession: string | null }) {
      state = useSubSessions(props.serverId, ws, true, props.activeSession);
      return null;
    }

    const view = render(<Harness serverId="srv1" activeSession={null} />);
    await waitFor(() => expect(state.loadedServerId).toBe('srv1'));
    expect(state.subSessions).toHaveLength(2);
    expect(state.visibleSubSessions).toEqual([]);

    view.rerender(<Harness serverId="srv1" activeSession="deck_srv1_brain" />);
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['s1', 'orphan']);

    const srv2Pending = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(srv2Pending.promise);
    view.rerender(<Harness serverId="srv2" activeSession={null} />);
    expect(state.loadedServerId).toBeNull();
    expect(state.visibleSubSessions).toEqual([]);

    srv2Pending.resolve([
      {
        id: 's2-other',
        serverId: 'srv2',
        type: 'shell',
        shellBin: null,
        cwd: null,
        label: 'S2 Other',
        parentSession: 'deck_srv2_other',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);
    await waitFor(() => expect(state.loadedServerId).toBe('srv2'));
    expect(state.visibleSubSessions).toEqual([]);

    view.rerender(<Harness serverId="srv2" activeSession="deck_srv2_brain" />);
    expect(state.visibleSubSessions).toEqual([]);
  });

  it('immediately restores cached sub-sessions and loadedServerId when switching back to a previously visited server without leaking to unvisited servers or dropping incognito', async () => {
    const handlers: Array<(msg: any) => void> = [];
    const ws = {
      subSessionRebuildAll: vi.fn(),
      onMessage: vi.fn((cb: (msg: any) => void) => { handlers.push(cb); return () => {}; }),
    } as any;
    const fire = (msg: any) => { for (const h of [...handlers]) h(msg); };
    const srv1Sub = {
      id: 's1',
      serverId: 'srv1',
      type: 'shell',
      shellBin: null,
      cwd: null,
      label: 'S1',
      parentSession: 'deck_srv1_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const srv2Sub = {
      id: 's2',
      serverId: 'srv2',
      type: 'shell',
      shellBin: null,
      cwd: null,
      label: 'S2',
      parentSession: 'deck_srv2_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    listSubSessions.mockResolvedValueOnce([srv1Sub]);

    let state!: ReturnType<typeof useSubSessions>;
    function Harness(props: { serverId: string; activeSession: string | null }) {
      state = useSubSessions(props.serverId, ws, true, props.activeSession);
      return null;
    }

    const view = render(<Harness serverId="srv1" activeSession="deck_srv1_brain" />);
    await waitFor(() => expect(state.loadedServerId).toBe('srv1'));
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['s1']);

    // Add an incognito sub-session on srv1 before switching away.
    await act(async () => {
      fire({
        type: 'subsession.created',
        id: 'inc1',
        sessionName: 'deck_sub_inc1',
        sessionType: 'claude-code',
        parentSession: 'deck_srv1_brain',
        incognito: true,
      });
    });
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['s1', 'inc1']);

    // Switching to an unvisited server (srv2) must still leave loadedServerId null until first load.
    const srv2Pending = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(srv2Pending.promise);
    view.rerender(<Harness serverId="srv2" activeSession="deck_srv2_brain" />);
    expect(state.loadedServerId).toBeNull();
    expect(state.visibleSubSessions).toEqual([]);

    srv2Pending.resolve([srv2Sub]);
    await waitFor(() => expect(state.loadedServerId).toBe('srv2'));
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['s2']);

    // Switching back to srv1 must seed cached s1 + preserved inc1 immediately with loadedServerId === 'srv1'
    // while listSubSessions('srv1') refreshes in the background.
    const srv1Refresh = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(srv1Refresh.promise);
    view.rerender(<Harness serverId="srv1" activeSession="deck_srv1_brain" />);
    expect(state.loadedServerId).toBe('srv1');
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['s1', 'inc1']);

    srv1Refresh.resolve([srv1Sub]);
    await waitFor(() => expect(listSubSessions).toHaveBeenCalledTimes(3));
    expect(state.loadedServerId).toBe('srv1');
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['s1', 'inc1']);
  });

  it('preserves hydrated shared sub-sessions when switching from an owned server or cold-starting, includes nested descendants, and isolates cachedByServerRef', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const ownedSrv1Sub = {
      id: 'own-1',
      serverId: 'srv1',
      type: 'shell',
      shellBin: null,
      cwd: null,
      label: 'Owned 1',
      parentSession: 'deck_srv1_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    listSubSessions.mockResolvedValue([ownedSrv1Sub]);

    let state!: ReturnType<typeof useSubSessions>;
    function Harness(props: { serverId: string | null; activeSession: string | null; disableHttpLoad: boolean }) {
      state = useSubSessions(props.serverId, ws, true, props.activeSession, props.disableHttpLoad);
      return null;
    }

    // 1. Owned server A -> Shared server B (direct + nested sub-session hydrated in same render batch)
    const view = render(<Harness serverId="srv1" activeSession="deck_srv1_brain" disableHttpLoad={false} />);
    await waitFor(() => expect(state.loadedServerId).toBe('srv1'));
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['own-1']);
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);

    const sharedBatch1 = [
      { subSessionId: 'sh-1', title: 'Worker 1', type: 'codex-sdk', parentSessionName: 'deck_shared_main', state: 'running' },
      { subSessionId: 'sh-nested', title: 'Nested 1', type: 'shell', parentSessionName: 'deck_sub_sh-1', state: 'idle' },
      { subSessionId: 'sh-other', title: 'Other Main Child', type: 'shell', parentSessionName: 'deck_other_main', state: 'idle' },
    ];
    act(() => {
      state.hydrateShared('srv-shared', sharedBatch1);
      view.rerender(<Harness serverId="srv-shared" activeSession="deck_shared_main" disableHttpLoad={true} />);
    });

    expect(state.loadedServerId).toBe('srv-shared');
    expect(state.subSessions.map((s) => s.id)).toEqual(['sh-1', 'sh-nested', 'sh-other']);
    expect(state.subSessions.find((s) => s.id === 'sh-1')?.state).toBe('running');
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['sh-1', 'sh-nested']);
    // Shared mode must never call listSubSessions or subSessionRebuildAll
    expect(listSubSessions).toHaveBeenCalledTimes(1);
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);

    // 2. Switching between two shared tabs on the same server replaces subSessions cleanly
    act(() => {
      state.hydrateShared('srv-shared', [
        { subSessionId: 'sh-2', title: 'Tab 2 Worker', type: 'shell', parentSessionName: 'deck_shared_main2', state: 'idle' },
      ]);
      view.rerender(<Harness serverId="srv-shared" activeSession="deck_shared_main2" disableHttpLoad={true} />);
    });
    expect(state.subSessions.map((s) => s.id)).toEqual(['sh-2']);
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['sh-2']);

    // 3. Returning to owned server A restores owned A's sub-sessions without leaking srv-shared or polluting cache
    view.rerender(<Harness serverId="srv1" activeSession="deck_srv1_brain" disableHttpLoad={false} />);
    expect(state.loadedServerId).toBe('srv1');
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['own-1']);

    // 4. Cold start (serverId: null -> shared server) preserves all hydrated sub-sessions
    cleanup();
    let coldState!: ReturnType<typeof useSubSessions>;
    function ColdHarness(props: { serverId: string | null; activeSession: string | null; disableHttpLoad: boolean }) {
      coldState = useSubSessions(props.serverId, ws, true, props.activeSession, props.disableHttpLoad);
      return null;
    }
    const coldView = render(<ColdHarness serverId={null} activeSession={null} disableHttpLoad={false} />);
    expect(coldState.subSessions).toEqual([]);
    act(() => {
      coldState.hydrateShared('srv-cold-shared', [
        { subSessionId: 'cold-1', title: 'Cold Worker', type: 'codex', parentSessionName: 'deck_cold_main', state: 'running' },
        { subSessionId: 'cold-2', title: 'Cold Nested', type: 'shell', parentSessionName: 'deck_sub_cold-1' },
      ]);
      coldView.rerender(<ColdHarness serverId="srv-cold-shared" activeSession="deck_cold_main" disableHttpLoad={true} />);
    });
    expect(coldState.loadedServerId).toBe('srv-cold-shared');
    expect(coldState.authoritativeLoadedServerId).toBe('srv-cold-shared');
    expect(coldState.subSessions.map((s) => s.id)).toEqual(['cold-1', 'cold-2']);
    expect(coldState.visibleSubSessions.map((s) => s.id)).toEqual(['cold-1', 'cold-2']);
  });

  it('keeps authoritativeLoadedServerId null across cache hits and unhydrated disableHttpLoad until authoritative load or hydrateShared completes', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const srv1Sub = {
      id: 's1',
      serverId: 'srv1',
      type: 'shell',
      shellBin: '/bin/bash',
      cwd: null,
      label: 'Sh1',
      parentSession: 'deck_srv1_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const srv2Sub = { ...srv1Sub, id: 's2', serverId: 'srv2', parentSession: 'deck_srv2_brain' };
    listSubSessions
      .mockResolvedValueOnce([srv1Sub])
      .mockResolvedValueOnce([srv2Sub]);

    let state!: ReturnType<typeof useSubSessions>;
    function Harness(props: { serverId: string | null; activeSession: string | null; disableHttpLoad?: boolean }) {
      state = useSubSessions(props.serverId, ws, true, props.activeSession, props.disableHttpLoad ?? false);
      return null;
    }

    const view = render(<Harness serverId="srv1" activeSession="deck_srv1_brain" />);
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srv1'));

    // Switching to srv2 clears authoritativeLoadedServerId until srv2 resolves
    view.rerender(<Harness serverId="srv2" activeSession="deck_srv2_brain" />);
    expect(state.authoritativeLoadedServerId).toBeNull();
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srv2'));

    // Switching back to cached srv1 restores loadedServerId optimistically,
    // while authoritativeLoadedServerId stays null until fresh listSubSessions('srv1') resolves
    const pendingRefresh = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(pendingRefresh.promise);
    view.rerender(<Harness serverId="srv1" activeSession="deck_srv1_brain" />);
    expect(state.loadedServerId).toBe('srv1');
    expect(state.authoritativeLoadedServerId).toBeNull();

    pendingRefresh.resolve([srv1Sub]);
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srv1'));

    // Entering unhydrated shared mode (disableHttpLoad=true) leaves authoritativeLoadedServerId null until hydrateShared runs
    view.rerender(<Harness serverId="srv-share-unhydrated" activeSession="deck_shared_main" disableHttpLoad={true} />);
    expect(state.loadedServerId).toBe('srv-share-unhydrated');
    expect(state.authoritativeLoadedServerId).toBeNull();

    act(() => {
      state.hydrateShared('srv-share-unhydrated', []);
    });
    expect(state.authoritativeLoadedServerId).toBe('srv-share-unhydrated');
  });

  it('reconciles reused auto-bootstrap responses without duplicate state or subsession.start, while passing autoBootstrap cleanly', async () => {
    const ws = {
      subSessionRebuildAll: vi.fn(),
      subSessionStart: vi.fn(),
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const existingWorker = {
      id: 'wk1',
      serverId: 'srv1',
      type: 'codex-sdk',
      runtimeType: 'transport' as const,
      providerId: 'codex-sdk',
      providerSessionId: null,
      shellBin: null,
      cwd: '/tmp/proj',
      label: 'Cx1',
      closedAt: null,
      parentSession: 'deck_srv1_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    listSubSessions.mockResolvedValueOnce([existingWorker]);

    let state!: ReturnType<typeof useSubSessions>;
    function Harness() {
      state = useSubSessions('srv1', ws, true, 'deck_srv1_brain', false);
      return null;
    }

    render(<Harness />);
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srv1'));

    // Case 1: server returns reused=true for an already-known sub-session -> no duplicate row, no subsession.start
    createSubSessionMock.mockResolvedValueOnce({
      id: 'wk1',
      sessionName: 'deck_sub_wk1',
      reused: true,
      subSession: existingWorker,
    });
    let resExisting: Awaited<ReturnType<typeof state.create>> = null;
    await act(async () => {
      resExisting = await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    expect(createSubSessionMock).toHaveBeenLastCalledWith('srv1', expect.objectContaining({
      type: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_srv1_brain',
      autoBootstrap: true,
    }));
    expect(resExisting?.id).toBe('wk1');
    expect(state.subSessions.map((s) => s.id)).toEqual(['wk1']);
    expect(ws.subSessionStart).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();

    // Case 2: server returns reused=true for an existing row not yet in client state -> inserts once without starting
    const remoteShell = {
      id: 'sh9',
      serverId: 'srv1',
      type: 'shell',
      runtimeType: 'process' as const,
      providerId: null,
      providerSessionId: null,
      shellBin: '/bin/bash',
      cwd: null,
      label: 'Sh1',
      closedAt: null,
      parentSession: 'deck_srv1_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    createSubSessionMock.mockResolvedValueOnce({
      id: 'sh9',
      sessionName: 'deck_sub_sh9',
      reused: true,
      subSession: remoteShell,
    });
    await act(async () => state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true }));
    expect(state.subSessions.map((s) => s.id)).toEqual(['wk1', 'sh9']);
    expect(ws.subSessionStart).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();

    // Case 3: manual create (no autoBootstrap) calls ws.subSessionStart normally
    createSubSessionMock.mockResolvedValueOnce({
      id: 'sh10',
      sessionName: 'deck_sub_sh10',
      subSession: { ...remoteShell, id: 'sh10', label: 'Sh2' },
    });
    await act(async () => state.create('shell', '/bin/bash'));
    expect(createSubSessionMock).toHaveBeenLastCalledWith('srv1', expect.not.objectContaining({ autoBootstrap: true }));
    expect(ws.subSessionStart).toHaveBeenCalledTimes(1);
    expect(ws.subSessionStart).toHaveBeenCalledWith('sh10', 'shell', '/bin/bash', undefined, undefined, 'deck_srv1_brain');
  });

  it('prevents disconnected old listSubSessions responses and reconnect/share-exit first-render lag from authorizing auto-create', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), subSessionStart: vi.fn(), send: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const autoBootstrapCalls: Array<{ serverId: string; session: string }> = [];

    const firstLoad = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(firstLoad.promise);

    let state!: ReturnType<typeof useSubSessions>;
    function AutoShellConsumerHarness(props: { serverId: string | null; connected: boolean; activeSession: string | null; disableHttpLoad: boolean }) {
      state = useSubSessions(props.serverId, ws, props.connected, props.activeSession, props.disableHttpLoad);
      const handledKeyRef = useRef<string | null>(null);
      useEffect(() => {
        if (props.disableHttpLoad) return;
        if (!props.serverId || !props.activeSession || !props.connected) return;
        if (state.loadedServerId !== props.serverId || state.authoritativeLoadedServerId !== props.serverId) return;
        const key = `${props.serverId}\0${props.activeSession}`;
        if (handledKeyRef.current === key) return;
        handledKeyRef.current = key;
        if (state.visibleSubSessions.length > 0) return;
        autoBootstrapCalls.push({ serverId: props.serverId, session: props.activeSession });
      }, [
        props.serverId,
        props.connected,
        props.activeSession,
        props.disableHttpLoad,
        state.loadedServerId,
        state.authoritativeLoadedServerId,
        state.visibleSubSessions.length,
      ]);
      return null;
    }

    // 1. Initial load is in-flight when connection drops
    const view = render(
      <AutoShellConsumerHarness serverId="srv1" connected={true} activeSession="deck_srv1_brain" disableHttpLoad={false} />,
    );
    view.rerender(
      <AutoShellConsumerHarness serverId="srv1" connected={false} activeSession="deck_srv1_brain" disableHttpLoad={false} />,
    );

    // 2. Pre-disconnect request resolves with [] WHILE disconnected: must be ignored
    await act(async () => {
      firstLoad.resolve([]);
      await Promise.resolve();
    });
    expect(state.authoritativeLoadedServerId).toBeNull();
    expect(autoBootstrapCalls).toEqual([]);

    // 3. Reconnect while the fresh post-reconnect listSubSessions is still pending:
    // even on the first reconnect frame, auto-create must NOT fire.
    const reconnectLoad = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(reconnectLoad.promise);
    view.rerender(
      <AutoShellConsumerHarness serverId="srv1" connected={true} activeSession="deck_srv1_brain" disableHttpLoad={false} />,
    );
    expect(state.authoritativeLoadedServerId).toBeNull();
    expect(autoBootstrapCalls).toEqual([]);

    // Reconnect list resolves with an existing shell -> still zero auto-create
    const existingShell = {
      id: 'srv1-sh1',
      serverId: 'srv1',
      type: 'shell',
      shellBin: '/bin/bash',
      cwd: null,
      label: 'Sh1',
      parentSession: 'deck_srv1_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await act(async () => {
      reconnectLoad.resolve([existingShell]);
      await Promise.resolve();
    });
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srv1'));
    expect(autoBootstrapCalls).toEqual([]);

    // 4. Enter share mode (disableHttpLoad=true) with hydrateShared([]), then exit share mode back to owned srv1:
    // on the first exit-share frame, auto-create must NOT fire before fresh owned listSubSessions resolves.
    act(() => {
      state.hydrateShared('srv1', []);
      view.rerender(
        <AutoShellConsumerHarness serverId="srv1" connected={true} activeSession="deck_srv1_brain" disableHttpLoad={true} />,
      );
    });
    expect(autoBootstrapCalls).toEqual([]);

    const exitShareLoad = deferred<any[]>();
    listSubSessions.mockReturnValueOnce(exitShareLoad.promise);
    view.rerender(
      <AutoShellConsumerHarness serverId="srv1" connected={true} activeSession="deck_srv1_brain" disableHttpLoad={false} />,
    );
    expect(state.authoritativeLoadedServerId).toBeNull();
    expect(autoBootstrapCalls).toEqual([]);

    await act(async () => {
      exitShareLoad.resolve([existingShell]);
      await Promise.resolve();
    });
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srv1'));
    expect(autoBootstrapCalls).toEqual([]);
  });

  it('isolates in-flight 201 and 200 reused create() responses across A->B server switches so B is never polluted and still creates its own shell', async () => {
    const ws = { subSessionRebuildAll: vi.fn(), subSessionStart: vi.fn(), send: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    listSubSessions.mockResolvedValue([]);

    let state!: ReturnType<typeof useSubSessions>;
    function Harness(props: { serverId: string; activeSession: string }) {
      state = useSubSessions(props.serverId, ws, true, props.activeSession, false);
      return null;
    }

    const view = render(<Harness serverId="srvA" activeSession="deck_shared_name" />);
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srvA'));

    const srvAFreshDeferred = deferred<any>();
    createSubSessionMock.mockReturnValueOnce(srvAFreshDeferred.promise);
    let pendingCreateA!: Promise<any>;
    act(() => {
      pendingCreateA = state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });

    // Switch to srvB BEFORE srvA create resolves (using identical activeSession name)
    view.rerender(<Harness serverId="srvB" activeSession="deck_shared_name" />);
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srvB'));
    expect(state.visibleSubSessions).toEqual([]);

    // Resolve delayed srvA 201 response -> must NOT pollute srvB or call ws.subSessionStart on srvB
    await act(async () => {
      srvAFreshDeferred.resolve({
        id: 'a-201',
        sessionName: 'deck_sub_a-201',
        startDisposition: 'dispatched',
        subSession: {
          id: 'a-201',
          serverId: 'srvA',
          type: 'shell',
          shellBin: '/bin/bash',
          cwd: null,
          label: 'Sh1',
          closedAt: null,
          parentSession: 'deck_shared_name',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
      await pendingCreateA;
    });
    expect(state.subSessions).toEqual([]);
    expect(state.visibleSubSessions).toEqual([]);
    expect(ws.subSessionStart).not.toHaveBeenCalled();

    // Also verify delayed srvA 200 reused response resolving on srvB does NOT pollute srvB
    view.rerender(<Harness serverId="srvA" activeSession="deck_shared_name" />);
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srvA'));
    const srvAReusedDeferred = deferred<any>();
    createSubSessionMock.mockReturnValueOnce(srvAReusedDeferred.promise);
    let pendingReusedA!: Promise<any>;
    act(() => {
      pendingReusedA = state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });

    view.rerender(<Harness serverId="srvB" activeSession="deck_shared_name" />);
    await waitFor(() => expect(state.authoritativeLoadedServerId).toBe('srvB'));

    await act(async () => {
      srvAReusedDeferred.resolve({
        id: 'a-reused',
        sessionName: 'deck_sub_a-reused',
        reused: true,
        startDisposition: 'reused',
        subSession: {
          id: 'a-reused',
          serverId: 'srvA',
          type: 'shell',
          shellBin: '/bin/bash',
          cwd: null,
          label: 'Sh1',
          closedAt: null,
          parentSession: 'deck_shared_name',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
      await pendingReusedA;
    });
    expect(state.subSessions).toEqual([]);
    expect(state.visibleSubSessions).toEqual([]);

    // srvB must still be able to auto-create its own shell cleanly
    createSubSessionMock.mockResolvedValueOnce({
      id: 'b-201',
      sessionName: 'deck_sub_b-201',
      startDisposition: 'dispatched',
      subSession: {
        id: 'b-201',
        serverId: 'srvB',
        type: 'shell',
        shellBin: '/bin/bash',
        cwd: null,
        label: 'Sh1',
        closedAt: null,
        parentSession: 'deck_shared_name',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    await act(async () => {
      await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    expect(state.visibleSubSessions.map((s) => s.id)).toEqual(['b-201']);
    expect(ws.subSessionStart).not.toHaveBeenCalled();
  });

  it('skips ws.subSessionStart on startDisposition=dispatched/queued/reused, preserves legacy undefined, and skips alert on retryable autoBootstrap error', async () => {
    const ws = {
      subSessionRebuildAll: vi.fn(),
      subSessionStart: vi.fn(),
      send: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const otherTabSub = {
      id: 'other-1',
      serverId: 'srv1',
      type: 'codex-sdk',
      runtimeType: 'transport' as const,
      providerId: 'codex-sdk',
      providerSessionId: null,
      shellBin: null,
      cwd: null,
      label: 'Cx1',
      closedAt: null,
      parentSession: 'deck_other_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    listSubSessions.mockResolvedValueOnce([otherTabSub]);

    let state!: ReturnType<typeof useSubSessions>;
    function Harness() {
      state = useSubSessions('srv1', ws, true, 'deck_srv1_brain', false);
      return null;
    }

    render(<Harness />);
    // Initial rebuild ran once (rebuiltRef.current === true)
    await waitFor(() => expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1));

    // 1. Server confirms 201 delivery (startDisposition: 'dispatched') -> client skips duplicate ws.subSessionStart
    createSubSessionMock.mockResolvedValueOnce({
      id: 'sh-disp',
      sessionName: 'deck_sub_sh-disp',
      startDisposition: 'dispatched',
      subSession: { ...otherTabSub, id: 'sh-disp', type: 'shell', runtimeType: 'process', providerId: null, shellBin: '/bin/bash', label: 'Sh1', parentSession: 'deck_srv1_brain' },
    });
    await act(async () => {
      await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    expect(ws.subSessionStart).not.toHaveBeenCalled();
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);

    // 2. Server deterministically queued offline start (201 startDisposition: 'queued' & 200 reused 'queued') -> no browser start/rebuild
    const queuedShell = {
      id: 'sh-queued-1',
      serverId: 'srv1',
      type: 'shell',
      runtimeType: 'process' as const,
      providerId: null,
      providerSessionId: null,
      shellBin: '/bin/bash',
      cwd: null,
      label: 'Sh1',
      closedAt: null,
      parentSession: 'deck_srv1_brain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    createSubSessionMock.mockResolvedValueOnce({
      id: 'sh-queued-1',
      sessionName: 'deck_sub_sh-queued-1',
      startDisposition: 'queued',
      subSession: queuedShell,
    });
    await act(async () => {
      await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    createSubSessionMock.mockResolvedValueOnce({
      id: 'sh-queued-1',
      sessionName: 'deck_sub_sh-queued-1',
      reused: true,
      startDisposition: 'queued',
      subSession: queuedShell,
    });
    await act(async () => {
      await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    expect(ws.subSessionStart).not.toHaveBeenCalled();
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);

    // 3. Reused with startDisposition: 'reused' triggers neither subSessionStart nor subSessionRebuildAll
    createSubSessionMock.mockResolvedValueOnce({
      id: 'sh-reused-ok',
      sessionName: 'deck_sub_sh-reused-ok',
      reused: true,
      startDisposition: 'reused',
      subSession: { ...queuedShell, id: 'sh-reused-ok' },
    });
    await act(async () => {
      await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    expect(ws.subSessionStart).not.toHaveBeenCalled();
    expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1);

    // 4. Retryable 503 failure during autoBootstrap returns null without popping modal alert()
    const alertSpy = vi.spyOn(globalThis, 'alert').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    createSubSessionMock.mockRejectedValueOnce(new Error('subsession_start_unavailable'));
    let failedAuto: any = 'unset';
    await act(async () => {
      failedAuto = await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    expect(failedAuto).toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
    alertSpy.mockRestore();
    consoleErrorSpy.mockRestore();

    // 5. Older server omitting startDisposition on 201 still uses legacy ws.subSessionStart
    createSubSessionMock.mockResolvedValueOnce({
      id: 'sh-legacy',
      sessionName: 'deck_sub_sh-legacy',
      subSession: { ...queuedShell, id: 'sh-legacy' },
    });
    await act(async () => {
      await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true });
    });
    expect(ws.subSessionStart).toHaveBeenCalledTimes(1);
    expect(ws.subSessionStart).toHaveBeenLastCalledWith('sh-legacy', 'shell', '/bin/bash', undefined, undefined, 'deck_srv1_brain');

    // 6. rethrowRetryable: true strips control flag from WS payloads, throws retryable 503/network errors, and suppresses throw on 403
    const retryErr = Object.assign(new Error('subsession_start_unavailable'), { status: 503 });
    createSubSessionMock.mockRejectedValueOnce(retryErr);
    await expect(
      state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true, rethrowRetryable: true }),
    ).rejects.toBe(retryErr);

    const forbiddenErr = Object.assign(new Error('member_read_only'), { status: 403 });
    createSubSessionMock.mockRejectedValueOnce(forbiddenErr);
    let nonRetryableRes: any = 'unset';
    await act(async () => {
      nonRetryableRes = await state.create('shell', '/bin/bash', undefined, undefined, { autoBootstrap: true, rethrowRetryable: true });
    });
    expect(nonRetryableRes).toBeNull();

    // Ensure rethrowRetryable never leaks onto transport WS extras
    createSubSessionMock.mockResolvedValueOnce({
      id: 'q-strip',
      sessionName: 'deck_sub_q-strip',
      subSession: {
        ...queuedShell,
        id: 'q-strip',
        type: 'qwen',
        runtimeType: 'transport',
        providerId: 'qwen',
      },
    });
    await act(async () => {
      await state.create('qwen', undefined, '/tmp', 'Qw1', { autoBootstrap: true, rethrowRetryable: true });
    });
    expect(ws.send).toHaveBeenCalledWith(expect.not.objectContaining({ rethrowRetryable: expect.anything(), autoBootstrap: expect.anything() }));
  });

  it('threads transportConfigVersion on rebuild inputs without leaking client updatedAt clocks and rejects older sync frames', async () => {
    const handlers: Array<(msg: any) => void> = [];
    const ws = {
      subSessionRebuildAll: vi.fn(),
      onMessage: vi.fn((cb: (msg: any) => void) => {
        handlers.push(cb);
        return () => {};
      }),
    } as any;
    const fire = (msg: any) => {
      for (const h of [...handlers]) h(msg);
    };
    listSubSessions.mockResolvedValueOnce([
      {
        id: 'ver1',
        serverId: 'srv1',
        type: 'qwen',
        runtimeType: 'transport',
        providerId: 'qwen',
        providerSessionId: 'qwen-ver1',
        shellBin: null,
        cwd: '/tmp/project',
        label: 'ver1',
        parentSession: 'deck_proj_brain',
        transportConfig: { customFlag: 'db-v1002' },
        transportConfigVersion: 1002,
        createdAt: 1000,
        updatedAt: 9_999_999,
      },
      {
        id: 'unver1',
        serverId: 'srv1',
        type: 'qwen',
        runtimeType: 'transport',
        providerId: 'qwen',
        providerSessionId: 'qwen-unver1',
        shellBin: null,
        cwd: '/tmp/project',
        label: 'unver1',
        parentSession: 'deck_proj_brain',
        transportConfig: { customFlag: 'legacy' },
        createdAt: 1000,
        updatedAt: 9_999_999,
      },
    ]);

    let latestState!: ReturnType<typeof useSubSessions>;
    function Harness() {
      latestState = useSubSessions('srv1', ws, true, 'deck_proj_brain');
      return null;
    }

    render(<Harness />);
    await waitFor(() => expect(ws.subSessionRebuildAll).toHaveBeenCalledTimes(1));

    const rebuiltArgs = ws.subSessionRebuildAll.mock.calls[0]?.[0] as Array<Record<string, unknown>>;
    expect(rebuiltArgs[0]).toMatchObject({
      id: 'ver1',
      transportConfig: { customFlag: 'db-v1002' },
      transportConfigVersion: 1002,
    });
    expect('transportConfigVersion' in rebuiltArgs[1]!).toBe(false);

    // An older subsession.sync frame AND an unversioned subsession.sync/created/batch frame
    // must NOT downgrade the versioned local transportConfig or borrow its version.
    act(() => {
      fire({
        type: 'subsession.sync',
        id: 'ver1',
        transportConfig: { customFlag: 'stale-v1001' },
        transportConfigVersion: 1001,
      });
      fire({
        type: 'subsession.sync',
        id: 'ver1',
        transportConfig: { customFlag: 'stale-unversioned' },
      });
      fire({
        type: 'subsession.created',
        id: 'ver1',
        transportConfig: { customFlag: 'stale-created-unversioned' },
      });
      fire({
        type: 'subsession.sync',
        id: 'unver1',
        transportConfig: { customFlag: 'initialized-unversioned' },
      });
    });
    expect(latestState.subSessions.find((s) => s.id === 'ver1')?.transportConfig).toEqual({ customFlag: 'db-v1002' });
    expect(latestState.subSessions.find((s) => s.id === 'ver1')?.transportConfigVersion).toBe(1002);
    expect(latestState.subSessions.find((s) => s.id === 'unver1')?.transportConfig).toEqual({ customFlag: 'initialized-unversioned' });
    expect(latestState.subSessions.find((s) => s.id === 'unver1')?.transportConfigVersion).toBeUndefined();

    // A newer subsession.sync frame advances both config and version cleanly.
    act(() => {
      fire({
        type: 'subsession.sync',
        id: 'ver1',
        transportConfig: { customFlag: 'sync-v1004' },
        transportConfigVersion: 1004,
      });
    });
    expect(latestState.subSessions.find((s) => s.id === 'ver1')?.transportConfig).toEqual({ customFlag: 'sync-v1004' });
    expect(latestState.subSessions.find((s) => s.id === 'ver1')?.transportConfigVersion).toBe(1004);
  });

  it('reports manual create failures via latest onCreateError without alert, suppresses autoBootstrap errors, and tolerates omitted callback', async () => {
    const alertSpy = vi.spyOn(globalThis, 'alert').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tSpy = vi.spyOn(i18next, 't').mockImplementation((key: string, opts?: unknown) => {
      const error = (opts as { error?: string } | undefined)?.error ?? '';
      return `${key}:${error}`;
    });

    try {
      const ws = { subSessionRebuildAll: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      listSubSessions.mockResolvedValueOnce([]);

      const firstOnError = vi.fn();
      const secondOnError = vi.fn();
      let latestState!: ReturnType<typeof useSubSessions>;

      function Harness(props: { onCreateError?: (msg: string) => void }) {
        latestState = useSubSessions('srv1', ws, true, 'deck_proj_brain', false, props.onCreateError);
        return null;
      }

      const view = render(<Harness onCreateError={firstOnError} />);
      await waitFor(() => expect(listSubSessions).toHaveBeenCalledTimes(1));

      // 1. Manual create Error rejection invokes onCreateError and returns null without alert
      createSubSessionMock.mockRejectedValueOnce(new Error('network down'));
      let result: unknown;
      await act(async () => {
        result = await latestState.create('codex-sdk', undefined, '/tmp/proj');
      });
      expect(result).toBeNull();
      expect(firstOnError).toHaveBeenCalledWith('session.create_failed:network down');
      expect(alertSpy).not.toHaveBeenCalled();

      // 2. Rerendering with a new onCreateError ref invokes the latest callback
      view.rerender(<Harness onCreateError={secondOnError} />);
      createSubSessionMock.mockRejectedValueOnce('raw-failure');
      await act(async () => {
        result = await latestState.create('codex-sdk', undefined, '/tmp/proj');
      });
      expect(result).toBeNull();
      expect(firstOnError).toHaveBeenCalledTimes(1);
      expect(secondOnError).toHaveBeenCalledWith('session.create_failed:raw-failure');
      expect(alertSpy).not.toHaveBeenCalled();

      // 3. autoBootstrap: true stays silent on error and rethrows retryable errors when requested
      const retryableErr = Object.assign(new Error('server busy'), { status: 503 });
      createSubSessionMock.mockRejectedValueOnce(retryableErr);
      await expect(
        latestState.create('shell', undefined, '/tmp/proj', undefined, { autoBootstrap: true, rethrowRetryable: true }),
      ).rejects.toThrow('server busy');
      expect(secondOnError).toHaveBeenCalledTimes(1);
      expect(alertSpy).not.toHaveBeenCalled();

      // 4. Omitted onCreateError (legacy 4/5-arg call) returns null safely without throwing or calling alert
      view.rerender(<Harness onCreateError={undefined} />);
      createSubSessionMock.mockRejectedValueOnce(new Error('silent-fail'));
      await act(async () => {
        result = await latestState.create('codex-sdk', undefined, '/tmp/proj');
      });
      expect(result).toBeNull();
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      tSpy.mockRestore();
      alertSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });
});
