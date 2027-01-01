/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}));

import {
  isDaemonNoticeAssistantEvent,
  isSessionLifecycleBoundaryStateEvent,
} from '../src/lib/chat-timeline-boundaries.js';
import { __buildViewItemsForTests } from '../src/components/ChatView.js';
import { DAEMON_USER_NOTICE_CODE } from '@shared/daemon-user-notices.js';
import type { TimelineEvent } from '../src/ws-client.js';

function makeEvent(
  eventId: string,
  seq: number,
  ts: number,
  type: TimelineEvent['type'],
  payload: Record<string, unknown>,
  overrides: Partial<TimelineEvent> = {},
): TimelineEvent {
  return {
    eventId,
    sessionId: 'deck_test_brain',
    seq,
    ts,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type,
    payload,
    ...overrides,
  };
}

describe('chat timeline lifecycle boundaries and daemon notice ordering', () => {
  it('classifies only started/stopped/error session.state events as lifecycle boundaries', () => {
    for (const state of ['started', 'stopped', 'error']) {
      expect(isSessionLifecycleBoundaryStateEvent({ type: 'session.state', payload: { state } })).toBe(true);
    }
    for (const state of ['compacting', 'stopping', 'running', 'idle', '']) {
      expect(isSessionLifecycleBoundaryStateEvent({ type: 'session.state', payload: { state } })).toBe(false);
    }
    expect(isSessionLifecycleBoundaryStateEvent({ type: 'user.message', payload: { state: 'started' } })).toBe(false);
    expect(isDaemonNoticeAssistantEvent({ type: 'assistant.text' }, DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED)).toBe(true);
    expect(isDaemonNoticeAssistantEvent({ type: 'assistant.text' }, null)).toBe(false);
    expect(isDaemonNoticeAssistantEvent({ type: 'user.message' }, DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED)).toBe(false);
  });

  it('keeps old tool activity strictly before session.state(started) and daemon watchdog notice in Simple View', () => {
    const events: TimelineEvent[] = [
      makeEvent('e_old', 1, 1000, 'assistant.text', { text: 'Previous turn text' }),
      makeEvent('e_t1', 2, 2000, 'tool.call', { tool: 'read_file', input: 'a.ts' }),
      makeEvent('e_r1', 3, 2001, 'tool.result', { tool: 'read_file', output: 'ok' }),
      makeEvent('e_t2', 4, 2100, 'tool.call', { tool: 'grep', input: 'foo' }),
      makeEvent('e_r2', 5, 2101, 'tool.result', { tool: 'grep', output: 'ok' }),
      makeEvent('e_start', 6, 3000, 'session.state', { state: 'started' }),
      makeEvent('e_notice', 7, 3010, 'assistant.text', {
        text: 'Antigravity watchdog recovered',
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
      }),
      makeEvent('e_cont', 8, 3020, 'user.message', { text: 'continue' }),
    ];

    const simpleItems = __buildViewItemsForTests(events, false);
    expect(simpleItems.map((item) => item.type)).toEqual([
      'assistant-block',
      'tool-activity',
      'event',
      'assistant-block',
      'event',
    ]);
    expect(simpleItems[0].type === 'assistant-block' && simpleItems[0].text).toBe('Previous turn text');
    expect(simpleItems[1].type === 'tool-activity' && simpleItems[1].toolEvents.length).toBe(2);
    expect(simpleItems[2].type === 'event' && simpleItems[2].event.eventId).toBe('e_start');
    expect(simpleItems[3].type === 'assistant-block' && simpleItems[3].daemonNoticeCode).toBe(
      DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
    );
    expect(simpleItems[4].type === 'event' && simpleItems[4].event.eventId).toBe('e_cont');
  });

  it('flushes pending tools before an authenticated daemon notice even without session.state', () => {
    const events: TimelineEvent[] = [
      makeEvent('e_t1', 1, 1000, 'tool.call', { tool: 'bash', input: 'ls' }),
      makeEvent('e_r1', 2, 1001, 'tool.result', { tool: 'bash', output: 'ok' }),
      makeEvent('e_notice', 3, 2000, 'assistant.text', {
        text: 'Watchdog notice',
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
      }),
      makeEvent('e_after', 4, 2100, 'assistant.text', { text: 'Normal reply after notice' }),
    ];

    const simpleItems = __buildViewItemsForTests(events, false);
    expect(simpleItems.map((item) => item.type)).toEqual([
      'tool-activity',
      'assistant-block',
      'assistant-block',
    ]);
    expect(simpleItems[1].type === 'assistant-block' && simpleItems[1].daemonNoticeCode).toBe(
      DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
    );
    expect(simpleItems[2].type === 'assistant-block' && simpleItems[2].daemonNoticeCode).toBeUndefined();
    expect(simpleItems[2].type === 'assistant-block' && simpleItems[2].text).toBe('Normal reply after notice');
  });

  it('does not merge an authenticated daemon notice into adjacent regular assistant prose', () => {
    const events: TimelineEvent[] = [
      makeEvent('e_a1', 1, 1000, 'assistant.text', { text: 'Hello ' }),
      makeEvent('e_a2', 2, 1010, 'assistant.text', { text: 'world' }),
      makeEvent('e_notice', 3, 1020, 'assistant.text', {
        text: 'Watchdog notice',
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
      }),
      makeEvent('e_b1', 4, 1030, 'assistant.text', { text: 'After notice' }),
    ];

    const items = __buildViewItemsForTests(events, false);
    expect(items.map((item) => item.type)).toEqual([
      'assistant-block',
      'assistant-block',
      'assistant-block',
    ]);
    expect(items[0].type === 'assistant-block' && items[0].text).toBe('Hello\nworld');
    expect(items[0].type === 'assistant-block' && items[0].daemonNoticeCode).toBeUndefined();
    expect(items[1].type === 'assistant-block' && items[1].daemonNoticeCode).toBe(
      DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
    );
    expect(items[2].type === 'assistant-block' && items[2].text).toBe('After notice');
  });

  it('keeps mid-turn compacting/stopping hooks deferred without shattering contiguous Simple View tool runs', () => {
    const events: TimelineEvent[] = [
      makeEvent('e_t1', 1, 1000, 'tool.call', { tool: 'read_file', input: 'a.ts' }),
      makeEvent('e_r1', 2, 1001, 'tool.result', { tool: 'read_file', output: 'ok' }),
      makeEvent('e_cmp', 3, 1100, 'session.state', { state: 'compacting' }),
      makeEvent('e_t2', 4, 1200, 'tool.call', { tool: 'read_file', input: 'b.ts' }),
      makeEvent('e_r2', 5, 1201, 'tool.result', { tool: 'read_file', output: 'ok' }),
      makeEvent('e_user', 6, 1300, 'user.message', { text: 'next' }),
    ];

    const items = __buildViewItemsForTests(events, false);
    expect(items.map((item) => item.type)).toEqual(['tool-activity', 'event', 'event']);
    expect(items[0].type === 'tool-activity' && items[0].toolEvents.length).toBe(2);
    expect(items[1].type === 'event' && items[1].event.eventId).toBe('e_cmp');
    expect(items[2].type === 'event' && items[2].event.eventId).toBe('e_user');
  });

  it('preserves Developer View exact chronology for tools, stopped/error states, and notices', () => {
    const events: TimelineEvent[] = [
      makeEvent('e_t1', 1, 1000, 'tool.call', { tool: 'read_file', input: 'a.ts' }),
      makeEvent('e_r1', 2, 1001, 'tool.result', { tool: 'read_file', output: 'ok' }),
      makeEvent('e_stop', 3, 1100, 'session.state', { state: 'stopped' }),
      makeEvent('e_err', 4, 1200, 'session.state', { state: 'error' }),
    ];

    const items = __buildViewItemsForTests(events, true);
    expect(items.map((item) => item.type)).toEqual(['event', 'event', 'event']);
    expect(items[1].type === 'event' && items[1].event.eventId).toBe('e_stop');
    expect(items[2].type === 'event' && items[2].event.eventId).toBe('e_err');
  });
});
