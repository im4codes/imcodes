/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/preact';
import {
  ApiError,
  buildAttachmentDownloadUrl,
  configure,
  deleteAttachment,
  downloadAttachment,
  downloadAttachmentToCenter,
  fetchTimelineHistoryHttp,
  fetchTimelineTextTailHttp,
  previewAttachment,
  setServerHttpFileRelayEnabled,
  streamAttachmentDownloadToWritable,
  uploadFile,
  type AttachmentDownloadWritable,
} from '../src/api.js';
import {
  prewarmTimelineSeedsFromHttp,
  useTimeline,
} from '../src/hooks/useTimeline.js';
import {
  downloadPreviewWithDirectFallback,
  uploadFileWithDirectFallback,
} from '../src/direct-file-transfer.js';
import { AttachmentDownloadButton } from '../src/components/ChatView.js';
import { ComposerAttachmentBadge } from '../src/components/ComposerAttachmentBadge.js';
import type { PcAppRelaysBridge } from '../src/multi-relay.js';
import type { WsClient } from '../src/ws-client.js';
import type { TimelineEvent } from '../src/timeline/types.js';
import { EXTERNAL_RELAY_BRIDGE_ERRORS } from '@shared/relay-bridge-errors.js';

const PRIMARY_ORIGIN = 'https://relay-a.example';
const EXTERNAL_ORIGIN = 'https://relay-b.example';
const SERVER_ID = 'srv-1';
const SESSION_NAME = 'deck_app_brain';
const ATTACHMENT_ID = 'att-1';
const FAKE_TOKEN = 't'.repeat(40);

const nativeState = vi.hoisted(() => ({ isNative: false }));

vi.mock('../src/native.js', () => ({
  isNative: () => nativeState.isNative,
  getServerList: vi.fn(async () => []),
  addServerToList: vi.fn(async () => undefined),
  getCachedServerUrlSync: () => null,
  getServerUrl: vi.fn(async () => null),
  setServerUrl: vi.fn(async () => undefined),
  clearServerUrl: vi.fn(async () => undefined),
}));

vi.mock('../src/biometric-auth-v3.js', () => ({
  getActiveAccountId: vi.fn(async () => null),
  getSavedAccountCredentials: vi.fn(async () => null),
  listSavedAccounts: vi.fn(async () => []),
  storeAccountCredentials: vi.fn(async () => undefined),
  clearAllSavedAccounts: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', () => {
  const dict = JSON.parse(
    readFileSync(resolve(__dirname, '../src/i18n/locales/en.json'), 'utf8'),
  ) as Record<string, unknown>;
  const lookup = (key: string): string => {
    const parts = key.split('.');
    let cur: unknown = dict;
    for (const p of parts) {
      if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[p];
      } else {
        return key;
      }
    }
    return typeof cur === 'string' ? cur : key;
  };
  const t = (key: string, params?: Record<string, unknown> | string) => {
    let text = lookup(key);
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
      }
    } else if (typeof params === 'string' && text === key) {
      text = params;
    }
    return text;
  };
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({ t, i18n: { language: 'en', changeLanguage: vi.fn() } }),
  };
});

function makeEvent(eventId: string, text: string, ts: number): TimelineEvent {
  return {
    eventId,
    sessionId: SESSION_NAME,
    type: 'assistant.text',
    ts,
    seq: 1,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    payload: { text },
  };
}

function makeMockWs(externalRelayOrigin: string | null): WsClient {
  return {
    connected: false,
    send: vi.fn(),
    sendPriority: vi.fn(),
    sendSessionCommand: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    onLatency: vi.fn(),
    getExternalRelayOrigin: () => externalRelayOrigin,
    getExplicitAccountUserId: () => null,
    getSessionState: vi.fn(() => undefined),
  } as unknown as WsClient;
}

function makeBridge(handler: PcAppRelaysBridge['fetch']): PcAppRelaysBridge {
  return {
    listSaved: vi.fn(async () => ({ ok: true as const, relays: [] })),
    addRelay: vi.fn(async ({ url, label }) => ({ ok: true as const, origin: url, label, addedAt: Date.now() })),
    authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'ext-u1', username: 'alice' })),
    loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'ext-u1', username: 'alice' })),
    saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'ext-u1', username: 'alice' })),
    removeCredential: vi.fn(async () => ({ ok: true as const })),
    fetch: vi.fn(handler),
  };
}

describe('Multi-relay timeline & attachment isolation (Round 2 P0 closure)', () => {
  beforeEach(() => {
    nativeState.isNative = false;
    setServerHttpFileRelayEnabled(true);
    configure(PRIMARY_ORIGIN);
    localStorage.clear();
    delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
  });

  afterEach(() => {
    setServerHttpFileRelayEnabled(true);
    delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('isolates timeline cache, localStorage snapshot, and HTTP history/tail across colliding relays', async () => {
    const primaryEv = makeEvent('ev-primary-1', 'PRIMARY_ONLY_TEXT', 1_700_000_001_000);
    const externalEv = makeEvent('ev-external-1', 'EXTERNAL_ONLY_TEXT', 1_700_000_002_000);

    const bridge = makeBridge(async ({ origin, path }) => {
      expect(origin).toBe(EXTERNAL_ORIGIN);
      if (path.includes('/timeline/history')) {
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ events: [externalEv], hasMore: false }),
        };
      }
      if (path.includes('/timeline/text-tail')) {
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ events: [{ eventId: 'ev-external-tail', ts: externalEv.ts, text: 'EXT_TAIL' }] }),
        };
      }
      return {
        ok: true as const,
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'application/json' },
        bodyText: '{}',
      };
    });
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: bridge };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(PRIMARY_ORIGIN) && url.includes('/timeline/history')) {
        return new Response(JSON.stringify({ events: [primaryEv], hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Seed primary cache first (unchanged legacy key without relay: prefix).
    const warmedPrimary = await prewarmTimelineSeedsFromHttp([
      { serverId: SERVER_ID, sessionId: SESSION_NAME },
    ]);
    expect(warmedPrimary).toBe(1);
    const primaryCallsBeforeExternal = fetchSpy.mock.calls.length;

    // Seed external relay with the exact same (serverId, sessionId).
    const warmedExternal = await prewarmTimelineSeedsFromHttp([
      { serverId: SERVER_ID, sessionId: SESSION_NAME, externalRelayOrigin: EXTERNAL_ORIGIN },
    ]);
    expect(warmedExternal).toBe(1);
    // Primary fetch MUST NOT have been called when prewarming external relay!
    expect(fetchSpy.mock.calls.length).toBe(primaryCallsBeforeExternal);
    expect(bridge.fetch).toHaveBeenCalledWith(expect.objectContaining({
      origin: EXTERNAL_ORIGIN,
      path: expect.stringContaining(`/api/server/${SERVER_ID}/timeline/history`),
    }));

    // Mount useTimeline on external relay with colliding (srv-1, deck_app_brain).
    const extWs = makeMockWs(EXTERNAL_ORIGIN);
    const { result: extResult } = renderHook(() =>
      useTimeline(SESSION_NAME, extWs, SERVER_ID, { isActiveSession: true }),
    );
    await waitFor(() => {
      expect(extResult.current.events.some((e) => e.eventId === 'ev-external-1')).toBe(true);
    });
    expect(extResult.current.events.some((e) => e.eventId === 'ev-primary-1')).toBe(false);
    expect(fetchSpy.mock.calls.length).toBe(primaryCallsBeforeExternal);

    // Switch back to primary relay: primary's own events remain completely untouched.
    const primaryWs = makeMockWs(null);
    const { result: primaryResult } = renderHook(() =>
      useTimeline(SESSION_NAME, primaryWs, SERVER_ID, { isActiveSession: true }),
    );
    await waitFor(() => {
      expect(primaryResult.current.events.some((e) => e.eventId === 'ev-primary-1')).toBe(true);
    });
    expect(primaryResult.current.events.some((e) => e.eventId === 'ev-external-1')).toBe(false);

    // Direct API helpers also isolate strictly to external relay.
    const histRes = await fetchTimelineHistoryHttp(SERVER_ID, SESSION_NAME, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
      limit: 10,
    });
    expect(histRes?.events[0]?.eventId).toBe('ev-external-1');
    const tailRes = await fetchTimelineTextTailHttp(SERVER_ID, SESSION_NAME, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    expect(tailRes?.events[0]?.eventId).toBe('ev-external-tail');
    expect(fetchSpy.mock.calls.length).toBe(primaryCallsBeforeExternal);
  });

  it('routes every attachment HTTP fallback, stream, preview, delete, and upload check away from primary relay', async () => {
    const bridge = makeBridge(async ({ origin, path, method }) => {
      expect(origin).toBe(EXTERNAL_ORIGIN);
      if (path.includes(`/uploads/${ATTACHMENT_ID}/download-token`) && method === 'POST') {
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ token: FAKE_TOKEN }),
        };
      }
      if (path.includes(`/uploads/${ATTACHMENT_ID}`) && method === 'DELETE') {
        return {
          ok: true as const,
          status: 204,
          statusText: 'No Content',
          headers: {},
          bodyText: '',
        };
      }
      return {
        ok: true as const,
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'application/json' },
        bodyText: '{}',
      };
    });
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: bridge };

    const anchorClicks: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchorClicks.push(this.href);
    });
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-external-preview');
    URL.revokeObjectURL = vi.fn();
    try {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // Primary relay MUST NEVER be contacted.
      if (url.startsWith(PRIMARY_ORIGIN)) {
        throw new Error(`PRIMARY_RELAY_LEAK: ${url}`);
      }
      if (url.startsWith(EXTERNAL_ORIGIN)) {
        expect(init?.credentials).toBe('omit');
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': '4',
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    // 1. buildAttachmentDownloadUrl mints token on Relay B.
    const builtUrl = await buildAttachmentDownloadUrl(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    expect(builtUrl).toBe(`${EXTERNAL_ORIGIN}/api/server/${SERVER_ID}/uploads/${ATTACHMENT_ID}/download?token=${FAKE_TOKEN}`);

    // 2. downloadAttachment uses external token URL and skips primary R2.
    await downloadAttachment(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, undefined, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    expect(anchorClicks[anchorClicks.length - 1]).toContain(`${EXTERNAL_ORIGIN}/api/server/${SERVER_ID}/uploads/${ATTACHMENT_ID}/download?token=`);

    // 3. streamAttachmentDownloadToWritable fetches external URL with credentials: 'omit'.
    const written: Uint8Array[] = [];
    const writable: AttachmentDownloadWritable = {
      write: async (chunk) => { written.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)); },
      close: async () => {},
      abort: async () => {},
    };
    await streamAttachmentDownloadToWritable(
      SERVER_ID,
      ATTACHMENT_ID,
      writable,
      SESSION_NAME,
      undefined,
      undefined,
      0,
      { externalRelayOrigin: EXTERNAL_ORIGIN },
    );
    expect(written).toHaveLength(1);
    expect(Array.from(written[0]!)).toEqual([1, 2, 3, 4]);

    // 4. downloadAttachmentToCenter routes browser fallback to Relay B.
    await downloadAttachmentToCenter(
      SERVER_ID,
      ATTACHMENT_ID,
      'report.bin',
      SESSION_NAME,
      null,
      { externalRelayOrigin: EXTERNAL_ORIGIN },
    );
    expect(anchorClicks[anchorClicks.length - 1]).toContain(EXTERNAL_ORIGIN);

    // 5. previewAttachment routes to Relay B.
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    await previewAttachment(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    expect(openSpy.mock.calls.length + anchorClicks.length).toBeGreaterThan(2);

    // 6. deleteAttachment routes DELETE to Relay B via bridge.
    await deleteAttachment(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    expect(bridge.fetch).toHaveBeenCalledWith(expect.objectContaining({
      origin: EXTERNAL_ORIGIN,
      method: 'DELETE',
      path: expect.stringContaining(`/api/server/${SERVER_ID}/uploads/${ATTACHMENT_ID}`),
    }));

    // 7. downloadPreviewWithDirectFallback with direct P2P unavailable routes default HTTP fallback to Relay B.
    const extWs = makeMockWs(EXTERNAL_ORIGIN);
    await downloadPreviewWithDirectFallback({
      ws: extWs,
      serverId: SERVER_ID,
      previewHandle: ATTACHMENT_ID,
      suggestedName: 'report.bin',
      sessionName: SESSION_NAME,
      destination: null,
    });
    expect(anchorClicks[anchorClicks.length - 1]).toContain(EXTERNAL_ORIGIN);

    // 8. uploadFile on PC App uploads binary multipart bodyBytes through the authorized external relay bridge.
    let capturedUploadBody: Uint8Array | undefined;
    let capturedUploadContentType = '';
    const cancelFetch = vi.fn(async () => ({ ok: true as const }));
    const uploadBridge = makeBridge(async ({ origin, path, method, headers, bodyBytes, requestId }) => {
      expect(origin).toBe(EXTERNAL_ORIGIN);
      if ((path.endsWith('/upload') || path.includes('/upload?')) && method === 'POST') {
        expect(typeof requestId).toBe('string');
        capturedUploadContentType = headers?.['Content-Type'] ?? '';
        capturedUploadBody = bodyBytes;
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/x-ndjson' },
          bodyText: `${JSON.stringify({ type: 'file.upload_progress', loaded: 5, total: 5 })}\n${JSON.stringify({
            type: 'file.upload_done',
            attachment: { id: 'att-ext-uploaded', originalName: 'hello.txt', size: 5 },
          })}\n`,
        };
      }
      return bridge.fetch({ origin, path, method, headers, bodyBytes, requestId });
    });
    uploadBridge.cancelFetch = cancelFetch;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: uploadBridge };

    const file = new File([new Uint8Array([0x00, 0x01, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0xfe, 0xff])], 'hello.bin', { type: 'application/octet-stream' });
    const progressEvents: number[] = [];
    const uploadRes = await uploadFile(
      SERVER_ID,
      file,
      (pct) => progressEvents.push(pct),
      undefined,
      undefined,
      SESSION_NAME,
      undefined,
      { externalRelayOrigin: EXTERNAL_ORIGIN },
    );
    expect(uploadRes).toEqual({
      ok: true,
      attachment: { id: 'att-ext-uploaded', originalName: 'hello.txt', size: 5 },
    });
    expect(capturedUploadContentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(capturedUploadBody).toBeInstanceOf(Uint8Array);
    const decodedUpload = new TextDecoder().decode(capturedUploadBody!);
    expect(decodedUpload).toContain('filename="hello.bin"');
    // Verify exact raw binary bytes survived multipart serialization without UTF-8 corruption.
    const raw = capturedUploadBody!;
    const marker = [0x00, 0x01, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0xfe, 0xff];
    const foundBinary = raw.some((_, idx) => marker.every((b, j) => raw[idx + j] === b));
    expect(foundBinary).toBe(true);
    expect(progressEvents[progressEvents.length - 1]).toBe(100);

    // 8b. Aborting an in-flight PC App external upload invokes cancelFetch and rejects with AbortError.
    let cancelRequestId = '';
    const stallBridge = makeBridge(async ({ requestId }) => {
      cancelRequestId = requestId ?? '';
      return new Promise(() => {});
    });
    stallBridge.cancelFetch = cancelFetch;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: stallBridge };
    const abortCtrl = new AbortController();
    const abortedUpload = uploadFile(
      SERVER_ID,
      file,
      undefined,
      undefined,
      abortCtrl.signal,
      SESSION_NAME,
      undefined,
      { externalRelayOrigin: EXTERNAL_ORIGIN },
    );
    await waitFor(() => expect(cancelRequestId).not.toBe(''));
    abortCtrl.abort();
    await expect(abortedUpload).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelFetch).toHaveBeenCalledWith({ origin: EXTERNAL_ORIGIN, requestId: cancelRequestId });

    // Restore standard bridge for UI checks below.
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: bridge };

    // 8c. Plain web (no PC App bridge, non-native) still fails closed without touching primary relay.
    delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    await expect(
      uploadFile(SERVER_ID, file, undefined, undefined, undefined, SESSION_NAME, undefined, {
        externalRelayOrigin: EXTERNAL_ORIGIN,
      }),
    ).rejects.toMatchObject<Partial<ApiError>>({
      status: 503,
      body: 'external_relay_http_upload_unsupported',
    });
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: bridge };

    // Zero calls to primary relay across the entire test!
    for (const call of fetchSpy.mock.calls) {
      const url = typeof call[0] === 'string' ? call[0] : call[0] instanceof URL ? call[0].href : call[0].url;
      expect(url.startsWith(PRIMARY_ORIGIN)).toBe(false);
    }

    // 9. UI components forward externalRelayOrigin through preview & download buttons.
    const { container } = render(
      <div>
        <AttachmentDownloadButton
          att={{ id: ATTACHMENT_ID, originalName: 'report.bin', size: 4 }}
          serverId={SERVER_ID}
          sessionName={SESSION_NAME}
          externalRelayOrigin={EXTERNAL_ORIGIN}
        />
        <ComposerAttachmentBadge
          seq={1}
          name="shot.png"
          path="/tmp/shot.png"
          attachmentId={ATTACHMENT_ID}
          serverId={SERVER_ID}
          sessionName={SESSION_NAME}
          externalRelayOrigin={EXTERNAL_ORIGIN}
          removing={false}
          onRemove={vi.fn()}
        />
      </div>,
    );
    const previewBtn = container.querySelector('.chat-attachment-dl')!;
    fireEvent.click(previewBtn);
    await waitFor(() => {
      const calls = (bridge.fetch as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls.length).toBeGreaterThanOrEqual(6);
    });
    const dlBtn = container.querySelector('.chat-attachment-dl-btn')!;
    fireEvent.click(dlBtn);
    await waitFor(() => {
      expect(anchorClicks[anchorClicks.length - 1]).toContain(EXTERNAL_ORIGIN);
    });
    for (const call of fetchSpy.mock.calls) {
      const url = typeof call[0] === 'string' ? call[0] : call[0] instanceof URL ? call[0].href : call[0].url;
      expect(url.startsWith(PRIMARY_ORIGIN)).toBe(false);
    }
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('keeps external relay uploads and downloads working when primary relay disables HTTP file relay', async () => {
    setServerHttpFileRelayEnabled(false);
    const bridge = makeBridge(async ({ origin, path, method }) => {
      expect(origin).toBe(EXTERNAL_ORIGIN);
      if ((path.endsWith('/upload') || path.includes('/upload?')) && method === 'POST') {
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/x-ndjson' },
          bodyText: `${JSON.stringify({
            type: 'file.upload_done',
            attachment: { id: 'att-ext-policy-ok', originalName: 'ext.bin', size: 3 },
          })}\n`,
        };
      }
      if (path.includes(`/uploads/${ATTACHMENT_ID}/download-token`) && method === 'POST') {
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ token: FAKE_TOKEN }),
        };
      }
      return {
        ok: true as const,
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'application/json' },
        bodyText: '{}',
      };
    });
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: bridge };

    const anchorClicks: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchorClicks.push(this.href);
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(PRIMARY_ORIGIN)) {
        throw new Error(`PRIMARY_RELAY_LEAK: ${url}`);
      }
      expect(init?.credentials).toBe('omit');
      return new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream', 'content-length': '3' },
      });
    });

    const extWs = makeMockWs(EXTERNAL_ORIGIN);
    const file = new File([new Uint8Array([1, 2, 3])], 'ext.bin', { type: 'application/octet-stream' });

    // External upload succeeds via direct-fallback -> desktop bridge even when primary disables HTTP relay.
    const up = await uploadFileWithDirectFallback({
      ws: extWs,
      serverId: SERVER_ID,
      file,
      sessionName: SESSION_NAME,
    });
    expect(up.attachment.id).toBe('att-ext-policy-ok');

    // External download token, anchor fallback, stream download, center download, and direct-fallback all succeed.
    const url = await buildAttachmentDownloadUrl(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    expect(url).toContain(`${EXTERNAL_ORIGIN}/api/server/${SERVER_ID}/uploads/${ATTACHMENT_ID}/download?token=`);

    await downloadAttachment(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, undefined, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    expect(anchorClicks[anchorClicks.length - 1]).toContain(EXTERNAL_ORIGIN);

    const chunks: Uint8Array[] = [];
    await streamAttachmentDownloadToWritable(
      SERVER_ID,
      ATTACHMENT_ID,
      {
        write: async (chunk) => { chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)); },
        close: async () => {},
        abort: async () => {},
      },
      SESSION_NAME,
      undefined,
      undefined,
      0,
      { externalRelayOrigin: EXTERNAL_ORIGIN },
    );
    expect(Array.from(chunks[0]!)).toEqual([9, 8, 7]);

    await downloadAttachmentToCenter(SERVER_ID, ATTACHMENT_ID, 'ext.bin', SESSION_NAME, null, {
      externalRelayOrigin: EXTERNAL_ORIGIN,
    });
    await downloadPreviewWithDirectFallback({
      ws: extWs,
      serverId: SERVER_ID,
      previewHandle: ATTACHMENT_ID,
      suggestedName: 'ext.bin',
      sessionName: SESSION_NAME,
      destination: null,
    });

    // External relay authoritative 403 http_file_relay_disabled propagates cleanly.
    const disabledBridge = makeBridge(async () => ({
      ok: true as const,
      status: 403,
      statusText: 'Forbidden',
      headers: { 'content-type': 'application/json' },
      bodyText: JSON.stringify({ error: 'http_file_relay_disabled' }),
    }));
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: disabledBridge };
    await expect(
      uploadFile(SERVER_ID, file, undefined, undefined, undefined, SESSION_NAME, undefined, {
        externalRelayOrigin: EXTERNAL_ORIGIN,
      }),
    ).rejects.toMatchObject<Partial<ApiError>>({ status: 403 });

    // Primary relay paths (and explicit externalRelayOrigin matching primary) remain blocked by primary flag.
    await expect(uploadFile(SERVER_ID, file)).rejects.toMatchObject<Partial<ApiError>>({ status: 403 });
    await expect(
      buildAttachmentDownloadUrl(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, { externalRelayOrigin: PRIMARY_ORIGIN }),
    ).rejects.toMatchObject<Partial<ApiError>>({ status: 403 });
    await expect(
      downloadAttachment(SERVER_ID, ATTACHMENT_ID, SESSION_NAME, undefined, { externalRelayOrigin: PRIMARY_ORIGIN }),
    ).rejects.toMatchObject<Partial<ApiError>>({ status: 403 });
    await expect(
      streamAttachmentDownloadToWritable(
        SERVER_ID,
        ATTACHMENT_ID,
        { write: async () => {}, close: async () => {}, abort: async () => {} },
        SESSION_NAME,
        undefined,
        undefined,
        0,
        { externalRelayOrigin: PRIMARY_ORIGIN },
      ),
    ).rejects.toMatchObject<Partial<ApiError>>({ status: 403 });

    for (const call of fetchSpy.mock.calls) {
      const reqUrl = typeof call[0] === 'string' ? call[0] : call[0] instanceof URL ? call[0].href : call[0].url;
      expect(reqUrl.startsWith(PRIMARY_ORIGIN)).toBe(false);
    }
  });

  it('maps external relay bridge error codes to AbortError and expected ApiError statuses', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'ext.bin', { type: 'application/octet-stream' });

    // Bridge-side request_canceled without local AbortSignal must still throw AbortError.
    const canceledBridge = makeBridge(async () => ({
      ok: false as const,
      error: EXTERNAL_RELAY_BRIDGE_ERRORS.REQUEST_CANCELED,
    }));
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: canceledBridge };
    await expect(
      uploadFile(SERVER_ID, file, undefined, undefined, undefined, SESSION_NAME, undefined, {
        externalRelayOrigin: EXTERNAL_ORIGIN,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // Bridge-side BODY_TOO_LARGE / MISSING_CREDENTIAL / UNTRUSTED_ORIGIN map to 413 / 401 / 403.
    const cases: Array<{ error: string; status: number }> = [
      { error: EXTERNAL_RELAY_BRIDGE_ERRORS.BODY_TOO_LARGE, status: 413 },
      { error: EXTERNAL_RELAY_BRIDGE_ERRORS.MISSING_CREDENTIAL, status: 401 },
      { error: EXTERNAL_RELAY_BRIDGE_ERRORS.UNTRUSTED_ORIGIN, status: 403 },
    ];
    for (const { error, status } of cases) {
      const errBridge = makeBridge(async () => ({ ok: false as const, error }));
      (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: errBridge };
      await expect(
        uploadFile(SERVER_ID, file, undefined, undefined, undefined, SESSION_NAME, undefined, {
          externalRelayOrigin: EXTERNAL_ORIGIN,
        }),
      ).rejects.toMatchObject<Partial<ApiError>>({ status, body: error });
    }
  });
});
