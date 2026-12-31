/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}));
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_RESOLVED_SYNC_MSG,
  ASK_CANCEL_COMMAND,
} from '@shared/ask-answer.js';
import { isCompletedNativeAskToolResultPayload } from '@shared/ask-question-normalize.js';
import {
  findPendingAsyncQuestions,
  findTrailingAskQuestionWithBoundary,
  resolveAskQuestionAnswerMap,
} from '../src/find-pending-question.js';

describe('find-pending-question & WsClient cross-device helpers', () => {
  it('recognizes non-standard completed native tool.result payloads while excluding failed and surfaced ones', () => {
    expect(isCompletedNativeAskToolResultPayload({ completed: true })).toBe(true);
    expect(isCompletedNativeAskToolResultPayload({ status: 'done' })).toBe(true);
    expect(isCompletedNativeAskToolResultPayload({ surfaced: true })).toBe(false);
    expect(isCompletedNativeAskToolResultPayload({ output: JSON.stringify({ status: 'ok', surfaced: true }) })).toBe(false);
    expect(isCompletedNativeAskToolResultPayload({ isError: true })).toBe(false);
  });

  it('closes empty-toolUseId trailing and async questions by askQuestionEventId without closing sibling eventIds', () => {
    const events = [
      {
        eventId: 'ev-empty-1',
        type: 'ask.question',
        ts: 1000,
        payload: {
          nonBlocking: true,
          toolUseId: '',
          questions: [{ question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
      {
        eventId: 'ev-empty-2',
        type: 'ask.question',
        ts: 1001,
        payload: {
          nonBlocking: true,
          toolUseId: '',
          questions: [{ question: 'Second?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
      {
        eventId: 'u-ans-1',
        type: 'user.message',
        ts: 1002,
        payload: { text: 'Yes', askQuestionEventId: 'ev-empty-1' },
      },
    ];
    const asyncPending = findPendingAsyncQuestions(events, { nowMs: 1100, includeExpiredAndSuppressed: true });
    expect(asyncPending.map((q) => q.eventId)).toEqual(['ev-empty-2']);
    const answerMap = resolveAskQuestionAnswerMap(events);
    expect(answerMap.get('ev-empty-1')).toBe('Yes');
    expect(answerMap.get('ev-empty-2')).toBeUndefined();

    const trailingClosed = findTrailingAskQuestionWithBoundary([
      {
        eventId: 'ev-block-1',
        type: 'ask.question',
        ts: 2000,
        payload: { toolUseId: '', questions: [{ question: 'Block?', options: [{ label: 'OK' }] }] },
      },
      {
        eventId: 'u-block-1',
        type: 'user.message',
        ts: 2001,
        payload: { text: 'OK', askQuestionEventId: 'ev-block-1' },
      },
    ]);
    expect(trailingClosed.question).toBeNull();
  });

  it('closes non-blocking native ask.question when a non-standard completed tool.result arrives', () => {
    const pending = findPendingAsyncQuestions([
      {
        eventId: 'ev-nat-nonstd',
        type: 'ask.question',
        ts: 1000,
        payload: {
          nonBlocking: true,
          toolUseId: 'toolu_nonstd_async',
          questions: [{ question: 'Pick', options: [{ label: 'A' }] }],
        },
      },
      {
        eventId: 'tr-nat-nonstd',
        type: 'tool.result',
        ts: 1005,
        payload: { toolCallId: 'toolu_nonstd_async', ok: true },
      },
    ], { nowMs: 1100 });
    expect(pending).toEqual([]);
  });

  it('real WsClient forwards eventId in askAnswer and emits ASK_ANSWER_RESOLVED_SYNC_MSG', async () => {
    const { WsClient } = await vi.importActual<typeof import('../src/ws-client.js')>('../src/ws-client.js');
    const client = new WsClient('https://example.test', 'srv-1');
    const sentFrames: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      send: (raw: string) => sentFrames.push(JSON.parse(raw) as Record<string, unknown>),
    };
    const anyClient = client as unknown as {
      _connected: boolean;
      ws: typeof fakeWs;
      daemonCapabilitySnapshot: { capabilities: string[] } | null;
    };
    anyClient._connected = true;
    anyClient.ws = fakeWs;
    anyClient.daemonCapabilitySnapshot = { capabilities: [ASK_ANSWER_ACK_CAPABILITY_V1] };

    client.askAnswer('deck_a', 'Yes', { toolUseId: '', eventId: 'evt-wire-1' });
    client.setPendingAskAnswerEventId('evt-staged-2');
    client.askAnswer('deck_a', 'No', { toolUseId: '' });
    client.requestAskResolvedSnapshot();

    expect(sentFrames[0]).toMatchObject({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_a',
      answer: 'Yes',
      eventId: 'evt-wire-1',
    });
    expect(sentFrames[0]?.toolUseId).toBeUndefined();
    expect(sentFrames[1]).toMatchObject({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_a',
      answer: 'No',
      eventId: 'evt-staged-2',
    });
    expect(sentFrames[1]?.toolUseId).toBeUndefined();
    expect(sentFrames[2]).toEqual({ type: ASK_ANSWER_RESOLVED_SYNC_MSG });
  });

  it('real WsClient.sendAskCancel sends ASK_CANCEL_COMMAND urgently and safely returns false without identity or when disconnected', async () => {
    const { WsClient } = await vi.importActual<typeof import('../src/ws-client.js')>('../src/ws-client.js');
    const client = new WsClient('https://example.test', 'srv-1');
    const sentFrames: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      send: (raw: string) => sentFrames.push(JSON.parse(raw) as Record<string, unknown>),
    };
    const anyClient = client as unknown as { _connected: boolean; ws: typeof fakeWs };
    anyClient._connected = true;
    anyClient.ws = fakeWs;

    expect(client.sendAskCancel('deck_a', { toolUseId: 'tu-1', eventId: 'evt-1' })).toBe(true);
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({
      type: ASK_CANCEL_COMMAND,
      sessionName: 'deck_a',
      toolUseId: 'tu-1',
      eventId: 'evt-1',
    });
    expect(typeof sentFrames[0]?.commandId).toBe('string');

    // Missing identity or disconnected socket fails safely without throwing.
    expect(client.sendAskCancel('deck_a', {})).toBe(false);
    anyClient.ws = { readyState: 3, send: () => { throw new Error('closed'); } };
    expect(client.sendAskCancel('deck_a', { toolUseId: 'tu-2' })).toBe(false);
  });

  it('real AskQuestionDialog separates close button (onDismiss) from countdown auto-expiry (onExpire)', async () => {
    vi.useFakeTimers();
    try {
      const { AskQuestionDialog } = await vi.importActual<typeof import('../src/components/AskQuestionDialog.js')>(
        '../src/components/AskQuestionDialog.js',
      );
      const { ASK_QUESTION_RETENTION_MS } = await import('@shared/ask-question-timing.js');
      const onDismiss = vi.fn();
      const onExpire = vi.fn();
      const onSubmit = vi.fn();

      // 1. Real close/dismiss button click invokes onDismiss only (not onExpire).
      const first = render(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_a',
            toolUseId: 'tu-real-close',
            eventId: 'evt-real-close',
            waitMs: 1_000,
            questions: [{ question: 'Pick?', options: [{ label: 'A' }] }],
          }}
          onSubmit={onSubmit}
          onDismiss={onDismiss}
          onExpire={onExpire}
        />,
      );
      fireEvent.click(first.container.querySelector('button.ask-btn-cancel')!);
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(onExpire).not.toHaveBeenCalled();
      first.unmount();

      // 2. Real countdown auto-expiry invokes onExpire only (not onDismiss).
      render(
        <AskQuestionDialog
          pending={{
            sessionName: 'deck_a',
            toolUseId: 'tu-real-expire',
            eventId: 'evt-real-expire',
            waitMs: 1_000,
            questions: [{ question: 'Pick?', options: [{ label: 'A' }] }],
          }}
          onSubmit={onSubmit}
          onDismiss={onDismiss}
          onExpire={onExpire}
        />,
      );
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(onExpire).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(1_000 + ASK_QUESTION_RETENTION_MS + 1_500);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(onExpire).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
