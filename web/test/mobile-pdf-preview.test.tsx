/**
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudDocItem } from '@shared/cloud-docs.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrParams?: string | Record<string, unknown>) => {
      if (typeof fallbackOrParams === 'string') return fallbackOrParams;
      if (fallbackOrParams && typeof fallbackOrParams.count === 'number') return `${fallbackOrParams.count} pages`;
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

const pdfLocalPreviewSpy = vi.fn();
vi.mock('../src/components/PdfLocalPreview.js', () => ({
  getPdfWorkerSrc: vi.fn(async () => 'blob:mock-pdf-worker'),
  PdfLocalPreview: (props: { data: ArrayBuffer; onLoaded?: (info: { pageCount: number }) => void }) => {
    pdfLocalPreviewSpy(props);
    // Notify loaded synchronously via queueMicrotask so host records recent opens cleanly
    queueMicrotask(() => props.onLoaded?.({ pageCount: 54 }));
    return (
      <div data-testid="pdf-local-preview" data-byte-length={String(props.data.byteLength)}>
        <div data-testid="pdf-local-preview-page-pill">1 / 54</div>
      </div>
    );
  },
}));

const mintCloudDocDownloadUrlMock = vi.fn();
const fetchCloudDocOnlyOfficeConfigMock = vi.fn();
const fetchOnlyOfficeConfigMock = vi.fn();
const listCloudDocsApiMock = vi.fn();
const listRecentDocumentsApiMock = vi.fn();
const recordRecentDocumentApiMock = vi.fn();
const updateCloudDocApiMock = vi.fn();
const downloadCloudDocApiMock = vi.fn();

const { MockApiError } = vi.hoisted(() => ({
  MockApiError: class MockApiError extends Error {
    status: number;
    code: string | null;
    errorCode: string | null;
    body: string;
    constructor(status: number, body?: string | { error?: string }) {
      const raw = typeof body === 'string' ? body : JSON.stringify(body ?? {});
      let parsedError: string | null = null;
      try {
        const parsed = JSON.parse(raw) as { error?: unknown };
        if (typeof parsed?.error === 'string') parsedError = parsed.error;
      } catch {
        parsedError = raw || null;
      }
      super(parsedError ? `API ${status}: ${parsedError}` : `API ${status}`);
      this.status = status;
      this.body = raw;
      this.code = parsedError;
      this.errorCode = parsedError;
    }
  },
}));

vi.mock('../src/api.js', () => ({
  ApiError: MockApiError,
  buildOnlyOfficeDocWsUrl: vi.fn(() => 'wss://im.example.com/ws'),
  downloadCloudDocApi: (...args: unknown[]) => downloadCloudDocApiMock(...args),
  fetchCloudDocOnlyOfficeConfig: (...args: unknown[]) => fetchCloudDocOnlyOfficeConfigMock(...args),
  releaseCloudDocEditorSession: vi.fn(),
  fetchCloudDocState: vi.fn(async () => ({})),
  fetchOnlyOfficeConfig: (...args: unknown[]) => fetchOnlyOfficeConfigMock(...args),
  fetchServerDocState: vi.fn(async () => ({})),
  mintCloudDocDownloadUrl: (...args: unknown[]) => mintCloudDocDownloadUrlMock(...args),
  requestOnlyOfficeDocWsTicket: vi.fn(async () => ({ ticket: 't' })),
  listCloudDocsApi: (...args: unknown[]) => listCloudDocsApiMock(...args),
  listCloudDocTeamsApi: vi.fn(async () => ({ teams: [] })),
  listCloudDocSharesApi: vi.fn(async () => []),
  upsertCloudDocShareApi: vi.fn(),
  revokeCloudDocShareApi: vi.fn(),
  createCloudDocFolderApi: vi.fn(),
  updateCloudDocFolderApi: vi.fn(),
  deleteCloudDocFolderApi: vi.fn(),
  createBlankCloudDocApi: vi.fn(),
  uploadCloudDocApi: vi.fn(),
  updateCloudDocApi: (...args: unknown[]) => updateCloudDocApiMock(...args),
  deleteCloudDocApi: vi.fn(),
  generateCloudDocSummaryApi: vi.fn(),
  generateCloudDocFolderSummariesApi: vi.fn(),
  getCloudDocDownloadUrl: (docId: string) => `/api/cloud-docs/docs/${encodeURIComponent(docId)}/download`,
  listRecentDocumentsApi: (...args: unknown[]) => listRecentDocumentsApiMock(...args),
  recordRecentDocumentApi: (...args: unknown[]) => recordRecentDocumentApiMock(...args),
  deleteRecentDocumentApi: vi.fn(),
}));

vi.mock('../src/api/multi-account.js', () => ({
  fetchAuthAccounts: vi.fn(async () => ({ accounts: [], primary: null })),
  mergeCompanionCloudDocOwners: vi.fn(),
}));

vi.mock('../src/onlyoffice-preload.js', () => ({
  loadOnlyOfficeScript: vi.fn(async () => {}),
  prewarmOnlyOfficeComponents: vi.fn(async () => {}),
}));

vi.mock('../src/components/CloudDocsMainChatFloat.js', () => ({
  CloudDocsMainChatFloat: (props: { activePreviewQuote?: unknown }) => (
    <div
      class="cloud-docs-fab"
      data-testid="cloud-docs-fab-probe"
      data-has-quote={props.activePreviewQuote ? 'true' : 'false'}
    />
  ),
}));

import OfficePreview, {
  type OfficePreviewControlsHandle,
  type OfficePreviewEmbeddedControlsState,
} from '../src/components/OfficePreview.js';
import { CloudDocsPanel } from '../src/components/CloudDocsPanel.js';
import { FloatingPanel } from '../src/components/FloatingPanel.js';
import { FileBrowserMobileOfficeControls } from '../src/components/FileBrowserMobileOfficeControls.js';

function setMobileLandscapeViewport(isMobile = true) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: isMobile ? 844 : 1440 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: isMobile ? 390 : 900 });
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: isMobile
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'
      : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: isMobile ? 'iPhone' : 'MacIntel' });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: isMobile ? 5 : 0 });
  window.matchMedia = vi.fn((query: string) => ({
    matches: isMobile ? query.includes('pointer: coarse') : query.includes('pointer: fine'),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
}

function makePdfDoc(id: string, name: string, overrides?: Partial<CloudDocItem>): CloudDocItem {
  return {
    id,
    folderId: null,
    name,
    mimeType: 'application/pdf',
    sizeBytes: 4096,
    docVersion: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    accessRole: 'editor',
    isOwner: true,
    allowDownload: true,
    ...overrides,
  } as CloudDocItem;
}

describe('Mobile PDF native preview & clean full-screen chrome', () => {
  const docEditorSpy = vi.fn(() => ({ destroyEditor: vi.fn() }));

  beforeEach(() => {
    vi.clearAllMocks();
    setMobileLandscapeViewport(true);
    (window as unknown as { DocsAPI?: unknown }).DocsAPI = { DocEditor: docEditorSpy };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([37, 80, 68, 70, 45]).buffer,
    })));
    mintCloudDocDownloadUrlMock.mockResolvedValue('https://im.example.com/api/cloud-docs/pdf-1/download?ticket=ok');
    fetchCloudDocOnlyOfficeConfigMock.mockResolvedValue({
      enabled: true,
      role: 'viewer',
      allowDownload: false,
      canManageShare: false,
      isOwner: false,
      mode: 'view',
      engine: 'onlyoffice',
      scriptUrl: 'https://im.example.com/onlyoffice/api.js',
      fileUrl: 'https://im.example.com/api/onlyoffice/file/tok',
      config: {
        type: 'embedded',
        documentType: 'pdf',
        document: { fileType: 'pdf', key: 'k_pdf', title: 'Report.pdf', url: 'https://im.example.com/api/onlyoffice/file/tok' },
        editorConfig: { mode: 'view', callbackUrl: '', lang: 'en', user: { id: 'u1', name: 'A' } },
        token: 'jwt_emb',
      },
    });
    fetchOnlyOfficeConfigMock.mockResolvedValue({
      enabled: true,
      role: 'viewer',
      allowDownload: true,
      canManageShare: false,
      isOwner: false,
      mode: 'view',
      engine: 'onlyoffice',
      fileUrl: 'https://im.example.com/api/onlyoffice/file/srv-pdf',
      scriptUrl: 'https://im.example.com/onlyoffice/api.js',
      config: {
        type: 'embedded',
        documentType: 'pdf',
        document: { fileType: 'pdf', key: 'k_srv_pdf', title: 'Srv.pdf', url: 'https://im.example.com/api/onlyoffice/file/srv-pdf' },
        editorConfig: { mode: 'view', callbackUrl: '', lang: 'en', user: { id: 'u1', name: 'A' } },
        token: 'jwt_srv',
      },
    });
    listCloudDocsApiMock.mockResolvedValue({
      folders: [],
      docs: [makePdfDoc('pdf-1', 'Annual_Report.pdf')],
      sharedFolders: [],
      sharedDocs: [],
    });
    listRecentDocumentsApiMock.mockResolvedValue({ items: [] });
    recordRecentDocumentApiMock.mockResolvedValue({ ok: true });
    updateCloudDocApiMock.mockImplementation(async (id: string, body: { name: string }) => ({
      doc: makePdfDoc(id, body.name),
    }));
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
    vi.unstubAllGlobals();
  });

  it('opens mobile Cloud Doc PDFs directly in NativePdfPreviewHost without ONLYOFFICE config, fallback bar, or iframe', async () => {
    const controlsRef: { current: OfficePreviewControlsHandle | null } = { current: null };
    const controlsStates: Array<OfficePreviewEmbeddedControlsState | null> = [];
    const nativeOpenedSpy = vi.fn();

    const view = render(
      <OfficePreview
        cloudDocId="pdf-1"
        mimeType="application/pdf"
        path="Annual_Report.pdf"
        hideToolbarOnMobile
        controlsHandleRef={controlsRef}
        onEmbeddedControlsStateChange={(st) => controlsStates.push(st)}
        onNativePreviewOpened={nativeOpenedSpy}
      />,
    );

    await waitFor(() => expect(view.getByTestId('pdf-local-preview-host')).toBeTruthy());
    expect(mintCloudDocDownloadUrlMock).toHaveBeenCalledWith('pdf-1', true);
    expect(fetchCloudDocOnlyOfficeConfigMock).not.toHaveBeenCalled();
    expect(view.queryByTestId('onlyoffice-embedded-wrapper')).toBeNull();
    expect(view.queryByTestId('office-preview-local-fallback-bar')).toBeNull();
    expect(view.getByTestId('pdf-local-preview-page-pill').textContent).toBe('1 / 54');
    await waitFor(() => expect(nativeOpenedSpy).toHaveBeenCalledWith({ mode: 'view', fileType: 'pdf' }));
    await waitFor(() => expect(controlsStates.at(-1)?.canOpenInOnlyOffice).toBe(true));

    const lastState = controlsStates.at(-1);
    expect(lastState?.canEdit).toBe(false);
    expect(lastState?.mode).toBe('view');
    expect(lastState?.canFallbackLocal).toBe(false);
    expect(lastState?.canOpenInOnlyOffice).toBe(true);
    expect(lastState?.isFullscreen).toBe(false);

    // Toggle fullscreen on and off via handle + floating exit button
    act(() => controlsRef.current?.toggleFullscreen());
    await waitFor(() => {
      expect(view.getByTestId('pdf-local-preview-host').classList.contains('is-fullscreen')).toBe(true);
      expect(view.getByTestId('pdf-local-preview-exit-fullscreen')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('pdf-local-preview-exit-fullscreen'));
    await waitFor(() => {
      expect(view.getByTestId('pdf-local-preview-host').classList.contains('is-fullscreen')).toBe(false);
      expect(view.queryByTestId('pdf-local-preview-exit-fullscreen')).toBeNull();
    });

    // Opt into ONLYOFFICE on demand
    act(() => controlsRef.current?.openInOnlyOffice?.());
    await waitFor(() => {
      expect(fetchCloudDocOnlyOfficeConfigMock).toHaveBeenCalledWith('pdf-1', expect.objectContaining({ mode: 'view', mobile: true }));
      expect(view.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy();
    });
  });

  it('opens mobile srcUrl PDF (FileBrowser) and allowDownload=true server-file PDF natively without ONLYOFFICE iframe', async () => {
    const fbView = render(
      <OfficePreview
        srcUrl="https://im.example.com/api/server/srv-1/file?dl=1"
        serverId="srv-1"
        mimeType="application/pdf"
        path="/docs/manual.PDF"
        hideToolbarOnMobile
      />,
    );
    await waitFor(() => expect(fbView.getByTestId('pdf-local-preview-host')).toBeTruthy());
    expect(fetchOnlyOfficeConfigMock).not.toHaveBeenCalled();
    expect(fbView.queryByTestId('office-preview-local-fallback-bar')).toBeNull();
    fbView.unmount();

    const recentView = render(
      <OfficePreview
        serverId="srv-1"
        mimeType="application/pdf"
        path="/docs/recent.pdf"
        hideToolbarOnMobile
      />,
    );
    await waitFor(() => expect(recentView.getByTestId('pdf-local-preview-host')).toBeTruthy());
    expect(fetchOnlyOfficeConfigMock).toHaveBeenCalledWith('srv-1', expect.objectContaining({ path: '/docs/recent.pdf', mode: 'view', mobile: true }));
    expect(recentView.queryByTestId('onlyoffice-embedded-wrapper')).toBeNull();
    expect(recentView.queryByTestId('office-preview-local-fallback-bar')).toBeNull();
  });

  it('falls back to ONLYOFFICE embedded mode on 403 download_forbidden and surfaces authDeniedError on real denials', async () => {
    mintCloudDocDownloadUrlMock.mockRejectedValueOnce(new MockApiError(403, { error: 'download_forbidden' }));
    const forbiddenView = render(
      <OfficePreview
        cloudDocId="pdf-nodl"
        mimeType="application/pdf"
        path="Restricted.pdf"
      />,
    );
    await waitFor(() => {
      expect(fetchCloudDocOnlyOfficeConfigMock).toHaveBeenCalledWith('pdf-nodl', expect.objectContaining({ mode: 'view', mobile: true }));
      expect(forbiddenView.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy();
    });
    forbiddenView.unmount();

    mintCloudDocDownloadUrlMock.mockRejectedValueOnce(new MockApiError(403, { error: 'access_denied' }));
    const deniedView = render(
      <OfficePreview
        cloudDocId="pdf-denied"
        mimeType="application/pdf"
        path="Private.pdf"
      />,
    );
    await waitFor(() => expect(deniedView.getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(deniedView.queryByTestId('onlyoffice-embedded-wrapper')).toBeNull();
  });

  it('uses plain title, overflow Rename + Open in ONLYOFFICE, and hides robot FAB during mobile view preview', async () => {
    const view = render(
      <CloudDocsPanel
        initialTab="my_docs"
        initialDocId="pdf-1"
        mainChat={{
          serverId: 'srv-1',
          sessionName: 'deck_app_brain',
          label: 'Brain',
          sendMessage: vi.fn(),
        } as never}
      />,
    );

    await waitFor(() => expect(view.getByTestId('cloud-docs-preview-header')).toBeTruthy());
    // No dashed rename input or pencil icon in mobile preview header
    expect(view.queryByTestId('cloud-docs-preview-title-input')).toBeNull();
    expect(view.getByTestId('cloud-docs-preview-title').textContent).toBe('Annual_Report.pdf');
    expect(view.getByTestId('cloud-docs-preview-header').querySelector('.cloud-docs-preview-edit-hint')).toBeNull();
    // Robot FAB hidden during mobile view-mode preview
    expect(view.container.querySelector('.cloud-docs-fab')).toBeNull();

    // Wait for native PDF host to wire controlsHandleRef + overflow menu
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-host')).toBeTruthy());
    fireEvent.click(view.getByTestId('cloud-docs-preview-more-btn'));
    expect(view.getByTestId('cloud-docs-preview-rename')).toBeTruthy();
    expect(view.getByTestId('cloud-docs-preview-open-onlyoffice')).toBeTruthy();

    // Rename works via modal right inside mobile preview
    fireEvent.click(view.getByTestId('cloud-docs-preview-rename'));
    const renameInput = (await view.findByTestId('mobile-preview-rename-input')) as HTMLInputElement;
    fireEvent.input(renameInput, { target: { value: 'Renamed_Report.pdf' } });
    fireEvent.click(view.getByTestId('mobile-preview-rename-save'));
    await waitFor(() => expect(updateCloudDocApiMock).toHaveBeenCalledWith('pdf-1', { name: 'Renamed_Report.pdf' }));

    // Returning to mobile list view restores the robot FAB with no stale doc quote
    fireEvent.click(view.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => {
      expect(view.queryByTestId('cloud-docs-preview-header')).toBeNull();
      const fab = view.getByTestId('cloud-docs-fab-probe');
      expect(fab.getAttribute('data-has-quote')).toBe('false');
    });
  });

  it('preserves structured GET errors after mint and handles restricted server PDF in a single config fetch', async () => {
    // 1. Post-mint GET 401 -> authDeniedError (no /onlyoffice/config, no retry button)
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: 'unauthorized' }),
    })));
    const v401 = render(<OfficePreview cloudDocId="pdf-401" mimeType="application/pdf" path="Auth.pdf" />);
    await waitFor(() => expect(v401.getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(fetchCloudDocOnlyOfficeConfigMock).not.toHaveBeenCalled();
    expect(v401.queryByTestId('office-preview-retry-onlyoffice')).toBeNull();
    v401.unmount();

    // 2. Post-mint GET 403 access_denied -> authDeniedError (NOT ONLYOFFICE fallback)
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: 'access_denied' }),
    })));
    const vDenied = render(<OfficePreview cloudDocId="pdf-403-deny" mimeType="application/pdf" path="Deny.pdf" />);
    await waitFor(() => expect(vDenied.getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(fetchCloudDocOnlyOfficeConfigMock).not.toHaveBeenCalled();
    vDenied.unmount();

    // 3. Post-mint GET 404 -> authDeniedError
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'not_found' }),
    })));
    const v404 = render(<OfficePreview cloudDocId="pdf-404" mimeType="application/pdf" path="Missing.pdf" />);
    await waitFor(() => expect(v404.getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(fetchCloudDocOnlyOfficeConfigMock).not.toHaveBeenCalled();
    v404.unmount();

    // 4. Post-mint GET 403 download_forbidden -> seamless ONLYOFFICE embedded fallback
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: 'download_forbidden' }),
    })));
    const vDlForb = render(<OfficePreview cloudDocId="pdf-403-dl" mimeType="application/pdf" path="NoDl.pdf" />);
    await waitFor(() => {
      expect(fetchCloudDocOnlyOfficeConfigMock).toHaveBeenCalledWith('pdf-403-dl', expect.objectContaining({ mode: 'view', mobile: true }));
      expect(vDlForb.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy();
    });
    vDlForb.unmount();

    // 4b. Server-file PDF with srcUrl returning 404 ENOENT -> authDeniedError (no Retry button)
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'ENOENT' }),
    })));
    const vSrvSrc404 = render(
      <OfficePreview
        srcUrl="https://im.example.com/api/server/srv-1/file?dl=1"
        serverId="srv-1"
        mimeType="application/pdf"
        path="/docs/gone.pdf"
      />,
    );
    await waitFor(() => expect(vSrvSrc404.getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(vSrvSrc404.queryByTestId('office-preview-retry-onlyoffice')).toBeNull();
    vSrvSrc404.unmount();

    // 4c. Server-file PDF without srcUrl (config returns fileUrl) where fileUrl GET returns 404 ENOENT -> authDeniedError
    fetchOnlyOfficeConfigMock.mockClear();
    const vSrvUrl404 = render(
      <OfficePreview
        serverId="srv-1"
        mimeType="application/pdf"
        path="/docs/gone-recent.pdf"
      />,
    );
    await waitFor(() => expect(vSrvUrl404.getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(fetchOnlyOfficeConfigMock).toHaveBeenCalledTimes(1);
    expect(vSrvUrl404.queryByTestId('office-preview-retry-onlyoffice')).toBeNull();
    vSrvUrl404.unmount();

    // 5. Restricted server-file PDF (allowDownload=false): SINGLE config fetch, NO local fallback button
    fetchOnlyOfficeConfigMock.mockClear();
    fetchOnlyOfficeConfigMock.mockResolvedValueOnce({
      enabled: true,
      role: 'viewer',
      allowDownload: false,
      canManageShare: false,
      isOwner: false,
      mode: 'view',
      engine: 'onlyoffice',
      fileUrl: 'https://im.example.com/api/onlyoffice/file/srv-nodl',
      scriptUrl: 'https://im.example.com/onlyoffice/api.js',
      config: {
        type: 'embedded',
        documentType: 'pdf',
        document: { fileType: 'pdf', key: 'k_srv_nodl', title: 'RestrictedSrv.pdf', url: 'https://im.example.com/api/onlyoffice/file/srv-nodl' },
        editorConfig: { mode: 'view', callbackUrl: '', lang: 'en', user: { id: 'u1', name: 'A' } },
        token: 'jwt_srv_nodl',
      },
    });
    const vSrvNoDl = render(<OfficePreview serverId="srv-1" mimeType="application/pdf" path="/docs/RestrictedSrv.pdf" hideToolbarOnMobile />);
    await waitFor(() => expect(vSrvNoDl.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy());
    expect(fetchOnlyOfficeConfigMock).toHaveBeenCalledTimes(1);
    expect(vSrvNoDl.queryByTestId('onlyoffice-fallback-btn')).toBeNull();
    vSrvNoDl.unmount();
  });

  it('ignores late mint response after switching accountUserId', async () => {
    let resolveAcct1: (url: string) => void = () => {};
    mintCloudDocDownloadUrlMock.mockImplementationOnce(() => new Promise<string>((r) => { resolveAcct1 = r; }));
    mintCloudDocDownloadUrlMock.mockResolvedValueOnce('https://im.example.com/api/cloud-docs/pdf-1/download?ticket=acct2');

    const view = render(
      <OfficePreview cloudDocId="pdf-1" accountUserId="acct-1" mimeType="application/pdf" path="Shared.pdf" />,
    );
    view.rerender(
      <OfficePreview cloudDocId="pdf-1" accountUserId="acct-2" mimeType="application/pdf" path="Shared.pdf" />,
    );
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-host')).toBeTruthy());
    // Resolve stale acct-1 mint AFTER acct-2 mounted -> must not throw or clobber
    await act(async () => {
      resolveAcct1('https://im.example.com/api/cloud-docs/pdf-1/download?ticket=acct1-stale');
    });
    expect(view.getByTestId('pdf-local-preview-host')).toBeTruthy();
  });

  it('wires FileBrowser mobile PDF fullscreen & Open in ONLYOFFICE and hides non-essential buttons in mobile fullscreen', async () => {
    const controlsRef: { current: OfficePreviewControlsHandle | null } = { current: null };
    const Harness = () => {
      const [st, setSt] = useStateHook<OfficePreviewEmbeddedControlsState | null>(null);
      return (
        <div>
          <FileBrowserMobileOfficeControls state={st} controlsHandleRef={controlsRef} />
          <OfficePreview
            srcUrl="https://im.example.com/api/server/srv-1/file?dl=1"
            serverId="srv-1"
            mimeType="application/pdf"
            path="/docs/manual.pdf"
            hideToolbarOnMobile
            onEmbeddedControlsStateChange={setSt}
            controlsHandleRef={controlsRef}
          />
        </div>
      );
    };
    const { useState: useStateHook } = await import('preact/hooks');
    const view = render(<Harness />);
    await waitFor(() => {
      expect(view.getByTestId('fb-preview-fullscreen')).toBeTruthy();
      expect(view.getByTestId('fb-preview-open-onlyoffice')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('fb-preview-fullscreen'));
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-host').classList.contains('is-fullscreen')).toBe(true));
    fireEvent.click(view.getByTestId('pdf-local-preview-exit-fullscreen'));
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-host').classList.contains('is-fullscreen')).toBe(false));

    // Switch to ONLYOFFICE -> mobile toolbar stays hidden when not fullscreen; entering fullscreen keeps only exit button
    fireEvent.click(view.getByTestId('fb-preview-open-onlyoffice'));
    await waitFor(() => {
      expect(view.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy();
      expect(view.getByTestId('fb-preview-fullscreen')).toBeTruthy();
    });
    expect(view.queryByTestId('onlyoffice-toolbar')).toBeNull();
    fireEvent.click(view.getByTestId('fb-preview-fullscreen'));
    await waitFor(() => expect(view.getByTestId('onlyoffice-toolbar')).toBeTruthy());
    expect(view.queryByTestId('onlyoffice-open-share')).toBeNull();
    expect(view.queryByTestId('onlyoffice-download-link')).toBeNull();
    expect(view.queryByTestId('onlyoffice-fallback-btn')).toBeNull();
    expect(view.getByTestId('onlyoffice-fullscreen-btn')).toBeTruthy();
  });

  it('covers desktop-UA iPad FloatingPanel via :has(.cloud-docs-preview-header.is-mobile-unified) without .is-mobile', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1366 });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });

    const view = render(
      <FloatingPanel id="cloud-docs" title="Cloud Docs" onClose={vi.fn()}>
        <CloudDocsPanel initialTab="my_docs" initialDocId="pdf-1" />
      </FloatingPanel>,
    );
    await waitFor(() => expect(view.getByTestId('cloud-docs-preview-header').classList.contains('is-mobile-unified')).toBe(true));
    const panel = view.getByTestId('floating-panel-cloud-docs');
    expect(panel.querySelector('.cloud-docs-preview-header.is-mobile-unified')).toBeTruthy();

    const dir = dirname(fileURLToPath(import.meta.url));
    const css = fs.readFileSync(resolve(dir, '../src/styles/35-mobile-doc-preview.css'), 'utf-8');
    expect(css).toContain('.floating-panel:has(.cloud-docs-preview-header.is-mobile-unified)');
    expect(css).toContain('.floating-panel:has(.cloud-docs-preview-header.is-mobile-unified) > .floating-panel-titlebar');
    // Top safe-area padding MUST apply only when no direct .floating-panel-safe-area sibling exists (prevents 2x 94px on phones!)
    expect(css).toContain('.floating-panel:not(:has(> .floating-panel-safe-area)):has(.cloud-docs-preview-header.is-mobile-unified) > .floating-panel-content');
    expect(css).not.toMatch(/\.floating-panel:has\(\.cloud-docs-preview-header\.is-mobile-unified\)\s*>\s*\.floating-panel-content\s*\{[^}]*padding-top:/);
  });

  it('resets preferOnlyOffice when switching rapidly from PDF A to PDF B', async () => {
    const controlsRef: { current: OfficePreviewControlsHandle | null } = { current: null };
    const view = render(
      <OfficePreview
        cloudDocId="pdf-a"
        mimeType="application/pdf"
        path="A.pdf"
        controlsHandleRef={controlsRef}
      />,
    );
    await waitFor(() => {
      expect(view.getByTestId('pdf-local-preview-host')).toBeTruthy();
      expect(controlsRef.current?.openInOnlyOffice).toBeTruthy();
    });
    act(() => controlsRef.current?.openInOnlyOffice?.());
    await waitFor(() => expect(view.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy());

    // Switch to PDF B -> must synchronously reset preferOnlyOffice and open natively again
    fetchCloudDocOnlyOfficeConfigMock.mockClear();
    view.rerender(
      <OfficePreview
        cloudDocId="pdf-b"
        mimeType="application/pdf"
        path="B.pdf"
        controlsHandleRef={controlsRef}
      />,
    );
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-host')).toBeTruthy());
    expect(fetchCloudDocOnlyOfficeConfigMock).not.toHaveBeenCalled();
    expect(view.queryByTestId('onlyoffice-embedded-wrapper')).toBeNull();
  });

  it('keeps desktop inline rename input, pencil hint, and robot FAB intact', async () => {
    setMobileLandscapeViewport(false);
    const view = render(
      <CloudDocsPanel
        initialTab="my_docs"
        initialDocId="pdf-1"
        mainChat={{
          serverId: 'srv-1',
          sessionName: 'deck_app_brain',
          label: 'Brain',
          sendMessage: vi.fn(),
        } as never}
      />,
    );
    await waitFor(() => expect(view.getByTestId('cloud-docs-preview-header')).toBeTruthy());
    expect(view.getByTestId('cloud-docs-preview-title-input')).toBeTruthy();
    expect(view.getByTestId('cloud-docs-preview-header').querySelector('.cloud-docs-preview-edit-hint')).toBeTruthy();
    expect(view.container.querySelector('.cloud-docs-fab')).toBeTruthy();
  });

  it('applies unified mobile preview header & titlebar hiding outside max-width: 768px with light-theme parity', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const css = fs.readFileSync(resolve(dir, '../src/styles/35-mobile-doc-preview.css'), 'utf-8');
    expect(css).not.toContain('@media (max-width: 768px)');
    expect(css).toContain('.floating-panel.is-mobile.cloud-docs-floating-panel:has(.cloud-docs-preview-header) > .floating-panel-titlebar');
    expect(css).toContain('.pdf-local-preview-host.is-fullscreen');
    expect(css).toContain('.pdf-local-preview-exit-fullscreen');
    expect(css).toContain('.pdf-local-preview-page-pill');
    expect(css).toContain('html[data-theme="light"] .pdf-local-preview-host');
    expect(css).toContain('html[data-theme="light"] .pdf-local-preview-page-pill');
    expect(css).toContain('html[data-theme="light"] .mobile-preview-rename-dialog');
  });
});
