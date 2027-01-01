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
    constructor(status: number, body?: { error?: string }) {
      super(body?.error || `HTTP ${status}`);
      this.status = status;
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
  CloudDocsMainChatFloat: () => <div class="cloud-docs-fab" data-testid="cloud-docs-fab-probe" />,
}));

import OfficePreview, {
  type OfficePreviewControlsHandle,
  type OfficePreviewEmbeddedControlsState,
} from '../src/components/OfficePreview.js';
import { CloudDocsPanel } from '../src/components/CloudDocsPanel.js';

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

    // Returning to list closes the preview cleanly
    fireEvent.click(view.getByTestId('cloud-docs-preview-back'));
    await waitFor(() => expect(view.queryByTestId('cloud-docs-preview-header')).toBeNull());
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
