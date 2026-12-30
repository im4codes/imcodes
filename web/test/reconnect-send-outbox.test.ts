import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID, MSG_COMMAND_FAILED } from '@shared/ack-protocol.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import {
  RECONNECT_OUTBOX_CONFIRM_WAIT_MS,
  RECONNECT_OUTBOX_FLUSH_BATCH_SIZE,
  RECONNECT_OUTBOX_FLUSH_COALESCE_MS,
  RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS,
  cancelReconnectOutboxEntry,
  enqueueReconnectOutboxEntry,
  flushReconnectOutboxForScope,
  flushReconnectOutboxForTarget,
  getReconnectOutboxEntries,
  getReconnectOutboxSettledOutcome,
  getReconnectOutboxSize,
  hasReconnectOutboxEntry,
  isUnsentLocalOutboxEntry,
  markReconnectOutboxEntryEverOfflineOrFailed,
  markReconnectOutboxEntryHttpAccepted,
  promoteAwaitingQueuedEntriesForTarget,
  registerBackgroundTerminalErrorHandler,
  resetReconnectOutboxForTests,
  scheduleCoalescedTargetFlush,
  setGlobalBackgroundOutcomeHandler,
  settleAwaitingLiveQueuedEntriesForScope,
  settleReconnectOutboxEntry,
  shouldTreatDuplicateAckAsAccepted,
  subscribeReconnectOutboxScope,
  updateReconnectOutboxEntryText,
  type BackgroundOutcomeEvent,
  type ReconnectOutboxWsClient,
} from '../src/util/reconnect-send-outbox.js';
import {
  WS_OUTBOUND_MESSAGE_TOO_LARGE,
  WS_TARGET_SERVER_MISMATCH,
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

function makeFakeWs(opts: {
  serverId: string;
  accountUserId?: string | null;
  externalRelayOrigin?: string | null;
  connected?: boolean;
  onSend?: (payload: Record<string, unknown>) => void;
}): ReconnectOutboxWsClient & { emit: (msg: Record<string, unknown>) => void; listenerCount: () => number } {
  const listeners = new Set<(msg: Record<string, unknown>) => void>();
  return {
    connected: opts.connected ?? true,
    targetsServer: (id: string) => id === opts.serverId,
    getExplicitAccountUserId: () => opts.accountUserId,
    getExternalRelayOrigin: () => opts.externalRelayOrigin ?? null,
    sendSessionCommand: (_type: string, payload: Record<string, unknown>) => {
      opts.onSend?.(payload);
    },
    sendSessionCommandUrgent: (_type: string, payload: Record<string, unknown>) => {
      opts.onSend?.(payload);
    },
    onMessage: (handler: (msg: Record<string, unknown>) => void) => {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
    emit: (msg: Record<string, unknown>) => {
      for (const h of [...listeners]) h(msg);
    },
    listenerCount: () => listeners.size,
  };
}

describe('send-error-classification', () => {
  it('classifies transient network/offline/5xx errors as retryable and semantic/4xx rejections as terminal (including exact WS error strings)', () => {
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

    // Exact WS error literals thrown by WsClient
    expect(isTerminalSessionSendError(new Error(WS_OUTBOUND_MESSAGE_TOO_LARGE))).toBe(true);
    expect(isTerminalSessionSendError(new Error('Message too large'))).toBe(true);
    expect(isTerminalSessionSendError(new Error(WS_TARGET_SERVER_MISMATCH))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 400: invalid'), { status: 400 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 401: unauth'), { status: 401 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 403: forbidden'), { status: 403 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 404: not found'), { status: 404 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 405: method not allowed'), { status: 405 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 409: conflict'), { status: 409 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 410: gone'), { status: 410 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 413: too large'), { status: 413 }))).toBe(true);
    expect(isTerminalSessionSendError(Object.assign(new Error('API 422: unprocessable'), { status: 422 }))).toBe(true);
    expect(isTerminalSessionSendError(new Error('OUTBOUND_MESSAGE_TOO_LARGE'))).toBe(true);
    expect(isTerminalSessionSendError({ code: 'session_not_found' })).toBe(true);
    expect(isTerminalSessionSendError({ code: 'unsupported_command' })).toBe(true);

    expect(isRetryableCommandFailedReason('daemon_offline')).toBe(true);
    expect(isRetryableCommandFailedReason('ack_timeout')).toBe(true);
    // Explicit retryable: true daemon_error (e.g. server rate-limit / restart)
    expect(isRetryableCommandFailedReason('daemon_error', true)).toBe(true);
    expect(isRetryableCommandFailedReason('daemon_error', false)).toBe(false);
    expect(isRetryableCommandFailedReason('session_not_found', true)).toBe(false);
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

  it('keeps multiple offline messages queued through 5+ minutes without 50ms tail spinning and flushes strictly in FIFO order', async () => {
    sendSessionViaHttpMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const scope = { serverId: 'srv-a', accountUserId: null, sessionName: 'deck_proj_brain' };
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
    // Bounded backoff (~1s+2s+4s+8s+15s*19 ≈ ~24 attempts, nowhere near 6000 50ms spins!).
    expect(sendSessionViaHttpMock.mock.calls.length).toBeLessThan(40);
    expect(sendSessionViaHttpMock.mock.calls.every((call) => (call[1] as { commandId?: string }).commandId === 'cmd-1')).toBe(true);
    expect(getReconnectOutboxEntries(scope).map((e) => e.commandId)).toEqual(['cmd-1', 'cmd-2', 'cmd-3']);

    const wsSent: Array<Record<string, unknown>> = [];
    const ws = makeFakeWs({
      serverId: 'srv-a',
      accountUserId: null,
      onSend: (payload) => wsSent.push(payload),
    });

    const count = await flushReconnectOutboxForTarget({ serverId: 'srv-a', accountUserId: null }, { force: true, ws });
    expect(count).toBe(3);
    expect(wsSent.map((p) => [p.commandId, p.text])).toEqual([
      ['cmd-1', 'M1'],
      ['cmd-2', 'M2'],
      ['cmd-3', 'M3'],
    ]);
    expect(wsSent[0]?.aliases).toEqual({ a: '1' });
    expect(wsSent[1]?.deliveryMode).toBe('queue');

    settleReconnectOutboxEntry(scope, 'cmd-1', ws);
    settleReconnectOutboxEntry(scope, 'cmd-2', ws);
    settleReconnectOutboxEntry(scope, 'cmd-3', ws);
    expect(getReconnectOutboxSize()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(listener).toHaveBeenCalled();
    unsub();
  });

  it('never evicts entry #1 when 101 offline messages are queued and flushes all 101 in bounded FIFO batches', async () => {
    const scope = { serverId: 'srv-batch', accountUserId: null, sessionName: 'deck_batch_brain' };
    for (let i = 1; i <= 101; i++) {
      enqueueReconnectOutboxEntry({
        scope,
        commandId: `cmd-${i}`,
        text: `M${i}`,
        parkedByTimeline: true,
      });
    }
    expect(getReconnectOutboxSize()).toBe(101);
    expect(getReconnectOutboxEntries(scope)[0]?.commandId).toBe('cmd-1');
    expect(getReconnectOutboxEntries(scope)[100]?.commandId).toBe('cmd-101');

    const wsSent: string[] = [];
    const ws = makeFakeWs({
      serverId: 'srv-batch',
      accountUserId: null,
      onSend: (p) => wsSent.push(String(p.commandId)),
    });

    // First forced batch emits at most RECONNECT_OUTBOX_FLUSH_BATCH_SIZE (25).
    const first = await flushReconnectOutboxForScope(scope, { force: true, ws });
    expect(first).toBe(RECONNECT_OUTBOX_FLUSH_BATCH_SIZE);
    expect(wsSent.slice(0, 3)).toEqual(['cmd-1', 'cmd-2', 'cmd-3']);

    // Settle batch 1 and advance through remaining batches until all 101 are delivered in order.
    for (const id of [...wsSent]) settleReconnectOutboxEntry(scope, id, ws);
    for (let round = 0; round < 10 && getReconnectOutboxSize() > 0; round++) {
      await vi.advanceTimersByTimeAsync(100);
      for (const id of wsSent.slice(-RECONNECT_OUTBOX_FLUSH_BATCH_SIZE)) {
        settleReconnectOutboxEntry(scope, id, ws);
      }
    }
    expect(getReconnectOutboxSize()).toBe(0);
    expect(wsSent).toHaveLength(101);
    expect(wsSent[0]).toBe('cmd-1');
    expect(wsSent[100]).toBe('cmd-101');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('strictly isolates accounts, relays, and composite (scope, commandId) keys with zero wildcard matching', async () => {
    const sentPrimary: string[] = [];
    const wsPrimary = makeFakeWs({
      serverId: 'srv-a',
      accountUserId: undefined, // default primary (must resolve to null, NEVER wildcard!)
      onSend: (p) => sentPrimary.push(String(p.commandId)),
    });
    const sentCompanion: string[] = [];
    const wsCompanion = makeFakeWs({
      serverId: 'srv-a',
      accountUserId: 'companion-1',
      onSend: (p) => sentCompanion.push(String(p.commandId)),
    });

    const primaryScope = { serverId: 'srv-a', accountUserId: null, sessionName: 'deck_a_brain' };
    const companionScope = { serverId: 'srv-a', accountUserId: 'companion-1', sessionName: 'deck_a_brain' };
    const relayScope = { externalRelayOrigin: 'https://relay.example.com', serverId: 'srv-a', accountUserId: null, sessionName: 'deck_a_brain' };

    // Reuse the EXACT same commandId across all 3 scopes!
    enqueueReconnectOutboxEntry({ scope: primaryScope, commandId: 'shared-id', text: 'PRIMARY' });
    enqueueReconnectOutboxEntry({ scope: companionScope, commandId: 'shared-id', text: 'COMPANION' });
    enqueueReconnectOutboxEntry({ scope: relayScope, commandId: 'shared-id', text: 'RELAY' });

    await flushReconnectOutboxForTarget({ serverId: 'srv-a', externalRelayOrigin: null }, { force: true, ws: wsPrimary });
    expect(sentPrimary).toEqual(['shared-id']);
    expect(hasReconnectOutboxEntry(companionScope, 'shared-id', wsCompanion)).toBe(true);
    expect(hasReconnectOutboxEntry(relayScope, 'shared-id')).toBe(true);

    // Settling primary MUST NOT delete companion or relay!
    settleReconnectOutboxEntry(primaryScope, 'shared-id', wsPrimary);
    expect(hasReconnectOutboxEntry(primaryScope, 'shared-id', wsPrimary)).toBe(false);
    expect(hasReconnectOutboxEntry(companionScope, 'shared-id', wsCompanion)).toBe(true);
    expect(hasReconnectOutboxEntry(relayScope, 'shared-id')).toBe(true);

    // Wrong-account WS must NOT send companion entry.
    await flushReconnectOutboxForScope(companionScope, { force: true, ws: wsPrimary });
    expect(sentPrimary).toEqual(['shared-id']);
    await flushReconnectOutboxForScope(companionScope, { force: true, ws: wsCompanion });
    expect(sentCompanion).toEqual(['shared-id']);
  });

  it('recovers from wedged HTTP promise via finite timeout, self-heals unacked HTTP 200 after confirmWaitMs, and ignores late settled callbacks', async () => {
    let resolveWedged!: () => void;
    sendSessionViaHttpMock.mockImplementationOnce(() => new Promise<void>((res) => { resolveWedged = res; }));
    const onRequestBackfill = vi.fn();
    const scope = { serverId: 'srv-t', accountUserId: null, sessionName: 'deck_t_brain' };

    enqueueReconnectOutboxEntry({
      scope,
      commandId: 'cmd-wedge',
      text: 'wedge',
      initialNextRetryAtMs: Date.now(),
      onRequestBackfill,
    });

    const flushPromise = flushReconnectOutboxForScope(scope, { force: true });
    // Wedged HTTP promise times out after RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS
    await vi.advanceTimersByTimeAsync(RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS + 50);
    await flushPromise;
    expect(hasReconnectOutboxEntry(scope, 'cmd-wedge')).toBe(true);

    // Next attempt returns HTTP 200 but NO daemon ACK ever arrives -> self-heals after CONFIRM_WAIT_MS
    sendSessionViaHttpMock.mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getReconnectOutboxEntries(scope)[0]?.httpAccepted).toBe(true);

    // Late resolution of wedged attempt #1 MUST NOT overwrite or crash.
    resolveWedged();
    await Promise.resolve();
    expect(getReconnectOutboxEntries(scope)[0]?.httpAccepted).toBe(true);

    // After CONFIRM_WAIT_MS without ack, backfill fires and entry re-enters bounded retry.
    sendSessionViaHttpMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(RECONNECT_OUTBOX_CONFIRM_WAIT_MS + 100);
    expect(onRequestBackfill).toHaveBeenCalledTimes(1);
    expect(hasReconnectOutboxEntry(scope, 'cmd-wedge')).toBe(true);
    expect(getReconnectOutboxEntries(scope)[0]?.httpAccepted).toBe(false);

    // Settling prevents stale late re-enqueue of the exact same commandId!
    settleReconnectOutboxEntry(scope, 'cmd-wedge');
    enqueueReconnectOutboxEntry({ scope, commandId: 'cmd-wedge', text: 'stale-reenqueue' });
    expect(hasReconnectOutboxEntry(scope, 'cmd-wedge')).toBe(false);
  });

  it('settles unmounted background sessions via target WS listener, routes terminal errors, treats retried duplicate_command_id as backfill, and detaches when empty', async () => {
    const ws = makeFakeWs({ serverId: 'srv-bg', accountUserId: null, connected: false });
    const bgErrors: Array<{ sessionName: string; commandId: string; err: unknown }> = [];
    const unsubBg = registerBackgroundTerminalErrorHandler(
      { serverId: 'srv-bg', accountUserId: null },
      (_scopeKey, sessionName, commandId, err) => bgErrors.push({ sessionName, commandId, err }),
      ws,
    );
    const onBackfill = vi.fn();
    const scopeA = { serverId: 'srv-bg', accountUserId: null, sessionName: 'deck_bg_A' };

    enqueueReconnectOutboxEntry({
      scope: scopeA,
      commandId: 'cmd-bg-ok',
      text: 'ok',
      ws,
      initialNextRetryAtMs: Number.POSITIVE_INFINITY,
    });
    enqueueReconnectOutboxEntry({
      scope: scopeA,
      commandId: 'cmd-bg-403',
      text: 'denied',
      ws,
      initialNextRetryAtMs: Number.POSITIVE_INFINITY,
    });
    const scopeDup = { serverId: 'srv-bg', accountUserId: null, sessionName: 'deck_bg_DUP' };
    enqueueReconnectOutboxEntry({
      scope: scopeDup,
      commandId: 'cmd-bg-dup',
      text: 'dup',
      ws,
      initialNextRetryAtMs: Number.POSITIVE_INFINITY,
      lastTransport: 'ws',
      onRequestBackfill: onBackfill,
    });
    // Perform a real 2nd write attempt (HTTP fallback) in its own scope so dispatchedCount === 2.
    sendSessionViaHttpMock.mockResolvedValueOnce(undefined);
    await flushReconnectOutboxForScope(scopeDup, { force: true, preferHttp: true, ws });
    expect(ws.listenerCount()).toBe(1);

    // Accepted ack settles cmd-bg-ok immediately.
    ws.emit({ type: 'command.ack', session: 'deck_bg_A', commandId: 'cmd-bg-ok', status: 'accepted' });
    expect(hasReconnectOutboxEntry(scopeA, 'cmd-bg-ok', ws)).toBe(false);

    // Terminal error ack invokes background terminal error handler.
    ws.emit({ type: 'command.ack', session: 'deck_bg_A', commandId: 'cmd-bg-403', status: 'error', error: 'forbidden' });
    expect(hasReconnectOutboxEntry(scopeA, 'cmd-bg-403', ws)).toBe(false);
    expect(bgErrors).toHaveLength(1);
    expect(bgErrors[0]?.commandId).toBe('cmd-bg-403');

    // duplicate_command_id on an already-dispatched entry stops retry & fires backfill without terminal error!
    ws.emit({ type: 'command.ack', session: 'deck_bg_DUP', commandId: 'cmd-bg-dup', status: 'error', error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID });
    expect(hasReconnectOutboxEntry(scopeDup, 'cmd-bg-dup', ws)).toBe(false);
    expect(onBackfill).toHaveBeenCalledTimes(1);
    expect(bgErrors).toHaveLength(1);

    // Target WS listener auto-detaches once outbox empties!
    expect(ws.listenerCount()).toBe(0);
    unsubBg();
  });

  it('supports atomic edit and cancel only on unsent pure-local entries and coalesces burst reconnect notifications', async () => {
    const sent: Array<{ id: string; text: string }> = [];
    const ws = makeFakeWs({
      serverId: 'srv-c',
      accountUserId: null,
      connected: true,
      onSend: (p) => sent.push({ id: String(p.commandId), text: String(p.text) }),
    });
    const scope = { serverId: 'srv-c', accountUserId: null, sessionName: 'deck_c_brain' };

    enqueueReconnectOutboxEntry({ scope, commandId: 'cmd-edit', text: 'old text', initialNextRetryAtMs: Number.POSITIVE_INFINITY, ws });
    enqueueReconnectOutboxEntry({ scope, commandId: 'cmd-cancel', text: 'never send', initialNextRetryAtMs: Number.POSITIVE_INFINITY, ws });

    expect(isUnsentLocalOutboxEntry(scope, 'cmd-edit', ws)).toBe(true);
    expect(updateReconnectOutboxEntryText(scope, 'cmd-edit', 'edited text', { aliases: { x: '1' } }, ws)).toBe(true);
    expect(cancelReconnectOutboxEntry(scope, 'cmd-cancel', ws)).toBe(true);
    expect(hasReconnectOutboxEntry(scope, 'cmd-cancel', ws)).toBe(false);

    // Coalesce rapid reconnect bursts into a SINGLE flush pass.
    scheduleCoalescedTargetFlush({ serverId: 'srv-c', accountUserId: null }, { force: true, ws });
    ws.emit({ type: DAEMON_MSG.RECONNECTED });
    ws.emit({ type: 'session.event', event: 'connected' });
    ws.emit({ type: MSG_COMMAND_FAILED, session: 'deck_c_brain', commandId: 'cmd-edit', reason: 'daemon_error', retryable: true });

    await vi.advanceTimersByTimeAsync(RECONNECT_OUTBOX_FLUSH_COALESCE_MS + 10);
    expect(sent).toEqual([{ id: 'cmd-edit', text: 'edited text' }]);

    // Once dispatched, atomic local edit/cancel MUST return false!
    expect(isUnsentLocalOutboxEntry(scope, 'cmd-edit', ws)).toBe(false);
    expect(updateReconnectOutboxEntryText(scope, 'cmd-edit', 'too late', undefined, ws)).toBe(false);
    expect(cancelReconnectOutboxEntry(scope, 'cmd-edit', ws)).toBe(false);

    // Also verify HTTP 200 accepted entry can be settled cleanly.
    enqueueReconnectOutboxEntry({ scope, commandId: 'cmd-http-ok', text: 'http', ws });
    markReconnectOutboxEntryHttpAccepted(scope, 'cmd-http-ok', ws);
    expect(getReconnectOutboxEntries(scope, ws).find((e) => e.commandId === 'cmd-http-ok')?.httpAccepted).toBe(true);
    expect(isUnsentLocalOutboxEntry(scope, 'cmd-http-ok', ws)).toBe(false);
  });

  it('isolates implicit companion accounts, pins explicit null on HTTP, and aborts wedged fetch signals', async () => {
    const sentB: string[] = [];
    const wsImplicitA: ReconnectOutboxWsClient = {
      connected: false,
      targetsServer: (id: string) => id === 'srv-imp',
      getExternalRelayOrigin: () => null,
      getExplicitAccountUserId: () => undefined,
      getAccountUserId: () => 'acct-A',
      sendSessionCommand: vi.fn(),
      sendSessionCommandUrgent: vi.fn(),
    };
    const wsImplicitB: ReconnectOutboxWsClient = {
      connected: true,
      targetsServer: (id: string) => id === 'srv-imp',
      getExternalRelayOrigin: () => null,
      getExplicitAccountUserId: () => undefined,
      getAccountUserId: () => 'acct-B',
      sendSessionCommand: (_t, p) => { sentB.push(String(p.commandId)); },
      sendSessionCommandUrgent: (_t, p) => { sentB.push(String(p.commandId)); },
    };

    enqueueReconnectOutboxEntry({
      scope: { serverId: 'srv-imp', sessionName: 'deck_imp_brain' },
      commandId: 'cmd-acct-a',
      text: 'from A',
      ws: wsImplicitA,
    });
    // wsImplicitB (getAccountUserId='acct-B') MUST NEVER flush acct-A's message!
    await flushReconnectOutboxForTarget({ serverId: 'srv-imp' }, { force: true, ws: wsImplicitB });
    expect(sentB).toEqual([]);
    expect(hasReconnectOutboxEntry({ serverId: 'srv-imp', sessionName: 'deck_imp_brain' }, 'cmd-acct-a', wsImplicitA)).toBe(true);

    // Explicit primary `null` stays pinned as `{ accountUserId: null }` on HTTP fallback AND timeout aborts signal!
    let capturedOptions: { accountUserId?: string | null; signal?: AbortSignal } | undefined;
    sendSessionViaHttpMock.mockImplementationOnce((_srv, _payload, opts) => {
      capturedOptions = opts;
      return new Promise<void>(() => { /* never resolves */ });
    });
    const primaryScope = { serverId: 'srv-pin', accountUserId: null, sessionName: 'deck_pin_brain' };
    enqueueReconnectOutboxEntry({ scope: primaryScope, commandId: 'cmd-pin', text: 'pinned', initialNextRetryAtMs: Date.now() });
    const p = flushReconnectOutboxForScope(primaryScope, { force: true });
    expect(capturedOptions?.accountUserId).toBe(null);
    expect(capturedOptions?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS + 50);
    await p;
    expect(capturedOptions?.signal?.aborted).toBe(true);
  });

  it('tracks live WS queued promotion on disconnect, global background outcomes, and idempotent retried duplicate_command_id', async () => {
    const outcomes: BackgroundOutcomeEvent[] = [];
    setGlobalBackgroundOutcomeHandler((e) => outcomes.push(e));
    try {
      const ws = makeFakeWs({ serverId: 'srv-p5', accountUserId: null, connected: true });
      const scope = { serverId: 'srv-p5', accountUserId: null, sessionName: 'deck_p5_brain' };

      // 1. Live WS queued send drained when still connected
      enqueueReconnectOutboxEntry({
        scope,
        commandId: 'cmd-live-drain',
        text: 'fast drain',
        transportQueuedMode: true,
        lastTransport: 'ws',
        awaitingLiveAck: true,
        parkedByTimeline: true,
        ws,
      });
      expect(settleAwaitingLiveQueuedEntriesForScope(scope, ws)).toBe(1);
      expect(hasReconnectOutboxEntry(scope, 'cmd-live-drain', ws)).toBe(false);

      // 2. Live WS queued send promoted on disconnect -> NOT drained by empty snapshot!
      enqueueReconnectOutboxEntry({
        scope,
        commandId: 'cmd-live-drop',
        text: 'survive drop',
        transportQueuedMode: true,
        lastTransport: 'ws',
        awaitingLiveAck: true,
        parkedByTimeline: true,
        ws,
      });
      expect(promoteAwaitingQueuedEntriesForTarget({ serverId: 'srv-p5', accountUserId: null }, ws)).toBe(1);
      expect(settleAwaitingLiveQueuedEntriesForScope(scope, ws)).toBe(0);
      expect(getReconnectOutboxEntries(scope, ws)[0]?.everOfflineOrFailed).toBe(true);

      // 3. First-time collision (dispatchedCount=1, never retried) is NOT treated as accepted duplicate
      enqueueReconnectOutboxEntry({
        scope,
        commandId: 'cmd-first-dup',
        text: 'first collision',
        lastTransport: 'ws',
        ws,
      });
      expect(shouldTreatDuplicateAckAsAccepted(scope, 'cmd-first-dup', ws)).toBe(false);

      // 4. Retried entry (2 actual writes) receiving dual duplicate_command_id stays idempotently accepted on BOTH frames!
      sendSessionViaHttpMock.mockResolvedValueOnce(undefined);
      await flushReconnectOutboxForScope(scope, { force: true, preferHttp: true, ws });
      await flushReconnectOutboxForScope(scope, { force: true, preferHttp: true, ws });
      expect(shouldTreatDuplicateAckAsAccepted(scope, 'cmd-live-drop', ws)).toBe(true);
      settleReconnectOutboxEntry(scope, 'cmd-live-drop', ws, 'duplicate_retried');
      // 2nd identical frame after outbox entry was deleted STILL returns true!
      expect(shouldTreatDuplicateAckAsAccepted(scope, 'cmd-live-drop', ws)).toBe(true);
      expect(getReconnectOutboxSettledOutcome(scope, 'cmd-live-drop', ws)).toBe('duplicate_retried');
    } finally {
      setGlobalBackgroundOutcomeHandler(null);
    }
    expect(outcomes).toEqual([]);
  });

  it('bounds keepParkedCommandId with finite deadline, never parks siblings, and preserves inFlight when marking transient failure', async () => {
    const scope = { externalRelayOrigin: null, accountUserId: 'u-r5', serverId: 'srv-r5', sessionName: 's-r5' };
    const ws = makeFakeWs({ connected: true, accountUserId: 'u-r5', serverId: 'srv-r5' });
    enqueueReconnectOutboxEntry({ scope, commandId: 'cmd-head', text: 'head', ws, parkedByTimeline: true });
    enqueueReconnectOutboxEntry({ scope, commandId: 'cmd-sib', text: 'sib', ws, parkedByTimeline: true });

    const before = Date.now();
    await flushReconnectOutboxForScope(scope, { force: true, keepParkedCommandId: 'cmd-head', ws });
    const entries = getReconnectOutboxEntries(scope, ws);
    const head = entries.find((e) => e.commandId === 'cmd-head');
    const sib = entries.find((e) => e.commandId === 'cmd-sib');

    expect(head?.parkedByTimeline).toBe(false);
    expect(Number.isFinite(head?.nextRetryAtMs ?? NaN)).toBe(true);
    expect((head?.nextRetryAtMs ?? 0) - before).toBeGreaterThanOrEqual(RECONNECT_OUTBOX_CONFIRM_WAIT_MS - 50);

    expect(sib?.parkedByTimeline).toBe(false);
    expect(Number.isFinite(sib?.nextRetryAtMs ?? NaN)).toBe(true);
    expect((sib?.nextRetryAtMs ?? 0) - before).toBeLessThan(RECONNECT_OUTBOX_CONFIRM_WAIT_MS);

    // Marking transient failure while HTTP is in-flight must set everOfflineOrFailed without unlocking inFlight.
    const scopeHttp = { externalRelayOrigin: null, accountUserId: 'u-r5', serverId: 'srv-r5', sessionName: 's-r5-http' };
    let resolveHttp!: () => void;
    sendSessionViaHttpMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveHttp = r; }));
    const wsOff = makeFakeWs({ connected: false, accountUserId: 'u-r5', serverId: 'srv-r5' });
    enqueueReconnectOutboxEntry({ scope: scopeHttp, commandId: 'cmd-inf', text: 'inflight', ws: wsOff });
    const flushPromise = flushReconnectOutboxForScope(scopeHttp, { force: true, preferHttp: true, ws: wsOff });
    await vi.advanceTimersByTimeAsync(0);
    markReconnectOutboxEntryEverOfflineOrFailed(scopeHttp, 'cmd-inf', wsOff);
    const infEntry = getReconnectOutboxEntries(scopeHttp, wsOff).find((e) => e.commandId === 'cmd-inf');
    expect(infEntry?.inFlight).toBe(true);
    expect(infEntry?.everOfflineOrFailed).toBe(true);
    resolveHttp();
    await flushPromise;
  });
});
