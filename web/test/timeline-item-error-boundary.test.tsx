/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { createRef } from 'preact';
import type { TimelineEvent } from '../src/ws-client.js';
import {
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
} from '@shared/quick-collab-votes.js';

let shouldThrowVoteCard = false;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/components/QuickCollabVoteCard.js', () => ({
  QuickCollabVoteCard: ({ initialVote }: { initialVote?: { id?: string; question?: string } }) => {
    if (shouldThrowVoteCard || initialVote?.id === 'vote-boom') {
      throw new Error('QuickCollabVoteCard exploded');
    }
    return <div data-testid={`vote-card-${initialVote?.id ?? 'unknown'}`}>{initialVote?.question ?? 'ok'}</div>;
  },
}));

import { APP_UPDATE_REQUIRED_EVENT, type AppUpdateRequiredDetail } from '../src/app-update.js';
import { ERROR_BOUNDARY_LOG_KEY, ErrorBoundary } from '../src/components/ErrorBoundary.js';
import {
  computeTimelineItemErrorResetKey,
  TimelineItemErrorBoundary,
  TimelineItemRenderSlot,
} from '../src/components/TimelineItemErrorBoundary.js';
import { ChatView, __VirtualizedViewItemsForTests } from '../src/components/ChatView.js';

function ThrowingChild({ shouldThrow, message = 'card crashed', onRender }: {
  shouldThrow: boolean;
  message?: string;
  onRender?: () => void;
}) {
  onRender?.();
  if (shouldThrow) {
    throw new Error(message);
  }
  return <div data-testid="healthy-child">healthy content</div>;
}

function makeEvent(overrides: Partial<TimelineEvent> & { eventId: string; type: string; seq: number }): TimelineEvent {
  return {
    sessionId: 'deck_test_main',
    ts: 1_700_000_000_000 + overrides.seq,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    payload: {},
    ...overrides,
  };
}

function makeVoteEvent(eventId: string, seq: number, voteId: string): TimelineEvent {
  return makeEvent({
    eventId,
    seq,
    type: QUICK_COLLAB_VOTE_TIMELINE_EVENT,
    payload: {
      vote: {
        id: voteId,
        threadId: 'thread-1',
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_test_main',
        question: `Question ${voteId}`,
        options: ['Yes', 'No'],
        eligibleVoters: [],
        ballots: [],
        status: QUICK_COLLAB_VOTE_STATUS.OPEN,
        winnerIndex: null,
        createdAt: 1_700_000_000_000 + seq,
        closedAt: null,
      },
    },
  });
}

describe('TimelineItemErrorBoundary', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrowVoteCard = false;
    window.localStorage.clear();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockRestore();
  });

  it('renders children directly on the happy path with zero extra wrapper DOM nodes', () => {
    const { container, getByTestId } = render(
      <TimelineItemErrorBoundary itemKey="item-1" resetKey="r1" eventType="assistant.text">
        <div data-testid="inner-msg" class="msg-node">Hello world</div>
      </TimelineItemErrorBoundary>,
    );

    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(getByTestId('inner-msg'));
    expect(getByTestId('inner-msg').parentElement).toBe(container);
    expect(container.querySelector('[data-testid="timeline-item-error-fallback"]')).toBeNull();
  });

  it('catches synchronous throws inside renderItem callback via TimelineItemRenderSlot with zero wrapper DOM nodes when healthy', () => {
    const items = [
      { key: 'ok-1', label: 'First OK' },
      { key: 'boom-2', label: 'Throws in callback' },
      { key: 'ok-3', label: 'Third OK' },
    ];
    const renderItem = (item: { key: string; label: string }) => {
      if (item.key === 'boom-2') {
        throw new Error('sync callback boom');
      }
      return <div data-testid={`row-${item.key}`}>{item.label}</div>;
    };

    const { container, getByTestId } = render(
      <div data-testid="list-root">
        {items.map((item) => (
          <TimelineItemErrorBoundary key={item.key} itemKey={item.key} resetKey={item.key} eventType="event">
            <TimelineItemRenderSlot item={item} renderItem={renderItem} />
          </TimelineItemErrorBoundary>
        ))}
      </div>,
    );

    const listRoot = getByTestId('list-root');
    expect(listRoot.children).toHaveLength(3);
    expect(listRoot.children[0]).toBe(getByTestId('row-ok-1'));
    expect(listRoot.children[1].getAttribute('data-testid')).toBe('timeline-item-error-fallback');
    expect(listRoot.children[1].getAttribute('data-item-key')).toBe('boom-2');
    expect(listRoot.children[1].textContent).toContain('sync callback boom');
    expect(listRoot.children[2]).toBe(getByTestId('row-ok-3'));
    expect(container.querySelectorAll('[data-testid="timeline-item-error-fallback"]')).toHaveLength(1);
  });

  it('isolates crashing item in VirtualizedViewItems for both non-virtualized and virtualized lists', () => {
    const scrollRef = createRef<HTMLDivElement>();
    const shortItems = [
      { key: 'k1', type: 'event' as const, event: makeEvent({ eventId: 'e1', seq: 1, type: 'assistant.text' }) },
      { key: 'k2', type: 'event' as const, event: makeEvent({ eventId: 'e2', seq: 2, type: 'assistant.text' }) },
      { key: 'k3', type: 'event' as const, event: makeEvent({ eventId: 'e3', seq: 3, type: 'assistant.text' }) },
    ];
    const renderItem = (item: { key: string }) => {
      if (item.key === 'k2' || item.key === 'k25') {
        throw new Error(`boom-${item.key}`);
      }
      return <div data-testid={`vrow-${item.key}`}>{item.key}</div>;
    };

    // Non-virtualized path (enabled=false)
    const first = render(
      <div ref={scrollRef}>
        <__VirtualizedViewItemsForTests
          items={shortItems}
          scrollRef={scrollRef}
          enabled={false}
          renderItem={renderItem}
        />
      </div>,
    );
    expect(first.getByTestId('vrow-k1')).toBeTruthy();
    expect(first.getByTestId('vrow-k3')).toBeTruthy();
    expect(first.container.querySelectorAll('[data-testid="timeline-item-error-fallback"]')).toHaveLength(1);
    expect(first.getByTestId('timeline-item-error-fallback').getAttribute('data-item-key')).toBe('k2');
    first.unmount();

    // Virtualized path (enabled=true, >24 items, non-zero clientHeight)
    const manyItems = Array.from({ length: 30 }, (_, i) => ({
      key: `k${i}`,
      type: 'event' as const,
      event: makeEvent({ eventId: `e${i}`, seq: i + 1, type: 'assistant.text' }),
    }));
    const vScrollEl = document.createElement('div');
    Object.defineProperties(vScrollEl, {
      clientHeight: { value: 600, configurable: true },
      scrollTop: { value: 1800, writable: true, configurable: true },
      scrollHeight: { value: 2400, configurable: true },
    });
    const vScrollRef = { current: vScrollEl };
    const second = render(
      <__VirtualizedViewItemsForTests
        items={manyItems}
        scrollRef={vScrollRef}
        enabled
        isFollowing={() => true}
        renderItem={renderItem}
      />,
    );
    expect(second.getByTestId('vrow-k24')).toBeTruthy();
    expect(second.getByTestId('vrow-k26')).toBeTruthy();
    const fallbacks = second.container.querySelectorAll('[data-testid="timeline-item-error-fallback"]');
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].getAttribute('data-item-key')).toBe('k25');
  });

  it('recovers when clicking Retry once the child stops throwing', () => {
    let broken = true;
    function FlakyChild() {
      if (broken) throw new Error('temporary failure');
      return <div data-testid="healthy-child">healthy content</div>;
    }
    const { getByRole, getByTestId, queryByTestId } = render(
      <TimelineItemErrorBoundary itemKey="retry-1" resetKey="r1">
        <FlakyChild />
      </TimelineItemErrorBoundary>,
    );

    expect(getByTestId('timeline-item-error-fallback')).toBeTruthy();
    expect(queryByTestId('healthy-child')).toBeNull();

    broken = false;
    fireEvent.click(getByRole('button', { name: 'Retry' }));

    expect(getByTestId('healthy-child').textContent).toBe('healthy content');
    expect(queryByTestId('timeline-item-error-fallback')).toBeNull();
  });

  it('auto-resets when resetKey changes and does not retry-loop after a healthy resetKey transitions into a throw', () => {
    let attempts = 0;
    const onRender = () => {
      attempts += 1;
    };

    // Start healthy on key A
    const { rerender, getByTestId, queryByTestId } = render(
      <TimelineItemErrorBoundary itemKey="auto-1" resetKey="A">
        <ThrowingChild shouldThrow={false} onRender={onRender} />
      </TimelineItemErrorBoundary>,
    );
    expect(getByTestId('healthy-child')).toBeTruthy();
    expect(attempts).toBe(1);

    // Transition directly from healthy A -> crashing B
    rerender(
      <TimelineItemErrorBoundary itemKey="auto-1" resetKey="B">
        <ThrowingChild shouldThrow message="boom on B" onRender={onRender} />
      </TimelineItemErrorBoundary>,
    );
    expect(getByTestId('timeline-item-error-fallback').textContent).toContain('boom on B');
    const attemptsAfterB = attempts;

    // Re-rendering with the SAME resetKey B (even when child would now succeed)
    // must NOT auto-retry because lastResetKey tracked B prior to throwing.
    rerender(
      <TimelineItemErrorBoundary itemKey="auto-1" resetKey="B">
        <ThrowingChild shouldThrow={false} onRender={onRender} />
      </TimelineItemErrorBoundary>,
    );
    expect(getByTestId('timeline-item-error-fallback')).toBeTruthy();
    expect(attempts).toBe(attemptsAfterB);

    // Updating resetKey to C heals automatically without clicking Retry
    rerender(
      <TimelineItemErrorBoundary itemKey="auto-1" resetKey="C">
        <ThrowingChild shouldThrow={false} onRender={onRender} />
      </TimelineItemErrorBoundary>,
    );
    expect(queryByTestId('timeline-item-error-fallback')).toBeNull();
    expect(getByTestId('healthy-child')).toBeTruthy();
  });

  it('persists crash diagnostics to localStorage and dispatches app update event on chunk load failure', () => {
    const updateEvents: AppUpdateRequiredDetail[] = [];
    const onUpdate = (e: Event) => {
      updateEvents.push((e as CustomEvent<AppUpdateRequiredDetail>).detail);
    };
    window.addEventListener(APP_UPDATE_REQUIRED_EVENT, onUpdate);

    try {
      const { getByTestId, unmount } = render(
        <TimelineItemErrorBoundary itemKey="diag-1" resetKey="r1" eventType="quick_collab.vote">
          <ThrowingChild shouldThrow message="Failed to fetch dynamically imported module: https://example.com/chunk.js" />
        </TimelineItemErrorBoundary>,
      );

      expect(getByTestId('timeline-item-error-fallback').textContent).toContain('App updated — reload to continue');
      const stored = JSON.parse(window.localStorage.getItem(ERROR_BOUNDARY_LOG_KEY) ?? '[]') as Array<{ message: string }>;
      expect(stored).toHaveLength(1);
      expect(stored[0].message).toContain('Failed to fetch dynamically imported module');
      expect(updateEvents).toHaveLength(1);
      expect(updateEvents[0].reason).toBe('chunk_load_failed');
      unmount();
    } finally {
      window.removeEventListener(APP_UPDATE_REQUIRED_EVENT, onUpdate);
    }
  });

  it('isolates a crashing QuickCollabVoteCard inside full ChatView without tearing down sibling messages', () => {
    const events: TimelineEvent[] = [
      makeEvent({ eventId: 'u1', seq: 1, type: 'user.message', payload: { text: 'Before vote message' } }),
      makeVoteEvent('v-boom', 2, 'vote-boom'),
      makeEvent({ eventId: 'a1', seq: 3, type: 'assistant.text', payload: { text: 'After vote message' } }),
    ];

    const { container, getByTestId } = render(
      <ChatView
        events={events}
        loading={false}
        sessionId="deck_test_main"
        serverId="srv-1"
        ws={null}
      />,
    );

    expect(container.textContent).toContain('Before vote message');
    expect(container.textContent).toContain('After vote message');
    const fallback = getByTestId('timeline-item-error-fallback');
    expect(fallback.getAttribute('data-event-type')).toBe(QUICK_COLLAB_VOTE_TIMELINE_EVENT);
    expect(fallback.textContent).toContain('QuickCollabVoteCard exploded');
    expect(container.querySelectorAll('[data-testid="timeline-item-error-fallback"]')).toHaveLength(1);
  });

  it('computes scalar reset keys without JSON.stringify even on circular event payloads', () => {
    const circularPayload: Record<string, unknown> = { text: 'hello' };
    circularPayload.self = circularPayload;
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const k1 = computeTimelineItemErrorResetKey({
        key: 'row-1',
        type: 'event',
        event: { eventId: 'e1', seq: 1, ts: 100 },
        text: 'abc',
        toolEvents: [],
        linkedEvents: [],
      });
      const k2 = computeTimelineItemErrorResetKey({
        key: 'row-1',
        type: 'event',
        event: { eventId: 'e1', seq: 2, ts: 100 },
        text: 'abc',
        toolEvents: [],
        linkedEvents: [],
      });
      const k3 = computeTimelineItemErrorResetKey({
        key: 'row-1',
        type: 'event',
        event: { eventId: 'e1', seq: 2, ts: 100 },
        text: 'abcd',
        toolEvents: [],
        linkedEvents: [],
      });
      expect(k1).not.toBe(k2);
      expect(k2).not.toBe(k3);
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('preserves zero extra DOM wrapper in ErrorBoundary when healthy (keeps display: contents semantics)', () => {
    const { container, getByTestId } = render(
      <div data-testid="retained-host" style={{ display: 'contents' }}>
        <ErrorBoundary>
          <div data-testid="overlay-panel">panel</div>
        </ErrorBoundary>
      </div>,
    );
    const host = getByTestId('retained-host');
    expect(host.children).toHaveLength(1);
    expect(host.firstElementChild).toBe(getByTestId('overlay-panel'));
    expect(container.querySelector('[data-testid="root-error-boundary"]')).toBeNull();
  });

  it('defines chat.item_render_error in all 7 supported locale files', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    for (const locale of locales) {
      const json = JSON.parse(
        readFileSync(resolve(__dirname, `../src/i18n/locales/${locale}.json`), 'utf8'),
      ) as { chat?: Record<string, unknown> };
      expect(typeof json.chat?.item_render_error, `${locale} chat.item_render_error`).toBe('string');
      expect(String(json.chat?.item_render_error).trim().length, `${locale} non-empty`).toBeGreaterThan(0);
    }
  });
});
