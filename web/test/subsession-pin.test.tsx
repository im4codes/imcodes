/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/preact';
import { DAEMON_COMMAND_TYPES } from '@shared/daemon-command-types.js';
import { SUBSESSION_PIN_WIRE_MSG } from '@shared/subsession-pin.js';
import en from '../src/i18n/locales/en.json';
import es from '../src/i18n/locales/es.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';
import ru from '../src/i18n/locales/ru.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';

const mockPatchSubSession = vi.fn();
vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    patchSubSession: (...args: unknown[]) => mockPatchSubSession(...args),
  };
});

import {
  applySubSessionPinWireUpdate,
  computeEffectivePinnedSubSessionIds,
  createIncognitoPinAckWaiter,
  findAlreadyPinnedLegacySubSessions,
  findLegacySubSessionsToMigrate,
  persistSubSessionPinChange,
  removeSubSessionPinFromLegacy,
  resolveIncognitoPinAck,
  rollbackSubSessionPinOnly,
  type IncognitoPinAckWaiterMap,
  type SubSessionPinCandidate,
} from '../src/subsession-pin-sync.js';
import { mergeLoadedSubSession, type SubSession } from '../src/hooks/useSubSessions.js';
import { useSubSessionPinSync } from '../src/hooks/useSubSessionPinSync.js';

describe('web/src/subsession-pin-sync (P0-5, P0-6, P0-7, P0-8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('separates owner/admin authoritative pin view from local-only member/share view and detects stale legacy keys', () => {
    const subs: SubSessionPinCandidate[] = [
      { id: 'a1', sessionName: 'deck_sub_a1', state: 'idle', transportConfig: { pinned: true } },
      { id: 'b2', sessionName: 'deck_sub_b2', state: 'idle', transportConfig: null },
      { id: 'c3', sessionName: 'deck_sub_c3', state: 'stopped', transportConfig: null },
      { id: 'i4', sessionName: 'deck_sub_i4', state: 'idle', incognito: true, transportConfig: null },
    ];
    // Owner/admin unions authoritative transportConfig.pinned + resolved legacy keys (canonical ids only)
    const ownerEffective = computeEffectivePinnedSubSessionIds(subs, ['b2', 'deck_sub_c3'], { useAuthoritativeTransportConfig: true });
    expect(ownerEffective.has('a1')).toBe(true);
    expect(ownerEffective.has('deck_sub_a1')).toBe(false);
    expect(ownerEffective.has('b2')).toBe(true);
    expect(ownerEffective.has('c3')).toBe(true);

    // P0-8: regular member / share viewer uses ONLY local preference
    const memberEffective = computeEffectivePinnedSubSessionIds(subs, ['b2'], { useAuthoritativeTransportConfig: false });
    expect(memberEffective.has('a1')).toBe(false);
    expect(memberEffective.has('b2')).toBe(true);

    // P0-7: already-pinned DB rows with lingering legacy keys are cleaned; incognito & stopped skipped from migration
    expect(findAlreadyPinnedLegacySubSessions(subs, ['deck_sub_a1', 'b2']).map((s) => s.id)).toEqual(['a1']);
    expect(findLegacySubSessionsToMigrate(subs, ['b2', 'deck_sub_c3', 'i4']).map((s) => s.id)).toEqual(['b2']);
    expect(removeSubSessionPinFromLegacy(['a1', 'deck_sub_a1', 'keep1'], 'a1')).toEqual(['keep1']);
  });

  it('P0-5: sends atomic field-level { pinned } PATCH, preserves siblings on rollback, and guards against newer WS/GET versions', async () => {
    mockPatchSubSession.mockResolvedValue({
      ok: true,
      transportConfig: { uiLocale: 'ja', pinned: true },
      transportConfigVersion: 12,
    });
    const res = await persistSubSessionPinChange({
      serverId: 'srv-1',
      sub: { id: 'n1', sessionName: 'deck_sub_n1', transportConfig: { uiLocale: 'en' } },
      pinned: true,
      relayOrigin: null,
      ws: null,
    });
    expect(res).toEqual({ ok: true, confirmed: true, transportConfig: { uiLocale: 'ja', pinned: true }, transportConfigVersion: 12 });
    expect(mockPatchSubSession).toHaveBeenCalledWith('srv-1', 'n1', { pinned: true });

    // P0-D: old server bare { ok: true } without authoritative transportConfig/version is confirmed=false
    mockPatchSubSession.mockResolvedValueOnce({ ok: true });
    const oldServerRes = await persistSubSessionPinChange({
      serverId: 'srv-1',
      sub: { id: 'n1', sessionName: 'deck_sub_n1', transportConfig: null },
      pinned: true,
      relayOrigin: null,
      ws: null,
    });
    expect(oldServerRes).toEqual({ ok: true, confirmed: false });

    // Rollback keeps newer sibling uiLocale='ja'
    const concurrent: SubSessionPinCandidate[] = [
      { id: 'n1', sessionName: 'deck_sub_n1', sessionInstanceId: 'inst-1', transportConfig: { uiLocale: 'ja', pinned: true }, transportConfigVersion: 5 },
    ];
    expect(rollbackSubSessionPinOnly(concurrent, {
      subId: 'n1',
      expectedInstanceId: 'inst-1',
      opSeq: 1,
      latestOpSeq: 1,
      baseVersion: 5,
      prevPinned: false,
    })[0]?.transportConfig).toEqual({ uiLocale: 'ja' });

    // Rollback skipped when newer committed transportConfigVersion arrived
    const newerVersion: SubSessionPinCandidate[] = [
      { id: 'n1', sessionName: 'deck_sub_n1', sessionInstanceId: 'inst-1', transportConfig: { uiLocale: 'ja', pinned: true }, transportConfigVersion: 7 },
    ];
    expect(rollbackSubSessionPinOnly(newerVersion, {
      subId: 'n1',
      expectedInstanceId: 'inst-1',
      opSeq: 1,
      latestOpSeq: 1,
      baseVersion: 5,
      prevPinned: false,
    })[0]?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });

    // Rollback skipped when superseded by newer opSeq
    expect(rollbackSubSessionPinOnly(concurrent, {
      subId: 'n1',
      expectedInstanceId: 'inst-1',
      opSeq: 1,
      latestOpSeq: 2,
      baseVersion: 5,
      prevPinned: false,
    })[0]?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });

    // Late GET with older transportConfigVersion does NOT overwrite newer WS config
    const existing = {
      id: 'n1',
      serverId: 'srv-1',
      sessionName: 'deck_sub_n1',
      type: 'claude-code-sdk',
      state: 'idle',
      createdAt: 1,
      transportConfig: { uiLocale: 'ja', pinned: true },
      transportConfigVersion: 10,
    } as SubSession;
    const merged = mergeLoadedSubSession({
      id: 'n1',
      serverId: 'srv-1',
      type: 'claude-code-sdk',
      createdAt: 1,
      transportConfig: { uiLocale: 'en', pinned: false },
      transportConfigVersion: 8,
    }, existing);
    expect(merged.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });
    expect(merged.transportConfigVersion).toBe(10);
  });

  it('P0-C: incognito fails when sendChecked returns false (CLOSING socket) or ack rejects', async () => {
    const downRes = await persistSubSessionPinChange({
      serverId: 'srv-1',
      sub: { id: 'i1', sessionName: 'deck_sub_i1', incognito: true, transportConfig: { uiLocale: 'en' } },
      pinned: true,
      relayOrigin: null,
      ws: { connected: false, send: vi.fn(), sendChecked: () => false } as never,
    });
    expect(downRes).toEqual({ ok: false, confirmed: false, error: 'ws_unavailable' });

    const closingRes = await persistSubSessionPinChange({
      serverId: 'srv-1',
      sub: { id: 'i1', sessionName: 'deck_sub_i1', incognito: true, transportConfig: { uiLocale: 'en' } },
      pinned: true,
      relayOrigin: null,
      ws: { connected: true, send: vi.fn(), sendChecked: () => false } as never,
    });
    expect(closingRes).toEqual({ ok: false, confirmed: false, error: 'ws_unavailable' });

    const failAckRes = await persistSubSessionPinChange({
      serverId: 'srv-1',
      sub: { id: 'i1', sessionName: 'deck_sub_i1', incognito: true, transportConfig: { uiLocale: 'en' } },
      pinned: true,
      relayOrigin: null,
      ws: { connected: true, send: vi.fn(), sendChecked: () => true } as never,
      waitForIncognitoAck: async () => ({ ok: false, error: 'daemon_unavailable' }),
    });
    expect(failAckRes).toEqual({ ok: false, confirmed: false, error: 'daemon_unavailable' });

    const sent: Array<Record<string, unknown>> = [];
    const upRes = await persistSubSessionPinChange({
      serverId: 'srv-1',
      sub: { id: 'i1', sessionName: 'deck_sub_i1', incognito: true, transportConfig: { uiLocale: 'en' } },
      pinned: true,
      relayOrigin: null,
      ws: { connected: true, send: vi.fn(), sendChecked: (msg: object) => { sent.push(msg as Record<string, unknown>); return true; } } as never,
      waitForIncognitoAck: async () => ({ ok: true }),
    });
    expect(upRes).toEqual({ ok: true, confirmed: true });
    expect(mockPatchSubSession).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: 'i1',
      sessionName: 'deck_sub_i1',
      pinned: true,
      transportConfig: { uiLocale: 'en', pinned: true },
    });
    expect(typeof sent[0]?.pinOpId).toBe('string');

    // Round 4 P0-1 & P0-3: waiter ignores mismatched session identity and rejects applied-state mismatch
    const waiters: IncognitoPinAckWaiterMap = new Map();
    const waitPromise = createIncognitoPinAckWaiter(waiters, {
      subId: 'i1',
      sessionName: 'deck_sub_i1',
      expectedPinned: false,
    }, 2000)('op_scoped_1');
    // Wrong session with same pinOpId must NOT consume waiter.
    resolveIncognitoPinAck(waiters, {
      id: 'i2',
      sessionName: 'deck_sub_i2',
      pinOpId: 'op_scoped_1',
      pinned: false,
      incognito: true,
      ok: true,
    });
    expect(waiters.size).toBe(1);
    // Matching session returning pinned=true when expected false must fail with pin_state_mismatch.
    resolveIncognitoPinAck(waiters, {
      id: 'i1',
      sessionName: 'deck_sub_i1',
      pinOpId: 'op_scoped_1',
      pinned: true,
      incognito: true,
      ok: true,
      transportConfig: { uiLocale: 'en', pinned: true },
    });
    expect(await waitPromise).toEqual({
      ok: false,
      error: 'pin_state_mismatch',
      pinned: true,
      transportConfig: { uiLocale: 'en', pinned: true },
    });
    expect(waiters.size).toBe(0);

    const mismatchRes = await persistSubSessionPinChange({
      serverId: 'srv-1',
      sub: { id: 'i1', sessionName: 'deck_sub_i1', incognito: true, transportConfig: { uiLocale: 'en', pinned: true } },
      pinned: false,
      relayOrigin: null,
      ws: { connected: true, send: vi.fn(), sendChecked: () => true } as never,
      waitForIncognitoAck: async () => ({ ok: true, pinned: true, transportConfig: { uiLocale: 'en', pinned: true } }),
    });
    expect(mismatchRes).toEqual({
      ok: false,
      confirmed: false,
      error: 'pin_state_mismatch',
      transportConfig: { uiLocale: 'en', pinned: true },
    });
  });

  it('applies targeted subsession.pin_updated frames for DB-backed and incognito rows', () => {
    const prev: SubSessionPinCandidate[] = [
      { id: 'n1', sessionName: 'deck_sub_n1', transportConfig: { uiLocale: 'en' }, transportConfigVersion: 5 },
      { id: 'i1', sessionName: 'deck_sub_i1', incognito: true, transportConfig: { uiLocale: 'ja' }, transportConfigVersion: 1 },
    ];
    const r1 = applySubSessionPinWireUpdate(
      prev,
      { type: SUBSESSION_PIN_WIRE_MSG.UPDATED, id: 'n1', sessionName: 'deck_sub_n1', pinned: true, transportConfig: { uiLocale: 'en', pinned: true }, transportConfigVersion: 6 },
      (_e, inc) => ({ transportConfig: inc.transportConfig ?? null, transportConfigVersion: Number(inc.transportConfigVersion) }),
    );
    expect(r1.next[0]?.transportConfigVersion).toBe(6);

    const r2 = applySubSessionPinWireUpdate(
      prev,
      { type: SUBSESSION_PIN_WIRE_MSG.UPDATED, id: 'i1', sessionName: 'deck_sub_i1', pinned: true, transportConfig: { uiLocale: 'ja', pinned: true }, incognito: true },
      () => { throw new Error('incognito should bypass versioned DB merge'); },
    );
    expect(r2.next[1]?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });
    expect(r2.update?.incognito).toBe(true);

    // P0-E: unloaded incognito row preserves incognito=true on wire update
    const unloaded = applySubSessionPinWireUpdate(
      prev,
      { type: SUBSESSION_PIN_WIRE_MSG.UPDATED, id: 'missing_inc', sessionName: 'deck_sub_missing_inc', pinned: false, incognito: true },
      () => { throw new Error('should not merge unloaded'); },
    );
    expect(unloaded.update).toMatchObject({ id: 'missing_inc', pinned: false, incognito: true });

    // Round 5 P0: unapplied failure (timeout / disconnect / negative ACK — both new applied:false
    // and legacy ok:false carrying stale prevConfig) NEVER overwrites committed incognito state!
    const committedInc: SubSessionPinCandidate[] = [
      { id: 'i1', sessionName: 'deck_sub_i1', incognito: true, transportConfig: { uiLocale: 'ja', pinned: true } },
    ];
    const unappliedNew = applySubSessionPinWireUpdate(
      committedInc,
      { type: SUBSESSION_PIN_WIRE_MSG.UPDATED, id: 'i1', sessionName: 'deck_sub_i1', incognito: true, ok: false, applied: false, error: 'pin_ack_timeout', pinOpId: 'retry_op_1' },
      () => { throw new Error('should not merge unapplied failure'); },
    );
    expect(unappliedNew.next).toBe(committedInc);
    expect(unappliedNew.next[0]?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });
    expect(unappliedNew.update).toMatchObject({ id: 'i1', ok: false, applied: false, error: 'pin_ack_timeout', pinOpId: 'retry_op_1' });

    const unappliedLegacy = applySubSessionPinWireUpdate(
      committedInc,
      { type: SUBSESSION_PIN_WIRE_MSG.UPDATED, id: 'i1', sessionName: 'deck_sub_i1', incognito: true, ok: false, error: 'pin_ack_timeout', pinned: false, transportConfig: { uiLocale: 'en' }, pinOpId: 'retry_op_1' },
      () => { throw new Error('should not merge legacy unapplied failure'); },
    );
    expect(unappliedLegacy.next).toBe(committedInc);
    expect(unappliedLegacy.next[0]?.transportConfig).toEqual({ uiLocale: 'ja', pinned: true });

    // Applied state mismatch (ok:false, applied:true, error:'pin_state_mismatch') MUST still sync daemon truth!
    const mismatchApplied = applySubSessionPinWireUpdate(
      committedInc,
      { type: SUBSESSION_PIN_WIRE_MSG.UPDATED, id: 'i1', sessionName: 'deck_sub_i1', incognito: true, ok: false, applied: true, error: 'pin_state_mismatch', pinned: false, transportConfig: { uiLocale: 'ko' }, pinOpId: 'mm_1' },
      () => { throw new Error('incognito bypasses versioned merge'); },
    );
    expect(mismatchApplied.next[0]?.transportConfig).toEqual({ uiLocale: 'ko' });
  });

  it('ships all new sub-session pin i18n keys across all 7 locales', () => {
    const requiredKeys = [
      'pinned',
      'pinned_excludes_pairs',
      'pin_excludes_pairs_hint',
      'unpin_allows_pairs_hint',
      'pin_save_failed',
    ] as const;
    for (const [locale, dict] of [
      ['en', en],
      ['es', es],
      ['ja', ja],
      ['ko', ko],
      ['ru', ru],
      ['zh-CN', zhCN],
      ['zh-TW', zhTW],
    ] as const) {
      for (const key of requiredKeys) {
        const val = (dict.session as Record<string, unknown>)[key];
        expect(typeof val, `${locale}.session.${key}`).toBe('string');
        expect(String(val).trim().length, `${locale}.session.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('P0-7 & P0-8: useSubSessionPinSync cleans stale legacy keys after hydration, never writes prefs for incognito, and keeps failed migrations retryable', async () => {
    const subs: SubSessionPinCandidate[] = [
      { id: 'a1', sessionName: 'deck_sub_a1', state: 'idle', transportConfig: { pinned: true } },
      { id: 'b2', sessionName: 'deck_sub_b2', state: 'idle', transportConfig: null },
      { id: 'i3', sessionName: 'deck_sub_i3', state: 'idle', incognito: true, transportConfig: null },
    ];
    let legacyArr = ['a1', 'deck_sub_a1', 'b2'];
    const setLegacyPinnedArr = vi.fn((updater: string[] | ((prev: string[]) => string[])) => {
      legacyArr = typeof updater === 'function' ? updater(legacyArr) : updater;
    });
    const setSubSessionPinned = vi.fn(async (id: string) => (
      id === 'b2' ? { ok: false, confirmed: false, error: 'http_500' } : { ok: true, confirmed: true }
    ));
    const rawRef = { current: subs };

    // Before hydration, NO cleanup or migration fires.
    const { result, rerender } = renderHook(
      (props: { hydrated: boolean; loaded: boolean }) => useSubSessionPinSync({
        serverId: 'srv-1',
        subSessions: subs,
        rawSubSessions: subs,
        rawSubSessionsRef: rawRef,
        subSessionsAuthoritativelyLoaded: props.loaded,
        canPersistSubSessionPin: true,
        legacyPinnedArr: legacyArr,
        legacyPinnedHydrated: props.hydrated,
        setLegacyPinnedArr,
        setSubSessionPinned,
      }),
      { initialProps: { hydrated: false, loaded: true } },
    );
    expect(setLegacyPinnedArr).not.toHaveBeenCalled();
    expect(setSubSessionPinned).not.toHaveBeenCalled();

    // Once both hydrated + authoritatively loaded: cleans a1 & deck_sub_a1; tries b2 (fails -> kept retryable).
    rerender({ hydrated: true, loaded: true });
    await waitFor(() => {
      expect(setSubSessionPinned).toHaveBeenCalledWith('b2', true);
    });
    expect(legacyArr).toEqual(['b2']);

    // Incognito toggle NEVER writes synced preference!
    setLegacyPinnedArr.mockClear();
    setSubSessionPinned.mockClear();
    await act(async () => {
      result.current.togglePinnedSubSession('i3');
    });
    expect(setSubSessionPinned).toHaveBeenCalledWith('i3', true);
    expect(setLegacyPinnedArr).not.toHaveBeenCalled();

    // Regular member (canPersistSubSessionPin=false): toggles ONLY local preference, zero server PATCH calls.
    setLegacyPinnedArr.mockClear();
    setSubSessionPinned.mockClear();
    const memberHook = renderHook(() => useSubSessionPinSync({
      serverId: 'srv-1',
      subSessions: subs,
      rawSubSessions: subs,
      rawSubSessionsRef: rawRef,
      subSessionsAuthoritativelyLoaded: true,
      canPersistSubSessionPin: false,
      legacyPinnedArr: ['deck_sub_a1'],
      legacyPinnedHydrated: true,
      setLegacyPinnedArr,
      setSubSessionPinned,
    }));
    expect(memberHook.result.current.pinnedSubSessionIds.has('a1')).toBe(true);
    expect(memberHook.result.current.pinnedSubSessionIds.has('deck_sub_a1')).toBe(false);
    await act(async () => {
      memberHook.result.current.togglePinnedSubSession('a1');
    });
    expect(setSubSessionPinned).not.toHaveBeenCalled();
    expect(setLegacyPinnedArr).toHaveBeenCalled();

    // P0-E: owner's remote unpin does NOT clear regular member's personal preference;
    // unloaded incognito unpin does NOT trigger preference writes even for owner!
    setLegacyPinnedArr.mockClear();
    await act(async () => {
      memberHook.result.current.handleRemotePinUpdated({
        id: 'a1',
        sessionName: 'deck_sub_a1',
        pinned: false,
        incognito: false,
      });
    });
    expect(setLegacyPinnedArr).not.toHaveBeenCalled();

    setLegacyPinnedArr.mockClear();
    await act(async () => {
      result.current.handleRemotePinUpdated({
        id: 'missing_inc',
        sessionName: 'deck_sub_missing_inc',
        pinned: false,
        incognito: true,
      });
    });
    expect(setLegacyPinnedArr).not.toHaveBeenCalled();
  });

  it('P0-D: stateful optimistic pinned:true during slow failing PATCH never deletes legacy key', async () => {
    let resolvePatch!: (res: { ok: boolean; confirmed: boolean; error?: string }) => void;
    let legacyArr = ['b2'];
    const setLegacyPinnedArr = vi.fn((updater: string[] | ((prev: string[]) => string[])) => {
      legacyArr = typeof updater === 'function' ? updater(legacyArr) : updater;
    });
    const baseSubs: SubSessionPinCandidate[] = [
      { id: 'b2', sessionName: 'deck_sub_b2', state: 'idle', transportConfig: null },
    ];
    const optimisticSubs: SubSessionPinCandidate[] = [
      { id: 'b2', sessionName: 'deck_sub_b2', state: 'idle', transportConfig: { pinned: true } },
    ];
    const rawRef = { current: baseSubs };
    const setSubSessionPinned = vi.fn(() => new Promise<{ ok: boolean; confirmed: boolean; error?: string }>((resolve) => {
      resolvePatch = resolve;
    }));
    const { rerender } = renderHook(
      (props: { subs: SubSessionPinCandidate[] }) => useSubSessionPinSync({
        serverId: 'srv-1',
        subSessions: props.subs,
        rawSubSessions: props.subs,
        rawSubSessionsRef: rawRef,
        subSessionsAuthoritativelyLoaded: true,
        canPersistSubSessionPin: true,
        legacyPinnedArr: legacyArr,
        legacyPinnedHydrated: true,
        setLegacyPinnedArr,
        setSubSessionPinned,
      }),
      { initialProps: { subs: baseSubs } },
    );
    await waitFor(() => {
      expect(setSubSessionPinned).toHaveBeenCalledWith('b2', true);
    });
    // Simulate optimistic state arriving BEFORE PATCH settles
    rerender({ subs: optimisticSubs });
    expect(legacyArr).toEqual(['b2']);
    expect(setLegacyPinnedArr).not.toHaveBeenCalled();

    // Now PATCH fails -> legacy key MUST remain intact and no tight retry loop occurs
    await act(async () => {
      resolvePatch({ ok: false, confirmed: false, error: 'http_500' });
    });
    rerender({ subs: baseSubs });
    expect(legacyArr).toEqual(['b2']);
    expect(setSubSessionPinned).toHaveBeenCalledTimes(1);

    // P0-D (auditor counterexample): old-server bare { ok: true, confirmed: false } followed by
    // rerender with optimistic pinned:true MUST still preserve legacy key ['b2']!
    let resolveOldPatch!: (res: { ok: boolean; confirmed: boolean; error?: string }) => void;
    let oldLegacy = ['b2'];
    const setOldLegacy = vi.fn((updater: string[] | ((prev: string[]) => string[])) => {
      oldLegacy = typeof updater === 'function' ? updater(oldLegacy) : updater;
    });
    const setOldPin = vi.fn(() => new Promise<{ ok: boolean; confirmed: boolean; error?: string }>((resolve) => {
      resolveOldPatch = resolve;
    }));
    const oldHook = renderHook(
      (props: { subs: SubSessionPinCandidate[] }) => useSubSessionPinSync({
        serverId: 'srv-old',
        subSessions: props.subs,
        rawSubSessions: props.subs,
        rawSubSessionsRef: { current: props.subs },
        subSessionsAuthoritativelyLoaded: true,
        canPersistSubSessionPin: true,
        legacyPinnedArr: oldLegacy,
        legacyPinnedHydrated: true,
        setLegacyPinnedArr: setOldLegacy,
        setSubSessionPinned: setOldPin,
      }),
      { initialProps: { subs: baseSubs } },
    );
    await waitFor(() => {
      expect(setOldPin).toHaveBeenCalledWith('b2', true);
    });
    await act(async () => {
      resolveOldPatch({ ok: true, confirmed: false });
    });
    oldHook.rerender({ subs: [...optimisticSubs] });
    oldHook.rerender({ subs: [...optimisticSubs] });
    expect(oldLegacy).toEqual(['b2']);
    expect(setOldLegacy).not.toHaveBeenCalled();
    expect(setOldPin).toHaveBeenCalledTimes(1);
  });

  it('does not collide or delete another bare id when a sub-session id itself starts with deck_sub_', async () => {
    // Explicit (id, sessionName) must remove ONLY those exact two keys.
    expect(
      removeSubSessionPinFromLegacy(['abc'], 'deck_sub_abc', 'deck_sub_deck_sub_abc'),
    ).toEqual(['abc']);
    expect(
      removeSubSessionPinFromLegacy(
        ['abc', 'deck_sub_abc', 'deck_sub_deck_sub_abc'],
        'deck_sub_abc',
        'deck_sub_deck_sub_abc',
      ),
    ).toEqual(['abc']);
    // Normal sub-session still removes both bare id and full sessionName.
    expect(
      removeSubSessionPinFromLegacy(['abc', 'deck_sub_abc', 'other'], 'abc', 'deck_sub_abc'),
    ).toEqual(['other']);
    // Legacy single-arg caller still removes the derived alias.
    expect(removeSubSessionPinFromLegacy(['deck_sub_abc', 'other'], 'abc')).toEqual(['other']);
    expect(removeSubSessionPinFromLegacy(['abc', 'other'], 'deck_sub_abc')).toEqual(['other']);

    // Local-only togglePinnedSubSession for a member when bare 'abc' is already pinned
    // must pin 'deck_sub_abc' without deleting 'abc', then unpin only 'deck_sub_abc'.
    const bareSub: SubSessionPinCandidate = {
      id: 'abc',
      sessionName: 'deck_sub_abc',
      state: 'idle',
    };
    const prefixedSub: SubSessionPinCandidate = {
      id: 'deck_sub_abc',
      sessionName: 'deck_sub_deck_sub_abc',
      state: 'idle',
    };
    const subs = [bareSub, prefixedSub];
    let legacyArr = ['abc'];
    const setLegacyPinnedArr = vi.fn((updater: string[] | ((prev: string[]) => string[])) => {
      legacyArr = typeof updater === 'function' ? updater(legacyArr) : updater;
    });
    const setSubSessionPinned = vi.fn(async () => ({ ok: true, confirmed: true }));

    const { result, rerender } = renderHook(
      (props: { legacy: string[] }) => useSubSessionPinSync({
        serverId: 'srv-1',
        subSessions: subs,
        rawSubSessions: subs,
        rawSubSessionsRef: { current: subs },
        subSessionsAuthoritativelyLoaded: true,
        canPersistSubSessionPin: false,
        legacyPinnedArr: props.legacy,
        legacyPinnedHydrated: true,
        setLegacyPinnedArr,
        setSubSessionPinned,
      }),
      { initialProps: { legacy: legacyArr } },
    );

    act(() => {
      result.current.togglePinnedSubSession(prefixedSub.id, prefixedSub.sessionName);
    });
    expect(legacyArr).toEqual(['abc', 'deck_sub_abc']);

    rerender({ legacy: legacyArr });
    act(() => {
      result.current.togglePinnedSubSession(prefixedSub.id, prefixedSub.sessionName);
    });
    expect(legacyArr).toEqual(['abc']);
    expect(setSubSessionPinned).not.toHaveBeenCalled();

    // Even a 1-arg call targeting the exact id 'deck_sub_abc' prefers prefixedSub over bareSub.sessionName.
    legacyArr = ['abc', 'deck_sub_abc'];
    rerender({ legacy: legacyArr });
    act(() => {
      result.current.togglePinnedSubSession('deck_sub_abc');
    });
    expect(legacyArr).toEqual(['abc']);

    // Unpinning bareSub when BOTH ['abc', 'deck_sub_abc'] exist must keep prefixedSub's key 'deck_sub_abc'.
    legacyArr = ['abc', 'deck_sub_abc'];
    rerender({ legacy: legacyArr });
    act(() => {
      result.current.togglePinnedSubSession(bareSub.id, bareSub.sessionName);
    });
    expect(legacyArr).toEqual(['deck_sub_abc']);

    // Owner/admin authoritative regression (Round 2 P0):
    // A (id='abc', sessionName='deck_sub_abc', pinned=true) must NOT make
    // B (id='deck_sub_abc', sessionName='deck_sub_deck_sub_abc', pinned=false) look pinned,
    // and toggling B must send pinned=true for B.
    const authA: SubSessionPinCandidate = {
      id: 'abc',
      sessionName: 'deck_sub_abc',
      state: 'idle',
      transportConfig: { pinned: true },
    };
    const authB: SubSessionPinCandidate = {
      id: 'deck_sub_abc',
      sessionName: 'deck_sub_deck_sub_abc',
      state: 'idle',
      transportConfig: { pinned: false },
    };
    const authSubs = [authA, authB];
    const authEffective = computeEffectivePinnedSubSessionIds(authSubs, [], {
      useAuthoritativeTransportConfig: true,
    });
    expect([...authEffective]).toEqual(['abc']);
    expect(authEffective.has(authA.id)).toBe(true);
    expect(authEffective.has(authB.id)).toBe(false);

    // Legacy ownership helpers also obey exact-id precedence: 'deck_sub_abc' belongs to B, not A.
    expect(findAlreadyPinnedLegacySubSessions(authSubs, ['deck_sub_abc'])).toEqual([]);
    expect(findLegacySubSessionsToMigrate(authSubs, ['deck_sub_abc']).map((s) => s.id)).toEqual(['deck_sub_abc']);

    const ownerPatch = vi.fn(async () => ({ ok: true, confirmed: true }));
    const ownerLegacy = vi.fn();
    const ownerHook = renderHook(() => useSubSessionPinSync({
      serverId: 'srv-1',
      subSessions: authSubs,
      rawSubSessions: authSubs,
      rawSubSessionsRef: { current: authSubs },
      subSessionsAuthoritativelyLoaded: true,
      canPersistSubSessionPin: true,
      legacyPinnedArr: [],
      legacyPinnedHydrated: true,
      setLegacyPinnedArr: ownerLegacy,
      setSubSessionPinned: ownerPatch,
    }));
    expect(ownerHook.result.current.pinnedSubSessionIds.has(authA.id)).toBe(true);
    expect(ownerHook.result.current.pinnedSubSessionIds.has(authB.id)).toBe(false);
    await act(async () => {
      ownerHook.result.current.togglePinnedSubSession(authB.id, authB.sessionName);
    });
    expect(ownerPatch).toHaveBeenCalledTimes(1);
    expect(ownerPatch).toHaveBeenCalledWith('deck_sub_abc', true);

    // Round 4 P0-2: partial list receiving remote unpin for an unloaded row MUST still
    // remove that event's explicit legacy full-name key, while loaded colliding rows keep theirs.
    expect(
      removeSubSessionPinFromLegacy(
        ['deck_sub_abc', 'other'],
        'abc',
        'deck_sub_abc',
        [{ id: 'other', sessionName: 'deck_sub_other', state: 'idle' }],
      ),
    ).toEqual(['other']);
    // When colliding B (id='deck_sub_abc') IS loaded, unpinning unloaded A keeps B's key.
    expect(
      removeSubSessionPinFromLegacy(
        ['abc', 'deck_sub_abc'],
        'abc',
        'deck_sub_abc',
        [authB],
      ),
    ).toEqual(['deck_sub_abc']);

    const otherRow: SubSessionPinCandidate = { id: 'other', sessionName: 'deck_sub_other', state: 'idle' };
    const laterLoadedA: SubSessionPinCandidate = { id: 'abc', sessionName: 'deck_sub_abc', state: 'idle', transportConfig: { pinned: false } };
    let partialLegacy = ['deck_sub_abc', 'other'];
    const setPartialLegacy = vi.fn((updater: string[] | ((prev: string[]) => string[])) => {
      partialLegacy = typeof updater === 'function' ? updater(partialLegacy) : updater;
    });
    const partialHook = renderHook(
      (props: { subs: SubSessionPinCandidate[]; legacy: string[] }) => useSubSessionPinSync({
        serverId: 'srv-1',
        subSessions: props.subs,
        rawSubSessions: props.subs,
        rawSubSessionsRef: { current: props.subs },
        subSessionsAuthoritativelyLoaded: true,
        canPersistSubSessionPin: true,
        legacyPinnedArr: props.legacy,
        legacyPinnedHydrated: true,
        setLegacyPinnedArr: setPartialLegacy,
        setSubSessionPinned: vi.fn(async () => ({ ok: false, confirmed: false, error: 'defer_migration' })),
      }),
      { initialProps: { subs: [otherRow], legacy: partialLegacy } },
    );
    await act(async () => {
      partialHook.result.current.handleRemotePinUpdated({
        id: 'abc',
        sessionName: 'deck_sub_abc',
        pinned: false,
        incognito: false,
      });
    });
    expect(partialLegacy).toEqual(['other']);
    partialHook.rerender({ subs: [otherRow, laterLoadedA], legacy: partialLegacy });
    expect(partialHook.result.current.pinnedSubSessionIds.has('abc')).toBe(false);
    expect(findLegacySubSessionsToMigrate([otherRow, laterLoadedA], partialLegacy).map((s) => s.id)).toEqual(['other']);
  });
});
