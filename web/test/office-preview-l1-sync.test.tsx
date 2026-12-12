/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_TASK_MODE_MSG } from '../../shared/global-task-mode.js';

const mockCloudDocSubHandlers = new Map<string, (ev: unknown) => void>();
const mockFetchCloudDocOnlyOfficeConfig = vi.fn();
const mockFetchCloudDocState = vi.fn();
const mockFetchOnlyOfficeConfig = vi.fn();
const mockFetchServerDocState = vi.fn();
const mockRequestOnlyOfficeDocWsTicket = vi.fn();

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
    subscribeCloudDoc: vi.fn((docId: string, _meta: unknown, listener: (ev: unknown) => void) => {
      mockCloudDocSubHandlers.set(docId, listener);
      return () => {
        if (mockCloudDocSubHandlers.get(docId) === listener) {
          mockCloudDocSubHandlers.delete(docId);
        }
      };
    }),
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
  };
});

import OfficePreview, {
  nextEditSyncStateOnEditorChange,
  hasExternalDocRevisionChanged,
} from '../src/components/OfficePreview.js';

describe('OfficePreview L1 real-time hot-sync state machine', () => {
  let capturedEvents: Record<string, (...args: unknown[]) => void> | null = null;
  let destroyEditorMock = vi.fn();

  beforeEach(() => {
    capturedEvents = null;
    destroyEditorMock = vi.fn();
    mockCloudDocSubHandlers.clear();
    mockFetchCloudDocOnlyOfficeConfig.mockReset();
    mockFetchCloudDocState.mockReset();
    mockFetchOnlyOfficeConfig.mockReset();
    mockFetchServerDocState.mockReset();
    mockRequestOnlyOfficeDocWsTicket.mockReset();

    (window as unknown as { DocsAPI?: unknown }).DocsAPI = {
      DocEditor: vi.fn((_holderId: string, config: { events?: Record<string, (...args: unknown[]) => void> }) => {
        capturedEvents = config.events ?? null;
        return { destroyEditor: destroyEditorMock };
      }),
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
  });

  it('pure state transitions keep false -> syncing_to_server for onlyoffice and clean for collabora', () => {
    expect(nextEditSyncStateOnEditorChange('clean', true, 'onlyoffice')).toBe('dirty');
    expect(nextEditSyncStateOnEditorChange('dirty', false, 'onlyoffice')).toBe('syncing_to_server');
    expect(nextEditSyncStateOnEditorChange('unknown', false, 'onlyoffice')).toBe('syncing_to_server');
    expect(nextEditSyncStateOnEditorChange('clean', false, 'onlyoffice')).toBe('clean');
    expect(nextEditSyncStateOnEditorChange('unknown', false, 'collabora')).toBe('clean');
    expect(nextEditSyncStateOnEditorChange('unknown', true, 'collabora')).toBe('dirty');
    expect(hasExternalDocRevisionChanged({ docVersion: 1, saveSeq: 0, contentSha256: 'a' }, { docVersion: 1, saveSeq: 0, contentSha256: 'a' })).toBe(false);
    expect(hasExternalDocRevisionChanged({ docVersion: 1, saveSeq: 0, contentSha256: 'a' }, { docVersion: 2, saveSeq: 0, contentSha256: 'b' })).toBe(true);
  });

  it('edit mode starts unknown before ready, preserves syncing_to_server across same-room echo, and keeps banner without reloading', async () => {
    mockFetchCloudDocOnlyOfficeConfig.mockResolvedValue({
      enabled: true,
      engine: 'onlyoffice',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
      editorSessionKey: 'key-room-1',
      config: {
        documentType: 'word',
        document: { fileType: 'docx', key: 'key-room-1', title: 'Live.docx', url: 'https://app.im.codes/file' },
        editorConfig: { mode: 'edit', callbackUrl: 'https://app.im.codes/cb', lang: 'en', user: { id: 'u1', name: 'Alice' } },
        token: 'tok',
      },
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-v1' });

    const { queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_live" mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document" path="Live.docx" />,
    );

    await waitFor(() => expect(capturedEvents?.onDocumentReady).toBeTypeOf('function'));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_live')).toBe(true));

    // Before onDocumentReady settles, edit mode is 'unknown': an early external update MUST show banner (no reload!)
    const notify = mockCloudDocSubHandlers.get('cdoc_live')!;
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_live',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-v2-early',
      originEditorSessionKey: 'ai-early',
      ts: Date.now(),
    });
    await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeTruthy());
    expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(1);

    fireEvent.click(queryByTestId('office-preview-keep-editing')!);
    await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeNull());

    // Simulate clean reload / ready session -> becomes clean -> types -> false ('syncing_to_server')
    capturedEvents!.onDocumentReady();
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    // User types -> true ('dirty'), then ONLYOFFICE flush debounce triggers false ('syncing_to_server', NOT 'clean'!)
    capturedEvents!.onDocumentStateChange({ data: true });
    capturedEvents!.onDocumentStateChange({ data: false });

    // External AI edit arrives while status=6 is still slow in flight -> MUST preserve editor & show banner!
    const destroyBefore = destroyEditorMock.mock.calls.length;
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_live',
      docVersion: 3,
      saveSeq: 0,
      contentSha256: 'sha-v3-external',
      originEditorSessionKey: 'ai-officecli',
      ts: Date.now(),
    });

    await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeTruthy());
    expect(destroyEditorMock).toHaveBeenCalledTimes(destroyBefore);

    // Keep Editing dismisses banner cleanly without reloading
    fireEvent.click(queryByTestId('office-preview-keep-editing')!);
    await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeNull());
    expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(1);

    // Same-room echo arrives -> advances loadedRevision ONLY; MUST NOT clear syncing_to_server to clean or reload!
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_live',
      docVersion: 3,
      saveSeq: 1,
      contentSha256: 'sha-v3-echo',
      originEditorSessionKey: 'key-room-1',
      ts: Date.now(),
    });
    expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(1);

    // Subsequent external update after same-room echo STILL keeps iframe alive and displays banner!
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_live',
      docVersion: 4,
      saveSeq: 0,
      contentSha256: 'sha-v4-after-echo',
      originEditorSessionKey: 'ai-external',
      ts: Date.now(),
    });
    await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeTruthy());
    expect(destroyEditorMock).toHaveBeenCalledTimes(destroyBefore);
    expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(1);
  });

  it('auto-reloads seamlessly on external update when view mode or unmodified clean edit session', async () => {
    mockFetchCloudDocOnlyOfficeConfig.mockResolvedValue({
      enabled: true,
      engine: 'onlyoffice',
      role: 'viewer',
      allowDownload: true,
      mode: 'view',
      scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
      editorSessionKey: 'key-view-1',
      config: {
        documentType: 'word',
        document: { fileType: 'docx', key: 'key-view-1', title: 'View.docx', url: 'https://app.im.codes/file' },
        editorConfig: { mode: 'view', callbackUrl: 'https://app.im.codes/cb', lang: 'en', user: { id: 'u1', name: 'Alice' } },
        token: 'tok',
      },
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-v1' });

    render(
      <OfficePreview cloudDocId="cdoc_view" mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document" path="View.docx" />,
    );

    await waitFor(() => expect(capturedEvents?.onDocumentReady).toBeTypeOf('function'));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_view')).toBe(true));
    capturedEvents!.onDocumentReady();
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));

    const notify = mockCloudDocSubHandlers.get('cdoc_view')!;
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_view',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-v2',
      originEditorSessionKey: 'ai-external',
      ts: Date.now(),
    });
    await waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(2));
  });

  it('unmodified edit session settles to clean on ONLYOFFICE onDocumentReady and auto-reloads on external update', async () => {
    mockFetchCloudDocOnlyOfficeConfig.mockResolvedValue({
      enabled: true,
      engine: 'onlyoffice',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
      editorSessionKey: 'key-edit-clean',
      config: {
        documentType: 'word',
        document: { fileType: 'docx', key: 'key-edit-clean', title: 'EditClean.docx', url: 'https://app.im.codes/file' },
        editorConfig: { mode: 'edit', callbackUrl: 'https://app.im.codes/cb', lang: 'en', user: { id: 'u1', name: 'Alice' } },
        token: 'tok',
      },
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-c1' });
    render(
      <OfficePreview cloudDocId="cdoc_clean_edit" mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document" path="EditClean.docx" />,
    );
    await waitFor(() => expect(capturedEvents?.onDocumentReady).toBeTypeOf('function'));
    await waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_clean_edit')).toBe(true));
    capturedEvents!.onDocumentReady();
    await waitFor(() => expect(mockFetchCloudDocState).toHaveBeenCalledTimes(2));
    mockCloudDocSubHandlers.get('cdoc_clean_edit')!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_clean_edit',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-c2',
      originEditorSessionKey: 'ai-external',
      ts: Date.now(),
    });
    await waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(2));
  });

  it('Collabora Doc_ModifiedStatus listener remains active after Document_Loaded and unmounts cleanly for 400ms on clean external reload', async () => {
    vi.useFakeTimers();
    mockFetchCloudDocOnlyOfficeConfig.mockResolvedValue({
      enabled: true,
      engine: 'collabora',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      fileType: 'docx',
      documentType: 'word',
      collaboraUrl: 'https://app.im.codes/collabora/cool.html',
      wopiAccessToken: 'wopi-tok-1',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      editorSessionKey: 'cd_cdoc_c',
    });
    mockFetchCloudDocState.mockResolvedValue({ docVersion: 1, saveSeq: 0, contentSha256: 'sha-1' });

    const { queryByTestId } = render(
      <OfficePreview cloudDocId="cdoc_c" mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document" path="Collab.docx" />,
    );

    await vi.waitFor(() => expect(queryByTestId('collabora-wopi-iframe')).toBeTruthy());
    await vi.waitFor(() => expect(mockCloudDocSubHandlers.has('cdoc_c')).toBe(true));

    const iframe = queryByTestId('collabora-wopi-iframe') as HTMLIFrameElement;
    // Simulate Document_Loaded followed by Doc_ModifiedStatus(true) after readyFired
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: iframe.contentWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://app.im.codes',
      source: iframe.contentWindow,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));

    // External update while dirty -> banner appears and iframe stays mounted!
    const notify = mockCloudDocSubHandlers.get('cdoc_c')!;
    notify({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_c',
      docVersion: 2,
      saveSeq: 0,
      contentSha256: 'sha-2',
      originEditorSessionKey: 'ai',
      ts: Date.now(),
    });
    await vi.waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeTruthy());
    expect(queryByTestId('collabora-wopi-iframe')).toBeTruthy();

    // Clicking Reload Latest unmounts Collabora iframe and waits 400ms before re-fetching config!
    fireEvent.click(queryByTestId('office-preview-reload-latest')!);
    expect(queryByTestId('collabora-wopi-iframe')).toBeNull();
    expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(450);
    await vi.waitFor(() => expect(mockFetchCloudDocOnlyOfficeConfig).toHaveBeenCalledTimes(2));
  });

  it('server_file requires BOTH originEditorSessionKey and contentSha256 to match as echo, preserving dirty editor on intervening external write', async () => {
    const wsInstances: Array<{ dispatchMessage: (payload: Record<string, unknown>) => void }> = [];
    class FakeDocWebSocket extends EventTarget {
      readyState = 1;
      close = vi.fn();
      send = vi.fn();
      constructor(_url: string) {
        super();
        wsInstances.push(this);
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      dispatchMessage(payload: Record<string, unknown>) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
      }
    }
    vi.stubGlobal('WebSocket', FakeDocWebSocket as unknown as typeof WebSocket);

    try {
      mockFetchOnlyOfficeConfig.mockResolvedValue({
        enabled: true,
        engine: 'onlyoffice',
        mode: 'edit',
        scriptUrl: 'https://app.im.codes/onlyoffice/web-apps/apps/api/documents/api.js',
        editorSessionKey: 'key-sf-1',
        config: {
          documentType: 'word',
          document: { fileType: 'docx', key: 'key-sf-1', title: 'ServerDoc.docx', url: 'https://app.im.codes/sf' },
          editorConfig: { mode: 'edit', callbackUrl: 'https://app.im.codes/sf-cb', lang: 'en', user: { id: 'u1', name: 'Alice' } },
          token: 'tok-sf',
        },
      });
      mockRequestOnlyOfficeDocWsTicket.mockResolvedValue('opaque-sf-ticket');

      let currentServerSha = 'sha-1';
      mockFetchServerDocState.mockImplementation(async () => ({ contentSha256: currentServerSha }));

      const { queryByTestId } = render(
        <OfficePreview
          serverId="srv-sf"
          path="/work/ServerDoc.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />,
      );

      await waitFor(() => expect(capturedEvents?.onDocumentReady).toBeTypeOf('function'));
      await waitFor(() => expect(wsInstances.length).toBe(1));
      await waitFor(() => expect(mockFetchServerDocState.mock.calls.length).toBeGreaterThanOrEqual(1));
      capturedEvents!.onDocumentReady();
      const callsBeforeReady = mockFetchServerDocState.mock.calls.length;
      await waitFor(() => expect(mockFetchServerDocState.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeReady));

      // 1. Matching same-room echo (originEditorSessionKey AND contentSha256 match) stays silent
      const callsBeforeEcho = mockFetchServerDocState.mock.calls.length;
      currentServerSha = 'sha-A';
      capturedEvents!.onDocumentStateChange(true);
      capturedEvents!.onDocumentStateChange(false);
      wsInstances[0].dispatchMessage({
        type: GLOBAL_TASK_MODE_MSG.SERVER_DOC_UPDATED,
        serverId: 'srv-sf',
        path: '/work/ServerDoc.docx',
        originEditorSessionKey: 'key-sf-1',
        contentSha256: 'sha-A',
        ts: Date.now(),
      });
      await waitFor(() => expect(mockFetchServerDocState.mock.calls.length).toBeGreaterThan(callsBeforeEcho));
      expect(queryByTestId('office-preview-external-update-banner')).toBeNull();
      expect(mockFetchOnlyOfficeConfig).toHaveBeenCalledTimes(1);

      // 2. Race: client dirty, own save echo (sha-A2) arrives, but external write B (sha-B) lands before GET -> MUST NOT swallow sha-B as echo!
      capturedEvents!.onDocumentStateChange(true);
      currentServerSha = 'sha-B';
      wsInstances[0].dispatchMessage({
        type: GLOBAL_TASK_MODE_MSG.SERVER_DOC_UPDATED,
        serverId: 'srv-sf',
        path: '/work/ServerDoc.docx',
        originEditorSessionKey: 'key-sf-1',
        contentSha256: 'sha-A2',
        ts: Date.now(),
      });
      await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeTruthy());
      expect(destroyEditorMock).not.toHaveBeenCalled();
      expect(mockFetchOnlyOfficeConfig).toHaveBeenCalledTimes(1);

      // 3. Keep Editing and receive B's own SERVER_DOC_UPDATED -> still shows banner because sha-B was not silently recorded as baseline
      fireEvent.click(queryByTestId('office-preview-keep-editing')!);
      expect(queryByTestId('office-preview-external-update-banner')).toBeNull();
      wsInstances[0].dispatchMessage({
        type: GLOBAL_TASK_MODE_MSG.SERVER_DOC_UPDATED,
        serverId: 'srv-sf',
        path: '/work/ServerDoc.docx',
        originEditorSessionKey: 'ai-other',
        contentSha256: 'sha-B',
        ts: Date.now(),
      });
      await waitFor(() => expect(queryByTestId('office-preview-external-update-banner')).toBeTruthy());
      expect(destroyEditorMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
