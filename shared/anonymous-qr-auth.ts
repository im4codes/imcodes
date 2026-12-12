/**
 * Shared contract for anonymous device self-enrollment (`unclaimed` nodes)
 * and QR-code mobile login / device claiming (`claim_only` / `login_and_claim`).
 *
 * Security invariants:
 * - QR payloads carry ONLY an opaque random `sessionId` and `qrSecret`, NEVER
 *   raw server credentials, user session tokens, or API keys.
 * - Unclaimed nodes belong to the reserved non-loginable sentinel principal
 *   `ANONYMOUS_USER_ID` (`status = 'disabled'`) and are restricted strictly to
 *   heartbeat + remote desktop local-password / attended-direct signaling until claimed.
 */

export const ANONYMOUS_USER_ID = '__imcodes_anonymous__' as const;

export const SERVER_CLAIM_STATE = {
  UNCLAIMED: 'unclaimed',
  CLAIMED: 'claimed',
} as const;
export type ServerClaimState = (typeof SERVER_CLAIM_STATE)[keyof typeof SERVER_CLAIM_STATE];

export const QR_AUTH_MODE = {
  CLAIM_ONLY: 'claim_only',
  LOGIN_AND_CLAIM: 'login_and_claim',
} as const;
export type QrAuthMode = (typeof QR_AUTH_MODE)[keyof typeof QR_AUTH_MODE];

export const QR_AUTH_STATUS = {
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  CONSUMED: 'consumed',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const;
export type QrAuthStatus = (typeof QR_AUTH_STATUS)[keyof typeof QR_AUTH_STATUS];

export const QR_AUTH_MSG = {
  CLAIMED: 'daemon.claim_updated',
} as const;

/** Anonymous unclaimed devices expire after 7 days if offline & unclaimed. */
export const ANONYMOUS_NODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** QR session lifetime (5 minutes). */
export const QR_AUTH_SESSION_TTL_MS = 5 * 60 * 1000;
/** Single-use desktop login exchange window after confirm/poll (2 minutes). */
export const QR_AUTH_EXCHANGE_TTL_MS = 2 * 60 * 1000;

export const ANONYMOUS_ENROLL_PER_IP_HOURLY = 5;
export const ANONYMOUS_ENROLL_PER_IP_DAILY = 15;
export const ANONYMOUS_ENROLL_GLOBAL_ACTIVE_CAP = 50_000;

export const QR_AUTH_CREATE_PER_IP_MINUTELY = 20;
export const QR_AUTH_CREATE_PER_SERVER_MINUTELY = 10;
export const QR_AUTH_POLL_PER_IP_MINUTELY = 120;

export const QR_AUTH_ROUTE_PATH = '/qr-auth' as const;
export const QR_AUTH_DEEP_LINK_SCHEME = 'imcodes:' as const;

const SESSION_ID_RE = /^[a-f0-9]{16,64}$/i;
const SECRET_RE = /^[A-Za-z0-9_-]{24,128}$/;

export function isServerClaimState(value: unknown): value is ServerClaimState {
  return value === SERVER_CLAIM_STATE.UNCLAIMED || value === SERVER_CLAIM_STATE.CLAIMED;
}

export function isQrAuthMode(value: unknown): value is QrAuthMode {
  return value === QR_AUTH_MODE.CLAIM_ONLY || value === QR_AUTH_MODE.LOGIN_AND_CLAIM;
}

export function isQrAuthStatus(value: unknown): value is QrAuthStatus {
  return value === QR_AUTH_STATUS.PENDING
    || value === QR_AUTH_STATUS.CONFIRMED
    || value === QR_AUTH_STATUS.CONSUMED
    || value === QR_AUTH_STATUS.EXPIRED
    || value === QR_AUTH_STATUS.CANCELLED;
}

export function isValidQrAuthId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

export function isValidQrAuthSecret(value: unknown): value is string {
  return typeof value === 'string' && SECRET_RE.test(value);
}

/** Build canonical HTTPS QR URL without any raw daemon or user secrets. */
export function buildQrAuthUrl(origin: string, sessionId: string, qrSecret: string): string {
  const base = new URL(origin);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('qr_auth_invalid_origin');
  }
  if (!isValidQrAuthId(sessionId) || !isValidQrAuthSecret(qrSecret)) {
    throw new Error('qr_auth_invalid_credentials');
  }
  const url = new URL(QR_AUTH_ROUTE_PATH, base.origin);
  url.searchParams.set('s', sessionId);
  url.searchParams.set('t', qrSecret);
  return url.toString();
}

/** Build native deep-link QR payload for mobile scanners. */
export function buildQrAuthDeepLink(sessionId: string, qrSecret: string): string {
  if (!isValidQrAuthId(sessionId) || !isValidQrAuthSecret(qrSecret)) {
    throw new Error('qr_auth_invalid_credentials');
  }
  const params = new URLSearchParams({ s: sessionId, t: qrSecret });
  return `${QR_AUTH_DEEP_LINK_SCHEME}//qr-auth?${params.toString()}`;
}

export interface ParsedQrAuthPayload {
  sessionId: string;
  qrSecret: string;
  origin?: string;
}

/** Parse scanned HTTPS or deep-link QR payload strictly; rejects embedded tokens/paths. */
export function parseQrAuthPayload(raw: string): ParsedQrAuthPayload | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    const isDeepLink = parsed.protocol === QR_AUTH_DEEP_LINK_SCHEME
      && parsed.hostname === 'qr-auth';
    if (!isHttps && !isDeepLink) return null;
    if (isHttps && parsed.pathname !== QR_AUTH_ROUTE_PATH) return null;
    if (parsed.username || parsed.password || parsed.hash) return null;
    const sessionId = parsed.searchParams.get('s');
    const qrSecret = parsed.searchParams.get('t');
    if (!isValidQrAuthId(sessionId) || !isValidQrAuthSecret(qrSecret)) return null;
    return {
      sessionId,
      qrSecret,
      ...(isHttps ? { origin: parsed.origin } : {}),
    };
  } catch {
    return null;
  }
}

export interface DaemonClaimUpdatedMessage {
  type: typeof QR_AUTH_MSG.CLAIMED;
  claimState: typeof SERVER_CLAIM_STATE.CLAIMED;
  serverId: string;
  userId: string;
  nodeId?: string;
  teamId?: string | null;
  serverName?: string;
}

export const LOCAL_QR_PANEL_STATUS = Object.freeze({
  IDLE: 'idle',
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
  ERROR: 'error',
} as const);

export type LocalQrPanelStatus =
  typeof LOCAL_QR_PANEL_STATUS[keyof typeof LOCAL_QR_PANEL_STATUS];

const LOCAL_QR_PANEL_STATUS_SET = new Set<string>(Object.values(LOCAL_QR_PANEL_STATUS));

export interface RemoteDesktopLocalQrState {
  status: LocalQrPanelStatus;
  qrUrl?: string;
  qrSize?: number;
  qrPath?: string;
  expiresAt?: number;
  error?: string;
}

/**
 * Sanitize QR state exposed to local browser UI. Never forwards `pollSecret`,
 * `sessionId`, or raw daemon tokens.
 */
export function sanitizeRemoteDesktopLocalQrState(
  value: unknown,
): RemoteDesktopLocalQrState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.status !== 'string' || !LOCAL_QR_PANEL_STATUS_SET.has(raw.status)) {
    return undefined;
  }
  const out: RemoteDesktopLocalQrState = {
    status: raw.status as LocalQrPanelStatus,
  };
  if (typeof raw.qrUrl === 'string' && raw.qrUrl.length > 0 && raw.qrUrl.length <= 512) {
    try {
      const parsed = new URL(raw.qrUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        out.qrUrl = parsed.toString();
      }
    } catch {
      // ignore invalid URL
    }
  }
  if (
    typeof raw.qrSize === 'number'
    && Number.isSafeInteger(raw.qrSize)
    && raw.qrSize >= 21
    && raw.qrSize <= 200
  ) {
    out.qrSize = raw.qrSize;
  }
  if (typeof raw.qrPath === 'string' && raw.qrPath.length > 0 && raw.qrPath.length <= 200_000) {
    out.qrPath = raw.qrPath;
  }
  if (typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0) {
    out.expiresAt = raw.expiresAt;
  }
  if (typeof raw.error === 'string' && raw.error.length > 0) {
    out.error = raw.error.slice(0, 120);
  }
  return out;
}
