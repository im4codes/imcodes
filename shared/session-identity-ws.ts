import {
  SESSION_IDENTITY_MAX_CHARS,
  SESSION_IDENTITY_SCOPE_KEY_MAX_CHARS,
  SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS,
  type SessionIdentityProfile,
} from './session-identity.js';
import type {
  SessionIdentityInternalManagedBlock,
  SessionIdentitySetMode,
} from './session-identity-guard.js';

/**
 * PROJECT/SESSION-scope identity content lives on the owning daemon's local
 * disk, never on the server (owner rule, tsk_cd_identity_daemon_storage: the
 * server keeps only {scope, scopeKey, sha256, revision, updatedAt,
 * sourceDaemonServerId}). This protocol is how the server reaches that
 * content over the daemon's existing WebSocket connection -- no HTTP in
 * either direction, so a flaky daemon<->server HTTP link (502s through a
 * proxy) can never make a save or apply time out.
 *
 * - LOCAL_REQUEST / LOCAL_RESPONSE: server -> daemon RPC (get/set/delete a
 *   PROJECT/SESSION profile on disk), correlated by requestId via
 *   DaemonRequestTracker, mirroring the memory.get_sources_request pattern.
 * - PUSH: server -> daemon, fire-and-forget delivery of USER-scope content
 *   (which still lives on the server) whenever it changes or a daemon
 *   (re)connects with a stale hash -- replaces the daemon's old 60s HTTP
 *   poll entirely.
 * - MIGRATE_REQUEST / MIGRATE_RESPONSE / MIGRATE_CONFIRM: one-time,
 *   daemon-initiated pull of a daemon's own PROJECT/SESSION rows that still
 *   have content sitting on the server from before this change shipped.
 *   Daemon-initiated (not server-initiated) because only the daemon knows
 *   which scope keys are actually its own; the server cannot infer that from
 *   a bare project id/name. Zero data loss: the server clears a row's
 *   content only after the daemon confirms it persisted and hash-verified it.
 */

export const SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1 = 'session-identity.project-sync.v1' as const;
export const SESSION_IDENTITY_NOTIFY_CHANNEL = 'imcodes_session_identity_sync' as const;
export const SESSION_IDENTITY_REPORT_HOOK_PATH = '/session-identity/report' as const;
export const SESSION_IDENTITY_HOOK_TOKEN_HEADER = 'x-imcodes-hook-token' as const;
/**
 * Bounded IPC request byte budget for `/session-identity/report`: fits a
 * full 100K-code-point identity with worst-case JSON escaping (`\uXXXX` = 6
 * bytes/code point) plus scopeKey, sourceFile, and JSON envelope overhead.
 */
export const SESSION_IDENTITY_REPORT_MAX_BODY_BYTES = (
  SESSION_IDENTITY_MAX_CHARS
  + SESSION_IDENTITY_SCOPE_KEY_MAX_CHARS
  + SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS
) * 6 + 4_096;

export const SESSION_IDENTITY_WS = {
  LOCAL_REQUEST: 'session_identity.local_request',
  LOCAL_RESPONSE: 'session_identity.local_response',
  PUSH: 'session_identity.push',
  MIGRATE_REQUEST: 'session_identity.migrate_request',
  MIGRATE_RESPONSE: 'session_identity.migrate_response',
  MIGRATE_CONFIRM: 'session_identity.migrate_confirm',
  /**
   * Daemon -> server, fire-and-forget: an MCP tool (an agent running on the
   * daemon) wrote/cleared a non-canonical PROJECT or SESSION profile straight to local disk
   * (the daemon is the source of truth, no round trip needed to complete the
   * write); this just keeps the server's metadata row and any browser
   * watching the scope in sync.
   */
  LOCAL_REPORT: 'session_identity.local_report',
  /**
   * Daemon -> server, fire-and-forget: an MCP tool wrote/cleared the
   * USER-scope profile. Content still lives on the server for this scope, so
   * this carries the full content (capped at 100k chars); the server
   * persists it and re-pushes to the user's other online daemons.
   */
  USER_REPORT: 'session_identity.user_report',
  /**
   * Daemon -> server, fire-and-forget: an MCP tool wrote/cleared a canonical
   * cross-device PROJECT profile. Server persists it in PG, notifies all pods
   * via PG NOTIFY, and pushes to sibling daemons holding that canonical project.
   */
  PROJECT_REPORT: 'session_identity.project_report',
  /**
   * Server -> daemon, correlated by `requestId`: bounded CAS acknowledgement
   * for `USER_REPORT` and `PROJECT_REPORT` writes (emitted even when sibling
   * broadcast dedup short-circuits or sender is excluded from broadcast).
   */
  REPORT_ACK: 'session_identity.report_ack',
  /**
   * Daemon -> server, on connect/reconnect or new canonical project session:
   * daemon declares ONLY the canonical project keys it holds locally along with
   * their current synced contentHash/revision so server pushes only changed entries.
   */
  PROJECT_SYNC_REQUEST: 'session_identity.project_sync_request',
  /**
   * Browser -> server -> browser, phase 2 (identity-over-lease): a tiny,
   * server-only control call, never touching the daemon. Resolves the
   * canonical PROJECT/SESSION scope key (server-side
   * resolveSessionIdentityProjectKey, mirroring the HTTP route's
   * canonicalScopeKey callback) and the CURRENT hash/revision from the
   * server's own session_identity_metadata row -- kept in sync on every
   * SET regardless of source (web or MCP), so this needs no daemon round
   * trip. The browser skips a content fetch entirely when its cache
   * already has this hash (owner rule: "server 的 hash 与缓存一致时不传输").
   *
   * Owner-only: the identity-over-lease P2P path is not attempted by a
   * share participant. `ok: false` (not the daemon owner, or nothing
   * resolved) tells the caller to fall back to the existing HTTP relay
   * path, which already has full share-coverage access control.
   */
  RESOLVE_QUERY: 'session_identity.resolve_query',
  RESOLVE_RESPONSE: 'session_identity.resolve_response',
  /**
   * Server -> browser, fire-and-forget: lightweight metadata-only notification
   * emitted when an identity profile changes via MCP, Web HTTP, or cross-pod
   * PG NOTIFY. Contains no content; open SessionIdentityTabs panels subscribe
   * to refresh automatically. Older browsers ignore unknown types safely.
   */
  CHANGED: 'session_identity.changed',
} as const;

export type SessionIdentityWsType = typeof SESSION_IDENTITY_WS[keyof typeof SESSION_IDENTITY_WS];

/** Each attempt must settle well inside the browser's HTTP request lifetime. */
export const SESSION_IDENTITY_LOCAL_RPC_TIMEOUT_MS = 8_000;
/** Bounded WS wait for `REPORT_ACK` on USER_REPORT / PROJECT_REPORT mutations. */
export const SESSION_IDENTITY_REPORT_ACK_TIMEOUT_MS = 4_000;
/** Hook HTTP IPC wait covering the WS ack round-trip plus local framing margin. */
export const SESSION_IDENTITY_REPORT_HOOK_TIMEOUT_MS = 5_000;

export const SESSION_IDENTITY_LOCAL_OPS = {
  GET: 'get',
  SET: 'set',
  DELETE: 'delete',
  HISTORY: 'history',
  RESTORE: 'restore',
} as const;

export type SessionIdentityLocalOp = typeof SESSION_IDENTITY_LOCAL_OPS[keyof typeof SESSION_IDENTITY_LOCAL_OPS];

export interface SessionIdentityLocalRequest {
  type: typeof SESSION_IDENTITY_WS.LOCAL_REQUEST;
  requestId: string;
  op: SessionIdentityLocalOp;
  scope: 'project' | 'session' | 'pair';
  scopeKey: string;
  /** SET only. */
  content?: string;
  source?: 'web' | 'mcp';
  sourceFile?: string;
  /** HISTORY only. */
  historyId?: number;
  includeContent?: boolean;
  /** RESTORE only. */
  expectedContentHash?: string | null;
}

export interface SessionIdentityLocalResponse {
  type: typeof SESSION_IDENTITY_WS.LOCAL_RESPONSE;
  requestId: string;
  status: 'ok' | 'error';
  op: SessionIdentityLocalOp;
  scope: 'project' | 'session' | 'pair';
  scopeKey: string;
  /** GET only, when found. */
  content?: string;
  /** GET (found)/SET/RESTORE: absent means "no profile" (GET miss, or DELETE result). */
  contentHash?: string;
  revision?: number;
  updatedAt?: number;
  /** HISTORY / RESTORE only. */
  entries?: unknown[];
  entry?: unknown;
  restored?: boolean;
  deleted?: boolean;
  previousHistoryId?: number;
  currentContentHash?: string | null;
  error?: string;
}

export interface ProtectedCloudDocPushEntry {
  docId: string;
  text: string;
}

export interface SessionIdentityPushMessage {
  type: typeof SESSION_IDENTITY_WS.PUSH;
  scope: 'user' | 'project';
  /** Canonical projectId when scope === 'project'. */
  scopeKey?: string;
  deleted?: boolean;
  content?: string;
  contentHash?: string;
  revision?: number;
  updatedAt?: number;
  authorizedSessionNames?: string[];
  aclEpoch?: number;
  protectedCloudDocsOverlay?: string;
  protectedCloudDocEntries?: ProtectedCloudDocPushEntry[];
}

export interface SessionIdentityProjectReport {
  type: typeof SESSION_IDENTITY_WS.PROJECT_REPORT;
  scopeKey: string;
  deleted?: boolean;
  content?: string;
  source?: 'web' | 'mcp';
  sourceFile?: string;
  requestId?: string;
  baseContentHash?: string | null;
  baseRevision?: number | null;
  mode?: SessionIdentitySetMode;
  changeSummary?: string;
  addRules?: string[];
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
}

export type SessionIdentityReportAckStatus =
  | 'saved'
  | 'unchanged'
  | 'conflict'
  | 'blocked'
  | 'rejected';

export interface SessionIdentityReportAck {
  type: typeof SESSION_IDENTITY_WS.REPORT_ACK;
  requestId: string;
  ok: boolean;
  status: SessionIdentityReportAckStatus;
  profile?: SessionIdentityProfile | null;
  revision?: number;
  updatedAt?: number;
  deleted?: boolean;
  previousHistoryId?: number;
  error?: string;
  code?: string;
  missingUnitPreviews?: string[];
}

export interface SessionIdentityProjectSyncCandidate {
  scopeKey: string;
  contentHash?: string;
  revision?: number;
}

export interface SessionIdentityProjectSyncRequest {
  type: typeof SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST;
  projects: SessionIdentityProjectSyncCandidate[];
  /** True when reporting incremental newly active key(s) rather than replacing the full active set. */
  incremental?: boolean;
  /** Optional multi-chunk snapshot coordination when active canonical projects exceed 256. */
  batchId?: string;
  chunkIndex?: number;
  totalChunks?: number;
}

export interface SessionIdentityChangedMessage {
  type: typeof SESSION_IDENTITY_WS.CHANGED;
  scope: 'user' | 'project' | 'pair' | 'session';
  scopeKey: string;
  revision?: number;
  deleted?: boolean;
  updatedAt: number;
  source?: 'web' | 'mcp';
  localOverride?: boolean;
}

export interface SessionIdentityNotifyPayload {
  userId: string;
  scope: 'project' | 'user';
  scopeKey: string;
  revision: number;
  deleted: boolean;
  contentHash?: string;
  excludeServerId?: string;
  source?: 'web' | 'mcp';
  updatedAt?: number;
  originPodId?: string;
}

/** Daemon -> server: "here are the scope keys I might own; send me any content you still have for them." */
export interface SessionIdentityMigrateRequest {
  type: typeof SESSION_IDENTITY_WS.MIGRATE_REQUEST;
  requestId: string;
  candidates: Array<{ scope: 'project' | 'session'; scopeKey: string }>;
}

export interface SessionIdentityMigrateRow {
  scope: 'project' | 'session';
  scopeKey: string;
  content: string;
  contentHash: string;
  /** Pre-truncation server content_hash when sync truncated legacy >100K content, so MIGRATE_CONFIRM matches PG. */
  originalContentHash?: string;
  revision: number;
  updatedAt: number;
}

export interface SessionIdentityMigrateResponse {
  type: typeof SESSION_IDENTITY_WS.MIGRATE_RESPONSE;
  requestId: string;
  rows: SessionIdentityMigrateRow[];
}

/** Daemon -> server, fire-and-forget: persisted + hash-verified, safe to clear the server row now. */
export interface SessionIdentityMigrateConfirm {
  type: typeof SESSION_IDENTITY_WS.MIGRATE_CONFIRM;
  confirmed: Array<{ scope: 'project' | 'session'; scopeKey: string; contentHash: string }>;
}

export interface SessionIdentityLocalReport {
  type: typeof SESSION_IDENTITY_WS.LOCAL_REPORT;
  scope: 'project' | 'session' | 'pair';
  scopeKey: string;
  deleted?: boolean;
  contentHash?: string;
  contentLength?: number;
  revision?: number;
  updatedAt?: number;
  source?: 'web' | 'mcp';
  sourceFile?: string;
}

export interface SessionIdentityUserReport {
  type: typeof SESSION_IDENTITY_WS.USER_REPORT;
  deleted?: boolean;
  content?: string;
  source?: 'web' | 'mcp';
  sourceFile?: string;
  requestId?: string;
  baseContentHash?: string | null;
  mode?: SessionIdentitySetMode;
  changeSummary?: string;
  addRules?: string[];
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
}

export interface SessionIdentityResolveQuery {
  type: typeof SESSION_IDENTITY_WS.RESOLVE_QUERY;
  requestId: string;
  scope: 'project' | 'session';
  sessionName: string;
}

export interface SessionIdentityResolveResponse {
  type: typeof SESSION_IDENTITY_WS.RESOLVE_RESPONSE;
  requestId: string;
  ok: boolean;
  scopeKey?: string;
  contentHash?: string;
  revision?: number;
  updatedAt?: number;
}
