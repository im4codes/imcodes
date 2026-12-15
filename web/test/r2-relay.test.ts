import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_RELAY_MODE, R2_RELAY_LIMITS, R2_RELAY_PHASE } from '@shared/r2-relay.js';
import {
  FILE_TRANSFER_DOWNLOAD_RESUME,
  FILE_TRANSFER_HTTP_RELAY_ERROR,
  FILE_TRANSFER_RESUMABLE_UPLOAD,
} from '@shared/transport/file-transfer.js';

const capacitorState = vi.hoisted(() => ({
  isNative: false,
  platform: 'web',
  pluginsAvailable: false,
  browserOpen: vi.fn(async () => undefined),
  shareCalls: vi.fn(async () => undefined),
  fsWriteCalls: vi.fn(async () => ({ uri: 'file:///cache/item' })),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => capacitorState.isNative,
    getPlatform: () => capacitorState.platform,
    isPluginAvailable: () => capacitorState.pluginsAvailable,
  },
  registerPlugin: (name: string) => (
    name === 'Filesystem'
      ? { writeFile: capacitorState.fsWriteCalls, deleteFile: vi.fn(async () => undefined) }
      : { share: capacitorState.shareCalls }
  ),
}));

vi.mock('@capacitor/browser', () => ({
  Browser: { open: capacitorState.browserOpen },
}));

import {
  getCurrentServerDefaultUploadTransport,
  isServerHttpFileRelayEnabled,
  readFileRelayMode,
  readServerDefaultUploadTransport,
  saveFileRelayMode,
  saveServerDefaultUploadTransport,
  setFileRelayUser,
  setServerHttpFileRelayEnabled,
  setServerR2RelayEnabled,
  subscribeR2RelayState,
} from '../src/r2-relay-preference.js';
import {
  configureExpectedUserId,
  prepareR2AttachmentDownload,
  tryUploadR2File,
  isR2RelaySelected,
  downloadAttachment,
  downloadAttachmentToCenter,
  buildAttachmentDownloadUrl,
  previewAttachment,
  streamAttachmentDownloadToWritable,
  uploadFile,
} from '../src/api.js';
import { localizeChatDownloadError } from '../src/chat-download-error.js';
import { isHttpFileRelayDisabledError } from '../src/upload-error.js';
import { beginDownloadTransfer, getDownloadTransfers, __resetDownloadTransfersForTests, cancelDownloadTransfer,
  reportR2Preparation, updateDownloadTransfer, reportDownloadTransferProgress, DOWNLOAD_TRANSFER_ROUTE, DOWNLOAD_TRANSFER_STATUS } from '../src/download-transfer-store.js';
import { createDownloadTransferWiring } from '../src/download-transfer-wiring.js';
const fetchMock = vi.fn();
beforeEach(() => {
  localStorage.clear(); configureExpectedUserId('user-a'); setServerR2RelayEnabled(true); setServerHttpFileRelayEnabled(true); fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock); vi.stubGlobal('Headers', new Response().headers.constructor);
  __resetDownloadTransfersForTests();
});
afterEach(() => { __resetDownloadTransfersForTests(); setServerR2RelayEnabled(false); setServerHttpFileRelayEnabled(true); configureExpectedUserId(null); vi.unstubAllGlobals(); });
describe('R2 user routing and progress', () => {
  it('defaults to direct and does not request R2 or emit phases when disabled', async () => {
    const progress = vi.fn();
    expect(isR2RelaySelected()).toBe(false);
    expect(await prepareR2AttachmentDownload('srv', 'abc', undefined, undefined, progress)).toBeNull();
    expect(await tryUploadR2File('srv', new File(['x'], 'a.txt'))).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled(); expect(progress).not.toHaveBeenCalled();
  });
  it('keeps opt-in scoped to account and falls back unchanged for unconfigured/old server', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    expect(readFileRelayMode('user-b')).toBe(FILE_RELAY_MODE.DIRECT);
    expect(readFileRelayMode(null)).toBe(FILE_RELAY_MODE.DIRECT);
    expect(isR2RelaySelected()).toBe(true);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(new Response(null, { status: 404 }));
    const progress = vi.fn();
    expect(await prepareR2AttachmentDownload('srv', 'abc', undefined, undefined, progress)).toBeNull();
    expect(await tryUploadR2File('srv', new File(['x'], 'a.txt'))).toBeNull();
    expect(progress).not.toHaveBeenCalled();
  });
  it('consumes split NDJSON preparation/ETA and releases only the final signed GET', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const progress = { phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 40, totalBytes: 100, speedBps: 20, etaSeconds: 3 };
    const url = 'https://r2.example/signed-get';
    const text = JSON.stringify(progress) + '\n' + JSON.stringify({ phase: R2_RELAY_PHASE.READY, url });
    const bytes = new TextEncoder().encode(text);
    fetchMock.mockResolvedValue(new Response(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 15)); c.enqueue(bytes.slice(15)); c.close(); } })));
    const callback = vi.fn();
    expect(await prepareR2AttachmentDownload('srv', 'abc', 'deck_test_brain', undefined, callback)).toBe(url);
    expect(callback).toHaveBeenCalledExactlyOnceWith(progress);
    expect(fetchMock.mock.calls[0]![0]).toContain('/api/server/srv/r2-relay/downloads/abc?sessionName=deck_test_brain');
  });
  it('does not release a URL for failed or prematurely ended preparation', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ phase: R2_RELAY_PHASE.ERROR }) + '\n'))
      .mockResolvedValueOnce(new Response(''));
    await expect(prepareR2AttachmentDownload('srv', 'abc')).rejects.toThrow();
    await expect(prepareR2AttachmentDownload('srv', 'abc')).rejects.toThrow();
  });
  it('propagates sensitive_path_forbidden from R2 NDJSON error frame without falling back to browser anchor', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(new Response(
      JSON.stringify({ phase: R2_RELAY_PHASE.ERROR, error: 'sensitive_path_forbidden' }) + '\n',
    ));
    try {
      await expect(downloadAttachment('srv', 'abc', 'deck_test_brain')).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('sensitive_path_forbidden'),
      });
      expect(click).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  });
  it('uploads browser bytes directly to signed PUT then commits metadata with no app credentials on PUT', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    fetchMock.mockResolvedValueOnce(Response.json({ id: 'ticket', url: 'https://r2.example/signed-put' }))
      .mockResolvedValueOnce(Response.json({ ok: true, attachment: { id: 'attachment' } }));
    const open = vi.fn(); const send = vi.fn(); const headers = vi.fn();
    class Xhr {
      upload = {}; status = 200; onload?: () => void;
      open = open; setRequestHeader = headers; abort = vi.fn();
      send(file: File) { send(file); this.onload?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', Xhr);
    const file = new File([new Uint8Array([0, 255])], 'binary.bin');
    expect((await tryUploadR2File('srv', file))?.attachment.id).toBe('attachment');
    expect(open).toHaveBeenCalledWith('PUT', 'https://r2.example/signed-put');
    expect(send).toHaveBeenCalledWith(file); expect(headers).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[1]![0]).toContain('/r2-relay/uploads/ticket/commit');
  });
  it('uses real loaded bytes without a computable total and keeps the PUT alive until commit', async () => {
    vi.useFakeTimers();
    try {
      saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
      fetchMock.mockResolvedValueOnce(Response.json({ id: 'ticket', url: 'https://r2.example/signed-put' }))
        .mockResolvedValueOnce(Response.json({ ok: true, attachment: { id: 'attachment' } }));
      const abort = vi.fn();
      class Xhr {
        status = 200;
        upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
        onload?: () => void;
        open() {}
        abort = abort;
        send() {
          setTimeout(() => this.upload.onprogress?.({ lengthComputable: false, loaded: 3, total: 0 }), 80);
          setTimeout(() => this.upload.onprogress?.({ lengthComputable: false, loaded: 6, total: 0 }), 160);
          setTimeout(() => this.onload?.(), 220);
        }
      }
      vi.stubGlobal('XMLHttpRequest', Xhr);
      const progress = vi.fn();
      const phases = vi.fn();
      const pending = tryUploadR2File('srv', new File(['0123456789'], 'fixture.png'),
        progress, 'cid', undefined, undefined, undefined, { partStallTimeoutMs: 100, onPhase: phases });
      await vi.advanceTimersByTimeAsync(250);
      expect(abort).not.toHaveBeenCalled();
      await expect(pending).resolves.toMatchObject({ attachment: { id: 'attachment' } });
      expect(progress.mock.calls.flat()).toEqual([15, 30, 50, 100]);
      expect(phases.mock.calls.flat()).toEqual(['staging', 'uploading', 'committing']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps default native-browser handoff working with a signal on older WebViews without AbortSignal.any', async () => {
    const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(Response.json({ token: 'download-token' }));
    try {
      await downloadAttachment('srv', 'abc', undefined, new AbortController().signal);
      expect(click).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled(); // cookie-auth browser path requires no token request
    } finally {
      if (original) Object.defineProperty(AbortSignal, 'any', original);
      click.mockRestore();
    }
  });

  it('canceling a standalone R2 preparation row aborts its reader and never hands off the URL', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    let requestSignal: AbortSignal | undefined;
    fetchMock.mockImplementation(async (_path, init) => {
      requestSignal = init.signal;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 1, totalBytes: 10, speedBps: 1, etaSeconds: 9 }) + '\n'));
        requestSignal!.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true });
      } }));
    });
    const pending = downloadAttachment('srv', 'abc');
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(getDownloadTransfers()).toHaveLength(1));
    cancelDownloadTransfer(getDownloadTransfers()[0]!.id);
    await assertion;
    expect(requestSignal!.aborted).toBe(true); expect(click).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it('routes a selected R2 download before WebRTC and streams signed GET into the chosen destination', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const progress = { phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 3, totalBytes: 3, speedBps: 1, etaSeconds: 0 };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(progress) + '\n' + JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: 'https://r2.example/signed-get' }) + '\n'))
      .mockResolvedValueOnce(new Response(new Uint8Array([0, 255, 128]), { headers: { 'content-length': '3' } }));
    const write = vi.fn(); const close = vi.fn(); const abort = vi.fn(); const callback = vi.fn();
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    await downloadPreviewWithDirectFallback({ ws: {} as never, serverId: 'srv', previewHandle: 'abc',
      destination: { handle: { createWritable: async () => ({ write, close, abort }) } } as never, onProgress: callback });
    expect(Array.from(write.mock.calls[0]![0] as Uint8Array)).toEqual([0, 255, 128]);
    expect(close).toHaveBeenCalledTimes(1); expect(abort).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith(progress);
    expect(callback).toHaveBeenLastCalledWith({ loadedBytes: 3, totalBytes: 3 });
    expect(fetchMock.mock.calls[1]![0]).toBe('https://r2.example/signed-get');
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ credentials: 'omit' });
  });

  it('routes an explicit preferRelay upload before WebRTC and clears the upload retry identity on success', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    fetchMock.mockResolvedValueOnce(Response.json({ id: 'ticket', url: 'https://r2.example/signed-put' }))
      .mockResolvedValueOnce(Response.json({ ok: true, attachment: { id: 'attachment' } }));
    class Xhr {
      upload = {}; status = 200; onload?: () => void;
      open = vi.fn(); abort = vi.fn();
      send() { this.onload?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', Xhr);
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    expect((await uploadFileWithDirectFallback({ ws: {} as never, serverId: 'srv', file: new File(['x'], 'r2.txt'), preferRelay: true })).attachment.id).toBe('attachment');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows preparation bytes/ETA, resets at GET, and ignores canceled owner progress', () => {
    const { id } = beginDownloadTransfer('a.txt'); const wiring = createDownloadTransferWiring(id);
    const progress = { phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 100, totalBytes: 100, speedBps: 50, etaSeconds: 0 };
    wiring.onProgress(progress);
    expect(getDownloadTransfers()[0]).toMatchObject({ route: DOWNLOAD_TRANSFER_ROUTE.R2, status: DOWNLOAD_TRANSFER_STATUS.PREPARING, loadedBytes: 100, etaSeconds: 0 });
    updateDownloadTransfer(id, DOWNLOAD_TRANSFER_ROUTE.HTTP, DOWNLOAD_TRANSFER_STATUS.TRANSFERRING, 1000);
    reportDownloadTransferProgress(id, 20, 100, 2000);
    expect(getDownloadTransfers()[0]).toMatchObject({ loadedBytes: 20, etaSeconds: null });
    cancelDownloadTransfer(id);
    reportR2Preparation(id, progress);
    expect(getDownloadTransfers()[0]?.status).toBe(DOWNLOAD_TRANSFER_STATUS.CANCELED);
  });

  it('aborts direct upload XHR synchronously when R2 is disabled by default', async () => {
    setServerR2RelayEnabled(false);
    expect(isR2RelaySelected()).toBe(false);
    const instances: Xhr[] = [];
    class Xhr {
      upload = {};
      aborted = false;
      onabort?: () => void;
      open = vi.fn();
      setRequestHeader = vi.fn();
      constructor() { instances.push(this); }
      send = vi.fn();
      abort() { this.aborted = true; this.onabort?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', Xhr);
    const controller = new AbortController();
    const pending = uploadFile('srv', new File(['hello'], 'direct-cancel.txt'), undefined, 'cid-1', controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'upload_canceled' });
    expect(instances).toHaveLength(1);
    expect(instances[0]!.aborted).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('aborts in-flight R2 PUT XHR without committing when R2 relay is explicitly enabled', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    expect(isR2RelaySelected()).toBe(true);
    fetchMock.mockResolvedValueOnce(Response.json({ id: 'ticket-cancel', url: 'https://r2.example/signed-put-cancel' }));
    const instances: Xhr[] = [];
    class Xhr {
      upload = {};
      aborted = false;
      onabort?: () => void;
      open = vi.fn();
      setRequestHeader = vi.fn();
      constructor() { instances.push(this); }
      send = vi.fn();
      abort() { this.aborted = true; this.onabort?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', Xhr);
    const controller = new AbortController();
    const pending = uploadFile('srv', new File(['hello'], 'r2-cancel.txt'), undefined, 'cid-2', controller.signal);
    await vi.waitFor(() => expect(instances).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'upload_canceled' });
    expect(instances[0]!.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toContain('/r2-relay/uploads');
  });

  it('disables R2 selection fail-closed when backend omits or disables r2RelayEnabled while preserving opt-in', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    expect(isR2RelaySelected()).toBe(true);

    setServerR2RelayEnabled(false);
    expect(isR2RelaySelected()).toBe(false);
    expect(readFileRelayMode('user-a')).toBe(FILE_RELAY_MODE.R2);
    expect(await prepareR2AttachmentDownload('srv', 'abc')).toBeNull();
    expect(await tryUploadR2File('srv', new File(['x'], 'a.txt'))).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    setServerR2RelayEnabled(true);
    expect(isR2RelaySelected()).toBe(true);
  });

  it('recovers R2 PUT and commit across background suspend without breaking abort or R2 commit errors', async () => {
    const lifecycle = await import('../src/upload-suspend-wait.js');
    lifecycle.resetUploadLifecycleForTests();
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);

    const setVisibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => state,
      });
    };

    try {
      // 1) Transient XHR error during background -> waits for foreground resume and retries PUT + commit
      fetchMock
        .mockResolvedValueOnce(Response.json({ id: 'ticket-bg', url: 'https://r2.example/signed-put-bg' }))
        .mockResolvedValueOnce(Response.json({ ok: true, attachment: { id: 'att-r2-bg' } }));

      let putAttempt = 0;
      class BackgroundRetryXhr {
        upload = {};
        status = 0;
        onload?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        open = vi.fn();
        setRequestHeader = vi.fn();
        abort = vi.fn();
        send() {
          putAttempt += 1;
          if (putAttempt === 1) {
            setVisibility('hidden');
            document.dispatchEvent(new Event('visibilitychange'));
            this.status = 0;
            queueMicrotask(() => this.onerror?.());
            return;
          }
          this.status = 200;
          queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal('XMLHttpRequest', BackgroundRetryXhr);

      const pending = tryUploadR2File('srv', new File(['r2-bg'], 'r2-bg.bin'), undefined, 'cid-r2-bg');
      await vi.waitFor(() => expect(putAttempt).toBe(1));
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));

      await expect(pending).resolves.toMatchObject({ ok: true, attachment: { id: 'att-r2-bg' } });
      expect(putAttempt).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 2) R2 commit HTTP 500 error in foreground throws ApiError immediately without spurious retry
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(Response.json({ id: 'ticket-err', url: 'https://r2.example/signed-put-err' }))
        .mockResolvedValueOnce(new Response('commit_failed', { status: 500 }));
      class OkXhr {
        upload = {};
        status = 200;
        onload?: () => void;
        open = vi.fn();
        abort = vi.fn();
        send() { queueMicrotask(() => this.onload?.()); }
      }
      vi.stubGlobal('XMLHttpRequest', OkXhr);

      await expect(tryUploadR2File('srv', new File(['err'], 'r2-err.bin'))).rejects.toMatchObject({
        status: 500,
        body: 'commit_failed',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      setVisibility('visible');
      lifecycle.resetUploadLifecycleForTests();
    }
  });

  it('supports explicit preferRelay and allowServerR2 bypass when local download toggle is unchecked', async () => {
    // Toggle is OFF (readFileRelayMode === DIRECT), server has R2 enabled
    expect(isR2RelaySelected()).toBe(false);
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 't-explicit', url: 'https://r2.example/put-explicit' }))
      .mockResolvedValueOnce(Response.json({ ok: true, attachment: { id: 'att-explicit' } }));
    class Xhr {
      upload = {}; status = 200; onload?: () => void;
      open = vi.fn(); setRequestHeader = vi.fn(); abort = vi.fn();
      send() { this.onload?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', Xhr);

    const { uploadFileWithDirectFallback, downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const up = await uploadFileWithDirectFallback({
      ws: {} as never,
      serverId: 'srv',
      file: new File(['explicit'], 'explicit.txt'),
      preferRelay: true,
    });
    expect(up.attachment.id).toBe('att-explicit');

    // Controlled-node destinationDirectory still skips R2 even with allowServerR2
    expect(await tryUploadR2File('srv', new File(['x'], 'c.txt'), undefined, undefined, undefined, undefined, '/tmp/dir', { allowServerR2: true })).toBeNull();

    // Explicit preferRelay download without checked toggle
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: 'https://r2.example/get-explicit' }) + '\n'));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      await downloadPreviewWithDirectFallback({
        ws: {} as never,
        serverId: 'srv',
        previewHandle: 'h-explicit',
        destination: null,
        preferRelay: true,
      });
      expect(click).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toContain('/api/server/srv/r2-relay/downloads/h-explicit');

      // Non-403 error on explicit preferRelay downloadAttachment falls back to browser anchor, while 403 still rejects
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(new Response('r2 down', { status: 503 }));
      await downloadAttachment('srv', 'h-fallback', undefined, undefined, { preferRelay: true });
      expect(click).toHaveBeenCalledTimes(2);

      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ phase: R2_RELAY_PHASE.ERROR, error: 'sensitive_path_forbidden' }) + '\n'));
      await expect(downloadAttachment('srv', 'h-denied', undefined, undefined, { preferRelay: true })).rejects.toMatchObject({ status: 403 });
    } finally {
      click.mockRestore();
    }
  });
});

describe('auditor R2 boundary counterexamples', () => {
  it('never double-POSTs R2 on download fallback and degrades to HTTP on 204/404/503 for both toggle ON and preferRelay=true', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { downloadAttachmentToCenter } = await import('../src/api.js');

    try {
      for (const status of [204, 404, 503]) {
        // A. Toggle ON, no destination -> single R2 POST then HTTP browser anchor
        saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
        fetchMock.mockReset().mockResolvedValueOnce(new Response(null, { status }));
        click.mockClear();
        await downloadPreviewWithDirectFallback({
          ws: {} as never,
          serverId: 'srv',
          previewHandle: `h-toggle-${status}`,
          destination: null,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![0]).toContain(`/r2-relay/downloads/h-toggle-${status}`);
        expect(click).toHaveBeenCalledTimes(1);
        expect(click.mock.instances[0]!.href).toContain(`/api/server/srv/uploads/h-toggle-${status}/download`);

        // B. Explicit preferRelay=true (toggle OFF) with custom FileBrowser-style httpFallback -> single R2 POST then HTTP
        saveFileRelayMode('user-a', FILE_RELAY_MODE.DIRECT);
        fetchMock.mockReset().mockResolvedValueOnce(new Response(null, { status }));
        click.mockClear();
        await downloadPreviewWithDirectFallback({
          ws: {} as never,
          serverId: 'srv',
          previewHandle: `h-btn-${status}`,
          destination: null,
          preferRelay: true,
          httpFallback: () => downloadAttachment('srv', `h-btn-${status}`, undefined, undefined, { skipR2Fallback: true }),
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(click).toHaveBeenCalledTimes(1);
        expect(click.mock.instances[0]!.href).toContain(`/api/server/srv/uploads/h-btn-${status}/download`);

        // C. Standalone downloadAttachment & downloadAttachmentToCenter (toggle ON and preferRelay=true)
        saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
        fetchMock.mockReset().mockResolvedValueOnce(new Response(null, { status }));
        click.mockClear();
        await downloadAttachment('srv', `h-att-${status}`);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(click).toHaveBeenCalledTimes(1);

        fetchMock.mockReset().mockResolvedValueOnce(new Response(null, { status }));
        click.mockClear();
        await downloadAttachmentToCenter('srv', `h-ctr-${status}`, 'ctr.bin', undefined, null);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(click).toHaveBeenCalledTimes(1);
      }
    } finally {
      click.mockRestore();
    }
  });

  it('keeps QuotaExceededError, R2 GET 403, and truncated content-length terminal while allowing HTTP resume after uncommitted chunk read interruption', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const r2Ready = () => JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: 'https://r2.example/get-item' }) + '\n';

    // 1. First writer.write QuotaExceededError must NOT open a second HTTP writer
    fetchMock.mockReset()
      .mockResolvedValueOnce(new Response(r2Ready(), { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-length': '3' } }));
    const quotaAbort = vi.fn(async () => undefined);
    const quotaCreateWritable = vi.fn(async () => ({
      write: vi.fn(async () => { throw new DOMException('disk full', 'QuotaExceededError'); }),
      close: vi.fn(async () => undefined),
      abort: quotaAbort,
    }));
    await expect(downloadPreviewWithDirectFallback({
      ws: {} as never,
      serverId: 'srv',
      previewHandle: 'h-quota',
      destination: { handle: { createWritable: quotaCreateWritable } },
    })).rejects.toMatchObject({ code: 'insufficient_capacity', retryable: false });
    expect(quotaCreateWritable).toHaveBeenCalledTimes(1);
    expect(quotaAbort).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 2. R2 GET 403 preserves ApiError(403) and does NOT fall back to HTTP
    fetchMock.mockReset()
      .mockResolvedValueOnce(new Response(r2Ready(), { status: 200 }))
      .mockResolvedValueOnce(new Response('denied', { status: 403 }));
    const abort403 = vi.fn(async () => undefined);
    const createWritable403 = vi.fn(async () => ({
      write: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      abort: abort403,
    }));
    await expect(downloadPreviewWithDirectFallback({
      ws: {} as never,
      serverId: 'srv',
      previewHandle: 'h-get-403',
      destination: { handle: { createWritable: createWritable403 } },
    })).rejects.toMatchObject({ status: 403 });
    expect(createWritable403).toHaveBeenCalledTimes(1);
    expect(abort403).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3. R2 GET truncated before content-length remains a terminal integrity error
    fetchMock.mockReset()
      .mockResolvedValueOnce(new Response(r2Ready(), { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-length': '8' } }));
    const abortTrunc = vi.fn(async () => undefined);
    await expect(downloadPreviewWithDirectFallback({
      ws: {} as never,
      serverId: 'srv',
      previewHandle: 'h-trunc',
      destination: { handle: { createWritable: vi.fn(async () => ({ write: vi.fn(), close: vi.fn(), abort: abortTrunc })) } },
    })).rejects.toMatchObject({ code: 'checksum_mismatch', retryable: false });
    expect(abortTrunc).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 4. R2 GET network failure AFTER writing 1 uncommitted chunk aborts staging writer cleanly and resumes HTTP from real committed prefix only
    let committedBytes = new Uint8Array(0);
    const firstPrefixChunks: number[] = [];
    const prefixWriter = {
      write: vi.fn(async (data: BufferSource) => {
        const view = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        firstPrefixChunks.push(...Array.from(view));
      }),
      close: vi.fn(async () => { committedBytes = new Uint8Array(firstPrefixChunks); }),
      abort: vi.fn(async () => undefined),
    };
    const r2Writer = { write: vi.fn(async () => undefined), close: vi.fn(async () => undefined), abort: vi.fn(async () => undefined) };
    const httpChunks: number[] = [];
    const httpWriter = {
      write: vi.fn(async (data: BufferSource) => {
        const view = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        httpChunks.push(...Array.from(view));
      }),
      seek: vi.fn(async () => undefined),
      close: vi.fn(async () => { committedBytes = new Uint8Array([...committedBytes, ...httpChunks]); }),
      abort: vi.fn(async () => undefined),
    };
    const createWritableMid = vi.fn()
      .mockResolvedValueOnce(prefixWriter)
      .mockResolvedValueOnce(r2Writer)
      .mockResolvedValueOnce(httpWriter);
    const sharedMidDestination = {
      handle: {
        createWritable: createWritableMid,
        getFile: vi.fn(async () => new File([committedBytes], 'item.bin')),
      },
    };

    let attemptStage: 'prefix' | 'resume' = 'prefix';
    fetchMock.mockReset().mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/r2-relay/downloads/')) {
        return new Response(r2Ready(), { status: 200 });
      }
      if (url === 'https://r2.example/get-item') {
        let pulled = 0;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled === 1) {
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            } else {
              controller.error(new TypeError('stream dropped'));
            }
          },
        }), { status: 200, headers: { 'content-length': '6' } });
      }
      const reqHeaders = new Headers(init?.headers);
      const rangeHeader = reqHeaders.get('Range');
      if (attemptStage === 'prefix') {
        if (rangeHeader) {
          throw new TypeError('prefix dropped');
        }
        let prefixPull = 0;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            prefixPull += 1;
            if (prefixPull === 1) controller.enqueue(new Uint8Array([9, 8]));
            else controller.error(new TypeError('prefix dropped'));
          },
        }), { status: 200, headers: { 'content-length': '6' } });
      }
      return new Response(new Uint8Array([7, 6, 5, 4]), {
        status: 206,
        headers: { 'content-range': 'bytes 2-5/6', 'content-length': '4' },
      });
    });

    // First attempt (server R2 disabled): HTTP commits 2 of 6 bytes before stream error, saving real committed prefix = 2
    setServerR2RelayEnabled(false);
    saveFileRelayMode('user-a', FILE_RELAY_MODE.DIRECT);
    vi.useFakeTimers();
    try {
      const prefixPromise = downloadPreviewWithDirectFallback({
        ws: {} as never,
        serverId: 'srv',
        previewHandle: 'h-mid-drop',
        destination: sharedMidDestination,
      });
      const prefixAssert = expect(prefixPromise).rejects.toThrow('prefix dropped');
      await vi.runAllTimersAsync();
      await prefixAssert;
    } finally {
      vi.useRealTimers();
    }
    expect(Array.from(committedBytes)).toEqual([9, 8]);

    // Second attempt (R2 enabled + R2 mode): writes 1 uncommitted 4-byte chunk to R2 staging writer then drops -> aborts staging writer and resumes HTTP from 2
    attemptStage = 'resume';
    setServerR2RelayEnabled(true);
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);

    await downloadPreviewWithDirectFallback({
      ws: {} as never,
      serverId: 'srv',
      previewHandle: 'h-mid-drop',
      destination: sharedMidDestination,
    });
    expect(r2Writer.write).toHaveBeenCalledTimes(1);
    expect(r2Writer.abort).toHaveBeenCalledTimes(1);
    expect(r2Writer.close).not.toHaveBeenCalled();
    expect(httpWriter.close).toHaveBeenCalledTimes(1);
    expect(httpWriter.seek).toHaveBeenCalledWith(2);
    expect(Array.from(committedBytes)).toEqual([9, 8, 7, 6, 5, 4]);
  });

  it('routes standalone uploadFile via R2 when server capability is enabled (falling back to HTTP on 503 while preserving 403/abort) and skips R2 with destinationDirectory', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.DIRECT);
    expect(isR2RelaySelected()).toBe(false);

    const open = vi.fn();
    class HttpAttachmentXhr {
      upload = {}; status = 200; responseText = JSON.stringify({ ok: true, attachment: { id: 'att-http-fallback' } });
      onload?: () => void; onerror?: () => void; onabort?: () => void;
      open = open; setRequestHeader = vi.fn(); abort = vi.fn();
      send() { this.onload?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', HttpAttachmentXhr);

    // 1. 503 on R2 upload ticket falls back to app-server HTTP XHR even when download toggle is DIRECT
    fetchMock.mockReset().mockImplementation(async () => new Response('r2 down', { status: 503 }));
    const httpResult = await uploadFile('srv', new File(['hello'], 'fallback.txt'), undefined, undefined);
    expect(httpResult.attachment.id).toBe('att-http-fallback');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0]![0]).toContain('/r2-relay/uploads');
    expect(open).toHaveBeenCalledWith('POST', expect.stringContaining('/api/server/srv/upload'));

    // 2. 403 on R2 upload ticket remains terminal (no HTTP fallback)
    open.mockClear();
    fetchMock.mockReset().mockResolvedValueOnce(new Response('sensitive_path_forbidden', { status: 403 }));
    await expect(uploadFile('srv', new File(['hello'], 'denied.txt'))).rejects.toMatchObject({ status: 403 });
    expect(open).not.toHaveBeenCalled();

    // 3. Abort during R2 ticket stays terminal (no HTTP fallback)
    const ac = new AbortController();
    fetchMock.mockReset().mockImplementationOnce(async () => {
      ac.abort();
      throw new DOMException('upload_canceled', 'AbortError');
    });
    await expect(uploadFile('srv', new File(['hello'], 'aborted.txt'), undefined, undefined, ac.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(open).not.toHaveBeenCalled();

    // 4. destinationDirectory skips R2 straight to HTTP XHR
    fetchMock.mockReset();
    const dirResult = await uploadFile('srv', new File(['hello'], 'dir.txt'), undefined, undefined, undefined, undefined, '/tmp/target');
    expect(dirResult.attachment.id).toBe('att-http-fallback');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('auditor round 2 R2 resume boundaries', () => {
  it('uses Browser.open signed URL handoff on supported Android instead of WebView fetch/Blob buffering', async () => {
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const readyBody = () => JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: 'https://r2.example/android-large.bin' }) + '\n';
    const prevGlobalCap = (globalThis as { Capacitor?: unknown }).Capacitor;
    capacitorState.isNative = true;
    capacitorState.platform = 'android';
    capacitorState.pluginsAvailable = true;
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
    };
    try {
      // A. Checked R2RelayToggle -> Browser.open once, single R2 POST, zero WebView R2 GET or Blob/Share
      saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
      capacitorState.browserOpen.mockClear();
      capacitorState.fsWriteCalls.mockClear();
      capacitorState.shareCalls.mockClear();
      fetchMock.mockReset().mockResolvedValueOnce(new Response(readyBody(), { status: 200 }));
      await downloadPreviewWithDirectFallback({
        ws: {} as never,
        serverId: 'srv',
        previewHandle: 'h-android-toggle',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toContain('/r2-relay/downloads/h-android-toggle');
      expect(capacitorState.browserOpen).toHaveBeenCalledTimes(1);
      expect(capacitorState.browserOpen).toHaveBeenCalledWith({ url: 'https://r2.example/android-large.bin' });
      expect(capacitorState.fsWriteCalls).not.toHaveBeenCalled();
      expect(capacitorState.shareCalls).not.toHaveBeenCalled();

      // B. Explicit preferRelay & auto R2 fallback (toggle OFF, no Direct) also use Browser.open once
      saveFileRelayMode('user-a', FILE_RELAY_MODE.DIRECT);
      capacitorState.browserOpen.mockClear();
      fetchMock.mockReset().mockResolvedValueOnce(new Response(readyBody(), { status: 200 }));
      await downloadPreviewWithDirectFallback({
        ws: {} as never,
        serverId: 'srv',
        previewHandle: 'h-android-auto',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capacitorState.browserOpen).toHaveBeenCalledTimes(1);

      capacitorState.browserOpen.mockClear();
      fetchMock.mockReset().mockResolvedValueOnce(new Response(readyBody(), { status: 200 }));
      await downloadPreviewWithDirectFallback({
        ws: {} as never,
        serverId: 'srv',
        previewHandle: 'h-android-explicit',
        preferRelay: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capacitorState.browserOpen).toHaveBeenCalledTimes(1);
    } finally {
      if (prevGlobalCap === undefined) delete (globalThis as { Capacitor?: unknown }).Capacitor;
      else (globalThis as { Capacitor?: unknown }).Capacitor = prevGlobalCap;
      capacitorState.isNative = false;
      capacitorState.platform = 'web';
      capacitorState.pluginsAvailable = false;
    }
  });

  it('aborts and rejects without closing when canceled during the final buffered writable.write', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { isFileUploadCanceled } = await import('../src/download-destination.js');
    const readyBody = JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: 'https://r2.example/buffered-cancel.bin' }) + '\n';
    const controller = new AbortController();
    fetchMock.mockReset()
      .mockResolvedValueOnce(new Response(readyBody, { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-length': '4' } }));

    const abortMock = vi.fn(async () => undefined);
    const closeMock = vi.fn(async () => undefined);
    const writeMock = vi.fn(async () => {
      // Cancel fires during the final buffered chunk write before reader.read() sees { done: true }
      controller.abort();
    });
    const dest = { handle: { createWritable: vi.fn(async () => ({ write: writeMock, close: closeMock, abort: abortMock })) } };

    let caught: unknown;
    try {
      await downloadPreviewWithDirectFallback({
        ws: {} as never,
        serverId: 'srv',
        previewHandle: 'h-final-write-cancel',
        destination: dest,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }
    expect(isFileUploadCanceled(caught)).toBe(true);
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(abortMock).toHaveBeenCalledTimes(1);
    expect(closeMock).not.toHaveBeenCalled();
  });

  it('does not open a second HTTP writer when R2 stream drops and writable.abort rejects', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const readyBody = JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: 'https://r2.example/abort-reject.bin' }) + '\n';
    let pulled = 0;
    fetchMock.mockReset()
      .mockResolvedValueOnce(new Response(readyBody, { status: 200 }))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled === 1) controller.enqueue(new Uint8Array([5, 6]));
          else controller.error(new TypeError('r2 socket reset'));
        },
      }), { status: 200, headers: { 'content-length': '4' } }));

    const createWritable = vi.fn(async () => ({
      write: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      abort: vi.fn(async () => { throw new Error('abort_failed'); }),
    }));
    await expect(downloadPreviewWithDirectFallback({
      ws: {} as never,
      serverId: 'srv',
      previewHandle: 'h-abort-reject',
      destination: { handle: { createWritable } },
    })).rejects.toThrow('r2 socket reset');
    expect(createWritable).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('persists per-machine upload transport defaults isolated by (userId, serverId) and fails safely when storage throws', () => {
    setFileRelayUser('user-a');
    expect(readServerDefaultUploadTransport(null, 'srv-1')).toBeNull();
    expect(readServerDefaultUploadTransport('user-a', null)).toBeNull();
    expect(getCurrentServerDefaultUploadTransport('srv-1')).toBeNull();

    const listener = vi.fn();
    const unsub = subscribeR2RelayState(listener);
    try {
      saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getCurrentServerDefaultUploadTransport('srv-1')).toBe(FILE_RELAY_MODE.R2);
      expect(getCurrentServerDefaultUploadTransport('srv-2')).toBeNull();
      expect(readServerDefaultUploadTransport('user-b', 'srv-1')).toBeNull();

      // Special separator characters cannot collide between userId and serverId
      saveServerDefaultUploadTransport('u:1', 's', FILE_RELAY_MODE.DIRECT);
      expect(readServerDefaultUploadTransport('u', '1:s')).toBeNull();

      // Corrupt storage entries safely return null
      localStorage.setItem(`imcodes:r2-upload-default:${encodeURIComponent('user-a')}:${encodeURIComponent('srv-corrupt')}`, 'bogus');
      expect(getCurrentServerDefaultUploadTransport('srv-corrupt')).toBeNull();

      // Clearing removes the stored machine default and notifies subscribers
      saveServerDefaultUploadTransport('user-a', 'srv-1', null);
      expect(getCurrentServerDefaultUploadTransport('srv-1')).toBeNull();
      expect(listener).toHaveBeenCalledTimes(3);

      // localStorage errors must not throw
      const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage blocked'); });
      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota exceeded'); });
      expect(() => saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2)).not.toThrow();
      expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();
      getSpy.mockRestore();
      setSpy.mockRestore();
    } finally {
      unsub();
    }
  });

  it('uploads large files via multipart chunks, retries failed/stalled parts with fresh URLs, repairs 409 missingParts, and streams NDJSON commit', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const partSize = R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES;
    const totalSize = partSize * 2 + 123;
    const bigBytes = new Uint8Array(totalSize);
    bigBytes[0] = 11;
    bigBytes[partSize] = 22;
    bigBytes[partSize * 2] = 33;
    const file = new File([bigBytes], 'big.zip', { type: 'application/zip', lastModified: 1700000000000 });

    const seenPartUrls: string[] = [];
    const partBodyTypes: string[] = [];
    let part2UrlSeq = 0;
    let part2FailedOnce = false;
    let part3StalledOnce = false;
    let commitReturned409Once = false;

    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/r2-relay/uploads') || input.includes('/r2-relay/uploads?')) {
        return Response.json({
          id: 'mp-ticket-1',
          mode: 'multipart',
          partSize,
          totalParts: 3,
          uploadedParts: [],
          resumed: false,
        });
      }
      if (input.includes('/r2-relay/uploads/mp-ticket-1/parts')) {
        const { partNumbers } = JSON.parse(String(init?.body)) as { partNumbers: number[] };
        return Response.json({
          parts: partNumbers.map((n) => {
            if (n === 2) part2UrlSeq += 1;
            const url = n === 2
              ? `https://r2.example/part-2-v${part2UrlSeq}`
              : `https://r2.example/part-${n}`;
            return { partNumber: n, url, contentLength: n < 3 ? partSize : 123 };
          }),
        });
      }
      if (input.includes('/r2-relay/uploads/mp-ticket-1/commit')) {
        if (!commitReturned409Once) {
          commitReturned409Once = true;
          return Response.json({ error: 'r2_relay_incomplete', missingParts: [1] }, { status: 409 });
        }
        const streamBody =
          JSON.stringify({ phase: R2_RELAY_PHASE.PREPARING, loadedBytes: Math.floor(totalSize / 2), totalBytes: totalSize, speedBps: 1000, etaSeconds: 5 }) + '\n'
          + JSON.stringify({ phase: R2_RELAY_PHASE.DONE, ok: true, attachment: { id: 'att-big', size: totalSize } }) + '\n';
        return new Response(streamBody, {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    class MockPartXhr {
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      status = 200;
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      private currentUrl = '';
      open(_method: string, url: string) {
        this.currentUrl = url;
        seenPartUrls.push(url);
      }
      setRequestHeader = vi.fn();
      abort = vi.fn();
      send(blob: Blob) {
        partBodyTypes.push(blob.type);
        if (this.currentUrl === 'https://r2.example/part-2-v1' && !part2FailedOnce) {
          part2FailedOnce = true;
          this.status = 503;
          setTimeout(() => this.onload?.(), 1);
          return;
        }
        if (this.currentUrl === 'https://r2.example/part-3' && !part3StalledOnce) {
          part3StalledOnce = true;
          // Hang without progress to trigger the stall watchdog!
          return;
        }
        setTimeout(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: blob.size, total: blob.size });
          this.status = 200;
          this.onload?.();
        }, 1);
      }
    }
    vi.stubGlobal('XMLHttpRequest', MockPartXhr);

    const pcts: number[] = [];
    const res = await tryUploadR2File(
      'srv',
      file,
      (p) => pcts.push(p),
      'cid-multipart-1',
      undefined,
      'deck_s1',
      undefined,
      { partStallTimeoutMs: 25, retryBaseDelayMs: 1 },
    );

    expect(res).toMatchObject({ ok: true, attachment: { id: 'att-big' } });
    expect(partBodyTypes).toEqual(seenPartUrls.map(() => ''));
    // Part 2 failed on v1 and retried on freshly signed v2 URL:
    expect(seenPartUrls).toContain('https://r2.example/part-2-v1');
    expect(seenPartUrls).toContain('https://r2.example/part-2-v2');
    // Part 3 stalled once and retried cleanly:
    expect(seenPartUrls.filter((u) => u === 'https://r2.example/part-3').length).toBeGreaterThanOrEqual(2);
    // 409 missingParts:[1] re-uploaded ONLY part 1 cleanly:
    expect(seenPartUrls.filter((u) => u === 'https://r2.example/part-1')).toHaveLength(2);
    // Monotonic progress covers 0 -> 50 -> NDJSON preparing -> 100:
    expect(pcts.some((p) => p > 50 && p < 100)).toBe(true);
    expect(pcts.at(-1)).toBe(100);
    // Saved localStorage resume record cleared after completion:
    expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).some((k) => k?.startsWith('imcodes.r2-upload:'))).toBe(false);
  });

  it('resumes across failed retry/reload skipping uploadedParts and sends DELETE on user cancel', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const partSize = R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES;
    const totalSize = partSize + 50; // 2 parts
    const file = new File([new Uint8Array(totalSize)], 'resume.zip', { lastModified: 1700000001234 });

    let failAll = true;
    const seenUrlsAttempt1: string[] = [];
    const seenUrlsAttempt2: string[] = [];
    let activeUrls = seenUrlsAttempt1;

    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/r2-relay/uploads')) {
        const body = JSON.parse(String(init?.body)) as { resumeUploadId?: string };
        if (!body.resumeUploadId) {
          return Response.json({ id: 'mp-resume-9', mode: 'multipart', partSize, totalParts: 2, uploadedParts: [], resumed: false });
        }
        return Response.json({ id: 'mp-resume-9', mode: 'multipart', partSize, totalParts: 2, uploadedParts: [1], resumed: true });
      }
      if (input.includes('/r2-relay/uploads/mp-resume-9/parts')) {
        const { partNumbers } = JSON.parse(String(init?.body)) as { partNumbers: number[] };
        return Response.json({
          parts: partNumbers.map((n) => ({ partNumber: n, url: `https://r2.example/res-part-${n}`, contentLength: n === 1 ? partSize : 50 })),
        });
      }
      if (input.includes('/r2-relay/uploads/mp-resume-9/commit')) {
        return Response.json({ ok: true, attachment: { id: 'att-resumed' } });
      }
      if (init?.method === 'DELETE' && input.includes('/r2-relay/uploads/')) {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });

    class ResumeXhr {
      upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      status = 200;
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      private currentUrl = '';
      open(_method: string, url: string) {
        this.currentUrl = url;
        activeUrls.push(url);
      }
      setRequestHeader = vi.fn();
      abort = vi.fn(() => { this.onabort?.(); });
      send(blob: Blob) {
        if (failAll && this.currentUrl.endsWith('/res-part-2')) {
          this.status = 502;
          setTimeout(() => this.onload?.(), 1);
          return;
        }
        setTimeout(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: blob.size, total: blob.size });
          this.status = 200;
          this.onload?.();
        }, 1);
      }
    }
    vi.stubGlobal('XMLHttpRequest', ResumeXhr);

    // Attempt 1 fails permanently on part 2 -> localStorage keeps mp-resume-9!
    await expect(tryUploadR2File(
      'srv', file, undefined, 'cid-resume-test', undefined, undefined, undefined, { retryBaseDelayMs: 1 },
    )).rejects.toMatchObject({ status: 502 });
    expect(seenUrlsAttempt1).toContain('https://r2.example/res-part-1');

    // Attempt 2 passes saved resumeUploadId and uploads ONLY part 2 (skipping part 1)!
    failAll = false;
    activeUrls = seenUrlsAttempt2;
    const pcts: number[] = [];
    const ok = await tryUploadR2File(
      'srv', file, (p) => pcts.push(p), 'cid-resume-test', undefined, undefined, undefined, { retryBaseDelayMs: 1 },
    );
    expect(ok).toMatchObject({ ok: true, attachment: { id: 'att-resumed' } });
    expect(seenUrlsAttempt2).toEqual(['https://r2.example/res-part-2']);
    expect(pcts[0]).toBeGreaterThan(45);

    // Verify AbortSignal triggers DELETE cleanup + clears resume metadata
    const abortCtrl = new AbortController();
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/r2-relay/uploads')) {
        return Response.json({ id: 'mp-abort-1', mode: 'multipart', partSize, totalParts: 2, uploadedParts: [], resumed: false });
      }
      if (input.includes('/parts')) {
        const { partNumbers } = JSON.parse(String(init?.body ?? '{}')) as { partNumbers: number[] };
        return Response.json({
          parts: partNumbers.map((partNumber) => ({
            partNumber,
            url: `https://r2.example/abort-p${partNumber}`,
            contentLength: partSize,
          })),
        });
      }
      if (init?.method === 'DELETE') return Response.json({ ok: true });
      return Response.json({});
    });
    class HangingXhr {
      upload = {};
      abort = vi.fn(() => { this.onabort?.(); });
      onabort?: () => void;
      open = vi.fn();
      setRequestHeader = vi.fn();
      send() { setTimeout(() => abortCtrl.abort(), 5); }
    }
    vi.stubGlobal('XMLHttpRequest', HangingXhr);
    await expect(tryUploadR2File('srv', file, undefined, 'cid-abort-1', abortCtrl.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u, init]) => String(u).includes('/r2-relay/uploads/mp-abort-1') && init?.method === 'DELETE')).toBe(true);
    });
  });

  it('aborts sibling workers before rejecting on terminal part error and cleans pre-stage abort by clientUploadId', async () => {
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
    const partSize = R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES;
    const totalParts = 4;
    const bigFile = new File([new Uint8Array(partSize * 3 + 123)], 'barrier.bin');

    // 1) Shared failure barrier: part 1 fails with 400 while parts 2/3 are inflight; part 4 never starts after reject, resume state preserved
    let resumeCreated = true;
    const launchedParts: number[] = [];
    const abortedParts: number[] = [];
    const pendingHandles = new Map<number, { onload?: () => void; onabort?: () => void }>();

    fetchMock.mockReset().mockImplementation(async (input: string) => {
      if (input.endsWith('/r2-relay/uploads')) {
        if (resumeCreated) {
          resumeCreated = false;
          return Response.json({ id: 'mp-bar-1', mode: 'multipart', partSize, totalParts, uploadedParts: [], resumed: false });
        }
        return Response.json({ id: 'mp-bar-1', mode: 'multipart', partSize, totalParts, uploadedParts: [2], resumed: true });
      }
      if (input.includes('/parts')) {
        const { partNumbers } = JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as RequestInit | undefined)?.body ?? '{}')) as { partNumbers: number[] };
        return Response.json({
          parts: partNumbers.map((partNumber) => ({
            partNumber,
            url: `https://r2.example/bar-part-${partNumber}`,
            contentLength: partNumber < totalParts ? partSize : 123,
          })),
        });
      }
      if (input.includes('/commit')) {
        return Response.json({ ok: true, attachment: { id: 'att-bar-ok' } });
      }
      return Response.json({});
    });

    class BarrierXhr {
      upload = {};
      status = 0;
      onload?: () => void;
      onabort?: () => void;
      private url = '';
      private partNum = 0;
      open = vi.fn((_m: string, url: string) => {
        this.url = url;
        this.partNum = Number(url.split('-').pop());
      });
      setRequestHeader = vi.fn();
      abort = vi.fn(() => {
        abortedParts.push(this.partNum);
        this.onabort?.();
      });
      send() {
        launchedParts.push(this.partNum);
        if (this.partNum === 1) {
          queueMicrotask(() => {
            this.status = 400;
            this.onload?.();
          });
          return;
        }
        pendingHandles.set(this.partNum, this);
      }
    }
    vi.stubGlobal('XMLHttpRequest', BarrierXhr);

    await expect(tryUploadR2File(
      'srv', bigFile, undefined, 'cid-bar-1', undefined, undefined, undefined, { retryBaseDelayMs: 1 },
    )).rejects.toMatchObject({ status: 400 });

    // Sibling in-flight workers were cleanly stopped BEFORE rejection, and part 4 never started
    expect(launchedParts.includes(4)).toBe(false);
    expect(abortedParts.sort()).toEqual([2, 3]);
    expect(launchedParts.filter((n) => n === 4)).toHaveLength(0);

    // Next attempt resumes using persisted mp-bar-1 and skips R2-confirmed part 2
    launchedParts.length = 0;
    class SucceedXhr {
      upload = {}; status = 200; onload?: () => void; open = vi.fn((_m: string, u: string) => { launchedParts.push(Number(u.split('-').pop())); });
      setRequestHeader = vi.fn(); abort = vi.fn(); send() { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('XMLHttpRequest', SucceedXhr);
    await expect(tryUploadR2File(
      'srv', bigFile, undefined, 'cid-bar-1', undefined, undefined, undefined, { retryBaseDelayMs: 1 },
    )).resolves.toMatchObject({ ok: true, attachment: { id: 'att-bar-ok' } });
    expect(launchedParts.sort()).toEqual([1, 3, 4]);

    // 2) Abort during pre-stage POST sends DELETE ?clientUploadId=... and clears resume storage
    const ac = new AbortController();
    fetchMock.mockReset().mockImplementation(async (_input: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return Response.json({ ok: true });
      ac.abort();
      throw new DOMException('upload_canceled', 'AbortError');
    });
    await expect(tryUploadR2File('srv', bigFile, undefined, 'cid-pre-abort', ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u, init]) => String(u).includes('/r2-relay/uploads?clientUploadId=cid-pre-abort') && init?.method === 'DELETE')).toBe(true);
    });
  });
});

describe('R2 upload liveness', () => {
  const partSize = R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES;

  afterEach(() => vi.useRealTimers());

  function commitStream(start: UnderlyingSource<Uint8Array>['start'], cancel?: UnderlyingSource<Uint8Array>['cancel']) {
    return new Response(new ReadableStream<Uint8Array>({ start, cancel }), {
      headers: { 'content-type': 'application/x-ndjson' },
    });
  }

  const frame = (event: unknown) => new TextEncoder().encode(JSON.stringify(event) + '\n');

  it('retries stalled stage headers and a shared part-URL response body without wedging concurrent workers', async () => {
    vi.useFakeTimers();
    const file = new File([new Uint8Array(2 * partSize + 1)], 'stall-prefetch.bin');
    const stageSignals: AbortSignal[] = [];
    const partSignals: AbortSignal[] = [];
    const uploads: string[] = [];
    class Xhr {
      status = 200;
      upload = {};
      onload?: () => void;
      open(_method: string, url: string) { uploads.push(url); }
      send() { this.onload?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', Xhr);
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/commit')) return Response.json({ ok: true, attachment: { id: 'done' } });
      if (url.endsWith('/parts')) {
        partSignals.push(init.signal!);
        if (partSignals.length === 1) return new Response(new ReadableStream());
        const { partNumbers } = JSON.parse(String(init.body)) as { partNumbers: number[] };
        return Response.json({ parts: partNumbers.map((n) => ({
          partNumber: n, url: 'https://r2.example/part-' + n,
        })) });
      }
      stageSignals.push(init.signal!);
      if (stageSignals.length === 1) return new Promise<Response>(() => {});
      return Response.json({ id: 'mp-stall', mode: 'multipart', partSize, totalParts: 3, uploadedParts: [] });
    });

    const pending = tryUploadR2File('srv', file, undefined, 'stall-prefetch', undefined, undefined, undefined, {
      allowServerR2: true, fetchTimeoutMs: 100, retryBaseDelayMs: 0,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(stageSignals).toHaveLength(2);
    expect(stageSignals[0]?.aborted).toBe(true);
    expect(partSignals).toHaveLength(2);
    expect(partSignals[0]?.aborted).toBe(true);
    expect(uploads.sort()).toEqual([
      'https://r2.example/part-1', 'https://r2.example/part-2', 'https://r2.example/part-3',
    ]);
    await expect(pending).resolves.toMatchObject({ attachment: { id: 'done' } });
  });

  it('aborts a stalled commit, resumes the same ticket, and keeps repeated heartbeats alive', async () => {
    vi.useFakeTimers();
    const file = new File([new Uint8Array(partSize + 1)], 'stall-commit.bin');
    const progress = vi.fn();
    const stalledReader = vi.fn();
    const commitAttempts: { url: string; signal: AbortSignal }[] = [];
    const preparing = frame({ phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 1, totalBytes: 2 });
    let heartbeatStream!: ReadableStreamDefaultController<Uint8Array>;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (!url.endsWith('/commit')) {
        return Response.json({ id: 'mp-commit', mode: 'multipart', partSize, totalParts: 2, completed: true });
      }
      commitAttempts.push({ url, signal: init.signal! });
      return commitAttempts.length === 1
        ? commitStream((stream) => stream.enqueue(preparing), stalledReader)
        : commitStream((stream) => { heartbeatStream = stream; });
    });

    const pending = tryUploadR2File('srv', file, progress, 'stall-commit', undefined, undefined, undefined, {
      allowServerR2: true, commitStallTimeoutMs: 45_000, retryBaseDelayMs: 0,
    });
    await vi.advanceTimersByTimeAsync(45_001);
    expect(commitAttempts).toHaveLength(2);
    expect(commitAttempts[0]?.signal.aborted).toBe(true);
    expect(commitAttempts[1]?.url).toBe(commitAttempts[0]?.url);
    expect(stalledReader).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 6; i++) {
      heartbeatStream.enqueue(preparing);
      await vi.advanceTimersByTimeAsync(R2_RELAY_LIMITS.COMMIT_HEARTBEAT_MS);
    }
    heartbeatStream.enqueue(frame({ phase: R2_RELAY_PHASE.DONE, ok: true, attachment: { id: 'done' } }));
    // A terminal frame is authoritative even if the server does not close the stream.
    await expect(pending).resolves.toMatchObject({ attachment: { id: 'done' } });
    expect(commitAttempts).toHaveLength(2);
    expect(progress.mock.calls.flat()).toEqual([50, 75, 100]);
  });

  it('cancels a stalled commit immediately without retrying or retaining the multipart ticket', async () => {
    const abort = new AbortController();
    const file = new File([new Uint8Array(partSize + 1)], 'cancel-commit.bin');
    const cancelStream = vi.fn();
    let startCommit!: () => void;
    const commitStarted = new Promise<void>((resolve) => { startCommit = resolve; });
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 'cancel-me', mode: 'multipart', partSize, totalParts: 2, completed: true }))
      .mockImplementationOnce(async () => commitStream(() => startCommit(), cancelStream))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const pending = tryUploadR2File('srv', file, undefined, 'cancel-commit', abort.signal, undefined, undefined, {
      allowServerR2: true,
    });
    const canceled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await commitStarted;
    // Let the mocked fetch response reach the stream reader.
    await new Promise((resolve) => setTimeout(resolve, 0));
    abort.abort();
    await canceled;
    expect(cancelStream).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ method: 'DELETE' });
    expect(localStorage.length).toBe(0);
  });

  it('keeps explicit R2 failures on the same multipart ticket and avoids legacy HTTP upload', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const file = new File([new Uint8Array(partSize + 1)], 'no-fallback.bin');
    const request = { ws: null, serverId: 'srv', clientUploadId: 'explicit-retry', file, preferRelay: true };
    const openXhr = vi.fn();
    class LegacyXhr {
      open() {
        openXhr();
        throw new Error('legacy HTTP upload was attempted');
      }
    }
    vi.stubGlobal('XMLHttpRequest', LegacyXhr);
    const stage = () => Response.json({ id: 'keep-me', mode: 'multipart', partSize, totalParts: 2, completed: true });
    fetchMock.mockResolvedValueOnce(stage()).mockResolvedValueOnce(new Response('commit failed', { status: 400 }));
    await expect(uploadFileWithDirectFallback(request)).rejects.toMatchObject({ status: 400 });
    expect(openXhr).not.toHaveBeenCalled();

    // Capability loss between attempts must not consume the saved R2 progress.
    setServerR2RelayEnabled(false);
    await expect(uploadFileWithDirectFallback(request)).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(openXhr).not.toHaveBeenCalled();

    setServerR2RelayEnabled(true);
    fetchMock.mockResolvedValueOnce(stage()).mockResolvedValueOnce(Response.json({ ok: true, attachment: { id: 'resumed' } }));
    await expect(uploadFileWithDirectFallback(request)).resolves.toMatchObject({ attachment: { id: 'resumed' } });
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1].body))).toMatchObject({ resumeUploadId: 'keep-me' });
  });

  it('preserves explicit R2 errors from the standalone upload entry point', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(uploadFile('srv', new File(['x'], 'explicit.txt'), undefined, undefined, undefined, undefined, undefined, {
      preferRelay: true,
    })).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP file relay toggle gating in api.ts and i18n error handling', () => {
  it('defaults isServerHttpFileRelayEnabled to true and keeps omitted values true for older servers', () => {
    expect(isServerHttpFileRelayEnabled()).toBe(true);
    setServerHttpFileRelayEnabled(false);
    expect(isServerHttpFileRelayEnabled()).toBe(false);
    setServerHttpFileRelayEnabled(undefined !== false);
    expect(isServerHttpFileRelayEnabled()).toBe(true);
  });

  it('blocks HTTP upload (including destinationDirectory) without opening XHR when disabled while keeping R2 uploads working', async () => {
    setServerHttpFileRelayEnabled(false);
    const openXhr = vi.fn();
    class NoHttpXhr {
      upload = {};
      open(...args: unknown[]) {
        openXhr(...args);
      }
      setRequestHeader() {}
      send() {}
      abort() {}
    }
    vi.stubGlobal('XMLHttpRequest', NoHttpXhr);

    // 1. destinationDirectory skips R2 and must fail immediately without XHR
    await expect(uploadFile(
      'srv',
      new File(['hello'], 'dir.txt'),
      undefined,
      'upload-dir-1',
      undefined,
      undefined,
      '/tmp/target-dir',
    )).rejects.toMatchObject({
      status: 403,
      code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
    });
    expect(openXhr).not.toHaveBeenCalled();

    // 2. HTTP-only upload when R2 is disabled fails immediately without XHR or retry
    setServerR2RelayEnabled(false);
    await expect(uploadFile(
      'srv',
      new File(['hello'], 'plain.txt'),
      undefined,
      'upload-plain-1',
    )).rejects.toMatchObject({
      status: 403,
      code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
    });
    expect(openXhr).not.toHaveBeenCalled();

    // 3. With server R2 enabled (and no destinationDirectory), R2 upload still succeeds even when HTTP relay is disabled
    setServerR2RelayEnabled(true);
    fetchMock
      .mockResolvedValueOnce(Response.json({
        id: 'r2-only-ticket',
        mode: 'multipart',
        partSize: R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES,
        totalParts: 1,
        completed: true,
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, attachment: { id: 'r2-att-1' } }));
    await expect(uploadFile('srv', new File(['hello'], 'r2-ok.txt'), undefined, 'upload-r2-ok')).resolves.toMatchObject({
      ok: true,
      attachment: { id: 'r2-att-1' },
    });
    expect(openXhr).not.toHaveBeenCalled();
  });

  it('never retries server 403 http_file_relay_disabled responses in uploadFile or streamAttachmentDownloadToWritable', async () => {
    setServerR2RelayEnabled(false);
    setServerHttpFileRelayEnabled(true);
    let xhrCalls = 0;
    class Forbidden403Xhr {
      upload = {};
      status = 403;
      responseText = JSON.stringify({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED });
      onload?: () => void;
      open() { xhrCalls += 1; }
      setRequestHeader() {}
      send() { queueMicrotask(() => this.onload?.()); }
      abort() {}
    }
    vi.stubGlobal('XMLHttpRequest', Forbidden403Xhr);

    await expect(uploadFile('srv', new File(['abc'], 'a.txt'), undefined, 'retry-guard-up')).rejects.toMatchObject({
      status: 403,
      code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
    });
    expect(xhrCalls).toBe(1);

    const writeSpy = vi.fn(async () => undefined);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED }), { status: 403 }));
    await expect(streamAttachmentDownloadToWritable('srv', 'att-1', { write: writeSpy })).rejects.toMatchObject({
      status: 403,
      code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('skips HTTP download-token/download loops when disabled while preserving R2 download handoff', async () => {
    setServerHttpFileRelayEnabled(false);
    setServerR2RelayEnabled(false);
    capacitorState.isNative = true;
    capacitorState.platform = 'android';
    capacitorState.pluginsAvailable = true;
    const prevGlobalCap = (globalThis as { Capacitor?: unknown }).Capacitor;
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
    };
    capacitorState.browserOpen.mockReset();

    try {
      await expect(buildAttachmentDownloadUrl('srv', 'att-1')).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      await expect(streamAttachmentDownloadToWritable('srv', 'att-1', { write: vi.fn(async () => undefined) })).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      await expect(downloadAttachment('srv', 'att-1')).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      const createWritable = vi.fn();
      await expect(downloadAttachmentToCenter('srv', 'att-1', 'f.txt', undefined, {
        handle: { createWritable } as unknown as FileSystemFileHandle,
      })).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(createWritable).not.toHaveBeenCalled();

      // With R2 enabled and selected, downloadAttachment still completes via R2 without HTTP download-token
      setServerR2RelayEnabled(true);
      saveFileRelayMode('user-a', FILE_RELAY_MODE.R2);
      const signedUrl = 'https://r2.example/signed-r2-download';
      fetchMock.mockResolvedValueOnce(new Response(`${JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: signedUrl })}\n`));
      await downloadAttachment('srv', 'att-1');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/r2-relay/downloads/att-1');
      expect(capacitorState.browserOpen).toHaveBeenCalledWith({ url: signedUrl });
    } finally {
      if (prevGlobalCap === undefined) delete (globalThis as { Capacitor?: unknown }).Capacitor;
      else (globalThis as { Capacitor?: unknown }).Capacitor = prevGlobalCap;
      capacitorState.isNative = false;
      capacitorState.platform = 'web';
      capacitorState.pluginsAvailable = false;
      capacitorState.browserOpen.mockReset();
    }
  });

  it('localizes http_file_relay_disabled and defines upload.http_file_relay_disabled in all 7 locale files', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const localesDir = path.resolve(import.meta.dirname, '../src/i18n/locales');
    for (const code of ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko']) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, `${code}.json`), 'utf8')) as {
        upload?: Record<string, unknown>;
      };
      expect(typeof json.upload?.http_file_relay_disabled, `${code} upload.http_file_relay_disabled`).toBe('string');
      expect(String(json.upload?.http_file_relay_disabled).trim().length).toBeGreaterThan(0);
    }

    const fakeErr = new Error(`API 403: ${FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED}`);
    expect(isHttpFileRelayDisabledError(fakeErr)).toBe(true);
    expect(localizeChatDownloadError(fakeErr, (key) => key)).toBe('upload.http_file_relay_disabled');
  });

  it('allows R2 fallback under default DIRECT preference when HTTP relay is disabled unless skipR2Fallback is set', async () => {
    setServerHttpFileRelayEnabled(false);
    setServerR2RelayEnabled(true);
    saveFileRelayMode('user-a', FILE_RELAY_MODE.DIRECT);
    expect(readFileRelayMode()).toBe(FILE_RELAY_MODE.DIRECT);

    capacitorState.isNative = true;
    capacitorState.platform = 'android';
    capacitorState.pluginsAvailable = true;
    const prevGlobalCap = (globalThis as { Capacitor?: unknown }).Capacitor;
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
    };
    capacitorState.browserOpen.mockReset();

    try {
      const signedUrl = 'https://r2.example/direct-mode-fallback';
      // 1. downloadAttachment without preferRelay/skipR2Fallback falls back to R2 once
      fetchMock.mockResolvedValueOnce(new Response(`${JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: signedUrl })}\n`));
      await downloadAttachment('srv', 'att-direct');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/r2-relay/downloads/att-direct');
      expect(capacitorState.browserOpen).toHaveBeenCalledWith({ url: signedUrl });

      // 2. downloadAttachment with skipR2Fallback=true skips R2 and rejects 403 http_file_relay_disabled
      fetchMock.mockReset();
      await expect(downloadAttachment('srv', 'att-direct', undefined, undefined, { skipR2Fallback: true })).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // 3. downloadAttachment when R2 is unavailable (204) stops before /download-token
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await expect(downloadAttachment('srv', 'att-direct')).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/r2-relay/downloads/att-direct');

      // 4. downloadAttachmentToCenter without destination uses R2 handoff once; skipR2Fallback skips R2
      fetchMock.mockReset();
      capacitorState.browserOpen.mockReset();
      fetchMock.mockResolvedValueOnce(new Response(`${JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: signedUrl })}\n`));
      await downloadAttachmentToCenter('srv', 'att-center', 'center.txt', undefined, null);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/r2-relay/downloads/att-center');
      expect(capacitorState.browserOpen).toHaveBeenCalledWith({ url: signedUrl });

      fetchMock.mockReset();
      await expect(
        downloadAttachmentToCenter('srv', 'att-center', 'center.txt', undefined, null, { skipR2Fallback: true }),
      ).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // 5. downloadAttachmentToCenter with { handle } streams R2 bytes cleanly; skipR2Fallback fails without HTTP /download
      const write = vi.fn(async () => undefined);
      const close = vi.fn(async () => undefined);
      const createWritable = vi.fn(async () => ({ write, close, abort: vi.fn(async () => undefined) }));
      fetchMock
        .mockResolvedValueOnce(new Response(`${JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: signedUrl })}\n`))
        .mockResolvedValueOnce(new Response('r2-bytes', { status: 200 }));
      await downloadAttachmentToCenter('srv', 'att-handle', 'saved.txt', undefined, {
        handle: { createWritable } as unknown as FileSystemFileHandle,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/r2-relay/downloads/att-handle');
      expect(fetchMock.mock.calls[1]?.[0]).toBe(signedUrl);
      expect(createWritable).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);

      fetchMock.mockReset();
      const skippedWritable = vi.fn();
      await expect(
        downloadAttachmentToCenter('srv', 'att-handle', 'saved.txt', undefined, {
          handle: { createWritable: skippedWritable } as unknown as FileSystemFileHandle,
        }, { skipR2Fallback: true }),
      ).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(skippedWritable).not.toHaveBeenCalled();

      // 6. previewAttachment falls back to R2 when HTTP relay is disabled and fails closed when R2 unavailable
      fetchMock.mockReset();
      capacitorState.browserOpen.mockReset();
      fetchMock.mockResolvedValueOnce(new Response(`${JSON.stringify({ phase: R2_RELAY_PHASE.READY, url: signedUrl })}\n`));
      await previewAttachment('srv', 'att-preview');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/r2-relay/downloads/att-preview');
      expect(capacitorState.browserOpen).toHaveBeenCalledWith({ url: signedUrl });

      fetchMock.mockReset();
      setServerR2RelayEnabled(false);
      await expect(previewAttachment('srv', 'att-preview')).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (prevGlobalCap === undefined) delete (globalThis as { Capacitor?: unknown }).Capacitor;
      else (globalThis as { Capacitor?: unknown }).Capacitor = prevGlobalCap;
      capacitorState.isNative = false;
      capacitorState.platform = 'web';
      capacitorState.pluginsAvailable = false;
      capacitorState.browserOpen.mockReset();
    }
  });

  it('aborts multi-chunk upload and download retries immediately when /me disables HTTP relay mid-transfer', async () => {
    setServerR2RelayEnabled(false);
    setServerHttpFileRelayEnabled(true);

    // 1. Chunked upload > 8 MiB: /me disables HTTP relay while chunk 0 is in flight
    let xhrCalls = 0;
    class Chunk0ThenDisableXhr {
      upload = {};
      status = 200;
      responseText = JSON.stringify({
        ok: true,
        complete: false,
        committedBytes: FILE_TRANSFER_RESUMABLE_UPLOAD.CHUNK_BYTES,
      });
      onload?: () => void;
      open() { xhrCalls += 1; }
      setRequestHeader() {}
      send() {
        setServerHttpFileRelayEnabled(false);
        queueMicrotask(() => this.onload?.());
      }
      abort() {}
    }
    vi.stubGlobal('XMLHttpRequest', Chunk0ThenDisableXhr);
    const bigBytes = new Uint8Array(FILE_TRANSFER_RESUMABLE_UPLOAD.CHUNK_BYTES + 1024);
    const bigFile = new File([bigBytes], 'big.bin');
    await expect(uploadFile('srv', bigFile, undefined, 'mid-transfer-up-1')).rejects.toMatchObject({
      status: 403,
      code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
    });
    expect(xhrCalls).toBe(1);

    // 2. Download resume retry: /me disables HTTP relay during backoff after attempt 1 returns 503
    vi.useFakeTimers();
    try {
      setServerHttpFileRelayEnabled(true);
      fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }));
      const writeSpy = vi.fn(async () => undefined);
      const pending = expect(
        streamAttachmentDownloadToWritable('srv', 'att-mid-dl', { write: writeSpy }),
      ).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });

      await vi.advanceTimersByTimeAsync(100);
      setServerHttpFileRelayEnabled(false);
      await vi.advanceTimersByTimeAsync(FILE_TRANSFER_DOWNLOAD_RESUME.BACKOFF_MS[0] + 100);
      await pending;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
