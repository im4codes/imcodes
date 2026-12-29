/**
 * Pure preview-mode and Office-format helpers extracted from FileBrowser.tsx.
 */
import { isMarkdownFilePath } from '@shared/cloud-docs.js';

/** File extensions that can be previewed with office document libraries or ONLYOFFICE. */
export const OFFICE_EXTENSIONS: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
};

const NATIVE_TEXT_SWITCHABLE_MIMES = new Set(['text/markdown', 'text/plain', 'text/csv']);
const MANUAL_OFFICE_SWITCHABLE_RE = /\.(csv|md|markdown|txt|rtf)$/i;
export const MAX_INLINE_OFFICE_DATA_URL_CHARS = 2_000_000;

export function getOfficeType(path: string): string | null {
  const ext = path.match(/\.[a-zA-Z0-9]+$/i)?.[0]?.toLowerCase();
  return ext ? (OFFICE_EXTENSIONS[ext] ?? null) : null;
}

/** Keep `.csv`, `.md`, and `.markdown` on the built-in preview on automatic `fs.read_response` entry paths; ONLYOFFICE stays explicit opt-in. */
export function getAutoOfficePreviewType(path: string): string | null {
  const mimeType = getOfficeType(path);
  return mimeType && mimeType !== 'text/csv' && mimeType !== 'text/markdown' ? mimeType : null;
}

/** Plain-text-capable formats opened in ONLYOFFICE can switch back to the native text preview/editor. */
export function isNativeTextSwitchableFile(path: string, mimeType?: string): boolean {
  if (/\.(md|markdown|txt|csv)$/i.test(path)) return true;
  return !!mimeType && NATIVE_TEXT_SWITCHABLE_MIMES.has(mimeType.toLowerCase());
}

export function isManualOfficeSwitchablePath(path: string): boolean {
  return MANUAL_OFFICE_SWITCHABLE_RE.test(path);
}

export function getManualOfficeMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.rtf')) return 'application/rtf';
  return 'text/plain';
}

export function buildManualOfficePreviewState(preview: {
  path: string;
  content: string;
  downloadId?: string;
}): {
  status: 'office';
  path: string;
  srcUrl: string;
  mimeType: string;
  downloadId?: string;
  verified: true;
} {
  const mimeType = getManualOfficeMimeType(preview.path);
  const srcUrl = typeof preview.content === 'string' && preview.content.length <= MAX_INLINE_OFFICE_DATA_URL_CHARS
    ? `data:${mimeType};charset=utf-8,${encodeURIComponent(preview.content)}`
    : '';
  return {
    status: 'office',
    path: preview.path,
    srcUrl,
    mimeType,
    downloadId: preview.downloadId,
    verified: true,
  };
}

export function readPreferEditorPref(prefKey: string): boolean {
  try {
    return localStorage.getItem(prefKey) === '1';
  } catch {
    return false;
  }
}

/**
 * Normal opens of Markdown files always start in rendered preview mode, even when the
 * global `fb_prefer_editor` preference is enabled from editing another file.
 */
export function shouldDefaultEditorOnOpen(params: {
  readOnly: boolean;
  filePath?: string;
  mimeType?: string;
  forceNativeText?: boolean;
  prefEnabled: boolean;
}): boolean {
  if (params.readOnly || params.forceNativeText) return false;
  if (params.filePath && isMarkdownFilePath(params.filePath, params.mimeType)) return false;
  return params.prefEnabled;
}

export function resolveInitialIsEditing(params: {
  readOnly: boolean;
  autoPreviewPath?: string;
  initialPreview?: { status: string; path?: string; mimeType?: string };
  prefEnabled: boolean;
}): boolean {
  const targetPath = params.autoPreviewPath
    ?? (params.initialPreview && params.initialPreview.status !== 'idle' ? params.initialPreview.path : undefined);
  const mimeType = params.initialPreview && 'mimeType' in params.initialPreview
    ? params.initialPreview.mimeType
    : undefined;
  return shouldDefaultEditorOnOpen({
    readOnly: params.readOnly,
    filePath: targetPath,
    mimeType,
    prefEnabled: params.prefEnabled,
  });
}
