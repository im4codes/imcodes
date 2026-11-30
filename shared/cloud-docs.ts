import { sanitizeUploadFilename } from './upload-filename.js';

export const CLOUD_DOCS_API_PATH = '/api/cloud-docs';
export const CLOUD_DOCS_DOCBUILDER_SUBPATH = '/docbuilder';
export const CLOUD_DOCS_CONVERT_SUBPATH = '/convert';
export const CLOUD_DOCS_FILE_SUBPATH = '/file';
export const CLOUD_DOCS_ONLYOFFICE_FILE_PATH = `${CLOUD_DOCS_API_PATH}/onlyoffice/file`;
export const CLOUD_DOCS_ONLYOFFICE_SCRIPT_PATH = `${CLOUD_DOCS_API_PATH}/onlyoffice/script`;
export const RECENT_DOCUMENTS_API_PATH = '/api/recent-documents';
export const CLOUD_DOCS_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
export const CLOUD_DOCS_FOLDER_NAME_MAX_LENGTH = 120;
export const CLOUD_DOCS_RECENT_DEFAULT_LIMIT = 50;
export const CLOUD_DOCS_RECENT_MAX_LIMIT = 100;
export const CLOUD_DOCS_DEFAULT_DIR = '/var/lib/imcodes/cloud-docs';

export const CLOUD_DOC_CONTENT_MAX_CHARS = 512 * 1024; // 512 KiB readable text limit
export const CLOUD_DOC_DOCBUILDER_MAX_SCRIPT_BYTES = 512 * 1024; // 512 KiB DocBuilder script limit
export const CLOUD_DOC_DOCBUILDER_MAX_ARGUMENT_BYTES = 1024 * 1024; // 1 MiB Argument JSON limit
export const CLOUD_DOC_DOCBUILDER_DEFAULT_TIMEOUT_MS = 60_000;
export const CLOUD_DOC_DOCBUILDER_MAX_TIMEOUT_MS = 120_000;
export const CLOUD_DOC_DOCBUILDER_SCRIPT_TTL_MS = 5 * 60_000;
export const CLOUD_DOC_DOCBUILDER_POLL_INTERVAL_MS = 250;
export const CLOUD_DOC_CONVERT_DEFAULT_TIMEOUT_MS = 60_000;
export const CLOUD_DOC_CONVERT_MAX_TIMEOUT_MS = 120_000;
export const CLOUD_DOC_ZIP_MAX_ENTRIES = 256;
export const CLOUD_DOC_ZIP_MAX_ENTRY_UNCOMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MiB
export const CLOUD_DOC_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB
export const CLOUD_DOC_OOXML_MAX_COL_INDEX = 16_383; // Excel XFD (3 letters max)
export const CLOUD_DOC_OOXML_MAX_ROW_COLS = 1024;
export const CLOUD_DOC_OOXML_MAX_CELLS = 50_000;
export const CLOUD_DOC_OOXML_MAX_PARAGRAPHS = 50_000;

export const CLOUD_DOC_BLANK_TYPES = ['md', 'docx', 'xlsx', 'pptx'] as const;
export type CloudDocBlankType = (typeof CLOUD_DOC_BLANK_TYPES)[number];

export const CLOUD_DOC_CREATE_TYPES = ['docx', 'xlsx', 'pptx', 'md', 'txt'] as const;
export type CloudDocCreateType = (typeof CLOUD_DOC_CREATE_TYPES)[number];

export const CLOUD_DOC_DOCBUILDER_OUTPUT_TYPES = [
  'docx',
  'xlsx',
  'pptx',
  'pdf',
  'odt',
  'ods',
  'odp',
  'rtf',
  'txt',
  'csv',
] as const;
export type CloudDocDocBuilderOutputType = (typeof CLOUD_DOC_DOCBUILDER_OUTPUT_TYPES)[number];

export const CLOUD_DOC_CONVERT_TARGET_TYPES = [
  'md',
  'docx',
  'doc',
  'odt',
  'rtf',
  'txt',
  'xlsx',
  'xls',
  'ods',
  'csv',
  'pptx',
  'ppt',
  'odp',
  'pdf',
  'html',
  'png',
  'jpg',
] as const;
export type CloudDocConvertTargetType = (typeof CLOUD_DOC_CONVERT_TARGET_TYPES)[number];

export const CLOUD_DOC_EDIT_MODES = ['replace', 'append'] as const;
export type CloudDocEditMode = (typeof CLOUD_DOC_EDIT_MODES)[number];

export const CLOUD_DOC_AI_INDEX_MODES = ['auto', 'pin', 'exclude'] as const;
export type CloudDocAiIndexMode = (typeof CLOUD_DOC_AI_INDEX_MODES)[number];
export const CLOUD_DOC_AI_SUMMARY_SOURCES = ['auto', 'manual'] as const;
export type CloudDocAiSummarySource = (typeof CLOUD_DOC_AI_SUMMARY_SOURCES)[number];
export const CLOUD_DOC_AI_SUMMARY_MAX_CHARS = 120;
export const CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS = 100;
export const CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS = 30;
export const CLOUD_SKILL_DOCS_INDEX_FOLD_TOP_DOCS = 20;
export const CLOUD_SKILL_DOCS_INDEX_MAX_CHARS = 3_000;

export const DEFAULT_SKILL_FOLDER_NAMES: ReadonlySet<string> = new Set([
  'skills',
  'skill',
  '.skills',
  'agent-skills',
  '技能',
  '技能库',
  'ai技能',
  'スキル',
  '스킬',
  'habilidades',
  'навыки',
]);

export function isCloudDocAiIndexMode(value: unknown): value is CloudDocAiIndexMode {
  return typeof value === 'string' && (CLOUD_DOC_AI_INDEX_MODES as readonly string[]).includes(value);
}

export function normalizeCloudDocAiIndexMode(value: unknown): CloudDocAiIndexMode {
  return isCloudDocAiIndexMode(value) ? value : 'auto';
}

export function normalizeCloudDocAiSummarySource(value: unknown): CloudDocAiSummarySource {
  return value === 'manual' ? 'manual' : 'auto';
}

export interface CloudDocSkillFolderEval {
  excluded: boolean;
  indexed: boolean;
  folderPath: string;
}

export function evaluateCloudDocFolderSkillChain<
  T extends { id: string; parentId: string | null; name: string; aiIndexMode?: CloudDocAiIndexMode },
>(
  folderId: string | null | undefined,
  folderMap: ReadonlyMap<string, T>,
  isRootFolder: (folder: T) => boolean,
  memo?: Map<string, CloudDocSkillFolderEval>,
): CloudDocSkillFolderEval {
  if (!folderId) return { excluded: false, indexed: false, folderPath: '' };
  const cached = memo?.get(folderId);
  if (cached) return cached;

  const chain: T[] = [];
  let curId: string | null = folderId;
  const visited = new Set<string>();
  let ancestorEval: CloudDocSkillFolderEval | null = null;

  while (curId && !visited.has(curId)) {
    const memoHit = memo?.get(curId);
    if (memoHit) {
      ancestorEval = memoHit;
      break;
    }
    visited.add(curId);
    const folder = folderMap.get(curId);
    if (!folder) break;
    chain.push(folder);
    if (!folder.parentId || !folderMap.has(folder.parentId)) break;
    curId = folder.parentId;
  }

  let excluded = ancestorEval?.excluded ?? false;
  let indexed = ancestorEval?.indexed ?? false;
  const names = ancestorEval?.folderPath ? [ancestorEval.folderPath] : [];

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const folder = chain[i]!;
    names.push(folder.name);
    const mode = normalizeCloudDocAiIndexMode(folder.aiIndexMode);
    if (mode === 'exclude') {
      excluded = true;
      indexed = false;
    } else if (!excluded) {
      if (mode === 'pin' || (mode === 'auto' && isRootFolder(folder) && isDefaultSkillFolderName(folder.name))) {
        indexed = true;
      }
    }
    const rawPath = names.join('/');
    const boundedPath = rawPath.length > 240 ? rawPath.slice(-240) : rawPath;
    const stepEval: CloudDocSkillFolderEval = {
      excluded,
      indexed: !excluded && indexed,
      folderPath: boundedPath,
    };
    memo?.set(folder.id, stepEval);
  }

  if (memo) {
    return memo.get(folderId) ?? { excluded, indexed: !excluded && indexed, folderPath: '' };
  }
  const fullPath = names.join('/');
  return {
    excluded,
    indexed: !excluded && indexed,
    folderPath: fullPath.length > 240 ? fullPath.slice(-240) : fullPath,
  };
}

export function isCloudDocSkillDocAutoMatched(
  doc: { name: string },
  folderEval: Pick<CloudDocSkillFolderEval, 'excluded' | 'indexed'> | null,
): boolean {
  return !folderEval?.excluded && (Boolean(folderEval?.indexed) || isDefaultSkillDocName(doc.name));
}

export function isCloudDocSkillDocIncluded(
  doc: { name: string; aiIndexMode?: CloudDocAiIndexMode },
  folderEval: Pick<CloudDocSkillFolderEval, 'excluded' | 'indexed'> | null,
): boolean {
  const docMode = normalizeCloudDocAiIndexMode(doc.aiIndexMode);
  if (docMode === 'exclude' || folderEval?.excluded) return false;
  return docMode === 'pin' || isCloudDocSkillDocAutoMatched(doc, folderEval);
}

export function isDefaultSkillFolderName(name: string): boolean {
  const normalized = String(name ?? '').normalize('NFC').trim().toLocaleLowerCase('en-US');
  return normalized.length > 0 && DEFAULT_SKILL_FOLDER_NAMES.has(normalized);
}

export function isDefaultSkillDocName(name: string): boolean {
  const normalized = String(name ?? '').normalize('NFC').trim().toLocaleLowerCase('en-US');
  if (!normalized) return false;
  const ext = getCloudDocExt(normalized);
  if (ext !== '.md' && ext !== '.txt') return false;
  return (
    normalized === 'skill.md'
    || normalized.startsWith('[skill]')
    || normalized.startsWith('skill-')
    || normalized.startsWith('skill_')
  );
}

export function sanitizeCloudDocAiSummary(
  raw: string | undefined | null,
  maxChars = CLOUD_DOC_AI_SUMMARY_MAX_CHARS,
): string {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return maxChars > 3 ? `${cleaned.slice(0, maxChars - 3).trimEnd()}...` : cleaned.slice(0, maxChars);
}

function parseFrontmatterDescription(content: string): { description: string | null; body: string } {
  const fmMatch = /^\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!fmMatch) return { description: null, body: content };
  const fmBlock = fmMatch[1] ?? '';
  const body = content.slice(fmMatch[0].length);
  const fmLines = fmBlock.split(/\r?\n/);
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i] ?? '';
    const keyMatch = /^description\s*:\s*(.*)$/i.exec(line);
    if (!keyMatch) continue;
    const raw = (keyMatch[1] ?? '').trim();
    if (!raw) return { description: null, body };
    if (/^(?:[|>][+-]?\d*|[|>]\d*[+-]?)(?:\s+#.*)?$/.test(raw)) {
      const blockLines: string[] = [];
      for (let j = i + 1; j < fmLines.length; j += 1) {
        const sub = fmLines[j] ?? '';
        if (!sub.trim()) {
          blockLines.push('');
          continue;
        }
        if (!/^[ \t]+/.test(sub)) break;
        blockLines.push(sub.trim());
      }
      const joined = blockLines.filter(Boolean).join(' ').trim();
      return { description: joined || null, body };
    }
    const unquoted =
      (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)
      || (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
        ? raw.slice(1, -1)
        : raw;
    return { description: unquoted.trim() || null, body };
  }
  return { description: null, body };
}

export function extractCloudDocAiSummary(content: string, ext: string): string {
  if (!content || !content.trim()) return '';
  const normExt = (ext.startsWith('.') ? ext : `.${ext}`).toLowerCase();
  const isTextLike = normExt === '.md' || normExt === '.txt';
  let body = content;

  if (isTextLike) {
    const parsed = parseFrontmatterDescription(content);
    if (parsed.description) {
      return sanitizeCloudDocAiSummary(parsed.description, CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS);
    }
    body = parsed.body;
  }

  const lines = body.split(/\r?\n/).map((line) => line.trim());
  const nonHeadingParagraph: string[] = [];
  let fallbackHeading = '';
  for (const rawLine of lines) {
    if (!rawLine) {
      if (nonHeadingParagraph.length > 0) break;
      continue;
    }
    if (/^[-*_]{3,}$/.test(rawLine) || /^```/.test(rawLine)) {
      if (nonHeadingParagraph.length > 0) break;
      continue;
    }
    if (/^#{1,6}\s+/.test(rawLine)) {
      if (!fallbackHeading) {
        fallbackHeading = rawLine.replace(/^#{1,6}\s+/, '').trim();
      }
      if (nonHeadingParagraph.length > 0) break;
      continue;
    }
    const cleanLine = rawLine.replace(/^(?:>\s*|[-*+]\s+|\d+\.\s+)/, '').trim();
    if (!cleanLine) continue;
    nonHeadingParagraph.push(cleanLine);
    if (nonHeadingParagraph.join(' ').length >= CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS) break;
  }

  const candidate = nonHeadingParagraph.join(' ') || fallbackHeading;
  return sanitizeCloudDocAiSummary(candidate, CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS);
}

export const CLOUD_DOC_READABLE_TEXT_EXTS = ['.md', '.txt', '.csv', '.json', '.log'] as const;
export const CLOUD_DOC_EDITABLE_EXTS = ['.docx', '.xlsx', '.pptx', '.md', '.txt', '.csv', '.json', '.log'] as const;

export function isCreateCloudDocType(value: unknown): value is CloudDocCreateType {
  return typeof value === 'string' && (CLOUD_DOC_CREATE_TYPES as readonly string[]).includes(value);
}

export function isDocBuilderOutputType(value: unknown): value is CloudDocDocBuilderOutputType {
  return typeof value === 'string' && (CLOUD_DOC_DOCBUILDER_OUTPUT_TYPES as readonly string[]).includes(value);
}

export function isConvertTargetType(value: unknown): value is CloudDocConvertTargetType {
  return typeof value === 'string' && (CLOUD_DOC_CONVERT_TARGET_TYPES as readonly string[]).includes(value);
}

export const RECENT_DOCUMENT_SOURCE_KINDS = ['server_file', 'cloud_doc'] as const;
export type RecentDocumentSourceKind = (typeof RECENT_DOCUMENT_SOURCE_KINDS)[number];

export const CLOUD_DOC_ERROR_CODES = {
  INVALID_NAME: 'invalid_name',
  UNSUPPORTED_FORMAT: 'unsupported_document_type',
  FILE_TOO_LARGE: 'file_too_large',
  NOT_FOUND: 'not_found',
  FOLDER_NOT_FOUND: 'folder_not_found',
  INVALID_MOVE: 'invalid_move',
  STORAGE_ERROR: 'cloud_doc_storage_error',
  ACCESS_DENIED: 'access_denied',
  SERVER_NOT_FOUND: 'server_not_found',
  SERVER_OFFLINE: 'server_offline',
  MISSING_FILE: 'cloud_doc_file_missing',
  DOWNLOAD_FORBIDDEN: 'download_forbidden',
  CONTENT_TOO_LARGE: 'content_too_large',
  UNSUPPORTED_CONTENT_EDIT: 'unsupported_content_edit',
  INVALID_ARCHIVE: 'invalid_archive',
  ONLYOFFICE_DISABLED: 'onlyoffice_disabled',
  DOCBUILDER_REQUIRES_ONLYOFFICE: 'docbuilder_requires_onlyoffice',
  DOCBUILDER_FAILED: 'docbuilder_failed',
  DOCBUILDER_OUTPUT_MISMATCH: 'docbuilder_output_mismatch',
  DOCBUILDER_TIMEOUT: 'docbuilder_timeout',
  CONVERTER_FAILED: 'converter_failed',
  CONVERTER_TIMEOUT: 'converter_timeout',
  VERSION_CONFLICT: 'version_conflict',
  INVALID_SCRIPT: 'invalid_script',
  INVALID_ARGUMENT: 'invalid_argument',
  INVALID_TIMEOUT: 'invalid_timeout',
  SCRIPT_TOO_LARGE: 'script_too_large',
  UNTRUSTED_DOWNLOAD_URL: 'untrusted_download_url',
} as const;

export type CloudDocShareRole = 'viewer' | 'editor';
export type CloudDocShareTargetKind = 'doc' | 'folder';
export type CloudDocShareMode = 'team' | 'user';

export interface CloudDocMimeMeta {
  ext: string;
  mimeType: string;
  documentType: 'word' | 'cell' | 'slide' | 'pdf';
}

export const CLOUD_DOC_EXTENSION_META: Record<string, Omit<CloudDocMimeMeta, 'ext'>> = {
  '.docx': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    documentType: 'word',
  },
  '.doc': {
    mimeType: 'application/msword',
    documentType: 'word',
  },
  '.odt': {
    mimeType: 'application/vnd.oasis.opendocument.text',
    documentType: 'word',
  },
  '.rtf': {
    mimeType: 'application/rtf',
    documentType: 'word',
  },
  '.txt': {
    mimeType: 'text/plain; charset=utf-8',
    documentType: 'word',
  },
  '.md': {
    mimeType: 'text/markdown; charset=utf-8',
    documentType: 'word',
  },
  '.xlsx': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    documentType: 'cell',
  },
  '.xls': {
    mimeType: 'application/vnd.ms-excel',
    documentType: 'cell',
  },
  '.ods': {
    mimeType: 'application/vnd.oasis.opendocument.spreadsheet',
    documentType: 'cell',
  },
  '.csv': {
    mimeType: 'text/csv; charset=utf-8',
    documentType: 'cell',
  },
  '.pptx': {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    documentType: 'slide',
  },
  '.ppt': {
    mimeType: 'application/vnd.ms-powerpoint',
    documentType: 'slide',
  },
  '.odp': {
    mimeType: 'application/vnd.oasis.opendocument.presentation',
    documentType: 'slide',
  },
  '.pdf': {
    mimeType: 'application/pdf',
    documentType: 'pdf',
  },
};

export const CLOUD_DOC_SUPPORTED_EXTENSIONS = Object.keys(CLOUD_DOC_EXTENSION_META) as ReadonlyArray<string>;

export interface CloudDocFolder {
  id: string;
  userId: string;
  parentId: string | null;
  name: string;
  aiIndexMode?: CloudDocAiIndexMode;
  createdAt: number;
  updatedAt: number;
}

export interface CloudDocItem {
  id: string;
  userId: string;
  folderId: string | null;
  name: string;
  ext: string;
  mimeType: string;
  sizeBytes: number;
  docVersion: number;
  aiIndexMode?: CloudDocAiIndexMode;
  aiSummary?: string;
  aiSummarySource?: CloudDocAiSummarySource;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number | null;
}

export interface CloudSkillDocIndexItem {
  id: string;
  name: string;
  folderId: string | null;
  folderPath: string | null;
  summary: string;
  aiIndexMode: CloudDocAiIndexMode;
  shared: boolean;
  ownerName?: string | null;
  updatedAt: number;
}

export interface CloudSkillDocIndexFolderSummary {
  id: string;
  name: string;
  docCount: number;
  shared: boolean;
  ownerName?: string | null;
}

export interface CloudSkillDocIndexResponse {
  docs: CloudSkillDocIndexItem[];
  foldedFolders: CloudSkillDocIndexFolderSummary[];
  totalMatched: number;
  truncated: boolean;
}

export interface CloudSkillDocsBinding {
  actorKind: 'owner' | 'participant';
  /** Non-secret digest of the actor/token authority used to fetch this catalog. */
  authorityDigest: string;
  epoch?: string;
}

export interface CloudDocShareRecord {
  id: string;
  targetKind: CloudDocShareTargetKind;
  targetId: string;
  shareMode: CloudDocShareMode;
  targetTeamId: string | null;
  targetTeamName: string | null;
  targetUserId: string | null;
  targetUserName: string | null;
  targetUserUsername: string | null;
  role: CloudDocShareRole;
  allowDownload: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface CloudDocTeamOption {
  id: string;
  name: string;
  role: string;
}

export interface SharedCloudDocItem extends CloudDocItem {
  role: CloudDocShareRole;
  allowDownload: boolean;
  ownerName: string;
  ownerUsername: string | null;
  sharedVia: 'doc' | 'folder';
  sharedTeamName: string | null;
  folderName: string | null;
  aiAncestorExcluded?: boolean;
}

export interface SharedCloudFolderItem extends CloudDocFolder {
  role: CloudDocShareRole;
  allowDownload: boolean;
  ownerName: string;
  ownerUsername: string | null;
  sharedTeamName: string | null;
  aiAncestorExcluded?: boolean;
}

export type RecentDocumentAccessReason =
  | 'server_not_found'
  | 'access_denied'
  | 'server_offline'
  | 'cloud_doc_missing'
  | null;

export interface RecentDocumentItem {
  id: string;
  userId: string;
  sourceKind: RecentDocumentSourceKind;
  sourceKey: string;
  serverId: string | null;
  serverName: string | null;
  sessionName: string | null;
  filePath: string | null;
  cloudDocId: string | null;
  title: string;
  mimeType: string;
  openMode: 'view' | 'edit';
  openCount: number;
  lastOpenedAt: number;
  createdAt: number;
  accessible: boolean;
  serverOnline: boolean;
  accessReason: RecentDocumentAccessReason;
  role?: CloudDocShareRole;
  allowDownload?: boolean;
  isOwner?: boolean;
  ownerName?: string | null;
  sharedTeamName?: string | null;
}

export interface RecordRecentDocumentInput {
  sourceKind: RecentDocumentSourceKind;
  serverId?: string;
  sessionName?: string | null;
  filePath?: string;
  cloudDocId?: string;
  title?: string;
  mimeType?: string;
  openMode?: 'view' | 'edit';
  openedWithOnlyOffice?: boolean;
}

export type CloudDocContentPayload = {
  doc: CloudDocItem;
  role: CloudDocShareRole | 'owner';
  allowDownload: boolean;
  ext: string;
  format: 'docx' | 'xlsx' | 'pptx' | 'text';
  editable: boolean;
  content: string;
  truncated: boolean;
  totalChars: number;
  byteLength: number;
  maxChars: number;
  sheets?: Array<{ name: string; rows: string[][] }>;
  slides?: Array<{ index: number; title?: string; texts: string[] }>;
};

export function isBlankCloudDocType(value: unknown): value is CloudDocBlankType {
  return value === 'docx' || value === 'xlsx' || value === 'pptx';
}

export function getCloudDocExt(filename: string): string {
  const trimmed = filename.trim();
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return base.slice(dotIdx).toLowerCase();
}

export function getCloudDocMeta(filenameOrExt: string): CloudDocMimeMeta | null {
  const normalized = filenameOrExt.startsWith('.')
    ? filenameOrExt.trim().toLowerCase()
    : getCloudDocExt(filenameOrExt);
  const entry = CLOUD_DOC_EXTENSION_META[normalized];
  if (!entry) return null;
  return { ext: normalized, ...entry };
}

export function isSupportedCloudDocFilename(filename: string): boolean {
  return getCloudDocMeta(filename) !== null;
}

export function getCloudDocMimeType(filenameOrExt: string): string {
  return getCloudDocMeta(filenameOrExt)?.mimeType ?? 'application/octet-stream';
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const DISALLOWED_FOLDER_CHARS_RE = /[<>:"/\\|?*]/;

export function normalizeCloudDocFolderName(raw: string | undefined | null): string | null {
  const trimmed = String(raw ?? '').normalize('NFC').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return null;
  if (trimmed.length > CLOUD_DOCS_FOLDER_NAME_MAX_LENGTH) return null;
  if (CONTROL_CHARS_RE.test(trimmed) || DISALLOWED_FOLDER_CHARS_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeCloudDocName(
  raw: string | undefined | null,
  requiredExt?: string,
): string | null {
  const rawStr = String(raw ?? '').normalize('NFC').trim();
  if (!rawStr) return null;
  if (rawStr.includes('/') || rawStr.includes('\\') || rawStr === '.' || rawStr === '..') {
    return null;
  }
  const normalizedExt = requiredExt
    ? (requiredExt.startsWith('.') ? requiredExt.toLowerCase() : `.${requiredExt.toLowerCase()}`)
    : '';
  let candidate = sanitizeUploadFilename(rawStr);
  if (normalizedExt) {
    const existingExt = getCloudDocExt(candidate);
    if (existingExt !== normalizedExt) {
      const base = existingExt ? candidate.slice(0, -existingExt.length) : candidate;
      candidate = sanitizeUploadFilename(`${base || 'Untitled'}${normalizedExt}`);
    }
  }
  if (!candidate || candidate === '.' || candidate === '..') return null;
  if (!getCloudDocMeta(candidate)) return null;
  return candidate;
}

export function normalizeRecentFilePath(rawPath: string | undefined | null): string | null {
  if (!rawPath) return null;
  let normalized = rawPath.replace(/\\/g, '/').trim();
  if (!normalized || normalized.includes('\0')) return null;
  normalized = normalized.replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) return null;
  return normalized;
}

/**
 * Returns true for internal daemon upload / chat pasted-text temporary paths
 * (POSIX or Windows, e.g. `~/.imcodes/uploads/<id>/pasted-text-*.txt`),
 * which must never auto-enter Cloud Docs Recent documents.
 */
export function isInternalUploadTempFilePath(rawPath: string | undefined | null): boolean {
  if (!rawPath) return false;
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (!normalized) return false;
  const collapsed = normalized.replace(/\/+/g, '/');
  if (/(?:^|\/)\.imcodes\/uploads(?:\/|$)/i.test(collapsed)) {
    return true;
  }
  const baseName = collapsed.split('/').pop() ?? '';
  return /^pasted-text-\d{4}-\d{2}-\d{2}t[\d-]+z\.txt$/i.test(baseName);
}

export function buildRecentDocumentSourceKey(params: {
  sourceKind: RecentDocumentSourceKind;
  serverId?: string | null;
  filePath?: string | null;
  cloudDocId?: string | null;
}): string | null {
  if (params.sourceKind === 'cloud_doc') {
    const id = params.cloudDocId?.trim();
    return id ? `cloud:${id}` : null;
  }
  const serverId = params.serverId?.trim();
  const normPath = normalizeRecentFilePath(params.filePath);
  if (!serverId || !normPath) return null;
  return `server:${serverId}:${normPath}`;
}

export interface CloudDocDocBuilderCreateRequest {
  script: string;
  type?: CloudDocDocBuilderOutputType | string;
  name?: string;
  folderId?: string | null;
  argument?: Record<string, unknown>;
  outputName?: string;
  timeoutMs?: number;
}

export interface CloudDocDocBuilderCreateResponse {
  doc: CloudDocItem;
  bytesWritten: number;
  onlyofficeUrls?: Record<string, string>;
}

export interface CloudDocDocBuilderEditRequest {
  script: string;
  argument?: Record<string, unknown>;
  outputType?: CloudDocDocBuilderOutputType | string;
  outputName?: string;
  save?: boolean;
  expectedVersion?: number;
  name?: string;
  folderId?: string | null;
  timeoutMs?: number;
}

export type CloudDocDocBuilderEditResponse =
  | {
      doc: CloudDocItem;
      role: CloudDocShareRole | 'owner';
      bytesWritten: number;
      onlyofficeUrls?: Record<string, string>;
    }
  | {
      doc: CloudDocItem;
      bytesBase64: string;
      outputName: string;
      mimeType: string;
      bytesWritten: number;
      onlyofficeUrls?: Record<string, string>;
    };

export interface CloudDocConvertRequest {
  targetType: CloudDocConvertTargetType | string;
  saveAsNew?: boolean;
  name?: string;
  folderId?: string | null;
  timeoutMs?: number;
}

export type CloudDocConvertResponse =
  | {
      doc: CloudDocItem;
      bytesWritten: number;
    }
  | {
      fileName: string;
      mimeType: string;
      bytesWritten: number;
      bytesBase64: string;
    };

export interface CloudDocFileUpdateResponse {
  ok: true;
  doc: CloudDocItem;
  role: CloudDocShareRole | 'owner';
  bytesWritten: number;
}

export const CLOUD_DOC_CHAT_CITATION_PATTERN = '[CloudDoc: <name> | id=<docId>]' as const;

export function sanitizeCloudDocQuoteName(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/[|\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'Untitled';
}

export function sanitizeCloudDocCitationId(raw: string): string {
  return raw.replace(/[\r\n\t\x00-\x1f\x7f]/g, '').trim();
}

export function isCloudDocRecordId(id: string | null | undefined): id is string {
  return typeof id === 'string' && /^cdoc_[A-Za-z0-9_-]{4,}$/.test(id.trim());
}

/**
 * Format the canonical chat citation token `[CloudDoc: <name> | id=<docId>]`
 * shared across daemon CLI output, MCP responses, and web composer/markdown helpers.
 */
export function formatCloudDocCitation(name: string | undefined | null, docId: string): string {
  const cleanName = sanitizeCloudDocQuoteName(typeof name === 'string' ? name : '');
  const cleanId = sanitizeCloudDocCitationId(docId);
  return `[CloudDoc: ${cleanName} | id=${cleanId}]`;
}

/**
 * Returns true if the given filename/path or MIME type represents a Markdown document.
 * Markdown files must only be recorded into recent_documents when genuinely opened via ONLYOFFICE.
 */
export function isMarkdownFilePath(
  filePathOrTitle?: string | null,
  mimeType?: string | null,
): boolean {
  if (getCloudDocExt(String(filePathOrTitle ?? '')) === '.md') return true;
  const normalizedMime = String(mimeType ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
  return normalizedMime === 'text/markdown';
}
