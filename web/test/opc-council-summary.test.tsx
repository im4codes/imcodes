/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/preact';
import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  ADVISORY_COUNCIL_WIRE_MSG,
  type AdvisoryCouncilConfig,
} from '@shared/advisory-council.js';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import es from '../src/i18n/locales/es.json';
import ru from '../src/i18n/locales/ru.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';

const mockFetchCouncil = vi.fn();
let currentTestLocale: 'zh-CN' | 'ja' = 'zh-CN';

const localeDicts = {
  'zh-CN': zhCN,
  ja,
} as const;

function lookupLocale(dict: unknown, key: string): string | undefined {
  let cur: unknown = dict;
  for (const part of key.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'string' ? cur : undefined;
}

vi.mock('../src/api/advisory-council.js', () => ({
  fetchAdvisoryCouncilConfig: (...args: unknown[]) => mockFetchCouncil(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const val = lookupLocale(localeDicts[currentTestLocale], key);
      if (val) return opts ? val.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts[k] ?? '')) : val;
      return typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    },
    i18n: { language: currentTestLocale, changeLanguage: vi.fn() },
  }),
}));

import {
  OpcCouncilSeatChips,
  OpcDepartmentCouncilSummary,
  useAdvisoryCouncilServerSync,
  __resetOpcCouncilHydrationCacheForTests,
} from '../src/components/opc/OpcDepartmentCouncilSummary.js';
import {
  __resetAdvisoryCouncilStoreForTests,
  getAdvisoryCouncilConfig,
  resetAdvisoryCouncilStore,
  setAdvisoryCouncilConfig,
} from '../src/stores/advisory-council-store.js';

function makeConfig(visibility: 'blind' | 'public' = 'blind'): AdvisoryCouncilConfig {
  return {
    templateId: 'general_3',
    defaultVisibility: visibility,
    timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    updatedAt: 1000,
    slots: [
      {
        slotId: 's1',
        roleKey: 'architect',
        roleLabel: 'Architecture Advisor',
        stance: 'Guard boundaries',
        agentType: 'codex-sdk',
        model: 'gpt-6.2-sol',
        sessionName: 'deck_sub_s1',
      },
      {
        slotId: 's2',
        roleKey: 'risk_auditor',
        roleLabel: 'Risk Advisor',
        stance: 'Surface regressions',
        agentType: 'claude-code-sdk',
        model: 'sonnet',
        sessionName: 'deck_sub_s2',
      },
      {
        slotId: 's3',
        roleKey: 'pragmatist',
        roleLabel: '自定义审校官',
        stance: 'Keep concise',
        agentType: 'agy-sdk',
        model: 'gemini-4-hydrogen-high',
        sessionName: 'deck_sub_s3',
      },
    ],
  };
}

describe('OpcDepartmentCouncilSummary & OpcCouncilSeatChips', () => {
  beforeEach(() => {
    currentTestLocale = 'zh-CN';
    __resetAdvisoryCouncilStoreForTests();
    __resetOpcCouncilHydrationCacheForTests();
    mockFetchCouncil.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('hydrates once per key while online, deduplicates concurrent mounts, keeps shared fetch alive if one remains, and updates reactively', async () => {
    let resolveFetch!: (val: unknown) => void;
    mockFetchCouncil.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );

    const first = render(
      <OpcDepartmentCouncilSummary
        unitId="u_hq"
        serverId="srv-1"
        sessionName="deck_hq_brain"
        accountUserId="u1"
        isOnline
      />,
    );
    const second = render(
      <OpcDepartmentCouncilSummary
        unitId="u_hq"
        serverId="srv-1"
        sessionName="deck_hq_brain"
        accountUserId="u1"
        isOnline
      />,
    );

    expect(mockFetchCouncil).toHaveBeenCalledTimes(1);
    expect(mockFetchCouncil.mock.calls[0]?.slice(0, 3)).toEqual(['srv-1', 'deck_hq_brain', null]);

    // Unmount first instance while second remains mounted; shared fetch stays alive and populates second.
    first.unmount();
    resolveFetch({ serverId: 'srv-1', sessionName: 'deck_hq_brain', maxAdvisors: 5, config: makeConfig(ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND) });

    await waitFor(() => {
      const box = second.getByTestId('opc-dept-council-u_hq');
      expect(box.getAttribute('data-visibility')).toBe('blind');
      expect(box.getAttribute('data-seat-count')).toBe('3');
      expect(box.textContent).toContain('架构参谋');
      expect(box.textContent).toContain('风控参谋');
      expect(box.textContent).toContain('自定义审校官');
      expect(box.textContent).not.toContain('Architecture Advisor');
      expect(box.textContent).toContain('gpt-6.2-sol');
      expect(box.textContent).toContain('sonnet');
      expect(box.textContent).toContain('盲投');
    });

    // External store update refreshes leaf reactively with zero refetch.
    setAdvisoryCouncilConfig('deck_hq_brain', { ...makeConfig(ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC), updatedAt: 2000 }, {
      serverId: 'srv-1',
      accountUserId: 'u1',
    });
    await waitFor(() => {
      expect(second.getByTestId('opc-dept-council-u_hq').getAttribute('data-visibility')).toBe('public');
      expect(second.getByTestId('opc-dept-council-u_hq').textContent).toContain('明投');
    });
    expect(mockFetchCouncil).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight fetch on last subscriber unmount and cleanly re-hydrates after A -> B -> A account switch', async () => {
    let resolveLateA!: (val: unknown) => void;
    let firstSignal: AbortSignal | undefined;
    mockFetchCouncil.mockImplementationOnce((_srv: string, _sess: string, _relay: string | null, opts?: { signal?: AbortSignal }) => {
      firstSignal = opts?.signal;
      return new Promise((resolve) => { resolveLateA = resolve; });
    });

    const single = render(
      <OpcDepartmentCouncilSummary
        unitId="u_a"
        serverId="srv-1"
        sessionName="deck_a_brain"
        accountUserId="acct-A"
        isOnline
      />,
    );
    expect(mockFetchCouncil).toHaveBeenCalledTimes(1);
    single.unmount();
    expect(firstSignal?.aborted).toBe(true);

    // Late resolution after last unmount must not mark key hydrated.
    await act(async () => {
      resolveLateA({ serverId: 'srv-1', sessionName: 'deck_a_brain', maxAdvisors: 5, config: makeConfig('blind') });
      await Promise.resolve();
    });

    // Remount acct-A -> must re-fetch and hydrate.
    mockFetchCouncil.mockResolvedValueOnce({ serverId: 'srv-1', sessionName: 'deck_a_brain', maxAdvisors: 5, config: makeConfig('blind') });
    const aMount = render(
      <OpcDepartmentCouncilSummary
        unitId="u_a"
        serverId="srv-1"
        sessionName="deck_a_brain"
        accountUserId="acct-A"
        isOnline
      />,
    );
    await waitFor(() => {
      expect(aMount.getByTestId('opc-dept-council-u_a')).toBeTruthy();
    });
    expect(mockFetchCouncil).toHaveBeenCalledTimes(2);

    // Simulate auth switch A -> B -> A resetting the advisory council store.
    act(() => {
      resetAdvisoryCouncilStore();
    });
    aMount.unmount();

    mockFetchCouncil.mockResolvedValueOnce({ serverId: 'srv-1', sessionName: 'deck_a_brain', maxAdvisors: 5, config: makeConfig('public') });
    const aReturn = render(
      <OpcDepartmentCouncilSummary
        unitId="u_a"
        serverId="srv-1"
        sessionName="deck_a_brain"
        accountUserId="acct-A"
        isOnline
      />,
    );
    await waitFor(() => {
      expect(aReturn.getByTestId('opc-dept-council-u_a').getAttribute('data-visibility')).toBe('public');
    });
    expect(mockFetchCouncil).toHaveBeenCalledTimes(3);
  });

  it('updates inactive department cards immediately on server CONFIG_UPDATED broadcasts without affecting HQ', async () => {
    const listeners = new Set<(msg: unknown) => void>();
    const fakeWs = {
      connected: true,
      onMessage: (cb: (msg: unknown) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    mockFetchCouncil.mockImplementation(async (_srv: string, sessionName: string) => ({
      serverId: 'srv-1',
      sessionName,
      maxAdvisors: 5,
      config: sessionName === 'deck_hq_brain' ? makeConfig('blind') : { slots: [], updatedAt: 500 },
    }));

    function Harness() {
      useAdvisoryCouncilServerSync({
        serverIds: ['srv-1'],
        selectedServerId: 'srv-1',
        fallbackWs: fakeWs,
        accountUserId: 'u1',
      });
      return (
        <div>
          <OpcDepartmentCouncilSummary unitId="u_hq" serverId="srv-1" sessionName="deck_hq_brain" accountUserId="u1" isOnline />
          <OpcDepartmentCouncilSummary unitId="u_dept_b" serverId="srv-1" sessionName="deck_dept_b_brain" accountUserId="u1" isOnline />
        </div>
      );
    }

    const view = render(<Harness />);
    await waitFor(() => {
      expect(view.getByTestId('opc-dept-council-u_hq').getAttribute('data-seat-count')).toBe('3');
    });
    expect(view.queryByTestId('opc-dept-council-u_dept_b')).toBeNull();

    // Broadcast CONFIG_UPDATED for department B (initially empty) -> card B appears immediately, HQ untouched.
    act(() => {
      for (const cb of listeners) {
        cb({
          type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
          serverId: 'srv-1',
          sessionName: 'deck_dept_b_brain',
          config: { ...makeConfig('public'), updatedAt: 1500 },
        });
      }
    });
    await waitFor(() => {
      expect(view.getByTestId('opc-dept-council-u_dept_b').getAttribute('data-visibility')).toBe('public');
      expect(view.getByTestId('opc-dept-council-u_dept_b').getAttribute('data-seat-count')).toBe('3');
    });
    expect(view.getByTestId('opc-dept-council-u_hq').getAttribute('data-visibility')).toBe('blind');

    // Broadcast clearing department B -> card B disappears immediately, HQ untouched.
    act(() => {
      for (const cb of listeners) {
        cb({
          type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
          serverId: 'srv-1',
          sessionName: 'deck_dept_b_brain',
          config: { slots: [], updatedAt: 2000 },
        });
      }
    });
    await waitFor(() => {
      expect(view.queryByTestId('opc-dept-council-u_dept_b')).toBeNull();
    });
    expect(view.getByTestId('opc-dept-council-u_hq').getAttribute('data-seat-count')).toBe('3');
  });

  it('keeps surviving card requests alive on [A] -> [A,B] and aborts removed cards on [A,B] -> [B]', async () => {
    const deferredByServer = new Map<string, { resolve: (v: unknown) => void; signal?: AbortSignal }>();
    mockFetchCouncil.mockImplementation((srv: string, sessionName: string, _relay: string | null, opts?: { signal?: AbortSignal }) => (
      new Promise((resolve) => {
        deferredByServer.set(srv, { resolve, signal: opts?.signal });
        void sessionName;
      })
    ));

    function MultiServerHarness({ serverIds }: { serverIds: string[] }) {
      useAdvisoryCouncilServerSync({
        serverIds,
        selectedServerId: serverIds[0] ?? null,
        accountUserId: 'u1',
      });
      return (
        <div>
          {serverIds.includes('srv-A') && (
            <OpcDepartmentCouncilSummary unitId="u_a" serverId="srv-A" sessionName="deck_a_brain" accountUserId="u1" isOnline />
          )}
          {serverIds.includes('srv-B') && (
            <OpcDepartmentCouncilSummary unitId="u_b" serverId="srv-B" sessionName="deck_b_brain" accountUserId="u1" isOnline />
          )}
        </div>
      );
    }

    const view = render(<MultiServerHarness serverIds={['srv-A']} />);
    expect(deferredByServer.has('srv-A')).toBe(true);
    expect(deferredByServer.get('srv-A')?.signal?.aborted).toBe(false);

    // [A] -> [A, B]: A's request MUST stay alive (NOT aborted) and render once resolved.
    view.rerender(<MultiServerHarness serverIds={['srv-A', 'srv-B']} />);
    expect(deferredByServer.get('srv-A')?.signal?.aborted).toBe(false);
    expect(deferredByServer.has('srv-B')).toBe(true);

    // [A, B] -> [B]: A unmounts so A's request aborts; B stays alive and renders.
    await act(async () => {
      deferredByServer.get('srv-A')!.resolve({ serverId: 'srv-A', sessionName: 'deck_a_brain', maxAdvisors: 5, config: makeConfig('blind') });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.getByTestId('opc-dept-council-u_a').getAttribute('data-visibility')).toBe('blind');
    });

    // Now test [A, B] -> [B] while both are still pending.
    view.unmount();
    __resetAdvisoryCouncilStoreForTests();
    __resetOpcCouncilHydrationCacheForTests();
    deferredByServer.clear();
    const view2 = render(<MultiServerHarness serverIds={['srv-A', 'srv-B']} />);
    expect(deferredByServer.get('srv-A')?.signal?.aborted).toBe(false);
    expect(deferredByServer.get('srv-B')?.signal?.aborted).toBe(false);

    view2.rerender(<MultiServerHarness serverIds={['srv-B']} />);
    expect(deferredByServer.get('srv-A')?.signal?.aborted).toBe(true);
    expect(deferredByServer.get('srv-B')?.signal?.aborted).toBe(false);

    await act(async () => {
      deferredByServer.get('srv-A')!.resolve({ serverId: 'srv-A', sessionName: 'deck_a_brain', maxAdvisors: 5, config: makeConfig('public') });
      deferredByServer.get('srv-B')!.resolve({ serverId: 'srv-B', sessionName: 'deck_b_brain', maxAdvisors: 5, config: makeConfig('public') });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view2.getByTestId('opc-dept-council-u_b').getAttribute('data-visibility')).toBe('public');
    });
    expect(view2.queryByTestId('opc-dept-council-u_a')).toBeNull();
    expect(getAdvisoryCouncilConfig('deck_a_brain', { serverId: 'srv-A', accountUserId: 'u1' })).toBeNull();
  });

  it('acquires a lazy WS for unconnected cross-server dept B, receives CONFIG_UPDATED for B only, and releases on removal/unmount', async () => {
    const listenersA = new Set<(msg: unknown) => void>();
    const listenersB = new Set<(msg: unknown) => void>();
    const releaseB = vi.fn();
    const wsA = {
      connected: true,
      onMessage: (cb: (msg: unknown) => void) => {
        listenersA.add(cb);
        return () => listenersA.delete(cb);
      },
    };
    const wsB = {
      connected: true,
      onMessage: (cb: (msg: unknown) => void) => {
        listenersB.add(cb);
        return () => listenersB.delete(cb);
      },
    };
    const acquireServerWs = vi.fn(async (srvId: string) => {
      if (srvId === 'srv-B') return { ws: wsB, release: releaseB };
      return { ws: null, release: () => {} };
    });

    mockFetchCouncil.mockImplementation(async (srv: string, sessionName: string) => ({
      serverId: srv,
      sessionName,
      maxAdvisors: 5,
      config: srv === 'srv-A' ? makeConfig('blind') : { slots: [], updatedAt: 500 },
    }));

    function CrossServerHarness({ servers }: { servers: string[] }) {
      useAdvisoryCouncilServerSync({
        serverIds: servers,
        selectedServerId: 'srv-A',
        fallbackWs: wsA,
        resolveServerWs: (srvId) => (srvId === 'srv-A' ? wsA : null),
        acquireServerWs,
        accountUserId: 'u1',
      });
      return (
        <div>
          <OpcDepartmentCouncilSummary unitId="u_a" serverId="srv-A" sessionName="deck_a_brain" accountUserId="u1" isOnline />
          {servers.includes('srv-B') && (
            <OpcDepartmentCouncilSummary unitId="u_b" serverId="srv-B" sessionName="deck_b_brain" accountUserId="u1" isOnline />
          )}
        </div>
      );
    }

    const view = render(<CrossServerHarness servers={['srv-A', 'srv-B']} />);
    await waitFor(() => {
      expect(view.getByTestId('opc-dept-council-u_a').getAttribute('data-visibility')).toBe('blind');
      expect(acquireServerWs).toHaveBeenCalledWith('srv-B');
      expect(listenersB.size).toBe(1);
    });
    expect(view.queryByTestId('opc-dept-council-u_b')).toBeNull();

    // Broadcast on B adding 3 seats -> ONLY B updates, A untouched.
    act(() => {
      for (const cb of listenersB) {
        cb({
          type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
          serverId: 'srv-B',
          sessionName: 'deck_b_brain',
          config: { ...makeConfig('public'), updatedAt: 1500 },
        });
      }
    });
    await waitFor(() => {
      expect(view.getByTestId('opc-dept-council-u_b').getAttribute('data-visibility')).toBe('public');
      expect(view.getByTestId('opc-dept-council-u_b').getAttribute('data-seat-count')).toBe('3');
    });
    expect(view.getByTestId('opc-dept-council-u_a').getAttribute('data-visibility')).toBe('blind');

    // Broadcast on B clearing seats -> ONLY B disappears.
    act(() => {
      for (const cb of listenersB) {
        cb({
          type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
          serverId: 'srv-B',
          sessionName: 'deck_b_brain',
          config: { slots: [], updatedAt: 2000 },
        });
      }
    });
    await waitFor(() => {
      expect(view.queryByTestId('opc-dept-council-u_b')).toBeNull();
    });
    expect(view.getByTestId('opc-dept-council-u_a').getAttribute('data-seat-count')).toBe('3');

    // Removing srv-B releases the lazily acquired WS connection cleanly.
    view.rerender(<CrossServerHarness servers={['srv-A']} />);
    await waitFor(() => {
      expect(releaseB).toHaveBeenCalledTimes(1);
      expect(listenersB.size).toBe(0);
    });
  });

  it('aborts secondary calibration GET on last unmount (zero late writeback) and cleanly re-hydrates on reopen', async () => {
    const requests: Array<{ resolve: (v: unknown) => void; signal?: AbortSignal }> = [];
    mockFetchCouncil.mockImplementation((_srv: string, _sess: string, _relay: string | null, opts?: { signal?: AbortSignal }) => (
      new Promise((resolve) => {
        requests.push({ resolve, signal: opts?.signal });
      })
    ));

    let resolveAcquire!: (val: { ws: { connected: boolean; onMessage: () => () => void }; release: () => void }) => void;
    const acquireServerWs = vi.fn(() => new Promise<{ ws: { connected: boolean; onMessage: () => () => void }; release: () => void }>((resolve) => {
      resolveAcquire = resolve;
    }));

    function CalibrationUnmountHarness() {
      useAdvisoryCouncilServerSync({
        serverIds: ['srv-B'],
        selectedServerId: 'srv-A',
        resolveServerWs: () => null,
        acquireServerWs,
        accountUserId: 'u1',
      });
      return <OpcDepartmentCouncilSummary unitId="u_b" serverId="srv-B" sessionName="deck_b_brain" accountUserId="u1" isOnline />;
    }

    const view = render(<CalibrationUnmountHarness />);
    expect(requests).toHaveLength(1);

    // First GET resolves with updatedAt=1.
    await act(async () => {
      requests[0]!.resolve({ serverId: 'srv-B', sessionName: 'deck_b_brain', maxAdvisors: 5, config: { slots: [], updatedAt: 1 } });
      await Promise.resolve();
    });

    // Lazy WS connects -> triggers secondary calibration GET (#2).
    await act(async () => {
      resolveAcquire({ ws: { connected: true, onMessage: () => () => {} }, release: () => {} });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(requests[1]?.signal?.aborted).toBe(false);

    // Unmount entire dashboard while calibration GET #2 is in flight -> MUST abort #2.
    view.unmount();
    expect(requests[1]?.signal?.aborted).toBe(true);

    // Late updatedAt=2 response MUST NOT overwrite the earlier updatedAt=1 snapshot or poison hydratedKeys.
    await act(async () => {
      requests[1]!.resolve({ serverId: 'srv-B', sessionName: 'deck_b_brain', maxAdvisors: 5, config: { ...makeConfig('public'), updatedAt: 2 } });
      await Promise.resolve();
    });
    const afterLate = getAdvisoryCouncilConfig('deck_b_brain', { serverId: 'srv-B', accountUserId: 'u1' });
    expect(afterLate?.updatedAt).toBe(1);
    expect(afterLate?.slots).toEqual([]);

    // Reopen panel -> MUST issue fresh GET #3 and display updated state.
    const viewReopen = render(<CalibrationUnmountHarness />);
    await waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    await act(async () => {
      requests[2]!.resolve({ serverId: 'srv-B', sessionName: 'deck_b_brain', maxAdvisors: 5, config: { ...makeConfig('public'), updatedAt: 3 } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(viewReopen.getByTestId('opc-dept-council-u_b').getAttribute('data-visibility')).toBe('public');
    });
  });

  it('queues one bounded calibration GET when lazy WS or delayed direct WS attaches while initial GET is still in flight', async () => {
    const requests: Array<{ resolve: (v: unknown) => void; signal?: AbortSignal }> = [];
    mockFetchCouncil.mockImplementation((_srv: string, _sess: string, _relay: string | null, opts?: { signal?: AbortSignal }) => (
      new Promise((resolve) => {
        requests.push({ resolve, signal: opts?.signal });
      })
    ));

    let resolveAcquire!: (val: { ws: { connected: boolean; onMessage: () => () => void }; release: () => void }) => void;
    const acquireServerWs = vi.fn(() => new Promise<{ ws: { connected: boolean; onMessage: () => () => void }; release: () => void }>((resolve) => {
      resolveAcquire = resolve;
    }));

    function GapHarness() {
      useAdvisoryCouncilServerSync({
        serverIds: ['srv-B'],
        selectedServerId: 'srv-A',
        resolveServerWs: () => null,
        acquireServerWs,
        accountUserId: 'u1',
      });
      return <OpcDepartmentCouncilSummary unitId="u_b" serverId="srv-B" sessionName="deck_b_brain" accountUserId="u1" isOnline />;
    }

    const view = render(<GapHarness />);
    expect(requests).toHaveLength(1);

    // Server updates v1 -> v2 BEFORE WS finishes attaching, while initial GET (v1) is still pending.
    await act(async () => {
      resolveAcquire({ ws: { connected: true, onMessage: () => () => {} }, release: () => {} });
      await Promise.resolve();
    });
    // Still only 1 GET in flight (did not cancel or double-issue).
    expect(requests).toHaveLength(1);

    // Stale initial GET resolves with empty v1 -> MUST trigger exactly 1 bounded follow-up calibration GET (#2).
    await act(async () => {
      requests[0]!.resolve({ serverId: 'srv-B', sessionName: 'deck_b_brain', maxAdvisors: 5, config: { slots: [], updatedAt: 1 } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(requests).toHaveLength(2);
    });

    // Calibration GET #2 returns v2 with 3 seats (no extra WS broadcast!) -> card MUST display v2.
    await act(async () => {
      requests[1]!.resolve({ serverId: 'srv-B', sessionName: 'deck_b_brain', maxAdvisors: 5, config: { ...makeConfig('blind'), updatedAt: 2 } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.getByTestId('opc-dept-council-u_b').getAttribute('data-seat-count')).toBe('3');
      expect(view.getByTestId('opc-dept-council-u_b').getAttribute('data-visibility')).toBe('blind');
    });
    // Bounded: no extra GET #3.
    expect(requests).toHaveLength(2);
  });

  it('localizes built-in English role labels in Japanese while keeping custom labels verbatim and skips offline hydration', () => {
    currentTestLocale = 'ja';
    const rendered = render(
      <OpcCouncilSeatChips config={makeConfig('blind')} testIdPrefix="opc-ja" />,
    );
    const text = rendered.getByTestId('opc-ja').textContent ?? '';
    expect(text).toContain('設計アドバイザー');
    expect(text).toContain('リスク管理');
    expect(text).toContain('自定义审校官');
    expect(text).not.toContain('Architecture Advisor');

    const offline = render(
      <OpcDepartmentCouncilSummary
        unitId="u_off"
        serverId="srv-1"
        sessionName="deck_off_brain"
        accountUserId="u1"
        isOnline={false}
      />,
    );
    expect(mockFetchCouncil).not.toHaveBeenCalled();
    expect(offline.queryByTestId('opc-dept-council-u_off')).toBeNull();
  });

  it('keeps all 7 locales populated with councilSummary keys and updated 6 blueprint hq.identity entries', () => {
    const locales = [
      ['en', en],
      ['zh-CN', zhCN],
      ['zh-TW', zhTW],
      ['es', es],
      ['ru', ru],
      ['ja', ja],
      ['ko', ko],
    ] as const;
    const blueprints = [
      'foreignTradeSoho',
      'ecommerceStore',
      'contentMedia',
      'consultingAgency',
      'indieSaas',
      'generalOwner',
    ] as const;
    const summaryKeys = ['title', 'seatCount', 'blindMode', 'publicMode', 'active', 'empty', 'loading'] as const;

    for (const [name, dict] of locales) {
      const opcHub = (dict as { opcHub?: Record<string, unknown> }).opcHub ?? {};
      const councilSummary = opcHub.councilSummary as Record<string, string> | undefined;
      expect(councilSummary, `${name} missing opcHub.councilSummary`).toBeTruthy();
      for (const k of summaryKeys) {
        expect(typeof councilSummary?.[k] === 'string' && councilSummary[k].trim().length > 0, `${name} missing councilSummary.${k}`).toBe(true);
      }

      const orgUnits = (dict as { orgUnits?: Record<string, unknown> }).orgUnits ?? {};
      const bpRoot = (orgUnits.blueprints ?? {}) as Record<string, { nodes?: { hq?: { identity?: string } } }>;
      for (const bp of blueprints) {
        const idText = bpRoot[bp]?.nodes?.hq?.identity ?? '';
        expect(idText.trim().length, `${name} empty hq.identity for ${bp}`).toBeGreaterThan(20);
        expect(idText, `${name} ${bp} hq.identity missing blind-vote council wording`).toMatch(
          /(Advisory Council|参谋团|參謀團|Consejo Asesor|Совет.*советников|参謀団|참모단)/iu,
        );
      }
    }
  });
});
