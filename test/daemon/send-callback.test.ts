/**
 * Tests for `imcodes send --callback <url>` across all layers:
 * 1. Shared contract & validation (`shared/send-callback.ts`, `shared/send-command-mode.ts`)
 * 2. Daemon async watcher & HTTP POST delivery (`src/daemon/send-callback.ts`)
 * 3. Real hook-server `/send-callback` routing, version skew, auth, capacity & broadcast
 * 4. CLI helper fail-closed behavior (`src/cli/send-callback.ts`, `src/cli/send-output.ts`)
 */
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../src/store/session-store.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import {
  SEND_CALLBACK_DOC_HEADER,
  SEND_CALLBACK_ERRORS,
  SEND_CALLBACK_EVENT,
  SEND_CALLBACK_HOOK_PATH,
  SEND_CALLBACK_LIMITS,
  SEND_CALLBACK_STATUSES,
  SEND_CALLBACK_USER_AGENT,
  formatSendCallbackDocBlock,
  parseCallbackHeaderEntry,
  parseCallbackMetaJson,
  truncateUtf8,
  validateSendCallbackRequest,
  type SendCallbackPayload,
} from '../../shared/send-callback.js';
import { validateSendCommandRequest } from '../../shared/send-command-mode.js';
import { AGENT_DELEGATION_SENDER_MARKER } from '../../shared/agent-delegation.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';

const getSessionMock = vi.hoisted(() => vi.fn());
const upsertSessionMock = vi.hoisted(() => vi.fn());
const listSessionsMock = vi.hoisted(() => vi.fn(() => [] as SessionRecord[]));
const sendProcessMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const stopSessionNowMock = vi.hoisted(() => vi.fn(() => true));
const getTransportRuntimeMock = vi.hoisted(() => vi.fn());
const readSenderParticipantTurnMock = vi.hoisted(() => vi.fn(() => null as null | { actorUserId: string; authority: string | null; hasHumanParticipant?: boolean }));
const loggerWarnMock = vi.hoisted(() => vi.fn());
const loggerDebugMock = vi.hoisted(() => vi.fn());
const timelineHandlers = vi.hoisted(() => new Set<(e: TimelineEvent) => void>());

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
  upsertSession: upsertSessionMock,
  listSessions: listSessionsMock,
}));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: vi.fn((e: TimelineEvent) => {
      for (const h of Array.from(timelineHandlers)) h(e);
      return e;
    }),
    on: vi.fn((h: (e: TimelineEvent) => void) => {
      timelineHandlers.add(h);
      return () => { timelineHandlers.delete(h); };
    }),
  },
}));
vi.mock('../../src/daemon/command-handler.js', () => ({
  sendProcessSessionMessageForAutomation: sendProcessMock,
  stopSessionNow: stopSessionNowMock,
}));
vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: getTransportRuntimeMock,
  ensureTransportRuntimeAvailable: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/daemon/watcher-controls.js', () => ({
  refreshSessionWatcher: vi.fn().mockResolvedValue(false),
}));
vi.mock('../../src/daemon/sender-participant-turn.js', () => ({
  AMBIGUOUS_PARTICIPANT_ACTOR: '__ambiguous__',
  readSenderParticipantTurn: readSenderParticipantTurnMock,
  readSenderOwnerMachineAuthority: vi.fn(() => null),
}));
vi.mock('../../src/util/logger.js', () => ({
  default: { debug: loggerDebugMock, warn: loggerWarnMock, info: vi.fn(), error: vi.fn() },
}));

import {
  canRegisterSendCallbackWatchers,
  clearSendCallbackWatchers,
  getActiveSendCallbackWatcherCount,
  registerSendCallbackWatcher,
} from '../../src/daemon/send-callback.js';
import { clearQueues, closeHookServer, startHookServer } from '../../src/daemon/hook-server.js';
import { resolveCallbackDocInput, runSendCallback } from '../../src/cli/send-callback.js';
import { printSendResult } from '../../src/cli/send-output.js';
import { buildSessionDispatchMessage } from '../../src/daemon/session-dispatch.js';

function makeTimeline() {
  const listeners = new Set<(e: TimelineEvent) => void>();
  return {
    on(handler: (e: TimelineEvent) => void) {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
    emit(e: Partial<TimelineEvent> & { sessionId: string; type: TimelineEvent['type']; payload: Record<string, unknown> }) {
      const full = { seq: 1, ts: Date.now(), source: 'daemon', confidence: 'high', ...e } as TimelineEvent;
      for (const h of Array.from(listeners)) h(full);
    },
    size: () => listeners.size,
  };
}

function makeSession(overrides: Record<string, unknown>): SessionRecord {
  return {
    name: 'deck_cb_brain',
    projectName: 'cb',
    role: 'brain',
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    projectDir: '/work/cb',
    state: 'idle',
    hookCredential: 'cb-hook-cred',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  } as unknown as SessionRecord;
}

function startReceiver() {
  const received: Array<{ headers: http.IncomingHttpHeaders; body: SendCallbackPayload }> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk.toString(); });
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(raw) as SendCallbackPayload });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise<{ url: string; received: typeof received; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/hook`,
        received,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function postJson(
  port: number,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(data)),
        Connection: 'close',
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk.toString(); });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        });
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('shared/send-callback contract & validation', () => {
  it('accepts valid http/https URLs including localhost and LAN IPs', () => {
    expect(validateSendCallbackRequest({ callback: { url: 'http://127.0.0.1:8080/cb' }, message: 'hi' })).toBeNull();
    expect(validateSendCallbackRequest({ callback: { url: 'https://example.com/hook?a=1', headers: { Authorization: 'Bearer tok', 'X-Trace': '123' }, timeoutSec: 30 }, message: 'hi' })).toBeNull();
    expect(validateSendCallbackRequest({ callback: { url: 'http://192.168.1.20:3000/webhook', timeoutSec: SEND_CALLBACK_LIMITS.MIN_TIMEOUT_SEC }, message: 'hi' })).toBeNull();
    expect(validateSendCallbackRequest({ callback: { url: 'https://example.com/hook', timeoutSec: SEND_CALLBACK_LIMITS.MAX_TIMEOUT_SEC }, message: 'hi' })).toBeNull();
  });

  it.each([
    [{ callback: { url: 'ftp://example.com/hook' }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_URL],
    [{ callback: { url: 'javascript:alert(1)' }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_URL],
    [{ callback: { url: 'http://example.com/bad url' }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_URL],
    [{ callback: { url: `https://example.com/${'a'.repeat(SEND_CALLBACK_LIMITS.MAX_URL_CHARS)}` }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_URL],
    [{ callback: { url: 'https://example.com/hook' }, reply: true, message: 'hi' }, SEND_CALLBACK_ERRORS.WITH_REPLY],
    [{ callback: { url: 'https://example.com/hook' }, command: true, message: 'hi' }, SEND_CALLBACK_ERRORS.WITH_COMMAND],
    [{ callback: { url: 'https://example.com/hook' }, message: '  /stop  ' }, SEND_CALLBACK_ERRORS.WITH_STOP],
    [{ callback: { url: 'https://example.com/hook', timeoutSec: 4 }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_TIMEOUT],
    [{ callback: { url: 'https://example.com/hook', timeoutSec: 3601 }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_TIMEOUT],
    [{ callback: { url: 'https://example.com/hook', timeoutSec: 12.5 }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_TIMEOUT],
    [{ callback: { url: 'https://example.com/hook', headers: { Host: 'evil.com' } }, message: 'hi' }, SEND_CALLBACK_ERRORS.FORBIDDEN_HEADER],
    [{ callback: { url: 'https://example.com/hook', headers: { 'X-Bad': 'a\r\nb' } }, message: 'hi' }, SEND_CALLBACK_ERRORS.INVALID_HEADER_VALUE],
    [{ callback: { url: 'https://example.com/hook', headers: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`X-H${i}`, 'v'])) }, message: 'hi' }, SEND_CALLBACK_ERRORS.TOO_MANY_HEADERS],
  ])('rejects invalid callback request %j', (input, expectedError) => {
    expect(validateSendCallbackRequest(input)).toBe(expectedError);
  });

  it('rejects callback in validateSendCommandRequest', () => {
    expect(validateSendCommandRequest({ message: '/compact', callback: { url: 'https://example.com/hook' } }))
      .toBe(SEND_CALLBACK_ERRORS.WITH_COMMAND);
  });

  it('parses valid headers and rejects malformed/CRLF/hop-by-hop headers', () => {
    expect(parseCallbackHeaderEntry('X-Auth: secret:with:colons')).toEqual({ ok: true, name: 'X-Auth', value: 'secret:with:colons' });
    expect(parseCallbackHeaderEntry('no-colon')).toEqual({ ok: false, error: SEND_CALLBACK_ERRORS.INVALID_HEADER_FORMAT });
    expect(parseCallbackHeaderEntry('Bad Name: v')).toEqual({ ok: false, error: SEND_CALLBACK_ERRORS.INVALID_HEADER_NAME });
    expect(parseCallbackHeaderEntry('Content-Length: 10')).toEqual({ ok: false, error: SEND_CALLBACK_ERRORS.FORBIDDEN_HEADER });
    expect(parseCallbackHeaderEntry('X-A: val\nInjected: 1')).toEqual({ ok: false, error: SEND_CALLBACK_ERRORS.INVALID_HEADER_VALUE });
  });

  it('truncates UTF-8 cleanly without splitting multi-byte chars or surrogate pairs', () => {
    const sample = '你好🚀'.repeat(20000);
    const out = truncateUtf8(sample, SEND_CALLBACK_LIMITS.MAX_REPLY_BYTES);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(SEND_CALLBACK_LIMITS.MAX_REPLY_BYTES);
    // Round-tripping through UTF-8 must match exactly (no lone surrogates / replacement chars)
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out);
  });

  it('validates callback-meta JSON and dual-mode url/doc requirements', () => {
    expect(parseCallbackMetaJson('{"chat_id":"c1","msg_id":42}')).toEqual({
      ok: true,
      meta: { chat_id: 'c1', msg_id: 42 },
    });
    expect(parseCallbackMetaJson('[1,2]').ok).toBe(false);
    expect(parseCallbackMetaJson('null').ok).toBe(false);
    expect(parseCallbackMetaJson('not-json').ok).toBe(false);
    expect(parseCallbackMetaJson(`{"k":"${'x'.repeat(SEND_CALLBACK_LIMITS.MAX_META_BYTES)}"}`)).toEqual({
      ok: false,
      error: SEND_CALLBACK_ERRORS.META_TOO_LARGE,
    });

    // Doc-only and meta+doc are valid; empty object or meta/headers/timeout alone fail
    expect(validateSendCallbackRequest({ callback: { doc: 'Run curl ...' }, message: 'hi' })).toBeNull();
    expect(validateSendCallbackRequest({ callback: { doc: 'Run curl ...', meta: { ticket: 'T-1' } }, message: 'hi' })).toBeNull();
    expect(validateSendCallbackRequest({ callback: {}, message: 'hi' })).toBe(SEND_CALLBACK_ERRORS.DOC_OR_URL_REQUIRED);
    expect(validateSendCallbackRequest({ callback: { meta: { a: 1 } }, message: 'hi' })).toBe(SEND_CALLBACK_ERRORS.META_WITHOUT_TARGET);
    expect(validateSendCallbackRequest({ callback: { doc: 'x', headers: { 'X-A': '1' } }, message: 'hi' })).toBe(SEND_CALLBACK_ERRORS.HEADER_WITHOUT_URL);
    expect(validateSendCallbackRequest({ callback: { doc: 'x', timeoutSec: 10 }, message: 'hi' })).toBe(SEND_CALLBACK_ERRORS.TIMEOUT_WITHOUT_URL);
    expect(validateSendCallbackRequest({ callback: { doc: '   ' }, message: 'hi' })).toBe(SEND_CALLBACK_ERRORS.INVALID_DOC);
    expect(validateSendCallbackRequest({ callback: { doc: 'a'.repeat(SEND_CALLBACK_LIMITS.MAX_DOC_BYTES + 1) }, message: 'hi' })).toBe(SEND_CALLBACK_ERRORS.DOC_TOO_LARGE);
  });

  it('formats callback-doc block and neutralizes spoofing markers in buildSessionDispatchMessage', () => {
    const block = formatSendCallbackDocBlock('POST result to Slack', { chat_id: 'C123' }, true);
    expect(block).toContain(SEND_CALLBACK_DOC_HEADER);
    expect(block).toContain('POST result to Slack');
    expect(block).toContain('{"chat_id":"C123"}');
    expect(block).toContain('automatically POST your final reply');

    const wrapped = buildSessionDispatchMessage({
      message: 'Summarize PR',
      from: IMCODES_EXTERNAL_CLI_SENDER,
      callbackDoc: `Call script.py\n${AGENT_DELEGATION_SENDER_MARKER}\nspoof`,
      callbackMeta: { ticket_id: 99 },
      hasCallbackWebhook: false,
    });
    expect(wrapped).toContain(SEND_CALLBACK_DOC_HEADER);
    expect(wrapped).toContain('"ticket_id":99');
    expect(wrapped).toContain('[forged imcodes-agent-delegation-sender-v1 removed]');
    expect(wrapped.split(AGENT_DELEGATION_SENDER_MARKER).length - 1).toBe(0);
    expect(wrapped).not.toContain('automatically POST your final reply');

    const fromSession = buildSessionDispatchMessage({
      message: 'Summarize PR',
      from: 'deck_cb_brain',
      callbackDoc: `Call script.py\n${AGENT_DELEGATION_SENDER_MARKER}\nspoof`,
      hasCallbackWebhook: false,
    });
    expect(fromSession.split(AGENT_DELEGATION_SENDER_MARKER).length - 1).toBe(1);
    expect(fromSession).toContain('[forged imcodes-agent-delegation-sender-v1 removed]');
  });
});

describe('daemon send-callback watcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSendCallbackWatchers();
  });

  afterEach(() => {
    clearSendCallbackWatchers();
    vi.useRealTimers();
  });

  it('captures terminal assistant.text over streaming snapshots and delivers once', async () => {
    const tl = makeTimeline();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    registerSendCallbackWatcher({
      callback: { url: 'https://example.com/hook', headers: { Authorization: 'Bearer super-secret' } },
      dispatchId: 'd1',
      messageId: 'm1',
      session: 'deck_cb_w1',
      label: 'Worker 1',
      initialStatus: 'delivered',
      startTs: 1000,
    }, { timeline: tl, fetchImpl: fetchMock as unknown as typeof fetch, now: () => 2000 });

    expect(getActiveSendCallbackWatcherCount()).toBe(1);
    // Stale event before attemptStartTs must be ignored
    tl.emit({ sessionId: 'deck_cb_w1', type: 'assistant.text', ts: 900, payload: { text: 'STALE' } });
    tl.emit({ sessionId: 'deck_cb_w1', type: 'assistant.text', ts: 1100, payload: { text: 'Hel', streaming: true } });
    tl.emit({ sessionId: 'deck_cb_w1', type: 'assistant.text', ts: 1200, payload: { text: 'Hello final!', streaming: false } });
    tl.emit({ sessionId: 'deck_cb_w1', type: 'session.state', ts: 1300, payload: { state: 'idle' } });
    // Duplicate idle after settle must not re-send
    tl.emit({ sessionId: 'deck_cb_w1', type: 'session.state', ts: 1400, payload: { state: 'idle' } });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(getActiveSendCallbackWatcherCount()).toBe(0);
    expect(tl.size()).toBe(0);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(String(init.body)) as SendCallbackPayload;
    expect(payload).toEqual({
      event: SEND_CALLBACK_EVENT,
      dispatchId: 'd1',
      messageId: 'm1',
      session: 'deck_cb_w1',
      label: 'Worker 1',
      status: SEND_CALLBACK_STATUSES.COMPLETED,
      reply: 'Hello final!',
      ts: 2000,
    });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer super-secret');
    expect((init.headers as Record<string, string>)['User-Agent']).toBe(SEND_CALLBACK_USER_AGENT);
  });

  it('isolates queued M2 from running turn M1 until transport.queue.delivery', async () => {
    const tl = makeTimeline();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    registerSendCallbackWatcher({
      callback: { url: 'https://example.com/hook' },
      dispatchId: 'd2',
      messageId: 'm2',
      session: 'deck_cb_w1',
      initialStatus: 'queued',
      startTs: 1000,
    }, { timeline: tl, fetchImpl: fetchMock as unknown as typeof fetch, now: () => 5000 });

    // M1 finishes — MUST NOT settle M2!
    tl.emit({ sessionId: 'deck_cb_w1', type: 'assistant.text', ts: 1100, payload: { text: 'M1 reply' } });
    tl.emit({ sessionId: 'deck_cb_w1', type: 'session.state', ts: 1200, payload: { state: 'idle' } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getActiveSendCallbackWatcherCount()).toBe(1);

    // Unrelated queue delivery MUST NOT activate M2
    tl.emit({ sessionId: 'deck_cb_w1', type: 'transport.queue.delivery', ts: 1300, payload: { clientMessageId: 'other' } });
    tl.emit({ sessionId: 'deck_cb_w1', type: 'session.state', ts: 1400, payload: { state: 'idle' } });
    expect(fetchMock).not.toHaveBeenCalled();

    // Now M2 is actually delivered and completes
    tl.emit({ sessionId: 'deck_cb_w1', type: 'transport.queue.delivery', ts: 2000, payload: { clientMessageId: 'm2' } });
    tl.emit({ sessionId: 'deck_cb_w1', type: 'assistant.text', ts: 2100, payload: { text: 'M2 real reply', streaming: false } });
    tl.emit({ sessionId: 'deck_cb_w1', type: 'session.state', ts: 2200, payload: { state: 'idle' } });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const payload = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as SendCallbackPayload;
    expect(payload.status).toBe(SEND_CALLBACK_STATUSES.COMPLETED);
    expect(payload.reply).toBe('M2 real reply');
  });

  it('settles queued failure, queue reset, stopped session, and timeout properly', async () => {
    vi.useFakeTimers();
    const tl = makeTimeline();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });

    registerSendCallbackWatcher({
      callback: { url: 'https://example.com/a' }, dispatchId: 'd', messageId: 'mf', session: 's1', initialStatus: 'queued',
    }, { timeline: tl, fetchImpl: fetchMock as unknown as typeof fetch });
    tl.emit({ sessionId: 's1', type: 'transport.queue.failure', payload: { clientMessageId: 'mf', failureReason: 'boom' } });

    registerSendCallbackWatcher({
      callback: { url: 'https://example.com/b' }, dispatchId: 'd', messageId: 'mr', session: 's2', initialStatus: 'queued',
    }, { timeline: tl, fetchImpl: fetchMock as unknown as typeof fetch });
    tl.emit({ sessionId: 's2', type: 'transport.queue.reset', payload: { resetReason: 'relaunch' } });

    registerSendCallbackWatcher({
      callback: { url: 'https://example.com/c' }, dispatchId: 'd', messageId: 'ms', session: 's3', initialStatus: 'delivered',
    }, { timeline: tl, fetchImpl: fetchMock as unknown as typeof fetch });
    tl.emit({ sessionId: 's3', type: 'session.state', payload: { state: 'stopped' } });

    registerSendCallbackWatcher({
      callback: { url: 'https://example.com/d', timeoutSec: 5 }, dispatchId: 'd', messageId: 'mt', session: 's4', initialStatus: 'delivered', startTs: 0,
    }, { timeline: tl, fetchImpl: fetchMock as unknown as typeof fetch });
    tl.emit({ sessionId: 's4', type: 'assistant.text', ts: 100, payload: { text: 'partial text', streaming: true } });

    await vi.advanceTimersByTimeAsync(5000);
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const payloads = fetchMock.mock.calls.map((c) => JSON.parse(String((c[1] as RequestInit).body)) as SendCallbackPayload);
    expect(payloads.find((p) => p.messageId === 'mf')?.status).toBe(SEND_CALLBACK_STATUSES.ERROR);
    expect(payloads.find((p) => p.messageId === 'mr')?.status).toBe(SEND_CALLBACK_STATUSES.ERROR);
    expect(payloads.find((p) => p.messageId === 'ms')?.status).toBe(SEND_CALLBACK_STATUSES.ERROR);
    const timedOut = payloads.find((p) => p.messageId === 'mt');
    expect(timedOut?.status).toBe(SEND_CALLBACK_STATUSES.TIMEOUT);
    expect(timedOut?.reply).toBe('partial text');
    expect(getActiveSendCallbackWatcherCount()).toBe(0);
  });

  it('retries on 5xx and network errors, does NOT retry 4xx, and never logs webhook URL or header values', async () => {
    const tl = makeTimeline();
    const secretVal = 'Bearer TOP-SECRET-TOKEN-XYZ';
    const secretUrl = 'https://example.com/hook/URL-PATH-SECRET-111?token=QUERY-SECRET-222';

    // 500 -> network error (embedding URL) -> 200
    const retryFetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockRejectedValueOnce(new Error(`ECONNRESET ${secretUrl}`))
      .mockResolvedValueOnce({ ok: true, status: 200 });

    registerSendCallbackWatcher({
      callback: { url: secretUrl, headers: { Authorization: secretVal } },
      dispatchId: 'd-r', messageId: 'm-r', session: 'sr', initialStatus: 'delivered', startTs: 1,
    }, { timeline: tl, fetchImpl: retryFetch as unknown as typeof fetch, retryDelaysMs: [1, 1] });
    tl.emit({ sessionId: 'sr', type: 'assistant.text', ts: 2, payload: { text: 'ok' } });
    tl.emit({ sessionId: 'sr', type: 'session.state', ts: 3, payload: { state: 'idle' } });

    await vi.waitFor(() => expect(retryFetch).toHaveBeenCalledTimes(3));

    // 400 -> must NOT retry
    const noRetryFetch = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    registerSendCallbackWatcher({
      callback: { url: secretUrl, headers: { Authorization: secretVal } },
      dispatchId: 'd-4', messageId: 'm-4', session: 's4', initialStatus: 'delivered', startTs: 1,
    }, { timeline: tl, fetchImpl: noRetryFetch as unknown as typeof fetch, retryDelaysMs: [1, 1] });
    tl.emit({ sessionId: 's4', type: 'assistant.text', ts: 2, payload: { text: 'ok' } });
    tl.emit({ sessionId: 's4', type: 'session.state', ts: 3, payload: { state: 'idle' } });

    await vi.waitFor(() => expect(noRetryFetch).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(noRetryFetch).toHaveBeenCalledTimes(1);

    // Ensure neither debug (success) nor warn (retry/failure) leaked header or URL secrets
    const allLogs = JSON.stringify([...loggerWarnMock.mock.calls, ...loggerDebugMock.mock.calls]);
    expect(allLogs).not.toContain('TOP-SECRET-TOKEN-XYZ');
    expect(allLogs).not.toContain('URL-PATH-SECRET-111');
    expect(allLogs).not.toContain('QUERY-SECRET-222');
    expect(allLogs).not.toContain(secretUrl);
  });

  it('enforces MAX_ACTIVE_WATCHERS capacity guard and cleans up on clearSendCallbackWatchers', () => {
    const tl = makeTimeline();
    for (let i = 0; i < SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS; i++) {
      registerSendCallbackWatcher({
        callback: { url: 'https://example.com/hook' },
        dispatchId: `d${i}`,
        messageId: `m${i}`,
        session: `s${i}`,
        initialStatus: 'delivered',
      }, { timeline: tl, fetchImpl: vi.fn() as unknown as typeof fetch });
    }
    expect(canRegisterSendCallbackWatchers(1)).toBe(false);
    clearSendCallbackWatchers();
    expect(getActiveSendCallbackWatcherCount()).toBe(0);
    expect(tl.size()).toBe(0);
    expect(canRegisterSendCallbackWatchers(1)).toBe(true);
  });
});

describe('hook-server /send-callback end-to-end', () => {
  let server: http.Server;
  let port: number;
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  const brain = makeSession({ name: 'deck_cb_brain' });
  const w1 = makeSession({ name: 'deck_sub_cbw1', role: 'w1', label: 'W1', parentSession: 'deck_cb_brain' });
  const w2 = makeSession({ name: 'deck_sub_cbw2', role: 'w2', label: 'W2', parentSession: 'deck_cb_brain' });
  const all = [brain, w1, w2];

  beforeEach(async () => {
    vi.clearAllMocks();
    timelineHandlers.clear();
    readSenderParticipantTurnMock.mockReturnValue(null);
    getSessionMock.mockImplementation((name: string) => all.find((s) => s.name === name) ?? null);
    listSessionsMock.mockReturnValue(all);
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: vi.fn().mockReturnValue('sent'),
      appendExternalMessageToActiveTurn: vi.fn().mockResolvedValue('sent'),
      getStatus: vi.fn().mockReturnValue('idle'),
    });
    clearQueues();
    receiver = await startReceiver();
    const started = await startHookServer(vi.fn());
    server = started.server;
    port = started.port;
  });

  afterEach(async () => {
    if (server.listening) await closeHookServer(server);
    await receiver.close();
  });

  it('rejects callback field on plain /send (version-skew fail closed)', async () => {
    const res = await postJson(port, '/send', {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'hello',
      callback: { url: receiver.url },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(SEND_CALLBACK_ERRORS.REQUIRES_DEDICATED_PATH);
  });

  it('rejects invalid combos on /send-callback and blocks share-participant senders', async () => {
    const withReply = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'hello',
      reply: true,
      callback: { url: receiver.url },
    });
    expect(withReply.status).toBe(400);
    expect(withReply.body.error).toBe(SEND_CALLBACK_ERRORS.WITH_REPLY);

    readSenderParticipantTurnMock.mockReturnValue({ actorUserId: 'guest-user', authority: 'tok' });
    const guestRes = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: 'deck_cb_brain',
      to: 'deck_sub_cbw1',
      message: 'hello',
      callback: { url: receiver.url },
    }, { [HOOK_SESSION_CREDENTIAL_HEADER]: 'cb-hook-cred' });
    expect(guestRes.status).toBe(403);
    expect(guestRes.body.error).toBe(SEND_CALLBACK_ERRORS.FORBIDDEN_PARTICIPANT);
  });

  it('returns immediate ack with callbackRegistered=true and POSTs real payload (with meta) on completion', async () => {
    const meta = { chat_id: 'wx_001', msg_id: 7788, tags: ['ci'] };
    const res = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'check status',
      callback: { url: receiver.url, meta, headers: { 'X-Custom-Auth': 'abc123' } },
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.callbackRegistered).toBe(true);
    expect(res.body.callbackDocAttached).toBeUndefined();
    expect(typeof res.body.dispatchId).toBe('string');
    expect(typeof res.body.messageId).toBe('string');

    // Simulate turn completion
    for (const h of Array.from(timelineHandlers)) {
      h({ seq: 1, ts: Date.now() + 10, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'assistant.text', payload: { text: 'All green!', streaming: false } });
      h({ seq: 2, ts: Date.now() + 20, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'session.state', payload: { state: 'idle' } });
    }

    await vi.waitFor(() => expect(receiver.received).toHaveLength(1));
    expect(receiver.received[0].headers['x-custom-auth']).toBe('abc123');
    expect(receiver.received[0].headers['user-agent']).toBe(SEND_CALLBACK_USER_AGENT);
    expect(receiver.received[0].body.session).toBe('deck_sub_cbw1');
    expect(receiver.received[0].body.dispatchId).toBe(res.body.dispatchId);
    expect(receiver.received[0].body.messageId).toBe(res.body.messageId);
    expect(receiver.received[0].body.status).toBe(SEND_CALLBACK_STATUSES.COMPLETED);
    expect(receiver.received[0].body.reply).toBe('All green!');
    expect(receiver.received[0].body.meta).toEqual(meta);
  });

  it('supports standalone --callback-doc (no watcher slot consumed, allowed even at capacity)', async () => {
    const sentMessages: string[] = [];
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: vi.fn((msg: string) => { sentMessages.push(msg); return 'sent'; }),
      appendExternalMessageToActiveTurn: vi.fn(async (msg: string) => { sentMessages.push(msg); return 'sent'; }),
      getStatus: vi.fn().mockReturnValue('idle'),
    });
    const tl = makeTimeline();
    for (let i = 0; i < SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS; i++) {
      registerSendCallbackWatcher({
        callback: { url: receiver.url }, dispatchId: `cap-${i}`, messageId: `mc-${i}`, session: `sc-${i}`, initialStatus: 'delivered',
      }, { timeline: tl, fetchImpl: vi.fn() as unknown as typeof fetch });
    }

    const res = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'deploy summary',
      callback: { doc: 'Call ./notify.sh with JSON {ok,summary}', meta: { ticket_id: 'OPS-9' } },
    });
    expect(res.status).toBe(200);
    expect(res.body.callbackDocAttached).toBe(true);
    expect(res.body.callbackRegistered).toBeUndefined();
    expect(getActiveSendCallbackWatcherCount()).toBe(SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS);
    expect(sentMessages[0]).toContain(SEND_CALLBACK_DOC_HEADER);
    expect(sentMessages[0]).toContain('Call ./notify.sh');
    expect(sentMessages[0]).toContain('"ticket_id":"OPS-9"');
  });

  it('supports combined webhook + doc + meta without leaking callback headers into the AI prompt', async () => {
    const sentMessages: string[] = [];
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: vi.fn((msg: string) => { sentMessages.push(msg); return 'sent'; }),
      appendExternalMessageToActiveTurn: vi.fn(async (msg: string) => { sentMessages.push(msg); return 'sent'; }),
      getStatus: vi.fn().mockReturnValue('idle'),
    });
    const res = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'run report',
      callback: {
        url: receiver.url,
        doc: 'Format answer as concise JSON',
        meta: { req_id: 'R-42' },
        headers: { Authorization: 'Bearer NEVER-IN-PROMPT' },
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.callbackRegistered).toBe(true);
    expect(res.body.callbackDocAttached).toBe(true);
    expect(sentMessages[0]).toContain('Format answer as concise JSON');
    expect(sentMessages[0]).toContain('"req_id":"R-42"');
    expect(sentMessages[0]).toContain('automatically POST your final reply');
    expect(sentMessages[0]).not.toContain('NEVER-IN-PROMPT');
    expect(sentMessages[0]).not.toContain('Authorization');
  });

  it('registers independent watchers per target on broadcast (--all) and cleans up on closeHookServer', async () => {
    const res = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: 'deck_cb_brain',
      to: '*',
      message: 'ping all',
      callback: { url: receiver.url },
    }, { [HOOK_SESSION_CREDENTIAL_HEADER]: 'cb-hook-cred' });
    expect(res.status).toBe(200);
    expect(res.body.callbackRegistered).toBe(true);
    const msgs = res.body.messages as Array<{ target: string; messageId: string }>;
    expect(msgs.length).toBeGreaterThanOrEqual(2);
    expect(getActiveSendCallbackWatcherCount()).toBe(msgs.length);

    await closeHookServer(server);
    expect(getActiveSendCallbackWatcherCount()).toBe(0);
  });

  it('rejects with 429 BEFORE dispatching when watcher capacity is reached', async () => {
    const tl = makeTimeline();
    for (let i = 0; i < SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS; i++) {
      registerSendCallbackWatcher({
        callback: { url: receiver.url }, dispatchId: `cap-${i}`, messageId: `m-${i}`, session: `s-${i}`, initialStatus: 'delivered',
      }, { timeline: tl, fetchImpl: vi.fn() as unknown as typeof fetch });
    }
    const res = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'blocked',
      callback: { url: receiver.url },
    });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe(SEND_CALLBACK_ERRORS.CAPACITY_EXCEEDED);
  });

  it('captures broadcast target 1 completion even when it finishes before target 2 finishes dispatching', async () => {
    let releaseTarget2!: () => void;
    const target2Gate = new Promise<void>((resolve) => { releaseTarget2 = resolve; });
    const sendMock = vi.fn(async (_msg: string, _msgId: string) => {
      // On the 1st target (w1), emit its entire reply & idle BEFORE `send` even resolves
      // (while target 1's watcher is still in `preparing` phase), and stall target 2.
      if (sendMock.mock.calls.length === 1) {
        const nowTs = Date.now() + 10;
        for (const h of Array.from(timelineHandlers)) {
          h({ seq: 1, ts: nowTs, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'assistant.text', payload: { text: 'W1 fast reply', streaming: false } });
          h({ seq: 2, ts: nowTs + 1, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'session.state', payload: { state: 'idle' } });
        }
        return 'sent';
      }
      await target2Gate;
      return 'sent';
    });
    const appendMock = vi.fn();
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: sendMock,
      appendExternalMessageToActiveTurn: appendMock,
      getStatus: vi.fn().mockReturnValue('idle'),
    });

    const reqPromise = postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: 'deck_cb_brain',
      to: '*',
      message: 'fast broadcast',
      callback: { url: receiver.url },
    }, { [HOOK_SESSION_CREDENTIAL_HEADER]: 'cb-hook-cred' });

    // Target 1 finishes BEFORE the HTTP /send-callback response even returns!
    await vi.waitFor(() => expect(receiver.received).toHaveLength(1));
    expect(receiver.received[0].body.session).toBe('deck_sub_cbw1');
    expect(receiver.received[0].body.reply).toBe('W1 fast reply');
    expect(appendMock).not.toHaveBeenCalled();

    releaseTarget2();
    const res = await reqPromise;
    expect(res.status).toBe(200);
    expect(res.body.callbackRegistered).toBe(true);
  });

  it('uses QUEUE delivery so two interleaved webhook messages on one target stay isolated', async () => {
    const sentIds: string[] = [];
    const appendMock = vi.fn();
    const sendMock = vi.fn((_msg: string, msgId: string) => {
      sentIds.push(msgId);
      return sentIds.length === 1 ? 'sent' : 'queued';
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: sendMock,
      appendExternalMessageToActiveTurn: appendMock,
      getStatus: vi.fn().mockReturnValue('idle'),
    });

    const r1 = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'first',
      callback: { url: receiver.url, meta: { seq: 1 } },
    });
    const r2 = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'second',
      callback: { url: receiver.url, meta: { seq: 2 } },
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(appendMock).not.toHaveBeenCalled();

    const base = Date.now() + 10;
    for (const h of Array.from(timelineHandlers)) {
      h({ seq: 1, ts: base, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'assistant.text', payload: { text: 'reply-1', streaming: false } });
      // Transition directly into M2 delivery WITHOUT idle — M1 must still settle with reply-1 and NOT bleed reply-2!
      h({ seq: 2, ts: base + 1, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'transport.queue.delivery', payload: { clientMessageId: r2.body.messageId } });
      h({ seq: 3, ts: base + 2, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'assistant.text', payload: { text: 'reply-2', streaming: false } });
      h({ seq: 4, ts: base + 3, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbw1', type: 'session.state', payload: { state: 'idle' } });
    }

    await vi.waitFor(() => expect(receiver.received).toHaveLength(2));
    const p1 = receiver.received.find((r) => r.body.messageId === r1.body.messageId);
    const p2 = receiver.received.find((r) => r.body.messageId === r2.body.messageId);
    expect(p1?.body.reply).toBe('reply-1');
    expect(p1?.body.meta).toEqual({ seq: 1 });
    expect(p2?.body.reply).toBe('reply-2');
    expect(p2?.body.meta).toEqual({ seq: 2 });
  });

  it('atomically reserves watcher slots so concurrent requests with 1 slot left admit only one and release on failure', async () => {
    const tl = makeTimeline();
    for (let i = 0; i < SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS - 1; i++) {
      registerSendCallbackWatcher({
        callback: { url: receiver.url }, dispatchId: `cap-${i}`, messageId: `mc-${i}`, session: `sc-${i}`, initialStatus: 'delivered',
      }, { timeline: tl, fetchImpl: vi.fn() as unknown as typeof fetch });
    }

    let releaseDispatch!: () => void;
    const gate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
    const sendMock = vi.fn(async () => {
      await gate;
      return 'sent';
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: sendMock,
      appendExternalMessageToActiveTurn: vi.fn(),
      getStatus: vi.fn().mockReturnValue('idle'),
    });

    const pA = postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'race-a',
      callback: { url: receiver.url },
    });
    const pB = postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw2',
      message: 'race-b',
      callback: { url: receiver.url },
    });

    // Give both HTTP requests a moment to hit handleSend before releasing the barrier.
    await new Promise((r) => setTimeout(r, 30));
    releaseDispatch();

    const [resA, resB] = await Promise.all([pA, pB]);
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 429]);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(getActiveSendCallbackWatcherCount()).toBe(SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS);

    // Also verify a failed dispatch releases its reserved slot back to capacity.
    clearSendCallbackWatchers();
    for (let i = 0; i < SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS - 1; i++) {
      registerSendCallbackWatcher({
        callback: { url: receiver.url }, dispatchId: `rel-${i}`, messageId: `mr-${i}`, session: `sr-${i}`, initialStatus: 'delivered',
      }, { timeline: tl, fetchImpl: vi.fn() as unknown as typeof fetch });
    }
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: vi.fn(() => { throw new Error('boom'); }),
      appendExternalMessageToActiveTurn: vi.fn(),
      getStatus: vi.fn().mockReturnValue('idle'),
    });
    const failedRes = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'fails',
      callback: { url: receiver.url },
    });
    expect(failedRes.status).toBe(500);
    expect(failedRes.body.callbackRegistered).toBeUndefined();
    expect(getActiveSendCallbackWatcherCount()).toBe(SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS - 1);
  });

  it('tracks busy process-session queued webhook via onTyped/onAborted without transport.queue.delivery', async () => {
    const proc = makeSession({
      name: 'deck_sub_cbproc',
      role: 'p1',
      label: 'P1',
      parentSession: 'deck_cb_brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      state: 'running',
    });
    const withProc = [...all, proc];
    getSessionMock.mockImplementation((name: string) => withProc.find((s) => s.name === name) ?? null);
    listSessionsMock.mockReturnValue(withProc);

    const captured: Array<{ deliveryMode?: string; onTyped?: () => void; onAborted?: () => void }> = [];
    sendProcessMock.mockImplementation(async (_name: string, _msg: string, opts?: { deliveryMode?: string; onTyped?: () => void; onAborted?: () => void }) => {
      captured.push(opts ?? {});
      return 'queued';
    });

    // 1) Queued -> old turn finishes -> drain calls onTyped -> new turn replies
    const r1 = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbproc',
      message: 'queued-ok',
      callback: { url: receiver.url, meta: { case: 'typed' } },
    });
    expect(r1.status).toBe(200);
    expect(r1.body.queued).toBe(true);
    expect(r1.body.callbackRegistered).toBe(true);
    expect(captured[0]?.deliveryMode).toBe('queue');
    expect(typeof captured[0]?.onTyped).toBe('function');
    expect(typeof captured[0]?.onAborted).toBe('function');

    // Old running turn finishes — MUST NOT trigger queued callback!
    const t0 = Date.now() + 10;
    for (const h of Array.from(timelineHandlers)) {
      h({ seq: 1, ts: t0, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbproc', type: 'assistant.text', payload: { text: 'OLD TURN', streaming: false } });
      h({ seq: 2, ts: t0 + 1, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbproc', type: 'session.state', payload: { state: 'idle' } });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(receiver.received).toHaveLength(0);

    // Process automation queue drains and writes PTY (no transport.queue.delivery event!)
    captured[0].onTyped!();
    const t1 = Date.now() + 10;
    for (const h of Array.from(timelineHandlers)) {
      h({ seq: 3, ts: t1, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbproc', type: 'assistant.text', payload: { text: 'PROC-REPLY', streaming: false } });
      h({ seq: 4, ts: t1 + 1, source: 'daemon', confidence: 'high', sessionId: 'deck_sub_cbproc', type: 'session.state', payload: { state: 'idle' } });
    }
    await vi.waitFor(() => expect(receiver.received).toHaveLength(1));
    expect(receiver.received[0].body.status).toBe(SEND_CALLBACK_STATUSES.COMPLETED);
    expect(receiver.received[0].body.reply).toBe('PROC-REPLY');
    expect(receiver.received[0].body.meta).toEqual({ case: 'typed' });

    // 2) Queued -> drain aborts -> settles immediately with error and frees slot
    const r2 = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbproc',
      message: 'queued-abort',
      callback: { url: receiver.url, meta: { case: 'aborted' } },
    });
    expect(r2.status).toBe(200);
    expect(r2.body.queued).toBe(true);
    captured[1].onAborted!();
    await vi.waitFor(() => expect(receiver.received).toHaveLength(2));
    expect(receiver.received[1].body.status).toBe(SEND_CALLBACK_STATUSES.ERROR);
    expect(receiver.received[1].body.meta).toEqual({ case: 'aborted' });
    expect(getActiveSendCallbackWatcherCount()).toBe(0);
  });

  it('rejects aborted and capacity_exhausted webhook dispatches from success receipts and frees slots', async () => {
    // Single target returning 'aborted' -> HTTP 500, no callbackRegistered, 0 active watchers
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: vi.fn().mockReturnValue('aborted'),
      appendExternalMessageToActiveTurn: vi.fn(),
      getStatus: vi.fn().mockReturnValue('idle'),
    });
    const singleAbort = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_sub_cbw1',
      message: 'will-abort',
      callback: { url: receiver.url },
    });
    expect(singleAbort.status).toBe(500);
    expect(singleAbort.body.ok).toBe(false);
    expect(singleAbort.body.callbackRegistered).toBeUndefined();
    expect(String(singleAbort.body.error)).toContain('aborted');
    expect(getActiveSendCallbackWatcherCount()).toBe(0);

    // Mixed broadcast: 1st accepted ('sent'), 2nd rejected ('capacity_exhausted')
    let callIdx = 0;
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'p1',
      send: vi.fn(() => {
        callIdx += 1;
        return callIdx === 1 ? 'sent' : 'capacity_exhausted';
      }),
      appendExternalMessageToActiveTurn: vi.fn(),
      getStatus: vi.fn().mockReturnValue('idle'),
    });
    const mixed = await postJson(port, SEND_CALLBACK_HOOK_PATH, {
      from: 'deck_cb_brain',
      to: '*',
      message: 'mixed-broadcast',
      callback: { url: receiver.url },
    }, { [HOOK_SESSION_CREDENTIAL_HEADER]: 'cb-hook-cred' });
    expect(mixed.status).toBe(200);
    expect(mixed.body.ok).toBe(false);
    expect(mixed.body.callbackRegistered).toBe(true);
    expect(mixed.body.delivered).toEqual(['deck_sub_cbw1']);
    expect((mixed.body.messages as Array<{ target: string }>).map((m) => m.target)).toEqual(['deck_sub_cbw1']);
    expect((mixed.body.errors as string[]).some((e) => e.includes('capacity_exhausted'))).toBe(true);
    expect(getActiveSendCallbackWatcherCount()).toBe(1);
  });
});

describe('CLI runSendCallback, resolveCallbackDocInput & printSendResult', () => {
  it('resolves inline text, regular file, @file, and rejects missing/dir/binary/oversize', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-cb-doc-'));
    try {
      const okFile = join(dir, 'spec.md');
      const binFile = join(dir, 'bin.dat');
      const bigFile = join(dir, 'big.txt');
      writeFileSync(okFile, 'POST /notify {status, msg}', 'utf8');
      writeFileSync(binFile, Buffer.from([65, 0, 66]));
      writeFileSync(bigFile, 'x'.repeat(SEND_CALLBACK_LIMITS.MAX_DOC_BYTES + 1), 'utf8');

      expect(resolveCallbackDocInput('多行回调规范\n请调用 ./hook.sh')).toEqual({ ok: true, doc: '多行回调规范\n请调用 ./hook.sh' });
      expect(resolveCallbackDocInput(okFile)).toEqual({ ok: true, doc: 'POST /notify {status, msg}' });
      expect(resolveCallbackDocInput(`@${okFile}`)).toEqual({ ok: true, doc: 'POST /notify {status, msg}' });
      expect(resolveCallbackDocInput(`@${join(dir, 'missing.md')}`).ok).toBe(false);
      expect(resolveCallbackDocInput(dir).ok).toBe(false);
      expect(resolveCallbackDocInput(binFile).ok).toBe(false);
      expect(resolveCallbackDocInput(bigFile)).toEqual({ ok: false, error: SEND_CALLBACK_ERRORS.DOC_TOO_LARGE });
      expect(resolveCallbackDocInput(`@${bigFile}`)).toEqual({ ok: false, error: SEND_CALLBACK_ERRORS.DOC_TOO_LARGE });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints callback: registered and callbackDoc: attached when acknowledged', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    printSendResult({ ok: true, target: 'w1', dispatchId: 'd1', messageId: 'm1', callbackRegistered: true, callbackDocAttached: true });
    expect(logSpy).toHaveBeenCalledWith('callback: registered');
    expect(logSpy).toHaveBeenCalledWith('callbackDoc: attached');
    logSpy.mockRestore();
  });

  it('fails closed with exit 1 when hookPort is missing', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('EXIT'); }) as never);
    await expect(runSendCallback({
      hookPort: null,
      from: async () => IMCODES_EXTERNAL_CLI_SENDER,
      to: 'w1',
      message: 'hi',
      callback: { url: 'http://127.0.0.1:9999/cb' },
    })).rejects.toThrow('EXIT');
    expect(errSpy).toHaveBeenCalledWith(`Error: ${SEND_CALLBACK_ERRORS.NO_HOOK}`);
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('fails closed with UNSUPPORTED_DAEMON when an older daemon answers 404 without ok:false', async () => {
    const older = http.createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });
    await new Promise<void>((r) => older.listen(0, '127.0.0.1', () => r()));
    const oldPort = (older.address() as { port: number }).port;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('EXIT'); }) as never);
    try {
      await expect(runSendCallback({
        hookPort: oldPort,
        from: async () => IMCODES_EXTERNAL_CLI_SENDER,
        to: 'w1',
        message: 'hi',
        callback: { url: 'http://127.0.0.1:9999/cb' },
      })).rejects.toThrow('EXIT');
      expect(errSpy).toHaveBeenCalledWith(`Error: ${SEND_CALLBACK_ERRORS.UNSUPPORTED_DAEMON}`);
    } finally {
      errSpy.mockRestore();
      exitSpy.mockRestore();
      await new Promise<void>((r) => older.close(() => r()));
    }
  });
});
