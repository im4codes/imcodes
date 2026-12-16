import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Env } from '../env.js';
import { getOAuthProvidersStatus, isEmailAuthEnabled, isHttpFileRelayEnabled } from '../env.js';
import type { Database } from '../db/client.js';
import {
  createUser,
  deleteUser,
  UserDeleteConflictError,
  getUserByEmail,
  getUserById,
  getUserByUsername,
  getUserByVerifiedEmail,
  getSetting,
  seedNewUserDefaultPreferences,
  updateUserStatus,
  withTransaction,
  type DbUser,
} from '../db/queries.js';
import { randomHex, sha256Hex, signJwt, verifyJwt, hashPassword, verifyPassword } from '../security/crypto.js';
import { checkAuthLockout, rateLimiter, recordAuthFailure } from '../security/lockout.js';
import {
  authFailureResponse,
  BIND_ONLY_KEY_SCOPE_REFUSAL,
  COMPANION_CREDENTIAL_REFUSAL,
  CREDENTIAL_KIND_REFUSAL,
  DOC_COLLABORATOR_SCOPE_REFUSAL,
  hasChangedClientIdentity,
  requireAuth,
  resolveAuthOutcome,
  resolveServerWebSocketAccess,
  type ResolveAuthOptions,
} from '../security/authorization.js';
import { API_KEY_SCOPE_BIND_ONLY, isApiKeyScope, normalizeApiKeyScope } from '../../../shared/api-key-bind.js';
import { decryptBindOnlyApiKey, encryptBindOnlyApiKey } from '../security/api-key-bind-secret.js';
import { isAccountSessionJwt } from '../security/account-session-jwt.js';
import {
  buildDesktopSetupCallbackRedirectUrl,
  DESKTOP_SETUP_CALLBACK_QUERY_PARAM,
  parseDesktopSetupCallbackUrl,
} from '../../../shared/desktop-setup-auth.js';
import { alignedSessionIssuedAt, evaluateUserAccess, isUserActive, loadUserAccess, nextSessionValidAfter } from '../security/user-status.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import { publishAccountRevocationTx, revokeAccountEverywhere, revokeCompanionWsSessions } from '../ws/account-watch.js';
import { companionTicketClaims, resolveCompanionProvenanceFromAuth } from '../security/companion-ws.js';
import { WsBridge } from '../ws/bridge.js';
import { invalidatePushReplyBindingsForUser } from './push.js';
import { COOKIE_SESSION, COOKIE_CSRF, COOKIE_ACCOUNTS, HEADER_CSRF } from '../../../shared/cookie-names.js';
import {
  clearAllAccountSlotsCookie,
  isSecureCookieRequest,
  MAX_ACCOUNT_SLOTS,
  parseAccountSlotsCookie,
  removeAccountSlotCookie,
  upsertAccountSlotCookie,
  writeAccountSlotsCookie,
  type AccountCookieSlot,
} from './account-slots.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import { AUTH_IDENTITY_ERRORS } from '../../../shared/auth-identity.js';
import {
  ACCOUNT_SESSION_JWT_TYPE,
  COMPANION_ACCOUNT_SESSION_JWT_TYPE,
  COMPANION_ACCOUNT_TOKEN_TTL_SECONDS,
} from '../../../shared/auth-token-types.js';
import type {
  CompanionAccountInfo,
  CompanionAccountSource,
  CompanionTokenEntry,
} from '../../../shared/multi-account.js';
import { validatePasswordComplexity, USERNAME_REGEX } from '../../../shared/password-rules.js';
import { EMAIL_AUTH_PURPOSE } from '../../../shared/email-auth.js';
import { EmailServiceError } from '../services/email.js';
import {
  consumeEmailVerificationCode,
  getDbClockMs,
  isValidEmail,
  isValidEmailOtp,
  issueEmailVerificationCode,
  normalizeEmail,
  resolveEmailLanguage,
} from '../services/email-auth.js';
import { z } from 'zod';
import logger from '../util/logger.js';
import { CLIENT_CAPABILITIES_HEADER, CLIENT_TIMEZONE_HEADER, DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY } from '../../../shared/http-header-names.js';
import {
  assertEnterpriseSchemaGuardInTx,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseSchemaGuardHttpError,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';
import type { EnterpriseUserSummary, PasswordChangeResponse } from '../../../shared/enterprise-contract.js';
import { rememberClientTimezone } from '../util/client-timezone.js';
import { revokeBrowserAccountSession } from '../services/remote-desktop-account-auth.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { r2RelayConfig } from '../services/r2-relay.js';

export const authRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

const AUTH_NONCE_TTL_MS = 60_000;
const AUTH_NONCE_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const OAUTH_RELAY_KEY_ID = 'oauth-relay';
export const DESKTOP_PASSKEY_NONCE_KEY_ID = 'desktop-passkey';
export const DOC_RELAY_TICKET_PURPOSE = 'doc-relay-ticket';
export const DOC_RELAY_TICKET_ID_PREFIX = `${DOC_RELAY_TICKET_PURPOSE}:`;

let authNonceCleanupDb: Database | null = null;
let authNonceCleanupTimer: ReturnType<typeof setInterval> | null = null;
let authNonceStartupCleanupPromise: Promise<void> | null = null;

// Task 5: Cache-Control: no-store on all auth endpoints
authRoutes.use('/*', async (c, next): Promise<Response | void> => {
  scheduleAuthNonceCleanup(c.env.DB);
  const path = c.req.path;
  const method = c.req.method;
  const isDocCollabAllowedAuthPath =
    (method === 'GET' && (path.endsWith('/user/me') || path.endsWith('/oauth/config') || path.endsWith('/email/config'))) ||
    (method === 'POST' && (path.endsWith('/refresh') || path.endsWith('/logout') || path.endsWith('/relay/verify'))) ||
    path.includes('/github') ||
    path.includes('/google');
  if (!isDocCollabAllowedAuthPath) {
    const resolution = await resolveAuthOutcome(c, { allowChangedClientIdentity: true });
    if (resolution.denied === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED) {
      return authFailureResponse(c, resolution);
    }
    if (resolution.auth?.scope === 'doc_collaborator') {
      return c.json({ error: 'forbidden', reason: DOC_COLLABORATOR_SCOPE_REFUSAL }, 403);
    }
  }
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
});

// ── Shared auth helper ────────────────────────────────────────────────────
// Resolves the authenticated user ID from cookie (browser) or Bearer token (API key / CLI).
// Accepts any Hono Context with Bindings: Env — Variables generic is intentionally widened.
export type AnyAuthContext = { req: { header(name: string): string | undefined }; env: Env; get?: (key: string) => unknown; json?: (data: unknown, status?: number) => Response };

export async function resolveAccountAuth(
  c: AnyAuthContext,
  options?: ResolveAuthOptions,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  // The ONE credential resolver (security/authorization.ts): login cookie / bearer JWT / API key, each followed by the account check, so a
  // disabled or pending user holds no identity here either. Daemon server-tokens and short-lived companion credentials never manage accounts or keys.
  const h = c as unknown as Parameters<typeof resolveAuthOutcome>[0] & Pick<import('hono').Context, 'json'>;
  const resolution = await resolveAuthOutcome(h, options);
  if (resolution.identityChanged || resolution.bindOnlyKeyDenied) {
    return { ok: false, response: authFailureResponse(h, resolution) };
  }
  const auth = resolution.auth;
  if (!auth || auth.serverId || auth.credentialKind === 'daemon') {
    return { ok: false, response: h.json({ error: 'unauthorized' }, 401) };
  }
  if (auth.credentialKind === 'api_key' && auth.apiKeyScope === API_KEY_SCOPE_BIND_ONLY) {
    return { ok: false, response: h.json({ error: 'forbidden', reason: BIND_ONLY_KEY_SCOPE_REFUSAL }, 403) };
  }
  if (auth.credentialKind === 'companion' || auth.companionParentUserId) {
    return { ok: false, response: h.json({ error: 'forbidden', reason: COMPANION_CREDENTIAL_REFUSAL }, 403) };
  }
  if (auth.credentialKind === 'doc_collaborator' || auth.scope === 'doc_collaborator') {
    return { ok: false, response: h.json({ error: 'forbidden', reason: DOC_COLLABORATOR_SCOPE_REFUSAL }, 403) };
  }
  return { ok: true, userId: auth.userId };
}

type AuthAuditEntry = {
  userId?: string;
  serverId?: string;
  action: string;
  details?: Record<string, unknown>;
  ip?: string;
  outcomeCode?: string;
};

type AuthRequestMetadata = {
  platform: string;
  appVersion: string;
  bundleVersion: string;
};

function toClientUser(
  user: Awaited<ReturnType<typeof getUserById>>,
  enterprise: EnterpriseUserSummary | null = null,
  hasPasskey?: boolean,
) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    email: user.email ?? null,
    email_verified: Boolean(user.email_verified_at),
    is_admin: user.is_admin,
    status: user.status,
    has_password: !!user.password_hash,
    ...(hasPasskey !== undefined ? { has_passkey: hasPasskey } : {}),
    password_must_change: Boolean(user.password_must_change),
    enterprise,
  };
}

async function hasUserPasskey(db: Database, userId: string): Promise<boolean> {
  const rows = await db.query<{ id: string }>(
    'SELECT id FROM passkey_credentials WHERE user_id = $1',
    [userId],
  );
  return Array.isArray(rows) && rows.length > 0;
}

export function mapPgUniqueConstraintError(err: unknown): (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES] | null {
  if (!err || typeof err !== 'object' || !('code' in err) || (err as { code?: unknown }).code !== '23505') {
    return null;
  }
  const constraint = 'constraint' in err && typeof err.constraint === 'string' ? err.constraint : '';
  if (constraint === 'idx_users_email_lower') {
    return AUTH_ERROR_CODES.EMAIL_TAKEN;
  }
  if (constraint === 'users_username_key') {
    return AUTH_ERROR_CODES.USERNAME_TAKEN;
  }
  return null;
}

function getAuthRequestMetadata(c: AnyAuthContext): AuthRequestMetadata {
  const platform = (c.req.header('X-Platform') ?? c.req.header('x-platform') ?? 'unknown').trim().toLowerCase() || 'unknown';
  const appVersion = (c.req.header('X-App-Version') ?? c.req.header('x-app-version') ?? 'unknown').trim() || 'unknown';
  const bundleVersion = (c.req.header('X-Bundle-Version') ?? c.req.header('x-bundle-version') ?? 'none').trim() || 'none';
  return { platform, appVersion, bundleVersion };
}

export interface IssueUserAuthSessionOptions {
  userId: string;
  db?: Database;
  native?: boolean;
  deferredNative?: boolean;
  sessionsValidAfter?: number;
  apiKeyLabel?: string;
  now?: number;
  setCookies?: boolean;
  sessionCookieMaxAgeSeconds?: number;
}

export interface IssuedUserAuthSession {
  userId: string;
  accessToken: string;
  refreshToken?: string;
  apiKey?: string;
  keyId?: string;
  applyCookies: () => void;
}

/**
 * Issue a user auth session (access JWT, optional refresh token + DB row, optional native API key,
 * and browser session/CSRF/multi-account cookies).
 */
export async function issueUserAuthSession(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: Context<any>,
  options: IssueUserAuthSessionOptions,
): Promise<IssuedUserAuthSession> {
  const env = c.env as Env;
  const db = options.db ?? env.DB;
  const now = options.now ?? Date.now();
  const deferredNative = Boolean(options.deferredNative);
  const native = Boolean(options.native);
  const iat = options.sessionsValidAfter !== undefined
    ? alignedSessionIssuedAt(options.sessionsValidAfter, now)
    : undefined;
  const accessToken = signJwt(
    {
      sub: options.userId,
      type: ACCOUNT_SESSION_JWT_TYPE,
      ...(iat !== undefined ? { iat } : {}),
    },
    env.JWT_SIGNING_KEY,
    deferredNative ? 15 * 60 : 4 * 3600,
  );

  let refreshRaw: string | undefined;
  if (!deferredNative) {
    refreshRaw = randomHex(32);
    const refreshHash = sha256Hex(refreshRaw);
    await db.execute(
      'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [randomHex(16), options.userId, refreshHash, randomHex(16), now + 30 * 24 * 3600 * 1000, now],
    );
  }

  let apiKey: string | undefined;
  let keyId: string | undefined;
  if (native && !deferredNative) {
    keyId = randomHex(16);
    const rawKey = `deck_${randomHex(32)}`;
    const keyHash = sha256Hex(rawKey);
    await db.execute(
      'INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)',
      [keyId, options.userId, keyHash, options.apiKeyLabel ?? 'native-session', now],
    );
    apiKey = rawKey;
  }

  const applyCookies = (): void => {
    if (deferredNative || !refreshRaw) return;
    const isSecure = isSecureCookieRequest(c);
    setCookie(c, COOKIE_SESSION, accessToken, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: options.sessionCookieMaxAgeSeconds ?? 4 * 3600,
    });
    setCookie(c, 'rcc_refresh', refreshRaw, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 30 * 86400,
    });
    setCookie(c, COOKIE_CSRF, randomHex(32), {
      httpOnly: false,
      secure: isSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 30 * 86400,
    });
    upsertAccountSlotCookie(c, options.userId, refreshRaw, isSecure);
  };

  if (options.setCookies !== false) {
    applyCookies();
  }

  return {
    userId: options.userId,
    accessToken,
    ...(refreshRaw ? { refreshToken: refreshRaw } : {}),
    ...(apiKey && keyId ? { apiKey, keyId } : {}),
    applyCookies,
  };
}

export async function logAuthAudit(c: AnyAuthContext, entry: AuthAuditEntry, db: Database): Promise<void> {
  try {
    const metadata = getAuthRequestMetadata(c);
    const ip = entry.ip ?? ((c.get ? (c.get('clientIp' as never) as string | undefined) : undefined) ?? 'unknown');
    await db.execute(
      'INSERT INTO audit_log (id, user_id, server_id, action, details, ip, platform, app_version, bundle_version, outcome_code, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [
        randomHex(16),
        entry.userId ?? null,
        entry.serverId ?? null,
        entry.action,
        entry.details ? JSON.stringify(entry.details) : null,
        ip,
        metadata.platform,
        metadata.appVersion,
        metadata.bundleVersion,
        entry.outcomeCode ?? 'success',
        Date.now(),
      ],
    );
  } catch (err) {
    logger.error({ action: entry.action, err }, 'Audit log write failed');
  }
}

export async function issueAuthNonce(
  db: Database,
  params: { apiKey: string; userId: string; keyId: string },
): Promise<string> {
  const nonce = randomHex(32);
  const now = Date.now();
  await db.execute(
    'INSERT INTO auth_nonces (nonce, api_key, user_id, key_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [nonce, params.apiKey, params.userId, params.keyId, now + AUTH_NONCE_TTL_MS, now],
  );
  return nonce;
}

export async function issueDesktopPasskeyNonce(
  db: Database,
  userId: string,
  codeChallenge: string,
): Promise<string> {
  return issueAuthNonce(db, {
    apiKey: codeChallenge,
    userId,
    keyId: DESKTOP_PASSKEY_NONCE_KEY_ID,
  });
}

export async function cleanupExpiredAuthNonces(db: Database): Promise<number> {
  const result = await db.execute(
    'DELETE FROM auth_nonces WHERE expires_at < $1 AND key_id != $2',
    [Date.now(), OAUTH_RELAY_KEY_ID],
  );
  return result.changes ?? 0;
}

export function scheduleAuthNonceCleanup(db: Database): void {
  authNonceCleanupDb = db;
  if (authNonceCleanupTimer) return;
  authNonceCleanupTimer = setInterval(() => {
    if (authNonceCleanupDb) {
      void cleanupExpiredAuthNonces(authNonceCleanupDb);
    }
  }, AUTH_NONCE_CLEANUP_INTERVAL_MS);
  authNonceCleanupTimer.unref?.();
}

export async function initializeAuthNonceCleanup(db: Database): Promise<void> {
  authNonceCleanupDb = db;
  if (!authNonceStartupCleanupPromise) {
    authNonceStartupCleanupPromise = cleanupExpiredAuthNonces(db)
      .then(() => undefined)
      .catch((err) => {
        authNonceStartupCleanupPromise = null;
        throw err;
      });
  }
  await authNonceStartupCleanupPromise;
  scheduleAuthNonceCleanup(db);
}

// POST /api/auth/register — create a new user and issue initial API key
authRoutes.post('/register', async (c) => {
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  if (!(await rateLimiter.checkAsync(`auth-register:${ip}`, 20, 60_000))) {
    return c.json({ error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS, retryAfter: 60 }, 429);
  }

  // Check if registration is enabled
  const regEnabled = await getSetting(c.env.DB, 'registration_enabled');
  if (regEnabled === 'false') {
    return c.json({ error: AUTH_ERROR_CODES.REGISTRATION_DISABLED }, 403);
  }

  const userId = randomHex(16);
  await createUser(c.env.DB, userId);

  // Set status to pending if approval is required; never issue an active API key while pending
  const requireApproval = await getSetting(c.env.DB, 'require_approval');
  if (requireApproval === 'true') {
    await updateUserStatus(c.env.DB, userId, 'pending');
    await logAuthAudit(c, { userId, action: 'auth.register', ip }, c.env.DB);
    return c.json({ ok: true, userId, pending: true }, 201);
  }

  const rawKey = `deck_${randomHex(32)}`;
  const keyHash = sha256Hex(rawKey);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO api_keys (id, user_id, key_hash, created_at) VALUES ($1, $2, $3, $4)',
    [randomHex(16), userId, keyHash, now],
  );

  await logAuthAudit(c, { userId, action: 'auth.register', ip }, c.env.DB);

  return c.json({ userId, apiKey: rawKey }, 201);
});

// Platform identity linking is handled exclusively through verified OAuth flows
// (e.g., github-auth.ts). No public endpoint is exposed to prevent identity pre-claiming.

// GET /api/auth/user/me — get authenticated user (cookie, Bearer API key or JWT)
// NOTE: must be registered before /user/:id to avoid Hono matching id='me'
authRoutes.get('/user/me', async (c) => {
  const resolution = await resolveAuthOutcome(c, { allowBindOnlyKey: true });
  if (resolution.identityChanged || resolution.bindOnlyKeyDenied) return authFailureResponse(c, resolution);
  const userId = resolution.auth && !resolution.auth.serverId ? resolution.auth.userId : null;
  if (!userId) return c.json({ error: 'unauthorized' }, 401);
  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'not_found' }, 404);
  await rememberClientTimezone(c.env.DB, userId, c.req.header(CLIENT_TIMEZONE_HEADER)).catch((err) => {
    logger.warn({ err, userId }, 'Failed to remember client timezone');
  });
  const plugin = getLoadedEnterpriseServerPlugin();
  const [enterprise, hasPasskey] = await Promise.all([
    plugin?.getUserEnterpriseInfo ? plugin.getUserEnterpriseInfo(c.env.DB, userId) : Promise.resolve(null),
    hasUserPasskey(c.env.DB, userId),
  ]);
  const clientUser = toClientUser(user, enterprise, hasPasskey);
  const r2RelayEnabled = r2RelayConfig(c.env) !== null;
  const httpFileRelayEnabled = isHttpFileRelayEnabled(c.env);
  return c.json(
    resolution.auth?.scope === 'doc_collaborator' && clientUser
      ? { ...clientUser, scope: 'doc_collaborator' as const, r2RelayEnabled, httpFileRelayEnabled }
      : { ...clientUser, r2RelayEnabled, httpFileRelayEnabled },
  );
});

// GET /api/auth/user/:id — requires auth, only accessible for own user ID
authRoutes.get('/user/:id', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const authedUserId = authed.userId;

  const requestedId = c.req.param('id');
  if (authedUserId !== requestedId) return c.json({ error: 'forbidden' }, 403);

  const user = await getUserById(c.env.DB, requestedId);
  if (!user) return c.json({ error: 'not_found' }, 404);
  const hasPasskey = await hasUserPasskey(c.env.DB, requestedId);
  return c.json(toClientUser(user, null, hasPasskey));
});

// POST /api/user/:id/rotate-key — generate new API key, 24-hour grace for old key
authRoutes.post('/user/:id/rotate-key', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const authedUserId = authed.userId;

  const userId = c.req.param('id');
  if (authedUserId !== userId) return c.json({ error: 'forbidden' }, 403);

  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'not_found' }, 404);

  // Mark existing active keys as grace-period (grace expires in 24 hours)
  const graceExpiry = Date.now() + 24 * 3600 * 1000;
  await c.env.DB.execute(
    "UPDATE api_keys SET grace_expires_at = $1 WHERE user_id = $2 AND revoked_at IS NULL AND grace_expires_at IS NULL",
    [graceExpiry, userId],
  );

  // Issue new key
  const rawKey = `deck_${randomHex(32)}`;
  const keyHash = sha256Hex(rawKey);
  await c.env.DB.execute(
    'INSERT INTO api_keys (id, user_id, key_hash, created_at) VALUES ($1, $2, $3, $4)',
    [randomHex(16), userId, keyHash, Date.now()],
  );

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId, action: 'auth.rotate_key', ip }, c.env.DB);

  return c.json({ apiKey: rawKey, graceExpiry });
});

// DELETE /api/user/:id/key — revoke all API keys immediately
authRoutes.delete('/user/:id/key', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const authedUserId = authed.userId;

  const userId = c.req.param('id');
  if (authedUserId !== userId) return c.json({ error: 'forbidden' }, 403);

  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'not_found' }, 404);

  const now = Date.now();
  await c.env.DB.execute(
    'UPDATE api_keys SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL',
    [now, userId],
  );
  await globalTaskHub.notifyPushCredentialRevoked(c.env.DB, { userId, allApiKeys: true });

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId, action: 'auth.revoke_keys', ip }, c.env.DB);

  return c.json({ ok: true, revokedAt: now });
});

// POST /api/auth/user/me/keys — create a new API key for the authenticated user
authRoutes.post('/user/me/keys', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const label = typeof body.label === 'string' ? body.label : null;
  if (body.scope !== undefined && !isApiKeyScope(body.scope)) {
    return c.json({ error: 'invalid_scope' }, 400);
  }
  const scope = normalizeApiKeyScope(body.scope);

  const rawKey = `deck_${randomHex(32)}`;
  const keyHash = sha256Hex(rawKey);
  const keyId = randomHex(16);
  const now = Date.now();
  const encryptedKey = scope === API_KEY_SCOPE_BIND_ONLY
    ? encryptBindOnlyApiKey(rawKey, userId, keyId, c.env)
    : null;

  await c.env.DB.execute(
    'INSERT INTO api_keys (id, user_id, key_hash, label, created_at, scope, encrypted_key) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [keyId, userId, keyHash, label, now, scope, encryptedKey],
  );

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId, action: 'auth.create_key', ip, details: { scope } }, c.env.DB);

  return c.json({
    id: keyId,
    apiKey: rawKey,
    label,
    createdAt: now,
    scope,
    canCopyBindCommand: scope === API_KEY_SCOPE_BIND_ONLY && encryptedKey !== null,
  }, 201);
});

/** Determine whether an API key row is still unrevoked and within any rotation grace window. */
function isApiKeyActiveForBind(
  row: { revoked_at: number | null; grace_expires_at?: number | null },
  now = Date.now(),
): boolean {
  return row.revoked_at === null && (row.grace_expires_at == null || Number(row.grace_expires_at) > now);
}

// GET /api/auth/user/me/keys — list all API keys for the authenticated user (no raw key)
authRoutes.get('/user/me/keys', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;
  const now = Date.now();

  const results = await c.env.DB.query<{
    id: string;
    label: string | null;
    created_at: number;
    revoked_at: number | null;
    grace_expires_at?: number | null;
    scope?: string | null;
    has_encrypted_key?: boolean | number | null;
  }>(
    'SELECT id, label, created_at, revoked_at, grace_expires_at, scope, (encrypted_key IS NOT NULL) AS has_encrypted_key FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC',
    [userId],
  );

  const keys = results.map((r) => {
    const scope = normalizeApiKeyScope(r.scope);
    const hasEncryptedKey = Boolean(r.has_encrypted_key);
    const active = isApiKeyActiveForBind(r, now);
    return {
      id: r.id,
      label: r.label,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
      graceExpiresAt: r.grace_expires_at ?? null,
      scope,
      canCopyBindCommand: scope === API_KEY_SCOPE_BIND_ONLY && active && hasEncryptedKey,
    };
  });

  return c.json({ keys });
});

// GET /api/auth/user/me/keys/:keyId/bind-credential — decrypt bind-only API key on demand for install+bind copy
authRoutes.get('/user/me/keys/:keyId/bind-credential', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;
  const keyId = c.req.param('keyId');
  if (!keyId) return c.json({ error: 'not_found' }, 404);

  const row = await c.env.DB.queryOne<{
    id: string;
    scope?: string | null;
    encrypted_key?: string | null;
    revoked_at: number | null;
    grace_expires_at?: number | null;
  }>(
    'SELECT id, scope, encrypted_key, revoked_at, grace_expires_at FROM api_keys WHERE id = $1 AND user_id = $2',
    [keyId, userId],
  );
  if (!row) return c.json({ error: 'not_found' }, 404);
  if (!isApiKeyActiveForBind(row)) {
    return c.json({ error: 'key_revoked' }, 403);
  }
  if (normalizeApiKeyScope(row.scope) !== API_KEY_SCOPE_BIND_ONLY || !row.encrypted_key) {
    return c.json({ error: 'bind_credential_unavailable' }, 403);
  }
  const apiKey = decryptBindOnlyApiKey(row.encrypted_key, userId, row.id, c.env);
  if (!apiKey) {
    return c.json({ error: 'decryption_failed' }, 500);
  }
  const rawServerUrl = typeof c.env.SERVER_URL === 'string' ? c.env.SERVER_URL.trim() : '';
  const baseUrl = (rawServerUrl || new URL(c.req.url).origin).replace(/\/+$/, '');
  c.header('Cache-Control', 'no-store');
  return c.json({
    id: row.id,
    apiKey,
    bindUrl: `${baseUrl}/bind/${apiKey}`,
  });
});

// DELETE /api/auth/user/me/keys/:keyId — revoke a specific API key
authRoutes.delete('/user/me/keys/:keyId', async (c) => {
  const keyId = c.req.param('keyId');
  const resolution = await resolveAuthOutcome(c);
  if (resolution.identityChanged || resolution.bindOnlyKeyDenied) return authFailureResponse(c, resolution);
  if (resolution.auth?.credentialKind === 'companion' || resolution.auth?.companionParentUserId) {
    return c.json({ error: 'forbidden', reason: COMPANION_CREDENTIAL_REFUSAL }, 403);
  }
  const userId = resolution.auth && !resolution.auth.serverId ? resolution.auth.userId : null;
  if (!userId) {
    // Allow an already-revoked/disabled key holder presenting the exact matching raw key + keyId
    // to confirm idempotently that this specific key is inactive on the server.
    const authHeader = c.req.header('Authorization');
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (bearer && keyId) {
      let existing: {
        id: string;
        revoked_at: number | null;
        grace_expires_at: number | null;
        user_status: string;
      } | null = null;
      try {
        existing = await c.env.DB.queryOne<{
          id: string;
          revoked_at: number | null;
          grace_expires_at: number | null;
          user_status: string;
        }>(
          `SELECT ak.id, ak.revoked_at, ak.grace_expires_at, u.status AS user_status
             FROM api_keys ak
             JOIN users u ON u.id = ak.user_id
            WHERE ak.id = $1 AND ak.key_hash = $2
            LIMIT 1`,
          [keyId, sha256Hex(bearer)],
        );
      } catch (err) {
        logger.error({ err, keyId }, 'Failed to check API key revocation state');
        return c.json({ error: 'service_unavailable' }, 503);
      }
      if (existing) {
        const now = Date.now();
        const isRevoked = existing.revoked_at !== null;
        const isExpiredGrace = existing.grace_expires_at !== null && existing.grace_expires_at <= now;
        const isDisabled = !isUserStatusActive(existing.user_status);
        if (isRevoked || isExpiredGrace || isDisabled) {
          return c.json({ ok: true, alreadyRevoked: true, revokedAt: existing.revoked_at ?? now });
        }
      }
    }
    return c.json({ error: 'unauthorized' }, 401);
  }

  // Verify ownership
  const key = await c.env.DB.queryOne<{ id: string }>(
    'SELECT id FROM api_keys WHERE id = $1 AND user_id = $2',
    [keyId, userId],
  );

  if (!key) return c.json({ error: 'not_found' }, 404);

  const now = Date.now();
  await c.env.DB.execute(
    'UPDATE api_keys SET revoked_at = $1 WHERE id = $2 AND user_id = $3',
    [now, keyId, userId],
  );
  await globalTaskHub.notifyPushCredentialRevoked(c.env.DB, { userId, keyId });

  // Kick all daemon WebSocket connections that were bound using this API key
  const boundServers = await c.env.DB.query<{ id: string }>(
    'SELECT id FROM servers WHERE bound_with_key_id = $1 AND user_id = $2',
    [keyId, userId],
  );
  for (const srv of boundServers) {
    try { WsBridge.get(srv.id).kickDaemon(); } catch { /* bridge may not be active */ }
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId, action: 'auth.revoke_key', ip, details: { keyId, serversKicked: boundServers.length } }, c.env.DB);

  return c.json({ ok: true, revokedAt: now });
});

// POST /api/auth/ws-ticket — issue a short-lived WebSocket ticket
const wsTicketSchema = z.object({ serverId: z.string() });

authRoutes.post('/ws-ticket', async (c) => {
  const resolution = await resolveAuthOutcome(c);
  if (resolution.identityChanged || resolution.bindOnlyKeyDenied) return authFailureResponse(c, resolution);
  const userId = resolution.auth && !resolution.auth.serverId ? resolution.auth.userId : null;
  if (!userId) return c.json({ error: 'unauthorized' }, 401);

  const companion = resolveCompanionProvenanceFromAuth(resolution.auth);
  if (companion.kind === 'invalid') {
    return c.json({ error: 'forbidden' }, 403);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = wsTicketSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const userAccess = await loadUserAccess(c.env.DB, userId);
  const accessDecision = evaluateUserAccess(userAccess, resolution.auth?.issuedAt);
  if (!accessDecision.ok) return c.json({ error: accessDecision.code }, 403);

  // Check server access
  const access = await resolveServerWebSocketAccess(c.env.DB, parsed.data.serverId, userId);
  if (!access) return c.json({ error: 'forbidden' }, 403);

  const nowMs = Date.now();
  const validAfter = userAccess?.sessionsValidAfter ?? 0;
  const jti = randomHex(16);
  const ticket = signJwt(
    {
      sub: userId,
      type: 'ws-ticket',
      sid: parsed.data.serverId,
      jti,
      iat: alignedSessionIssuedAt(validAfter, nowMs),
      sva: validAfter,
      ...(companion.kind === 'companion' ? companionTicketClaims(companion.provenance) : {}),
    },
    c.env.JWT_SIGNING_KEY,
    15, // 15 seconds
  );

  return c.json({ ticket });
});

// POST /api/auth/token-exchange — exchange a short-lived callback nonce for a real API key
const tokenExchangeSchema = z.object({
  nonce: z.string().min(1),
});

authRoutes.post('/token-exchange', async (c) => {
  scheduleAuthNonceCleanup(c.env.DB);

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  const body = await c.req.json().catch(() => null);
  const parsed = tokenExchangeSchema.safeParse(body);
  if (!parsed.success) {
    await logAuthAudit(c, {
      action: 'auth.token_exchange',
      ip,
      outcomeCode: 'token_exchange_failed',
      details: { reason: 'invalid_body' },
    }, c.env.DB);
    return c.json({ error: 'invalid_body' }, 400);
  }

  const now = Date.now();
  const nonceRow = await c.env.DB.queryOne<{ api_key: string; user_id: string; key_id: string }>(
    `DELETE FROM auth_nonces WHERE nonce = $1 AND expires_at > $2 AND key_id != $3 AND key_id != '${DESKTOP_PASSKEY_NONCE_KEY_ID}' RETURNING api_key, user_id, key_id`,
    [parsed.data.nonce, now, OAUTH_RELAY_KEY_ID],
  );

  if (!nonceRow) {
    const existing = await c.env.DB.queryOne<{ user_id: string; expires_at: number }>(
      `SELECT user_id, expires_at FROM auth_nonces WHERE nonce = $1 AND key_id != $2 AND key_id != '${DESKTOP_PASSKEY_NONCE_KEY_ID}'`,
      [parsed.data.nonce, OAUTH_RELAY_KEY_ID],
    );
    await logAuthAudit(c, {
      userId: existing?.user_id,
      action: 'auth.token_exchange',
      ip,
      outcomeCode: existing && existing.expires_at <= now ? 'nonce_expired' : 'token_exchange_failed',
      details: {
        reason: existing ? (existing.expires_at <= now ? 'expired' : 'replayed') : 'missing',
      },
    }, c.env.DB);
    return c.json({ error: 'invalid_or_expired_nonce' }, 400);
  }

  // The nonce carries a freshly minted API key: a disabled (or pending) user's nonce is consumed and refused, the key is never handed out.
  if (!await isUserActive(c.env.DB, nonceRow.user_id)) {
    await logAuthAudit(c, {
      userId: nonceRow.user_id, action: 'auth.token_exchange', ip, outcomeCode: 'token_exchange_failed', details: { reason: 'account_not_active' },
    }, c.env.DB);
    return c.json({ error: 'invalid_or_expired_nonce' }, 400);
  }

  await logAuthAudit(c, {
    userId: nonceRow.user_id,
    action: 'auth.token_exchange',
    ip,
    outcomeCode: 'success',
    details: { keyId: nonceRow.key_id },
  }, c.env.DB);

  return c.json({
    apiKey: nonceRow.api_key,
    userId: nonceRow.user_id,
    keyId: nonceRow.key_id,
  });
});

// POST /api/auth/desktop/nonce — mint a short-lived nonce for a validated loopback desktop callback
const desktopNonceSchema = z.object({
  callbackUrl: z.string().min(1).max(512),
});

authRoutes.post('/desktop/nonce', requireAuth({ refuseDaemonCredential: true, refuseCompanionCredential: true }), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = desktopNonceSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const validated = parseDesktopSetupCallbackUrl(parsed.data.callbackUrl);
  if (!validated) return c.json({ error: 'invalid_desktop_callback' }, 400);

  const userId = c.get('userId' as never) as string;
  if (!await isUserActive(c.env.DB, userId)) {
    return c.json({ error: 'account_not_active' }, 403);
  }

  const rawKey = `deck_${randomHex(32)}`;
  const keyHash = sha256Hex(rawKey);
  const keyId = randomHex(16);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)',
    [keyId, userId, keyHash, 'Desktop app', now],
  );

  const nonce = await issueAuthNonce(c.env.DB, { apiKey: rawKey, userId, keyId });
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, {
    userId,
    action: 'auth.desktop_nonce',
    ip,
    outcomeCode: 'success',
    details: { keyId, callbackPort: validated.port },
  }, c.env.DB);

  return c.json({
    nonce,
    redirectUrl: buildDesktopSetupCallbackRedirectUrl(validated, nonce),
  });
});

// POST /api/auth/refresh — refresh JWT access token (cookie or JSON body)
const refreshSchema = z.object({ refreshToken: z.string().optional() });

authRoutes.post('/refresh', async (c) => {
  const cookieRefresh = getCookie(c, 'rcc_refresh');
  const body = await c.req.json().catch(() => null);
  const parsed = refreshSchema.safeParse(body);
  const refreshToken = cookieRefresh ?? parsed.data?.refreshToken;
  if (!refreshToken) {
    logger.warn({ hasCookieRefresh: !!cookieRefresh }, '[refresh] no refresh token provided');
    return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);
  }

  const tokenHash = sha256Hex(refreshToken);
  const now = Date.now();

  // Read-only lookup first so temporary account lockout never consumes the refresh token.
  const peek = await c.env.DB.queryOne<{ user_id: string }>(
    'SELECT user_id FROM refresh_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2',
    [tokenHash, now],
  );
  if (!peek) {
    logger.warn({ hashPrefix: tokenHash.slice(0, 8) }, '[refresh] token not found, already used, or expired');
    return c.json({ error: 'invalid_token' }, 401);
  }
  if (hasChangedClientIdentity(c, peek.user_id)) {
    return c.json({ error: AUTH_IDENTITY_ERRORS.CHANGED }, 409);
  }

  // A valid refresh token is not a brute-force attempt. In particular, never
  // consult a shared IP bucket here: one user's password failures must not
  // invalidate refresh for every other logged-in user.
  const preLockout = await checkAuthLockout(c.env.DB, `user:${peek.user_id}`);
  if (preLockout.locked) {
    return c.json({ error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS, retryAfterMs: preLockout.lockedUntil ? preLockout.lockedUntil - Date.now() : 0 }, 429);
  }

  const newRefresh = randomHex(32);
  const newRefreshHash = sha256Hex(newRefresh);
  const newRefreshId = randomHex(16);

  // Lock users row before updating refresh_tokens (same lock order as /password/change) so an
  // in-flight refresh cannot race past a concurrent password change or disable and still mint a new pair.
  const txResult = await withTransaction(c.env.DB, async (tx) => {
    const lockedUser = await tx.queryOne<{ id: string; status: string; sessions_valid_after: string | number; password_must_change?: boolean | null }>(
      'SELECT id, status, sessions_valid_after, password_must_change FROM users WHERE id = $1 FOR UPDATE',
      [peek.user_id],
    );
    if (!lockedUser || lockedUser.status !== 'active') {
      return { ok: false as const, status: 403 as const, error: AUTH_ERROR_CODES.ACCOUNT_DISABLED };
    }
    if (lockedUser.password_must_change) {
      return { ok: false as const, status: 403 as const, error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED };
    }

    const userLockout = await checkAuthLockout(tx, `user:${lockedUser.id}`);
    if (userLockout.locked) {
      return {
        ok: false as const,
        status: 429 as const,
        error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
        retryAfterMs: userLockout.lockedUntil ? userLockout.lockedUntil - Date.now() : 0,
      };
    }

    const txNow = Date.now();
    const row = await tx.queryOne<{ id: string; user_id: string; family_id: string }>(
      'UPDATE refresh_tokens SET used_at = $1 WHERE token_hash = $2 AND used_at IS NULL AND expires_at > $1 RETURNING id, user_id, family_id',
      [txNow, tokenHash],
    );
    if (!row) {
      return { ok: false as const, status: 401 as const, error: 'invalid_token' };
    }

    const isDocCollabRefresh = typeof row.family_id === 'string' && row.family_id.startsWith('doc_collab:');
    const iat = alignedSessionIssuedAt(Number(lockedUser.sessions_valid_after ?? 0) || 0, txNow);
    const accessToken = signJwt(
      isDocCollabRefresh
        ? { sub: row.user_id, type: ACCOUNT_SESSION_JWT_TYPE, scope: 'doc_collaborator', iat }
        : { sub: row.user_id, iat },
      c.env.JWT_SIGNING_KEY,
      4 * 3600,
    );
    await tx.execute(
      'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [newRefreshId, row.user_id, newRefreshHash, row.family_id, txNow + 30 * 24 * 3600 * 1000, txNow],
    );
    return { ok: true as const, tokenId: row.id, userId: row.user_id, accessToken, isDocCollabRefresh };
  });

  if (!txResult.ok) {
    if (txResult.status === 429) {
      return c.json({ error: txResult.error, retryAfterMs: txResult.retryAfterMs }, 429);
    }
    return c.json({ error: txResult.error }, txResult.status);
  }

  logger.info({ tokenId: txResult.tokenId }, '[refresh] token consumed, issuing new pair');
  const accessToken = txResult.accessToken;

  const isSecure = isSecureCookieRequest(c);

  if (cookieRefresh) {
    setCookie(c, COOKIE_SESSION, accessToken, {
      httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 4 * 3600,
    });
    setCookie(c, 'rcc_refresh', newRefresh, {
      httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
    });
    if (!txResult.isDocCollabRefresh) {
      upsertAccountSlotCookie(c, txResult.userId, newRefresh, isSecure);
    }
    // Re-set CSRF cookie with same value to extend its lifetime.
    // We don't rotate the value (that would break other tabs), just refresh maxAge.
    const existingCsrf = getCookie(c, COOKIE_CSRF);
    if (existingCsrf) {
      setCookie(c, COOKIE_CSRF, existingCsrf, {
        httpOnly: false, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
      });
    } else {
      // CSRF cookie expired — issue a new one
      setCookie(c, COOKIE_CSRF, randomHex(32), {
        httpOnly: false, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
      });
    }
    return c.json({ ok: true });
  }

  return c.json({ accessToken, refreshToken: newRefresh });
});

// DELETE /api/auth/user/me — permanently delete the authenticated user and all associated data
authRoutes.delete('/user/me', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;

  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'not_found' }, 404);

  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.canUserSelfDelete && !(await plugin.canUserSelfDelete(c.env.DB, userId))) {
    return c.json({ error: AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH }, 403);
  }

  const db = c.env.DB;
  try {
    await deleteUser(db, userId);
  } catch (err) {
    if (err instanceof UserDeleteConflictError) {
      return c.json({ error: err.code }, 409);
    }
    throw err;
  }

  await revokeAccountEverywhere(db, userId, { kind: 'delete' });

  // Clear session cookies only when not operating on another account's browser cookies via Bearer auth
  const cookieSessionRaw = getCookie(c, COOKIE_SESSION);
  const cookiePayload = cookieSessionRaw && c.env.JWT_SIGNING_KEY ? verifyJwt(cookieSessionRaw, c.env.JWT_SIGNING_KEY) : null;
  const cookieUserId = isAccountSessionJwt(cookiePayload) && typeof cookiePayload.sub === 'string' ? cookiePayload.sub : null;
  if (!c.req.header('Authorization')?.trim() || cookieUserId === userId) {
    deleteCookie(c, COOKIE_SESSION, { path: '/' });
    deleteCookie(c, 'rcc_refresh', { path: '/' });
    deleteCookie(c, COOKIE_CSRF, { path: '/' });
    removeAccountSlotCookie(c, userId, isSecureCookieRequest(c));
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  logger.info({ userId, ip }, '[auth] account deleted');

  return c.json({ ok: true });
});

// ── Email verification & password auth ────────────────────────────────────

// GET /api/auth/oauth/config — expose non-secret OAuth provider availability toggles
authRoutes.get('/oauth/config', (c) => {
  return c.json(getOAuthProvidersStatus(c.env));
});

// GET /api/auth/email/config — expose only non-secret deployment toggle
authRoutes.get('/email/config', (c) => {
  return c.json({ emailAuthEnabled: isEmailAuthEnabled(c.env) });
});

const sendEmailCodeSchema = z.object({
  email: z.string().optional(),
  purpose: z.enum([
    EMAIL_AUTH_PURPOSE.REGISTER,
    EMAIL_AUTH_PURPOSE.PASSWORD_RESET,
    EMAIL_AUTH_PURPOSE.PASSWORD_CHANGE,
    EMAIL_AUTH_PURPOSE.BIND_EMAIL,
  ]),
  lang: z.string().max(16).optional(),
});

// POST /api/auth/email/send-code — send a single-use 6-digit verification OTP
authRoutes.post('/email/send-code', async (c) => {
  if (!isEmailAuthEnabled(c.env)) {
    return c.json({ error: AUTH_ERROR_CODES.EMAIL_AUTH_DISABLED }, 403);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = sendEmailCodeSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);

  const { purpose, lang: bodyLang } = parsed.data;
  const lang = resolveEmailLanguage(bodyLang, c.req.header('Accept-Language'));

  const requiresCookieCsrfCheck = (): boolean => {
    const authHeader = c.req.header('Authorization');
    if (authHeader?.startsWith('Bearer ')) return false;
    const sessionCookie = getCookie(c, COOKIE_SESSION);
    if (!sessionCookie) return false;
    const csrfCookie = getCookie(c, COOKIE_CSRF);
    const csrfHeader = c.req.header(HEADER_CSRF);
    return !csrfCookie || !csrfHeader || csrfCookie !== csrfHeader;
  };

  let targetEmail: string;
  let userId: string | null = null;
  let suppressSendForAntiEnumeration = false;
  let lockoutIdentity: string;

  if (purpose === EMAIL_AUTH_PURPOSE.PASSWORD_CHANGE || purpose === EMAIL_AUTH_PURPOSE.BIND_EMAIL) {
    if (requiresCookieCsrfCheck()) {
      return c.json({ error: 'csrf_rejected', reason: 'token_mismatch' }, 403);
    }
    const authed = await resolveAccountAuth(c);
    if (!authed.ok) return authed.response;
    const authedUserId = authed.userId;

    userId = authedUserId;
    if (purpose === EMAIL_AUTH_PURPOSE.PASSWORD_CHANGE) {
      if (parsed.data.email !== undefined && !isValidEmail(parsed.data.email)) {
        return c.json({ error: AUTH_ERROR_CODES.INVALID_EMAIL }, 400);
      }
      targetEmail = parsed.data.email !== undefined ? normalizeEmail(parsed.data.email) : '';
    } else {
      if (!isValidEmail(parsed.data.email)) {
        return c.json({ error: AUTH_ERROR_CODES.INVALID_EMAIL }, 400);
      }
      targetEmail = normalizeEmail(parsed.data.email);
    }
    lockoutIdentity = `email-send:${purpose}:${authedUserId}`;
  } else {
    if (!isValidEmail(parsed.data.email)) {
      return c.json({ error: AUTH_ERROR_CODES.INVALID_EMAIL }, 400);
    }
    targetEmail = normalizeEmail(parsed.data.email);
    if (purpose === EMAIL_AUTH_PURPOSE.REGISTER) {
      const regEnabled = await getSetting(c.env.DB, 'registration_enabled');
      if (regEnabled === 'false') {
        return c.json({ error: AUTH_ERROR_CODES.REGISTRATION_DISABLED }, 403);
      }
    }
    lockoutIdentity = `email-send:${purpose}:${targetEmail}`;
  }

  const isResetPurpose = purpose === EMAIL_AUTH_PURPOSE.PASSWORD_RESET;

  try {
    const issued = await issueEmailVerificationCode(c.env.DB, c.env, {
      email: targetEmail || undefined,
      purpose,
      userId,
      lang,
      suppressSendForAntiEnumeration,
      lookupResetTarget: isResetPurpose,
      asyncDelivery: isResetPurpose,
      lockoutIdentity,
    });
    if (!issued.ok) {
      return c.json(
        issued.retryAfterMs !== undefined
          ? { error: issued.error, retryAfterMs: issued.retryAfterMs }
          : { error: issued.error },
        issued.status,
      );
    }
  } catch (err) {
    if (err instanceof EmailServiceError) {
      logger.warn({ purpose, code: err.code, category: err.category }, '[auth] email send failed');
      return c.json({ error: 'email_send_failed' }, 502);
    }
    throw err;
  }

  return c.json({ ok: true });
});

const bindEmailSchema = z.object({
  email: z.string(),
  code: z.string(),
});

// POST /api/auth/email/bind — initial verified-email binding for pre-email accounts
authRoutes.post('/email/bind', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;
  if (!isEmailAuthEnabled(c.env)) {
    return c.json({ error: AUTH_ERROR_CODES.EMAIL_AUTH_DISABLED }, 403);
  }

  const userLockout = await checkAuthLockout(c.env.DB, `user:${userId}`);
  if (userLockout.locked) {
    return c.json({
      error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
      retryAfterMs: userLockout.lockedUntil ? userLockout.lockedUntil - Date.now() : 0,
    }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = bindEmailSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);

  if (!isValidEmail(parsed.data.email)) {
    return c.json({ error: AUTH_ERROR_CODES.INVALID_EMAIL }, 400);
  }
  if (!isValidEmailOtp(parsed.data.code)) {
    return c.json({ error: AUTH_ERROR_CODES.EMAIL_CODE_REQUIRED }, 400);
  }

  const normalizedEmail = normalizeEmail(parsed.data.email);
  const code = parsed.data.code.trim();

  let bindTx:
    | { ok: true }
    | { ok: false; status: 400 | 403 | 404 | 409; error: string; recordFailure?: boolean };
  try {
    bindTx = await withTransaction(c.env.DB, async (tx) => {
      const lockedUser = await tx.queryOne<{ id: string; status: string; email_verified_at: string | number | null }>(
        'SELECT id, status, email_verified_at FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!lockedUser) {
        return { ok: false as const, status: 404 as const, error: 'not_found' };
      }
      if (!isUserStatusActive(lockedUser.status)) {
        return {
          ok: false as const,
          status: 403 as const,
          error: lockedUser.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED,
        };
      }
      if (lockedUser.email_verified_at) {
        return { ok: false as const, status: 409 as const, error: AUTH_ERROR_CODES.EMAIL_ALREADY_VERIFIED };
      }
      const existing = await tx.queryOne<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = $1',
        [normalizedEmail],
      );
      if (existing && existing.id !== userId) {
        return { ok: false as const, status: 409 as const, error: AUTH_ERROR_CODES.EMAIL_TAKEN };
      }

      const consumed = await consumeEmailVerificationCode(tx, c.env.JWT_SIGNING_KEY, {
        email: normalizedEmail,
        purpose: EMAIL_AUTH_PURPOSE.BIND_EMAIL,
        code,
        userId,
      });
      if (!consumed.ok) {
        return { ok: false as const, status: 400 as const, error: consumed.error, recordFailure: true };
      }

      await tx.execute(
        'UPDATE users SET email = $1, email_verified_at = $2 WHERE id = $3',
        [normalizedEmail, consumed.now, userId],
      );
      return { ok: true as const };
    });
  } catch (err) {
    const conflict = mapPgUniqueConstraintError(err);
    if (conflict === AUTH_ERROR_CODES.EMAIL_TAKEN) {
      return c.json({ error: AUTH_ERROR_CODES.EMAIL_TAKEN }, 409);
    }
    throw err;
  }

  if (!bindTx.ok) {
    if ('recordFailure' in bindTx && bindTx.recordFailure) {
      await recordAuthFailure(c.env.DB, `user:${userId}`, 'email_bind_invalid_code');
    }
    return c.json({ error: bindTx.error }, bindTx.status);
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId, action: 'auth.email_bind', ip }, c.env.DB);
  return c.json({ ok: true, email: normalizedEmail, email_verified: true });
});

// POST /api/auth/password/register — create a new user with username + password (+ email OTP when enabled)
const passwordRegisterSchema = z.object({
  username: z.string().min(3).max(32),
  password: z.string().min(8),
  displayName: z.string().max(100).optional(),
  email: z.string().optional(),
  emailCode: z.string().optional(),
  native: z.boolean().optional(),
});

authRoutes.post('/password/register', async (c) => {
  // Check if registration is enabled
  const regEnabled = await getSetting(c.env.DB, 'registration_enabled');
  if (regEnabled === 'false') {
    return c.json({ error: AUTH_ERROR_CODES.REGISTRATION_DISABLED }, 403);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = passwordRegisterSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);

  const { username, password, displayName, email, emailCode, native } = parsed.data;
  const emailAuthEnabled = isEmailAuthEnabled(c.env);

  // Validate password complexity
  const complexity = validatePasswordComplexity(password);
  if (!complexity.valid) {
    return c.json({ error: complexity.errorKey }, 400);
  }

  // Validate username format
  const normalizedUsername = username.trim().toLowerCase();
  if (!USERNAME_REGEX.test(normalizedUsername)) {
    return c.json({ error: AUTH_ERROR_CODES.INVALID_USERNAME_FORMAT }, 400);
  }

  let normalizedEmail: string | null = null;
  let normalizedEmailCode: string | null = null;
  if (emailAuthEnabled) {
    if (typeof email !== 'string' || !email.trim()) {
      return c.json({ error: AUTH_ERROR_CODES.EMAIL_REQUIRED }, 400);
    }
    if (!isValidEmail(email)) {
      return c.json({ error: AUTH_ERROR_CODES.INVALID_EMAIL }, 400);
    }
    if (!isValidEmailOtp(emailCode)) {
      return c.json({ error: AUTH_ERROR_CODES.EMAIL_CODE_REQUIRED }, 400);
    }
    normalizedEmail = normalizeEmail(email);
    normalizedEmailCode = emailCode.trim();
  }

  // Fast pre-check before scrypt hashing; unique constraints under PG transaction remain authoritative on races.
  const existingUser = await getUserByUsername(c.env.DB, normalizedUsername);
  if (existingUser) {
    return c.json({ error: AUTH_ERROR_CODES.USERNAME_TAKEN }, 409);
  }
  if (normalizedEmail) {
    const existingEmailUser = await getUserByEmail(c.env.DB, normalizedEmail);
    if (existingEmailUser) {
      return c.json({ error: AUTH_ERROR_CODES.EMAIL_TAKEN }, 409);
    }
  }

  const userId = randomHex(16);
  const passwordHash = await hashPassword(password);
  const requireApproval = await getSetting(c.env.DB, 'require_approval');
  const isPending = requireApproval === 'true';
  const now = Date.now();
  const effectiveDisplayName = displayName?.trim() || normalizedUsername;

  if (emailAuthEnabled && normalizedEmail && normalizedEmailCode) {
    let regTx: { ok: true } | { ok: false; status: 400 | 409 | 503; error: string };
    const plugin = getLoadedEnterpriseServerPlugin();
    try {
      regTx = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
        if (plugin) {
          await assertEnterpriseSchemaGuardInTx(tx, plugin);
        }
        const txExistingUsername = await getUserByUsername(tx, normalizedUsername);
        if (txExistingUsername) {
          return { ok: false as const, status: 409 as const, error: AUTH_ERROR_CODES.USERNAME_TAKEN };
        }
        const txExistingEmail = await getUserByEmail(tx, normalizedEmail);
        if (txExistingEmail) {
          return { ok: false as const, status: 409 as const, error: AUTH_ERROR_CODES.EMAIL_TAKEN };
        }

        const consumed = await consumeEmailVerificationCode(tx, c.env.JWT_SIGNING_KEY, {
          email: normalizedEmail,
          purpose: EMAIL_AUTH_PURPOSE.REGISTER,
          code: normalizedEmailCode,
        });
        if (!consumed.ok) {
          return { ok: false as const, status: 400 as const, error: consumed.error };
        }

        const txNow = consumed.now;
        await tx.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [userId, txNow]);
        await seedNewUserDefaultPreferences(tx, userId, txNow);
        await tx.execute(
          'UPDATE users SET username = $1, password_hash = $2, display_name = $3, email = $4, email_verified_at = $5 WHERE id = $6',
          [normalizedUsername, passwordHash, effectiveDisplayName, normalizedEmail, txNow, userId],
        );
        if (isPending) {
          await tx.execute('UPDATE users SET status = $1 WHERE id = $2', ['pending', userId]);
        }
        return { ok: true as const };
      });
    } catch (err) {
      const guardErr = isEnterpriseSchemaGuardHttpError(err);
      if (guardErr) {
        return c.json({ error: guardErr.code }, guardErr.status);
      }
      const conflict = mapPgUniqueConstraintError(err);
      if (conflict) {
        return c.json({ error: conflict }, 409);
      }
      throw err;
    }

    if (!regTx.ok) {
      return c.json({ error: regTx.error }, regTx.status);
    }
  } else {
    // Legacy flow when EMAIL_AUTH_ENABLED is off
    const plugin = getLoadedEnterpriseServerPlugin();
    try {
      await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
        if (plugin) {
          await assertEnterpriseSchemaGuardInTx(tx, plugin);
        }
        await tx.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [userId, now]);
        await seedNewUserDefaultPreferences(tx, userId, now);
        await tx.execute(
          'UPDATE users SET username = $1, password_hash = $2, display_name = $3 WHERE id = $4',
          [normalizedUsername, passwordHash, effectiveDisplayName, userId],
        );
        if (isPending) {
          await tx.execute('UPDATE users SET status = $1 WHERE id = $2', ['pending', userId]);
        }
      });
    } catch (err) {
      const guardErr = isEnterpriseSchemaGuardHttpError(err);
      if (guardErr) {
        return c.json({ error: guardErr.code }, guardErr.status);
      }
      const conflict = mapPgUniqueConstraintError(err);
      if (conflict) {
        return c.json({ error: conflict }, 409);
      }
      throw err;
    }
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId, action: 'auth.password_register', ip }, c.env.DB);

  // Don't issue session tokens for pending users — they can't use the app until approved
  if (isPending) {
    return c.json({ ok: true, pending: true });
  }

  // Issue session
  const session = await issueUserAuthSession(c, {
    userId,
    native,
    apiKeyLabel: 'native-password-register',
    now,
    sessionCookieMaxAgeSeconds: 15 * 60,
  });

  return c.json({
    ok: true,
    ...(native ? { apiKey: session.apiKey, keyId: session.keyId, userId } : {}),
  });
});

// POST /api/auth/password/login — authenticate with username + password
const passwordLoginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  native: z.boolean().optional(),
});

authRoutes.post('/password/login', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = passwordLoginSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);

  const { username, password, native } = parsed.data;
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  const normalizedUsername = username.trim().toLowerCase();

  // Account-only lockout checks. IP dimensions are deliberately not used:
  // a reverse proxy can collapse all users onto one socket address.
  // Check BEFORE user lookup to avoid timing side-channels.
  const usernameLockout = await checkAuthLockout(c.env.DB, `username:${normalizedUsername}`);
  if (usernameLockout.locked) {
    return c.json({ error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS, retryAfterMs: usernameLockout.lockedUntil ? usernameLockout.lockedUntil - Date.now() : 0 }, 429);
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  let user: DbUser | null = null;
  if (normalizedUsername.includes('@')) {
    if (isEmailAuthEnabled(c.env)) {
      user = await getUserByVerifiedEmail(c.env.DB, normalizedUsername);
    }
  } else {
    user = await getUserByUsername(c.env.DB, normalizedUsername);
  }
  if (!user && (normalizedUsername.includes('@') || plugin?.resolveLoginUser)) {
    try {
      user = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
        await assertEnterpriseSchemaGuardInTx(tx, plugin);
        return plugin?.resolveLoginUser ? await plugin.resolveLoginUser(tx, normalizedUsername) : null;
      });
    } catch (err) {
      const guardErr = isEnterpriseSchemaGuardHttpError(err);
      if (guardErr) {
        return c.json({ error: guardErr.code }, guardErr.status);
      }
      throw err;
    }
  }
  if (!user || !user.password_hash) {
    // Unified failure: record against the attempted username even when it does
    // not exist. This cannot affect another account.
    await recordAuthFailure(c.env.DB, `username:${normalizedUsername}`, 'password_login_invalid_credentials');
    return c.json({ error: AUTH_ERROR_CODES.INVALID_CREDENTIALS }, 401);
  }

  // User ID — prevents abuse of a specific known account.
  const userLockout = await checkAuthLockout(c.env.DB, `user:${user.id}`);
  if (userLockout.locked) {
    return c.json({ error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS, retryAfterMs: userLockout.lockedUntil ? userLockout.lockedUntil - Date.now() : 0 }, 429);
  }

  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) {
    await recordAuthFailure(c.env.DB, `username:${normalizedUsername}`, 'password_login_invalid_credentials');
    await recordAuthFailure(c.env.DB, `user:${user.id}`, 'password_login_invalid_credentials');
    return c.json({ error: AUTH_ERROR_CODES.INVALID_CREDENTIALS }, 401);
  }

  // Reject disabled/pending users
  if (user.status !== 'active') {
    return c.json({ error: user.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
  }

  const capabilitiesHeader = c.req.header(CLIENT_CAPABILITIES_HEADER) ?? '';
  const hasDeferredNativeCapability = capabilitiesHeader
    .split(',')
    .map((part) => part.trim())
    .includes(DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY);

  // Lock users row before issuing tokens and confirm the password hash is still the one verified above.
  let loginTx:
    | { ok: true; session: IssuedUserAuthSession; passwordMustChange: boolean; deferredNative: boolean }
    | { ok: false; status: 401 | 403 | 426 | 429; error: string; retryAfterMs?: number };
  try {
    loginTx = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
      if (plugin || normalizedUsername.includes('@')) {
        await assertEnterpriseSchemaGuardInTx(tx, plugin);
      }
      const lockedUser = await tx.queryOne<{
        id: string;
        password_hash: string | null;
        status: string;
        password_must_change: boolean | null;
        sessions_valid_after: string | number;
      }>(
        'SELECT id, password_hash, status, password_must_change, sessions_valid_after FROM users WHERE id = $1 FOR UPDATE',
        [user.id],
      );
      if (!lockedUser || lockedUser.password_hash !== user.password_hash) {
        return { ok: false as const, status: 401 as const, error: AUTH_ERROR_CODES.INVALID_CREDENTIALS };
      }
      if (lockedUser.status !== 'active') {
        return {
          ok: false as const,
          status: 403 as const,
          error: lockedUser.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED,
        };
      }
      const passwordMustChange = !!lockedUser.password_must_change;
      if (native && passwordMustChange && !hasDeferredNativeCapability) {
        return { ok: false as const, status: 426 as const, error: AUTH_ERROR_CODES.CLIENT_UPGRADE_REQUIRED };
      }
      const txLockout = await checkAuthLockout(tx, `user:${user.id}`);
      if (txLockout.locked) {
        return {
          ok: false as const,
          status: 429 as const,
          error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
          retryAfterMs: txLockout.lockedUntil ? txLockout.lockedUntil - Date.now() : 0,
        };
      }

      const deferredNative = Boolean(native && passwordMustChange);
      const session = await issueUserAuthSession(c, {
        db: tx,
        userId: user.id,
        native,
        deferredNative,
        sessionsValidAfter: Number(lockedUser.sessions_valid_after ?? 0) || 0,
        apiKeyLabel: 'native-password-login',
        setCookies: false,
        sessionCookieMaxAgeSeconds: 4 * 3600,
      });
      return { ok: true as const, session, passwordMustChange, deferredNative };
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    throw err;
  }

  if (!loginTx.ok) {
    if (loginTx.status === 429) {
      return c.json({ error: loginTx.error, retryAfterMs: loginTx.retryAfterMs }, 429);
    }
    return c.json({ error: loginTx.error }, loginTx.status);
  }

  const { session, passwordMustChange, deferredNative } = loginTx;
  session.applyCookies();

  await logAuthAudit(c, { userId: user.id, action: 'auth.password_login', ip }, c.env.DB);

  return c.json({
    ok: true,
    passwordMustChange,
    accessToken: session.accessToken,
    ...(deferredNative || !session.refreshToken ? {} : { refreshToken: session.refreshToken }),
    ...(native && !passwordMustChange
      ? { apiKey: session.apiKey, keyId: session.keyId, userId: user.id }
      : native
        ? { userId: user.id }
        : {}),
  });
});

// PATCH /api/auth/user/me — update display name
const patchMeSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
});

authRoutes.patch('/user/me', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;

  const body = await c.req.json().catch(() => null);
  const parsed = patchMeSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  if (parsed.data.displayName !== undefined) {
    await c.env.DB.execute('UPDATE users SET display_name = $1 WHERE id = $2', [parsed.data.displayName, userId]);
  }

  const user = await getUserById(c.env.DB, userId);
  const hasPasskey = user ? await hasUserPasskey(c.env.DB, userId) : undefined;
  return c.json(toClientUser(user, null, hasPasskey));
});

// POST /api/auth/password/reset — forgot-password reset with verified email OTP
const passwordResetSchema = z.object({
  email: z.string(),
  code: z.string(),
  newPassword: z.string().min(8),
});

authRoutes.post('/password/reset', async (c) => {
  if (!isEmailAuthEnabled(c.env)) {
    return c.json({ error: AUTH_ERROR_CODES.EMAIL_AUTH_DISABLED }, 403);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = passwordResetSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);

  if (!isValidEmail(parsed.data.email)) {
    return c.json({ error: AUTH_ERROR_CODES.INVALID_EMAIL }, 400);
  }
  if (!isValidEmailOtp(parsed.data.code)) {
    return c.json({ error: AUTH_ERROR_CODES.EMAIL_CODE_REQUIRED }, 400);
  }

  const complexity = validatePasswordComplexity(parsed.data.newPassword);
  if (!complexity.valid) {
    return c.json({ error: complexity.errorKey }, 400);
  }

  const normalizedEmail = normalizeEmail(parsed.data.email);
  const code = parsed.data.code.trim();
  const lockoutKey = `email-reset:${normalizedEmail}`;
  const resetLockout = await checkAuthLockout(c.env.DB, lockoutKey);
  if (resetLockout.locked) {
    return c.json({
      error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
      retryAfterMs: resetLockout.lockedUntil ? resetLockout.lockedUntil - Date.now() : 0,
    }, 429);
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  const newHash = await hashPassword(parsed.data.newPassword);
  const resetTx = await withTransaction(c.env.DB, async (tx) => {
    const lockedUser = await tx.queryOne<{ id: string; status: string; sessions_valid_after: string | number }>(
      'SELECT id, status, sessions_valid_after FROM users WHERE LOWER(email) = $1 AND email_verified_at IS NOT NULL FOR UPDATE',
      [normalizedEmail],
    );
    if (!lockedUser) {
      return { ok: false as const, status: 400 as const, error: AUTH_ERROR_CODES.EMAIL_CODE_INVALID, recordFailure: true };
    }
    if (!isUserStatusActive(lockedUser.status)) {
      return {
        ok: false as const,
        status: 403 as const,
        error: lockedUser.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED,
      };
    }
    if (plugin?.canUseExternalAuth && !(await plugin.canUseExternalAuth(tx, lockedUser.id))) {
      return { ok: false as const, status: 403 as const, error: AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH };
    }

    const consumed = await consumeEmailVerificationCode(tx, c.env.JWT_SIGNING_KEY, {
      email: normalizedEmail,
      purpose: EMAIL_AUTH_PURPOSE.PASSWORD_RESET,
      code,
      userId: lockedUser.id,
    });
    if (!consumed.ok) {
      return { ok: false as const, status: 400 as const, error: consumed.error, recordFailure: true };
    }

    const txNow = consumed.now;
    const prevValidAfter = Number(lockedUser.sessions_valid_after ?? 0) || 0;
    const newValidAfter = nextSessionValidAfter(prevValidAfter, txNow);

    await tx.execute(
      'UPDATE users SET password_hash = $1, password_must_change = false, sessions_valid_after = GREATEST(sessions_valid_after, $3) WHERE id = $2',
      [newHash, lockedUser.id, newValidAfter],
    );
    await tx.execute(
      'UPDATE refresh_tokens SET used_at = $1 WHERE user_id = $2 AND used_at IS NULL',
      [txNow, lockedUser.id],
    );
    await publishAccountRevocationTx(tx, lockedUser.id, 'session_reset', newValidAfter);

    return { ok: true as const, userId: lockedUser.id, newValidAfter };
  });

  if (!resetTx.ok) {
    if ('recordFailure' in resetTx && resetTx.recordFailure) {
      await recordAuthFailure(c.env.DB, lockoutKey, 'password_reset_invalid_code');
    }
    return c.json({ error: resetTx.error }, resetTx.status);
  }

  await revokeAccountEverywhere(c.env.DB, resetTx.userId, {
    kind: 'session_reset',
    sessionsValidAfter: resetTx.newValidAfter,
    notifyPg: false,
  });
  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId: resetTx.userId, action: 'auth.password_reset', ip }, c.env.DB);
  return c.json({ ok: true });
});

// POST /api/auth/password/change — change password (requires auth)
const passwordChangeSchema = z.object({
  oldPassword: z.string().min(1).optional(),
  newPassword: z.string().min(8),
  emailCode: z.string().optional(),
  native: z.boolean().optional(),
});

authRoutes.post('/password/change', async (c) => {
  const authed = await resolveAccountAuth(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;

  const userLockout = await checkAuthLockout(c.env.DB, `user:${userId}`);
  if (userLockout.locked) {
    return c.json({
      error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
      retryAfterMs: userLockout.lockedUntil ? userLockout.lockedUntil - Date.now() : 0,
    }, 429);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = passwordChangeSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const { oldPassword, newPassword, emailCode, native } = parsed.data;

  // Validate password complexity
  const complexity = validatePasswordComplexity(newPassword);
  if (!complexity.valid) {
    return c.json({ error: complexity.errorKey }, 400);
  }

  const user = await getUserById(c.env.DB, userId);
  if (!user || !user.password_hash) return c.json({ error: 'no_password_set' }, 400);

  let oldPasswordVerified = false;
  if (typeof oldPassword === 'string' && oldPassword.length > 0) {
    const valid = await verifyPassword(oldPassword, user.password_hash);
    if (!valid) {
      await recordAuthFailure(c.env.DB, `user:${userId}`, 'password_change_invalid_old_password');
      return c.json({ error: AUTH_ERROR_CODES.INVALID_OLD_PASSWORD }, 401);
    }
    oldPasswordVerified = true;
  }

  const emailAuthEnabled = isEmailAuthEnabled(c.env);
  const newHash = await hashPassword(newPassword);
  const hadSessionCookie = !c.req.header('Authorization') && !!getCookie(c, COOKIE_SESSION);

  const changeTx = await withTransaction(c.env.DB, async (tx) => {
    const lockedUser = await tx.queryOne<{
      id: string;
      password_hash: string | null;
      status: string;
      sessions_valid_after: string | number;
      email: string | null;
      email_verified_at: string | number | null;
      password_must_change: boolean | null;
    }>(
      'SELECT id, password_hash, status, sessions_valid_after, email, email_verified_at, password_must_change FROM users WHERE id = $1 FOR UPDATE',
      [userId],
    );
    if (!lockedUser || !lockedUser.password_hash) {
      return { ok: false as const, status: 400 as const, error: 'no_password_set' };
    }
    if (lockedUser.password_hash !== user.password_hash) {
      return { ok: false as const, status: 401 as const, error: AUTH_ERROR_CODES.INVALID_OLD_PASSWORD };
    }
    if (!isUserStatusActive(lockedUser.status)) {
      return {
        ok: false as const,
        status: 403 as const,
        error: lockedUser.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED,
      };
    }

    const txRequiresEmailCode = emailAuthEnabled
      && !lockedUser.password_must_change
      && Boolean(lockedUser.email && lockedUser.email_verified_at);

    let txNow: number;
    if (!txRequiresEmailCode) {
      if (!oldPasswordVerified) {
        return { ok: false as const, status: 400 as const, error: AUTH_ERROR_CODES.INVALID_BODY };
      }
      txNow = await getDbClockMs(tx);
    } else {
      if (!isValidEmailOtp(emailCode)) {
        return { ok: false as const, status: 400 as const, error: AUTH_ERROR_CODES.EMAIL_CODE_REQUIRED };
      }
      const consumed = await consumeEmailVerificationCode(tx, c.env.JWT_SIGNING_KEY, {
        email: lockedUser.email!,
        purpose: EMAIL_AUTH_PURPOSE.PASSWORD_CHANGE,
        code: emailCode.trim(),
        userId,
      });
      if (!consumed.ok) {
        return { ok: false as const, status: 400 as const, error: consumed.error, recordFailure: true };
      }
      txNow = consumed.now;
    }

    const prevValidAfter = Number(lockedUser.sessions_valid_after ?? 0) || 0;
    const newValidAfter = nextSessionValidAfter(prevValidAfter, txNow);
    const wasForcedPasswordChange = Boolean(lockedUser.password_must_change);

    await tx.execute(
      'UPDATE users SET password_hash = $1, password_must_change = false, sessions_valid_after = GREATEST(sessions_valid_after, $3) WHERE id = $2',
      [newHash, userId, newValidAfter],
    );
    await tx.execute(
      'UPDATE refresh_tokens SET used_at = $1 WHERE user_id = $2 AND used_at IS NULL',
      [txNow, userId],
    );
    if (wasForcedPasswordChange) {
      await tx.execute(
        'UPDATE api_keys SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL',
        [txNow, userId],
      );
    }
    await publishAccountRevocationTx(tx, userId, 'session_reset', newValidAfter);

    let nativeKey: { apiKey: string; keyId: string } | null = null;
    if (native) {
      const apiKey = `deck_${randomHex(32)}`;
      const keyId = randomHex(16);
      await tx.execute(
        'INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)',
        [keyId, userId, sha256Hex(apiKey), 'native-password-change', txNow],
      );
      nativeKey = { apiKey, keyId };
    }

    if (hadSessionCookie && c.env.JWT_SIGNING_KEY) {
      const nextIat = alignedSessionIssuedAt(newValidAfter, txNow);
      const accessToken = signJwt({ sub: userId, type: ACCOUNT_SESSION_JWT_TYPE, iat: nextIat }, c.env.JWT_SIGNING_KEY, 4 * 3600);
      const refreshRaw = randomHex(32);
      await tx.execute(
        'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [randomHex(16), userId, sha256Hex(refreshRaw), randomHex(16), txNow + 30 * 24 * 3600 * 1000, txNow],
      );
      return { ok: true as const, accessToken, refreshRaw, newValidAfter, nativeKey };
    }
    return { ok: true as const, accessToken: null, refreshRaw: null, newValidAfter, nativeKey };
  });

  if (!changeTx.ok) {
    if ('recordFailure' in changeTx && changeTx.recordFailure) {
      await recordAuthFailure(c.env.DB, `user:${userId}`, 'password_change_invalid_email_code');
    }
    return c.json({ error: changeTx.error }, changeTx.status);
  }

  await revokeAccountEverywhere(c.env.DB, userId, {
    kind: 'session_reset',
    sessionsValidAfter: changeTx.newValidAfter,
    notifyPg: false,
  });

  if (changeTx.accessToken && changeTx.refreshRaw) {
    const isSecure = isSecureCookieRequest(c);
    setCookie(c, COOKIE_SESSION, changeTx.accessToken, {
      httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 4 * 3600,
    });
    setCookie(c, 'rcc_refresh', changeTx.refreshRaw, {
      httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
    });
    const existingCsrf = getCookie(c, COOKIE_CSRF);
    setCookie(c, COOKIE_CSRF, existingCsrf || randomHex(32), {
      httpOnly: false, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
    });
    upsertAccountSlotCookie(c, userId, changeTx.refreshRaw, isSecure);
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId, action: 'auth.password_change', ip }, c.env.DB);

  const responseBody: PasswordChangeResponse = {
    ok: true,
    ...(changeTx.nativeKey ? { apiKey: changeTx.nativeKey.apiKey, keyId: changeTx.nativeKey.keyId, userId } : {}),
  };
  return c.json(responseBody);
});

const logoutSchema = z.object({
  all: z.boolean().optional(),
  userId: z.string().min(1).max(128).optional(),
}).optional();

async function revokeVerifiedSlotFamiliesTx(
  db: Database,
  candidates: Array<{ expectedUserId: string | null; token: string }>,
): Promise<Array<{ userId: string; familyId: string; slotFamilyHash: string }>> {
  const seenTokenHashes = new Set<string>();
  const verifiedFamilies = new Map<string, { userId: string; familyId: string }>();

  for (const candidate of candidates) {
    if (!candidate.token) continue;
    const tokenHash = sha256Hex(candidate.token);
    if (seenTokenHashes.has(tokenHash)) continue;
    seenTokenHashes.add(tokenHash);

    const row = await db.queryOne<{ user_id: string; family_id?: string | null }>(
      'SELECT user_id, family_id FROM refresh_tokens WHERE token_hash = $1',
      [tokenHash],
    );
    if (!row || !row.family_id) continue;
    if (typeof row.family_id === 'string' && row.family_id.startsWith('doc_collab:')) continue;
    if (candidate.expectedUserId && row.user_id !== candidate.expectedUserId) continue;

    verifiedFamilies.set(`${row.user_id}\n${row.family_id}`, {
      userId: row.user_id,
      familyId: row.family_id,
    });
  }

  if (verifiedFamilies.size === 0) return [];

  const sortedFamilies = [...verifiedFamilies.values()].sort((a, b) => (
    a.userId === b.userId ? a.familyId.localeCompare(b.familyId) : a.userId.localeCompare(b.userId)
  ));

  await withTransaction(db, async (tx) => {
    const now = Date.now();
    const lockedUsers = new Set<string>();
    for (const { userId, familyId } of sortedFamilies) {
      if (!lockedUsers.has(userId)) {
        await tx.queryOne<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
        lockedUsers.add(userId);
      }
      await tx.execute(
        'UPDATE refresh_tokens SET used_at = $1 WHERE user_id = $2 AND family_id = $3 AND used_at IS NULL',
        [now, userId, familyId],
      );
    }
  });
  return sortedFamilies.map((f) => ({
    userId: f.userId,
    familyId: f.familyId,
    slotFamilyHash: sha256Hex(f.familyId),
  }));
}

async function revokeCompanionSocketsForSlotFamilies(
  db: Database,
  families: ReadonlyArray<{ userId: string; slotFamilyHash: string }>,
): Promise<void> {
  for (const family of families) {
    await revokeCompanionWsSessions(db, {
      targetUserId: family.userId,
      source: 'slot',
      slotFamilyHash: family.slotFamilyHash,
    });
  }
}

// POST /api/auth/logout — clear session cookies + invalidate refresh tokens (single account by default, or all)
authRoutes.post('/logout', async (c) => {
  const rawBody = await c.req.json().catch(() => undefined);
  const parsedBody = logoutSchema.safeParse(rawBody);
  const logoutAll = parsedBody.success && parsedBody.data?.all === true;
  const targetUserId = parsedBody.success ? parsedBody.data?.userId : undefined;
  const allowChangedClientIdentity = Boolean(logoutAll || targetUserId);
  const authResolution = await resolveAuthOutcome(c, { allowChangedClientIdentity });
  if (authResolution.bindOnlyKeyDenied) return authFailureResponse(c, authResolution);
  if (!allowChangedClientIdentity && authResolution.identityChanged) {
    return authFailureResponse(c, authResolution);
  }
  if (authResolution.auth?.credentialKind === 'companion' || authResolution.auth?.companionParentUserId) {
    return c.json({ error: 'forbidden', reason: COMPANION_CREDENTIAL_REFUSAL }, 403);
  }
  const activeUserId = authResolution.auth && !authResolution.auth.serverId ? authResolution.auth.userId : null;
  const isSecure = isSecureCookieRequest(c);
  const existingSlots = parseAccountSlotsCookie(getCookie(c, COOKIE_ACCOUNTS));
  const cookieRefresh = getCookie(c, 'rcc_refresh');

  // Explicit multi-account logout actions ({ all: true } or { userId }) always require
  // double-submit CSRF verification when cookies are present (never bypassed by Bearer header).
  if ((logoutAll || targetUserId) && (getCookie(c, COOKIE_SESSION) || existingSlots.length > 0)) {
    const csrfCookie = getCookie(c, COOKIE_CSRF);
    const csrfHeader = c.req.header(HEADER_CSRF);
    if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
      return c.json({ error: 'csrf_rejected', reason: 'token_mismatch' }, 403);
    }
  }

  const cookieSessionRaw = getCookie(c, COOKIE_SESSION);
  const cookiePayload = cookieSessionRaw && c.env.JWT_SIGNING_KEY ? verifyJwt(cookieSessionRaw, c.env.JWT_SIGNING_KEY) : null;
  const cookieSessionUserId = isAccountSessionJwt(cookiePayload) && typeof cookiePayload.sub === 'string' ? cookiePayload.sub : null;
  let cookieRefreshUserId: string | null = null;
  if (cookieRefresh) {
    const row = await c.env.DB.queryOne<{ user_id: string }>(
      'SELECT user_id FROM refresh_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2',
      [sha256Hex(cookieRefresh), Date.now()],
    );
    if (row) cookieRefreshUserId = row.user_id;
  }
  const browserActiveUserId = cookieSessionUserId ?? cookieRefreshUserId;

  // Signing out a specific saved slot (`{ userId }`):
  // Determine whether the current BROWSER session/refresh belongs exclusively to `targetUserId`
  // (never trusting Bearer `activeUserId`, which can differ from the browser's active account).
  // When the browser's active session belongs to another user (or no browser cookies exist),
  // preserve all active browser cookies and revoke ONLY `targetUserId`'s slot family.
  if (targetUserId && !logoutAll) {
    const isTargetBrowserActive = Boolean(
      browserActiveUserId === targetUserId
      && (!cookieSessionUserId || cookieSessionUserId === targetUserId)
      && (!cookieRefreshUserId || cookieRefreshUserId === targetUserId),
    );
    if (!isTargetBrowserActive) {
      const targetSlot = existingSlots.find((s) => s.u === targetUserId);
      if (targetSlot) {
        const revoked = await revokeVerifiedSlotFamiliesTx(c.env.DB, [{ expectedUserId: targetUserId, token: targetSlot.t }]);
        await revokeCompanionSocketsForSlotFamilies(c.env.DB, revoked);
      }
      invalidatePushReplyBindingsForUser(targetUserId);
      const remaining = removeAccountSlotCookie(c, targetUserId, isSecure);
      return c.json({ ok: true, remainingAccounts: remaining.length });
    }
  }

  // Ordinary single-account logout: independently inspect EVERY browser credential
  // (session cookie and refresh cookie) before ANY revocation or Set-Cookie so a
  // matching Bearer token cannot revoke or clear another switched account's browser cookies.
  if (!logoutAll && !targetUserId) {
    if (cookieSessionUserId) {
      if (hasChangedClientIdentity(c, cookieSessionUserId) || (activeUserId && cookieSessionUserId !== activeUserId)) {
        return c.json({ error: AUTH_IDENTITY_ERRORS.CHANGED }, 409);
      }
    }
    if (cookieRefreshUserId) {
      if (hasChangedClientIdentity(c, cookieRefreshUserId) || (activeUserId && cookieRefreshUserId !== activeUserId)) {
        return c.json({ error: AUTH_IDENTITY_ERRORS.CHANGED }, 409);
      }
    }
    // Pure Bearer/API request with no active browser cookies: do not touch or emit browser cookies.
    if (!cookieSessionRaw && !cookieRefresh) {
      return c.json({ ok: true, remainingAccounts: existingSlots.length });
    }
  }

  // The access JWT remains cryptographically valid after its cookie is removed.
  // Persist exact-session revocation before clearing it so pending native codes
  // and action-bound remote-desktop grants cannot survive logout.
  await revokeBrowserAccountSession(
    c.env.DB,
    c.env.JWT_SIGNING_KEY,
    c.req.header('cookie'),
  );

  // Clear active auth cookies regardless of auth state
  deleteCookie(c, COOKIE_SESSION, { path: '/' });
  deleteCookie(c, 'rcc_refresh', { path: '/' });

  if (logoutAll) {
    deleteCookie(c, COOKIE_CSRF, { path: '/' });
    const candidates: Array<{ expectedUserId: string | null; token: string }> = existingSlots.map((s) => ({
      expectedUserId: s.u,
      token: s.t,
    }));
    if (cookieRefresh) {
      candidates.push({ expectedUserId: activeUserId, token: cookieRefresh });
    }
    const revoked = await revokeVerifiedSlotFamiliesTx(c.env.DB, candidates);
    await revokeCompanionSocketsForSlotFamilies(c.env.DB, revoked);
    for (const candidate of candidates) {
      invalidatePushReplyBindingsForUser(candidate.expectedUserId);
    }
    invalidatePushReplyBindingsForUser(activeUserId);
    clearAllAccountSlotsCookie(c);
    return c.json({ ok: true, remainingAccounts: 0 });
  }

  // Single-account or active-slot logout: determine current account safely
  const loggedOutUserId = targetUserId ?? cookieSessionUserId ?? cookieRefreshUserId ?? activeUserId;

  if (cookieRefresh) {
    const revoked = await revokeVerifiedSlotFamiliesTx(c.env.DB, [{ expectedUserId: loggedOutUserId, token: cookieRefresh }]);
    await revokeCompanionSocketsForSlotFamilies(c.env.DB, revoked);
  } else if (loggedOutUserId) {
    const slotForUser = existingSlots.find((s) => s.u === loggedOutUserId);
    if (slotForUser) {
      const revoked = await revokeVerifiedSlotFamiliesTx(c.env.DB, [{ expectedUserId: loggedOutUserId, token: slotForUser.t }]);
      await revokeCompanionSocketsForSlotFamilies(c.env.DB, revoked);
    }
  }

  const remaining = loggedOutUserId
    ? removeAccountSlotCookie(c, loggedOutUserId, isSecure)
    : existingSlots;
  invalidatePushReplyBindingsForUser(loggedOutUserId);

  // Preserve/refresh CSRF cookie while valid saved accounts remain in rcc_accounts so
  // the user can click into a remaining saved account without losing CSRF protection.
  if (remaining.length === 0) {
    deleteCookie(c, COOKIE_CSRF, { path: '/' });
  } else {
    const existingCsrf = getCookie(c, COOKIE_CSRF);
    setCookie(c, COOKIE_CSRF, existingCsrf || randomHex(32), {
      httpOnly: false, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
    });
  }

  return c.json({ ok: true, remainingAccounts: remaining.length });
});

async function resolveActiveSlotFamily(
  db: Database,
  slot: AccountCookieSlot,
  now: number,
): Promise<{ active: boolean; familyId: string | null; rotated: boolean }> {
  const rt = await db.queryOne<{
    user_id: string;
    family_id?: string | null;
    used_at?: number | null;
    expires_at?: number;
  }>(
    'SELECT user_id, family_id, used_at, expires_at FROM refresh_tokens WHERE token_hash = $1',
    [sha256Hex(slot.t)],
  );
  const isDocCollab = typeof rt?.family_id === 'string' && rt.family_id.startsWith('doc_collab:');
  if (!rt || rt.user_id !== slot.u || isDocCollab) {
    return { active: false, familyId: null, rotated: false };
  }
  if (rt.used_at === null && (rt.expires_at ?? 0) > now) {
    return { active: true, familyId: rt.family_id ?? null, rotated: false };
  }
  if (rt.used_at !== null && rt.family_id) {
    const successor = await db.queryOne<{ id: string }>(
      'SELECT id FROM refresh_tokens WHERE family_id = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > $3 LIMIT 1',
      [rt.family_id, slot.u, now],
    );
    if (successor) {
      return { active: true, familyId: rt.family_id, rotated: true };
    }
  }
  return { active: false, familyId: null, rotated: false };
}

// GET /api/auth/accounts — list signed-in accounts on this browser (never exposes refresh tokens)
authRoutes.get('/accounts', async (c) => {
  const db = c.env.DB;
  const isSecure = isSecureCookieRequest(c);
  const activeRes = await resolveAuthOutcome(c, { allowChangedClientIdentity: true });
  if (activeRes.bindOnlyKeyDenied) return authFailureResponse(c, activeRes);
  if (activeRes.auth?.credentialKind === 'companion' || activeRes.auth?.companionParentUserId) {
    return c.json({ error: 'forbidden', reason: COMPANION_CREDENTIAL_REFUSAL }, 403);
  }
  if (activeRes.auth && activeRes.auth.credentialKind !== 'interactive') {
    return c.json({ error: 'forbidden', reason: CREDENTIAL_KIND_REFUSAL }, 403);
  }
  const activeUserId = activeRes.auth?.credentialKind === 'interactive'
    ? activeRes.auth.userId
    : null;
  const rawAccountsCookie = getCookie(c, COOKIE_ACCOUNTS);
  let slots = parseAccountSlotsCookie(rawAccountsCookie);
  const now = Date.now();

  // Seamless upgrade adoption: if logged in via single-account cookies before rcc_accounts existed
  if (rawAccountsCookie === undefined && activeUserId) {
    const cookieRefresh = getCookie(c, 'rcc_refresh');
    if (cookieRefresh) {
      const rt = await db.queryOne<{ user_id: string; family_id?: string | null }>(
        'SELECT user_id, family_id FROM refresh_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2',
        [sha256Hex(cookieRefresh), now],
      );
      const isDocCollab = typeof rt?.family_id === 'string' && rt.family_id.startsWith('doc_collab:');
      if (rt && rt.user_id === activeUserId && !isDocCollab) {
        slots = [{ u: activeUserId, t: cookieRefresh }];
        upsertAccountSlotCookie(c, activeUserId, cookieRefresh, isSecure);
      }
    }
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  const validSlots: AccountCookieSlot[] = [];
  let sawConcurrentRotation = false;
  const accounts: Array<{
    userId: string;
    username: string | null;
    displayName: string | null;
    isActive: boolean;
    enterprise: EnterpriseUserSummary | null;
  }> = [];

  for (const slot of slots) {
    const slotState = await resolveActiveSlotFamily(db, slot, now);
    if (slotState.rotated) sawConcurrentRotation = true;
    if (!slotState.active) {
      continue;
    }

    const active = await isUserActive(db, slot.u);
    if (!active) continue;
    const user = await getUserById(db, slot.u);
    if (!user || user.status !== 'active' || user.password_must_change) {
      continue;
    }
    const enterprise = plugin?.getUserEnterpriseInfo
      ? await plugin.getUserEnterpriseInfo(db, slot.u)
      : null;
    validSlots.push(slot);
    accounts.push({
      userId: user.id,
      username: user.username ?? null,
      displayName: user.display_name ?? null,
      isActive: user.id === activeUserId,
      enterprise: enterprise ?? null,
    });
  }

  if (rawAccountsCookie !== undefined && !sawConcurrentRotation && validSlots.length !== slots.length) {
    writeAccountSlotsCookie(c, validSlots, isSecure);
  }

  if (validSlots.length > 0 && !getCookie(c, COOKIE_CSRF)) {
    setCookie(c, COOKIE_CSRF, randomHex(32), {
      httpOnly: false, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
    });
  }

  const companionAccounts: CompanionAccountInfo[] = [];
  const companionByUserId = new Map<string, CompanionAccountInfo>();
  if (activeUserId) {
    for (const account of accounts) {
      if (account.userId === activeUserId) continue;
      const entry: CompanionAccountInfo = {
        userId: account.userId,
        username: account.username,
        displayName: account.displayName,
        source: 'slot',
        ...(account.enterprise ? { enterprise: account.enterprise } : {}),
      };
      companionByUserId.set(account.userId, entry);
      companionAccounts.push(entry);
    }

    if (plugin?.resolveCompanionAccounts) {
      const pluginCompanions = await plugin.resolveCompanionAccounts(db, activeUserId).catch(() => []);
      for (const candidate of pluginCompanions) {
        if (!candidate || typeof candidate.userId !== 'string' || !candidate.userId || candidate.userId === activeUserId) {
          continue;
        }
        const user = await getUserById(db, candidate.userId);
        if (!user || !isUserStatusActive(user.status) || user.password_must_change) {
          continue;
        }
        const existing = companionByUserId.get(candidate.userId);
        if (existing) {
          if (candidate.kind && !existing.kind) existing.kind = candidate.kind;
          if (candidate.badgeLabel && !existing.badgeLabel) existing.badgeLabel = candidate.badgeLabel;
          if (candidate.enterprise && !existing.enterprise) existing.enterprise = candidate.enterprise;
          continue;
        }
        const enterprise = candidate.enterprise !== undefined
          ? candidate.enterprise
          : (plugin.getUserEnterpriseInfo ? await plugin.getUserEnterpriseInfo(db, candidate.userId) : null);
        const entry: CompanionAccountInfo = {
          userId: user.id,
          username: user.username ?? candidate.username ?? null,
          displayName: user.display_name ?? candidate.displayName ?? null,
          source: 'plugin',
          ...(candidate.kind ? { kind: candidate.kind } : {}),
          ...(candidate.badgeLabel ? { badgeLabel: candidate.badgeLabel } : {}),
          ...(enterprise ? { enterprise } : {}),
        };
        companionByUserId.set(user.id, entry);
        companionAccounts.push(entry);
      }
    }
  }

  return c.json({ accounts, companionAccounts, maxAccounts: MAX_ACCOUNT_SLOTS });
});

const companionTokensSchema = z.object({
  targetUserIds: z.array(z.string().min(1).max(128)).max(20).optional(),
}).optional();

// POST /api/auth/companion-tokens — mint short-lived companion-account Bearer JWTs without mutating primary cookies
authRoutes.post(
  '/companion-tokens',
  requireAuth({
    refuseDaemonCredential: true,
    refuseCompanionCredential: true,
    allowedCredentialKinds: ['interactive'],
  }),
  async (c) => {
  const primaryUserId = c.get('userId' as never) as string;
  const parentIssuedAt = c.get('authIssuedAt' as never) as number | undefined;
  const db = c.env.DB;
  const plugin = getLoadedEnterpriseServerPlugin();
  const rawBody = await c.req.json().catch(() => null);
  const parsed = companionTokensSchema.safeParse(rawBody === null ? undefined : rawBody);
  if (!parsed.success) {
    return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);
  }

  const now = Date.now();
  const hasAuthHeader = Boolean(c.req.header('Authorization')?.trim());
  const csrfCookie = getCookie(c, COOKIE_CSRF);
  const csrfHeader = c.req.header(HEADER_CSRF);
  const canReadCookieSlots = !hasAuthHeader || (Boolean(csrfCookie) && csrfCookie === csrfHeader);
  const slots = canReadCookieSlots ? parseAccountSlotsCookie(getCookie(c, COOKIE_ACCOUNTS)) : [];
  const slotByUserId = new Map<string, AccountCookieSlot>();
  for (const slot of slots) {
    if (slot.u !== primaryUserId) slotByUserId.set(slot.u, slot);
  }

  let candidateIds: string[];
  const explicitTargets = parsed.data?.targetUserIds;
  if (explicitTargets && explicitTargets.length > 0) {
    candidateIds = [...new Set(explicitTargets)];
  } else {
    const discovered = new Set<string>(slotByUserId.keys());
    if (plugin?.resolveCompanionAccounts) {
      const entries = await plugin.resolveCompanionAccounts(db, primaryUserId).catch(() => []);
      for (const entry of entries) {
        if (entry?.userId && entry.userId !== primaryUserId) discovered.add(entry.userId);
      }
    }
    candidateIds = [...discovered];
  }

  const tokens: Record<string, CompanionTokenEntry> = {};
  for (const targetUserId of candidateIds) {
    if (!targetUserId || targetUserId === primaryUserId) continue;
    const targetAccess = await loadUserAccess(db, targetUserId);
    if (!targetAccess || !isUserStatusActive(targetAccess.status) || targetAccess.passwordMustChange) {
      continue;
    }

    let source: CompanionAccountSource | null = null;
    let slotFamilyHash: string | undefined;
    const slot = slotByUserId.get(targetUserId);
    if (slot) {
      const slotState = await resolveActiveSlotFamily(db, slot, now);
      if (slotState.active && slotState.familyId) {
        source = 'slot';
        slotFamilyHash = sha256Hex(slotState.familyId);
      }
    }
    if (!source && plugin?.canActAsCompanionAccount) {
      const allowed = await plugin.canActAsCompanionAccount(db, primaryUserId, targetUserId, now).catch(() => false);
      if (allowed) source = 'plugin';
    }
    if (!source) continue;

    const validAfter = targetAccess.sessionsValidAfter;
    const iat = alignedSessionIssuedAt(validAfter, now);
    const expiresAt = now + COMPANION_ACCOUNT_TOKEN_TTL_SECONDS * 1000;
    const token = signJwt(
      {
        sub: targetUserId,
        parentSub: primaryUserId,
        type: COMPANION_ACCOUNT_SESSION_JWT_TYPE,
        source,
        ...(slotFamilyHash ? { slotFamilyHash } : {}),
        jti: randomHex(16),
        iat,
        ...(typeof parentIssuedAt === 'number' ? { parentIat: parentIssuedAt } : {}),
      },
      c.env.JWT_SIGNING_KEY,
      COMPANION_ACCOUNT_TOKEN_TTL_SECONDS,
    );
    tokens[targetUserId] = { userId: targetUserId, token, expiresAt, source };
  }

  if (explicitTargets && explicitTargets.length > 0 && Object.keys(tokens).length === 0) {
    return c.json({ error: 'forbidden' }, 403);
  }

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  if (Object.keys(tokens).length > 0) {
    await logAuthAudit(c, { userId: primaryUserId, action: 'auth.companion_tokens', ip, details: { targetUserIds: Object.keys(tokens) } }, db);
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ tokens });
});

const switchAccountSchema = z.object({
  userId: z.string().min(1).max(128).optional(),
  targetUserId: z.string().min(1).max(128).optional(),
}).refine((data) => Boolean(data.userId || data.targetUserId), {
  message: 'userId is required',
});

// POST /api/auth/switch-account — atomically switch active browser account via HttpOnly rcc_accounts slot
authRoutes.post('/switch-account', async (c) => {
  const bearerRes = await resolveAuthOutcome(c, { allowChangedClientIdentity: true });
  if (bearerRes.bindOnlyKeyDenied) return authFailureResponse(c, bearerRes);
  if (bearerRes.auth?.credentialKind === 'companion' || bearerRes.auth?.companionParentUserId) {
    return c.json({ error: 'forbidden', reason: COMPANION_CREDENTIAL_REFUSAL }, 403);
  }
  // Cookie-consuming endpoint: strictly require matching CSRF cookie/header regardless of Authorization header.
  const csrfCookie = getCookie(c, COOKIE_CSRF);
  const csrfHeader = c.req.header(HEADER_CSRF);
  if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
    return c.json({ error: 'csrf_rejected', reason: 'token_mismatch' }, 403);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = switchAccountSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: AUTH_ERROR_CODES.INVALID_BODY }, 400);
  }

  const targetUserId = (parsed.data.userId ?? parsed.data.targetUserId)!;
  const isSecure = isSecureCookieRequest(c);
  const slots = parseAccountSlotsCookie(getCookie(c, COOKIE_ACCOUNTS));
  const slot = slots.find((s) => s.u === targetUserId);
  if (!slot) {
    return c.json({ error: 'invalid_token' }, 401);
  }

  const tokenHash = sha256Hex(slot.t);
  // Look up token hash WITHOUT filtering used_at yet so disabled accounts (whose tokens were marked used
  // by disableUserEndingSessionsTx) still enter the user lock and return 403 account_disabled.
  const peek = await c.env.DB.queryOne<{
    user_id: string;
    family_id?: string | null;
    used_at?: number | null;
    expires_at?: number;
  }>(
    'SELECT user_id, family_id, used_at, expires_at FROM refresh_tokens WHERE token_hash = $1',
    [tokenHash],
  );
  const peekIsDocCollab = typeof peek?.family_id === 'string' && peek.family_id.startsWith('doc_collab:');
  if (!peek || peek.user_id !== targetUserId || peekIsDocCollab) {
    removeAccountSlotCookie(c, targetUserId, isSecure);
    return c.json({ error: 'invalid_token' }, 401);
  }

  const preLockout = await checkAuthLockout(c.env.DB, `user:${targetUserId}`);
  if (preLockout.locked) {
    return c.json({
      error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
      retryAfterMs: preLockout.lockedUntil ? preLockout.lockedUntil - Date.now() : 0,
    }, 429);
  }

  const newRefresh = randomHex(32);
  const newRefreshHash = sha256Hex(newRefresh);
  const newRefreshId = randomHex(16);

  // Lock users row before updating refresh_tokens (same lock order as /refresh and /password/change)
  const txResult = await withTransaction(c.env.DB, async (tx) => {
    const lockedUser = await tx.queryOne<{
      id: string;
      username: string | null;
      display_name: string | null;
      status: string;
      sessions_valid_after: string | number;
      password_must_change?: boolean | null;
    }>(
      'SELECT id, username, display_name, status, sessions_valid_after, password_must_change FROM users WHERE id = $1 FOR UPDATE',
      [targetUserId],
    );
    if (!lockedUser || lockedUser.status !== 'active') {
      return { ok: false as const, status: 403 as const, error: AUTH_ERROR_CODES.ACCOUNT_DISABLED, prune: true };
    }
    if (lockedUser.password_must_change) {
      return { ok: false as const, status: 403 as const, error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED, prune: true };
    }

    const userLockout = await checkAuthLockout(tx, `user:${lockedUser.id}`);
    if (userLockout.locked) {
      return {
        ok: false as const,
        status: 429 as const,
        error: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
        retryAfterMs: userLockout.lockedUntil ? userLockout.lockedUntil - Date.now() : 0,
        prune: false,
      };
    }

    const txNow = Date.now();
    const row = await tx.queryOne<{ id: string; user_id: string; family_id: string }>(
      'UPDATE refresh_tokens SET used_at = $1 WHERE token_hash = $2 AND used_at IS NULL AND expires_at > $1 RETURNING id, user_id, family_id',
      [txNow, tokenHash],
    );
    if (!row || row.user_id !== targetUserId || (typeof row.family_id === 'string' && row.family_id.startsWith('doc_collab:'))) {
      return { ok: false as const, status: 401 as const, error: 'invalid_token', prune: true };
    }

    const iat = alignedSessionIssuedAt(Number(lockedUser.sessions_valid_after ?? 0) || 0, txNow);
    const accessToken = signJwt(
      { sub: row.user_id, type: ACCOUNT_SESSION_JWT_TYPE, iat },
      c.env.JWT_SIGNING_KEY,
      4 * 3600,
    );
    await tx.execute(
      'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [newRefreshId, row.user_id, newRefreshHash, row.family_id, txNow + 30 * 24 * 3600 * 1000, txNow],
    );
    return {
      ok: true as const,
      accessToken,
      user: {
        id: lockedUser.id,
        username: lockedUser.username ?? null,
        displayName: lockedUser.display_name ?? null,
      },
    };
  });

  if (!txResult.ok) {
    if (txResult.prune) {
      removeAccountSlotCookie(c, targetUserId, isSecure);
    }
    if (txResult.status === 429) {
      return c.json({ error: txResult.error, retryAfterMs: txResult.retryAfterMs }, 429);
    }
    return c.json({ error: txResult.error }, txResult.status);
  }

  setCookie(c, COOKIE_SESSION, txResult.accessToken, {
    httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 4 * 3600,
  });
  setCookie(c, 'rcc_refresh', newRefresh, {
    httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
  });
  const existingCsrf = getCookie(c, COOKIE_CSRF);
  setCookie(c, COOKIE_CSRF, existingCsrf || randomHex(32), {
    httpOnly: false, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400,
  });
  upsertAccountSlotCookie(c, targetUserId, newRefresh, isSecure);

  const plugin = getLoadedEnterpriseServerPlugin();
  const enterprise = plugin?.getUserEnterpriseInfo
    ? await plugin.getUserEnterpriseInfo(c.env.DB, targetUserId)
    : null;

  const ip = c.get('clientIp' as never) as string ?? 'unknown';
  await logAuthAudit(c, { userId: targetUserId, action: 'auth.switch_account', ip }, c.env.DB);

  return c.json({
    ok: true,
    user: {
      ...txResult.user,
      enterprise: enterprise ?? null,
    },
  });
});

// ── Keyless Central OAuth Relay for Document Collaborators (GitHub & Google) ──

const DOC_SHARE_RELAY_CALLBACK_PATH = '/api/doc-shares/auth-relay/callback';

function parseExactHttpOrigin(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim().replace(/\/$/, '');
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin === 'null' || parsed.origin !== trimmed) return null;
  return parsed.origin;
}

function isAllowedDocRelayOrigin(
  env: { SERVER_URL: string; DOC_SHARE_RELAY_ORIGINS?: string },
  rawOrigin: string,
): string | null {
  const targetOrigin = parseExactHttpOrigin(rawOrigin);
  if (!targetOrigin) return null;

  let canonicalServerOrigin: string | null = null;
  try {
    const serverUrl = new URL((env.SERVER_URL ?? '').trim());
    if ((serverUrl.protocol === 'http:' || serverUrl.protocol === 'https:') && serverUrl.origin !== 'null') {
      canonicalServerOrigin = serverUrl.origin;
    }
  } catch {
    canonicalServerOrigin = null;
  }
  if (!canonicalServerOrigin) return null;

  const allowed = new Set<string>([canonicalServerOrigin]);
  for (const entry of (env.DOC_SHARE_RELAY_ORIGINS ?? '').split(',')) {
    const parsed = parseExactHttpOrigin(entry);
    if (parsed) allowed.add(parsed);
  }
  return allowed.has(targetOrigin) ? targetOrigin : null;
}

async function handleCentralDocRelayStart(
  c: { req: { query(name: string): string | undefined }; env: Env; json(data: unknown, status?: number): Response; redirect(url: string): Response },
  provider: 'github' | 'google',
): Promise<Response> {
  const rawOrigin = c.req.query('origin') ?? '';
  const callbackPath = c.req.query('callback_path') ?? '';
  const clientState = (c.req.query('state') ?? '').trim();

  if (callbackPath !== DOC_SHARE_RELAY_CALLBACK_PATH) {
    return c.json({ error: 'invalid_callback_path' }, 400);
  }
  const targetOrigin = isAllowedDocRelayOrigin(c.env, rawOrigin);
  if (!targetOrigin) {
    return c.json({ error: 'invalid_origin' }, 400);
  }
  if (!clientState) {
    return c.json({ error: 'missing_state' }, 400);
  }

  const centralState = signJwt(
    {
      type: 'doc-auth-relay-central',
      provider,
      origin: targetOrigin,
      callbackPath: DOC_SHARE_RELAY_CALLBACK_PATH,
      clientState,
      nonce: randomHex(16),
    },
    c.env.JWT_SIGNING_KEY,
    600,
  );

  const centralRedirectUri = `${c.env.SERVER_URL.replace(/\/$/, '')}/api/auth/${provider}/callback`;
  if (provider === 'github') {
    const params = new URLSearchParams({
      client_id: c.env.GITHUB_CLIENT_ID ?? '',
      redirect_uri: centralRedirectUri,
      scope: 'read:user user:email',
      state: centralState,
    });
    return c.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
  }

  const params = new URLSearchParams({
    client_id: c.env.GOOGLE_CLIENT_ID ?? '',
    redirect_uri: centralRedirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: centralState,
  });
  return c.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
}

async function handleCentralDocRelayCallback(
  c: { req: { query(name: string): string | undefined }; env: Env; json(data: unknown, status?: number): Response; redirect(url: string): Response },
  provider: 'github' | 'google',
  centralStatePayload: Record<string, unknown>,
): Promise<Response> {
  const code = c.req.query('code') ?? '';
  if (!code) return c.json({ error: 'missing_code' }, 400);

  if (
    centralStatePayload.provider !== provider ||
    centralStatePayload.callbackPath !== DOC_SHARE_RELAY_CALLBACK_PATH
  ) {
    return c.json({ error: 'invalid_state' }, 400);
  }
  const targetOrigin = isAllowedDocRelayOrigin(c.env, String(centralStatePayload.origin ?? ''));
  if (!targetOrigin) {
    return c.json({ error: 'invalid_origin' }, 400);
  }
  const clientState = String(centralStatePayload.clientState ?? '');
  if (!clientState) {
    return c.json({ error: 'missing_client_state' }, 400);
  }

  let externalId = '';
  let username = '';
  let email: string | null = null;
  let displayName = '';

  if (provider === 'github') {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: c.env.GITHUB_CLIENT_ID,
        client_secret: c.env.GITHUB_CLIENT_SECRET,
        code,
      }),
    });
    if (!tokenRes.ok) return c.json({ error: 'token_exchange_failed' }, 502);
    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) return c.json({ error: 'no_access_token' }, 502);

    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        'User-Agent': 'imcodes',
        Accept: 'application/vnd.github+json',
      },
    });
    if (!userRes.ok) return c.json({ error: 'github_user_fetch_failed' }, 502);
    const ghUser = (await userRes.json()) as { id?: number | string; login?: string; name?: string; email?: string };
    if (!ghUser.id) return c.json({ error: 'invalid_github_user' }, 502);
    externalId = String(ghUser.id);
    username = ghUser.login ?? `gh_${externalId}`;
    email = ghUser.email ?? null;
    displayName = ghUser.name || username;
  } else {
    const centralRedirectUri = `${c.env.SERVER_URL.replace(/\/$/, '')}/api/auth/google/callback`;
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: c.env.GOOGLE_CLIENT_ID ?? '',
        client_secret: c.env.GOOGLE_CLIENT_SECRET ?? '',
        code,
        grant_type: 'authorization_code',
        redirect_uri: centralRedirectUri,
      }).toString(),
    });
    if (!tokenRes.ok) return c.json({ error: 'token_exchange_failed' }, 502);
    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) return c.json({ error: 'no_access_token' }, 502);

    const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!userRes.ok) return c.json({ error: 'google_user_fetch_failed' }, 502);
    const gUser = (await userRes.json()) as { id?: string; sub?: string; email?: string; name?: string };
    const gid = gUser.id ?? gUser.sub;
    if (!gid) return c.json({ error: 'invalid_google_user' }, 502);
    externalId = String(gid);
    email = gUser.email ?? null;
    username = email ? email.split('@')[0] : `google_${externalId.slice(0, 8)}`;
    displayName = gUser.name || email || username;
  }

  const jti = randomHex(16);
  const relayToken = signJwt(
    {
      type: 'doc-auth-relay-ticket',
      iss: c.env.SERVER_URL.replace(/\/$/, ''),
      aud: targetOrigin,
      jti,
      provider,
      sub: `${provider}:${externalId}`,
      externalId,
      username,
      email,
      displayName,
      stateHash: sha256Hex(clientState),
    },
    c.env.JWT_SIGNING_KEY,
    120,
  );

  const callbackUrl = new URL(`${targetOrigin}${DOC_SHARE_RELAY_CALLBACK_PATH}`);
  callbackUrl.searchParams.set('relay_token', relayToken);
  callbackUrl.searchParams.set('state', clientState);
  callbackUrl.searchParams.set('provider', provider);
  return c.redirect(callbackUrl.toString());
}

authRoutes.get('/github', async (c, next) => {
  if (!getOAuthProvidersStatus(c.env).github) {
    return c.json({ error: AUTH_ERROR_CODES.OAUTH_PROVIDER_DISABLED }, 404);
  }
  if (c.req.query('callback_path')) {
    if (c.req.query(DESKTOP_SETUP_CALLBACK_QUERY_PARAM)) {
      return c.json({ error: 'invalid_desktop_callback' }, 400);
    }
    return handleCentralDocRelayStart(c, 'github');
  }
  return next();
});

authRoutes.get('/github/callback', async (c, next) => {
  const state = c.req.query('state');
  if (state && c.env.JWT_SIGNING_KEY) {
    const payload = verifyJwt(state, c.env.JWT_SIGNING_KEY);
    if (payload && payload.type === 'doc-auth-relay-central') {
      return handleCentralDocRelayCallback(c, 'github', payload);
    }
  }
  return next();
});

authRoutes.get('/google', async (c, next) => {
  if (!getOAuthProvidersStatus(c.env).google) {
    return c.json({ error: AUTH_ERROR_CODES.OAUTH_PROVIDER_DISABLED }, 404);
  }
  if (c.req.query('callback_path')) {
    if (c.req.query(DESKTOP_SETUP_CALLBACK_QUERY_PARAM)) {
      return c.json({ error: 'invalid_desktop_callback' }, 400);
    }
    return handleCentralDocRelayStart(c, 'google');
  }
  return next();
});

authRoutes.get('/google/callback', async (c, next) => {
  const state = c.req.query('state');
  if (state && c.env.JWT_SIGNING_KEY) {
    const payload = verifyJwt(state, c.env.JWT_SIGNING_KEY);
    if (payload && payload.type === 'doc-auth-relay-central') {
      return handleCentralDocRelayCallback(c, 'google', payload);
    }
  }
  return next();
});

const verifyRelayTicketSchema = z.object({
  relayToken: z.string().min(1),
  expectedAudience: z.string().min(1),
  expectedProvider: z.enum(['github', 'google']).optional(),
  expectedStateHash: z.string().min(1).optional(),
});

authRoutes.post('/relay/verify', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = verifyRelayTicketSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid_body' }, 400);
  }

  const payload = verifyJwt(parsed.data.relayToken, c.env.JWT_SIGNING_KEY);
  if (!payload || payload.type !== 'doc-auth-relay-ticket') {
    return c.json({ error: 'invalid_relay_token' }, 401);
  }

  const expectedIssuer = c.env.SERVER_URL.replace(/\/$/, '');
  if (payload.iss !== expectedIssuer) {
    return c.json({ error: 'invalid_relay_issuer' }, 401);
  }

  const expectedAud = parsed.data.expectedAudience.trim().replace(/\/$/, '');
  if (payload.aud !== expectedAud) {
    return c.json({ error: 'invalid_relay_audience' }, 401);
  }

  if (parsed.data.expectedProvider && payload.provider !== parsed.data.expectedProvider) {
    return c.json({ error: 'invalid_relay_provider' }, 401);
  }

  if (parsed.data.expectedStateHash && payload.stateHash !== parsed.data.expectedStateHash) {
    return c.json({ error: 'invalid_relay_state_binding' }, 401);
  }

  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  if (!jti) {
    return c.json({ error: 'relay_token_replayed' }, 401);
  }

  // Persist single-use JTI consumption across all replicas using a purpose-isolated, server-keyed
  // passkey_challenges row (id prefixed by DOC_RELAY_TICKET_ID_PREFIX; passkey flows ignore that prefix).
  // Retain the marker until (exp + 1) * 1000 because verifyJwt accepts tokens throughout their exp second.
  const ticketChallengeId = `${DOC_RELAY_TICKET_ID_PREFIX}${sha256Hex(`${c.env.JWT_SIGNING_KEY}:${DOC_RELAY_TICKET_PURPOSE}:${jti}`)}`;
  const now = Date.now();
  const expiresAt = typeof payload.exp === 'number' ? (payload.exp + 1) * 1000 : now + 5 * 60 * 1000;
  await c.env.DB.execute(
    'DELETE FROM passkey_challenges WHERE id LIKE $1 AND expires_at < $2',
    [`${DOC_RELAY_TICKET_ID_PREFIX}%`, now],
  );
  const insertedTicket = await c.env.DB.queryOne<{ id: string }>(
    'INSERT INTO passkey_challenges (id, challenge, user_id, display_name, expires_at, created_at) VALUES ($1, $2, NULL, $3, $4, $5) ON CONFLICT (id) DO NOTHING RETURNING id',
    [ticketChallengeId, ticketChallengeId, DOC_RELAY_TICKET_PURPOSE, expiresAt, now],
  );
  if (!insertedTicket) {
    return c.json({ error: 'relay_token_replayed' }, 401);
  }

  return c.json({
    ok: true,
    issuer: expectedIssuer,
    profile: {
      provider: payload.provider as 'github' | 'google',
      externalId: String(payload.externalId ?? ''),
      username: String(payload.username ?? ''),
      email: typeof payload.email === 'string' ? payload.email : null,
      displayName: String(payload.displayName ?? ''),
    },
  });
});
