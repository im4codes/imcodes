/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/preact';
import { useState } from 'preact/hooks';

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
import { mergeUsageUpdate } from '../src/usage-data.js';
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
});
