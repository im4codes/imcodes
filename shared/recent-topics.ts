export const RECENT_TOPICS_SUBPATH = '/recent-topics' as const;
export const RECENT_TOPICS_API_PATH = `/api${RECENT_TOPICS_SUBPATH}` as const;
export const RECENT_TOPICS_UPDATED_WS_TYPE = 'recent_topics.updated' as const;

export type RecentTopicsUpdatedAction = 'upsert' | 'update' | 'delete';

export interface RecentTopicsUpdatedWsMessage {
  type: typeof RECENT_TOPICS_UPDATED_WS_TYPE;
  action: RecentTopicsUpdatedAction;
  topicId?: string;
  serverId?: string | null;
  sessionName?: string | null;
  ts: number;
}

export const RECENT_TOPIC_MCP_TOOLS = {
  RECORD: 'record_topic',
  LIST: 'list_topics',
  DELETE: 'delete_topic',
} as const;
export type RecentTopicMcpToolName = typeof RECENT_TOPIC_MCP_TOOLS[keyof typeof RECENT_TOPIC_MCP_TOOLS];
export const RECENT_TOPIC_MCP_TOOL_NAME_LIST: readonly RecentTopicMcpToolName[] = Object.freeze([
  RECENT_TOPIC_MCP_TOOLS.RECORD,
  RECENT_TOPIC_MCP_TOOLS.LIST,
  RECENT_TOPIC_MCP_TOOLS.DELETE,
]);

export const RECENT_TOPIC_STATUSES = {
  ACTIVE: 'active',
  DONE: 'done',
  BLOCKED: 'blocked',
} as const;
export type RecentTopicStatus = typeof RECENT_TOPIC_STATUSES[keyof typeof RECENT_TOPIC_STATUSES];
export const RECENT_TOPIC_STATUS_LIST: readonly RecentTopicStatus[] = Object.freeze([
  RECENT_TOPIC_STATUSES.ACTIVE,
  RECENT_TOPIC_STATUSES.DONE,
  RECENT_TOPIC_STATUSES.BLOCKED,
]);

export const RECENT_TOPIC_SCOPES = {
  ALL: 'all',
  SERVER: 'server',
  SESSION: 'session',
} as const;
export type RecentTopicScope = typeof RECENT_TOPIC_SCOPES[keyof typeof RECENT_TOPIC_SCOPES];
export const RECENT_TOPIC_SCOPE_LIST: readonly RecentTopicScope[] = Object.freeze([
  RECENT_TOPIC_SCOPES.ALL,
  RECENT_TOPIC_SCOPES.SERVER,
  RECENT_TOPIC_SCOPES.SESSION,
]);

export const RECENT_TOPIC_LIMITS = {
  DEFAULT_PAGE_SIZE: 30,
  MAX_PAGE_SIZE: 100,
  MAX_ID_CHARS: 128,
  MAX_TOPIC_KEY_CHARS: 128,
  MAX_TITLE_CHARS: 120,
  MAX_SUMMARY_CHARS: 600,
  MAX_QUERY_CHARS: 200,
  MAX_EVENT_ID_CHARS: 512,
  MAX_SESSION_NAME_CHARS: 255,
  MAX_SERVER_NAME_CHARS: 255,
  MAX_PROJECT_NAME_CHARS: 255,
  MAX_PROJECT_DIR_CHARS: 2048,
  MAX_MOUNT_QUOTE_CHARS: 160,
  MAX_MERGE_IDS: 5,
  MAX_UNPINNED_ACTIVE: 200,
  AUTO_ARCHIVE_MAX_AGE_DAYS: 30,
  AUTO_ARCHIVE_MAX_AGE_MS: 30 * 24 * 60 * 60 * 1000,
} as const;

export const RECENT_TOPIC_ERRORS = {
  INVALID_PAYLOAD: 'recent_topic_invalid_payload',
  NOT_FOUND: 'recent_topic_not_found',
  FORBIDDEN: 'recent_topic_forbidden',
  SCOPE_REQUIRED: 'recent_topic_scope_required',
  USER_TRIGGER_REQUIRED: 'recent_topic_user_trigger_required',
} as const;

export interface RecentTopicRecord {
  id: string;
  userId: string;
  serverId: string | null;
  serverName: string | null;
  sessionName: string | null;
  subSessionLabel?: string | null;
  mainSessionName: string | null;
  mainSessionLabel: string | null;
  projectName: string | null;
  projectDir: string | null;
  topicKey: string | null;
  title: string;
  summary: string;
  status: RecentTopicStatus;
  startEventId: string | null;
  startEventTs: number | null;
  endEventId: string | null;
  endEventTs: number | null;
  turnCount: number;
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RecordRecentTopicInput {
  topicId?: string;
  topicKey?: string;
  title?: string;
  summary?: string;
  status?: RecentTopicStatus;
  serverId?: string | null;
  serverName?: string | null;
  sessionName?: string | null;
  projectName?: string | null;
  projectDir?: string | null;
  startEventId?: string | null;
  startEventTs?: number | null;
  endEventId?: string | null;
  endEventTs?: number | null;
  /** Candidate start anchor used ONLY on INSERT or when existing start_event_id is NULL (never overwrites an existing start). */
  defaultStartEventId?: string | null;
  defaultStartEventTs?: number | null;
  /** Candidate end anchor used ONLY when creating or updating a topic from the same origin session. */
  defaultEndEventId?: string | null;
  defaultEndEventTs?: number | null;
  /** When true, atomically mark prior active topics in the same (user, server, session) as done without updating their updated_at. */
  closePreviousActive?: boolean;
  /** Same-session topic IDs (up to MAX_MERGE_IDS) to atomically merge into the target topic and delete. */
  mergeTopicIds?: string[];
  pinned?: boolean;
  archived?: boolean;
}

export interface UpdateRecentTopicInput {
  title?: string;
  summary?: string;
  status?: RecentTopicStatus;
  pinned?: boolean;
  archived?: boolean;
  startEventId?: string | null;
  startEventTs?: number | null;
  endEventId?: string | null;
  endEventTs?: number | null;
}

export interface RecentTopicCounts {
  total: number;
  pinned: number;
  active: number;
}

export interface RecentTopicListResponse {
  items: RecentTopicRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: RecentTopicCounts;
}

export function isRecentTopicStatus(value: unknown): value is RecentTopicStatus {
  return typeof value === 'string' && (RECENT_TOPIC_STATUS_LIST as readonly string[]).includes(value);
}

export function isRecentTopicScope(value: unknown): value is RecentTopicScope {
  return typeof value === 'string' && (RECENT_TOPIC_SCOPE_LIST as readonly string[]).includes(value);
}

export function escapeRecentTopicLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Format a compact single-line quote capsule attached to the target composer
 * when jumping from a Recent Topic card so the AI immediately inherits context.
 */
export function formatTopicMountQuote(
  topic: Pick<RecentTopicRecord, 'title' | 'summary'>,
  locale?: string,
): string {
  const title = collapseWhitespace(topic.title ?? '');
  const summary = collapseWhitespace(topic.summary ?? '');
  if (!title && !summary) return '';

  const isZh = typeof locale === 'string' && /^zh\b/i.test(locale.trim());
  const maxTotal = RECENT_TOPIC_LIMITS.MAX_MOUNT_QUOTE_CHARS;

  const prefix = isZh ? '[关于话题「' : '[Regarding topic "';
  const titleClose = isZh ? '」' : '"';
  const sep = isZh ? '：' : ': ';
  const suffix = ']';

  if (!title) {
    const labelPrefix = isZh ? '[关于话题：' : '[Regarding topic: ';
    const bodyBudget = Math.max(1, maxTotal - labelPrefix.length - suffix.length);
    return `${labelPrefix}${truncateText(summary, bodyBudget)}${suffix}`;
  }

  const titleOnlyOverhead = prefix.length + titleClose.length + suffix.length;
  const maxTitle = Math.max(1, Math.min(72, maxTotal - titleOnlyOverhead));
  const safeTitle = truncateText(title, maxTitle);
  const skipSummary = !summary || summary === title || summary === safeTitle;
  if (skipSummary) {
    return `${prefix}${safeTitle}${titleClose}${suffix}`;
  }

  const summaryBudget = maxTotal - (prefix.length + safeTitle.length + titleClose.length + sep.length + suffix.length);
  if (summaryBudget < 6) {
    return `${prefix}${safeTitle}${titleClose}${suffix}`;
  }
  return `${prefix}${safeTitle}${titleClose}${sep}${truncateText(summary, summaryBudget)}${suffix}`;
}
