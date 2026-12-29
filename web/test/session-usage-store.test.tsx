/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/preact';
import { useLayoutEffect, useState } from 'preact/hooks';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => String(opts?.defaultValue ?? key),
  }),
}));

import { UsageFooter } from '../src/components/UsageFooter.js';
import { useTimeline } from '../src/hooks/useTimeline.js';
import {
  SESSION_USAGE_NOTIFY_THROTTLE_MS,
  buildSessionUsageKey,
  clearSessionUsageScope,
  getSessionUsageSnapshot,
  ingestSessionUsageEvent,
  resetSessionUsageStoreForTests,
  resolveEffectiveSessionUsage,
  seedSessionUsageFromEvents,
  seedSessionUsageFromHistory,
  subscribeSessionUsage,
} from '../src/stores/session-usage-store.js';
import { extractLatestUsage, mergeUsageUpdate } from '../src/usage-data.js';
import { mergeTimelineEventsWithTextPriority } from '../../src/shared/timeline/merge.js';
import { runTimelineAccountCleanup } from '../src/timeline-account-cleanup.js';
import type { TimelineEvent, WsClient } from '../src/ws-client.js';

function makeUsageEvent(overrides: Partial<TimelineEvent> & { payload?: Record<string, unknown> }): TimelineEvent {
  return {
    eventId: overrides.eventId ?? `u-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: overrides.sessionId ?? 'deck_cd_brain',
    ts: overrides.ts ?? Date.now(),
    seq: overrides.seq ?? 1,
    epoch: overrides.epoch ?? 1,
    source: 'daemon',
    confidence: 'high',
    type: 'usage.update',
    payload: {
      inputTokens: 120_000,
      cacheTokens: 30_000,
      contextWindow: 1_000_000,
      model: 'gemini-3-pro',
      ...(overrides.payload ?? {}),
    },
    ...(overrides.summary !== undefined ? { summary: overrides.summary } : {}),
    ...(overrides.sessionInstanceId !== undefined ? { sessionInstanceId: overrides.sessionInstanceId } : {}),
    ...(overrides.runtimeEpoch !== undefined ? { runtimeEpoch: overrides.runtimeEpoch } : {}),
  } as TimelineEvent;
}

function makeMockWs(serverId: string, externalRelayOrigin: string | null = null) {
  let listener: ((msg: unknown) => void) | null = null;
  const ws = {
    connected: true,
    serverId,
    getServerId: () => serverId,
    getExternalRelayOrigin: () => externalRelayOrigin,
    onMessage: (cb: (msg: unknown) => void) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    },
    send: vi.fn(),
    sendTimelineSubscribe: vi.fn(),
    sendTimelineUnsubscribe: vi.fn(),
    sendTimelineHistoryRequest: vi.fn(),
    timelineSubscribe: vi.fn(),
    timelineUnsubscribe: vi.fn(),
    timelineHistoryRequest: vi.fn(),
    getAuthUserId: () => 'user-1',
    emit: (msg: unknown) => {
      listener?.(msg);
    },
  };
  return ws as unknown as WsClient & { emit: (msg: unknown) => void };
}

describe('session-usage-store & full-mode live context bar', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
        'requestAnimationFrame',
        'cancelAnimationFrame',
      ],
    });
    resetSessionUsageStoreForTests();
  });

  afterEach(() => {
    cleanup();
    resetSessionUsageStoreForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('keeps full-mode live usage.update visible in UsageFooter across 350 tool events without churning timelineEvents', () => {
    const ws = makeMockWs('srv-agy');
    let parentRenders = 0;
    let latestTimelineLen = 0;
    let timelineUsageCount = 0;

    function TestPane() {
      parentRenders += 1;
      const { events } = useTimeline('deck_agy_brain', ws, 'srv-agy', {
        isActiveSession: true,
        isVisible: true,
        subscriptionMode: 'full',
        sessionInstanceId: 'inst-1',
        runtimeEpoch: 'ep-1',
      });
      latestTimelineLen = events.length;
      timelineUsageCount = events.filter((e) => e.type === 'usage.update').length;
      return (
        <UsageFooter
          usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
          sessionName="deck_agy_brain"
          serverId="srv-agy"
          agentType="agy-sdk"
          visible={true}
          sessionInstanceId="inst-1"
          runtimeEpoch="ep-1"
        />
      );
    }

    const { container } = render(<TestPane />);
    const rendersAfterMount = parentRenders;

    // 1. Live full-mode usage.update (summary omitted/undefined) arrives.
    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: makeUsageEvent({
          eventId: 'u-live-1',
          sessionId: 'deck_agy_brain',
          ts: 1_000,
          seq: 1,
          sessionInstanceId: 'inst-1',
          runtimeEpoch: 'ep-1',
          payload: {
            inputTokens: 150_000,
            cacheTokens: 50_000,
            contextWindow: 1_000_000,
            model: 'gemini-3-pro',
            streaming: true,
          },
        }),
      });
    });

    // Must NOT push full-mode usage.update into timelineEvents or re-render parent!
    expect(timelineUsageCount).toBe(0);
    expect(parentRenders).toBe(rendersAfterMount);
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('200k / 1M (20%)');

    // 2. Burst 350 tool.call / tool.result events (larger than default 300-event window).
    act(() => {
      for (let i = 0; i < 350; i += 1) {
        ws.emit({
          type: 'timeline.event',
          event: {
            eventId: `tool-${i}`,
            sessionId: 'deck_agy_brain',
            ts: 2_000 + i,
            seq: 2 + i,
            epoch: 1,
            source: 'daemon',
            confidence: 'high',
            type: i % 2 === 0 ? 'tool.call' : 'tool.result',
            payload: { tool: 'read_file', toolUseId: `tu-${Math.floor(i / 2)}` },
          },
        });
      }
      vi.advanceTimersByTime(100);
    });

    expect(latestTimelineLen).toBeGreaterThan(0);
    expect(timelineUsageCount).toBe(0);
    // Context bar MUST stay at 20%, NEVER drop to 0%!
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('200k / 1M (20%)');

    // 3. Terminal live usage.update flushes immediately with updated occupancy.
    const rendersBeforeTerminal = parentRenders;
    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: makeUsageEvent({
          eventId: 'u-live-final',
          sessionId: 'deck_agy_brain',
          ts: 5_000,
          seq: 400,
          sessionInstanceId: 'inst-1',
          runtimeEpoch: 'ep-1',
          payload: {
            inputTokens: 250_000,
            cacheTokens: 50_000,
            contextWindow: 1_000_000,
            model: 'gemini-3-pro',
            streaming: false,
          },
        }),
      });
    });

    expect(parentRenders).toBe(rendersBeforeTerminal);
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('300k / 1M (30%)');
  });

  it('throttles rapid 25Hz usage bursts at the leaf and short-circuits structurally identical updates', () => {
    const scope = { sessionName: 'deck_burst', serverId: 'srv-1' };
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
        sessionName="deck_burst"
        serverId="srv-1"
        visible={true}
      />,
    );

    // First non-zero snapshot flushes immediately.
    act(() => {
      ingestSessionUsageEvent(scope, makeUsageEvent({
        sessionId: 'deck_burst',
        ts: 100,
        payload: { inputTokens: 10_000, cacheTokens: 0, contextWindow: 1_000_000, streaming: true },
      }));
    });
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('10k / 1M (1%)');

    // Rapid streaming updates within throttle window coalesce to trailing edge.
    act(() => {
      for (let i = 1; i <= 20; i += 1) {
        ingestSessionUsageEvent(scope, makeUsageEvent({
          sessionId: 'deck_burst',
          ts: 100 + i * 10,
          payload: { inputTokens: 10_000 + i * 5_000, cacheTokens: 0, contextWindow: 1_000_000, streaming: true },
        }));
      }
    });
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('10k / 1M (1%)');

    act(() => {
      vi.advanceTimersByTime(SESSION_USAGE_NOTIFY_THROTTLE_MS);
    });
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('110k / 1M (11%)');
  });

  it('isolates sessions across serverId and externalRelayOrigin and fences restarts by sessionInstanceId/runtimeEpoch', () => {
    const scopeA = { sessionName: 'deck_cd_brain', serverId: 'srv-1', externalRelayOrigin: null };
    const scopeB = { sessionName: 'deck_cd_brain', serverId: 'srv-2', externalRelayOrigin: null };
    const scopeExt = { sessionName: 'deck_cd_brain', serverId: 'srv-1', externalRelayOrigin: 'https://relay-ext.example' };

    ingestSessionUsageEvent(scopeA, makeUsageEvent({
      ts: 1000,
      sessionInstanceId: 'inst-A',
      runtimeEpoch: 'ep-1',
      payload: { inputTokens: 100_000, cacheTokens: 0, contextWindow: 1_000_000 },
    }), { sessionInstanceId: 'inst-A', runtimeEpoch: 'ep-1' });

    ingestSessionUsageEvent(scopeB, makeUsageEvent({
      ts: 1000,
      payload: { inputTokens: 400_000, cacheTokens: 0, contextWindow: 1_000_000 },
    }));

    ingestSessionUsageEvent(scopeExt, makeUsageEvent({
      ts: 1000,
      payload: { inputTokens: 700_000, cacheTokens: 0, contextWindow: 1_000_000 },
    }));

    expect(getSessionUsageSnapshot(scopeA, { sessionInstanceId: 'inst-A', runtimeEpoch: 'ep-1' })?.usage.inputTokens).toBe(100_000);
    expect(getSessionUsageSnapshot(scopeB)?.usage.inputTokens).toBe(400_000);
    expect(getSessionUsageSnapshot(scopeExt)?.usage.inputTokens).toBe(700_000);

    // Stale event from old instance must be ignored for new instance.
    ingestSessionUsageEvent(scopeA, makeUsageEvent({
      ts: 2000,
      sessionInstanceId: 'inst-OLD',
      runtimeEpoch: 'ep-0',
      payload: { inputTokens: 900_000, cacheTokens: 0, contextWindow: 1_000_000 },
    }), { sessionInstanceId: 'inst-A', runtimeEpoch: 'ep-1' });
    expect(getSessionUsageSnapshot(scopeA, { sessionInstanceId: 'inst-A', runtimeEpoch: 'ep-1' })?.usage.inputTokens).toBe(100_000);

    // Querying with a restarted instanceIdentity returns null (never leaks old tokens!).
    expect(getSessionUsageSnapshot(scopeA, { sessionInstanceId: 'inst-B', runtimeEpoch: 'ep-2' })).toBeNull();

    // History seed with new instance resets stale live entry cleanly.
    seedSessionUsageFromHistory(scopeA, null, { sessionInstanceId: 'inst-B', runtimeEpoch: 'ep-2' }, 0);
    expect(getSessionUsageSnapshot(scopeA, { sessionInstanceId: 'inst-A', runtimeEpoch: 'ep-1' })).toBeNull();

    // Account cleanup clears all scopes.
    runTimelineAccountCleanup();
    expect(getSessionUsageSnapshot(scopeB)).toBeNull();
    expect(getSessionUsageSnapshot(scopeExt)).toBeNull();
  });

  it('ignores implausible >1.05x payloads, preserves tokens on model-only updates, and never lets empty history clear live usage', () => {
    const scope = { sessionName: 'deck_guard', serverId: 'srv-1' };

    ingestSessionUsageEvent(scope, makeUsageEvent({
      sessionId: 'deck_guard',
      ts: 1_000,
      payload: { inputTokens: 180_000, cacheTokens: 20_000, contextWindow: 1_000_000, model: 'gemini-3-pro' },
    }));

    // Implausible >1.05x payload must NOT overwrite valid live usage.
    ingestSessionUsageEvent(scope, makeUsageEvent({
      sessionId: 'deck_guard',
      ts: 2_000,
      payload: { inputTokens: 1_500_000, cacheTokens: 0, contextWindow: 1_000_000 },
    }));
    expect(getSessionUsageSnapshot(scope)?.usage).toMatchObject({
      inputTokens: 180_000,
      cacheTokens: 20_000,
      contextWindow: 1_000_000,
    });

    // Model-only metadata update preserves valid token counts.
    ingestSessionUsageEvent(scope, {
      eventId: 'u-model-only',
      sessionId: 'deck_guard',
      ts: 3_000,
      seq: 3,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'usage.update',
      payload: { model: 'gemini-3.5-pro', contextWindow: 2_000_000, streaming: false },
    } as TimelineEvent);
    expect(getSessionUsageSnapshot(scope)?.usage).toMatchObject({
      inputTokens: 180_000,
      cacheTokens: 20_000,
      contextWindow: 2_000_000,
      model: 'gemini-3.5-pro',
    });

    // Empty / evicted history seed must NEVER clear valid live usage.
    seedSessionUsageFromHistory(scope, null, null, 0);
    expect(getSessionUsageSnapshot(scope)?.usage.inputTokens).toBe(180_000);

    // Older history token event (ts=500 < live tokensOrder ts=1000) must NOT clobber newer live tokens.
    seedSessionUsageFromHistory(
      scope,
      { inputTokens: 5_000, cacheTokens: 0, contextWindow: 1_000_000 },
      null,
      500,
    );
    expect(getSessionUsageSnapshot(scope)?.usage.inputTokens).toBe(180_000);
  });

  it('unsubscribes when visible=false and syncs immediately when visible flips back to true', () => {
    const scope = { sessionName: 'deck_vis', serverId: 'srv-1' };
    let setVis!: (v: boolean) => void;
    function Host() {
      const [vis, _setVis] = useState(false);
      setVis = _setVis;
      return (
        <UsageFooter
          usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
          sessionName="deck_vis"
          serverId="srv-1"
          visible={vis}
        />
      );
    }

    const { container } = render(<Host />);
    act(() => {
      ingestSessionUsageEvent(scope, makeUsageEvent({
        sessionId: 'deck_vis',
        ts: 1_000,
        payload: { inputTokens: 250_000, cacheTokens: 50_000, contextWindow: 1_000_000, streaming: false },
      }));
    });
    // Hidden footer ignores live updates and keeps prop-only empty state.
    expect(container.querySelector('.session-usage-tokens')).toBeNull();

    act(() => {
      setVis(true);
    });
    // Reopening syncs synchronously with no stale flash.
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('300k / 1M (30%)');
    clearSessionUsageScope({ serverId: 'srv-1' });
    expect(getSessionUsageSnapshot(scope)).toBeNull();
  });

  it('preserves direct prop-only UsageFooter rendering when store has no matching entry', () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 40_000, cacheTokens: 10_000, contextWindow: 200_000 }}
        sessionName="prop_only_session"
        visible={true}
      />,
    );
    expect(container.querySelector('.session-usage-tokens')?.textContent).toBe('50k / 200k (25%)');
  });

  it('counterexample (P0 #1): switching same-name session across servers or relays never leaks old events into new server store', () => {
    const ws1 = makeMockWs('audit-1', null);
    const ws2 = makeMockWs('audit-2', null);
    const wsRelay2 = makeMockWs('audit-2', 'https://relay-2.example');

    let serverId = 'audit-1';
    let relay: string | null = null;
    let activeWs: WsClient = ws1;
    let setTarget!: (s: string, r: string | null, w: WsClient) => void;
    let latestLen = 0;

    function Host() {
      const [state, setState] = useState({ serverId, relay, ws: activeWs });
      setTarget = (s, r, w) => setState({ serverId: s, relay: r, ws: w });
      const { events } = useTimeline('deck_cd_brain', state.ws, state.serverId, {
        externalRelayOrigin: state.relay,
        isActiveSession: true,
        isVisible: true,
        subscriptionMode: 'full',
      });
      latestLen = events.length;
      return <div data-len={events.length} />;
    }

    render(<Host />);
    act(() => {
      ws1.emit({
        type: 'timeline.event',
        event: makeUsageEvent({
          eventId: 'u-srv1',
          sessionId: 'deck_cd_brain',
          summary: true,
          ts: 1_000,
          seq: 1,
          payload: { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
        }),
      });
      vi.advanceTimersByTime(100);
    });
    expect(latestLen).toBe(1);
    expect(getSessionUsageSnapshot({ sessionName: 'deck_cd_brain', serverId: 'audit-1' })?.usage.inputTokens).toBe(160_000);

    // Switch to blank audit-2 with same sessionName (no instance IDs).
    act(() => {
      setTarget('audit-2', null, ws2);
    });
    expect(latestLen).toBe(0);
    expect(getSessionUsageSnapshot({ sessionName: 'deck_cd_brain', serverId: 'audit-2' })).toBeNull();

    // Seed audit-2, then switch only externalRelayOrigin -> must NOT leak into relay-2.
    act(() => {
      ws2.emit({
        type: 'timeline.event',
        event: makeUsageEvent({
          eventId: 'u-srv2',
          sessionId: 'deck_cd_brain',
          summary: true,
          ts: 2_000,
          seq: 2,
          payload: { inputTokens: 80_000, cacheTokens: 20_000, contextWindow: 1_000_000 },
        }),
      });
      vi.advanceTimersByTime(100);
    });
    act(() => {
      setTarget('audit-2', 'https://relay-2.example', wsRelay2);
    });
    expect(latestLen).toBe(0);
    expect(getSessionUsageSnapshot({ sessionName: 'deck_cd_brain', serverId: 'audit-2', externalRelayOrigin: 'https://relay-2.example' })).toBeNull();
  });

  it('counterexample (P0 #2): late empty history backfills BOTH sessionInstanceId and runtimeEpoch so restarts reset cleanly', () => {
    const scope = { sessionName: 'deck_late_id', serverId: 'srv-1' };
    // Untagged live frame arrives first.
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'u-untagged',
      sessionId: 'deck_late_id',
      ts: 1_000,
      payload: { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
    }));
    // Empty history arrives carrying A/1 -> MUST backfill both fields.
    seedSessionUsageFromHistory(scope, null, { sessionInstanceId: 'A', runtimeEpoch: '1' }, 0);
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'A', runtimeEpoch: '1' })?.usage.inputTokens).toBe(160_000);
    // Restarted session B/2 MUST NOT inherit A/1 tokens.
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'B', runtimeEpoch: '2' })).toBeNull();
    // Epoch-only change A/1 -> A/2 MUST NOT inherit A/1 tokens.
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'A', runtimeEpoch: '2' })).toBeNull();
  });

  it('counterexample (P0 #3): separates token and metadata ordering, allows backfill to fill missing tokens, blocks stale rollback', () => {
    const scope = { sessionName: 'deck_order', serverId: 'srv-1' };
    // Case A: live tokens (ts=1000) followed by newer model/contextWindow-only history (ts=2000).
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'tok-1',
      sessionId: 'deck_order',
      ts: 1_000,
      seq: 1,
      payload: { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
    }));
    seedSessionUsageFromEvents(scope, [{
      eventId: 'meta-2',
      sessionId: 'deck_order',
      ts: 2_000,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'usage.update',
      payload: { model: 'gemini-3.5-pro', contextWindow: 2_000_000 },
    } as TimelineEvent]);
    expect(getSessionUsageSnapshot(scope)?.usage).toMatchObject({
      inputTokens: 160_000,
      cacheTokens: 40_000,
      contextWindow: 2_000_000,
      model: 'gemini-3.5-pro',
    });

    // Case B: live model-only (ts=2000) then older history tokens (ts=1000) fills empty token slot cleanly.
    const scopeB = { sessionName: 'deck_order_b', serverId: 'srv-1' };
    ingestSessionUsageEvent(scopeB, {
      eventId: 'live-meta',
      sessionId: 'deck_order_b',
      ts: 2_000,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'usage.update',
      payload: { model: 'gemini-3.5-pro', contextWindow: 1_000_000 },
    } as TimelineEvent);
    // Before history arrives, resolveEffectiveSessionUsage preserves non-zero prop tokens.
    const resolvedBefore = resolveEffectiveSessionUsage(
      { inputTokens: 50_000, cacheTokens: 10_000, contextWindow: 1_000_000 },
      getSessionUsageSnapshot(scopeB),
    );
    expect(resolvedBefore.inputTokens).toBe(50_000);
    seedSessionUsageFromEvents(scopeB, [makeUsageEvent({
      eventId: 'hist-tok',
      sessionId: 'deck_order_b',
      ts: 1_000,
      seq: 1,
      payload: { inputTokens: 90_000, cacheTokens: 10_000, contextWindow: 1_000_000 },
    })]);
    expect(getSessionUsageSnapshot(scopeB)?.usage).toMatchObject({
      inputTokens: 90_000,
      cacheTokens: 10_000,
      model: 'gemini-3.5-pro',
    });

    // Case C: delayed older live frame MUST NOT roll back newer 220k count to 160k.
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'tok-new',
      sessionId: 'deck_order',
      ts: 3_000,
      seq: 10,
      payload: { inputTokens: 220_000, cacheTokens: 0, contextWindow: 2_000_000 },
    }));
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'tok-stale',
      sessionId: 'deck_order',
      ts: 1_500,
      seq: 5,
      payload: { inputTokens: 160_000, cacheTokens: 0, contextWindow: 2_000_000 },
    }));
    expect(getSessionUsageSnapshot(scope)?.usage.inputTokens).toBe(220_000);
  });

  it('counterexample (P0 #4): rejects frame exceeding 1.05x of its OWN declared contextWindow even after a larger window', () => {
    const scope = { sessionName: 'deck_own_window', serverId: 'srv-1' };
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'w-big',
      sessionId: 'deck_own_window',
      ts: 1_000,
      payload: { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
    }));
    // 120k / 100k = 1.2x > 1.05x -> MUST be rejected completely, never validated against 1M!
    const bogusPayload = {
      inputTokens: 120_000,
      cacheTokens: 0,
      contextWindow: 100_000,
      contextWindowSource: 'provider',
    };
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'w-bogus',
      sessionId: 'deck_own_window',
      ts: 2_000,
      payload: bogusPayload,
    }));
    expect(getSessionUsageSnapshot(scope)?.usage).toMatchObject({
      inputTokens: 160_000,
      cacheTokens: 40_000,
      contextWindow: 1_000_000,
    });
    // Also verify mergeUsageUpdate itself preserves the valid previous snapshot.
    const merged = mergeUsageUpdate(
      { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
      bogusPayload,
    );
    expect(merged).toMatchObject({
      inputTokens: 160_000,
      cacheTokens: 40_000,
      contextWindow: 1_000_000,
    });
  });

  it('counterexample (P0 #5): equal-value terminal frame flushes dirty throttled state immediately without duplicate notify, and preserves usage reference', () => {
    const scope = { sessionName: 'deck_term_flush', serverId: 'srv-1' };
    const key = buildSessionUsageKey(scope);
    const seenTokens: number[] = [];
    const unsub = subscribeSessionUsage(key, () => {
      seenTokens.push(getSessionUsageSnapshot(scope)?.usage.inputTokens ?? -1);
    });

    // First frame flushes immediately.
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'tf-1',
      sessionId: 'deck_term_flush',
      ts: 1_000,
      seq: 1,
      payload: { inputTokens: 10_000, cacheTokens: 0, contextWindow: 1_000_000, streaming: true },
    }));
    expect(seenTokens).toEqual([10_000]);

    // Second streaming frame within throttle window marks entry dirty.
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'tf-2',
      sessionId: 'deck_term_flush',
      ts: 1_010,
      seq: 2,
      payload: { inputTokens: 50_000, cacheTokens: 0, contextWindow: 1_000_000, streaming: true },
    }));
    expect(seenTokens).toEqual([10_000]);
    const refBeforeTerminal = getSessionUsageSnapshot(scope)?.usage;

    // Equal-value terminal frame flushes immediately AND keeps exact usage reference.
    ingestSessionUsageEvent(scope, makeUsageEvent({
      eventId: 'tf-2',
      sessionId: 'deck_term_flush',
      ts: 1_010,
      seq: 2,
      payload: { inputTokens: 50_000, cacheTokens: 0, contextWindow: 1_000_000, streaming: false },
    }));
    expect(seenTokens).toEqual([10_000, 50_000]);
    expect(getSessionUsageSnapshot(scope)?.usage).toBe(refBeforeTerminal);

    // Timer must NOT fire a duplicate notification after throttle window elapses.
    vi.advanceTimersByTime(SESSION_USAGE_NOTIFY_THROTTLE_MS * 2);
    expect(seenTokens).toEqual([10_000, 50_000]);
    unsub();
  });

  it('counterexample (R3 P0 #1): old ws emitting inside useLayoutEffect during server or relay switch cannot write into new scope', () => {
    const ws1 = makeMockWs('r3-audit-1', null);
    const ws2 = makeMockWs('r3-audit-2', null);
    const wsRelay2 = makeMockWs('r3-audit-2', 'https://r3-relay-2.example');

    let setTarget!: (s: string, r: string | null, w: WsClient) => void;
    let latestLen = 0;

    function Host() {
      const [state, setState] = useState<{ serverId: string; relay: string | null; ws: WsClient }>({
        serverId: 'r3-audit-1',
        relay: null,
        ws: ws1,
      });
      setTarget = (s, r, w) => setState({ serverId: s, relay: r, ws: w });
      const { events } = useTimeline('deck_cd_brain', state.ws, state.serverId, {
        externalRelayOrigin: state.relay,
        isActiveSession: true,
        isVisible: true,
        subscriptionMode: 'full',
      });
      latestLen = events.length;

      // Fire stale old socket callbacks synchronously during commit/layout
      // phase, BEFORE passive useEffect cleanup unsubscribes the old ws.
      useLayoutEffect(() => {
        if (state.serverId === 'r3-audit-2' && state.relay === null) {
          ws1.emit({
            type: 'timeline.event',
            event: makeUsageEvent({
              eventId: 'u-stale-ws1-full',
              sessionId: 'deck_cd_brain',
              ts: 1_000,
              seq: 1,
              payload: { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
            }),
          });
          ws1.emit({
            type: 'timeline.event',
            event: makeUsageEvent({
              eventId: 'u-stale-ws1-summary',
              sessionId: 'deck_cd_brain',
              summary: true,
              ts: 1_001,
              seq: 2,
              payload: { inputTokens: 170_000, cacheTokens: 30_000, contextWindow: 1_000_000 },
            }),
          });
        }
        if (state.serverId === 'r3-audit-2' && state.relay === 'https://r3-relay-2.example') {
          ws2.emit({
            type: 'timeline.event',
            event: makeUsageEvent({
              eventId: 'u-stale-ws2-relay',
              sessionId: 'deck_cd_brain',
              ts: 2_000,
              seq: 3,
              payload: { inputTokens: 210_000, cacheTokens: 20_000, contextWindow: 1_000_000 },
            }),
          });
        }
      }, [state.serverId, state.relay]);

      return <div data-len={events.length} />;
    }

    render(<Host />);

    // 1. Same-name switch across servers: r3-audit-1 -> r3-audit-2.
    act(() => {
      setTarget('r3-audit-2', null, ws2);
      vi.advanceTimersByTime(250);
    });
    expect(getSessionUsageSnapshot({ sessionName: 'deck_cd_brain', serverId: 'r3-audit-2' })).toBeNull();
    expect(latestLen).toBe(0);

    // New ws2 must still update r3-audit-2 normally.
    act(() => {
      ws2.emit({
        type: 'timeline.event',
        event: makeUsageEvent({
          eventId: 'u-fresh-ws2',
          sessionId: 'deck_cd_brain',
          ts: 1_500,
          seq: 1,
          payload: { inputTokens: 90_000, cacheTokens: 10_000, contextWindow: 1_000_000 },
        }),
      });
      vi.advanceTimersByTime(250);
    });
    expect(getSessionUsageSnapshot({ sessionName: 'deck_cd_brain', serverId: 'r3-audit-2' })?.usage.inputTokens).toBe(90_000);

    // 2. Relay-only switch on same serverId/sessionName: null -> r3-relay-2.
    act(() => {
      setTarget('r3-audit-2', 'https://r3-relay-2.example', wsRelay2);
      vi.advanceTimersByTime(250);
    });
    expect(
      getSessionUsageSnapshot({
        sessionName: 'deck_cd_brain',
        serverId: 'r3-audit-2',
        externalRelayOrigin: 'https://r3-relay-2.example',
      }),
    ).toBeNull();

    // New relay socket updates r3-relay-2 cleanly.
    act(() => {
      wsRelay2.emit({
        type: 'timeline.event',
        event: makeUsageEvent({
          eventId: 'u-fresh-relay2',
          sessionId: 'deck_cd_brain',
          ts: 2_500,
          seq: 1,
          payload: { inputTokens: 55_000, cacheTokens: 5_000, contextWindow: 1_000_000 },
        }),
      });
      vi.advanceTimersByTime(250);
    });
    expect(
      getSessionUsageSnapshot({
        sessionName: 'deck_cd_brain',
        serverId: 'r3-audit-2',
        externalRelayOrigin: 'https://r3-relay-2.example',
      })?.usage.inputTokens,
    ).toBe(55_000);
  });

  it('counterexample (R3 P0 #2): untargeted history replay never resets newer explicit live instance, while explicit target switch does', () => {
    const scope = { sessionName: 'deck_dual_obs', serverId: 'srv-1' };

    // Active pane writes explicit live instance B/2 at ts=1000.
    ingestSessionUsageEvent(
      scope,
      makeUsageEvent({
        eventId: 'live-b2',
        sessionId: 'deck_dual_obs',
        ts: 1_000,
        seq: 10,
        sessionInstanceId: 'B',
        runtimeEpoch: '2',
        payload: { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
      }),
      { sessionInstanceId: 'B', runtimeEpoch: '2' },
    );

    // Secondary observer without target identity replays stale A/1 at ts=500.
    seedSessionUsageFromEvents(
      scope,
      [
        makeUsageEvent({
          eventId: 'hist-a1',
          sessionId: 'deck_dual_obs',
          ts: 500,
          seq: 1,
          sessionInstanceId: 'A',
          runtimeEpoch: '1',
          payload: { inputTokens: 20_000, cacheTokens: 5_000, contextWindow: 1_000_000 },
        }),
      ],
      { sessionInstanceId: null, runtimeEpoch: null },
    );

    // B/2 must remain intact with 160k+40k.
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'B', runtimeEpoch: '2' })?.usage).toMatchObject({
      inputTokens: 160_000,
      cacheTokens: 40_000,
    });
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'A', runtimeEpoch: '1' })).toBeNull();

    // Mixed untargeted batch containing both stale A/1 and newer B/2 keeps only B/2.
    seedSessionUsageFromEvents(
      scope,
      [
        makeUsageEvent({
          eventId: 'hist-a1-mixed',
          sessionId: 'deck_dual_obs',
          ts: 600,
          seq: 2,
          sessionInstanceId: 'A',
          runtimeEpoch: '1',
          payload: { inputTokens: 30_000, cacheTokens: 0, contextWindow: 1_000_000 },
        }),
        makeUsageEvent({
          eventId: 'hist-b2-mixed',
          sessionId: 'deck_dual_obs',
          ts: 1_200,
          seq: 12,
          sessionInstanceId: 'B',
          runtimeEpoch: '2',
          payload: { inputTokens: 180_000, cacheTokens: 20_000, contextWindow: 1_000_000 },
        }),
      ],
      null,
    );
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'B', runtimeEpoch: '2' })?.usage).toMatchObject({
      inputTokens: 180_000,
      cacheTokens: 20_000,
    });

    // Untargeted delayed live frame from dead A/1 (ts < 1200) must not roll back B/2.
    ingestSessionUsageEvent(
      scope,
      makeUsageEvent({
        eventId: 'live-stale-a1',
        sessionId: 'deck_dual_obs',
        ts: 800,
        seq: 3,
        sessionInstanceId: 'A',
        runtimeEpoch: '1',
        payload: { inputTokens: 10_000, cacheTokens: 0, contextWindow: 1_000_000 },
      }),
      null,
    );
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'B', runtimeEpoch: '2' })?.usage.inputTokens).toBe(180_000);

    // Untargeted batch into an empty scope picks newest explicit instance (B/2), never A/1.
    const scopeEmpty = { sessionName: 'deck_mixed_empty', serverId: 'srv-1' };
    seedSessionUsageFromEvents(
      scopeEmpty,
      [
        makeUsageEvent({
          eventId: 'empty-a1',
          sessionId: 'deck_mixed_empty',
          ts: 500,
          seq: 1,
          sessionInstanceId: 'A',
          runtimeEpoch: '1',
          payload: { inputTokens: 11_000, cacheTokens: 0, contextWindow: 1_000_000 },
        }),
        makeUsageEvent({
          eventId: 'empty-b2',
          sessionId: 'deck_mixed_empty',
          ts: 1_000,
          seq: 5,
          sessionInstanceId: 'B',
          runtimeEpoch: '2',
          payload: { inputTokens: 99_000, cacheTokens: 0, contextWindow: 1_000_000 },
        }),
      ],
      null,
    );
    expect(getSessionUsageSnapshot(scopeEmpty, { sessionInstanceId: 'B', runtimeEpoch: '2' })?.usage.inputTokens).toBe(99_000);

    // Confirmed explicit target switch to C/3 resets B/2 immediately.
    seedSessionUsageFromEvents(scope, [], { sessionInstanceId: 'C', runtimeEpoch: '3' });
    expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'B', runtimeEpoch: '2' })).toBeNull();
  });

  it('counterexample (R3 P0 #3): extractLatestUsage stays at 160k after 350-tool trim with sourceless gemini-4-flash 1.2M/2M tail, and keeps 1.2M when provider-sourced', () => {
    const valid = makeUsageEvent({
      eventId: 'u-valid-160k',
      sessionId: 'deck_trim',
      ts: 10,
      seq: 1,
      payload: {
        inputTokens: 160_000,
        cacheTokens: 40_000,
        contextWindow: 1_000_000,
        model: 'gemini-4-flash',
      },
    });
    const tools: TimelineEvent[] = [];
    for (let i = 0; i < 350; i += 1) {
      tools.push({
        eventId: `tool-r3-${i}`,
        sessionId: 'deck_trim',
        ts: 100 + i,
        seq: 10 + i,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: i % 2 === 0 ? 'tool.call' : 'tool.result',
        payload: { tool: 'read' },
      } as TimelineEvent);
    }
    const sourcelessTail = makeUsageEvent({
      eventId: 'u-sourceless-tail',
      sessionId: 'deck_trim',
      ts: 500,
      seq: 500,
      payload: {
        inputTokens: 1_200_000,
        cacheTokens: 0,
        contextWindow: 2_000_000,
        model: 'gemini-4-flash',
      },
    });
    const untrimmed = [valid, ...tools, sourcelessTail];
    expect(extractLatestUsage(untrimmed)?.inputTokens).toBe(160_000);
    const trimmedSourceless = mergeTimelineEventsWithTextPriority([valid], [...tools, sourcelessTail], 300, 300, 300);
    expect(extractLatestUsage(trimmedSourceless)?.inputTokens).toBe(160_000);

    const providerTail = makeUsageEvent({
      eventId: 'u-provider-tail',
      sessionId: 'deck_trim',
      ts: 500,
      seq: 500,
      payload: {
        inputTokens: 1_200_000,
        cacheTokens: 0,
        contextWindow: 2_000_000,
        contextWindowSource: 'provider',
        model: 'gemini-4-flash',
      },
    });
    const trimmedProvider = mergeTimelineEventsWithTextPriority([valid], [...tools, providerTail], 300, 300, 300);
    expect(extractLatestUsage(trimmedProvider)?.inputTokens).toBe(1_200_000);
  });

  it('counterexample (R4 P0): partial target identity never treats event-supplied conflicting dimension as confirmed switch', () => {
    const seedLive = (scope: { sessionName: string; serverId: string }) => {
      ingestSessionUsageEvent(
        scope,
        makeUsageEvent({
          eventId: 'live-subA-ep2',
          sessionId: scope.sessionName,
          ts: 1_000,
          seq: 10,
          sessionInstanceId: 'sub-A',
          runtimeEpoch: '2',
          payload: { inputTokens: 160_000, cacheTokens: 40_000, contextWindow: 1_000_000 },
        }),
        { sessionInstanceId: 'sub-A', runtimeEpoch: '2' },
      );
    };

    const cases: Array<{
      name: string;
      target: { sessionInstanceId?: string | null; runtimeEpoch?: string | number | null } | null;
      staleEvent: { sessionInstanceId: string; runtimeEpoch: string };
    }> = [
      { name: 'untargeted history', target: null, staleEvent: { sessionInstanceId: 'sub-A', runtimeEpoch: '1' } },
      { name: 'partial sessionInstanceId only (stale epoch)', target: { sessionInstanceId: 'sub-A' }, staleEvent: { sessionInstanceId: 'sub-A', runtimeEpoch: '1' } },
      { name: 'partial runtimeEpoch only (stale sessionInstanceId)', target: { runtimeEpoch: '2' }, staleEvent: { sessionInstanceId: 'sub-OLD', runtimeEpoch: '2' } },
      { name: 'full matching target', target: { sessionInstanceId: 'sub-A', runtimeEpoch: '2' }, staleEvent: { sessionInstanceId: 'sub-A', runtimeEpoch: '1' } },
    ];

    for (const c of cases) {
      const scope = { sessionName: `deck_partial_${c.name.replace(/\W+/g, '_')}`, serverId: 'srv-1' };
      seedLive(scope);

      // Stale history replay must leave sub-A/epoch2 untouched.
      seedSessionUsageFromEvents(
        scope,
        [
          makeUsageEvent({
            eventId: `hist-stale-${scope.sessionName}`,
            sessionId: scope.sessionName,
            ts: 500,
            seq: 1,
            sessionInstanceId: c.staleEvent.sessionInstanceId,
            runtimeEpoch: c.staleEvent.runtimeEpoch,
            payload: { inputTokens: 12_000, cacheTokens: 0, contextWindow: 1_000_000 },
          }),
        ],
        c.target,
      );
      expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'sub-A', runtimeEpoch: '2' })?.usage.inputTokens, c.name).toBe(160_000);
      expect(getSessionUsageSnapshot(scope, c.staleEvent), c.name).toBeNull();

      // Delayed live frame with undeclared conflicting dimension must also not roll back.
      ingestSessionUsageEvent(
        scope,
        makeUsageEvent({
          eventId: `live-stale-${scope.sessionName}`,
          sessionId: scope.sessionName,
          ts: 700,
          seq: 2,
          sessionInstanceId: c.staleEvent.sessionInstanceId,
          runtimeEpoch: c.staleEvent.runtimeEpoch,
          payload: { inputTokens: 15_000, cacheTokens: 0, contextWindow: 1_000_000 },
        }),
        c.target,
      );
      expect(getSessionUsageSnapshot(scope, { sessionInstanceId: 'sub-A', runtimeEpoch: '2' })?.usage.inputTokens, c.name).toBe(160_000);
    }

    // Newer live frame with undeclared dimension (sub-A/epoch3 at ts=1500) DOES advance cleanly.
    const advanceScope = { sessionName: 'deck_partial_advance', serverId: 'srv-1' };
    seedLive(advanceScope);
    ingestSessionUsageEvent(
      advanceScope,
      makeUsageEvent({
        eventId: 'live-subA-ep3',
        sessionId: 'deck_partial_advance',
        ts: 1_500,
        seq: 20,
        sessionInstanceId: 'sub-A',
        runtimeEpoch: '3',
        payload: { inputTokens: 45_000, cacheTokens: 5_000, contextWindow: 1_000_000 },
      }),
      { sessionInstanceId: 'sub-A' },
    );
    expect(getSessionUsageSnapshot(advanceScope, { sessionInstanceId: 'sub-A', runtimeEpoch: '3' })?.usage.inputTokens).toBe(45_000);
    expect(getSessionUsageSnapshot(advanceScope, { sessionInstanceId: 'sub-A', runtimeEpoch: '2' })).toBeNull();

    // Empty scope with partial target filters mixed batch to newest compatible epoch.
    const emptyScope = { sessionName: 'deck_partial_empty_batch', serverId: 'srv-1' };
    seedSessionUsageFromEvents(
      emptyScope,
      [
        makeUsageEvent({
          eventId: 'empty-ep1',
          sessionId: 'deck_partial_empty_batch',
          ts: 500,
          seq: 1,
          sessionInstanceId: 'sub-A',
          runtimeEpoch: '1',
          payload: { inputTokens: 12_000, cacheTokens: 0, contextWindow: 1_000_000 },
        }),
        makeUsageEvent({
          eventId: 'empty-ep2',
          sessionId: 'deck_partial_empty_batch',
          ts: 1_000,
          seq: 5,
          sessionInstanceId: 'sub-A',
          runtimeEpoch: '2',
          payload: { inputTokens: 88_000, cacheTokens: 0, contextWindow: 1_000_000 },
        }),
      ],
      { sessionInstanceId: 'sub-A' },
    );
    expect(getSessionUsageSnapshot(emptyScope, { sessionInstanceId: 'sub-A', runtimeEpoch: '2' })?.usage.inputTokens).toBe(88_000);

    // Explicit target switches on ANY declared dimension reset sub-A/epoch2 immediately.
    const switches: Array<{ sessionInstanceId?: string | null; runtimeEpoch?: string | number | null }> = [
      { sessionInstanceId: 'sub-B' },
      { runtimeEpoch: '3' },
      { sessionInstanceId: 'sub-A', runtimeEpoch: '3' },
    ];
    for (let i = 0; i < switches.length; i += 1) {
      const switchScope = { sessionName: `deck_partial_switch_${i}`, serverId: 'srv-1' };
      seedLive(switchScope);
      seedSessionUsageFromEvents(switchScope, [], switches[i]!);
      expect(getSessionUsageSnapshot(switchScope, { sessionInstanceId: 'sub-A', runtimeEpoch: '2' })).toBeNull();
    }
  });
});
