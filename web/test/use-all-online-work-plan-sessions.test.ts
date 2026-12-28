/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/preact';
import type { ServerSessionRow } from '../src/api.js';

const mocks = vi.hoisted(() => ({
  fetchServerSessions: vi.fn<
    (serverId: string, options?: { signal?: AbortSignal; accountUserId?: string | null }) => Promise<ServerSessionRow[]>
  >(),
  brains: [] as Array<{
    serverId: string;
    serverName: string;
    serverOnline: boolean;
    sessionName: string;
    projectName: string;
    label: string;
  }>,
  listeners: new Set<(state: { brains: typeof mocks.brains }) => void>(),
}));

vi.mock('../src/api.js', () => ({
  fetchServerSessions: mocks.fetchServerSessions,
}));

vi.mock('../src/global-task-mode-store.js', () => ({
  globalTaskModeStore: {
    getState: () => ({ brains: mocks.brains }),
    subscribe: (listener: (state: { brains: typeof mocks.brains }) => void) => {
      mocks.listeners.add(listener);
      return () => {
        mocks.listeners.delete(listener);
      };
    },
  },
  readInitialTaskModeOpen: () => false,
  syncTaskModeOpenPersistence: vi.fn(),
}));

import { useAllOnlineWorkPlanSessions } from '../src/hooks/usePrimarySurfaceNavigation.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRow(name: string, projectDir: string, label: string): ServerSessionRow {
  return {
    name,
    project_name: 'proj',
    role: 'brain',
    agent_type: 'codex-sdk',
    state: 'idle',
    project_dir: projectDir,
    label,
  };
}

describe('useAllOnlineWorkPlanSessions', () => {
  beforeEach(() => {
    mocks.fetchServerSessions.mockReset();
    mocks.brains = [];
    mocks.listeners.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not abort sibling in-flight requests when the first server resolves and preserves deterministic ordering', async () => {
    const deferredB = createDeferred<ServerSessionRow[]>();
    const deferredC = createDeferred<ServerSessionRow[]>();
    const signals = new Map<string, AbortSignal | undefined>();

    mocks.fetchServerSessions.mockImplementation((serverId, opts) => {
      signals.set(serverId, opts?.signal);
      if (serverId === 'srv-b') return deferredB.promise;
      if (serverId === 'srv-c') return deferredC.promise;
      return Promise.resolve([]);
    });

    const servers = [
      { id: 'srv-a', name: 'A', online: true },
      { id: 'srv-c', name: 'C', online: true },
      { id: 'srv-b', name: 'B', online: true },
    ];
    const activeSessions = [
      { name: 'deck_a_brain', label: 'A Brain', project: 'a', projectDir: '/a' },
    ];

    const { result } = renderHook(() =>
      useAllOnlineWorkPlanSessions({
        enabled: true,
        selectedServerId: 'srv-a',
        selectedServerName: 'A',
        activeSessions,
        servers,
        serverOrder: ['srv-b', 'srv-c'],
        accountUserId: 'u1',
      }),
    );

    await waitFor(() => {
      expect(mocks.fetchServerSessions).toHaveBeenCalledTimes(2);
    });
    expect(signals.get('srv-b')?.aborted).toBe(false);
    expect(signals.get('srv-c')?.aborted).toBe(false);

    // Resolve B first across separate act ticks — C MUST remain alive and un-aborted.
    await act(async () => {
      deferredB.resolve([makeRow('deck_b_brain', '/b', 'B Brain')]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signals.get('srv-c')?.aborted).toBe(false);
    expect(result.current.map((s) => `${s.serverId}:${s.sessionName}`)).toEqual([
      'srv-a:deck_a_brain',
      'srv-b:deck_b_brain',
    ]);

    // Now resolve C — both B and C MUST appear in deterministic order [A, B, C].
    await act(async () => {
      deferredC.resolve([makeRow('deck_c_brain', '/c', 'C Brain')]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.map((s) => `${s.serverId}:${s.sessionName}`)).toEqual([
      'srv-a:deck_a_brain',
      'srv-b:deck_b_brain',
      'srv-c:deck_c_brain',
    ]);
  });

  it('aborts pending requests on close, ignores late resolutions, and retries failed servers on reopen or reconnect', async () => {
    let attemptB = 0;
    const lateC = createDeferred<ServerSessionRow[]>();
    let signalC: AbortSignal | undefined;

    mocks.fetchServerSessions.mockImplementation((serverId, opts) => {
      if (serverId === 'srv-b') {
        attemptB += 1;
        if (attemptB === 1) return Promise.reject(new Error('http_500'));
        return Promise.resolve([makeRow('deck_b_brain', '/b', 'B Brain')]);
      }
      if (serverId === 'srv-c') {
        signalC = opts?.signal;
        return lateC.promise;
      }
      return Promise.resolve([]);
    });

    const baseServers = [
      { id: 'srv-a', name: 'A', online: true },
      { id: 'srv-b', name: 'B', online: true },
      { id: 'srv-c', name: 'C', online: true },
    ];
    const activeSessions = [{ name: 'deck_a_brain', label: 'A Brain', project: 'a', projectDir: '/a' }];

    const { result, rerender } = renderHook(
      (props: { enabled: boolean; servers: typeof baseServers }) =>
        useAllOnlineWorkPlanSessions({
          enabled: props.enabled,
          selectedServerId: 'srv-a',
          selectedServerName: 'A',
          activeSessions,
          servers: props.servers,
          accountUserId: 'u1',
        }),
      { initialProps: { enabled: true, servers: baseServers } },
    );

    await waitFor(() => expect(attemptB).toBe(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // Closing must abort pending C and ignore late resolution
    rerender({ enabled: false, servers: baseServers });
    expect(signalC?.aborted).toBe(true);
    expect(result.current).toEqual([]);
    await act(async () => {
      lateC.resolve([makeRow('deck_c_late', '/c', 'C Late')]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Reopening must retry failed B (was NOT cached as []) and re-fetch C
    mocks.fetchServerSessions.mockImplementation((serverId) => {
      if (serverId === 'srv-b') {
        attemptB += 1;
        return Promise.resolve([makeRow('deck_b_brain', '/b', 'B Brain')]);
      }
      if (serverId === 'srv-c') {
        return Promise.resolve([makeRow('deck_c_fresh', '/c', 'C Fresh')]);
      }
      return Promise.resolve([]);
    });
    rerender({ enabled: true, servers: baseServers });
    await waitFor(() => {
      expect(result.current.map((s) => `${s.serverId}:${s.sessionName}`)).toEqual([
        'srv-a:deck_a_brain',
        'srv-b:deck_b_brain',
        'srv-c:deck_c_fresh',
      ]);
    });
    expect(attemptB).toBe(2);

    // Offline -> online transition clears failure latch and retries automatically
    let attemptD = 0;
    mocks.fetchServerSessions.mockImplementation((serverId) => {
      if (serverId === 'srv-d') {
        attemptD += 1;
        if (attemptD === 1) return Promise.reject(new Error('transient'));
        return Promise.resolve([makeRow('deck_d_brain', '/d', 'D Brain')]);
      }
      return Promise.resolve([]);
    });
    const withDOnline = [...baseServers, { id: 'srv-d', name: 'D', online: true }];
    rerender({ enabled: true, servers: withDOnline });
    await waitFor(() => expect(attemptD).toBe(1));
    rerender({ enabled: true, servers: [...baseServers, { id: 'srv-d', name: 'D', online: false }] });
    rerender({ enabled: true, servers: withDOnline });
    await waitFor(() => {
      expect(result.current.some((s) => s.serverId === 'srv-d' && s.sessionName === 'deck_d_brain')).toBe(true);
    });
    expect(attemptD).toBe(2);
  });

  it('routes companion-account server fetches using each target server accountUserId and invalidates on owner/scope change', async () => {
    const calls: Array<{ serverId: string; accountUserId: string | null | undefined }> = [];
    mocks.fetchServerSessions.mockImplementation((serverId, opts) => {
      calls.push({ serverId, accountUserId: opts?.accountUserId });
      if (serverId === 'srv-b') {
        return Promise.resolve([
          makeRow(
            opts?.accountUserId === 'u3' ? 'deck_b_u3' : 'deck_b_u2',
            '/b',
            opts?.accountUserId === 'u3' ? 'B U3' : 'B U2',
          ),
        ]);
      }
      if (serverId === 'srv-c') {
        return Promise.resolve([makeRow('deck_c_inferred', '/c', 'C Inferred')]);
      }
      return Promise.resolve([]);
    });

    const initialServers = [
      { id: 'srv-a', name: 'A', online: true, accountUserId: 'u1' },
      { id: 'srv-b', name: 'B (Companion)', online: true, accountUserId: 'u2' },
      { id: 'srv-c', name: 'C (No explicit owner)', online: true },
    ];
    const activeSessions = [{ name: 'deck_a_brain', label: 'A Brain', project: 'a', projectDir: '/a' }];

    const { result, rerender } = renderHook(
      (props: { accountUserId: string; servers: typeof initialServers }) =>
        useAllOnlineWorkPlanSessions({
          enabled: true,
          selectedServerId: 'srv-a',
          selectedServerName: 'A',
          activeSessions,
          servers: props.servers,
          accountUserId: props.accountUserId,
        }),
      { initialProps: { accountUserId: 'u1', servers: initialServers } },
    );

    await waitFor(() => {
      expect(result.current.map((s) => `${s.serverId}:${s.sessionName}`)).toEqual([
        'srv-a:deck_a_brain',
        'srv-b:deck_b_u2',
        'srv-c:deck_c_inferred',
      ]);
    });

    // Companion server B MUST use 'u2', and server C without inline owner MUST pass undefined (allowing _serverAccountOwners fallback), NEVER primary 'u1'.
    expect(calls).toEqual(expect.arrayContaining([
      { serverId: 'srv-b', accountUserId: 'u2' },
      { serverId: 'srv-c', accountUserId: undefined },
    ]));

    // Changing B's accountUserId invalidates B's stale cache and refetches under 'u3'.
    rerender({
      accountUserId: 'u1',
      servers: [
        { id: 'srv-a', name: 'A', online: true, accountUserId: 'u1' },
        { id: 'srv-b', name: 'B (Companion)', online: true, accountUserId: 'u3' },
        { id: 'srv-c', name: 'C (No explicit owner)', online: true },
      ],
    });
    await waitFor(() => {
      expect(result.current.some((s) => s.serverId === 'srv-b' && s.sessionName === 'deck_b_u3')).toBe(true);
    });
    expect(result.current.some((s) => s.sessionName === 'deck_b_u2')).toBe(false);
    expect(calls.some((c) => c.serverId === 'srv-b' && c.accountUserId === 'u3')).toBe(true);

    // Changing primary accountUserId clears cached entries and refetches under new scope.
    calls.length = 0;
    rerender({
      accountUserId: 'u9',
      servers: [
        { id: 'srv-a', name: 'A', online: true, accountUserId: 'u9' },
        { id: 'srv-b', name: 'B (Companion)', online: true, accountUserId: 'u3' },
        { id: 'srv-c', name: 'C (No explicit owner)', online: true },
      ],
    });
    await waitFor(() => {
      expect(calls.some((c) => c.serverId === 'srv-b' && c.accountUserId === 'u3')).toBe(true);
      expect(calls.some((c) => c.serverId === 'srv-c' && c.accountUserId === undefined)).toBe(true);
    });
  });
});
