/**
 * Shared contract for sub-session Pin (`transportConfig.pinned === true`).
 *
 * Pinned sub-sessions remain pinned at the front of the sub-session bar AND are
 * automatically excluded from Task Pairs, execution-pool automatic picks,
 * explicit pair assignments/reassignments, peer-audit pools, and execution-pool
 * batch model switches — while remaining reachable for ordinary messaging
 * (`send_im_message` / Quick Collab).
 *
 * Stored inside the existing `sub_sessions.transport_config` JSONB column on
 * the server and `SessionRecord.transportConfig` in daemon SQLite so zero
 * database migrations are required.
 */

export const SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY = 'pinned' as const;

export const SUBSESSION_PIN_WIRE_MSG = Object.freeze({
  /** Daemon -> Server targeted sync after an MCP `session_pin` mutation. */
  SYNC: 'subsession.pin_sync',
  /** Daemon -> Server ack after applying (or rejecting) a server-relayed incognito pin update. */
  ACK: 'subsession.pin_ack',
  /** Server -> Browsers targeted broadcast after DB/in-memory commit. */
  UPDATED: 'subsession.pin_updated',
} as const);

export type SubSessionPinWireMsgType =
  typeof SUBSESSION_PIN_WIRE_MSG[keyof typeof SUBSESSION_PIN_WIRE_MSG];

/** Local daemon hook ingress for `session_pin`. */
export const MEMORY_MCP_SESSION_PIN_HOOK_PATH = '/session/pin' as const;

export const SESSION_PIN_ERROR = Object.freeze({
  INVALID_REQUEST: 'invalid_request',
  SCOPE_FORBIDDEN: 'scope_forbidden',
  SESSION_NOT_FOUND: 'session_not_found',
  NOT_SUBSESSION: 'not_subsession',
  INTERNAL_ERROR: 'internal_error',
} as const);

export type SessionPinErrorCode =
  typeof SESSION_PIN_ERROR[keyof typeof SESSION_PIN_ERROR];

export interface SubSessionPinActivePair {
  taskId: string;
  role: 'executor' | 'auditor';
  status: string;
}

export interface SubSessionPinResult {
  ok: true;
  target: string;
  pinned: boolean;
  changed: boolean;
  /** True while the daemon has not yet received a matching committed echo from the server. */
  syncPending?: boolean;
  activeOpenPairs?: SubSessionPinActivePair[];
}

export interface SubSessionPinErrorResult {
  ok: false;
  error: SessionPinErrorCode;
  message: string;
}

export type SubSessionPinResponse =
  | SubSessionPinResult
  | SubSessionPinErrorResult;

export interface SubSessionPinInput {
  target?: string;
  pinned: boolean;
}

function parseTransportConfigObject(raw: unknown): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  let value: unknown = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * True when a session record, sub-session DTO, or raw `transportConfig` marks
 * the sub-session as pinned (`pinned === true`).
 */
export function isSubSessionPinned(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const obj = input as Record<string, unknown>;
  if ('transportConfig' in obj) {
    const tc = parseTransportConfigObject(obj.transportConfig);
    return tc?.[SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY] === true;
  }
  if ('transport_config' in obj) {
    const tc = parseTransportConfigObject(obj.transport_config);
    return tc?.[SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY] === true;
  }
  return obj[SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY] === true;
}

/**
 * Return a cloned `transportConfig` with `pinned` set to `true` or deleted
 * when `false`, preserving all sibling keys (`uiLocale`, supervision snapshot,
 * etc.). Returns `undefined` when clearing leaves zero keys unless
 * `options.emptyAsObject` is `true` (useful for explicit HTTP PATCH clears).
 */
export function patchTransportConfigPinned(
  transportConfig: unknown,
  pinned: boolean,
  options?: { emptyAsObject?: boolean },
): Record<string, unknown> | undefined {
  const base = parseTransportConfigObject(transportConfig);
  const next: Record<string, unknown> = base ? { ...base } : {};
  if (pinned) {
    next[SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY] = true;
  } else {
    delete next[SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY];
  }
  if (Object.keys(next).length === 0) {
    return options?.emptyAsObject ? {} : undefined;
  }
  return next;
}

export function normalizeSubSessionPinInput(
  raw: unknown,
): { ok: true; value: SubSessionPinInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'request body must be an object' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pinned !== 'boolean') {
    return { ok: false, error: 'pinned (boolean) is required' };
  }
  if (obj.target !== undefined && obj.target !== null && typeof obj.target !== 'string') {
    return { ok: false, error: 'target must be a string when provided' };
  }
  const target = typeof obj.target === 'string' && obj.target.trim() ? obj.target.trim() : undefined;
  return {
    ok: true,
    value: {
      ...(target ? { target } : {}),
      pinned: obj.pinned,
    },
  };
}
