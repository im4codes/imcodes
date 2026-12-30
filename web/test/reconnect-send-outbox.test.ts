import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  enqueueReconnectOutboxEntry,
  flushReconnectOutboxForScope,
  flushReconnectOutboxForTarget,
  getReconnectOutboxEntries,
  getReconnectOutboxSize,
  markReconnectOutboxEntryHttpAccepted,
  resetReconnectOutboxForTests,
  settleReconnectOutboxEntry,
  subscribeReconnectOutboxScope,
} from '../src/util/reconnect-send-outbox.js';
import {
  isRetryableCommandFailedReason,
  isTerminalSessionSendError,
} from '../src/util/send-error-classification.js';

const sendSessionViaHttpMock = vi.hoisted(() => vi.fn());

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    sendSessionViaHttp: sendSessionViaHttpMock,
  };
});

describe('send-error-classification', () => {
  it('classifies transient network/offline/5xx errors as retryable and semantic/4xx rejections as terminal', () => {
    expect(isTerminalSessionSendError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isTerminalSessionSendError(new Error('WebSocket not connected'))).toBe(false);
    expect(isTerminalSessionSendError(new Error('Load failed'))).toBe(false);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 503: unavailable'), { status: 503 }))).toBe(false);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 502: bad gateway'), { status: 502 }))).toBe(false);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 408: timeout'), { status: 408 }))).toBe(false);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 429: rate limit'), { status: 429 }))).toBe(false);
    expect(isTerminalSessionSendError(new Error('daemon_offline'))).toBe(false);
    expect(isTerminalSessionSendError(new Error('ack_timeout'))).toBe(false);
    expect(isTerminalSessionSendError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false);

    expect(isTerminalSessionSendError(Object.assign(new Error('API 400: invalid'), { status: 400 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 401: unauth'), { status: 401 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 403: forbidden'), { status: 403 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 404: not found'), { status: 404 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 413: too large'), { status: 413 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 422: unprocessable'), { status: 422 }))).toBe(true);
    expect(isTerminalSessionSendError(new Error('WebSocket target server mismatch'))).toBe(true);
    expect(isTerminalSessionSendError(new Error('OUTBOUND_MESSAGE_TOO_LARGE'))).toBe(true);
    expect(isTerminalSessionSendError({ code: 'session_not_found' })).toBe(true);

    expect(isRetryableCommandFailedReason('daemon_offline')).toBe(true);
    expect(isRetryableCommandFailedReason('ack_timeout')).toBe(true);
    expect(isRetryableCommandFailedReason('session_not_found')).toBe(false);
    expect(isRetryableCommandFailedReason('forbidden')).toBe(false);
  });
});

describe('reconnect-send-outbox', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sendSessionViaHttpMock.mockReset();
    resetReconnectOutboxForTests();
  });

  afterEach(() => {
    resetReconnectOutboxForTests();
    vi.useRealTimers();
  });

  it('keeps multiple offline messages queued through 5+ minutes of transient HTTP failures and flushes strictly in FIFO order on reconnect', async () => {
    sendSessionViaHttpMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const scope = { serverId: 'srv-a', sessionName: 'deck_proj_brain' };
    const listener = vi.fn();
    const unsub = subscribeReconnectOutboxScope(scope, listener);

    enqueueReconnectOutboxEntry({
      scope,
      commandId: 'cmd-1',
      text: 'M1',
      extra: { aliases: { a: '1' } },
      initialNextRetryAtMs: Date.now() + 1_000,
    });
    enqueueReconnectOutboxEntry({
      scope,
      commandId: 'cmd-2',
      text: 'M2',
      extra: { deliveryMode: 'queue' },
      initialNextRetryAtMs: Date.now() + 1_000,
    });
    enqueueReconnectOutboxEntry({
      scope,
      commandId: 'cmd-3',
      text: 'M3',
      initialNextRetryAtMs: Date.now() + 1_000,
    });

    expect(getReconnectOutboxSize()).toBe(3);
    expect(getReconnectOutboxEntries(scope).map((e) => e.commandId)).toEqual(['cmd-1', 'cmd-2', 'cmd-3']);

    // Simulate >5 minutes completely offline with HTTP throwing TypeError.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1_000);
    // All 3 entries stay alive (never dropped or failed).
    expect(getReconnectOutboxEntries(scope).map((e) => e.commandId)).toEqual(['cmd-1', 'cmd-2', 'cmd-3']);
    // Strict FIFO head-of-line blocking: HTTP fallback only tries M1 while disconnected.
    expect(sendSessionViaHttpMock.mock.calls.every((call) => (call[1] as { commandId?: string }).commandId === 'cmd-1')).toBe(true);

    // Reconnect WS for srv-a -> all 3 flush immediately in strict FIFO order with exact original commandIds & extras.
    const wsSent: Array<Record<string, unknown>> = [];
    const ws = {
      connected: true,
      targetsServer: (id: string) => id === 'srv-a',
      getExternalRelayOrigin: () => null,
      sendSessionCommand: (_type: string, payload: Record<string, unknown>) => { wsSent.push(payload); },
      sendSessionCommandUrgent: (_type: string, payload: Record<string, unknown>) => { wsSent.push(payload); },
    };

    const count = await flushReconnectOutboxForTarget({ serverId: 'srv-a', accountUserId: null }, { force: true, ws });
    expect(count).toBe(3);
    expect(wsSent.map((p) => [p.commandId, p.text])).toEqual([
      ['cmd-1', 'M1'],
      ['cmd-2', 'M2'],
      ['cmd-3', 'M3'],
    ]);
    expect(wsSent[0]?.aliases).toEqual({ a: '1' });
    expect(wsSent[1]?.deliveryMode).toBe('queue');

    // Settle all 3 -> outbox is empty and zero timers remain!
    settleReconnectOutboxEntry('cmd-1');
    settleReconnectOutboxEntry('cmd-2');
    settleReconnectOutboxEntry('cmd-3');
    expect(getReconnectOutboxSize()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(listener).toHaveBeenCalled();
    unsub();
  });

  it('isolates entries strictly by (externalRelayOrigin, accountUserId, serverId, sessionName)', async () => {
    const sentA: string[] = [];
    const wsA = {
      connected: true,
      targetsServer: (id: string) => id === 'srv-a',
      getExternalRelayOrigin: () => null,
      sendSessionCommand: (_t: string, p: Record<string, unknown>) => { sentA.push(String(p.commandId)); },
      sendSessionCommandUrgent: (_t: string, p: Record<string, unknown>) => { sentA.push(String(p.commandId)); },
    };

    enqueueReconnectOutboxEntry({
      scope: { serverId: 'srv-a', accountUserId: null, sessionName: 'deck_a_brain' },
      commandId: 'cmd-primary-a1',
      text: 'A1',
    });
    enqueueReconnectOutboxEntry({
      scope: { serverId: 'srv-a', accountUserId: null, sessionName: 'deck_a_sub' },
      commandId: 'cmd-primary-a2',
      text: 'A2',
    });
    enqueueReconnectOutboxEntry({
      scope: { serverId: 'srv-b', accountUserId: null, sessionName: 'deck_b_brain' },
      commandId: 'cmd-primary-b',
      text: 'B',
    });
    enqueueReconnectOutboxEntry({
      scope: { serverId: 'srv-a', accountUserId: 'companion-1', sessionName: 'deck_a_brain' },
      commandId: 'cmd-companion-a',
      text: 'CA',
    });
    enqueueReconnectOutboxEntry({
      scope: { externalRelayOrigin: 'https://relay.example.com', serverId: 'srv-a', accountUserId: null, sessionName: 'deck_a_brain' },
      commandId: 'cmd-relay-a',
      text: 'RA',
    });

    await flushReconnectOutboxForTarget({ serverId: 'srv-a', accountUserId: null, externalRelayOrigin: null }, { force: true, ws: wsA });
    expect(sentA).toEqual(['cmd-primary-a1', 'cmd-primary-a2']);
  });

  it('settles and surfaces terminal HTTP errors without retrying infinitely', async () => {
    sendSessionViaHttpMock.mockRejectedValueOnce(Object.assign(new Error('API 403: forbidden'), { status: 403 }));
    const onTerminalError = vi.fn();
    const scope = { serverId: 'srv-a', sessionName: 'deck_a_brain' };

    enqueueReconnectOutboxEntry({
      scope,
      commandId: 'cmd-403',
      text: 'blocked',
      initialNextRetryAtMs: Date.now(),
      onTerminalError,
    });

    await flushReconnectOutboxForScope(scope, { force: true });
    expect(onTerminalError).toHaveBeenCalledTimes(1);
    expect(getReconnectOutboxSize()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes httpAccepted entries when WS reconnects with force: true so unacked HTTP sends reconcile cleanly', async () => {
    const scope = { serverId: 'srv-a', sessionName: 'deck_a_brain' };
    enqueueReconnectOutboxEntry({
      scope,
      commandId: 'cmd-http-ok',
      text: 'after http 200',
    });
    markReconnectOutboxEntryHttpAccepted('cmd-http-ok');

    // Backoff flush skips httpAccepted entry when not forced.
    const wsSent: string[] = [];
    const ws = {
      connected: true,
      targetsServer: (id: string) => id === 'srv-a',
      getExternalRelayOrigin: () => null,
      sendSessionCommand: (_t: string, p: Record<string, unknown>) => { wsSent.push(String(p.commandId)); },
      sendSessionCommandUrgent: (_t: string, p: Record<string, unknown>) => { wsSent.push(String(p.commandId)); },
    };
    await flushReconnectOutboxForScope(scope, { ws });
    expect(wsSent).toEqual([]);

    // Forced reconnect flush replays it over WS with the same commandId.
    await flushReconnectOutboxForScope(scope, { force: true, ws });
    expect(wsSent).toEqual(['cmd-http-ok']);
  });
});
