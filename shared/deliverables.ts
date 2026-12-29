export const DELIVERABLES_SUBPATH = '/deliverables' as const;
export const DELIVERABLES_API_PATH = `/api${DELIVERABLES_SUBPATH}` as const;

export const DELIVERABLE_ITEM_KINDS = {
  LOCAL_FILE: 'local_file',
  LOCAL_DIR: 'local_dir',
  CLOUD_DOC: 'cloud_doc',
  URL: 'url',
} as const;
export type DeliverableItemKind = typeof DELIVERABLE_ITEM_KINDS[keyof typeof DELIVERABLE_ITEM_KINDS];
export const DELIVERABLE_ITEM_KIND_LIST: readonly DeliverableItemKind[] = Object.freeze([
  DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
  DELIVERABLE_ITEM_KINDS.LOCAL_DIR,
  DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
  DELIVERABLE_ITEM_KINDS.URL,
]);

export const DELIVERABLE_MEDIA_CATEGORIES = {
  VIDEO: 'video',
  AUDIO: 'audio',
  IMAGE: 'image',
  DOCUMENT: 'document',
  ARCHIVE: 'archive',
  CODE: 'code',
  DIR: 'dir',
  CLOUD_DOC: 'cloud_doc',
  URL: 'url',
  OTHER: 'other',
} as const;
export type DeliverableMediaCategory = typeof DELIVERABLE_MEDIA_CATEGORIES[keyof typeof DELIVERABLE_MEDIA_CATEGORIES];
export const DELIVERABLE_MEDIA_CATEGORY_LIST: readonly DeliverableMediaCategory[] = Object.freeze([
  DELIVERABLE_MEDIA_CATEGORIES.VIDEO,
  DELIVERABLE_MEDIA_CATEGORIES.AUDIO,
  DELIVERABLE_MEDIA_CATEGORIES.IMAGE,
  DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT,
  DELIVERABLE_MEDIA_CATEGORIES.ARCHIVE,
  DELIVERABLE_MEDIA_CATEGORIES.CODE,
  DELIVERABLE_MEDIA_CATEGORIES.DIR,
  DELIVERABLE_MEDIA_CATEGORIES.CLOUD_DOC,
  DELIVERABLE_MEDIA_CATEGORIES.URL,
  DELIVERABLE_MEDIA_CATEGORIES.OTHER,
]);

export const DELIVERABLE_FILTER_CATEGORIES = {
  ALL: 'all',
  BUNDLE: 'bundle',
  ...DELIVERABLE_MEDIA_CATEGORIES,
} as const;
export type DeliverableFilterCategory = typeof DELIVERABLE_FILTER_CATEGORIES[keyof typeof DELIVERABLE_FILTER_CATEGORIES];
export const DELIVERABLE_FILTER_CATEGORY_LIST: readonly DeliverableFilterCategory[] = Object.freeze([
  DELIVERABLE_FILTER_CATEGORIES.ALL,
  DELIVERABLE_FILTER_CATEGORIES.BUNDLE,
  ...DELIVERABLE_MEDIA_CATEGORY_LIST,
]);

export const DELIVERABLE_SOURCES = {
  MCP: 'mcp',
  MANUAL: 'manual',
} as const;
export type DeliverableSource = typeof DELIVERABLE_SOURCES[keyof typeof DELIVERABLE_SOURCES];

export const DELIVERABLE_SCOPES = {
  ALL: 'all',
  SERVER: 'server',
  PROJECT: 'project',
  SESSION: 'session',
} as const;
export type DeliverableScope = typeof DELIVERABLE_SCOPES[keyof typeof DELIVERABLE_SCOPES];
export const DELIVERABLE_SCOPE_LIST: readonly DeliverableScope[] = Object.freeze([
  DELIVERABLE_SCOPES.ALL,
  DELIVERABLE_SCOPES.SERVER,
  DELIVERABLE_SCOPES.PROJECT,
  DELIVERABLE_SCOPES.SESSION,
]);

export const DELIVERABLE_MCP_TOOLS = {
  RECORD: 'record_deliverable',
  LIST: 'list_deliverables',
  DELETE: 'delete_deliverable',
} as const;
export type DeliverableMcpToolName = typeof DELIVERABLE_MCP_TOOLS[keyof typeof DELIVERABLE_MCP_TOOLS];
export const DELIVERABLE_MCP_TOOL_NAME_LIST: readonly DeliverableMcpToolName[] = Object.freeze([
  DELIVERABLE_MCP_TOOLS.RECORD,
  DELIVERABLE_MCP_TOOLS.LIST,
  DELIVERABLE_MCP_TOOLS.DELETE,
]);

export const DELIVERABLE_LIMITS = {
  MAX_ITEMS_PER_DELIVERABLE: 50,
  DEFAULT_PAGE_SIZE: 20,
  MAX_PAGE_SIZE: 50,
  MAX_TITLE_CHARS: 200,
  MAX_SUMMARY_CHARS: 2000,
  MAX_TAGS: 8,
  MAX_TAG_CHARS: 40,
  MAX_ITEM_NAME_CHARS: 255,
  MAX_ITEM_NOTE_CHARS: 300,
  MAX_PATH_CHARS: 2048,
  MAX_URL_CHARS: 2048,
  MAX_QUERY_CHARS: 200,
  MAX_DEDUP_KEY_CHARS: 255,
  MAX_EVENT_ID_CHARS: 512,
  MAX_SESSION_NAME_CHARS: 255,
  MAX_PROJECT_NAME_CHARS: 255,
  MAX_PROJECT_DIR_CHARS: 2048,
  MAX_CLOUD_DOC_ID_CHARS: 255,
  MAX_MIME_TYPE_CHARS: 128,
  MAX_ID_CHARS: 128,
} as const;

export const DELIVERABLE_ERRORS = {
  INVALID_PAYLOAD: 'deliverable_invalid_payload',
  NOT_FOUND: 'deliverable_not_found',
  FILE_NOT_FOUND: 'deliverable_file_not_found',
  FORBIDDEN: 'deliverable_forbidden',
  SCOPE_REQUIRED: 'deliverable_scope_required',
} as const;

export interface DeliverableItem {
  id: string;
  deliverableId: string;
  sortOrder: number;
  kind: DeliverableItemKind;
  name: string;
  note: string;
  serverId: string | null;
  serverName: string | null;
  targetPath: string | null;
  cloudDocId: string | null;
  targetUrl: string | null;
  mediaCategory: DeliverableMediaCategory;
  mimeType: string | null;
  sizeBytes: number | null;
  createdAt: number;
}

export interface DeliverableItemInput {
  kind: DeliverableItemKind;
  name: string;
  note?: string;
  serverId?: string | null;
  serverName?: string | null;
  targetPath?: string | null;
  cloudDocId?: string | null;
  targetUrl?: string | null;
  mediaCategory?: DeliverableMediaCategory;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

export interface DeliverableRecord {
  id: string;
  serverId: string | null;
  serverName: string | null;
  sessionName: string | null;
  mainSessionName?: string | null;
  mainSessionLabel?: string | null;
  projectName: string | null;
  projectDir: string | null;
  sourceEventId: string | null;
  sourceEventTs: number | null;
  title: string;
  summary: string;
  tags: string[];
  dedupKey: string | null;
  source: DeliverableSource;
  pinned: boolean;
  pinnedAt: number | null;
  createdAt: number;
  updatedAt: number;
  items: DeliverableItem[];
}

export type DeliverableCategoryCounts = Partial<Record<DeliverableFilterCategory, number>>;

export interface DeliverableCounts {
  total: number;
  pinned: number;
  currentSession?: number;
  byCategory?: DeliverableCategoryCounts;
}

export interface DeliverableListResponse {
  items: DeliverableRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: DeliverableCounts;
}

export interface RecordDeliverableInput {
  deliverableId?: string;
  title?: string;
  summary?: string;
  tags?: string[];
  dedupKey?: string;
  appendItems?: boolean;
  pinned?: boolean;
  source?: DeliverableSource;
  serverId?: string | null;
  serverName?: string | null;
  sessionName?: string | null;
  projectName?: string | null;
  projectDir?: string | null;
  sourceEventId?: string | null;
  sourceEventTs?: number | null;
  items?: DeliverableItemInput[];
}

export interface UpdateDeliverableInput {
  title?: string;
  summary?: string;
  tags?: string[];
  pinned?: boolean;
  sourceEventId?: string | null;
  sourceEventTs?: number | null;
  items?: DeliverableItemInput[];
}

export function isDeliverableItemKind(value: unknown): value is DeliverableItemKind {
  return typeof value === 'string' && (DELIVERABLE_ITEM_KIND_LIST as readonly string[]).includes(value);
}

export function isDeliverableMediaCategory(value: unknown): value is DeliverableMediaCategory {
  return typeof value === 'string' && (DELIVERABLE_MEDIA_CATEGORY_LIST as readonly string[]).includes(value);
}

export function isDeliverableFilterCategory(value: unknown): value is DeliverableFilterCategory {
  return typeof value === 'string' && (DELIVERABLE_FILTER_CATEGORY_LIST as readonly string[]).includes(value);
}

export function isDeliverableSource(value: unknown): value is DeliverableSource {
  return value === DELIVERABLE_SOURCES.MCP || value === DELIVERABLE_SOURCES.MANUAL;
}

export function isDeliverableScope(value: unknown): value is DeliverableScope {
  return typeof value === 'string' && (DELIVERABLE_SCOPE_LIST as readonly string[]).includes(value);
}

export function isSafeDeliverableUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > DELIVERABLE_LIMITS.MAX_URL_CHARS) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'flv', 'wmv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wma']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'tiff', 'tif', 'heic', 'heif', 'avif']);
const DOCUMENT_EXTS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'odt', 'ods', 'odp', 'rtf', 'txt', 'md', 'markdown',
  'csv', 'tsv', 'epub', 'pages', 'numbers', 'key',
]);
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst', 'dmg', 'iso', 'pkg']);
const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt', 'swift',
  'c', 'cc', 'cpp', 'h', 'hpp', 'm', 'mm', 'cs', 'rb', 'php', 'sh', 'bash', 'zsh',
  'ps1', 'sql', 'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'scss', 'less',
  'vue', 'svelte', 'proto', 'graphql',
]);

export function classifyDeliverableMediaCategory(
  kind: DeliverableItemKind,
  nameOrPath: string,
): DeliverableMediaCategory {
  if (kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR) return DELIVERABLE_MEDIA_CATEGORIES.DIR;
  if (kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) return DELIVERABLE_MEDIA_CATEGORIES.CLOUD_DOC;
  if (kind === DELIVERABLE_ITEM_KINDS.URL) return DELIVERABLE_MEDIA_CATEGORIES.URL;

  const trimmed = nameOrPath.trim();
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return DELIVERABLE_MEDIA_CATEGORIES.OTHER;
  const ext = base.slice(dot + 1).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return DELIVERABLE_MEDIA_CATEGORIES.VIDEO;
  if (AUDIO_EXTS.has(ext)) return DELIVERABLE_MEDIA_CATEGORIES.AUDIO;
  if (IMAGE_EXTS.has(ext)) return DELIVERABLE_MEDIA_CATEGORIES.IMAGE;
  if (DOCUMENT_EXTS.has(ext)) return DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT;
  if (ARCHIVE_EXTS.has(ext)) return DELIVERABLE_MEDIA_CATEGORIES.ARCHIVE;
  if (CODE_EXTS.has(ext)) return DELIVERABLE_MEDIA_CATEGORIES.CODE;
  return DELIVERABLE_MEDIA_CATEGORIES.OTHER;
}

function hasUnsafeJsonbCodeUnit(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function normalizeDeliverableTags(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return null;
    const tag = entry.trim();
    if (!tag) continue;
    if (hasUnsafeJsonbCodeUnit(tag)) return null;
    if (tag.length > DELIVERABLE_LIMITS.MAX_TAG_CHARS) return null;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length > DELIVERABLE_LIMITS.MAX_TAGS) return null;
  }
  return out;
}

export function computeDeliverableSingleDedupKey(
  item: Pick<DeliverableItemInput, 'kind' | 'serverId' | 'targetPath' | 'cloudDocId' | 'targetUrl'>,
  fallbackServerId?: string | null,
): string | null {
  let raw: string | null = null;
  if (item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR) {
    const path = item.targetPath?.trim();
    if (path) {
      const serverId = item.serverId?.trim() || fallbackServerId?.trim() || '';
      raw = `single:${serverId}:${path}`;
    }
  } else if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    const docId = item.cloudDocId?.trim();
    if (docId) raw = `single:cdoc:${docId}`;
  } else if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
    const url = item.targetUrl?.trim();
    if (url) raw = `single:url:${url}`;
  }
  if (!raw || raw.length > DELIVERABLE_LIMITS.MAX_DEDUP_KEY_CHARS) return null;
  return raw;
}

export function deliverableItemIdentityKey(
  item: Pick<DeliverableItemInput, 'kind' | 'serverId' | 'targetPath' | 'cloudDocId' | 'targetUrl'>,
): string {
  if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    return `${item.kind}|${item.cloudDocId?.trim() ?? ''}`;
  }
  if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
    return `${item.kind}|${item.targetUrl?.trim() ?? ''}`;
  }
  return `${item.kind}|${item.serverId?.trim() ?? ''}|${item.targetPath?.trim() ?? ''}`;
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}
