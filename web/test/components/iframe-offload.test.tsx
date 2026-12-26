/**
 * @vitest-environment jsdom
 */
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createSafeHtmlPreviewDocument: vi.fn((content: string | null | undefined) => (
    typeof content === 'string'
      ? { status: 'ok' as const, srcDoc: `<html><body>${content}</body></html>` }
      : { status: 'unavailable' as const }
  )),
  openLocalTcpTunnel: vi.fn(),
  closeLocalTcpTunnel: vi.fn(async () => {}),
  navigateLocalTcpTunnel: vi.fn(async () => {}),
  subscribeLocalTcpTunnelClosed: vi.fn(() => () => {}),
  requestLocalTcpTunnelTicket: vi.fn(async () => ({ ticket: 'tkt', expiresAt: Date.now() + 60_000 })),
  loadOnlyOfficeScript: vi.fn<() => Promise<void>>(),
  docxRenderAsync: vi.fn(async (_data: ArrayBuffer, body: HTMLElement) => {
    body.innerHTML = '<p>Cached DOCX body</p>';
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOpts?: string | Record<string, unknown>) => (
      typeof fallbackOrOpts === 'string' ? fallbackOrOpts : key
    ),
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../src/util/html-safe-preview.js', () => ({
  createSafeHtmlPreviewDocument: (...args: unknown[]) => mocks.createSafeHtmlPreviewDocument(...args as [string | null | undefined]),
}));

vi.mock('../../src/local-tcp-tunnel.js', () => ({
  isLocalTcpTunnelSupported: () => true,
  openLocalTcpTunnel: (...args: unknown[]) => mocks.openLocalTcpTunnel(...args),
  closeLocalTcpTunnel: (...args: unknown[]) => mocks.closeLocalTcpTunnel(...args),
  navigateLocalTcpTunnel: (...args: unknown[]) => mocks.navigateLocalTcpTunnel(...args),
  subscribeLocalTcpTunnelClosed: (...args: unknown[]) => mocks.subscribeLocalTcpTunnelClosed(...args),
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    buildLocalTcpTunnelWsUrl: () => 'wss://im.example/ws/tunnel',
    requestLocalTcpTunnelTicket: (...args: unknown[]) => mocks.requestLocalTcpTunnelTicket(...args),
  };
});

vi.mock('../../src/onlyoffice-preload.js', () => ({
  loadOnlyOfficeScript: (...args: unknown[]) => mocks.loadOnlyOfficeScript(...args),
}));

vi.mock('docx-preview', () => ({
  renderAsync: (...args: unknown[]) => mocks.docxRenderAsync(...args as [ArrayBuffer, HTMLElement]),
}));

vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?raw', () => ({
  default: '/* pdf worker source */',
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
}));

vi.mock('xlsx', () => ({
  read: () => ({ SheetNames: ['Sheet1'], Sheets: { Sheet1: { '!ref': 'A1:B2' } } }),
  utils: { sheet_to_html: () => '' },
}));

function installResizeObserver(): void {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    disconnect(): void {}
  });
}

describe('FloatingPanel minimize iframe offload & fast resume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installResizeObserver();
    mocks.loadOnlyOfficeScript.mockResolvedValue(undefined);
    mocks.openLocalTcpTunnel.mockResolvedValue({
      tunnelId: 'tun-1',
      localPort: 45123,
      previewUrl: 'http://127.0.0.1:45123/',
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
  });

  it('offloads HtmlSafePreview iframe on minimize and remounts cached srcDoc without re-sanitizing', async () => {
    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { HtmlSafePreview } = await import('../../src/components/HtmlSafePreview.js');

    const view = render(
      <FloatingPanel id="html-win" title="demo.html" onClose={() => {}} minimized={false}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" />
      </FloatingPanel>,
    );

    const iframe = view.container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    const initialSrcDoc = iframe?.getAttribute('srcdoc');
    expect(mocks.createSafeHtmlPreviewDocument).toHaveBeenCalledTimes(1);

    // Minimize -> iframe unmounted, zero re-sanitization
    view.rerender(
      <FloatingPanel id="html-win" title="demo.html" onClose={() => {}} minimized={true}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" />
      </FloatingPanel>,
    );
    expect(view.container.querySelector('iframe.html-safe-preview-frame')).toBeNull();
    expect(view.getByTestId('html-safe-preview-offloaded')).not.toBeNull();
    expect(mocks.createSafeHtmlPreviewDocument).toHaveBeenCalledTimes(1);

    // Restore -> immediately remounts identical cached srcDoc
    view.rerender(
      <FloatingPanel id="html-win" title="demo.html" onClose={() => {}} minimized={false}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" />
      </FloatingPanel>,
    );
    const restored = view.container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement | null;
    expect(restored).not.toBeNull();
    expect(restored?.getAttribute('srcdoc')).toBe(initialSrcDoc);
    expect(mocks.createSafeHtmlPreviewDocument).toHaveBeenCalledTimes(1);
  });

  it('offloads LocalWebPreviewPanel iframe on minimize while keeping tunnel and previewUrl alive', async () => {
    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { LocalWebPreviewPanel } = await import('../../src/components/LocalWebPreviewPanel.js');

    const view = render(
      <FloatingPanel id="local-web" title="Local Preview" onClose={() => {}} minimized={false}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} />
      </FloatingPanel>,
    );

    const frame = await waitFor(() => {
      const el = view.container.querySelector('iframe');
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    expect(frame.getAttribute('src')).toBe('http://127.0.0.1:45123/dashboard');
    expect(mocks.openLocalTcpTunnel).toHaveBeenCalledTimes(1);

    // Minimize -> iframe removed, tunnel stays open
    view.rerender(
      <FloatingPanel id="local-web" title="Local Preview" onClose={() => {}} minimized={true}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} />
      </FloatingPanel>,
    );
    expect(view.container.querySelector('iframe')).toBeNull();
    expect(view.getByTestId('local-web-preview-offloaded')).not.toBeNull();
    expect(mocks.closeLocalTcpTunnel).not.toHaveBeenCalled();

    // Restore -> remounts same previewUrl without opening a new tunnel
    view.rerender(
      <FloatingPanel id="local-web" title="Local Preview" onClose={() => {}} minimized={false}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} />
      </FloatingPanel>,
    );
    const restored = view.container.querySelector('iframe') as HTMLIFrameElement | null;
    expect(restored).not.toBeNull();
    expect(restored?.getAttribute('src')).toBe('http://127.0.0.1:45123/dashboard');
    expect(mocks.openLocalTcpTunnel).toHaveBeenCalledTimes(1);
    expect(mocks.closeLocalTcpTunnel).not.toHaveBeenCalled();
  });

  it('destroys ONLYOFFICE DocEditor on minimize without refetching config, remounts on restore, and drops stale async mounts', async () => {
    let configFetches = 0;
    const destroySpy = vi.fn();
    const createdConfigs: Record<string, unknown>[] = [];
    class FakeDocEditor {
      constructor(_id: string, cfg: Record<string, unknown>) {
        createdConfigs.push(cfg);
      }
      destroyEditor = destroySpy;
    }
    (window as unknown as { DocsAPI: { DocEditor: typeof FakeDocEditor } }).DocsAPI = {
      DocEditor: FakeDocEditor,
    };

    const ooPayload = {
      enabled: true,
      engine: 'onlyoffice' as const,
      mode: 'edit' as const,
      allowDownload: true,
      publicUrl: 'https://docs.example.com/onlyoffice',
      scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
      fileUrl: 'https://docs.example.com/file.docx',
      config: { document: { fileType: 'docx', title: 'Spec.docx', key: 'k-1' } },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        configFetches += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(ooPayload),
          json: async () => ooPayload,
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const view = render(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );

    await waitFor(() => expect(createdConfigs).toHaveLength(1));
    expect(view.getByTestId('onlyoffice-editor-holder')).not.toBeNull();
    expect(configFetches).toBe(1);

    // Minimize -> destroys DocEditor and unmounts holder while keeping config cached
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('onlyoffice-editor-holder')).toBeNull();
    expect(view.getByTestId('office-preview-offloaded')).not.toBeNull();

    // Restore -> immediately remounts DocEditor with zero config refetch; then rapidly minimize before async load resolves
    let resolveStaleScript!: () => void;
    mocks.loadOnlyOfficeScript.mockImplementationOnce(() => new Promise<void>((r) => {
      resolveStaleScript = r;
    }));
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    await waitFor(() => expect(view.getByTestId('onlyoffice-editor-holder')).not.toBeNull());
    // Minimize again before loadOnlyOfficeScript resolves
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    resolveStaleScript();
    await Promise.resolve();
    await Promise.resolve();
    // Stale async init MUST be dropped — still only 1 editor ever created
    expect(createdConfigs).toHaveLength(1);
    expect(configFetches).toBe(1);

    // Final restore succeeds cleanly
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    await waitFor(() => expect(createdConfigs).toHaveLength(2));
    expect(configFetches).toBe(1);
  });

  it('triggers best-effort Collabora Action_Save before offloading dirty iframe and remounts cleanly on restore', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const postMessageSpy = vi.fn();
    let configFetches = 0;
    const collaboraPayload = {
      enabled: true,
      engine: 'collabora' as const,
      role: 'editor',
      allowDownload: true,
      canManageShare: true,
      isOwner: true,
      mode: 'edit' as const,
      publicUrl: 'https://im.example.com/collabora',
      fileUrl: '/api/cloud-docs/onlyoffice/file/tok',
      fileType: 'docx',
      documentType: 'word',
      editorSessionToken: 'sess-collab-1',
      wopiSrc: 'https://im.example.com/api/wopi/files/cd_cdoc_c1',
      wopiAccessToken: 'secret-wopi',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fim.example.com%2Fapi%2Fwopi%2Ffiles%2Fcd_cdoc_c1',
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        configFetches += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(collaboraPayload),
          json: async () => collaboraPayload,
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const view = render(
      <FloatingPanel id="cloud-docs" title="Collab.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_c1"
          path="Collab.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );

    const iframe = await waitFor(() => view.getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    const fakeWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWindow });

    // Signal Collabora ready & dirty state (after Collabora effect attached listeners)
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));

    // Minimize -> fires Action_Save before detaching iframe
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Collab.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          cloudDocId="cdoc_c1"
          path="Collab.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(view.queryByTestId('collabora-wopi-iframe')).toBeNull();
    expect(view.getByTestId('office-preview-offloaded')).not.toBeNull();
    const sentSave = postMessageSpy.mock.calls.some(([msg]) => (
      typeof msg === 'string' && msg.includes('"Action_Save"')
    ));
    expect(sentSave).toBe(true);

    // Restore -> remounts Collabora iframe using cached config without refetching
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Collab.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_c1"
          path="Collab.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    await waitFor(() => expect(view.getByTestId('collabora-wopi-iframe')).not.toBeNull());
    expect(configFetches).toBe(1);
    expect(submitSpy).toHaveBeenCalledTimes(2);
  });

  it('offloads local DOCX fallback iframe on minimize and remounts cached srcDoc without re-parsing', async () => {
    const docxBytes = new TextEncoder().encode('fake-docx-bytes').buffer;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => docxBytes,
    })));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const view = render(
      <FloatingPanel id="file-docx" title="Local.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );

    const frame = await waitFor(() => view.getByTestId('docx-preview-frame') as HTMLIFrameElement);
    const initialSrcDoc = frame.getAttribute('srcdoc');
    expect(mocks.docxRenderAsync).toHaveBeenCalledTimes(1);

    // Minimize -> iframe removed, cached srcDoc preserved
    view.rerender(
      <FloatingPanel id="file-docx" title="Local.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(view.queryByTestId('docx-preview-frame')).toBeNull();
    expect(view.getByTestId('docx-preview-offloaded')).not.toBeNull();
    expect(mocks.docxRenderAsync).toHaveBeenCalledTimes(1);

    // Restore -> instant remount with identical srcDoc and ZERO re-parse
    view.rerender(
      <FloatingPanel id="file-docx" title="Local.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    const restored = view.getByTestId('docx-preview-frame') as HTMLIFrameElement;
    expect(restored.getAttribute('srcdoc')).toBe(initialSrcDoc);
    expect(mocks.docxRenderAsync).toHaveBeenCalledTimes(1);
  });
});
