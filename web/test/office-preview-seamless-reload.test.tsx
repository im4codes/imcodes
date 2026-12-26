/**
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_TASK_MODE_MSG } from '../../shared/global-task-mode.js';

const mockCloudDocSubHandlers = new Map<string, (ev: unknown) => void>();
const mockFetchCloudDocOnlyOfficeConfig = vi.fn();
const mockFetchCloudDocState = vi.fn();
const mockFetchOnlyOfficeConfig = vi.fn();
const mockFetchServerDocState = vi.fn();
const mockRequestOnlyOfficeDocWsTicket = vi.fn();
const mockReleaseCloudDocEditorSession = vi.fn(async () => ({ ok: true }));
const mockStoreReleaseSession = vi.fn();
const mockUpdateCloudDocSubscriptionMeta = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('../src/onlyoffice-preload.js', () => ({
  loadOnlyOfficeScript: vi.fn(async () => {}),
}));

vi.mock('../src/global-task-mode-store.js', () => ({
  globalTaskModeStore: {
    allocateCloudDocEditorGeneration: (() => {
      let gen = 10;
      return () => ++gen;
    })(),
    subscribeCloudDoc: vi.fn((docId: string, _meta: unknown, listener: (ev: unknown) => void) => {
      mockCloudDocSubHandlers.set(docId, listener);
      return () => {
        if (mockCloudDocSubHandlers.get(docId) === listener) {
          mockCloudDocSubHandlers.delete(docId);
        }
      };
    }),
    updateCloudDocSubscriptionMeta: (...args: unknown[]) => mockUpdateCloudDocSubscriptionMeta(...args),
    releaseCloudDocEditorSession: (...args: unknown[]) => mockStoreReleaseSession(...args),
  },
}));

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    fetchCloudDocOnlyOfficeConfig: (...args: unknown[]) => mockFetchCloudDocOnlyOfficeConfig(...args),
    fetchCloudDocState: (...args: unknown[]) => mockFetchCloudDocState(...args),
    fetchOnlyOfficeConfig: (...args: unknown[]) => mockFetchOnlyOfficeConfig(...args),
    fetchServerDocState: (...args: unknown[]) => mockFetchServerDocState(...args),
    requestOnlyOfficeDocWsTicket: (...args: unknown[]) => mockRequestOnlyOfficeDocWsTicket(...args),
    releaseCloudDocEditorSession: (...args: unknown[]) => mockReleaseCloudDocEditorSession(...args),
  };
});

import OfficePreview, { COLLABORA_LOAD_TIMEOUT_MS } from '../src/components/OfficePreview.js';

function installResizeObserver(): void {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    disconnect(): void {}
  });
}

function makeCollaboraConfig(version: number, mode: 'view' | 'edit' = 'edit') {
  return {
    enabled: true,
    engine: 'collabora' as const,
    role: mode === 'edit' ? 'editor' as const : 'viewer' as const,
    allowDownload: true,
    mode,
    fileType: 'xlsx',
    documentType: 'cell',
    collaboraUrl: `https://app.im.codes/collabora/cool.html?v=${version}`,
    wopiAccessToken: `wopi-tok-v${version}`,
    wopiAccessTokenTtl: Date.now() + 3600_000,
    editorSessionKey: 'cd_cdoc_seamless',
    editorSessionToken: `sess-tok-v${version}`,
    editorRoomId: 'room-1',
  };
}

describe('OfficePreview double-buffered seamless reload + zoom/viewport preservation', () => {
  beforeEach(() => {
    installResizeObserver();
    mockCloudDocSubHandlers.clear();
    mockFetchCloudDocOnlyOfficeConfig.mockReset();
    mockFetchCloudDocState.mockReset();
    mockFetchOnlyOfficeConfig.mockReset();
    mockFetchServerDocState.mockReset();
    mockRequestOnlyOfficeDocWsTicket.mockReset();
    mockReleaseCloudDocEditorSession.mockReset();
    mockReleaseCloudDocEditorSession.mockResolvedValue({ ok: true });
    mockStoreReleaseSession.mockReset();
    mockUpdateCloudDocSubscriptionMeta.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
  });

  it('preloads Collabora in real-sized hidden staging without unmount flicker, captures & restores zoom+viewport, and swaps atomically', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeCollaboraConfig(1, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(2, 'edit'));
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { getByTestId, queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_seamless" path="Budget.xlsx" initialMode="edit" />,
    );

    const activeIframe1 = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_seamless')).toBe(true));

    const v1Messages: unknown[] = [];
    const v1Win = {
      postMessage: (data: unknown) => {
        v1Messages.push(data);
        if (data && typeof data === 'object' && (data as { type?: string }).type === 'imcodes_capture_viewport') {
          const reqId = (data as { requestId: string }).requestId;
          window.dispatchEvent(new MessageEvent('message', {
            origin: 'https://app.im.codes',
            source: v1Win as unknown as Window,
            data: {
              type: 'imcodes_viewport_snapshot',
              requestId: reqId,
              snapshot: {
                kind: 'collabora',
                scrollTop: 640,
                scrollLeft: 120,
                scrollRatioY: 0.4,
                zoom: 14,
                zoomPercent: 140,
                sheetIndex: 1,
                sheetName: 'Q2',
                cellRef: 'D18',
              },
            },
          }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(activeIframe1, 'contentWindow', { configurable: true, value: v1Win });

    // v1 Document_Loaded + Doc_ModifiedStatus(false) -> clean edit mode ready
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } }),
    }));
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    // AI external edit increments to v2 -> triggers background preload (v1 stays visible, no loading spinner!)
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 2, saveSeq: 0, contentSha256: 'sha-2' });
    mockCloudDocSubHandlers.get('cdoc_seamless')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai-officecli',
      ts: Date.now(),
    });

    const stagingIframe = await waitFor(() => getByTestId('collabora-wopi-iframe-staging') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2));
    // Active v1 iframe is STILL mounted and untouched; staging is real-sized (100%x100%, never display:none!)
    expect(queryByTestId('collabora-wopi-iframe')).toBe(activeIframe1);
    const activeSlotEl = queryByTestId('office-preview-slot-active') as HTMLElement;
    const stagingSlotEl = queryByTestId('office-preview-slot-staging') as HTMLElement;
    expect(activeSlotEl.style.opacity).toBe('1');
    expect(stagingSlotEl.style.opacity).toBe('0');
    expect(stagingSlotEl.style.pointerEvents).toBe('none');
    expect(stagingSlotEl.style.width).toBe('100%');
    expect(stagingSlotEl.style.height).toBe('100%');
    expect(stagingSlotEl.style.display).not.toBe('none');
    expect((queryByTestId('collabora-wopi-form') as HTMLFormElement).action).not.toContain('imcodes_restore_pending=1');
    expect((queryByTestId('collabora-wopi-form-staging') as HTMLFormElement).action).toContain('v=2');
    expect((queryByTestId('collabora-wopi-form-staging') as HTMLFormElement).action).toContain('imcodes_restore_pending=1');
    // Old session v1 must NOT be released before swap!
    expect(mockReleaseCloudDocEditorSession).not.toHaveBeenCalled();

    const v2Messages: unknown[] = [];
    const v2Win = {
      postMessage: (data: unknown) => {
        v2Messages.push(data);
        if (data && typeof data === 'object' && (data as { type?: string }).type === 'imcodes_restore_viewport') {
          const reqId = (data as { requestId: string }).requestId;
          window.dispatchEvent(new MessageEvent('message', {
            origin: 'https://app.im.codes',
            source: v2Win as unknown as Window,
            data: { type: 'imcodes_viewport_restored', requestId: reqId, restored: true },
          }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(stagingIframe, 'contentWindow', { configurable: true, value: v2Win });

    // v2 fires Document_Loaded -> restore message sent BEFORE atomic swap -> then promotes cleanly!
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v2Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));

    await waitFor(() => {
      expect(queryByTestId('office-preview-slot-staging')).toBeNull();
      expect(queryByTestId('collabora-wopi-iframe')).toBe(stagingIframe);
    });

    const restoreMsg = v2Messages.find(
      (m) => m && typeof m === 'object' && (m as { type?: string }).type === 'imcodes_restore_viewport',
    ) as { snapshot: Record<string, unknown> } | undefined;
    expect(restoreMsg?.snapshot).toEqual({
      kind: 'collabora',
      scrollTop: 640,
      scrollLeft: 120,
      scrollRatioY: 0.4,
      zoom: 14,
      zoomPercent: 140,
      sheetIndex: 1,
      sheetName: 'Q2',
      cellRef: 'D18',
    });
    // Promoted v2 iframe kept exact DOM identity and became visible, while old v1 token was cleanly released
    expect((queryByTestId('office-preview-slot-active') as HTMLElement).style.opacity).toBe('1');
    await waitFor(() => {
      expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_seamless', 'sess-tok-v1', false);
    });
  });

  it('drops superseded v2 staging cleanly on rapid v3 update while keeping v1 visible, then swaps straight to v3', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeCollaboraConfig(1, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(2, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(3, 'edit'));
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { getByTestId, queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_seamless" path="Rapid.xlsx" initialMode="edit" />,
    );
    const activeIframe1 = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_seamless')).toBe(true));

    const v1Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(activeIframe1, 'contentWindow', { configurable: true, value: v1Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } }),
    }));
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    // Dispatch v2
    const notify = mockCloudDocSubHandlers.get('cdoc_seamless')!;
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });
    const stagingV2 = await waitFor(() => getByTestId('collabora-wopi-iframe-staging') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2));
    expect((queryByTestId('collabora-wopi-form') as HTMLFormElement).action).not.toContain('imcodes_restore_pending=1');
    expect((queryByTestId('collabora-wopi-form-staging') as HTMLFormElement).action).toContain('v=2');
    expect((queryByTestId('collabora-wopi-form-staging') as HTMLFormElement).action).not.toContain('imcodes_restore_pending=1');

    // Before v2 loads, v3 arrives -> v2 staging discarded & sess-tok-v2 released, active v1 stays mounted
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 3, saveSeq: 0, contentSha256: 'sha-3' });
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 3,
      saveSeq: 0,
      contentSha256: 'sha-3',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });

    await waitFor(() => expect((queryByTestId('collabora-wopi-form-staging') as HTMLFormElement)?.action).toContain('v=3'));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(3));
    const stagingV3 = queryByTestId('collabora-wopi-iframe-staging') as HTMLIFrameElement;
    expect(stagingV3).not.toBe(stagingV2);
    expect(queryByTestId('collabora-wopi-iframe')).toBe(activeIframe1);
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_seamless', 'sess-tok-v2', false);

    // Completing v3 swaps straight from v1 -> v3
    const v3Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(stagingV3, 'contentWindow', { configurable: true, value: v3Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v3Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));

    await waitFor(() => expect(queryByTestId('collabora-wopi-iframe')).toBe(stagingV3));
    expect((queryByTestId('collabora-wopi-form') as HTMLFormElement).action).toContain('v=3');
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_seamless', 'sess-tok-v1', false);
  });

  it('aborts staging promotion and preserves user edits if user becomes dirty mid-preload', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeCollaboraConfig(1, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(2, 'edit'));
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { getByTestId, queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_seamless" path="DirtyRace.xlsx" initialMode="edit" />,
    );
    const activeIframe1 = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_seamless')).toBe(true));

    const v1Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(activeIframe1, 'contentWindow', { configurable: true, value: v1Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } }),
    }));
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    mockCloudDocSubHandlers.get('cdoc_seamless')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });
    const stagingIframe = await waitFor(() => getByTestId('collabora-wopi-iframe-staging') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2));

    // User starts typing BEFORE staging v2 completes -> Doc_ModifiedStatus(true)
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));

    const v2Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(stagingIframe, 'contentWindow', { configurable: true, value: v2Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v2Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));

    // Staging MUST abort promotion, release v2 token, keep user's v1 active, and show external update banner!
    await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeTruthy());
    expect(queryByTestId('collabora-wopi-iframe')).toBe(activeIframe1);
    expect(queryByTestId('collabora-wopi-iframe-staging')).toBeNull();
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_seamless', 'sess-tok-v2', false);
  });

  it('recovers via standard reload if staging Collabora preload fails or times out', async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeCollaboraConfig(1, 'view'))
      .mockResolvedValueOnce(makeCollaboraConfig(2, 'view'))
      .mockResolvedValueOnce(makeCollaboraConfig(3, 'view'));
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { getByTestId, queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_seamless" path="Fallback.docx" initialMode="view" />,
    );
    const activeIframe1 = await vi.waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await vi.waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_seamless')).toBe(true));

    const v1Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(activeIframe1, 'contentWindow', { configurable: true, value: v1Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    await vi.waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    mockCloudDocSubHandlers.get('cdoc_seamless')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });
    await vi.waitFor(() => expect(queryByTestId('collabora-wopi-iframe-staging')).toBeTruthy());

    // Staging times out -> clears staging & triggers clean standard fallback reload (400ms unmount -> v3 config fetch)
    await vi.advanceTimersByTimeAsync(COLLABORA_LOAD_TIMEOUT_MS + 50);
    expect(queryByTestId('collabora-wopi-iframe-staging')).toBeNull();
    await vi.advanceTimersByTimeAsync(450);
    await vi.waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect((queryByTestId('collabora-wopi-form') as HTMLFormElement)?.action).toContain('v=3'));
  });

  it('cancels in-flight staging cleanly on role_downgraded, doc.closed 4003, and unmount with zero session leaks', async () => {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeCollaboraConfig(1, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(2, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(3, 'view'));
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { getByTestId, queryByTestId, unmount } = render(
      <OfficePreview cloudDocId="cdoc_seamless" path="Revoke.docx" initialMode="edit" />,
    );
    const activeIframe1 = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_seamless')).toBe(true));

    const v1Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(activeIframe1, 'contentWindow', { configurable: true, value: v1Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } }),
    }));
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    const notify = mockCloudDocSubHandlers.get('cdoc_seamless')!;
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });
    await waitFor(() => expect(queryByTestId('collabora-wopi-iframe-staging')).toBeTruthy());

    // Role downgrade during staging -> cancels staging, releases v2 & v1 tokens, hard reloads view mode
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED,
      docId: 'cdoc_seamless',
      allowed: true,
      role: 'viewer',
      reason: 'role_downgraded',
    });
    await waitFor(() => expect((queryByTestId('collabora-wopi-form') as HTMLFormElement)?.action).toContain('v=3'));
    expect(queryByTestId('collabora-wopi-iframe-staging')).toBeNull();
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_seamless', 'sess-tok-v2', false);
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_seamless', 'sess-tok-v1', false);

    // 4003 doc.closed -> hard closes view into auth error
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_seamless')).toBe(true));
    mockCloudDocSubHandlers.get('cdoc_seamless')!({
      type: 'doc.closed',
      code: 4003,
      reason: 'Access revoked',
    });
    await waitFor(() => expect(queryByTestId('office-preview-auth-error')).toBeTruthy());
    unmount();
  });

  it('aborts Collabora staging cleanly on mode switch and App_LoadingStatus Failed before recovering', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeCollaboraConfig(1, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(2, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(3, 'view'))
      .mockResolvedValueOnce(makeCollaboraConfig(4, 'view'))
      .mockResolvedValueOnce(makeCollaboraConfig(5, 'view'));
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { getByTestId, queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_mode_abort" path="ModeAbort.docx" initialMode="edit" />,
    );
    const activeIframe1 = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_mode_abort')).toBe(true));

    const v1Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(activeIframe1, 'contentWindow', { configurable: true, value: v1Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } }),
    }));
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    // Trigger v2 staging
    mockCloudDocSubHandlers.get('cdoc_mode_abort')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_mode_abort',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });
    await waitFor(() => expect(queryByTestId('collabora-wopi-iframe-staging')).toBeTruthy());

    // User manually switches to view mode mid-staging -> cancels staging v2, releases tokens, hard switches to view v3!
    fireEvent.click(getByTestId('onlyoffice-mode-view'));
    await waitFor(() => expect((queryByTestId('collabora-wopi-form') as HTMLFormElement)?.action).toContain('v=3'));
    expect(queryByTestId('collabora-wopi-iframe-staging')).toBeNull();
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_mode_abort', 'sess-tok-v2', false);

    // Wait for v3 ready, then trigger v4 staging that emits App_LoadingStatus Failed -> triggers standard fallback reload (v=4)
    const iframe3 = getByTestId('collabora-wopi-iframe') as HTMLIFrameElement;
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(3));
    const v3Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe3, 'contentWindow', { configurable: true, value: v3Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v3Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_mode_abort')).toBe(true));

    vi.useFakeTimers();
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 4, saveSeq: 0, contentSha256: 'sha-4' });
    mockCloudDocSubHandlers.get('cdoc_mode_abort')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_mode_abort',
      docVersion: 4,
      saveSeq: 0,
      contentSha256: 'sha-4',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });
    const staging4 = await vi.waitFor(() => getByTestId('collabora-wopi-iframe-staging') as HTMLIFrameElement);
    await vi.waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(4));
    const v4Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(staging4, 'contentWindow', { configurable: true, value: v4Win });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v4Win,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Failed' } }),
    }));
    await vi.waitFor(() => expect(queryByTestId('collabora-wopi-iframe-staging')).toBeNull());
    await vi.advanceTimersByTimeAsync(450);
    await vi.waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(5));
  });

  it('preloads ONLYOFFICE in background staging with oo_live zoom & cell anchor capture/restore before destroying old editor', async () => {
    const instances: Array<{
      holderId: string;
      events: Record<string, (...args: unknown[]) => void>;
      destroyEditor: ReturnType<typeof vi.fn>;
      docKey: string;
    }> = [];
    (window as unknown as { DocsAPI?: unknown }).DocsAPI = {
      DocEditor: vi.fn((holderId: string, config: { document?: { key?: string }; events?: Record<string, (...args: unknown[]) => void> }) => {
        const entry = {
          holderId,
          events: config.events ?? {},
          destroyEditor: vi.fn(),
          docKey: config.document?.key ?? '',
        };
        instances.push(entry);
        return { destroyEditor: entry.destroyEditor };
      }),
    };

    const makeOoConfig = (v: number) => ({
      enabled: true,
      engine: 'onlyoffice' as const,
      role: 'editor' as const,
      allowDownload: true,
      mode: 'edit' as const,
      scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
      editorSessionKey: `oo-key-v${v}`,
      editorSessionToken: `oo-sess-v${v}`,
      editorRoomId: 'room-oo',
      config: {
        documentType: 'cell',
        document: { fileType: 'xlsx', key: `oo-key-v${v}`, title: 'Model.xlsx', url: 'https://app.im.codes/file' },
        editorConfig: { mode: 'edit', callbackUrl: 'https://app.im.codes/cb', lang: 'en', user: { id: 'u1', name: 'Alice' } },
        token: `tok-v${v}`,
      },
    });

    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeOoConfig(1))
      .mockResolvedValueOnce(makeOoConfig(2));
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_oo_seamless" mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" path="Model.xlsx" initialMode="edit" />,
    );

    await waitFor(() => expect(instances).toHaveLength(1));
    const holder1 = queryByTestId('onlyoffice-editor-holder') as HTMLElement;
    const pluginIframe1 = document.createElement('iframe');
    const v1RestoreMsgs: unknown[] = [];
    const pluginWin1 = {
      postMessage: (msg: Record<string, unknown>) => {
        v1RestoreMsgs.push(msg);
        if (msg.type === 'oo_live_bind') {
          window.dispatchEvent(new MessageEvent('message', {
            origin: window.location.origin,
            source: pluginWin1 as unknown as Window,
            data: { type: 'oo_live_ready', channelToken: msg.channelToken, editorGeneration: msg.editorGeneration, documentKey: 'oo-key-v1' },
          }));
        } else if (msg.type === 'oo_live_capture_viewport') {
          window.dispatchEvent(new MessageEvent('message', {
            origin: window.location.origin,
            source: pluginWin1 as unknown as Window,
            data: {
              type: 'oo_live_viewport_snapshot',
              channelToken: msg.channelToken,
              editorGeneration: msg.editorGeneration,
              requestId: msg.requestId,
              snapshot: { kind: 'onlyoffice', sheetName: 'Revenue', cellRef: 'C12', zoomPercent: 135 },
            },
          }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(pluginIframe1, 'contentWindow', { configurable: true, value: pluginWin1 });
    holder1.appendChild(pluginIframe1);

    // Handshake v1 oo_live + ready
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin1,
      data: { type: 'oo_live_hello', documentKey: 'oo-key-v1' },
    }));
    instances[0]!.events.onDocumentReady?.();
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    // AI edit v2 -> triggers background preload without destroying v1!
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 2, saveSeq: 0, contentSha256: 'sha-2' });
    mockCloudDocSubHandlers.get('cdoc_oo_seamless')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_oo_seamless',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });

    await waitFor(() => expect(instances).toHaveLength(2));
    expect(instances[0]!.destroyEditor).not.toHaveBeenCalled();
    expect(queryByTestId('onlyoffice-editor-holder')).toBe(holder1);
    const holder2 = queryByTestId('onlyoffice-editor-holder-staging') as HTMLElement;
    expect(holder2.id).toBe(instances[1]!.holderId);

    // Mount staging plugin iframe inside holder2 and bind oo_live_2
    const pluginIframe2 = document.createElement('iframe');
    const v2Msgs: unknown[] = [];
    const pluginWin2 = {
      postMessage: (msg: Record<string, unknown>) => {
        v2Msgs.push(msg);
        if (msg.type === 'oo_live_bind') {
          window.dispatchEvent(new MessageEvent('message', {
            origin: window.location.origin,
            source: pluginWin2 as unknown as Window,
            data: { type: 'oo_live_ready', channelToken: msg.channelToken, editorGeneration: msg.editorGeneration, documentKey: 'oo-key-v2' },
          }));
        } else if (msg.type === 'oo_live_restore_viewport') {
          window.dispatchEvent(new MessageEvent('message', {
            origin: window.location.origin,
            source: pluginWin2 as unknown as Window,
            data: { type: 'oo_live_viewport_restored', channelToken: msg.channelToken, editorGeneration: msg.editorGeneration, requestId: msg.requestId, restored: true },
          }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(pluginIframe2, 'contentWindow', { configurable: true, value: pluginWin2 });
    holder2.appendChild(pluginIframe2);

    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin2,
      data: { type: 'oo_live_hello', documentKey: 'oo-key-v2' },
    }));
    instances[1]!.events.onDocumentReady?.();

    // Verify restore was sent to v2 BEFORE swap, then v2 promoted and v1 destroyed!
    await waitFor(() => {
      expect(queryByTestId('onlyoffice-editor-holder')).toBe(holder2);
      expect(queryByTestId('onlyoffice-editor-holder-staging')).toBeNull();
    });
    await waitFor(() => {
      expect(instances[0]!.destroyEditor).toHaveBeenCalledTimes(1);
    }, { timeout: 2000 });
    const restoreCall = v2Msgs.find((m) => (m as { type?: string }).type === 'oo_live_restore_viewport') as { snapshot: Record<string, unknown> } | undefined;
    expect(restoreCall?.snapshot).toEqual({
      kind: 'onlyoffice',
      sheetName: 'Revenue',
      cellRef: 'C12',
      zoomPercent: 135,
    });
  });

  it('deploy/collabora/branding-custom.js enforces strict origin/source, restores zoom strictly before scroll/sheet, clamps overflow, and rejects invalid zoom', async () => {
    const scriptPath = path.resolve(__dirname, '../../deploy/collabora/branding-custom.js');
    const scriptSrc = fs.readFileSync(scriptPath, 'utf8');

    const callTrace: string[] = [];
    const postedReplies: Array<{ data: unknown; origin: string }> = [];
    let currentScrollHeight = 2000;
    let currentClientHeight = 500;
    const scEl = {
      scrollTop: 720,
      scrollLeft: 45,
      get scrollHeight() { return currentScrollHeight; },
      get clientHeight() { return currentClientHeight; },
      scrollWidth: 1200,
      clientWidth: 400,
      scrollTo: vi.fn((opts: { top: number; left: number }) => {
        callTrace.push(`scroll:${opts.top},${opts.left}`);
        scEl.scrollTop = opts.top;
        scEl.scrollLeft = opts.left;
      }),
      dispatchEvent: vi.fn(),
    };

    let currentZoom = 14;
    let currentPart = 1;
    const parentWin = {
      postMessage: (data: unknown, origin: string) => postedReplies.push({ data, origin }),
    };
    const msgListeners: Array<(ev: { origin: string; source: unknown; data: unknown }) => void> = [];
    const fakeApp = {
      map: {
        _docLayer: {
          _docType: 'spreadsheet',
          _selectedPart: 1,
          _partNames: ['Summary', 'Q2'],
        },
        getZoom: () => currentZoom,
        zoomToFactor: (z: number) => z / 10,
        setZoom: (z: number) => {
          callTrace.push(`setZoom:${z}`);
          currentZoom = z;
        },
        setPart: (p: number) => {
          callTrace.push(`setPart:${p}`);
          currentPart = p;
          fakeApp.map._docLayer._selectedPart = p;
        },
        sendUnoCommand: (cmd: string, args: unknown) => {
          callTrace.push(`uno:${cmd}:${JSON.stringify(args)}`);
        },
      },
    };
    const fakeWindow: Record<string, unknown> = {
      parent: parentWin,
      location: { href: 'https://app.im.codes/collabora/cool.html', origin: 'https://app.im.codes' },
      postMessageOriginExt: 'https://app.im.codes',
      addEventListener: (_type: string, fn: (ev: { origin: string; source: unknown; data: unknown }) => void) => {
        msgListeners.push(fn);
      },
      requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
      setTimeout,
    };
    fakeWindow.window = fakeWindow;
    fakeWindow.app = fakeApp;

    const fakeDoc = {
      referrer: 'https://app.im.codes/',
      getElementById: (id: string) => (id === 'document-container' ? scEl : null),
      querySelector: (sel: string) => (sel.includes('addressInput') ? { value: 'D18' } : null),
      querySelectorAll: () => [],
    };

    vm.runInNewContext(scriptSrc, {
      window: fakeWindow,
      document: fakeDoc,
      URL,
      Event: class { constructor(public type: string) {} },
    });

    expect(fakeWindow.autoShowWelcome).toBe(false);
    expect(fakeWindow.enableWelcomeMessage).toBe(false);
    expect(msgListeners).toHaveLength(1);

    // 1. Cross-origin / wrong-source messages MUST be rejected
    msgListeners[0]!({
      origin: 'https://evil.example.com',
      source: parentWin,
      data: { type: 'imcodes_capture_viewport', requestId: 'evil_1' },
    });
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: { other: true },
      data: { type: 'imcodes_capture_viewport', requestId: 'evil_2' },
    });
    expect(postedReplies).toHaveLength(0);

    // 2. Trusted capture returns zoom + scroll + sheet + cell
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_capture_viewport', requestId: 'cap_1' },
    });
    expect(postedReplies).toHaveLength(1);
    const captured = (postedReplies[0]!.data as { snapshot: Record<string, unknown> }).snapshot;
    expect(captured).toEqual({
      kind: 'collabora',
      scrollTop: 720,
      scrollLeft: 45,
      scrollHeight: 2000,
      scrollRatioY: 720 / 1500,
      scrollRatioX: 45 / 800,
      zoom: 14,
      zoomPercent: 140,
      sheetIndex: 1,
      sheetName: 'Q2',
      cellRef: 'D18',
    });

    // 3. Simulate newly loaded iframe with default zoom=10, part=0, scrollTop=0, and shorter document (maxTop=600)
    currentZoom = 10;
    currentPart = 0;
    fakeApp.map._docLayer._selectedPart = 0;
    scEl.scrollTop = 0;
    scEl.scrollLeft = 0;
    currentScrollHeight = 1100; // maxTop = 600 < wanted 720 -> clamps cleanly!
    callTrace.length = 0;

    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_restore_viewport', requestId: 'res_1', snapshot: captured },
    });

    await waitFor(() => expect(postedReplies).toHaveLength(2));
    expect(postedReplies[1]!.data).toEqual({
      type: 'imcodes_viewport_restored',
      requestId: 'res_1',
      restored: true,
    });
    // Strict order invariant: setZoom runs FIRST, followed (on layout frame) by setPart + cell + clamped scroll!
    expect(callTrace[0]).toBe('setZoom:14');
    expect(callTrace.indexOf('setPart:1')).toBeGreaterThan(callTrace.indexOf('setZoom:14'));
    const firstScrollIdx = callTrace.findIndex((c) => c.startsWith('scroll:'));
    expect(firstScrollIdx).toBeGreaterThan(callTrace.indexOf('setPart:1'));
    expect(currentZoom).toBe(14);
    expect(currentPart).toBe(1);
    expect(scEl.scrollTop).toBe(600);
    expect(scEl.scrollLeft).toBe(45);

    // 4. Invalid / out-of-range zoom values MUST be ignored safely while scroll still restores
    callTrace.length = 0;
    scEl.scrollTop = 0;
    for (const badZoom of [NaN, -5, 0, 999]) {
      msgListeners[0]!({
        origin: 'https://app.im.codes',
        source: parentWin,
        data: {
          type: 'imcodes_restore_viewport',
          requestId: `bad_${String(badZoom)}`,
          snapshot: { kind: 'collabora', scrollTop: 200, scrollLeft: 10, zoom: badZoom, zoomPercent: 99999 },
        },
      });
    }
    await waitFor(() => expect(postedReplies).toHaveLength(6));
    expect(callTrace.some((c) => c.startsWith('setZoom:') || c.includes('ScalingFactor'))).toBe(false);
    expect(scEl.scrollTop).toBe(200);

    // 5. Writer (pageIndex + scrollRatioY) & Impress (slideIndex + zoom) capture/restore paths
    fakeApp.map._docLayer = {
      _docType: 'presentation',
      _selectedPart: 3,
    } as unknown as typeof fakeApp.map._docLayer;
    currentZoom = 12;
    scEl.scrollTop = 300;
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_capture_viewport', requestId: 'cap_pres' },
    });
    const presSnap = (postedReplies[6]!.data as { snapshot: Record<string, unknown> }).snapshot;
    expect(presSnap.slideIndex).toBe(3);
    expect(presSnap.zoom).toBe(12);

    currentPart = 0;
    fakeApp.map._docLayer._selectedPart = 0;
    currentZoom = 10;
    callTrace.length = 0;
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_restore_viewport', requestId: 'res_pres', snapshot: presSnap },
    });
    await waitFor(() => expect(postedReplies).toHaveLength(8));
    expect(callTrace[0]).toBe('setZoom:12');
    expect(currentPart).toBe(3);
    expect(scEl.scrollTop).toBe(300);

    // Writer pageIndex + ratio fallback when scrollTop omitted
    (fakeApp.map._docLayer as unknown as { _docType: string; _currentPage: number })._docType = 'text';
    (fakeApp.map._docLayer as unknown as { _docType: string; _currentPage: number })._currentPage = 4;
    currentZoom = 15;
    currentScrollHeight = 1500;
    currentClientHeight = 500;
    scEl.scrollTop = 500;
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_capture_viewport', requestId: 'cap_writer' },
    });
    const writerSnap = (postedReplies[8]!.data as { snapshot: Record<string, unknown> }).snapshot;
    expect(writerSnap.pageIndex).toBe(4);
    expect(writerSnap.scrollRatioY).toBe(0.5);
    expect(writerSnap.zoom).toBe(15);

    // Restore using ratio when document doubled in length and exact scrollTop is omitted
    currentZoom = 10;
    currentScrollHeight = 2500; // maxTop = 2000
    scEl.scrollTop = 0;
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: {
        type: 'imcodes_restore_viewport',
        requestId: 'res_writer_ratio',
        snapshot: { kind: 'collabora', zoom: 15, scrollRatioY: 0.5 },
      },
    });
    await waitFor(() => expect(postedReplies).toHaveLength(10));
    expect(currentZoom).toBe(15);
    expect(scEl.scrollTop).toBe(1000);

    // 6. Writer non-first page anchor (pageIndex=4) restores AFTER zoom stabilization and is NOT clobbered when scrollHeight changes
    let restoredWriterPage = -1;
    (fakeApp.map as unknown as { goToPage?: (p: number) => void }).goToPage = (p: number) => {
      callTrace.push(`goToPage:${p}`);
      restoredWriterPage = p;
      (fakeApp.map._docLayer as unknown as { _currentPage: number })._currentPage = p;
      scEl.scrollTop = 2850; // target page anchor offset inside taller edited document
    };
    (fakeApp.map._docLayer as unknown as { _docType: string; _currentPage: number; _pages?: number })._docType = 'text';
    (fakeApp.map._docLayer as unknown as { _docType: string; _currentPage: number; _pages?: number })._currentPage = 4;
    (fakeApp.map._docLayer as unknown as { _docType: string; _currentPage: number; _pages?: number })._pages = 8;
    currentZoom = 12;
    currentScrollHeight = 2000; // maxTop = 1500
    currentClientHeight = 500;
    scEl.scrollTop = 1000; // scrollRatioY = 1000 / 1500 = 0.6667
    scEl.scrollLeft = 20;
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_capture_viewport', requestId: 'cap_writer_paged' },
    });
    const writerPagedSnap = (postedReplies[10]!.data as { snapshot: Record<string, unknown> }).snapshot;
    expect(writerPagedSnap.pageIndex).toBe(4);
    expect(writerPagedSnap.pageCount).toBe(8);
    expect(writerPagedSnap.scrollHeight).toBe(2000);
    expect(writerPagedSnap.sheetIndex).toBeUndefined();

    // Edited Writer doc grows to 5000px; staging starts at zoom=10, page=0, scrollTop=0
    currentZoom = 10;
    (fakeApp.map._docLayer as unknown as { _currentPage: number })._currentPage = 0;
    currentScrollHeight = 5000;
    scEl.scrollTop = 0;
    scEl.scrollLeft = 0;
    callTrace.length = 0;
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_restore_viewport', requestId: 'res_writer_paged', snapshot: writerPagedSnap },
    });
    await waitFor(() => expect(postedReplies).toHaveLength(12));
    expect(callTrace[0]).toBe('setZoom:12');
    expect(callTrace.indexOf('goToPage:4')).toBeGreaterThan(callTrace.indexOf('setZoom:12'));
    expect(restoredWriterPage).toBe(4);
    // goToPage positioned scrollTop to page 4 (2850); scrollHeight changed so stale 1000 MUST NOT overwrite it!
    expect(scEl.scrollTop).toBe(2850);
    expect(scEl.scrollLeft).toBe(20);

    // 7. When goToPage is absent, fallback to .uno:GotoPage (1-based Page: 5) and scale scrollRatioY on height change
    delete (fakeApp.map as unknown as { goToPage?: (p: number) => void }).goToPage;
    currentZoom = 10;
    currentScrollHeight = 5000; // maxTop = 4500; captured ratio = 1000 / 1500 -> ~3000
    scEl.scrollTop = 0;
    callTrace.length = 0;
    msgListeners[0]!({
      origin: 'https://app.im.codes',
      source: parentWin,
      data: { type: 'imcodes_restore_viewport', requestId: 'res_writer_uno', snapshot: writerPagedSnap },
    });
    await waitFor(() => expect(postedReplies).toHaveLength(13));
    expect(callTrace[0]).toBe('setZoom:12');
    const gotoIdx = callTrace.findIndex((c) => c.startsWith('uno:.uno:GotoPage:'));
    expect(gotoIdx).toBeGreaterThan(callTrace.indexOf('setZoom:12'));
    expect(callTrace[gotoIdx]).toContain('"value":5');
    expect(scEl.scrollTop).toBe(3000);
  });

  it('preserves dirty edits created during background preload on staging failure, staging timeout, and non-embedded fallback config', async () => {
    vi.useFakeTimers();
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});

    // Case A: staging failure + staging timeout while dirty
    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce(makeCollaboraConfig(1, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(2, 'edit'))
      .mockResolvedValueOnce(makeCollaboraConfig(3, 'edit'))
      .mockResolvedValueOnce({
        enabled: false,
        engine: 'collabora',
        mode: 'edit',
        allowDownload: true,
        canManageShare: false,
        fileUrl: 'https://files.example.com/Budget.xlsx',
      });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { getByTestId, queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_seamless" path="Budget.xlsx" initialMode="edit" />,
    );

    const activeIframe = await vi.waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await vi.waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_seamless')).toBe(true));

    const v1Win = {
      postMessage: (data: unknown) => {
        if (data && typeof data === 'object' && (data as { type?: string }).type === 'imcodes_capture_viewport') {
          window.dispatchEvent(new MessageEvent('message', {
            origin: 'https://app.im.codes',
            source: v1Win as unknown as Window,
            data: {
              type: 'imcodes_viewport_snapshot',
              requestId: (data as { requestId: string }).requestId,
              snapshot: { kind: 'collabora', scrollTop: 100, scrollLeft: 0 },
            },
          }));
        }
      },
    } as unknown as Window;
    Object.defineProperty(activeIframe, 'contentWindow', { configurable: true, value: v1Win });

    // Ready + clean
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: { MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } },
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: { MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } },
    }));
    await vi.waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    // Start v2 staging while clean
    mockFetchCloudDocState.mockResolvedValueOnce({ docVersion: 2, saveSeq: 0, contentSha256: 'sha-2' });
    mockCloudDocSubHandlers.get('cdoc_seamless')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai-agent',
    });

    const staging2 = await vi.waitFor(() => {
      const el = queryByTestId('collabora-wopi-iframe-staging') as HTMLIFrameElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    const v2Win = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(staging2, 'contentWindow', { configurable: true, value: v2Win });

    // User makes edits -> becomes dirty BEFORE staging2 fails!
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: { MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } },
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v2Win,
      data: { MessageId: 'App_LoadingStatus', Values: { Status: 'Failed' } },
    }));

    await vi.waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).not.toBeNull());
    // Active v1 editor MUST stay mounted untouched and NOT reload!
    expect(getByTestId('collabora-wopi-iframe')).toBe(activeIframe);
    expect(queryByTestId('collabora-wopi-iframe-staging')).toBeNull();
    expect(submitSpy).toHaveBeenCalledTimes(2); // v1 + aborted v2 only, no hard reload v1!

    // Dismiss banner & clean state -> test staging timeout while dirty
    fireEvent.click(getByTestId('office-preview-keep-editing'));
    expect(queryByTestId('office-preview-external-update-banner')).toBeNull();
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: { MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } },
    }));

    mockFetchCloudDocState.mockResolvedValueOnce({ docVersion: 3, saveSeq: 0, contentSha256: 'sha-3' });
    mockCloudDocSubHandlers.get('cdoc_seamless')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 3,
      saveSeq: 0,
      contentSha256: 'sha-3',
      originEditorSessionKey: 'ai-agent',
    });
    await vi.waitFor(() => expect(queryByTestId('collabora-wopi-iframe-staging')).not.toBeNull());

    // User becomes dirty again, then staging times out
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: { MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } },
    }));
    await vi.advanceTimersByTimeAsync(COLLABORA_LOAD_TIMEOUT_MS + 50);

    expect(queryByTestId('office-preview-external-update-banner')).not.toBeNull();
    expect(getByTestId('collabora-wopi-iframe')).toBe(activeIframe);
    expect(queryByTestId('collabora-wopi-iframe-staging')).toBeNull();

    // Case B: !usesEmbedded response while dirty (captured/fetched while dirty) also preserves active editor
    fireEvent.click(getByTestId('office-preview-keep-editing'));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: { MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } },
    }));
    let resolveDelayedCapture: (() => void) | null = null;
    v1Win.postMessage = (data: unknown) => {
      if (data && typeof data === 'object' && (data as { type?: string }).type === 'imcodes_capture_viewport') {
        resolveDelayedCapture = () => {
          window.dispatchEvent(new MessageEvent('message', {
            origin: 'https://app.im.codes',
            source: v1Win,
            data: {
              type: 'imcodes_viewport_snapshot',
              requestId: (data as { requestId: string }).requestId,
              snapshot: { kind: 'collabora', scrollTop: 100, scrollLeft: 0 },
            },
          }));
        };
      }
    };
    mockFetchCloudDocState.mockResolvedValueOnce({ docVersion: 4, saveSeq: 0, contentSha256: 'sha-4' });
    mockCloudDocSubHandlers.get('cdoc_seamless')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_seamless',
      docVersion: 4,
      saveSeq: 0,
      contentSha256: 'sha-4',
      originEditorSessionKey: 'ai-agent',
    });
    await vi.waitFor(() => expect(resolveDelayedCapture).not.toBeNull());
    // User turns dirty while capture/fetch finishes -> even non-embedded config MUST NOT wipe active editor
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: v1Win,
      data: { MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } },
    }));
    resolveDelayedCapture!();
    await vi.waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).not.toBeNull());
    expect(getByTestId('collabora-wopi-iframe')).toBe(activeIframe);
  });

  it('immediately tears down old edit editor BEFORE staging ready when background config refresh returns downgraded view mode', async () => {
    const destroyMocks: Array<ReturnType<typeof vi.fn>> = [];
    const docReadyHandlers: Array<() => void> = [];
    (window as unknown as { DocsAPI?: unknown }).DocsAPI = {
      DocEditor: vi.fn((_holderId: string, cfg: { events?: { onDocumentReady?: () => void } }) => {
        const destroy = vi.fn();
        destroyMocks.push(destroy);
        if (cfg.events?.onDocumentReady) docReadyHandlers.push(cfg.events.onDocumentReady);
        return { destroyEditor: destroy };
      }),
    };

    mockFetchCloudDocOnlyOfficeConfig
      .mockResolvedValueOnce({
        enabled: true,
        engine: 'onlyoffice',
        role: 'editor',
        mode: 'edit',
        allowDownload: true,
        canManageShare: false,
        scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
        documentServerUrl: 'https://oo.example.com',
        editorSessionKey: 'k-edit',
        editorSessionToken: 'tok-edit-1',
        config: { documentType: 'cell', document: { key: 'k-1', url: 'https://f/1', title: 'B.xlsx', fileType: 'xlsx' }, editorConfig: { mode: 'edit', lang: 'en', user: { id: 'u1', name: 'Alice' } }, token: 'jwt-1' },
      })
      .mockResolvedValueOnce({
        enabled: true,
        engine: 'onlyoffice',
        mode: 'view',
        role: 'viewer',
        allowDownload: true,
        canManageShare: false,
        scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
        documentServerUrl: 'https://oo.example.com',
        editorSessionKey: 'k-view-2',
        config: { documentType: 'cell', document: { key: 'k-2', url: 'https://f/2', title: 'B.xlsx', fileType: 'xlsx' }, editorConfig: { mode: 'view', lang: 'en', user: { id: 'u1', name: 'Alice' } }, token: 'jwt-2' },
      })
      .mockResolvedValueOnce({
        enabled: true,
        engine: 'onlyoffice',
        mode: 'view',
        role: 'viewer',
        allowDownload: true,
        canManageShare: false,
        scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
        documentServerUrl: 'https://oo.example.com',
        editorSessionKey: 'k-view-2',
        config: { documentType: 'cell', document: { key: 'k-2', url: 'https://f/2', title: 'B.xlsx', fileType: 'xlsx' }, editorConfig: { mode: 'view', lang: 'en', user: { id: 'u1', name: 'Alice' } }, token: 'jwt-2' },
      });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_downgrade" mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" path="B.xlsx" initialMode="edit" />,
    );

    await waitFor(() => expect(docReadyHandlers).toHaveLength(1));
    docReadyHandlers[0]!();
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_downgrade')).toBe(true));

    // Trigger external update -> config responds with mode='view'
    mockFetchCloudDocState.mockResolvedValueOnce({ docVersion: 2, saveSeq: 0, contentSha256: 'sha-2' });
    mockCloudDocSubHandlers.get('cdoc_downgrade')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_downgrade',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
    });

    // BEFORE any staging onDocumentReady fires, old edit instance MUST already be torn down and its edit session released!
    await waitFor(() => expect(destroyMocks[0]).toHaveBeenCalledTimes(1));
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_downgrade', 'tok-edit-1', false);
    expect(document.querySelector('[id$="-staging"]')).toBeNull();
    expect(queryByTestId('office-preview-external-update-banner')).toBeNull();
    // Should reload cleanly in view mode
    await waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenLastCalledWith('cdoc_downgrade', expect.objectContaining({ mode: 'view' })));
  });

  it('prevents out-of-order late config responses from clobbering newer editor session tokens and releases each token once', async () => {
    const createDeferred = <T,>() => {
      let resolve!: (val: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const deferredA = createDeferred<ReturnType<typeof makeCollaboraConfig>>();
    const deferredB = createDeferred<ReturnType<typeof makeCollaboraConfig>>();

    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });
    mockFetchCloudDocOnlyOfficeConfig.mockImplementation((docId: string) => {
      if (docId === 'doc_a') return deferredA.promise;
      return deferredB.promise;
    });

    const view = render(
      <OfficePreview cloudDocId="doc_a" path="A.xlsx" initialMode="edit" />,
    );
    await waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledWith('doc_a', expect.anything()));

    // Switch to doc_b while doc_a config fetch is still pending
    view.rerender(<OfficePreview cloudDocId="doc_b" path="B.xlsx" initialMode="edit" />);
    await waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledWith('doc_b', expect.anything()));

    // B resolves FIRST
    deferredB.resolve({ ...makeCollaboraConfig(1, 'edit'), editorSessionKey: 'cd_b', editorSessionToken: 'tok-b' });
    await waitFor(() => expect(view.getByTestId('collabora-wopi-iframe')).not.toBeNull());
    expect(mockReleaseCloudDocEditorSession).not.toHaveBeenCalled();

    // Cancelled A resolves SECOND out-of-order -> must release tok-a once and NOT overwrite tok-b!
    deferredA.resolve({ ...makeCollaboraConfig(1, 'edit'), editorSessionKey: 'cd_a', editorSessionToken: 'tok-a' });
    await waitFor(() => expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledTimes(1));
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledWith('doc_a', 'tok-a', false);

    // Unmount B -> must still hold and release tok-b cleanly ONCE!
    view.unmount();
    expect(mockReleaseCloudDocEditorSession).toHaveBeenCalledTimes(2);
    expect(mockReleaseCloudDocEditorSession).toHaveBeenNthCalledWith(2, 'doc_b', 'tok-b', false);
  });

  it('gives imcodes_restore_viewport strict precedence over mobile Writer initial fit-width zoom even when restore message arrives after docloaded + 80ms timer', () => {
    const brandingPath = path.resolve(__dirname, '../../deploy/collabora/branding-custom.js');
    const brandingSource = fs.readFileSync(brandingPath, 'utf8');

    const runDelayedRestoreScenario = (searchQuery: string) => {
      const messageListeners: Array<(ev: unknown) => void> = [];
      const scheduledTimers = new Map<number, () => void>();
      let nextTimerId = 1;
      let currentZoom = 6;
      const applyZoomCalls: number[] = [];
      const setZoomCalls: number[] = [];
      const parentPosted: unknown[] = [];

      const docContainer = {
        scrollTop: 0,
        scrollLeft: 0,
        scrollHeight: 2400,
        clientHeight: 800,
        scrollWidth: 420,
        clientWidth: 390,
        scrollTo({ top, left }: { top?: number; left?: number }) {
          if (typeof top === 'number') this.scrollTop = top;
          if (typeof left === 'number') this.scrollLeft = left;
        },
        dispatchEvent: () => true,
      };

      const parentWin = {
        postMessage: (data: unknown) => parentPosted.push(data),
      };

      const sandbox: Record<string, unknown> = {
        URL,
        URLSearchParams,
        Event,
        setTimeout: (fn: () => void) => {
          const id = nextTimerId++;
          scheduledTimers.set(id, fn);
          return id;
        },
        clearTimeout: (id: number) => {
          scheduledTimers.delete(id);
        },
        setInterval: () => 1,
        clearInterval: () => {},
        document: {
          referrer: 'https://app.im.codes/',
          getElementById: (id: string) => (id === 'document-container' ? docContainer : null),
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener: (type: string, fn: (ev: unknown) => void) => {
            if (type === 'touchstart') {
              const w = winObj as { _docTouchStart?: Array<(e: unknown) => void> };
              w._docTouchStart ??= [];
              w._docTouchStart.push(fn);
            }
          },
          documentElement: { classList: { add: () => {}, remove: () => {} } },
        },
        window: null as unknown,
      };
      const winObj: Record<string, unknown> = {
        location: {
          href: `https://app.im.codes/collabora/browser/abc/cool.html${searchQuery}`,
          origin: 'https://app.im.codes',
          search: searchQuery,
        },
        parent: parentWin,
        innerWidth: 390,
        screen: { width: 390 },
        L: { Browser: { mobile: true } },
        mode: {
          isSmallScreenDevice: () => true,
          isTablet: () => false,
          getDeviceFormFactor: () => 'mobile',
        },
        prefs: { _localStorageCache: {} },
        requestAnimationFrame: (cb: () => void) => cb(),
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          if (type === 'message') messageListeners.push(fn);
        },
        app: {
          dpiScale: 1,
          file: { permission: 'readonly' },
          isReadOnly: () => true,
          events: {
            _handlers: [] as Array<(e: unknown) => void>,
            on(_name: string, fn: (e: unknown) => void) {
              this._handlers.push(fn);
            },
          },
          activeDocument: {
            getScaleZoom: (ratio: number) => currentZoom + Math.log(ratio) / Math.log(1.2),
            activeLayout: {
              type: 'ViewLayoutWriter',
              theUserChoseTheView: false,
              getDocumentAnchorSection: () => ({ size: [390, 800] }),
              getPagesWidth: () => 470,
              applyZoom: (z: number) => {
                applyZoomCalls.push(z);
                currentZoom = z;
              },
            },
          },
          map: {
            _docLoaded: true,
            _permission: 'readonly',
            _resizeHandlers: [] as Array<() => void>,
            isReadOnlyMode: () => true,
            getMinZoom: () => 1,
            getMaxZoom: () => 18,
            getDocType: () => 'text',
            getZoom: () => currentZoom,
            setZoom: (z: number) => {
              setZoomCalls.push(z);
              currentZoom = z;
            },
            on(name: string, fn: () => void) {
              if (name === 'resize') this._resizeHandlers.push(fn);
            },
            _docLayer: {
              _docType: 'text',
              _currentPage: 0,
              _pages: 3,
              _fitWidthZoom: () => {
                setZoomCalls.push(4);
                currentZoom = 4;
              },
            },
            wopi: { UserCanWrite: false, _appLoaded: true },
          },
        },
      };
      sandbox.window = winObj;

      vm.runInNewContext(brandingSource, sandbox);

      // Flush ALL docloaded/80ms timers BEFORE imcodes_restore_viewport arrives (simulating >80ms parent delay)
      for (const fn of [...scheduledTimers.values()]) {
        fn();
      }
      scheduledTimers.clear();
      const applyZoomBeforeRestore = [...applyZoomCalls];

    // Delayed imcodes_restore_viewport arrives later with user's zoomed reading position
      for (const listener of messageListeners) {
        listener({
          source: parentWin,
          origin: 'https://app.im.codes',
          data: {
            type: 'imcodes_restore_viewport',
            requestId: 'req_writer_1',
            snapshot: {
              kind: 'collabora',
              zoom: 11,
              scrollTop: 920,
              scrollLeft: 45,
            },
          },
        });
      }

      // Even if resize, updatepermission, or Collabora _fitWidthZoom fires after restore, restored zoom must remain intact
      for (const fn of (winObj.app as { events?: { _handlers?: Array<(e: unknown) => void> } })?.events?._handlers ?? []) {
        fn({ detail: { perm: 'readonly' } });
      }
      for (const fn of (winObj.app as { map?: { _resizeHandlers?: Array<() => void> } })?.map?._resizeHandlers ?? []) {
        fn();
      }
      ((winObj.app as { map: { _docLayer: { _fitWidthZoom: () => void } } }).map._docLayer._fitWidthZoom)();
      for (const fn of [...scheduledTimers.values()]) {
        fn();
      }
      scheduledTimers.clear();

      return {
        applyZoomBeforeRestore,
        applyZoomCalls,
        setZoomCalls,
        currentZoom,
        scrollTop: docContainer.scrollTop,
        scrollLeft: docContainer.scrollLeft,
        parentPosted,
        triggerPinchZoom: (zoomVal: number, sl: number) => {
          currentZoom = zoomVal;
          docContainer.scrollLeft = sl;
          const docListeners = (winObj as { _docTouchStart?: Array<(e: unknown) => void> })._docTouchStart ?? [];
          for (const fn of docListeners) {
            fn({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 220, clientY: 220 }] });
          }
          for (const fn of (winObj.app as { map?: { _resizeHandlers?: Array<() => void> } })?.map?._resizeHandlers ?? []) {
            fn();
          }
          ((winObj.app as { map: { _docLayer: { _fitWidthZoom: () => void } } }).map._docLayer._fitWidthZoom)();
          for (const fn of [...scheduledTimers.values()]) {
            fn();
          }
          scheduledTimers.clear();
          return { zoom: currentZoom, scrollLeft: docContainer.scrollLeft };
        },
      };
    };

    // With imcodes_restore_pending=1 (staging with snapshot): fit-width NEVER runs and restored scrollLeft clamps to maxLeft=30 (no auto-centering to 15)
    const pendingRes = runDelayedRestoreScenario('?WOPISrc=test&permission=readonly&imcodes_mobile=1&imcodes_restore_pending=1');
    expect(pendingRes.applyZoomBeforeRestore).toEqual([]);
    expect(pendingRes.applyZoomCalls).toEqual([]);
    expect(pendingRes.setZoomCalls).toEqual([11]);
    expect(pendingRes.currentZoom).toBe(11);
    expect(pendingRes.scrollTop).toBe(920);
    expect(pendingRes.scrollLeft).toBe(30);
    expect(pendingRes.parentPosted).toContainEqual({
      type: 'imcodes_viewport_restored',
      requestId: 'req_writer_1',
      restored: true,
    });

    // Without imcodes_restore_pending (normal initial mobile open): fit-width runs cleanly, and after late restore _fitWidthZoom cannot override zoom=11 or scrollLeft=30 (clamped)
    const initialRes = runDelayedRestoreScenario('?WOPISrc=test&permission=readonly&imcodes_mobile=1');
    expect(initialRes.applyZoomBeforeRestore).toHaveLength(1);
    expect(initialRes.applyZoomBeforeRestore[0]).toBeLessThan(6);
    expect(initialRes.currentZoom).toBe(11);
    expect(initialRes.setZoomCalls).toEqual([11]);
    expect(initialRes.scrollLeft).toBe(30);

    // After pinch-zoom + user pan, resize & scheduled timers preserve user zoom and scrollLeft without recentering
    const afterPinch = initialRes.triggerPinchZoom(13, 88);
    expect(afterPinch.zoom).toBe(13);
    expect(afterPinch.scrollLeft).toBe(88);
  });
});
