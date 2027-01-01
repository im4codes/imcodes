/**
 * OfficePreview — embedded ONLYOFFICE Document Server viewer/collaborative editor
 * with automatic fallback to lazy-loaded local previewers (PDF, DOCX, XLSX).
 */
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ApiError,
  buildOnlyOfficeDocWsUrl,
  downloadCloudDocApi,
  fetchCloudDocOnlyOfficeConfig,
  releaseCloudDocEditorSession,
  fetchCloudDocState,
  fetchOnlyOfficeConfig,
  fetchServerDocState,
  mintCloudDocDownloadUrl,
  requestOnlyOfficeDocWsTicket,
  type OnlyOfficeConfigResponse,
} from '../api.js';
import { GLOBAL_TASK_MODE_MSG, type CloudDocLiveOpEvent } from '@shared/global-task-mode.js';
import { globalTaskModeStore } from '../global-task-mode-store.js';
import { loadOnlyOfficeScript } from '../onlyoffice-preload.js';
import { isMobileOnlyOfficeViewport, subscribeOnlyOfficeViewportChange } from '../onlyoffice-viewport.js';
import { observeOnlyOfficeEditorHostGeometry, syncOnlyOfficeEditorHostGeometry } from '../onlyoffice-zoom.js';
import { isFileUploadCanceled } from '../download-destination.js';
import { PdfLocalPreview as PdfPreview, getPdfWorkerSrc } from './PdfLocalPreview.js';
import { NativePdfPreviewHost } from './NativePdfPreviewHost.js';
import { installIframeZoomGuard } from '../cloud-docs-zoom-guard.js';
import { useCloudDocsZoomGuardRef } from '../hooks/useCloudDocsZoomGuardRef.js';
import { HTML_PREVIEW_SANDBOX } from '@shared/html-preview.js';
import { CLOUD_DOC_ERROR_CODES } from '@shared/cloud-docs.js';
import { isOnlyOfficePdfDocument, normalizeOnlyOfficeClientEditorConfig } from '@shared/onlyoffice-service.js';
import { createSafeHtmlPreviewDocument } from '../util/html-safe-preview.js';
import { OFFSCREEN_HIDE_STYLE, teardownHostIframesWithSettled, teardownIframeElement, useHostIframesTeardownRef, useIframeTeardownRef, useImperativeIframeHost } from '../util/iframe-teardown.js';

export { loadOnlyOfficeScript };
export { isMobileOnlyOfficeViewport };
export { observeOnlyOfficeEditorHostGeometry, syncOnlyOfficeEditorHostGeometry };
export { getPdfWorkerSrc };
export const COLLABORA_LOAD_TIMEOUT_MS = 15_000;
export const COLLABORA_MOBILE_UI_DEFAULTS =
  'UIMode=compact;TextRuler=false;TextSidebar=false;SpreadsheetSidebar=false;PresentationSidebar=false;TextStatusbar=false;SpreadsheetStatusbar=false;PresentationStatusbar=false';

export interface OfficePreviewEmbeddedControlsState {
  canEdit: boolean;
  mode: 'view' | 'edit';
  engine?: OnlyOfficeConfigResponse['engine'];
  canFallbackLocal: boolean;
  canOpenInOnlyOffice?: boolean;
  isFullscreen: boolean;
  allowDownload?: boolean;
  downloadUrl?: string;
  downloadFileName?: string;
  hasDownloadAction?: boolean;
}

export interface OfficePreviewControlsHandle {
  toggleFullscreen: () => void;
  fallbackLocal: () => void;
  openInOnlyOffice?: () => void;
  triggerDownload?: () => void;
  setMode?: (nextMode: 'view' | 'edit') => void;
}
export const COLLABORA_RELOAD_UNMOUNT_WAIT_MS = 400;
export const COLLABORA_VIEWPORT_CAPTURE_TIMEOUT_MS = 250;
export const COLLABORA_VIEWPORT_RESTORE_TIMEOUT_MS = 400;
export const ONLYOFFICE_VIEWPORT_CAPTURE_TIMEOUT_MS = 250;
export const ONLYOFFICE_VIEWPORT_RESTORE_TIMEOUT_MS = 250;
export const WOPI_TOKEN_REFRESH_SKEW_MS = 30_000;

export function isCollaboraWopiTokenExpired(
  config: OnlyOfficeConfigResponse | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!config || config.engine !== 'collabora') return false;
  const ttl = config.wopiAccessTokenTtl;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl)) return false;
  return ttl <= nowMs + WOPI_TOKEN_REFRESH_SKEW_MS;
}

export interface CollaboraViewportSnapshot {
  kind: 'collabora';
  scrollTop: number;
  scrollLeft: number;
  scrollHeight?: number;
  scrollRatioY?: number;
  scrollRatioX?: number;
  zoom?: number;
  zoomPercent?: number;
  pageIndex?: number;
  pageCount?: number;
  sheetIndex?: number;
  sheetName?: string;
  cellRef?: string;
  slideIndex?: number;
}

export interface OnlyOfficeViewportSnapshot {
  kind: 'onlyoffice';
  sheetName?: string;
  cellRef?: string;
  slideIndex?: number;
  zoomPercent?: number;
}

export type EditorViewportSnapshot = CollaboraViewportSnapshot | OnlyOfficeViewportSnapshot;

interface EditorSlotEntry {
  slotKey: number;
  config: OnlyOfficeConfigResponse;
  viewportToRestore?: EditorViewportSnapshot | null;
  stagingGeneration?: number;
  targetRevision?: LoadedDocRevision | null;
}

function nextViewportRequestId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export type OfficeEditSyncState = 'clean' | 'dirty' | 'syncing_to_server' | 'unknown';

export interface LoadedDocRevision {
  docVersion?: number;
  saveSeq?: number;
  contentSha256?: string;
  activeKey?: string;
}

function decodeDocVersionFromDocToken(docToken: string | undefined): number | null {
  if (typeof docToken !== 'string' || !docToken) return null;
  const parts = docToken.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(atob(padded)) as { docVersion?: unknown };
    return typeof json.docVersion === 'number' && Number.isFinite(json.docVersion)
      ? json.docVersion
      : null;
  } catch {
    return null;
  }
}

export function nextEditSyncStateOnEditorChange(
  current: OfficeEditSyncState,
  modified: boolean,
  engine: 'onlyoffice' | 'collabora' = 'onlyoffice',
): OfficeEditSyncState {
  if (modified) return 'dirty';
  if (engine === 'collabora') return 'clean';
  if (current === 'dirty' || current === 'syncing_to_server' || current === 'unknown') {
    return 'syncing_to_server';
  }
  return current;
}

export function hasExternalDocRevisionChanged(
  loaded: LoadedDocRevision | null,
  remote: LoadedDocRevision,
): boolean {
  if (!loaded) return false;
  if (
    typeof remote.docVersion === 'number'
    && typeof loaded.docVersion === 'number'
    && remote.docVersion !== loaded.docVersion
  ) {
    return true;
  }
  if (
    typeof remote.saveSeq === 'number'
    && typeof loaded.saveSeq === 'number'
    && remote.saveSeq !== loaded.saveSeq
  ) {
    return true;
  }
  if (remote.contentSha256 && loaded.contentSha256 && remote.contentSha256 !== loaded.contentSha256) {
    return true;
  }
  return false;
}

export function isActiveEditorHostDescendantSource(
  source: MessageEventSource | null,
  hostEl: HTMLDivElement | null,
): boolean {
  if (!source || !hostEl) return false;
  const frames = hostEl.querySelectorAll('iframe');
  const frameWins = new Set<Window>();
  for (let i = 0; i < frames.length; i += 1) {
    const win = frames[i]?.contentWindow;
    if (win) frameWins.add(win);
  }
  if (frameWins.size === 0) return false;
  const srcWin = source as Window;
  if (frameWins.has(srcWin)) return true;
  let cur: Window | null = srcWin;
  for (let depth = 0; depth < 6 && cur; depth += 1) {
    try {
      const parent: Window | null = cur.parent;
      if (!parent || parent === cur) break;
      if (frameWins.has(parent)) return true;
      cur = parent;
    } catch {
      break;
    }
  }
  return false;
}

export function formatCollaboraGoToCellTarget(sheetName: string, cellRef: string): string {
  const escapedSheet = sheetName.replace(/'/g, "''");
  return `$'${escapedSheet}'.${cellRef}`;
}

export interface OfficePreviewProps {
  /**
   * Chunked HTTP download URL for local fallback preview.
   * Optional when `serverId` is provided and ONLYOFFICE is active.
   */
  srcUrl?: string;
  /** MIME type (application/pdf, .../wordprocessingml.document, .../spreadsheetml.sheet). */
  mimeType: string;
  /** File path — used for display, extension detection, and ONLYOFFICE config lookup. */
  path: string;
  /** Target server ID — enables embedded ONLYOFFICE preview/collaborative editing when configured. */
  serverId?: string;
  /** Optional Cloud Doc ID — opens independent server-stored Cloud Document in ONLYOFFICE / fallback preview. */
  cloudDocId?: string;
  /** Optional external share token for external collaborator access. */
  shareToken?: string;
  /** Optional bound device token for device-locked external links. */
  deviceToken?: string;
  /** Optional session name for main/sub session-share coverage resolution. */
  sessionName?: string;
  /** Optional explicit companion account userId scoping API requests. */
  accountUserId?: string | null;
  /** Force read-only view mode (e.g., viewer session share). */
  readOnly?: boolean;
  /** Optional initial mode preference ('view' | 'edit'). */
  initialMode?: 'view' | 'edit';
  /** Optional controlled mode ('view' | 'edit'); falls back to internal state when omitted. */
  mode?: 'view' | 'edit';
  /** Callback notified when mode changes from toolbar controls. */
  onModeChange?: (mode: 'view' | 'edit') => void;
  /** Suppress the embedded `.office-preview-toolbar` on mobile viewports when hosted in a unified parent header (unless fullscreen). */
  hideToolbarOnMobile?: boolean;
  /** Callback reporting active embedded toolbar state to a unified parent header. */
  onEmbeddedControlsStateChange?: (state: OfficePreviewEmbeddedControlsState | null) => void;
  /** Optional handle allowing a unified parent header to invoke fullscreen/local-preview actions. */
  controlsHandleRef?: { current: OfficePreviewControlsHandle | null };
  /** Optional callback to open the document share dialog. */
  onOpenShare?: () => void;
  /** Fired once when an active ONLYOFFICE document finishes loading (`events.onDocumentReady`). */
  onOnlyOfficeOpened?: (info: { mode: 'view' | 'edit'; fileType?: string }) => void;
  /** Fired once when a native mobile PDF preview finishes loading without ONLYOFFICE. */
  onNativePreviewOpened?: (info: { mode: 'view'; fileType: 'pdf' }) => void;
  /** Unmount heavy preview/editor iframes while retaining cached metadata/srcDoc for fast resume. */
  offloaded?: boolean;
}

export function isPdfDocument(filePath: string, mimeType = ''): boolean {
  const lowerPath = filePath.toLowerCase();
  const safeMime = (mimeType ?? '').toLowerCase();
  return isOnlyOfficePdfDocument({
    fileType: lowerPath.endsWith('.pdf') ? 'pdf' : undefined,
    documentType: safeMime === 'application/pdf' ? 'pdf' : undefined,
  });
}

function isDownloadForbiddenError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 403) return false;
  const code = CLOUD_DOC_ERROR_CODES.DOWNLOAD_FORBIDDEN;
  return (
    err.code === code
    || err.errorCode === code
    || err.message === code
    || err.message === `API 403: ${code}`
  );
}

async function fetchArrayBuffer(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, { credentials: 'include', signal });
  if (!res.ok) {
    const body = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    throw new ApiError(res.status, body || `HTTP ${res.status}`);
  }
  return res.arrayBuffer();
}

export function isLocallyPreviewableFormat(filePath: string, mimeType = ''): boolean {
  const lowerPath = filePath.toLowerCase();
  const safeMime = (mimeType ?? '').toLowerCase();
  if (safeMime === 'application/pdf' || lowerPath.endsWith('.pdf')) return true;
  if (safeMime.includes('wordprocessingml') || lowerPath.endsWith('.docx')) return true;
  if (
    safeMime.includes('spreadsheetml')
    || safeMime === 'text/csv'
    || lowerPath.endsWith('.xlsx')
    || lowerPath.endsWith('.xls')
    || lowerPath.endsWith('.csv')
    || lowerPath.endsWith('.ods')
  ) {
    return true;
  }
  if (
    safeMime.startsWith('text/')
    || lowerPath.endsWith('.md')
    || lowerPath.endsWith('.txt')
    || lowerPath.endsWith('.rtf')
  ) {
    return true;
  }
  return false;
}

const DOCX_BASE64_RASTER_MIMES: Array<[string, string]> = [
  ['iVBOR', 'image/png'],
  ['/9j/', 'image/jpeg'],
  ['R0lGOD', 'image/gif'],
  ['UklGR', 'image/webp'],
  ['Qk', 'image/bmp'],
  ['AAABAA', 'image/x-icon'],
  ['SUkq', 'image/tiff'],
  ['TU0A', 'image/tiff'],
];

/**
 * docx-preview reads embedded OOXML images from untyped ZIP Blobs via FileReader,
 * yielding `data:application/octet-stream;base64,...` or `data:;base64,...`.
 * Normalize recognized raster image payloads to `data:image/...` so the strict
 * preview sanitizer (`img src` requires `data:image/`) preserves legitimate figures.
 */
function normalizeDocxRasterImageSrc(src: string): string {
  const m = /^\s*data:(?:application\/octet-stream)?\s*;base64,([A-Za-z0-9+/=\s]+)$/i.exec(src);
  if (!m) return src;
  const payload = m[1].replace(/\s+/g, '');
  for (const [prefix, mime] of DOCX_BASE64_RASTER_MIMES) {
    if (payload.startsWith(prefix)) return `data:${mime};base64,${payload}`;
  }
  return src;
}

function DocxPreview({ data, offloaded }: { data: ArrayBuffer; offloaded?: boolean }) {
  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const iframeTeardownRef = useIframeTeardownRef();

  useEffect(() => {
    let cancelled = false;
    setSrcDoc(null);
    setError(null);
    (async () => {
      try {
        const docxPreview = await import('docx-preview');
        if (cancelled) return;
        const styleContainer = document.createElement('div');
        const bodyContainer = document.createElement('div');
        await docxPreview.renderAsync(data, bodyContainer, styleContainer, {
          ignoreWidth: true,
          ignoreHeight: true,
          ignoreFonts: true,
          inWrapper: true,
          renderAltChunks: false,
          useBase64URL: true,
        });
        if (cancelled) return;
        for (const img of bodyContainer.querySelectorAll('img')) {
          const src = img.getAttribute('src');
          if (src) {
            const normalized = normalizeDocxRasterImageSrc(src);
            if (normalized !== src) img.setAttribute('src', normalized);
          }
        }
        // Force all docx-preview wrapper sections to fill width
        const sections = bodyContainer.querySelectorAll('section');
        for (const s of sections) {
          (s as HTMLElement).style.width = '100%';
          (s as HTMLElement).style.maxWidth = '100%';
          (s as HTMLElement).style.padding = '12px';
          (s as HTMLElement).style.boxSizing = 'border-box';
        }
        const rawHtml = `<!doctype html><html><head><meta charset="utf-8">${styleContainer.innerHTML}</head><body>${bodyContainer.innerHTML}</body></html>`;
        const safe = createSafeHtmlPreviewDocument(rawHtml, { maxBytes: 16 * 1024 * 1024 });
        if (!cancelled) {
          if (safe.status === 'ok') {
            setSrcDoc(safe.srcDoc);
          } else if (safe.status === 'too-large') {
            setError(`DOCX preview exceeds maximum size (${safe.maxBytes} bytes)`);
          } else {
            setError('DOCX preview failed');
          }
        }
      } catch (e) {
        if (!cancelled) setError(`DOCX preview failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return () => { cancelled = true; };
  }, [data]);

  if (error) return <div style={{ color: 'var(--light-danger, #f87171)', padding: 12 }}>{error}</div>;
  if (!srcDoc) return <div style={{ padding: 12, color: 'var(--light-text-muted, #64748b)' }}>Loading...</div>;
  if (offloaded) {
    return (
      <div
        data-testid="docx-preview-offloaded"
        aria-hidden="true"
        style={{ width: '100%', height: '100%', minHeight: 360 }}
      />
    );
  }
  return (
    <iframe
      ref={iframeTeardownRef}
      data-testid="docx-preview-frame"
      title="DOCX Preview"
      sandbox={HTML_PREVIEW_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      style={{ width: '100%', height: '100%', minHeight: 360, border: 'none', background: '#fff', borderRadius: 4, display: 'block' }}
    />
  );
}

const XLSX_REF_RE = /^\$?[A-Z]{1,3}\$?[1-9]\d*(?::\$?[A-Z]{1,3}\$?[1-9]\d*)?$/i;

function isValidXlsxSheetRef(ref: unknown): ref is string {
  return typeof ref === 'string' && XLSX_REF_RE.test(ref.trim());
}

function hasXlsxSheetCellData(sheet: Record<string, unknown>): boolean {
  if (Array.isArray(sheet)) {
    return sheet.some((row) => Array.isArray(row) && row.some((cell) => cell != null));
  }
  return Object.keys(sheet).some((key) => !key.startsWith('!'));
}

function pickPreviewableXlsxSheet(
  wb: { SheetNames?: unknown; Sheets?: Record<string, unknown> } | null | undefined,
): Record<string, unknown> | null {
  if (!wb || !Array.isArray(wb.SheetNames) || wb.SheetNames.length === 0 || !wb.Sheets) return null;
  let firstValidRefSheet: Record<string, unknown> | null = null;
  for (const name of wb.SheetNames) {
    if (typeof name !== 'string') continue;
    const candidate = wb.Sheets[name];
    if (!candidate || typeof candidate !== 'object') continue;
    const sheet = candidate as Record<string, unknown>;
    if (!isValidXlsxSheetRef(sheet['!ref'])) continue;
    if (hasXlsxSheetCellData(sheet)) return sheet;
    if (!firstValidRefSheet) firstValidRefSheet = sheet;
  }
  return firstValidRefSheet;
}

function XlsxPreview({ data }: { data: ArrayBuffer }) {
  const { t } = useTranslation();
  const [html, setHtml] = useState<string | null>(null);
  const [isEmpty, setIsEmpty] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    setIsEmpty(false);
    setError(null);
    (async () => {
      try {
        const [XLSX, { default: DOMPurify }] = await Promise.all([
          import('xlsx'),
          import('dompurify'),
        ]);
        const wb = XLSX.read(data, { type: 'array' });
        const sheet = pickPreviewableXlsxSheet(wb);
        if (!sheet) {
          if (!cancelled) setIsEmpty(true);
          return;
        }
        // `sheet_to_html` builds markup out of attacker-controlled cell text and
        // the result is injected with dangerouslySetInnerHTML below, so it is a
        // direct XSS sink for any spreadsheet a user opens. The npm `xlsx`
        // package is frozen at 0.18.5 (SheetJS publishes fixes only on its own
        // CDN), so the escaping upstream cannot be relied on — sanitize here.
        const tableHtml = DOMPurify.sanitize(
          XLSX.utils.sheet_to_html(sheet, { editable: false }),
          { USE_PROFILES: { html: true } },
        );
        if (!cancelled) {
          if (!tableHtml.trim()) {
            setIsEmpty(true);
          } else {
            setHtml(tableHtml);
          }
        }
      } catch (e) {
        if (!cancelled) setError(`XLSX preview failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return () => { cancelled = true; };
  }, [data]);

  if (error) return <div style={{ color: 'var(--light-danger, #f87171)', padding: 12 }}>{error}</div>;
  if (isEmpty) {
    return (
      <div
        data-testid="xlsx-preview-empty"
        style={{
          padding: 24,
          textAlign: 'center',
          color: 'var(--light-text-muted, #64748b)',
          background: '#fff',
          borderRadius: 4,
          fontSize: 13,
        }}
      >
        {t('office_preview.empty_sheet', 'This spreadsheet is empty')}
      </div>
    );
  }
  if (html === null) return <div style={{ padding: 12, color: 'var(--light-text-muted, #64748b)' }}>Loading...</div>;
  return (
    <div
      style={{ overflow: 'auto', padding: '8px', background: '#fff', color: '#000', borderRadius: 4, fontSize: 12 }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function PreviewEyeIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EditDocIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function ShareOutlineIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.6 13.5 6.8 4" />
      <path d="m15.4 6.5-6.8 4" />
    </svg>
  );
}

function DownloadOutlineIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m7 10 5 5 5-5" />
      <path d="M12 15V3" />
    </svg>
  );
}

function LocalViewIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M8 8h8" />
      <path d="M8 12h8" />
      <path d="M8 16h5" />
    </svg>
  );
}

function FullscreenEnterIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v3" />
      <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

function FullscreenExitIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 14h4v4" />
      <path d="M20 10h-4V6" />
      <path d="M14 20v-4h4" />
      <path d="M10 4v4H6" />
    </svg>
  );
}

function RetryIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function extractCollaboraOpIdFromRespValues(values: Record<string, unknown> | null): string | null {
  if (!values) return null;
  for (const key of ['OpId', 'opId', 'RequestId', 'requestId'] as const) {
    const raw = values[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  for (const key of ['ExtendedData', 'extendedData'] as const) {
    const raw = values[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { imcodesOpId?: unknown };
        if (typeof parsed.imcodesOpId === 'string' && parsed.imcodesOpId.trim()) {
          return parsed.imcodesOpId.trim();
        }
      } catch { /* ignore invalid json */ }
    }
    const kv = trimmed.match(/(?:^|[;\s,])imcodesOpId=([A-Za-z0-9_-]+)/);
    if (kv?.[1]) return kv[1];
  }
  return null;
}

export function resolveCollaboraFormAction(collaboraUrl: string, restorePending: boolean): string {
  if (!restorePending) return collaboraUrl;
  try {
    const baseOrigin = typeof window !== 'undefined' && window.location ? window.location.origin : 'https://im.invalid';
    const parsed = new URL(collaboraUrl, baseOrigin);
    parsed.searchParams.set('imcodes_restore_pending', '1');
    if (/^https?:\/\//i.test(collaboraUrl)) {
      return parsed.toString();
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const sep = collaboraUrl.includes('?') ? '&' : '?';
    return `${collaboraUrl}${sep}imcodes_restore_pending=1`;
  }
}

function OnlyOfficeEditorSlot({
  slot,
  isActive,
  isRetiring = false,
  onRetired,
  mode,
  onFallbackLocal,
  onAutoFallbackLocal,
  onOnlyOfficeOpened,
  onEditorReady,
  onEditorStateChange,
  onRequestRefreshFile,
  saveCollaboraOnReleaseRef,
  requestCollaboraSaveRef,
  canCaptureViewportRef,
  isEditorReadyRef,
  allocateEditorGeneration,
  onEditorGenerationChange,
  liveOpHandlerRef,
  onSendLiveAck,
  expectedRoomId: expectedRoomIdProp,
  expectedMountId,
  captureViewportRef,
  onStagingReady,
  onStagingFailed,
}: {
  slot: EditorSlotEntry;
  isActive: boolean;
  isRetiring?: boolean;
  onRetired?: () => void;
  mode: 'view' | 'edit';
  onFallbackLocal?: () => void;
  onAutoFallbackLocal?: (reason: string) => void;
  onOnlyOfficeOpened?: (info: { mode: 'view' | 'edit'; fileType?: string }) => void;
  onEditorReady?: () => void;
  onEditorStateChange?: (modified: boolean, engine: 'onlyoffice' | 'collabora') => void;
  onRequestRefreshFile?: () => void;
  saveCollaboraOnReleaseRef: { current: ((editorSessionToken: string) => boolean) | null };
  requestCollaboraSaveRef?: { current: ((opts?: { dontSaveIfUnmodified?: boolean }) => Promise<boolean>) | null };
  canCaptureViewportRef?: { current: (() => boolean) | null };
  isEditorReadyRef?: { current: (() => boolean) | null };
  allocateEditorGeneration?: () => number;
  onEditorGenerationChange?: (generation: number) => void;
  liveOpHandlerRef?: { current: ((event: CloudDocLiveOpEvent) => void) | null };
  onSendLiveAck?: (ack: { opId: string; editorGeneration: number; applied: boolean; reason?: string }) => void;
  expectedRoomId?: string;
  expectedMountId?: string;
  captureViewportRef?: { current: (() => Promise<EditorViewportSnapshot | null>) | null };
  onStagingReady?: (generation: number) => void;
  onStagingFailed?: (generation: number, reason: string) => void;
}) {
  const ooConfig = slot.config;
  const { t } = useTranslation();
  const holderIdRef = useRef(`onlyoffice-editor-${Math.random().toString(36).slice(2, 10)}`);
  const collaboraFrameNameRef = useRef(`collabora-frame-${Math.random().toString(36).slice(2, 10)}`);
  const collaboraIframeRef = useRef<HTMLIFrameElement>(null);
  const collaboraIframeHostRef = useImperativeIframeHost({
    name: collaboraFrameNameRef.current,
    title: t('office_preview.collabora_frame_title', 'Collabora Document Editor'),
    testId: isRetiring
      ? 'collabora-wopi-iframe-retiring'
      : (isActive ? 'collabora-wopi-iframe' : 'collabora-wopi-iframe-staging'),
    allow: 'clipboard-read; clipboard-write; fullscreen',
    styleText: 'width:100%;height:100%;border:none;display:block;',
    externalRef: collaboraIframeRef,
  });
  const collaboraFormRef = useRef<HTMLFormElement>(null);
  const slotRootRef = useRef<HTMLDivElement | null>(null);
  const slotRootTeardownRef = useHostIframesTeardownRef(slotRootRef);
  const editorInstanceRef = useRef<{ destroyEditor?: () => void } | null>(null);
  const editorGenerationRef = useRef(0);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive && !isRetiring;
  const onRetiredRef = useRef(onRetired);
  onRetiredRef.current = onRetired;
  const retiringStartedRef = useRef(false);
  useEffect(() => {
    if (!isRetiring || retiringStartedRef.current) return;
    retiringStartedRef.current = true;
    const dyingInstance = editorInstanceRef.current;
    editorInstanceRef.current = null;
    teardownHostIframesWithSettled(slotRootRef.current, () => {
      if (dyingInstance?.destroyEditor) {
        try { dyingInstance.destroyEditor(); } catch { /* ignore */ }
      }
      onRetiredRef.current?.();
    });
  }, [isRetiring]);
  const readyFiredRef = useRef(false);
  const wasPromotedRef = useRef(isActive);
  const onOnlyOfficeOpenedRef = useRef(onOnlyOfficeOpened);
  onOnlyOfficeOpenedRef.current = onOnlyOfficeOpened;
  const onEditorReadyRef = useRef(onEditorReady);
  onEditorReadyRef.current = onEditorReady;
  const onEditorStateChangeRef = useRef(onEditorStateChange);
  onEditorStateChangeRef.current = onEditorStateChange;
  const onRequestRefreshFileRef = useRef(onRequestRefreshFile);
  onRequestRefreshFileRef.current = onRequestRefreshFile;
  const onEditorGenerationChangeRef = useRef(onEditorGenerationChange);
  onEditorGenerationChangeRef.current = onEditorGenerationChange;
  const allocateEditorGenerationRef = useRef(allocateEditorGeneration);
  allocateEditorGenerationRef.current = allocateEditorGeneration;
  const onAutoFallbackLocalRef = useRef(onAutoFallbackLocal);
  onAutoFallbackLocalRef.current = onAutoFallbackLocal;
  const onSendLiveAckRef = useRef(onSendLiveAck);
  onSendLiveAckRef.current = onSendLiveAck;
  const onStagingReadyRef = useRef(onStagingReady);
  onStagingReadyRef.current = onStagingReady;
  const onStagingFailedRef = useRef(onStagingFailed);
  onStagingFailedRef.current = onStagingFailed;
  const collaboraReadyRef = useRef(false);
  const collaboraRespWaitersRef = useRef<{
    uno: Map<string, (res: { ok: boolean; timedOut?: boolean; values?: Record<string, unknown> }) => void>;
    save: Map<string, (success: boolean) => void>;
    capture: Map<string, (snap: CollaboraViewportSnapshot | null) => void>;
    restore: Map<string, () => void>;
  }>({ uno: new Map(), save: new Map(), capture: new Map(), restore: new Map() });
  const ooPluginChannelRef = useRef<{
    source: MessageEventSource;
    origin: string;
    channelToken: string;
    generation: number;
    ready: boolean;
  } | null>(null);
  const ooLiveReadyWaitersRef = useRef<Set<() => void>>(new Set());
  const ooViewportWaitersRef = useRef<{
    capture: Map<string, (snap: OnlyOfficeViewportSnapshot | null) => void>;
    restore: Map<string, () => void>;
  }>({ capture: new Map(), restore: new Map() });
  const pendingOoLiveOpsRef = useRef<Map<string, (ack: { applied: boolean; reason?: string }) => void>>(new Map());
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [scriptError, setScriptError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const isCollabora = ooConfig.engine === 'collabora';
  const collaboraFormAction = ooConfig.collaboraUrl
    ? resolveCollaboraFormAction(
      ooConfig.collaboraUrl,
      slot.viewportToRestore?.kind === 'collabora',
    )
    : undefined;
  const resolvedDocumentType = ooConfig.documentType ?? ooConfig.config?.documentType;
  const resolvedFileType = ooConfig.fileType ?? ooConfig.config?.document?.fileType;
  const isCompactMobile = isMobileOnlyOfficeViewport();

  const sendCollaboraSaveAndWait = useCallback((
    opId: string,
    targetOrigin: string,
    opts?: { dontSaveIfUnmodified?: boolean },
  ): Promise<boolean> => {
    const frameWin = collaboraIframeRef.current?.contentWindow;
    if (!frameWin) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const waiter = (ok: boolean) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        collaboraRespWaitersRef.current.save.delete(opId);
        resolve(ok);
      };
      const timer = window.setTimeout(() => waiter(false), 4_000);
      collaboraRespWaitersRef.current.save.set(opId, waiter);
      try {
        frameWin.postMessage(
          JSON.stringify({
            MessageId: 'Action_Save',
            SendTime: Date.now(),
            Values: {
              DontTerminateEdit: true,
              DontSaveIfUnmodified: opts?.dontSaveIfUnmodified ?? false,
              ExtendedData: `imcodesOpId=${opId}`,
            },
          }),
          targetOrigin,
        );
      } catch {
        waiter(false);
      }
    });
  }, []);

  useEffect(() => {
    if (!liveOpHandlerRef || !isActive) return;
    let isActiveMount = true;
    const expectedKey = ooConfig.editorSessionKey ?? ooConfig.config?.document?.key ?? '';
    const expectedRoomId = (expectedRoomIdProp ?? ooConfig.editorRoomId ?? '').trim();
    const activeMountToken = expectedMountId ?? holderIdRef.current;
    const handler = (event: CloudDocLiveOpEvent) => {
      const sendAck = (applied: boolean, reason?: string) => {
        onSendLiveAckRef.current?.({
          opId: event.opId,
          editorGeneration: event.editorGeneration,
          applied,
          ...(reason ? { reason } : {}),
        });
      };

      const eventRoomId = typeof event.editorRoomId === 'string' ? event.editorRoomId.trim() : '';
      const currentRoomId = (expectedRoomIdProp ?? ooConfig.editorRoomId ?? '').trim();
      if (
        !isActiveMount
        || !expectedRoomId
        || !eventRoomId
        || eventRoomId !== expectedRoomId
        || eventRoomId !== currentRoomId
        || (expectedMountId && activeMountToken !== expectedMountId)
        || event.editorGeneration !== editorGenerationRef.current
        || modeRef.current !== 'edit'
        || (event.editorSessionKey && expectedKey && event.editorSessionKey !== expectedKey)
      ) {
        sendAck(false, 'rejected_before_apply');
        return;
      }

      if (ooConfig.engine === 'onlyoffice') {
        const ch = ooPluginChannelRef.current;
        if (!ch || !ch.ready || ch.generation !== event.editorGeneration) {
          sendAck(false, 'rejected_before_apply');
          return;
        }
        let settled = false;
        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          pendingOoLiveOpsRef.current.delete(event.opId);
          sendAck(false, 'plugin_ack_timeout');
        }, 8_000);
        pendingOoLiveOpsRef.current.set(event.opId, (ack) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          sendAck(ack.applied, ack.reason);
        });
        try {
          (ch.source as Window).postMessage(
            {
              type: 'oo_live_apply',
              channelToken: ch.channelToken,
              editorGeneration: ch.generation,
              opId: event.opId,
              sheetName: event.sheetName,
              cellRef: event.cellRef,
              value: event.value,
            },
            ch.origin,
          );
        } catch {
          pendingOoLiveOpsRef.current.delete(event.opId);
          window.clearTimeout(timer);
          settled = true;
          sendAck(false, 'rejected_before_apply');
        }
        return;
      }

      if (ooConfig.engine === 'collabora') {
        if (!ooConfig.l2Supported || !collaboraReadyRef.current || !ooConfig.collaboraUrl) {
          sendAck(false, 'rejected_before_apply');
          return;
        }
        const frameWin = collaboraIframeRef.current?.contentWindow;
        if (!frameWin) {
          sendAck(false, 'rejected_before_apply');
          return;
        }
        const targetOrigin = (() => {
          try {
            return new URL(ooConfig.collaboraUrl!, window.location.origin).origin;
          } catch {
            return window.location.origin;
          }
        })();

        const sendUnoAndWait = (commandName: string, opId: string, args: Record<string, unknown>) =>
          new Promise<{ ok: boolean; timedOut?: boolean; values?: Record<string, unknown> }>((resolve) => {
            const waiterKey = `${commandName}:${opId}`;
            let done = false;
            const timer = window.setTimeout(() => {
              if (done) return;
              done = true;
              collaboraRespWaitersRef.current.uno.delete(waiterKey);
              resolve({ ok: false, timedOut: true });
            }, 3_000);
            collaboraRespWaitersRef.current.uno.set(waiterKey, (res) => {
              if (done) return;
              done = true;
              window.clearTimeout(timer);
              resolve(res);
            });
            try {
              frameWin.postMessage(
                JSON.stringify({
                  MessageId: 'Send_UNO_Command',
                  SendTime: Date.now(),
                  Values: { Command: commandName, OpId: opId, Args: args },
                }),
                targetOrigin,
              );
            } catch {
              collaboraRespWaitersRef.current.uno.delete(waiterKey);
              window.clearTimeout(timer);
              done = true;
              resolve({ ok: false });
            }
          });

        const sendSaveAndWait = (opId: string) =>
          sendCollaboraSaveAndWait(opId, targetOrigin, { dontSaveIfUnmodified: false });

        void (async () => {
          if (!isActiveMount || expectedRoomId !== (expectedRoomIdProp ?? ooConfig.editorRoomId ?? '').trim()) {
            sendAck(false, 'rejected_before_apply');
            return;
          }
          const applyRes = await sendUnoAndWait('.uno:ImcodesLiveSetCell', event.opId, {
            TargetPoint: { type: 'string', value: formatCollaboraGoToCellTarget(event.sheetName, event.cellRef) },
            SheetName: { type: 'string', value: event.sheetName },
            CellRef: { type: 'string', value: event.cellRef },
            Value: { type: typeof event.value === 'number' ? 'double' : 'string', value: event.value },
            OpId: { type: 'string', value: event.opId },
          });
          if (!isActiveMount || event.editorGeneration !== editorGenerationRef.current) {
            sendAck(false, 'collabora_apply_uncertain');
            return;
          }
          const applyValues = applyRes.values ?? {};
          if (!applyRes.ok) {
            const explicitPreApply = typeof applyValues.reason === 'string' && (
              applyValues.reason === 'target_verification_failed'
              || applyValues.reason === 'missing_sheet'
              || applyValues.reason === 'invalid_range'
              || applyValues.reason === 'rejected_before_apply'
            );
            sendAck(false, (!applyRes.timedOut && explicitPreApply) ? String(applyValues.reason) : 'collabora_apply_uncertain');
            return;
          }
          const normalizeCell = (v: string) => v.replace(/\$/g, '').replace(/^\./, '').trim().toUpperCase();
          const verifiedSheet =
            typeof applyValues.VerifiedSheet === 'string' ? applyValues.VerifiedSheet
            : typeof applyValues.sheetName === 'string' ? applyValues.sheetName
            : typeof applyValues.SheetName === 'string' ? applyValues.SheetName
            : '';
          const verifiedCell =
            typeof applyValues.VerifiedCell === 'string' ? applyValues.VerifiedCell
            : typeof applyValues.cellRef === 'string' ? applyValues.cellRef
            : typeof applyValues.CellRef === 'string' ? applyValues.CellRef
            : '';
          if (
            !isActiveMount
            || !verifiedSheet
            || !verifiedCell
            || verifiedSheet !== event.sheetName
            || normalizeCell(verifiedCell) !== normalizeCell(event.cellRef)
          ) {
            sendAck(false, 'collabora_apply_uncertain');
            return;
          }
          const okSave = await sendSaveAndWait(event.opId);
          sendAck(okSave, okSave ? undefined : 'collabora_save_failed');
        })();
        return;
      }

      sendAck(false, 'rejected_before_apply');
    };
    liveOpHandlerRef.current = handler;
    return () => {
      isActiveMount = false;
      if (liveOpHandlerRef && liveOpHandlerRef.current === handler) {
        liveOpHandlerRef.current = null;
      }
    };
  }, [liveOpHandlerRef, isActive, ooConfig, expectedRoomIdProp, expectedMountId]);

  // Sync generation, save callback, and ready state cleanly when a staging slot promotes to active.
  useEffect(() => {
    if (!isActive || wasPromotedRef.current) return;
    wasPromotedRef.current = true;
    onEditorGenerationChangeRef.current?.(editorGenerationRef.current);
    if (isCollabora && readyFiredRef.current && ooConfig.collaboraUrl) {
      const targetOrigin = (() => {
        try {
          return new URL(ooConfig.collaboraUrl!, window.location.origin).origin;
        } catch {
          return window.location.origin;
        }
      })();
      const iframeEl = collaboraIframeRef.current;
      saveCollaboraOnReleaseRef.current = (editorSessionToken) => {
        if (ooConfig.editorSessionToken !== editorSessionToken) return false;
        const frameWindow = iframeEl?.contentWindow;
        if (!frameWindow || !readyFiredRef.current) return false;
        try {
          frameWindow.postMessage(JSON.stringify({
            MessageId: 'Action_Save',
            SendTime: Date.now(),
            Values: { DontTerminateEdit: true, DontSaveIfUnmodified: true },
          }), targetOrigin);
          return true;
        } catch {
          return false;
        }
      };
    }
    if (readyFiredRef.current) {
      onEditorReadyRef.current?.();
    }
  }, [isActive, isCollabora, ooConfig.collaboraUrl, ooConfig.editorSessionToken, saveCollaboraOnReleaseRef]);

  useEffect(() => {
    if (!isActive) return;
    const isReady = () => readyFiredRef.current;
    const canCapture = () => {
      if (isCollabora) {
        return Boolean(readyFiredRef.current && collaboraIframeRef.current?.contentWindow && ooConfig.collaboraUrl);
      }
      const ch = ooPluginChannelRef.current;
      return Boolean(ch && ch.ready && ch.generation === editorGenerationRef.current);
    };
    if (isEditorReadyRef) isEditorReadyRef.current = isReady;
    if (canCaptureViewportRef) canCaptureViewportRef.current = canCapture;
    return () => {
      if (isEditorReadyRef && isEditorReadyRef.current === isReady) isEditorReadyRef.current = null;
      if (canCaptureViewportRef && canCaptureViewportRef.current === canCapture) canCaptureViewportRef.current = null;
    };
  }, [isActive, isCollabora, ooConfig.collaboraUrl, isEditorReadyRef, canCaptureViewportRef]);

  useEffect(() => {
    if (!requestCollaboraSaveRef || !isActive || !isCollabora || !ooConfig.collaboraUrl) return;
    const targetOrigin = (() => {
      try {
        return new URL(ooConfig.collaboraUrl!, window.location.origin).origin;
      } catch {
        return window.location.origin;
      }
    })();
    const requestSave = (opts?: { dontSaveIfUnmodified?: boolean }): Promise<boolean> => {
      if (!readyFiredRef.current || !collaboraIframeRef.current?.contentWindow) {
        return Promise.resolve(false);
      }
      return sendCollaboraSaveAndWait(nextViewportRequestId('collab_save'), targetOrigin, opts);
    };
    requestCollaboraSaveRef.current = requestSave;
    return () => {
      if (requestCollaboraSaveRef.current === requestSave) {
        requestCollaboraSaveRef.current = null;
      }
    };
  }, [requestCollaboraSaveRef, isActive, isCollabora, ooConfig.collaboraUrl, sendCollaboraSaveAndWait]);

  useEffect(() => {
    if (!captureViewportRef || !isActive) return;
    const capture = (): Promise<EditorViewportSnapshot | null> => {
      if (isCollabora) {
        const frameWin = collaboraIframeRef.current?.contentWindow;
        if (!readyFiredRef.current || !frameWin || !ooConfig.collaboraUrl) {
          return Promise.resolve(null);
        }
        const targetOrigin = (() => {
          try {
            return new URL(ooConfig.collaboraUrl!, window.location.origin).origin;
          } catch {
            return window.location.origin;
          }
        })();
        const requestId = nextViewportRequestId('collab_cap');
        return new Promise<EditorViewportSnapshot | null>((resolve) => {
          let done = false;
          const timer = window.setTimeout(() => {
            if (done) return;
            done = true;
            collaboraRespWaitersRef.current.capture.delete(requestId);
            resolve(null);
          }, COLLABORA_VIEWPORT_CAPTURE_TIMEOUT_MS);
          collaboraRespWaitersRef.current.capture.set(requestId, (snap) => {
            if (done) return;
            done = true;
            window.clearTimeout(timer);
            resolve(snap);
          });
          try {
            frameWin.postMessage({ type: 'imcodes_capture_viewport', requestId }, targetOrigin);
          } catch {
            if (!done) {
              done = true;
              window.clearTimeout(timer);
              collaboraRespWaitersRef.current.capture.delete(requestId);
              resolve(null);
            }
          }
        });
      }

      const ch = ooPluginChannelRef.current;
      if (!ch || !ch.ready || ch.generation !== editorGenerationRef.current) {
        return Promise.resolve(null);
      }
      const requestId = nextViewportRequestId('oo_cap');
      return new Promise<EditorViewportSnapshot | null>((resolve) => {
        let done = false;
        const timer = window.setTimeout(() => {
          if (done) return;
          done = true;
          ooViewportWaitersRef.current.capture.delete(requestId);
          resolve(null);
        }, ONLYOFFICE_VIEWPORT_CAPTURE_TIMEOUT_MS);
        ooViewportWaitersRef.current.capture.set(requestId, (snap) => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          resolve(snap);
        });
        try {
          (ch.source as Window).postMessage(
            {
              type: 'oo_live_capture_viewport',
              channelToken: ch.channelToken,
              editorGeneration: ch.generation,
              requestId,
            },
            ch.origin,
          );
        } catch {
          if (!done) {
            done = true;
            window.clearTimeout(timer);
            ooViewportWaitersRef.current.capture.delete(requestId);
            resolve(null);
          }
        }
      });
    };
    captureViewportRef.current = capture;
    return () => {
      if (captureViewportRef.current === capture) {
        captureViewportRef.current = null;
      }
    };
  }, [captureViewportRef, isActive, isCollabora, ooConfig.collaboraUrl]);

  useEffect(() => {
    setScriptError(null);
  }, [ooConfig]);

  useEffect(() => {
    if (!isCollabora || isRetiring || scriptError) return;
    const collaboraUrl = ooConfig.collaboraUrl;
    const accessToken = ooConfig.wopiAccessToken;
    if (!collaboraUrl || !accessToken) return;

    const generation = allocateEditorGenerationRef.current
      ? allocateEditorGenerationRef.current()
      : (editorGenerationRef.current + 1);
    editorGenerationRef.current = generation;
    if (isActiveRef.current) {
      onEditorGenerationChangeRef.current?.(generation);
    }
    collaboraReadyRef.current = false;
    readyFiredRef.current = false;
    let readyFired = false;
    let failedBeforeReady = false;
    let disposed = false;

    const targetOrigin = (() => {
      try {
        return new URL(collaboraUrl, window.location.origin).origin;
      } catch {
        return window.location.origin;
      }
    })();

    let loadTimer: number | null = null;
    const clearLoadTimer = () => {
      if (loadTimer !== null) {
        window.clearTimeout(loadTimer);
        loadTimer = null;
      }
    };

    const sendHostPostmessageReady = (frameWindow: Window | null | undefined) => {
      if (!frameWindow) return;
      frameWindow.postMessage(
        JSON.stringify({ MessageId: 'Host_PostmessageReady', SendTime: Date.now(), Values: {} }),
        targetOrigin,
      );
    };

    const failCollabora = (reason: string) => {
      if (disposed || editorGenerationRef.current !== generation || readyFired || failedBeforeReady) return;
      failedBeforeReady = true;
      clearLoadTimer();
      if (!isActiveRef.current && typeof slot.stagingGeneration === 'number') {
        onStagingFailedRef.current?.(slot.stagingGeneration, reason);
        return;
      }
      if (onAutoFallbackLocalRef.current) {
        onAutoFallbackLocalRef.current(reason);
      } else {
        setScriptError(reason);
      }
    };

    const restoreCollaboraViewport = (snap: CollaboraViewportSnapshot): Promise<void> => {
      const frameWin = collaboraIframeRef.current?.contentWindow;
      if (!frameWin || disposed) return Promise.resolve();
      const requestId = nextViewportRequestId('collab_res');
      return new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          collaboraRespWaitersRef.current.restore.delete(requestId);
          window.clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(finish, COLLABORA_VIEWPORT_RESTORE_TIMEOUT_MS);
        collaboraRespWaitersRef.current.restore.set(requestId, finish);
        try {
          frameWin.postMessage({ type: 'imcodes_restore_viewport', requestId, snapshot: snap }, targetOrigin);
        } catch {
          finish();
        }
      });
    };

    const onWindowMessage = (event: MessageEvent) => {
      if (disposed || editorGenerationRef.current !== generation || failedBeforeReady) return;
      if (event.origin !== targetOrigin) return;
      const frameWin = collaboraIframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin) return;
      let payload: unknown = event.data;
      if (typeof payload === 'string') {
        try {
          payload = JSON.parse(payload);
        } catch {
          return;
        }
      }
      if (!payload || typeof payload !== 'object') return;
      const record = payload as { MessageId?: unknown; Values?: unknown; type?: unknown; requestId?: unknown; snapshot?: unknown };
      if (record.type === 'imcodes_viewport_snapshot' && typeof record.requestId === 'string') {
        const resolver = collaboraRespWaitersRef.current.capture.get(record.requestId);
        if (resolver) {
          collaboraRespWaitersRef.current.capture.delete(record.requestId);
          const snap = record.snapshot && typeof record.snapshot === 'object'
            ? (record.snapshot as CollaboraViewportSnapshot)
            : null;
          resolver(snap ? { ...snap, kind: 'collabora' } : null);
        }
        return;
      }
      if (record.type === 'imcodes_viewport_restored' && typeof record.requestId === 'string') {
        const resolver = collaboraRespWaitersRef.current.restore.get(record.requestId);
        if (resolver) {
          collaboraRespWaitersRef.current.restore.delete(record.requestId);
          resolver();
        }
        return;
      }
      const values = record.Values && typeof record.Values === 'object'
        ? (record.Values as { Status?: unknown; error?: unknown; Modified?: unknown; CommandName?: unknown; success?: unknown })
        : null;
      if (record.MessageId === 'Send_UNO_Command_Resp' && typeof values?.CommandName === 'string') {
        const respOpId = extractCollaboraOpIdFromRespValues(values as Record<string, unknown>);
        if (!respOpId) return;
        const waiterKey = `${values.CommandName}:${respOpId}`;
        const resolver = collaboraRespWaitersRef.current.uno.get(waiterKey);
        if (resolver) {
          collaboraRespWaitersRef.current.uno.delete(waiterKey);
          resolver({
            ok: values.success === true,
            values: values as Record<string, unknown>,
          });
        }
        return;
      }
      if (record.MessageId === 'Action_Save_Resp') {
        const respOpId = extractCollaboraOpIdFromRespValues(values as Record<string, unknown> | null);
        if (!respOpId) return;
        const resolver = collaboraRespWaitersRef.current.save.get(respOpId);
        if (resolver) {
          collaboraRespWaitersRef.current.save.delete(respOpId);
          resolver(values?.success === true);
        }
        return;
      }
      if (record.MessageId === 'Doc_ModifiedStatus' && typeof values?.Modified === 'boolean') {
        if (isActiveRef.current) {
          onEditorStateChangeRef.current?.(values.Modified, 'collabora');
        }
        return;
      }
      if (readyFired) return;
      if (
        record.MessageId === 'App_LoadingStatus'
        && (values?.Status === 'Failed' || values?.Status === 'Timeout' || values?.Status === 'Frame_Blocked')
      ) {
        failCollabora(`Collabora editor ${String(values.Status)}`);
        return;
      }
      if (record.MessageId === 'App_LoadingStatus' && values?.Status === 'Frame_Ready') {
        try {
          sendHostPostmessageReady(frameWin);
        } catch {
          // Ignore cross-window errors on torn-down frames
        }
        return;
      }
      if (
        (record.MessageId === 'App_LoadingStatus' && values?.Status === 'Document_Loaded')
        || record.MessageId === 'Document_Loaded'
      ) {
        readyFired = true;
        readyFiredRef.current = true;
        collaboraReadyRef.current = true;
        clearLoadTimer();
        if (isMobileOnlyOfficeViewport()) {
          try {
            if (
              modeRef.current === 'edit'
              && resolvedDocumentType !== 'pdf'
              && (resolvedFileType ?? '').toLowerCase() !== 'pdf'
            ) {
              frameWin.postMessage(
                JSON.stringify({
                  MessageId: 'Action_ChangeUIMode',
                  SendTime: Date.now(),
                  Values: { Mode: 'classic' },
                }),
                targetOrigin,
              );
            }
          } catch {
            // Ignore cross-window errors on torn-down frames
          }
        }
        if (isActiveRef.current) {
          onEditorReadyRef.current?.();
          onOnlyOfficeOpenedRef.current?.({
            mode: modeRef.current,
            fileType: resolvedFileType,
          });
          const activeSnap = slot.viewportToRestore;
          if (activeSnap && activeSnap.kind === 'collabora') {
            void restoreCollaboraViewport(activeSnap);
          }
          return;
        }
        const stagingGen = slot.stagingGeneration;
        const snap = slot.viewportToRestore;
        if (typeof stagingGen === 'number') {
          if (snap && snap.kind === 'collabora') {
            void restoreCollaboraViewport(snap).then(() => {
              if (disposed || failedBeforeReady || editorGenerationRef.current !== generation) return;
              onStagingReadyRef.current?.(stagingGen);
            });
          } else {
            onStagingReadyRef.current?.(stagingGen);
          }
        }
      }
    };

    const iframeEl = collaboraIframeRef.current;
    if (isActiveRef.current) {
      saveCollaboraOnReleaseRef.current = (editorSessionToken) => {
        if (ooConfig.editorSessionToken !== editorSessionToken) return false;
        const frameWindow = iframeEl?.contentWindow;
        if (!frameWindow || !readyFired) return false;
        try {
          frameWindow.postMessage(JSON.stringify({
            MessageId: 'Action_Save',
            SendTime: Date.now(),
            Values: { DontTerminateEdit: true, DontSaveIfUnmodified: true },
          }), targetOrigin);
          return true;
        } catch {
          return false;
        }
      };
    }
    const onIframeLoad = () => {
      if (disposed || editorGenerationRef.current !== generation || failedBeforeReady) return;
      try {
        sendHostPostmessageReady(iframeEl?.contentWindow);
      } catch {
        // Ignore cross-window errors on torn-down frames
      }
    };

    window.addEventListener('message', onWindowMessage);
    iframeEl?.addEventListener('load', onIframeLoad);
    loadTimer = window.setTimeout(() => {
      failCollabora('Collabora editor load timed out');
    }, COLLABORA_LOAD_TIMEOUT_MS);

    try {
      if (!collaboraFormRef.current) {
        throw new Error('Collabora WOPI form element missing');
      }
      collaboraFormRef.current.submit();
    } catch (err) {
      failCollabora(err instanceof Error ? err.message : String(err));
    }

    return () => {
      disposed = true;
      collaboraReadyRef.current = false;
      for (const resolve of collaboraRespWaitersRef.current.uno.values()) resolve({ ok: false, timedOut: true });
      collaboraRespWaitersRef.current.uno.clear();
      for (const resolve of collaboraRespWaitersRef.current.save.values()) resolve(false);
      collaboraRespWaitersRef.current.save.clear();
      for (const resolve of collaboraRespWaitersRef.current.capture.values()) resolve(null);
      collaboraRespWaitersRef.current.capture.clear();
      for (const resolve of collaboraRespWaitersRef.current.restore.values()) resolve();
      collaboraRespWaitersRef.current.restore.clear();
      clearLoadTimer();
      window.removeEventListener('message', onWindowMessage);
      iframeEl?.removeEventListener('load', onIframeLoad);
      teardownIframeElement(iframeEl);
      if (isActiveRef.current) {
        saveCollaboraOnReleaseRef.current = null;
      }
    };
  }, [isCollabora, scriptError, ooConfig.collaboraUrl, ooConfig.wopiAccessToken, ooConfig.wopiAccessTokenTtl, ooConfig.editorSessionToken, resolvedFileType, retryCount, saveCollaboraOnReleaseRef]);

  useEffect(() => {
    if (isCollabora || isRetiring) return;
    const generation = allocateEditorGenerationRef.current
      ? allocateEditorGenerationRef.current()
      : (editorGenerationRef.current + 1);
    editorGenerationRef.current = generation;
    if (isActiveRef.current) {
      onEditorGenerationChangeRef.current?.(generation);
    }
    ooPluginChannelRef.current = null;
    readyFiredRef.current = false;
    let cancelled = false;
    let disposed = false;
    let readyFired = false;
    let failedBeforeReady = false;
    setScriptError(null);
    if (!ooConfig.config || !ooConfig.scriptUrl) return;

    const expectedDocumentKey = ooConfig.editorSessionKey ?? ooConfig.config?.document?.key ?? '';
    const allowedOrigins = new Set<string>();
    if (typeof window !== 'undefined' && window.location?.origin) {
      allowedOrigins.add(window.location.origin);
    }
    if (ooConfig.fileUrl && typeof window !== 'undefined') {
      try {
        allowedOrigins.add(new URL(ooConfig.fileUrl, window.location.origin).origin);
      } catch { /* ignore */ }
    }

    const waitForPluginReady = (): Promise<boolean> => {
      const current = ooPluginChannelRef.current;
      if (current && current.ready && current.generation === generation) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let done = false;
        const onReady = () => {
          if (done) return;
          done = true;
          ooLiveReadyWaitersRef.current.delete(onReady);
          window.clearTimeout(timer);
          resolve(!cancelled && !disposed);
        };
        const timer = window.setTimeout(() => {
          if (done) return;
          done = true;
          ooLiveReadyWaitersRef.current.delete(onReady);
          resolve(false);
        }, ONLYOFFICE_VIEWPORT_RESTORE_TIMEOUT_MS);
        ooLiveReadyWaitersRef.current.add(onReady);
      });
    };

    const restoreOnlyOfficeViewport = async (snap: OnlyOfficeViewportSnapshot): Promise<void> => {
      if (!snap.sheetName && typeof snap.slideIndex !== 'number' && typeof snap.zoomPercent !== 'number') return;
      const ready = await waitForPluginReady();
      if (!ready || cancelled || disposed) return;
      const ch = ooPluginChannelRef.current;
      if (!ch || !ch.ready || ch.generation !== generation) return;
      const requestId = nextViewportRequestId('oo_res');
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          ooViewportWaitersRef.current.restore.delete(requestId);
          window.clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(finish, ONLYOFFICE_VIEWPORT_RESTORE_TIMEOUT_MS);
        ooViewportWaitersRef.current.restore.set(requestId, finish);
        try {
          (ch.source as Window).postMessage(
            {
              type: 'oo_live_restore_viewport',
              channelToken: ch.channelToken,
              editorGeneration: ch.generation,
              requestId,
              snapshot: snap,
            },
            ch.origin,
          );
        } catch {
          finish();
        }
      });
    };

    const onPluginMessage = (event: MessageEvent) => {
      if (cancelled || disposed || editorGenerationRef.current !== generation) return;
      if (!allowedOrigins.has(event.origin)) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (
        msg.type !== 'oo_live_hello'
        && msg.type !== 'oo_live_ready'
        && msg.type !== 'oo_live_ack'
        && msg.type !== 'oo_live_viewport_snapshot'
        && msg.type !== 'oo_live_viewport_restored'
      ) {
        return;
      }
      if (!isActiveEditorHostDescendantSource(event.source, slotRootRef.current)) return;

      if (msg.type === 'oo_live_hello') {
        const msgDocKey = typeof msg.documentKey === 'string' ? msg.documentKey : '';
        if (!expectedDocumentKey || msgDocKey !== expectedDocumentKey) return;
        const existing = ooPluginChannelRef.current;
        if (
          existing
          && existing.generation === generation
          && existing.source === event.source
          && existing.origin === event.origin
        ) {
          try {
            (event.source as Window).postMessage(
              {
                type: 'oo_live_bind',
                channelToken: existing.channelToken,
                editorGeneration: generation,
                documentKey: expectedDocumentKey,
              },
              event.origin,
            );
          } catch { /* ignore detached source */ }
          return;
        }
        const channelToken = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
        ooPluginChannelRef.current = {
          source: event.source!,
          origin: event.origin,
          channelToken,
          generation,
          ready: false,
        };
        try {
          (event.source as Window).postMessage(
            {
              type: 'oo_live_bind',
              channelToken,
              editorGeneration: generation,
              documentKey: expectedDocumentKey,
            },
            event.origin,
          );
        } catch { /* ignore detached source */ }
        return;
      }

      if (msg.type === 'oo_live_ready') {
        const ch = ooPluginChannelRef.current;
        if (
          !ch
          || ch.generation !== generation
          || ch.source !== event.source
          || msg.channelToken !== ch.channelToken
          || msg.editorGeneration !== generation
        ) {
          return;
        }
        const msgDocKey = typeof msg.documentKey === 'string' ? msg.documentKey : '';
        if (!expectedDocumentKey || msgDocKey !== expectedDocumentKey) return;
        ch.ready = true;
        for (const notifyReady of Array.from(ooLiveReadyWaitersRef.current)) {
          notifyReady();
        }
        return;
      }

      if (msg.type === 'oo_live_viewport_snapshot' || msg.type === 'oo_live_viewport_restored') {
        const ch = ooPluginChannelRef.current;
        if (
          !ch
          || !ch.ready
          || ch.generation !== generation
          || ch.source !== event.source
          || msg.channelToken !== ch.channelToken
          || msg.editorGeneration !== generation
        ) {
          return;
        }
        const reqId = typeof msg.requestId === 'string' ? msg.requestId : '';
        if (!reqId) return;
        if (msg.type === 'oo_live_viewport_snapshot') {
          const resolver = ooViewportWaitersRef.current.capture.get(reqId);
          if (resolver) {
            ooViewportWaitersRef.current.capture.delete(reqId);
            const rawSnap = msg.snapshot && typeof msg.snapshot === 'object'
              ? (msg.snapshot as OnlyOfficeViewportSnapshot)
              : null;
            resolver(rawSnap ? { ...rawSnap, kind: 'onlyoffice' } : null);
          }
        } else {
          const resolver = ooViewportWaitersRef.current.restore.get(reqId);
          if (resolver) {
            ooViewportWaitersRef.current.restore.delete(reqId);
            resolver();
          }
        }
        return;
      }

      if (msg.type === 'oo_live_ack') {
        const ch = ooPluginChannelRef.current;
        if (
          !ch
          || !ch.ready
          || ch.generation !== generation
          || ch.source !== event.source
          || msg.channelToken !== ch.channelToken
          || msg.editorGeneration !== generation
        ) {
          return;
        }
        const opId = typeof msg.opId === 'string' ? msg.opId : '';
        if (!opId) return;
        const applied = Boolean(msg.applied);
        const reason = typeof msg.reason === 'string' ? msg.reason : undefined;
        const waiter = pendingOoLiveOpsRef.current.get(opId);
        if (waiter) {
          pendingOoLiveOpsRef.current.delete(opId);
          waiter({ applied, reason });
        } else {
          onSendLiveAckRef.current?.({
            opId,
            editorGeneration: generation,
            applied,
            ...(reason ? { reason } : {}),
          });
        }
      }
    };
    window.addEventListener('message', onPluginMessage);

    (async () => {
      try {
        await loadOnlyOfficeScript(ooConfig.scriptUrl!);
        if (cancelled || disposed || editorGenerationRef.current !== generation) return;
        if (!window.DocsAPI?.DocEditor) {
          throw new Error('DocsAPI.DocEditor is unavailable');
        }
        if (editorInstanceRef.current?.destroyEditor) {
          const prevInstance = editorInstanceRef.current;
          editorInstanceRef.current = null;
          teardownHostIframesWithSettled(slotRootRef.current, () => {
            try { prevInstance.destroyEditor?.(); } catch { /* ignore */ }
          });
        }
        const rawConfig = ooConfig.config as unknown as Record<string, unknown>;
        const sanitizedConfig = normalizeOnlyOfficeClientEditorConfig(rawConfig, {
          fileType: ooConfig.fileType,
          documentType: ooConfig.documentType,
        });
        const existingEvents = (
          sanitizedConfig.events && typeof sanitizedConfig.events === 'object'
            ? sanitizedConfig.events
            : {}
        ) as Record<string, unknown>;
        const prevOnDocumentReady = typeof existingEvents.onDocumentReady === 'function'
          ? (existingEvents.onDocumentReady as (...args: unknown[]) => unknown)
          : undefined;
        const prevOnDocumentStateChange = typeof existingEvents.onDocumentStateChange === 'function'
          ? (existingEvents.onDocumentStateChange as (...args: unknown[]) => unknown)
          : undefined;
        const prevOnRequestRefreshFile = typeof existingEvents.onRequestRefreshFile === 'function'
          ? (existingEvents.onRequestRefreshFile as (...args: unknown[]) => unknown)
          : undefined;
        const prevOnError = typeof existingEvents.onError === 'function'
          ? (existingEvents.onError as (...args: unknown[]) => unknown)
          : undefined;

        let createdInstance: { destroyEditor?: () => void } | null = null;
        const isStaleInstance = () => (
          cancelled
          || disposed
          || editorGenerationRef.current !== generation
          || (createdInstance !== null && editorInstanceRef.current !== createdInstance)
        );
        const editorConfig: Record<string, unknown> = {
          ...sanitizedConfig,
          events: {
            ...existingEvents,
            onDocumentReady: (...args: unknown[]) => {
              const existingResult = prevOnDocumentReady?.(...args);
              if (isStaleInstance() || readyFired || failedBeforeReady) {
                return existingResult;
              }
              readyFired = true;
              readyFiredRef.current = true;
              if (isActiveRef.current) {
                onEditorReadyRef.current?.();
                onOnlyOfficeOpenedRef.current?.({
                  mode: modeRef.current,
                  fileType: ooConfig.config?.document?.fileType,
                });
                const activeSnap = slot.viewportToRestore;
                if (activeSnap && activeSnap.kind === 'onlyoffice') {
                  void restoreOnlyOfficeViewport(activeSnap);
                }
                return existingResult;
              }
              const stagingGen = slot.stagingGeneration;
              const snap = slot.viewportToRestore;
              if (typeof stagingGen === 'number') {
                if (snap && snap.kind === 'onlyoffice' && (snap.sheetName || typeof snap.slideIndex === 'number' || typeof snap.zoomPercent === 'number')) {
                  void restoreOnlyOfficeViewport(snap).then(() => {
                    if (isStaleInstance() || failedBeforeReady) return;
                    onStagingReadyRef.current?.(stagingGen);
                  });
                } else {
                  onStagingReadyRef.current?.(stagingGen);
                }
              }
              return existingResult;
            },
            onDocumentStateChange: (...args: unknown[]) => {
              const existingResult = prevOnDocumentStateChange?.(...args);
              if (!isStaleInstance() && isActiveRef.current) {
                const evt = args[0] as { data?: unknown } | boolean | undefined;
                const modified = typeof evt === 'boolean'
                  ? evt
                  : Boolean(evt && typeof evt === 'object' ? evt.data : evt);
                onEditorStateChangeRef.current?.(modified, 'onlyoffice');
              }
              return existingResult;
            },
            onRequestRefreshFile: (...args: unknown[]) => {
              const existingResult = prevOnRequestRefreshFile?.(...args);
              if (!isStaleInstance() && isActiveRef.current) {
                onRequestRefreshFileRef.current?.();
              }
              return existingResult;
            },
            onError: (...args: unknown[]) => {
              if (!readyFired) {
                failedBeforeReady = true;
                if (!isActiveRef.current && !isStaleInstance() && typeof slot.stagingGeneration === 'number') {
                  onStagingFailedRef.current?.(slot.stagingGeneration, 'ONLYOFFICE staging error');
                }
              }
              return prevOnError?.(...args);
            },
          },
        };
        const instance = new window.DocsAPI.DocEditor(
          holderIdRef.current,
          editorConfig,
        );
        createdInstance = instance;
        if (cancelled || disposed || editorGenerationRef.current !== generation) {
          teardownHostIframesWithSettled(slotRootRef.current, () => {
            if (instance?.destroyEditor) {
              try { instance.destroyEditor(); } catch { /* ignore */ }
            }
          });
          return;
        }
        editorInstanceRef.current = instance;
      } catch (err) {
        if (!cancelled && !disposed && editorGenerationRef.current === generation) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!isActiveRef.current && typeof slot.stagingGeneration === 'number') {
            onStagingFailedRef.current?.(slot.stagingGeneration, msg);
            return;
          }
          if (onAutoFallbackLocalRef.current) {
            onAutoFallbackLocalRef.current(msg);
          } else {
            setScriptError(msg);
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      disposed = true;
      window.removeEventListener('message', onPluginMessage);
      ooPluginChannelRef.current = null;
      for (const resolve of ooLiveReadyWaitersRef.current) resolve();
      ooLiveReadyWaitersRef.current.clear();
      for (const resolve of ooViewportWaitersRef.current.capture.values()) resolve(null);
      ooViewportWaitersRef.current.capture.clear();
      for (const resolve of ooViewportWaitersRef.current.restore.values()) resolve();
      ooViewportWaitersRef.current.restore.clear();
      for (const resolve of pendingOoLiveOpsRef.current.values()) {
        resolve({ applied: false, reason: 'editor_disposed' });
      }
      pendingOoLiveOpsRef.current.clear();
      const dyingInstance = editorInstanceRef.current;
      editorInstanceRef.current = null;
      teardownHostIframesWithSettled(slotRootRef.current, () => {
        if (dyingInstance?.destroyEditor) {
          try { dyingInstance.destroyEditor(); } catch { /* ignore */ }
        }
      });
    };
  }, [isCollabora, ooConfig, retryCount]);

  if (scriptError && isActive) {
    return (
      <div style={{ padding: 16, textAlign: 'center', color: 'var(--light-danger, #f87171)', width: '100%', height: '100%' }} data-testid="onlyoffice-script-error">
        <div style={{ marginBottom: 8 }}>{t('office_preview.onlyoffice_load_failed', 'ONLYOFFICE failed to load')}: {scriptError}</div>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
          {onFallbackLocal && (
            <button
              type="button"
              data-testid="onlyoffice-error-fallback-btn"
              onClick={onFallbackLocal}
              style={{ padding: '6px 14px', background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.08))', color: 'var(--light-text, #e2e8f0)', border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))', borderRadius: 4, cursor: 'pointer', fontSize: 12 }}
            >
              {t('office_preview.switch_local_preview', 'Use Local Preview')}
            </button>
          )}
          <button
            type="button"
            data-testid="onlyoffice-error-retry-btn"
            onClick={() => {
              setScriptError(null);
              setRetryCount((c) => c + 1);
            }}
            style={{ padding: '6px 14px', background: 'var(--light-bg-muted, #334155)', color: 'var(--light-text, #e2e8f0)', border: '1px solid var(--light-border, #475569)', borderRadius: 4, cursor: 'pointer', fontSize: 12 }}
          >
            {t('common.retry', 'Retry')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={slotRootTeardownRef}
      className={`office-preview-editor-slot${isActive ? ' is-active' : ' is-staging'}`}
      data-testid={isRetiring
        ? 'office-preview-slot-retiring'
        : (isActive ? 'office-preview-slot-active' : 'office-preview-slot-staging')}
      aria-hidden={isActive ? undefined : 'true'}
      style={isRetiring
        ? { ...OFFSCREEN_HIDE_STYLE, zIndex: -1 }
        : {
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            zIndex: isActive ? 2 : 1,
            opacity: isActive ? 1 : 0,
            pointerEvents: isActive ? 'auto' : 'none',
          }}
    >
      {isCollabora && ooConfig.collaboraUrl && ooConfig.wopiAccessToken ? (
        <div style={{ width: '100%', height: '100%' }}>
          <div ref={collaboraIframeHostRef} style={{ width: '100%', height: '100%' }} />
          <form
            ref={collaboraFormRef}
            method="POST"
            action={collaboraFormAction}
            target={collaboraFrameNameRef.current}
            data-testid={isActive ? 'collabora-wopi-form' : 'collabora-wopi-form-staging'}
            style={{ display: 'none' }}
          >
            <input type="hidden" name="access_token" value={ooConfig.wopiAccessToken} />
            {typeof ooConfig.wopiAccessTokenTtl === 'number' && (
              <input type="hidden" name="access_token_ttl" value={String(ooConfig.wopiAccessTokenTtl)} />
            )}
            {(ooConfig.collaboraUiDefaults || isCompactMobile) && (
              <input
                type="hidden"
                name="ui_defaults"
                value={ooConfig.collaboraUiDefaults || COLLABORA_MOBILE_UI_DEFAULTS}
              />
            )}
          </form>
        </div>
      ) : (
        <div
          id={holderIdRef.current}
          data-testid={isRetiring
            ? 'onlyoffice-editor-holder-retiring'
            : (isActive ? 'onlyoffice-editor-holder' : 'onlyoffice-editor-holder-staging')}
          style={{ width: '100%', height: '100%' }}
        />
      )}
    </div>
  );
}

function OnlyOfficeEmbeddedEditor({
  activeSlot,
  stagingSlot,
  mode,
  onModeChange,
  isFullscreen,
  onToggleFullscreen,
  onFallbackLocal,
  onAutoFallbackLocal,
  onOpenShare,
  onOnlyOfficeOpened,
  onEditorReady,
  onEditorStateChange,
  onRequestRefreshFile,
  saveCollaboraOnReleaseRef,
  requestCollaboraSaveRef,
  canCaptureViewportRef,
  isEditorReadyRef,
  allocateEditorGeneration,
  onEditorGenerationChange,
  liveOpHandlerRef,
  onSendLiveAck,
  expectedRoomId: expectedRoomIdProp,
  expectedMountId,
  externalUpdateBanner,
  onReloadLatest,
  onKeepEditing,
  downloadUrl,
  onDownload,
  hideToolbarOnMobile,
  onEmbeddedControlsStateChange,
  controlsHandleRef,
  captureViewportRef,
  onStagingReady,
  onStagingFailed,
  offloaded = false,
}: {
  activeSlot: EditorSlotEntry;
  stagingSlot: EditorSlotEntry | null;
  mode: 'view' | 'edit';
  onModeChange: (next: 'view' | 'edit') => void;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onFallbackLocal?: () => void;
  onAutoFallbackLocal?: (reason: string) => void;
  onOpenShare?: () => void;
  onOnlyOfficeOpened?: (info: { mode: 'view' | 'edit'; fileType?: string }) => void;
  onEditorReady?: () => void;
  onEditorStateChange?: (modified: boolean, engine: 'onlyoffice' | 'collabora') => void;
  onRequestRefreshFile?: () => void;
  saveCollaboraOnReleaseRef: { current: ((editorSessionToken: string) => boolean) | null };
  requestCollaboraSaveRef?: { current: ((opts?: { dontSaveIfUnmodified?: boolean }) => Promise<boolean>) | null };
  canCaptureViewportRef?: { current: (() => boolean) | null };
  isEditorReadyRef?: { current: (() => boolean) | null };
  allocateEditorGeneration?: () => number;
  onEditorGenerationChange?: (generation: number) => void;
  liveOpHandlerRef?: { current: ((event: CloudDocLiveOpEvent) => void) | null };
  onSendLiveAck?: (ack: { opId: string; editorGeneration: number; applied: boolean; reason?: string }) => void;
  expectedRoomId?: string;
  expectedMountId?: string;
  externalUpdateBanner?: boolean;
  onReloadLatest?: () => void;
  onKeepEditing?: () => void;
  downloadUrl?: string;
  onDownload?: () => void;
  hideToolbarOnMobile?: boolean;
  onEmbeddedControlsStateChange?: (state: OfficePreviewEmbeddedControlsState | null) => void;
  controlsHandleRef?: { current: OfficePreviewControlsHandle | null };
  captureViewportRef?: { current: (() => Promise<EditorViewportSnapshot | null>) | null };
  onStagingReady?: (generation: number) => void;
  onStagingFailed?: (generation: number, reason: string) => void;
  offloaded?: boolean;
}) {
  const { t } = useTranslation();
  const ooConfig = activeSlot.config;
  const editorWrapRef = useRef<HTMLDivElement | null>(null);
  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const prevLiveSlotsRef = useRef<EditorSlotEntry[]>([]);
  const retiringSlotsRef = useRef<Map<number, EditorSlotEntry>>(new Map());
  const [retiredSlotKeys, setRetiredSlotKeys] = useState<Set<number>>(() => new Set());
  const mountSeqRef = useRef(0);
  const prevOffloadedRef = useRef(offloaded);
  if (prevOffloadedRef.current && !offloaded) {
    mountSeqRef.current += 1;
  }
  prevOffloadedRef.current = offloaded;
  const activeKeyPrefix = mountSeqRef.current * 1_000_000;
  const liveSlots: Array<{ renderKey: number; slot: EditorSlotEntry; isActive: boolean }> = offloaded
    ? []
    : [
        { renderKey: activeKeyPrefix + activeSlot.slotKey, slot: activeSlot, isActive: true },
        ...(stagingSlot ? [{ renderKey: activeKeyPrefix + stagingSlot.slotKey, slot: stagingSlot, isActive: false }] : []),
      ];
  const liveKeys = new Set(liveSlots.map((item) => item.renderKey));
  for (const prev of prevLiveSlotsRef.current) {
    if (!liveKeys.has(prev.slotKey) && !retiringSlotsRef.current.has(prev.slotKey) && !retiredSlotKeys.has(prev.slotKey)) {
      retiringSlotsRef.current.set(prev.slotKey, prev);
    }
  }
  prevLiveSlotsRef.current = liveSlots.map((item) => ({ ...item.slot, slotKey: item.renderKey }));
  const retiringEntries = Array.from(retiringSlotsRef.current.entries())
    .filter(([k]) => !liveKeys.has(k) && !retiredSlotKeys.has(k));
  const embeddedRootRef = useCloudDocsZoomGuardRef<HTMLDivElement>();
  const resolvedDocumentType = ooConfig.documentType ?? ooConfig.config?.documentType;
  const resolvedFileType = ooConfig.fileType ?? ooConfig.config?.document?.fileType;
  const isCompactMobile = isMobileOnlyOfficeViewport();
  const isCompactHeight = typeof window !== 'undefined' && window.innerHeight > 0 && window.innerHeight <= 520;
  const hasFallbackLocal = Boolean(onFallbackLocal);
  const onEmbeddedControlsStateChangeRef = useRef(onEmbeddedControlsStateChange);
  onEmbeddedControlsStateChangeRef.current = onEmbeddedControlsStateChange;
  const onToggleFullscreenRef = useRef(onToggleFullscreen);
  onToggleFullscreenRef.current = onToggleFullscreen;
  const onFallbackLocalRef = useRef(onFallbackLocal);
  onFallbackLocalRef.current = onFallbackLocal;

  useEffect(() => {
    return observeOnlyOfficeEditorHostGeometry(editorWrapRef.current, editorHostRef.current);
  }, [isFullscreen]);

  useEffect(() => {
    return installIframeZoomGuard(editorHostRef.current);
  }, []);

  const canEdit =
    ooConfig.role === 'editor'
    && resolvedDocumentType !== 'pdf'
    && resolvedFileType !== 'pdf';
  const allowDownload = ooConfig.allowDownload;
  const effectiveDownloadUrl = downloadUrl || ooConfig.fileUrl || ooConfig.config?.document?.url;
  const downloadFileName = ooConfig.config?.document?.title || undefined;
  const hasDownloadAction = Boolean(onDownload);
  const onDownloadRef = useRef(onDownload);
  onDownloadRef.current = onDownload;
  const onModeChangeRef = useRef(onModeChange);
  onModeChangeRef.current = onModeChange;

  useEffect(() => {
    if (!controlsHandleRef) return;
    const handle: OfficePreviewControlsHandle = {
      toggleFullscreen: () => onToggleFullscreenRef.current(),
      fallbackLocal: () => onFallbackLocalRef.current?.(),
      triggerDownload: () => onDownloadRef.current?.(),
      setMode: (nextMode) => onModeChangeRef.current(nextMode),
    };
    controlsHandleRef.current = handle;
    return () => {
      if (controlsHandleRef.current === handle) {
        controlsHandleRef.current = null;
      }
    };
  }, [controlsHandleRef]);

  useEffect(() => {
    onEmbeddedControlsStateChangeRef.current?.({
      canEdit,
      mode,
      engine: ooConfig.engine,
      canFallbackLocal: hasFallbackLocal,
      isFullscreen,
      allowDownload,
      downloadUrl: effectiveDownloadUrl || undefined,
      downloadFileName,
      hasDownloadAction,
    });
    return () => {
      onEmbeddedControlsStateChangeRef.current?.(null);
    };
  }, [
    canEdit,
    mode,
    ooConfig.engine,
    hasFallbackLocal,
    isFullscreen,
    allowDownload,
    effectiveDownloadUrl,
    downloadFileName,
    hasDownloadAction,
  ]);
  const modeViewLabel = t('office_preview.mode_view', 'Preview');
  const modeEditLabel = t('office_preview.mode_edit', 'Co-Edit');
  const shareLabel = t('doc_share.share_button', 'Share & Permissions');
  const downloadLabel = t('office_preview.download', 'Download');
  const localPreviewLabel = t('office_preview.local_preview', 'Local Preview');
  const fullscreenLabel = isFullscreen
    ? t('office_preview.exit_fullscreen', 'Exit Fullscreen')
    : t('office_preview.fullscreen', 'Fullscreen');
  const showToolbar = !(hideToolbarOnMobile && isCompactMobile && !isFullscreen && Boolean(onEmbeddedControlsStateChange));
  const hideNonEssentialInMobileFullscreen = isFullscreen && isCompactMobile;
  const hideRolePillInMobileFullscreen = hideNonEssentialInMobileFullscreen && !canEdit;

  return (
    <div
      ref={embeddedRootRef}
      className={`office-preview-embedded${isFullscreen ? ' is-fullscreen' : ''}`}
      data-testid="onlyoffice-embedded-wrapper"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: isFullscreen ? undefined : '1 1 0',
        width: '100%',
        height: isFullscreen ? 'var(--vvh, 100%)' : '100%',
        maxHeight: isFullscreen ? 'var(--vvh, 100%)' : '100%',
        minHeight: isFullscreen ? 'var(--vvh, 100%)' : (isCompactMobile || isCompactHeight ? 0 : 480),
        overflow: 'hidden',
        boxSizing: isFullscreen ? 'border-box' : undefined,
        paddingTop: isFullscreen ? 'max(var(--sat, 0px), var(--safe-area-inset-top, 0px), env(safe-area-inset-top, 0px))' : undefined,
        paddingBottom: isFullscreen ? 'max(var(--sab, 0px), var(--safe-area-inset-bottom, 0px), env(safe-area-inset-bottom, 0px))' : undefined,
        position: isFullscreen ? 'fixed' : 'relative',
        inset: isFullscreen ? 0 : undefined,
        zIndex: isFullscreen ? 9999 : undefined,
        background: 'var(--light-bg, #080b10)',
      }}
    >
      {showToolbar && (
      <div
        className={`office-preview-toolbar${canEdit ? ' has-mode-toggle' : ''}`}
        data-testid="onlyoffice-toolbar"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '6px 12px',
          background: 'var(--light-bg-elevated, #14181f)',
          borderBottom: '1px solid var(--light-border, rgba(255, 255, 255, 0.09))',
          fontSize: 12,
          color: 'var(--light-text, #e2e8f0)',
          flexWrap: 'wrap',
          flexShrink: 0,
        }}
      >
        <div className="office-preview-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {!hideRolePillInMobileFullscreen && (
          <span
            className="office-preview-role-pill"
            style={{
              padding: '2px 8px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 600,
              background: canEdit ? 'var(--light-bg-active, #065f46)' : 'var(--light-bg-muted, #334155)',
              color: canEdit ? 'var(--light-success, #6ee7b7)' : 'var(--light-text-secondary, #cbd5e1)',
            }}
          >
            {canEdit
              ? t('office_preview.role_editor', 'Collaborative Editor')
              : t('office_preview.role_viewer', 'Read-only Viewer')}
          </span>
          )}
          {canEdit && (
            <div className="office-preview-mode-toggle" style={{ display: 'inline-flex', borderRadius: 4, overflow: 'hidden', border: '1px solid var(--light-border, #475569)' }}>
              <button
                type="button"
                className={`office-preview-mode-btn${mode === 'view' ? ' is-active' : ''}`}
                data-testid="onlyoffice-mode-view"
                aria-label={modeViewLabel}
                title={modeViewLabel}
                onClick={() => onModeChange('view')}
                style={{
                  padding: '3px 10px',
                  fontSize: 11,
                  border: 'none',
                  cursor: 'pointer',
                  background: mode === 'view' ? '#3b82f6' : 'transparent',
                  color: mode === 'view' ? '#fff' : 'var(--light-text-secondary, #cbd5e1)',
                }}
              >
                <span className="office-preview-btn-icon" aria-hidden="true"><PreviewEyeIcon /></span>
                <span className="office-preview-btn-label">{modeViewLabel}</span>
              </button>
              <button
                type="button"
                className={`office-preview-mode-btn${mode === 'edit' ? ' is-active' : ''}`}
                data-testid="onlyoffice-mode-edit"
                aria-label={modeEditLabel}
                title={modeEditLabel}
                onClick={() => onModeChange('edit')}
                style={{
                  padding: '3px 10px',
                  fontSize: 11,
                  border: 'none',
                  cursor: 'pointer',
                  background: mode === 'edit' ? '#3b82f6' : 'transparent',
                  color: mode === 'edit' ? '#fff' : 'var(--light-text-secondary, #cbd5e1)',
                }}
              >
                <span className="office-preview-btn-icon" aria-hidden="true"><EditDocIcon /></span>
                <span className="office-preview-btn-label">{modeEditLabel}</span>
              </button>
            </div>
          )}
        </div>
        <div className="office-preview-toolbar-actions" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {!hideNonEssentialInMobileFullscreen && onOpenShare && ooConfig.canManageShare && (
            <button
              type="button"
              className="office-preview-tool-btn is-primary"
              data-testid="onlyoffice-open-share"
              aria-label={shareLabel}
              title={shareLabel}
              onClick={onOpenShare}
              style={{
                padding: '3px 10px',
                background: '#2563eb',
                color: '#fff',
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              <span className="office-preview-btn-icon" aria-hidden="true"><ShareOutlineIcon /></span>
              <span className="office-preview-btn-label">{shareLabel}</span>
            </button>
          )}
          {!hideNonEssentialInMobileFullscreen && allowDownload && onDownload ? (
            <button
              type="button"
              className="office-preview-tool-btn"
              onClick={onDownload}
              data-testid="onlyoffice-download-link"
              aria-label={downloadLabel}
              title={downloadLabel}
              style={{
                padding: '3px 10px',
                background: 'var(--light-bg-muted, #334155)',
                color: 'var(--light-text, #e2e8f0)',
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              <span className="office-preview-btn-icon" aria-hidden="true"><DownloadOutlineIcon /></span>
              <span className="office-preview-btn-label">{downloadLabel}</span>
            </button>
          ) : !hideNonEssentialInMobileFullscreen && allowDownload && effectiveDownloadUrl ? (
            <a
              className="office-preview-tool-btn"
              href={effectiveDownloadUrl}
              download={ooConfig.config?.document?.title || true}
              data-testid="onlyoffice-download-link"
              aria-label={downloadLabel}
              title={downloadLabel}
              style={{
                padding: '3px 10px',
                background: 'var(--light-bg-muted, #334155)',
                color: 'var(--light-text, #e2e8f0)',
                textDecoration: 'none',
                borderRadius: 4,
                fontSize: 11,
              }}
            >
              <span className="office-preview-btn-icon" aria-hidden="true"><DownloadOutlineIcon /></span>
              <span className="office-preview-btn-label">{downloadLabel}</span>
            </a>
          ) : null}
          {!hideNonEssentialInMobileFullscreen && onFallbackLocal && (
            <button
              type="button"
              className="office-preview-tool-btn is-muted"
              data-testid="onlyoffice-fallback-btn"
              aria-label={localPreviewLabel}
              title={localPreviewLabel}
              onClick={onFallbackLocal}
              style={{
                padding: '3px 10px',
                background: 'transparent',
                color: 'var(--light-text-muted, #94a3b8)',
                border: '1px solid var(--light-border, #334155)',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              <span className="office-preview-btn-icon" aria-hidden="true"><LocalViewIcon /></span>
              <span className="office-preview-btn-label">{localPreviewLabel}</span>
            </button>
          )}
          <button
            type="button"
            className="office-preview-tool-btn"
            data-testid="onlyoffice-fullscreen-btn"
            aria-label={fullscreenLabel}
            title={fullscreenLabel}
            onClick={onToggleFullscreen}
            style={{
              padding: '3px 10px',
              background: 'var(--light-bg-muted, #334155)',
              color: 'var(--light-text, #e2e8f0)',
              border: 'none',
              borderRadius: 4,
              cursor: 'pointer',
              fontSize: 11,
            }}
          >
            <span className="office-preview-btn-icon" aria-hidden="true">
              {isFullscreen ? <FullscreenExitIcon /> : <FullscreenEnterIcon />}
            </span>
            <span className="office-preview-btn-label">{fullscreenLabel}</span>
          </button>
        </div>
      </div>
      )}
      <div
        ref={editorWrapRef}
        className="office-preview-editor-wrap"
        style={{ flex: '1 1 0', width: '100%', minWidth: 0, minHeight: isFullscreen || isCompactMobile || isCompactHeight ? 0 : 420, position: 'relative', overflow: 'hidden' }}
      >
        {externalUpdateBanner && (
          <div
            data-testid="office-preview-external-update-banner"
            role="status"
            style={{
              position: 'absolute',
              top: 8,
              right: 12,
              zIndex: 20,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 10px',
              borderRadius: 6,
              background: 'var(--light-bg-elevated, rgba(20, 24, 31, 0.94))',
              border: '1px solid var(--light-warn, #f59e0b)',
              color: 'var(--light-warn, #fef3c7)',
              fontSize: 12,
              boxShadow: 'var(--light-shadow-md, 0 4px 12px rgba(0, 0, 0, 0.35))',
            }}
          >
            <span>{t('office_preview.external_update_banner', 'Updated externally')}</span>
            {onReloadLatest && (
              <button
                type="button"
                data-testid="office-preview-reload-latest"
                onClick={onReloadLatest}
                style={{
                  padding: '3px 8px',
                  borderRadius: 4,
                  border: 'none',
                  background: '#f59e0b',
                  color: '#0f172a',
                  fontWeight: 600,
                  cursor: 'pointer',
                  fontSize: 11,
                }}
              >
                {t('office_preview.reload_latest', 'Reload Latest')}
              </button>
            )}
            {onKeepEditing && (
              <button
                type="button"
                data-testid="office-preview-keep-editing"
                onClick={onKeepEditing}
                style={{
                  padding: '3px 8px',
                  borderRadius: 4,
                  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))',
                  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.08))',
                  color: 'var(--light-text, #e2e8f0)',
                  cursor: 'pointer',
                  fontSize: 11,
                }}
              >
                {t('office_preview.keep_editing', 'Keep Editing')}
              </button>
            )}
          </div>
        )}
        <div
          ref={editorHostRef}
          className="office-preview-editor-host"
          data-testid="onlyoffice-editor-host"
        >
          {offloaded && (
            <div
              data-testid="office-preview-offloaded"
              aria-hidden="true"
              style={{ width: '100%', height: '100%' }}
            />
          )}
          {(() => {
            // Merge retiring and live slots into ONE keyed array sorted by renderKey so
            // Preact transitions the exact same OnlyOfficeEditorSlot instance to
            // `isRetiring={true}` without unmounting/remounting or re-submitting forms!
            const allSlots = [
              ...retiringEntries.map(([renderKey, retiringSlot]) => ({
                renderKey,
                slot: retiringSlot,
                isActive: false,
                isRetiring: true,
              })),
              ...liveSlots.map((item) => ({
                ...item,
                isRetiring: false,
              })),
            ].sort((a, b) => a.renderKey - b.renderKey);

            return allSlots.map(({ renderKey, slot: currentSlot, isActive: slotIsActive, isRetiring: slotIsRetiring }) => (
              <OnlyOfficeEditorSlot
                key={renderKey}
                slot={currentSlot}
                isActive={slotIsActive}
                isRetiring={slotIsRetiring}
                onRetired={slotIsRetiring ? () => {
                  retiringSlotsRef.current.delete(renderKey);
                  setRetiredSlotKeys((prev) => {
                    const next = new Set(prev);
                    next.add(renderKey);
                    return next;
                  });
                } : undefined}
                mode={mode}
                onFallbackLocal={!slotIsRetiring && slotIsActive ? onFallbackLocal : undefined}
                onAutoFallbackLocal={!slotIsRetiring && slotIsActive ? onAutoFallbackLocal : undefined}
                onOnlyOfficeOpened={!slotIsRetiring && slotIsActive ? onOnlyOfficeOpened : undefined}
                onEditorReady={!slotIsRetiring && slotIsActive ? onEditorReady : undefined}
                onEditorStateChange={onEditorStateChange}
                onRequestRefreshFile={!slotIsRetiring && slotIsActive ? onRequestRefreshFile : undefined}
                saveCollaboraOnReleaseRef={saveCollaboraOnReleaseRef}
                requestCollaboraSaveRef={!slotIsRetiring && slotIsActive ? requestCollaboraSaveRef : undefined}
                canCaptureViewportRef={!slotIsRetiring && slotIsActive ? canCaptureViewportRef : undefined}
                isEditorReadyRef={!slotIsRetiring && slotIsActive ? isEditorReadyRef : undefined}
                allocateEditorGeneration={allocateEditorGeneration}
                onEditorGenerationChange={onEditorGenerationChange}
                liveOpHandlerRef={!slotIsRetiring && slotIsActive ? liveOpHandlerRef : undefined}
                onSendLiveAck={onSendLiveAck}
                expectedRoomId={expectedRoomIdProp}
                expectedMountId={expectedMountId}
                captureViewportRef={!slotIsRetiring && slotIsActive ? captureViewportRef : undefined}
                onStagingReady={!slotIsRetiring && !slotIsActive ? onStagingReady : undefined}
                onStagingFailed={!slotIsRetiring && !slotIsActive ? onStagingFailed : undefined}
              />
            ));
          })()}
        </div>
      </div>
    </div>
  );
}

export default function OfficePreview(props: OfficePreviewProps) {
  // Reset synchronously on document/auth identity changes. An effect-only reset
  // can let the previous document's forceLocal/authorized URL/data start a new
  // download before the new config has checked its permissions.
  const identity = JSON.stringify([
    props.cloudDocId, props.serverId, props.path, props.srcUrl, props.mimeType,
    props.shareToken, props.deviceToken, props.sessionName, props.accountUserId, props.readOnly, props.initialMode,
  ]);
  return <OfficePreviewDocument key={identity} {...props} />;
}

function OfficePreviewDocument({
  srcUrl,
  mimeType,
  path,
  serverId,
  cloudDocId,
  shareToken,
  deviceToken,
  sessionName,
  accountUserId,
  readOnly,
  initialMode,
  mode: controlledMode,
  onModeChange: onModeChangeProp,
  hideToolbarOnMobile,
  onEmbeddedControlsStateChange,
  controlsHandleRef,
  onOpenShare,
  onOnlyOfficeOpened,
  onNativePreviewOpened,
  offloaded,
}: OfficePreviewProps) {
  const { t } = useTranslation();
  const isOffloaded = Boolean(offloaded);
  const hasRemoteTarget = Boolean(cloudDocId || serverId);
  const isPdf = isPdfDocument(path, mimeType);
  const [preferOnlyOffice, setPreferOnlyOffice] = useState(false);
  const [data, setData] = useState<ArrayBuffer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [authDeniedError, setAuthDeniedError] = useState<string | null>(null);
  const [ooConfigError, setOoConfigError] = useState<string | null>(null);
  const [authorizedFileUrl, setAuthorizedFileUrl] = useState<string>('');
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [ooRetryKey, setOoRetryKey] = useState(0);
  const [ooState, setOoState] = useState<{
    loading: boolean;
    config: OnlyOfficeConfigResponse | null;
    forceLocal: boolean;
  }>({
    loading: hasRemoteTarget,
    config: null,
    forceLocal: false,
  });
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(isMobileOnlyOfficeViewport);
  const useNativeMobilePdf = isMobileViewport && isPdf && !preferOnlyOffice;
  const [manualInternalMode, setManualInternalMode] = useState<'view' | 'edit' | null>(null);
  const mode: 'view' | 'edit' = readOnly
    ? 'view'
    : (controlledMode ?? manualInternalMode ?? initialMode ?? (isMobileViewport ? 'view' : 'edit'));
  const updateMode = useCallback((nextMode: 'view' | 'edit') => {
    if (readOnly) return;
    if (controlledMode === undefined) setManualInternalMode(nextMode);
    onModeChangeProp?.(nextMode);
  }, [readOnly, controlledMode, onModeChangeProp]);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [externalUpdateBanner, setExternalUpdateBanner] = useState(false);
  const [reloadingCollabora, setReloadingCollabora] = useState(false);
  const fallbackRootRef = useCloudDocsZoomGuardRef<HTMLDivElement>();
  const editSyncStateRef = useRef<OfficeEditSyncState>(mode === 'view' ? 'clean' : 'unknown');
  const saveCollaboraOnReleaseRef = useRef<((editorSessionToken: string) => boolean) | null>(null);
  const loadedRevisionRef = useRef<LoadedDocRevision | null>(null);
  const pendingExternalRevisionRef = useRef<LoadedDocRevision | null>(null);
  const docStateGenRef = useRef(0);
  const docStateAbortRef = useRef<AbortController | null>(null);
  const docStateTimerRef = useRef<number | null>(null);
  const collaboraReloadTimerRef = useRef<number | null>(null);
  const liveOpHandlerRef = useRef<((event: CloudDocLiveOpEvent) => void) | null>(null);
  const liveMountIdRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `oo-mount-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
  );
  const liveEditorGenerationCounterRef = useRef(0);
  const liveEditorGenerationRef = useRef<number | undefined>(undefined);
  const prevLiveCloudDocIdRef = useRef(cloudDocId);
  if (prevLiveCloudDocIdRef.current !== cloudDocId) {
    prevLiveCloudDocIdRef.current = cloudDocId;
    liveEditorGenerationRef.current = undefined;
    liveMountIdRef.current =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `oo-mount-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
  const allocateLiveEditorGeneration = useCallback(() => {
    return globalTaskModeStore.allocateCloudDocEditorGeneration?.()
      ?? ++liveEditorGenerationCounterRef.current;
  }, []);
  const [activeSlot, setActiveSlot] = useState<EditorSlotEntry | null>(null);
  const [stagingSlot, setStagingSlot] = useState<EditorSlotEntry | null>(null);
  const activeSlotRef = useRef<EditorSlotEntry | null>(null);
  activeSlotRef.current = activeSlot;
  const stagingSlotRef = useRef<EditorSlotEntry | null>(null);
  stagingSlotRef.current = stagingSlot;
  const slotKeyCounterRef = useRef(0);
  const captureViewportRef = useRef<(() => Promise<EditorViewportSnapshot | null>) | null>(null);
  const bgRefreshGenRef = useRef(0);
  const bgRefreshAbortRef = useRef<AbortController | null>(null);
  const inflightRevisionRef = useRef<LoadedDocRevision | null>(null);
  const stagingTimeoutRef = useRef<number | null>(null);
  const activeSessionRef = useRef<{ token: string; engine?: OnlyOfficeConfigResponse['engine'] } | null>(null);
  const stagingSessionRef = useRef<{ token: string; engine?: OnlyOfficeConfigResponse['engine'] } | null>(null);
  const configRequestGenRef = useRef(0);
  const [offloadReady, setOffloadReady] = useState(isOffloaded);
  const offloadReadyRef = useRef(offloadReady);
  offloadReadyRef.current = offloadReady;
  const isOffloadedRef = useRef(isOffloaded);
  isOffloadedRef.current = isOffloaded;
  const offloadGenRef = useRef(0);
  const editMutationGenRef = useRef(0);
  const configBaseDocVersionRef = useRef<number | null>(null);
  const savedViewportRef = useRef<EditorViewportSnapshot | null>(null);
  const collaboraHandoffSavingRef = useRef(false);
  const onlyofficeModifiedRef = useRef(false);
  const pendingRestoreNeedsRefreshRef = useRef(false);
  const requestCollaboraSaveRef = useRef<((opts?: { dontSaveIfUnmodified?: boolean }) => Promise<boolean>) | null>(null);
  const canCaptureViewportRef = useRef<(() => boolean) | null>(null);
  const isEditorReadyRef = useRef<(() => boolean) | null>(null);
  const prevOffloadedRef = useRef(isOffloaded);

  const releaseTrackedSession = useCallback((
    session: { token: string; engine?: OnlyOfficeConfigResponse['engine'] } | null,
    allowCollaboraSave: boolean,
  ) => {
    if (!cloudDocId || !session?.token) return;
    const collaboraSaving = allowCollaboraSave
      && session.engine === 'collabora'
      && (
        collaboraHandoffSavingRef.current
        || (editSyncStateRef.current === 'dirty' && saveCollaboraOnReleaseRef.current?.(session.token) === true)
      );
    globalTaskModeStore.releaseCloudDocEditorSession?.(cloudDocId, session.token, collaboraSaving);
    void releaseCloudDocEditorSession(cloudDocId, session.token, collaboraSaving).catch(() => {});
  }, [cloudDocId]);

  const cancelBackgroundRefresh = useCallback(() => {
    bgRefreshGenRef.current += 1;
    bgRefreshAbortRef.current?.abort();
    bgRefreshAbortRef.current = null;
    inflightRevisionRef.current = null;
    if (stagingTimeoutRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(stagingTimeoutRef.current);
      stagingTimeoutRef.current = null;
    }
    if (stagingSessionRef.current) {
      const staleSession = stagingSessionRef.current;
      stagingSessionRef.current = null;
      releaseTrackedSession(staleSession, false);
    }
    setStagingSlot(null);
  }, [releaseTrackedSession]);

  const preserveDirtyEditWithUpdateBanner = useCallback((remote: LoadedDocRevision | null) => {
    cancelBackgroundRefresh();
    if (remote) {
      pendingExternalRevisionRef.current = remote;
    }
    setExternalUpdateBanner(true);
  }, [cancelBackgroundRefresh]);

  const applyHardAuthDenial = useCallback((reasonMsg: string) => {
    cancelBackgroundRefresh();
    setActiveSlot(null);
    const staleActive = activeSessionRef.current;
    activeSessionRef.current = null;
    releaseTrackedSession(staleActive, false);
    setAuthDeniedError(reasonMsg || 'Access denied');
    setOoState({ loading: false, config: null, forceLocal: false });
  }, [cancelBackgroundRefresh, releaseTrackedSession]);

  const applyHardPermissionDowngrade = useCallback(() => {
    cancelBackgroundRefresh();
    setActiveSlot(null);
    const staleActive = activeSessionRef.current;
    activeSessionRef.current = null;
    releaseTrackedSession(staleActive, false);
    editSyncStateRef.current = 'clean';
    onlyofficeModifiedRef.current = false;
    editMutationGenRef.current += 1;
    configBaseDocVersionRef.current = null;
    pendingExternalRevisionRef.current = null;
    loadedRevisionRef.current = null;
    liveEditorGenerationRef.current = undefined;
    setExternalUpdateBanner(false);
    setOoState({
      loading: true,
      config: null,
      forceLocal: false,
    });
    updateMode('view');
    setOoRetryKey((k) => k + 1);
  }, [cancelBackgroundRefresh, releaseTrackedSession, updateMode]);

  const isAuthDeniedConfigError = useCallback((err: unknown): { denied: boolean; msg: string } => {
    const status = err instanceof ApiError ? err.status : 0;
    const msg = err instanceof Error ? err.message : String(err);
    const denied = status === 401
      || status === 403
      || (Boolean(cloudDocId) && status === 404)
      || (status === 0 && /\b(401|403)\b|forbidden|unauthorized|access_denied/i.test(msg));
    return { denied, msg };
  }, [cloudDocId]);

  const effectiveMode = readOnly || ooState.forceLocal ? 'view' : (ooState.config?.mode ?? mode);
  const effectiveModeRef = useRef(effectiveMode);
  effectiveModeRef.current = effectiveMode;
  const currentEditorSessionKey = ooState.config?.editorSessionKey ?? ooState.config?.config?.document?.key ?? '';
  const currentEditorSessionToken = effectiveMode === 'edit' ? ooState.config?.editorSessionToken ?? '' : '';
  const currentEditorRoomId = ooState.config?.editorRoomId ?? '';
  const effectiveEngine = ooState.config?.engine;
  const effectiveConfigReady = Boolean(
    hasRemoteTarget
    && !ooState.loading,
  );
  const useOnlyOffice =
    hasRemoteTarget &&
    !ooState.forceLocal &&
    !(useNativeMobilePdf && Boolean(srcUrl)) &&
    !(useNativeMobilePdf && ooState.config?.allowDownload !== false && Boolean(authorizedFileUrl || ooState.config?.fileUrl)) &&
    ooState.config?.enabled === true &&
    (ooState.config.engine === 'collabora'
      ? Boolean(ooState.config.collaboraUrl && ooState.config.wopiAccessToken)
      : Boolean(ooState.config?.config));
  const useOnlyOfficeRef = useRef(useOnlyOffice);
  useOnlyOfficeRef.current = useOnlyOffice;

  const isCurrentEditorSafeToOffload = useCallback((slot: EditorSlotEntry | null): boolean => {
    if (!slot || !useOnlyOfficeRef.current) return true;
    if (effectiveModeRef.current !== 'edit') return true;
    if (slot.config.engine === 'collabora') {
      if (editSyncStateRef.current === 'dirty') return false;
      const ready = isEditorReadyRef.current?.() === true;
      return !ready || editSyncStateRef.current === 'clean';
    }
    return editSyncStateRef.current !== 'dirty' && !onlyofficeModifiedRef.current;
  }, []);

  const beginOffloadHandoff = useCallback(() => {
    const gen = ++offloadGenRef.current;
    cancelBackgroundRefresh();
    const currentSlot = activeSlotRef.current;
    const targetSlotKey = currentSlot?.slotKey;
    const startMutationGen = editMutationGenRef.current;
    const engine = currentSlot?.config.engine;
    const ready = isEditorReadyRef.current?.() === true;
    const inEditMode = effectiveModeRef.current === 'edit';

    const isSameTarget = () => (
      gen === offloadGenRef.current
      && isOffloadedRef.current
      && activeSlotRef.current?.slotKey === targetSlotKey
    );

    const finishWithViewportCapture = () => {
      if (!isSameTarget() || !isCurrentEditorSafeToOffload(activeSlotRef.current)) return;
      if (canCaptureViewportRef.current?.() === true && captureViewportRef.current) {
        void captureViewportRef.current()
          .catch(() => null)
          .then((snap) => {
            if (!isSameTarget() || !isCurrentEditorSafeToOffload(activeSlotRef.current)) return;
            if (snap) savedViewportRef.current = snap;
            setOffloadReady(true);
          });
        return;
      }
      setOffloadReady(true);
    };

    if (!currentSlot || !useOnlyOfficeRef.current) {
      collaboraHandoffSavingRef.current = false;
      setOffloadReady(true);
      return;
    }

    if (engine === 'collabora') {
      const mustConfirmSave = inEditMode && (
        editSyncStateRef.current === 'dirty'
        || (ready && editSyncStateRef.current !== 'clean')
      );
      if (!mustConfirmSave) {
        collaboraHandoffSavingRef.current = false;
        finishWithViewportCapture();
        return;
      }
      const requestSave = requestCollaboraSaveRef.current;
      if (!requestSave) {
        collaboraHandoffSavingRef.current = false;
        return;
      }
      collaboraHandoffSavingRef.current = true;
      void requestSave({ dontSaveIfUnmodified: editSyncStateRef.current !== 'dirty' })
        .catch(() => false)
        .then((confirmed) => {
          if (!isSameTarget()) return;
          collaboraHandoffSavingRef.current = false;
          const mutatedDuringSave = editMutationGenRef.current !== startMutationGen;
          if (!confirmed) {
            if (mutatedDuringSave && isCurrentEditorSafeToOffload(activeSlotRef.current)) {
              finishWithViewportCapture();
            }
            return;
          }
          if (!mutatedDuringSave) {
            editSyncStateRef.current = 'clean';
            finishWithViewportCapture();
            return;
          }
          if (isCurrentEditorSafeToOffload(activeSlotRef.current)) {
            finishWithViewportCapture();
          }
        });
      return;
    }

    if (!isCurrentEditorSafeToOffload(currentSlot)) {
      collaboraHandoffSavingRef.current = false;
      return;
    }

    collaboraHandoffSavingRef.current = false;
    finishWithViewportCapture();
  }, [cancelBackgroundRefresh, isCurrentEditorSafeToOffload]);

  useEffect(() => {
    const wasOffloaded = prevOffloadedRef.current;
    prevOffloadedRef.current = isOffloaded;
    if (isOffloaded) {
      if (!wasOffloaded) {
        beginOffloadHandoff();
      }
      return;
    }
    if (!wasOffloaded) return;

    offloadGenRef.current += 1;
    collaboraHandoffSavingRef.current = false;
    if (!offloadReadyRef.current) {
      return;
    }
    const currentSlot = activeSlotRef.current;
    const isOnlyOfficeSlot = currentSlot?.config.engine === 'onlyoffice';
    const cachedKey = currentSlot?.config.editorSessionKey ?? currentSlot?.config.config?.document?.key ?? '';
    const onlyofficeCloudVersionState: 'fresh' | 'stale' | 'unknown' = (() => {
      if (!isOnlyOfficeSlot || !cloudDocId) return 'fresh';
      if (typeof configBaseDocVersionRef.current !== 'number' || typeof loadedRevisionRef.current?.docVersion !== 'number') {
        return 'unknown';
      }
      return loadedRevisionRef.current.docVersion > configBaseDocVersionRef.current ? 'stale' : 'fresh';
    })();
    const onlyofficeRemoteKeyStale = Boolean(
      isOnlyOfficeSlot
      && !cloudDocId
      && serverId
      && loadedRevisionRef.current?.activeKey
      && cachedKey
      && loadedRevisionRef.current.activeKey !== cachedKey,
    );
    const needsRefresh = pendingRestoreNeedsRefreshRef.current
      || onlyofficeCloudVersionState !== 'fresh'
      || onlyofficeRemoteKeyStale
      || (currentSlot?.config.engine === 'collabora' && isCollaboraWopiTokenExpired(currentSlot.config));
    if (needsRefresh && hasRemoteTarget && !ooState.forceLocal) {
      pendingRestoreNeedsRefreshRef.current = false;
      setOoRetryKey((k) => k + 1);
      return;
    }
    const finishRestore = () => {
      const restoreViewport = savedViewportRef.current;
      savedViewportRef.current = null;
      if (currentSlot && restoreViewport) {
        setActiveSlot({
          ...currentSlot,
          slotKey: ++slotKeyCounterRef.current,
          viewportToRestore: restoreViewport,
        });
      }
      setOffloadReady(false);
    };
    if (isOnlyOfficeSlot && !ooState.forceLocal && (cloudDocId || serverId)) {
      const restoreGen = offloadGenRef.current;
      const restoreSlotKey = currentSlot.slotKey;
      const isCurrentRestore = () => (
        restoreGen === offloadGenRef.current
        && !isOffloadedRef.current
        && activeSlotRef.current?.slotKey === restoreSlotKey
      );
      if (cloudDocId) {
        void fetchCloudDocState(cloudDocId, { accountUserId })
          .then((state) => {
            if (!isCurrentRestore()) return;
            loadedRevisionRef.current = {
              ...loadedRevisionRef.current,
              docVersion: state.docVersion,
              saveSeq: state.saveSeq,
              contentSha256: state.contentSha256,
            };
            if (
              typeof configBaseDocVersionRef.current === 'number'
              && typeof state.docVersion === 'number'
              && state.docVersion === configBaseDocVersionRef.current
            ) {
              finishRestore();
              return;
            }
            setOoRetryKey((k) => k + 1);
          })
          .catch(() => {
            if (!isCurrentRestore()) return;
            setOoRetryKey((k) => k + 1);
          });
        return;
      }
      void fetchServerDocState(
        { serverId: serverId!, path, shareToken, deviceToken, sessionName },
        { accountUserId },
      )
        .then((state) => {
          if (!isCurrentRestore()) return;
          loadedRevisionRef.current = {
            ...loadedRevisionRef.current,
            contentSha256: state.contentSha256,
            ...(state.activeKey ? { activeKey: state.activeKey } : {}),
          };
          if (cachedKey && state.activeKey && state.activeKey === cachedKey) {
            finishRestore();
            return;
          }
          setOoRetryKey((k) => k + 1);
        })
        .catch(() => {
          if (!isCurrentRestore()) return;
          setOoRetryKey((k) => k + 1);
        });
      return;
    }
    finishRestore();
  }, [isOffloaded, beginOffloadHandoff, hasRemoteTarget, ooState.forceLocal, cloudDocId, serverId, path, shareToken, deviceToken, sessionName, accountUserId]);

  const triggerReloadLatest = useCallback(() => {
    if (isOffloadedRef.current) {
      pendingRestoreNeedsRefreshRef.current = true;
      cancelBackgroundRefresh();
      return;
    }
    cancelBackgroundRefresh();
    if (docStateTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(docStateTimerRef.current);
      docStateTimerRef.current = null;
    }
    docStateGenRef.current += 1;
    docStateAbortRef.current?.abort();
    docStateAbortRef.current = null;
    pendingExternalRevisionRef.current = null;
    loadedRevisionRef.current = null;
    configBaseDocVersionRef.current = null;
    editSyncStateRef.current = effectiveMode === 'view' ? 'clean' : 'unknown';
    onlyofficeModifiedRef.current = false;
    editMutationGenRef.current += 1;
    setExternalUpdateBanner(false);
    if (collaboraReloadTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(collaboraReloadTimerRef.current);
      collaboraReloadTimerRef.current = null;
    }
    if (effectiveEngine === 'collabora' && typeof window !== 'undefined') {
      setActiveSlot(null);
      setReloadingCollabora(true);
      collaboraReloadTimerRef.current = window.setTimeout(() => {
        collaboraReloadTimerRef.current = null;
        setReloadingCollabora(false);
        setOoRetryKey((k) => k + 1);
      }, COLLABORA_RELOAD_UNMOUNT_WAIT_MS);
      return;
    }
    setReloadingCollabora(false);
    setOoRetryKey((k) => k + 1);
  }, [cancelBackgroundRefresh, effectiveEngine, effectiveMode]);

  const handleStagingFailed = useCallback((generation: number, _reason: string) => {
    if (generation !== bgRefreshGenRef.current) return;
    const failedRevision = inflightRevisionRef.current
      ?? stagingSlotRef.current?.targetRevision
      ?? pendingExternalRevisionRef.current;
    if (effectiveModeRef.current === 'edit' && editSyncStateRef.current !== 'clean') {
      preserveDirtyEditWithUpdateBanner(failedRevision);
      return;
    }
    triggerReloadLatest();
  }, [preserveDirtyEditWithUpdateBanner, triggerReloadLatest]);

  const handleStagingReady = useCallback((generation: number) => {
    if (generation !== bgRefreshGenRef.current) return;
    const readyStaging = stagingSlotRef.current;
    if (!readyStaging || readyStaging.stagingGeneration !== generation) return;
    if (stagingTimeoutRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(stagingTimeoutRef.current);
      stagingTimeoutRef.current = null;
    }
    if (effectiveModeRef.current === 'edit' && editSyncStateRef.current !== 'clean') {
      preserveDirtyEditWithUpdateBanner(readyStaging.targetRevision ?? null);
      return;
    }

    const previousActiveSession = activeSessionRef.current;
    activeSessionRef.current = stagingSessionRef.current;
    stagingSessionRef.current = null;

    if (readyStaging.targetRevision) {
      loadedRevisionRef.current = {
        ...loadedRevisionRef.current,
        ...readyStaging.targetRevision,
      };
      const decodedVersion = decodeDocVersionFromDocToken(readyStaging.config.docToken);
      configBaseDocVersionRef.current = decodedVersion
        ?? (typeof readyStaging.targetRevision.docVersion === 'number'
          ? readyStaging.targetRevision.docVersion
          : null);
    } else {
      configBaseDocVersionRef.current = decodeDocVersionFromDocToken(readyStaging.config.docToken);
    }
    pendingExternalRevisionRef.current = null;
    inflightRevisionRef.current = null;
    setExternalUpdateBanner(false);
    setActiveSlot({ slotKey: readyStaging.slotKey, config: readyStaging.config });
    setStagingSlot(null);
    setOoState({
      loading: false,
      config: readyStaging.config,
      forceLocal: false,
    });
    if (previousActiveSession && previousActiveSession.token !== activeSessionRef.current?.token) {
      releaseTrackedSession(previousActiveSession, false);
    }
  }, [preserveDirtyEditWithUpdateBanner, releaseTrackedSession]);

  const triggerBackgroundRefresh = useCallback((remote: LoadedDocRevision) => {
    if (isOffloadedRef.current) {
      pendingRestoreNeedsRefreshRef.current = true;
      cancelBackgroundRefresh();
      return;
    }
    if (!hasRemoteTarget || authDeniedError || (!cloudDocId && !serverId)) {
      triggerReloadLatest();
      return;
    }
    if (inflightRevisionRef.current && !hasExternalDocRevisionChanged(inflightRevisionRef.current, remote)) {
      return;
    }
    cancelBackgroundRefresh();
    const gen = ++bgRefreshGenRef.current;
    inflightRevisionRef.current = remote;
    const controller = new AbortController();
    bgRefreshAbortRef.current = controller;
    const requestMode: 'view' | 'edit' = readOnly ? 'view' : effectiveModeRef.current;
    const tracksEditor = Boolean(cloudDocId && !readOnly && requestMode === 'edit');

    void (async () => {
      const capturedViewport = await (captureViewportRef.current?.().catch(() => null) ?? Promise.resolve(null));
      if (controller.signal.aborted || gen !== bgRefreshGenRef.current) return;
      if (effectiveModeRef.current === 'edit' && editSyncStateRef.current !== 'clean') {
        preserveDirtyEditWithUpdateBanner(remote);
        return;
      }

      try {
        const res = cloudDocId
          ? await fetchCloudDocOnlyOfficeConfig(cloudDocId, { mode: requestMode, mobile: isMobileViewport, accountUserId })
          : await fetchOnlyOfficeConfig(serverId!, {
              path,
              mode: requestMode,
              shareToken,
              deviceToken,
              sessionName,
              mobile: isMobileViewport,
            });
        const resolvedConfigMode = readOnly ? 'view' : res.mode;
        const newSession = tracksEditor && res.editorSessionToken && resolvedConfigMode === 'edit'
          ? { token: res.editorSessionToken, engine: res.engine }
          : null;
        if (controller.signal.aborted || gen !== bgRefreshGenRef.current) {
          releaseTrackedSession(newSession, false);
          return;
        }
        if (requestMode === 'edit' && resolvedConfigMode === 'view') {
          releaseTrackedSession(newSession, false);
          applyHardPermissionDowngrade();
          return;
        }
        if (effectiveModeRef.current === 'edit' && editSyncStateRef.current !== 'clean') {
          releaseTrackedSession(newSession, false);
          preserveDirtyEditWithUpdateBanner(remote);
          return;
        }
        const resolvedUrl = res.fileUrl || res.config?.document?.url || '';
        if (resolvedUrl) {
          setAuthorizedFileUrl(resolvedUrl);
        }
        const usesEmbedded = res.enabled === true
          && (res.engine === 'collabora'
            ? Boolean(res.collaboraUrl && res.wopiAccessToken)
            : Boolean(res.config));
        if (!usesEmbedded) {
          releaseTrackedSession(newSession, false);
          cancelBackgroundRefresh();
          setActiveSlot(null);
          const staleActive = activeSessionRef.current;
          activeSessionRef.current = null;
          releaseTrackedSession(staleActive, false);
          loadedRevisionRef.current = remote;
          pendingExternalRevisionRef.current = null;
          setOoState({ loading: false, config: res, forceLocal: false });
          return;
        }

        stagingSessionRef.current = newSession;
        const nextSlotKey = ++slotKeyCounterRef.current;
        if (typeof window !== 'undefined') {
          stagingTimeoutRef.current = window.setTimeout(() => {
            stagingTimeoutRef.current = null;
            handleStagingFailed(gen, 'Background preload timed out');
          }, COLLABORA_LOAD_TIMEOUT_MS);
        }
        setStagingSlot({
          slotKey: nextSlotKey,
          config: res,
          stagingGeneration: gen,
          targetRevision: remote,
          viewportToRestore: capturedViewport,
        });
      } catch (err: unknown) {
        if (controller.signal.aborted || gen !== bgRefreshGenRef.current) return;
        const { denied, msg } = isAuthDeniedConfigError(err);
        if (denied) {
          applyHardAuthDenial(msg);
          return;
        }
        handleStagingFailed(gen, msg || 'Background preload failed');
      }
    })();
  }, [
    accountUserId,
    applyHardAuthDenial,
    applyHardPermissionDowngrade,
    authDeniedError,
    cancelBackgroundRefresh,
    cloudDocId,
    deviceToken,
    handleStagingFailed,
    hasRemoteTarget,
    isAuthDeniedConfigError,
    isMobileViewport,
    path,
    preserveDirtyEditWithUpdateBanner,
    readOnly,
    releaseTrackedSession,
    serverId,
    sessionName,
    shareToken,
    triggerReloadLatest,
  ]);

  const applyRevisionUpdate = useCallback((
    remote: LoadedDocRevision,
    options?: {
      originEditorSessionKey?: string;
      expectedEcho?: { originEditorSessionKey: string; contentSha256: string };
    },
  ) => {
    // Only treat a delayed doc-state poll for SERVER_DOC_UPDATED as our own echo when BOTH
    // the originating editorSessionKey AND the returned contentSha256 match the notified save,
    // so an intervening external write arriving before doc-state GET cannot be swallowed as echo.
    const isExpectedEcho = Boolean(
      options?.expectedEcho
      && currentEditorSessionKey
      && options.expectedEcho.originEditorSessionKey === currentEditorSessionKey
      && options.expectedEcho.contentSha256
      && remote.contentSha256
      && remote.contentSha256 === options.expectedEcho.contentSha256,
    );
    if (
      typeof configBaseDocVersionRef.current !== 'number'
      && typeof remote.docVersion === 'number'
      && !isOffloadedRef.current
    ) {
      configBaseDocVersionRef.current = remote.docVersion;
    }
    const isEcho = Boolean(
      isExpectedEcho
      || (
        options?.originEditorSessionKey
        && currentEditorSessionKey
        && options.originEditorSessionKey === currentEditorSessionKey
      ),
    );
    if (isEcho) {
      const terminalVersionAdvanced = Boolean(
        cloudDocId
        && typeof configBaseDocVersionRef.current === 'number'
        && typeof remote.docVersion === 'number'
        && remote.docVersion > configBaseDocVersionRef.current,
      );
      const remoteActiveKeyChanged = Boolean(
        !cloudDocId
        && serverId
        && remote.activeKey
        && currentEditorSessionKey
        && remote.activeKey !== currentEditorSessionKey,
      );
      loadedRevisionRef.current = {
        ...loadedRevisionRef.current,
        ...remote,
      };
      if (
        (terminalVersionAdvanced || remoteActiveKeyChanged)
        && isOffloadedRef.current
        && activeSlotRef.current?.config.engine === 'onlyoffice'
      ) {
        pendingRestoreNeedsRefreshRef.current = true;
      }
      return;
    }

    if (!loadedRevisionRef.current) {
      loadedRevisionRef.current = remote;
      return;
    }

    if (!hasExternalDocRevisionChanged(loadedRevisionRef.current, remote)) {
      return;
    }

    pendingExternalRevisionRef.current = remote;
    if (effectiveMode === 'view' || editSyncStateRef.current === 'clean') {
      if (useOnlyOfficeRef.current && activeSlotRef.current) {
        triggerBackgroundRefresh(remote);
      } else {
        triggerReloadLatest();
      }
      return;
    }
    if (stagingSlotRef.current || bgRefreshAbortRef.current) {
      preserveDirtyEditWithUpdateBanner(remote);
    } else {
      setExternalUpdateBanner(true);
    }
  }, [currentEditorSessionKey, effectiveMode, preserveDirtyEditWithUpdateBanner, triggerBackgroundRefresh, triggerReloadLatest]);

  const runDocStateCheck = useCallback(async (options?: {
    expectedEcho?: { originEditorSessionKey: string; contentSha256: string };
  }) => {
    if (!hasRemoteTarget || authDeniedError) return;
    if (!cloudDocId && !serverId) return;
    const gen = ++docStateGenRef.current;
    docStateAbortRef.current?.abort();
    const controller = new AbortController();
    docStateAbortRef.current = controller;

    try {
      if (cloudDocId) {
        const state = await fetchCloudDocState(cloudDocId, { signal: controller.signal, accountUserId });
        if (controller.signal.aborted || gen !== docStateGenRef.current) return;
        applyRevisionUpdate(
          {
            docVersion: state.docVersion,
            saveSeq: state.saveSeq,
            contentSha256: state.contentSha256,
          },
          options,
        );
      } else if (serverId) {
        const state = await fetchServerDocState(
          { serverId, path, shareToken, deviceToken, sessionName },
          { signal: controller.signal, accountUserId },
        );
        if (controller.signal.aborted || gen !== docStateGenRef.current) return;
        applyRevisionUpdate(
          {
            contentSha256: state.contentSha256,
            ...(typeof state.activeKey === 'string' && state.activeKey ? { activeKey: state.activeKey } : {}),
          },
          options,
        );
      }
    } catch {
      // Best-effort revision reconcile; WS & subsequent wakeups retry automatically.
    }
  }, [hasRemoteTarget, authDeniedError, cloudDocId, serverId, path, shareToken, deviceToken, sessionName, accountUserId, applyRevisionUpdate]);

  const scheduleDocStateCheck = useCallback((options?: {
    delayMs?: number;
    expectedEcho?: { originEditorSessionKey: string; contentSha256: string };
  }) => {
    if (!hasRemoteTarget || authDeniedError) return;
    const delayMs = options?.delayMs ?? 0;
    if (docStateTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(docStateTimerRef.current);
      docStateTimerRef.current = null;
    }
    if (delayMs > 0 && typeof window !== 'undefined') {
      docStateTimerRef.current = window.setTimeout(() => {
        docStateTimerRef.current = null;
        void runDocStateCheck({ expectedEcho: options?.expectedEcho });
      }, delayMs);
      return;
    }
    void runDocStateCheck({ expectedEcho: options?.expectedEcho });
  }, [hasRemoteTarget, authDeniedError, runDocStateCheck]);

  useEffect(() => {
    return () => {
      docStateGenRef.current += 1;
      docStateAbortRef.current?.abort();
      cancelBackgroundRefresh();
      if (docStateTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(docStateTimerRef.current);
      }
      if (collaboraReloadTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(collaboraReloadTimerRef.current);
      }
    };
  }, [cancelBackgroundRefresh]);

  // L1 WS subscription for Cloud Docs (GlobalTaskHub multiplex) & server_file (/api/onlyoffice/doc-ws)
  useEffect(() => {
    if (!hasRemoteTarget || authDeniedError || !effectiveConfigReady) return;

    if (cloudDocId) {
      scheduleDocStateCheck();
      const subscribedMountId = liveMountIdRef.current;
      const subscribedRoomId = currentEditorRoomId;
      return globalTaskModeStore.subscribeCloudDoc(
        cloudDocId,
        {
          ...(liveEditorGenerationRef.current !== undefined ? { editorGeneration: liveEditorGenerationRef.current } : {}),
          editorSessionKey: currentEditorSessionKey || undefined,
          ...(currentEditorSessionToken ? { editorSessionToken: currentEditorSessionToken } : {}),
          ...(subscribedRoomId ? { editorRoomId: subscribedRoomId } : {}),
          editorMountId: subscribedMountId,
          engine: effectiveEngine,
          mode: effectiveMode,
        },
        (event) => {
          if (event.type === 'doc.closed' && event.code === 4003) {
            applyHardAuthDenial(event.reason || 'Access denied');
            return;
          }
          if (event.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED) {
            if (!event.allowed) {
              applyHardAuthDenial(event.reason || 'Access denied');
            } else if (event.reason === 'role_downgraded') {
              applyHardPermissionDowngrade();
            }
            return;
          }
          if (event.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK) {
            if (
              typeof configBaseDocVersionRef.current !== 'number'
              && typeof event.docVersion === 'number'
              && !isOffloadedRef.current
            ) {
              configBaseDocVersionRef.current = event.docVersion;
            }
            if (!loadedRevisionRef.current) {
              scheduleDocStateCheck();
            } else if (
              event.docVersion !== loadedRevisionRef.current.docVersion
              || event.saveSeq !== loadedRevisionRef.current.saveSeq
            ) {
              scheduleDocStateCheck();
            }
            return;
          }
          if (event.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC) {
            scheduleDocStateCheck();
            return;
          }
          if (event.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
            const eventRoomId = typeof event.editorRoomId === 'string' ? event.editorRoomId.trim() : '';
            if (
              subscribedMountId === liveMountIdRef.current
              && Boolean(subscribedRoomId)
              && eventRoomId === subscribedRoomId
              && event.editorGeneration === liveEditorGenerationRef.current
              && liveOpHandlerRef.current
            ) {
              liveOpHandlerRef.current(event);
            } else {
              globalTaskModeStore.sendCloudDocLiveAck?.({
                docId: event.docId,
                opId: event.opId,
                editorGeneration: event.editorGeneration,
                applied: false,
                reason: 'rejected_before_apply',
              });
            }
            return;
          }
          if (event.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED) {
            applyRevisionUpdate(
              {
                docVersion: event.docVersion,
                saveSeq: event.saveSeq,
                contentSha256: event.contentSha256,
              },
              { originEditorSessionKey: event.originEditorSessionKey },
            );
          }
        },
      );
    }

    if (!serverId) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let reconnectAttempt = 0;

    scheduleDocStateCheck();

    const connectDocWs = async () => {
      if (cancelled) return;
      try {
        const { ticket } = await requestOnlyOfficeDocWsTicket(
          {
            serverId,
            path,
            shareToken,
            deviceToken,
            sessionName,
          },
          { accountUserId },
        );
        if (cancelled) return;
        const sock = new WebSocket(buildOnlyOfficeDocWsUrl(ticket));
        ws = sock;
        sock.addEventListener('open', () => {
          if (cancelled || ws !== sock) {
            try { sock.close(1000, 'stale'); } catch { /* ignore */ }
            return;
          }
          reconnectAttempt = 0;
        });
        sock.addEventListener('message', (ev) => {
          if (cancelled || ws !== sock) return;
          let frame: Record<string, unknown> | null = null;
          try {
            frame = JSON.parse(String((ev as MessageEvent).data)) as Record<string, unknown>;
          } catch {
            return;
          }
          if (!frame || typeof frame !== 'object') return;
          if (frame.type === GLOBAL_TASK_MODE_MSG.DOC_WS_OPEN || frame.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC) {
            scheduleDocStateCheck();
            return;
          }
          if (frame.type === GLOBAL_TASK_MODE_MSG.SERVER_DOC_UPDATED) {
            const origin = typeof frame.originEditorSessionKey === 'string'
              ? frame.originEditorSessionKey
              : undefined;
            const sha = typeof frame.contentSha256 === 'string'
              ? frame.contentSha256
              : undefined;
            const expectedEcho = origin && sha && currentEditorSessionKey && origin === currentEditorSessionKey
              ? { originEditorSessionKey: origin, contentSha256: sha }
              : undefined;
            scheduleDocStateCheck(expectedEcho ? { expectedEcho } : undefined);
          }
        });
        sock.addEventListener('close', (ev) => {
          if (ws !== sock) return;
          ws = null;
          if (cancelled) return;
          if (ev.code === 4003) {
            applyHardAuthDenial(ev.reason || 'Access denied');
            return;
          }
          const delay = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt));
          reconnectAttempt = Math.min(reconnectAttempt + 1, 8);
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            void connectDocWs();
          }, delay);
        });
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          applyHardAuthDenial(err.message || 'Access denied');
          return;
        }
        if (err instanceof ApiError && err.status === 404) {
          return;
        }
        const delay = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt));
        reconnectAttempt = Math.min(reconnectAttempt + 1, 8);
        if (typeof window !== 'undefined') {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            void connectDocWs();
          }, delay);
        }
      }
    };

    void connectDocWs();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(reconnectTimer);
      }
      if (ws) {
        try { ws.close(1000, 'cleanup'); } catch { /* ignore */ }
        ws = null;
      }
    };
  }, [
    hasRemoteTarget,
    authDeniedError,
    effectiveConfigReady,
    cloudDocId,
    serverId,
    path,
    shareToken,
    deviceToken,
    sessionName,
    currentEditorSessionKey,
    currentEditorSessionToken,
    currentEditorRoomId,
    effectiveEngine,
    effectiveMode,
    scheduleDocStateCheck,
    applyRevisionUpdate,
    applyHardAuthDenial,
    applyHardPermissionDowngrade,
  ]);

  // Browser visibility / focus resync check
  useEffect(() => {
    if (!hasRemoteTarget || authDeniedError || typeof window === 'undefined') return;
    const onFocus = () => scheduleDocStateCheck();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        scheduleDocStateCheck();
      }
    };
    window.addEventListener('focus', onFocus);
    document?.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document?.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hasRemoteTarget, authDeniedError, scheduleDocStateCheck]);

  useEffect(() => subscribeOnlyOfficeViewportChange(() => {
    setIsMobileViewport(isMobileOnlyOfficeViewport());
  }), []);

  // 1. When `cloudDocId` or `serverId` is provided, query ONLYOFFICE config first
  useEffect(() => {
    const requestGen = ++configRequestGenRef.current;
    cancelBackgroundRefresh();
    if (!hasRemoteTarget) {
      setActiveSlot(null);
      setOoState({ loading: false, config: null, forceLocal: false });
      return;
    }
    if (ooState.forceLocal) {
      setActiveSlot(null);
      setOoState((prev) => ({ ...prev, loading: false }));
      return;
    }

    // Mobile PDF fast path: open directly in native PdfLocalPreview (zero ONLYOFFICE chrome).
    if (useNativeMobilePdf) {
      if (srcUrl) {
        setActiveSlot(null);
        setAuthDeniedError(null);
        setOoConfigError(null);
        setOoState({ loading: false, config: null, forceLocal: false });
        return;
      }
      if (cloudDocId) {
        let cancelledMint = false;
        setActiveSlot(null);
        setAuthDeniedError(null);
        setOoConfigError(null);
        setOoState((prev) => ({ ...prev, loading: true }));
        mintCloudDocDownloadUrl(
          cloudDocId,
          true,
          ...(accountUserId !== undefined ? [{ accountUserId }] : []),
        )
          .then((url) => {
            if (cancelledMint || requestGen !== configRequestGenRef.current) return;
            setAuthorizedFileUrl(url);
            setOoState({ loading: false, config: null, forceLocal: false });
          })
          .catch((err: unknown) => {
            if (cancelledMint || requestGen !== configRequestGenRef.current) return;
            if (isDownloadForbiddenError(err)) {
              setPreferOnlyOffice(true);
              return;
            }
            const { denied, msg } = isAuthDeniedConfigError(err);
            if (denied) {
              setAuthDeniedError(msg || 'Access denied');
              setOoState({ loading: false, config: null, forceLocal: false });
              return;
            }
            // Transient failure: fall back to ONLYOFFICE embedded viewer.
            setPreferOnlyOffice(true);
          });
        return () => {
          cancelledMint = true;
        };
      }
    }

    let cancelled = false;
    let effectReleased = false;
    let localPendingSession: { token: string; engine?: OnlyOfficeConfigResponse['engine'] } | null = null;
    let ownedEffectActive = false;
    const tracksEditor = Boolean(cloudDocId && !readOnly && mode === 'edit');
    const isCurrentRequest = () => !cancelled && requestGen === configRequestGenRef.current;

    const releaseOwnedSession = () => {
      if (effectReleased) return;
      effectReleased = true;
      if (localPendingSession) {
        const pending = localPendingSession;
        localPendingSession = null;
        if (activeSessionRef.current === pending) {
          activeSessionRef.current = null;
        }
        releaseTrackedSession(pending, false);
      }
      if (ownedEffectActive && activeSessionRef.current) {
        const current = activeSessionRef.current;
        activeSessionRef.current = null;
        releaseTrackedSession(current, true);
      }
    };
    const onPageLeaving = () => {
      cancelled = true;
      cancelBackgroundRefresh();
      releaseOwnedSession();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && cancelled) setOoRetryKey((key) => key + 1);
    };
    if (tracksEditor) {
      window.addEventListener('pagehide', onPageLeaving);
      window.addEventListener('beforeunload', onPageLeaving);
      window.addEventListener('pageshow', onPageShow);
    }
    liveEditorGenerationRef.current = undefined;
    setActiveSlot(null);
    setOoState((prev) => ({ ...prev, loading: true }));
    setAuthDeniedError(null);
    setOoConfigError(null);

    const requestPromise = cloudDocId
      ? fetchCloudDocOnlyOfficeConfig(cloudDocId, { mode: readOnly ? 'view' : mode, mobile: isMobileViewport, accountUserId })
      : fetchOnlyOfficeConfig(serverId!, {
          path,
          mode: readOnly ? 'view' : mode,
          shareToken,
          deviceToken,
          sessionName,
          mobile: isMobileViewport,
        });

    requestPromise
      .then(async (res) => {
        const resolvedConfigMode = readOnly ? 'view' : res.mode;
        const usesEmbedded = res.enabled === true
          && (res.engine === 'collabora'
            ? Boolean(res.collaboraUrl && res.wopiAccessToken)
            : Boolean(res.config));
        const responseSession = tracksEditor && res.editorSessionToken
          ? { token: res.editorSessionToken, engine: res.engine }
          : null;

        if (!isCurrentRequest()) {
          releaseTrackedSession(responseSession, false);
          return;
        }
        localPendingSession = responseSession;

        let resolvedUrl = res.fileUrl || res.config?.document?.url || '';
        if (!resolvedUrl && cloudDocId && res.enabled === false && res.allowDownload !== false && isLocallyPreviewableFormat(path, mimeType)) {
          try {
            resolvedUrl = await mintCloudDocDownloadUrl(
              cloudDocId,
              true,
              ...(accountUserId !== undefined ? [{ accountUserId }] : []),
            );
          } catch {
            // Fall through with empty resolvedUrl -> bounded error if local preview lacks source
          }
        }
        if (!isCurrentRequest()) {
          releaseOwnedSession();
          return;
        }
        if (resolvedUrl) {
          setAuthorizedFileUrl(resolvedUrl);
        }
        pendingExternalRevisionRef.current = null;
        loadedRevisionRef.current = null;
        configBaseDocVersionRef.current = decodeDocVersionFromDocToken(res.docToken);
        if (!usesEmbedded || resolvedConfigMode === 'view') {
          if (localPendingSession) {
            const unused = localPendingSession;
            localPendingSession = null;
            releaseTrackedSession(unused, false);
          }
        } else if (localPendingSession) {
          activeSessionRef.current = localPendingSession;
          localPendingSession = null;
          ownedEffectActive = true;
        }
        editSyncStateRef.current = resolvedConfigMode === 'view' || !usesEmbedded ? 'clean' : 'unknown';
        onlyofficeModifiedRef.current = false;
        editMutationGenRef.current += 1;
        setExternalUpdateBanner(false);
        const restoreViewport = savedViewportRef.current;
        if (!isOffloadedRef.current) {
          savedViewportRef.current = null;
        }
        if (useNativeMobilePdf && res.allowDownload !== false && resolvedUrl) {
          if (localPendingSession) {
            const unused = localPendingSession;
            localPendingSession = null;
            releaseTrackedSession(unused, false);
          }
          setActiveSlot(null);
          setOoState({
            loading: false,
            config: res,
            forceLocal: false,
          });
          if (!isOffloadedRef.current) {
            setOffloadReady(false);
          }
          return;
        }
        setActiveSlot(usesEmbedded ? {
          slotKey: ++slotKeyCounterRef.current,
          config: res,
          ...(restoreViewport ? { viewportToRestore: restoreViewport } : {}),
        } : null);
        setOoState({
          loading: false,
          config: res,
          forceLocal: false,
        });
        if (!isOffloadedRef.current) {
          setOffloadReady(false);
        }
      })
      .catch((err: unknown) => {
        if (!isCurrentRequest()) return;
        const { denied, msg } = isAuthDeniedConfigError(err);
        if (denied) {
          setActiveSlot(null);
          setAuthDeniedError(msg || 'Access denied');
          setOoState({
            loading: false,
            config: null,
            forceLocal: false,
          });
          return;
        }
        setOoConfigError(msg || null);
        setActiveSlot(null);
        // A missing/disabled ONLYOFFICE route is not a document permission
        // denial. Fall back on 404 as on 5xx/network errors; the authenticated
        // document download still enforces its own access checks. Structured
        // HTTP status takes precedence over auth-shaped text in an error body.
        setOoState((prev) => ({
          loading: false,
          config: prev.config,
          forceLocal: true,
        }));
      });

    return () => {
      cancelled = true;
      cancelBackgroundRefresh();
      if (tracksEditor) {
        window.removeEventListener('pagehide', onPageLeaving);
        window.removeEventListener('beforeunload', onPageLeaving);
        window.removeEventListener('pageshow', onPageShow);
      }
      releaseOwnedSession();
    };
  }, [hasRemoteTarget, cloudDocId, serverId, srcUrl, path, mode, shareToken, deviceToken, sessionName, accountUserId, readOnly, ooState.forceLocal, ooRetryKey, isMobileViewport, useNativeMobilePdf, cancelBackgroundRefresh, isAuthDeniedConfigError, releaseTrackedSession]);

  const effectiveSrcUrl =
    authorizedFileUrl ||
    ooState.config?.fileUrl ||
    ooState.config?.config?.document?.url ||
    srcUrl ||
    '';

  const canLocalPreview = isLocallyPreviewableFormat(path, mimeType);

  // 2. Local preview ArrayBuffer fetch (runs when serverId is omitted OR when ONLYOFFICE is disabled/forced-local)
  useEffect(() => {
    if (ooState.loading || useOnlyOffice || authDeniedError) return;
    if (!effectiveSrcUrl || !canLocalPreview) return;

    const controller = new AbortController();
    setData(null);
    setError(null);
    fetchArrayBuffer(effectiveSrcUrl, controller.signal)
      .then((buf) => { if (!controller.signal.aborted) setData(buf); })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        if (useNativeMobilePdf && hasRemoteTarget) {
          if (isDownloadForbiddenError(e)) {
            setPreferOnlyOffice(true);
            return;
          }
          const isByteNotFound = e instanceof ApiError && e.status === 404;
          const { denied, msg } = isAuthDeniedConfigError(e);
          if (denied || isByteNotFound) {
            setData(null);
            setAuthDeniedError(msg || 'Access denied');
            setOoState({ loading: false, config: null, forceLocal: false });
            return;
          }
        }
        setError(e instanceof Error ? e.message : String(e));
      });
    return () => controller.abort();
  }, [effectiveSrcUrl, canLocalPreview, ooState.loading, useOnlyOffice, authDeniedError, ooRetryKey, useNativeMobilePdf, hasRemoteTarget, isAuthDeniedConfigError]);

  if (authDeniedError) {
    return (
      <div style={{ color: 'var(--light-danger, #ef4444)', padding: 16 }} data-testid="office-preview-auth-error">
        {authDeniedError}
      </div>
    );
  }

  if (ooState.loading || reloadingCollabora) {
    return <div style={{ color: 'var(--light-text-muted, #64748b)', padding: 12 }}>…</div>;
  }

  const fileName = path.split('/').pop() || 'document';
  const handleCloudDocDownload = cloudDocId
    ? () => {
        downloadCloudDocApi(
          cloudDocId,
          fileName,
          ...(accountUserId !== undefined ? [{ accountUserId }] : []),
        ).catch((dlErr: unknown) => {
          if (isFileUploadCanceled(dlErr)) return;
          setError(dlErr instanceof Error ? dlErr.message : String(dlErr));
        });
      }
    : undefined;

  if (useOnlyOffice && ooState.config && activeSlot) {
    return (
      <OnlyOfficeEmbeddedEditor
        activeSlot={activeSlot}
        stagingSlot={stagingSlot}
        mode={readOnly ? 'view' : ooState.config.mode}
        onModeChange={updateMode}
        isFullscreen={isFullscreen}
        onToggleFullscreen={() => setIsFullscreen((f) => !f)}
        hideToolbarOnMobile={hideToolbarOnMobile}
        onEmbeddedControlsStateChange={onEmbeddedControlsStateChange}
        controlsHandleRef={controlsHandleRef}
        onFallbackLocal={
          effectiveSrcUrl && canLocalPreview && !(isPdf && ooState.config.allowDownload === false)
            ? () => {
                setFallbackNotice(null);
                setOoState((s) => ({ ...s, forceLocal: true }));
              }
            : undefined
        }
        onAutoFallbackLocal={
          effectiveSrcUrl && canLocalPreview && !(isPdf && ooState.config.allowDownload === false)
            ? (reason) => {
                setFallbackNotice(reason);
                setOoState((s) => ({ ...s, forceLocal: true }));
              }
            : undefined
        }
        onOpenShare={onOpenShare}
        onOnlyOfficeOpened={onOnlyOfficeOpened}
        onEditorReady={() => {
          if (effectiveMode === 'view') {
            editSyncStateRef.current = 'clean';
          } else if (effectiveEngine !== 'collabora' && editSyncStateRef.current === 'unknown') {
            editSyncStateRef.current = 'clean';
          }
          scheduleDocStateCheck();
        }}
        onEditorStateChange={(modified, eng) => {
          if (effectiveMode === 'view') return;
          editMutationGenRef.current += 1;
          editSyncStateRef.current = nextEditSyncStateOnEditorChange(editSyncStateRef.current, modified, eng);
          if (eng === 'onlyoffice') {
            onlyofficeModifiedRef.current = modified;
          }
          if (isOffloadedRef.current && !offloadReadyRef.current) {
            if (modified) {
              if (!collaboraHandoffSavingRef.current) {
                offloadGenRef.current += 1;
              }
            } else if (!collaboraHandoffSavingRef.current) {
              beginOffloadHandoff();
            }
          }
        }}
        onRequestRefreshFile={hasRemoteTarget ? triggerReloadLatest : undefined}
        saveCollaboraOnReleaseRef={saveCollaboraOnReleaseRef}
        requestCollaboraSaveRef={requestCollaboraSaveRef}
        canCaptureViewportRef={canCaptureViewportRef}
        isEditorReadyRef={isEditorReadyRef}
        allocateEditorGeneration={allocateLiveEditorGeneration}
        onEditorGenerationChange={(generation) => {
          liveEditorGenerationRef.current = generation;
          if (!cloudDocId) return;
          globalTaskModeStore.updateCloudDocSubscriptionMeta?.(cloudDocId, {
            editorGeneration: generation,
            editorSessionKey: currentEditorSessionKey || undefined,
            ...(currentEditorSessionToken ? { editorSessionToken: currentEditorSessionToken } : {}),
            ...(currentEditorRoomId ? { editorRoomId: currentEditorRoomId } : {}),
            editorMountId: liveMountIdRef.current,
            engine: effectiveEngine,
            mode: effectiveMode,
          });
        }}
        liveOpHandlerRef={liveOpHandlerRef}
        expectedRoomId={currentEditorRoomId || undefined}
        expectedMountId={liveMountIdRef.current}
        onSendLiveAck={
          cloudDocId
            ? (ack) => {
                globalTaskModeStore.sendCloudDocLiveAck?.({
                  docId: cloudDocId,
                  ...ack,
                });
              }
            : undefined
        }
        externalUpdateBanner={externalUpdateBanner}
        onReloadLatest={triggerReloadLatest}
        onKeepEditing={() => {
          setExternalUpdateBanner(false);
        }}
        downloadUrl={handleCloudDocDownload ? undefined : effectiveSrcUrl}
        onDownload={handleCloudDocDownload}
        captureViewportRef={captureViewportRef}
        onStagingReady={handleStagingReady}
        onStagingFailed={handleStagingFailed}
        offloaded={offloadReady}
      />
    );
  }

  const retryLabel = t('common.retry', 'Retry ONLYOFFICE');
  const retryOnlyOfficeButton = hasRemoteTarget ? (
    <button
      type="button"
      className="office-preview-tool-btn is-muted"
      data-testid="office-preview-retry-onlyoffice"
      aria-label={retryLabel}
      title={retryLabel}
      onClick={() => {
        setFallbackNotice(null);
        setOoConfigError(null);
        setError(null);
        setOoState((s) => ({ ...s, loading: true, forceLocal: false }));
        setOoRetryKey((k) => k + 1);
      }}
      style={{
        padding: '4px 10px',
        background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.08))',
        color: 'var(--light-text, #e2e8f0)',
        border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
        borderRadius: 4,
        cursor: 'pointer',
        fontSize: 11,
      }}
    >
      <span className="office-preview-btn-icon" aria-hidden="true"><RetryIcon /></span>
      <span className="office-preview-btn-label">{retryLabel}</span>
    </button>
  ) : null;

  if (!canLocalPreview) {
    const allowDl = ooState.config ? ooState.config.allowDownload : true;
    return (
      <div style={{ color: 'var(--light-text-secondary, #cbd5e1)', padding: 16, textAlign: 'center' }} data-testid="office-preview-unsupported-local">
        <div style={{ marginBottom: 10 }}>
          {t('office_preview.unsupported_local_format', 'Local preview is not available for this format')}: {fileName}
        </div>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
          {allowDl && handleCloudDocDownload ? (
            <button
              type="button"
              onClick={handleCloudDocDownload}
              style={{
                padding: '6px 14px',
                background: '#2563eb',
                color: '#fff',
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              {t('office_preview.download', 'Download')}
            </button>
          ) : allowDl && effectiveSrcUrl ? (
            <a
              href={effectiveSrcUrl}
              download={fileName || true}
              style={{
                padding: '6px 14px',
                background: '#2563eb',
                color: '#fff',
                textDecoration: 'none',
                borderRadius: 4,
                fontSize: 12,
              }}
            >
              {t('office_preview.download', 'Download')}
            </a>
          ) : null}
          {retryOnlyOfficeButton}
        </div>
      </div>
    );
  }

  if (!effectiveSrcUrl) {
    return (
      <div style={{ color: 'var(--light-danger, #ef4444)', padding: 16, textAlign: 'center' }} data-testid="office-preview-unavailable">
        <div>{ooConfigError || t('office_preview.unavailable', 'Document preview is currently unavailable')}</div>
        {retryOnlyOfficeButton && <div style={{ marginTop: 8 }}>{retryOnlyOfficeButton}</div>}
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ color: 'var(--light-danger, #ef4444)', padding: 12 }}>
        <div>{error}</div>
        {retryOnlyOfficeButton && <div style={{ marginTop: 8 }}>{retryOnlyOfficeButton}</div>}
      </div>
    );
  }
  if (!data) return <div style={{ color: 'var(--light-text-muted, #64748b)', padding: 12 }}>…</div>;

  const lowerPath = path.toLowerCase();
  if (useNativeMobilePdf && isPdf && !ooState.forceLocal && !fallbackNotice) {
    return (
      <NativePdfPreviewHost
        data={data}
        isFullscreen={isFullscreen}
        onToggleFullscreen={() => setIsFullscreen((f) => !f)}
        hasRemoteTarget={hasRemoteTarget}
        canOpenInOnlyOffice={hasRemoteTarget}
        onOpenInOnlyOffice={
          hasRemoteTarget
            ? () => {
                setFallbackNotice(null);
                setOoConfigError(null);
                setError(null);
                setData(null);
                setOoState((s) => ({ ...s, loading: true, forceLocal: false }));
                setPreferOnlyOffice(true);
              }
            : undefined
        }
        downloadUrl={handleCloudDocDownload ? undefined : effectiveSrcUrl}
        downloadFileName={fileName}
        onDownload={handleCloudDocDownload}
        onEmbeddedControlsStateChange={onEmbeddedControlsStateChange}
        controlsHandleRef={controlsHandleRef}
        onNativePreviewOpened={onNativePreviewOpened}
      />
    );
  }
  let renderedPreview;
  if (isPdf) {
    renderedPreview = <PdfPreview data={data} />;
  } else if (mimeType.includes('wordprocessingml') || lowerPath.endsWith('.docx')) {
    renderedPreview = <DocxPreview data={data} offloaded={isOffloaded} />;
  } else if (
    mimeType.includes('spreadsheetml')
    || mimeType === 'text/csv'
    || lowerPath.endsWith('.xlsx')
    || lowerPath.endsWith('.xls')
    || lowerPath.endsWith('.csv')
    || lowerPath.endsWith('.ods')
  ) {
    renderedPreview = <XlsxPreview data={data} />;
  } else if (
    mimeType.startsWith('text/')
    || lowerPath.endsWith('.md')
    || lowerPath.endsWith('.txt')
    || lowerPath.endsWith('.rtf')
  ) {
    const textContent = new TextDecoder('utf-8').decode(new Uint8Array(data));
    renderedPreview = (
      <pre
        data-testid="office-preview-text-fallback"
        style={{
          overflow: 'auto',
          padding: 12,
          background: 'var(--light-bg, #080b10)',
          color: 'var(--light-text, #e2e8f0)',
          borderRadius: 4,
          fontSize: 12,
          whiteSpace: 'pre-wrap',
          margin: 0,
        }}
      >
        {textContent}
      </pre>
    );
  } else {
    renderedPreview = <div style={{ color: 'var(--light-text-muted, #64748b)', padding: 12 }}>Unsupported format: {path.split('/').pop()}</div>;
  }

  return (
    <div ref={fallbackRootRef} style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}>
      {(fallbackNotice || ooState.forceLocal) && hasRemoteTarget && (
        <div
          className="office-preview-toolbar is-fallback"
          data-testid="office-preview-local-fallback-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '6px 12px',
            background: 'var(--light-bg-elevated, #14181f)',
            borderBottom: '1px solid var(--light-border, rgba(255, 255, 255, 0.09))',
            fontSize: 12,
            color: 'var(--light-text-secondary, #cbd5e1)',
          }}
        >
          <span className="office-preview-fallback-text">
            {fallbackNotice
              ? `${t('office_preview.onlyoffice_load_failed', 'ONLYOFFICE unavailable')} — ${t('office_preview.local_preview', 'Local Preview')}`
              : t('office_preview.local_preview', 'Local Preview')}
          </span>
          {retryOnlyOfficeButton}
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>{renderedPreview}</div>
    </div>
  );
}
