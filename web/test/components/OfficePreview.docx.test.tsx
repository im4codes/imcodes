/**
 * @vitest-environment jsdom
 */
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { renderAsyncCalls } = vi.hoisted(() => ({
  renderAsyncCalls: [] as unknown[][],
}));

vi.mock('docx-preview', async (importOriginal) => {
  const mod = await importOriginal<typeof import('docx-preview')>();
  return {
    ...mod,
    renderAsync: (...args: unknown[]) => {
      renderAsyncCalls.push(args);
      return (mod.renderAsync as (...a: unknown[]) => Promise<unknown>)(...args);
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}));

import OfficePreview from '../../src/components/OfficePreview.js';
import { MINIMAL_DOCX_MIME as DOCX_MIME, MINIMAL_DOCX_TEXT as DOC_TEXT, buildMinimalDocx } from '../fixtures/minimal-docx.js';

// tsk_5rf. 6a169ad3c switched Office previews from an inlined base64 string to
// an ArrayBuffer fetched from the chunked download URL, and users reported a
// blank Word preview. The existing OfficePreview suite stubs fetch and covers
// only PDF and XLSX, so the wordprocessingml path had NO coverage at all.
// This drives a REAL minimal .docx through the REAL docx-preview renderer and
// asserts the document text actually reaches the DOM - not merely that a fetch
// happened or that previewMode was 'stream'.
afterEach(() => {
  renderAsyncCalls.length = 0;
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OfficePreview docx over the chunked download URL (tsk_5rf)', () => {
  it('renders real Word document text fetched as an ArrayBuffer', async () => {
    const bytes = await buildMinimalDocx();
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes }));
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(
      <OfficePreview srcUrl="https://host/api/server/s1/uploads/dl-1/download" mimeType={DOCX_MIME} path="/repo/doc.docx" />,
    );

    // The document text must render inside an isolated sandboxed iframe (without allow-scripts or allow-same-origin).
    await waitFor(() => {
      const frame = container.querySelector('iframe[data-testid="docx-preview-frame"]');
      expect(frame).toBeTruthy();
      expect(frame?.getAttribute('sandbox')).toBe('');
      expect(frame?.getAttribute('srcdoc')).toContain(DOC_TEXT);
    }, { timeout: 5000 });

    // And it must have come from the authenticated chunked URL, never inline.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://host/api/server/s1/uploads/dl-1/download');
    expect(init?.credentials).toBe('include');
  });

  it('surfaces a fetch failure instead of hanging on the blank placeholder', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })));
    const { container } = render(
      <OfficePreview srcUrl="https://host/missing" mimeType={DOCX_MIME} path="/repo/doc.docx" />,
    );
    await waitFor(() => expect(container.textContent).toContain('404'));
  });
});

describe('OfficePreview unavailable ONLYOFFICE uses real local DOCX rendering', () => {
  it.each(['404', 'network', 'disabled'] as const)('renders DOCX text when config is %s, without exposing the config error', async (scenario) => {
    const bytes = await buildMinimalDocx();
    const source = 'https://host/api/server/s1/uploads/docx-fallback/download';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        if (scenario === 'network') throw new TypeError('Failed to fetch');
        if (scenario === '404') return { ok: false, status: 404, text: async () => '{"error":"not_found"}' };
        return { ok: true, status: 200, json: async () => ({ enabled: false, role: 'viewer', allowDownload: true }) };
      }
      expect(String(input)).toBe(source);
      return { ok: true, status: 200, arrayBuffer: async () => bytes };
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container, queryByTestId } = render(
      <OfficePreview serverId="s1" srcUrl={source} mimeType={DOCX_MIME} path="/repo/contract.docx" />,
    );
    await waitFor(() => {
      const frame = container.querySelector('iframe[data-testid="docx-preview-frame"]');
      expect(frame?.getAttribute('sandbox')).toBe('');
      expect(frame?.getAttribute('srcdoc')).toContain(DOC_TEXT);
    }, { timeout: 5000 });
    expect(queryByTestId('office-preview-auth-error')).toBeNull();
    expect(container.textContent).not.toMatch(/API 404|not_found|Failed to fetch/);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/onlyoffice/config'))).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith(source, expect.objectContaining({ credentials: 'include', signal: expect.any(AbortSignal) }));
  });
});

describe('DocxPreview sandbox & altChunk hardening (P0-5)', () => {
  it('passes renderAltChunks=false, ignoreFonts=true, inWrapper=true and blocks crafted altChunk HTML payload without executing scripts', async () => {
    const JSZip = (await import('jszip')).default;
    renderAsyncCalls.length = 0;

    const zip = new JSZip();
    zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="html" ContentType="text/html"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
    zip.folder('_rels')!.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
    const wordFolder = zip.folder('word')!;
    wordFolder.folder('_rels')!.file('document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="alt1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/aFChunk" Target="malicious.html"/>
  <Relationship Id="img1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/pixel.png"/>
</Relationships>`);
    wordFolder.file('malicious.html', '<html><body><script>window.__ALTCHUNK_XSS__=1;</script><img src="x" onerror="window.__ALTCHUNK_XSS__=2">injected altchunk</body></html>');
    // 1x1 transparent PNG
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    wordFolder.folder('media')!.file('pixel.png', Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0)));
    wordFolder.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    <w:p><w:r><w:t>Normal safe paragraph</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cell B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="img1"/></pic:blipFill><pic:spPr><a:xfrm><a:ext cx="9525" cy="9525"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
    <w:altChunk r:id="alt1"/>
  </w:body>
</w:document>`);

    const bytes = await zip.generateAsync({ type: 'arraybuffer' });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes })));

    const { container } = render(
      <OfficePreview srcUrl="https://host/api/server/s1/uploads/dl-xss/download" mimeType={DOCX_MIME} path="/repo/crafted.docx" />,
    );

    const frame = await waitFor(() => {
      const el = container.querySelector('iframe[data-testid="docx-preview-frame"]') as HTMLIFrameElement | null;
      if (!el) throw new Error('docx iframe not rendered');
      return el;
    }, { timeout: 5000 });

    expect(renderAsyncCalls.length).toBeGreaterThanOrEqual(1);
    const lastCall = renderAsyncCalls[renderAsyncCalls.length - 1];
    expect(lastCall?.[1]).toBeInstanceOf(HTMLElement);
    expect(lastCall?.[2]).toBeInstanceOf(HTMLElement);
    expect(lastCall?.[3]).toEqual(
      expect.objectContaining({
        renderAltChunks: false,
        ignoreFonts: true,
        inWrapper: true,
        useBase64URL: true,
      }),
    );

    const sandbox = frame.getAttribute('sandbox') ?? '';
    expect(sandbox).toBe('');
    expect(sandbox).not.toContain('allow-scripts');
    expect(sandbox).not.toContain('allow-same-origin');

    const srcDoc = frame.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain('Normal safe paragraph');
    expect(srcDoc).toContain('Cell A1');
    expect(srcDoc).toContain('Cell B1');
    expect(srcDoc).toContain('data:image/png;base64,');
    expect(srcDoc).not.toContain('injected altchunk');
    expect(srcDoc).not.toContain('__ALTCHUNK_XSS__');
    expect(srcDoc).not.toMatch(/<script\b/i);
    expect(srcDoc).not.toMatch(/<iframe\b/i);
    expect((window as unknown as { __ALTCHUNK_XSS__?: unknown }).__ALTCHUNK_XSS__).toBeUndefined();
  });
});
