/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('../src/components/PdfLocalPreview.js', () => ({
  getPdfWorkerSrc: vi.fn(async () => 'blob:mock-worker'),
  PdfLocalPreview: () => <div data-testid="pdf-local-preview" />,
}));

vi.mock('../src/onlyoffice-preload.js', () => ({
  loadOnlyOfficeScript: vi.fn(async () => {}),
  prewarmOnlyOfficeComponents: vi.fn(async () => {}),
}));

const fetchOnlyOfficeConfigMock = vi.fn();

vi.mock('../src/api.js', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    code: string | null = null;
    errorCode: string | null = null;
    constructor(status: number, body: string) {
      super(`API ${status}: ${body}`);
      this.status = status;
    }
  },
  buildOnlyOfficeDocWsUrl: vi.fn(() => 'wss://im.example.com/ws'),
  downloadCloudDocApi: vi.fn(),
  fetchCloudDocOnlyOfficeConfig: vi.fn(),
  releaseCloudDocEditorSession: vi.fn(),
  fetchCloudDocState: vi.fn(async () => ({})),
  fetchOnlyOfficeConfig: (...args: unknown[]) => fetchOnlyOfficeConfigMock(...args),
  fetchServerDocState: vi.fn(async () => ({})),
  mintCloudDocDownloadUrl: vi.fn(),
  requestOnlyOfficeDocWsTicket: vi.fn(async () => ({ ticket: 't' })),
  listDocsSharedWithMe: vi.fn(async () => []),
  browseSharedDocFolder: vi.fn(async () => ({ entries: [] })),
  buildAttachmentDownloadUrl: vi.fn(() => ''),
  createSharedDocItem: vi.fn(),
  downloadAttachment: vi.fn(),
  recordRecentDocumentApi: vi.fn(async () => ({ ok: true })),
}));

import { useRef, useState } from 'preact/hooks';
import OfficePreview, {
  type OfficePreviewControlsHandle,
  type OfficePreviewEmbeddedControlsState,
} from '../src/components/OfficePreview.js';
import { FileBrowserMobileOfficeControls } from '../src/components/FileBrowserMobileOfficeControls.js';

function setMobileEnv() {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
  });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'iPhone' });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('pointer: coarse') || query.includes('max-width: 768px'),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
}

describe('FileBrowserMobileOfficeControls parity (shared docs without downloadId)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMobileEnv();
    (window as unknown as { DocsAPI?: unknown }).DocsAPI = {
      DocEditor: vi.fn(() => ({ destroyEditor: vi.fn() })),
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([37, 80, 68, 70, 45]).buffer,
    })));
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
    vi.unstubAllGlobals();
  });

  function Harness(props: { path: string; mimeType: string; hasNativeDownload?: boolean }) {
    const [st, setSt] = useState<OfficePreviewEmbeddedControlsState | null>(null);
    const ref = useRef<OfficePreviewControlsHandle | null>(null);
    return (
      <div>
        <FileBrowserMobileOfficeControls
          state={st}
          controlsHandleRef={ref}
          hasNativeDownload={props.hasNativeDownload}
        />
        <OfficePreview
          serverId="srv-1"
          path={props.path}
          mimeType={props.mimeType}
          hideToolbarOnMobile
          onEmbeddedControlsStateChange={setSt}
          controlsHandleRef={ref}
        />
      </div>
    );
  }

  it('keeps Download link on shared PDF with allowDownload=true and no downloadId, hiding duplicate toolbar', async () => {
    fetchOnlyOfficeConfigMock.mockResolvedValue({
      enabled: true,
      role: 'viewer',
      allowDownload: true,
      canManageShare: false,
      isOwner: false,
      mode: 'view',
      engine: 'onlyoffice',
      fileUrl: 'https://im.example.com/api/onlyoffice/file/shared-pdf',
      scriptUrl: 'https://im.example.com/onlyoffice/api.js',
      config: {
        type: 'embedded',
        documentType: 'pdf',
        document: { fileType: 'pdf', key: 'k1', title: 'Shared.pdf', url: 'https://im.example.com/api/onlyoffice/file/shared-pdf' },
        editorConfig: { mode: 'view', callbackUrl: '', lang: 'en', user: { id: 'u1', name: 'A' } },
        token: 'jwt_1',
      },
    });
    const view = render(<Harness path="/shared/Shared.pdf" mimeType="application/pdf" />);
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-host')).toBeTruthy());
    const dl = (await view.findByTestId('fb-preview-office-download')) as HTMLAnchorElement;
    expect(dl.getAttribute('href')).toBe('https://im.example.com/api/onlyoffice/file/shared-pdf');
    expect(view.getByTestId('fb-preview-fullscreen')).toBeTruthy();
    expect(view.getByTestId('fb-preview-open-onlyoffice')).toBeTruthy();
    expect(view.queryByTestId('onlyoffice-toolbar')).toBeNull();
  });

  it('exposes Download, Local Preview, and View/Edit mode toggle for editable shared DOCX without downloadId', async () => {
    fetchOnlyOfficeConfigMock.mockImplementation(async (_srv: string, opts: { mode?: string }) => ({
      enabled: true,
      role: 'editor',
      allowDownload: true,
      canManageShare: false,
      isOwner: false,
      mode: opts.mode === 'edit' ? 'edit' : 'view',
      engine: 'onlyoffice',
      fileUrl: 'https://im.example.com/api/onlyoffice/file/shared-docx',
      scriptUrl: 'https://im.example.com/onlyoffice/api.js',
      config: {
        type: opts.mode === 'edit' ? 'desktop' : 'embedded',
        documentType: 'word',
        document: { fileType: 'docx', key: 'k2', title: 'Plan.docx', url: 'https://im.example.com/api/onlyoffice/file/shared-docx' },
        editorConfig: { mode: opts.mode === 'edit' ? 'edit' : 'view', callbackUrl: '', lang: 'en', user: { id: 'u1', name: 'A' } },
        token: 'jwt_2',
      },
    }));
    const view = render(
      <Harness
        path="/shared/Plan.docx"
        mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      />,
    );
    await waitFor(() => {
      expect(view.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy();
      expect(view.getByTestId('fb-preview-office-download').getAttribute('href')).toBe('https://im.example.com/api/onlyoffice/file/shared-docx');
    });
    expect(view.queryByTestId('onlyoffice-toolbar')).toBeNull();
    expect(view.getByTestId('fb-preview-local-fallback')).toBeTruthy();
    expect(view.getByTestId('fb-preview-fullscreen')).toBeTruthy();
    expect(view.getByTestId('fb-preview-mode-view')).toBeTruthy();
    fireEvent.click(view.getByTestId('fb-preview-mode-edit'));
    await waitFor(() => expect(fetchOnlyOfficeConfigMock).toHaveBeenCalledWith('srv-1', expect.objectContaining({ mode: 'edit', mobile: true })));
  });

  it('hides Download and Local Preview on restricted shared PDF with allowDownload=false, and skips duplicate Download when native downloadId exists', async () => {
    fetchOnlyOfficeConfigMock.mockResolvedValue({
      enabled: true,
      role: 'viewer',
      allowDownload: false,
      canManageShare: false,
      isOwner: false,
      mode: 'view',
      engine: 'onlyoffice',
      fileUrl: 'https://im.example.com/api/onlyoffice/file/nodl-pdf',
      scriptUrl: 'https://im.example.com/onlyoffice/api.js',
      config: {
        type: 'embedded',
        documentType: 'pdf',
        document: { fileType: 'pdf', key: 'k3', title: 'NoDl.pdf', url: 'https://im.example.com/api/onlyoffice/file/nodl-pdf' },
        editorConfig: { mode: 'view', callbackUrl: '', lang: 'en', user: { id: 'u1', name: 'A' } },
        token: 'jwt_3',
      },
    });
    const restricted = render(<Harness path="/shared/NoDl.pdf" mimeType="application/pdf" />);
    await waitFor(() => {
      expect(restricted.getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy();
      expect(restricted.getByTestId('fb-preview-fullscreen')).toBeTruthy();
    });
    expect(restricted.queryByTestId('fb-preview-office-download')).toBeNull();
    expect(restricted.queryByTestId('fb-preview-local-fallback')).toBeNull();
    expect(restricted.queryByTestId('onlyoffice-toolbar')).toBeNull();
    restricted.unmount();

    fetchOnlyOfficeConfigMock.mockResolvedValue({
      enabled: true,
      role: 'viewer',
      allowDownload: true,
      canManageShare: false,
      isOwner: false,
      mode: 'view',
      engine: 'onlyoffice',
      fileUrl: 'https://im.example.com/api/onlyoffice/file/dl-pdf',
      scriptUrl: 'https://im.example.com/onlyoffice/api.js',
      config: {
        type: 'embedded',
        documentType: 'pdf',
        document: { fileType: 'pdf', key: 'k4', title: 'Dl.pdf', url: 'https://im.example.com/api/onlyoffice/file/dl-pdf' },
        editorConfig: { mode: 'view', callbackUrl: '', lang: 'en', user: { id: 'u1', name: 'A' } },
        token: 'jwt_4',
      },
    });
    const withNativeDl = render(<Harness path="/shared/Dl.pdf" mimeType="application/pdf" hasNativeDownload />);
    await waitFor(() => expect(withNativeDl.getByTestId('pdf-local-preview-host')).toBeTruthy());
    expect(withNativeDl.queryByTestId('fb-preview-office-download')).toBeNull();
  });
});
