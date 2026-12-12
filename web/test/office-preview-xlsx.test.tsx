/**
 * @vitest-environment jsdom
 */
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en' },
  }),
}));

import OfficePreview from '../src/components/OfficePreview.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function buildRealXlsxBytes(sheets: Array<{ name: string; rows: unknown[][] }>): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  for (const sheet of sheets) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet.rows), sheet.name);
  }
  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer | Uint8Array;
  return out instanceof ArrayBuffer ? out : toArrayBuffer(out);
}

async function buildFormattedBlankXlsxBytes(): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '</Types>',
  );
  zip.folder('_rels')!.file(
    '.rels',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>',
  );
  zip.folder('xl')!.file(
    'workbook.xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>'
    + '</workbook>',
  );
  zip.folder('xl/_rels')!.file(
    'workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '</Relationships>',
  );
  zip.folder('xl/worksheets')!.file(
    'sheet1.xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<dimension ref="A1"/>'
    + '<cols><col min="1" max="1" width="20" customWidth="1"/></cols>'
    + '<sheetData><row r="1"/></sheetData>'
    + '</worksheet>',
  );
  return zip.generateAsync({ type: 'arraybuffer' });
}

async function buildEmptyDocxBytes(): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>',
  );
  zip.folder('_rels')!.file(
    '.rels',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>',
  );
  zip.folder('word')!.file(
    'document.xml',
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body/>'
    + '</w:document>',
  );
  return zip.generateAsync({ type: 'arraybuffer' });
}

function stubDownloadFetch(bytes: ArrayBuffer): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes,
  })));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OfficePreview real XLSX & blank document regression', () => {
  it('renders a clean empty-spreadsheet state for a newly created blank .xlsx without crashing on indexOf', async () => {
    const bytes = buildRealXlsxBytes([{ name: 'Sheet1', rows: [] }]);
    const parsed = XLSX.read(bytes, { type: 'array' });
    expect(parsed.Sheets.Sheet1['!ref']).toBeUndefined();

    stubDownloadFetch(bytes);
    const { container, getByTestId } = render(
      <OfficePreview srcUrl="https://example.test/blank.xlsx" mimeType={XLSX_MIME} path="/docs/无标题表格.xlsx" />,
    );

    await waitFor(() => {
      expect(getByTestId('xlsx-preview-empty').textContent).toBe('This spreadsheet is empty');
    });
    expect(container.textContent).not.toContain('XLSX preview failed');
    expect(container.textContent).not.toContain('indexOf');
  });

  it('renders a clean empty-spreadsheet state for a formatted-only OOXML blank .xlsx with no cells', async () => {
    const bytes = await buildFormattedBlankXlsxBytes();
    stubDownloadFetch(bytes);
    const { container, getByTestId } = render(
      <OfficePreview srcUrl="https://example.test/formatted-blank.xlsx" mimeType={XLSX_MIME} path="/docs/styled-empty.xlsx" />,
    );

    await waitFor(() => {
      expect(getByTestId('xlsx-preview-empty')).toBeTruthy();
    });
    expect(container.textContent).not.toContain('XLSX preview failed');
  });

  it('falls forward to the first populated sheet when Sheet1 is blank', async () => {
    const bytes = buildRealXlsxBytes([
      { name: 'Blank', rows: [] },
      { name: 'Summary', rows: [['Metric', 'Value'], ['Revenue', 1280]] },
    ]);
    stubDownloadFetch(bytes);
    const { container, queryByTestId } = render(
      <OfficePreview srcUrl="https://example.test/multi.xlsx" mimeType={XLSX_MIME} path="/docs/multi.xlsx" />,
    );

    await waitFor(() => {
      expect(container.querySelector('table')).not.toBeNull();
    });
    expect(queryByTestId('xlsx-preview-empty')).toBeNull();
    expect(container.textContent).toContain('Metric');
    expect(container.textContent).toContain('Revenue');
    expect(container.textContent).toContain('1280');
  });

  it('renders populated real .xlsx cells cleanly and strips XSS payloads via DOMPurify', async () => {
    const bytes = buildRealXlsxBytes([
      {
        name: 'Sheet1',
        rows: [
          ['Label', 'Amount', 'Note'],
          ['Alpha', 99.5, '<script>window.__realXlsxPwned=true</script><img src=x onerror="window.__realXlsxPwned=true">'],
        ],
      },
    ]);
    stubDownloadFetch(bytes);
    const { container } = render(
      <OfficePreview srcUrl="https://example.test/data.xlsx" mimeType={XLSX_MIME} path="/docs/data.xlsx" />,
    );

    await waitFor(() => {
      expect(container.querySelector('table')).not.toBeNull();
    });
    expect(container.textContent).toContain('Alpha');
    expect(container.textContent).toContain('99.5');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img[onerror]')).toBeNull();
    expect((window as unknown as { __realXlsxPwned?: boolean }).__realXlsxPwned).toBeUndefined();
  });

  it('renders a newly created blank .docx cleanly inside the sandboxed preview iframe', async () => {
    const bytes = await buildEmptyDocxBytes();
    stubDownloadFetch(bytes);
    const { container } = render(
      <OfficePreview srcUrl="https://example.test/blank.docx" mimeType={DOCX_MIME} path="/docs/blank.docx" />,
    );

    await waitFor(() => {
      const frame = container.querySelector('iframe[data-testid="docx-preview-frame"]');
      expect(frame).toBeTruthy();
      expect(frame?.getAttribute('sandbox')).toBe('');
    }, { timeout: 5000 });
    expect(container.textContent).not.toContain('DOCX preview failed');
  });
});
