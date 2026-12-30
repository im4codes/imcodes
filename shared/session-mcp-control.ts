/**
 * Shared protocol constants, validation helpers, and types for the
 * `session_rename` and `session_create` IM.codes MCP tools across daemon,
 * server, and cross-server / cross-pod RPC.
 */
import { SESSION_IDENTITY_SESSION_MAX_CHARS } from './session-identity.js';

export const SESSION_CONTROL_RPC_MSG = Object.freeze({
  RENAME_REQUEST: 'collab.session_rename_request',
  RENAME_RESPONSE: 'collab.session_rename_response',
  /** Server -> Daemon final outcome after Server DB commit succeeds or aborts/fails. */
  RENAME_FINALIZE: 'collab.session_rename_finalize',
  CREATE_REQUEST: 'collab.session_create_request',
  CREATE_RESPONSE: 'collab.session_create_response',
  /** Daemon -> Server sync when a local MCP call changes a main session's display label. */
  RELABEL_SYNC: 'session.relabel_sync',
  /** Server -> Browser targeted label-only update for an existing sub-session (never creates rows). */
  SUBSESSION_LABEL_UPDATED: 'subsession.label_updated',
} as const);

export const SESSION_CONTROL_COLLAB_PATHS = Object.freeze({
  RENAME: '/sessions/rename',
  CREATE: '/sessions/create',
} as const);

export const SESSION_LABEL_MAX_CHARS = 128;
/**
 * Bounded body size for the `/session/create` hook endpoint derived from the
 * authoritative `SESSION_IDENTITY_SESSION_MAX_CHARS` code-point limit:
 * worst-case JSON escaping (`\u00xx` = 6 UTF-8 bytes per code point) plus
 * 16 KiB headroom for the remaining metadata fields and JSON framing.
 */
export const SESSION_CREATE_HOOK_MAX_BODY_BYTES = SESSION_IDENTITY_SESSION_MAX_CHARS * 6 + 16 * 1024;
export const SESSION_RENAME_RPC_TIMEOUT_MS = 10_000;
/** Bounded lock_timeout for the atomic rename+receipt transaction on PostgreSQL. */
export const SESSION_RENAME_COMMIT_LOCK_TIMEOUT_MS = 1_500;
/** Bounded statement_timeout for the atomic rename+receipt transaction on PostgreSQL. */
export const SESSION_RENAME_COMMIT_STATEMENT_TIMEOUT_MS = 2_000;
/** Maximum waiter drain duration once an executor atomically enters `committing` (> statement_timeout). */
export const SESSION_RENAME_COMMIT_DRAIN_MS = 3_000;
/** End-to-end client timeout covering Server RPC deadline + DB pool acquire (5s) + commit drain + headroom. */
export const SESSION_RENAME_CLIENT_TIMEOUT_MS = SESSION_RENAME_RPC_TIMEOUT_MS + 5_000 + SESSION_RENAME_COMMIT_DRAIN_MS + 2_000;
export const SESSION_CREATE_RPC_TIMEOUT_MS = 30_000;

export const SESSION_RENAME_ERROR = Object.freeze({
  INVALID_REQUEST: 'validation_failed',
  SCOPE_FORBIDDEN: 'scope_forbidden',
  SESSION_NOT_FOUND: 'session_not_found',
  CONFLICT: 'conflict',
  INTERNAL_ERROR: 'internal_error',
} as const);
export type SessionRenameErrorCode = typeof SESSION_RENAME_ERROR[keyof typeof SESSION_RENAME_ERROR];

export const SESSION_CREATE_KINDS = Object.freeze({
  MAIN: 'main',
  SUB: 'sub',
} as const);
export type SessionCreateKind = typeof SESSION_CREATE_KINDS[keyof typeof SESSION_CREATE_KINDS];

export const SESSION_CREATE_ERROR = Object.freeze({
  INVALID_REQUEST: 'validation_failed',
  SCOPE_FORBIDDEN: 'scope_forbidden',
  DUPLICATE_ACTIVE_SESSION: 'duplicate_active_session',
  TEST_SESSION_BLOCKED: 'test_session_blocked',
  UNSUPPORTED_AGENT_TYPE: 'unsupported_agent_type',
  INTERNAL_ERROR: 'internal_error',
} as const);
export type SessionCreateErrorCode = typeof SESSION_CREATE_ERROR[keyof typeof SESSION_CREATE_ERROR];

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Normalize a user/agent supplied session display label.
 * - `null` or empty/whitespace-only string clears the custom label (`null`).
 * - Control characters and strings longer than `SESSION_LABEL_MAX_CHARS` are rejected.
 * - Unicode / CJK characters are preserved verbatim.
 */
export function normalizeSessionLabelInput(
  raw: unknown,
): { ok: true; label: string | null } | { ok: false; error: string } {
  if (raw === null) {
    return { ok: true, label: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'label must be a string or null' };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: 'label must not contain control characters' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, label: null };
  }
  if (trimmed.length > SESSION_LABEL_MAX_CHARS) {
    return { ok: false, error: `label must not exceed ${SESSION_LABEL_MAX_CHARS} characters` };
  }
  return { ok: true, label: trimmed };
}

export interface SessionRenameRequest {
  target?: string;
  label: string | null;
  targetServer?: string;
  targetServerId?: string;
}

export interface SessionLabelVersion {
  epoch: string;
  seq: number;
}

/**
 * Determine whether an incoming session label mutation version should replace
 * the previously accepted version for the same session.
 * - Unversioned legacy frames are accepted when no versioned update exists.
 * - A new daemon epoch resets the monotonic sequence baseline.
 * - Within the same epoch, only strictly newer sequences are accepted.
 */
export function isSessionLabelVersionFresh(
  prev: SessionLabelVersion | undefined,
  next: SessionLabelVersion | undefined,
): boolean {
  if (!prev) return true;
  if (!next) return false;
  if (prev.epoch !== next.epoch) return true;
  return next.seq > prev.seq;
}

export function classifySessionLabelVersion(
  prev: { version: SessionLabelVersion; label: string | null } | undefined,
  next: SessionLabelVersion | undefined,
  nextLabel: string | null,
): 'accept' | 'idempotent' | 'stale' {
  if (!prev) return 'accept';
  if (!next) return 'stale';
  if (prev.version.epoch !== next.epoch) return 'accept';
  if (next.seq > prev.version.seq) return 'accept';
  if (next.seq === prev.version.seq && prev.label === nextLabel) return 'idempotent';
  return 'stale';
}

export type SessionRenameResult =
  | {
      ok: true;
      sessionName: string;
      sessionKind: 'main' | 'sub';
      label: string | null;
      labelVersion?: SessionLabelVersion;
      sessionInstanceId?: string | null;
      serverId?: string;
      serverName?: string;
    }
  | {
      ok: false;
      error: string;
      message: string;
    };

export interface SessionCreateRequest {
  kind?: SessionCreateKind;
  project?: string;
  dir?: string;
  agentType?: string;
  label?: string | null;
  model?: string;
  effort?: string;
  pin?: boolean;
  identity?: string;
  targetServer?: string;
  targetServerId?: string;
}

export type SessionCreateResult =
  | {
      ok: true;
      kind?: SessionCreateKind;
      id?: string;
      sessionName: string;
      parentSession?: string;
      projectName: string;
      projectDir: string;
      agentType: string;
      label: string | null;
      model?: string | null;
      effort?: string | null;
      pinned?: boolean;
      identityApplied?: boolean;
      identityHint?: string;
      serverId?: string;
      serverName?: string;
    }
  | {
      ok: false;
      error: string;
      message: string;
    };

export interface CollabSessionRenameHttpRequest {
  targetSession: string;
  label: string | null;
  targetServer?: string;
  targetServerId?: string;
  callerProject?: string;
  callerProjectRoot?: string;
  callerSessionName?: string;
  sharedMachineAuthority?: string;
}

export interface CollabSessionCreateHttpRequest {
  project: string;
  dir?: string;
  agentType?: string;
  label?: string | null;
  model?: string;
  effort?: string;
  targetServer?: string;
  targetServerId?: string;
  callerProject?: string;
  callerProjectRoot?: string;
  callerSessionName?: string;
  sharedMachineAuthority?: string;
}
