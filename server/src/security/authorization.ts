/**
 * Role-to-command authorization middleware.
 * Enforces owner/admin/member/unauthenticated permission matrix.
 */
import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { sha256Hex, verifyJwt } from './crypto.js';
import { COOKIE_SESSION } from '../../../shared/cookie-names.js';
import { AUTH_IDENTITY_ERRORS } from '../../../shared/auth-identity.js';
import { EXPECTED_USER_ID_HEADER, SERVER_ID_HEADER } from '../../../shared/http-header-names.js';
import { NODE_ROLE, type NodeRole, NODE_ROLE_REFUSAL } from '../../../shared/remote-exec.js';
import {
  // WebSocket admission is the account-side half of remote-desktop admission.
  // Keep it on the same host resolver as the signaling router so a shared
  // controlled node cannot be listed by one permission path and rejected by
  // another one before the router can select View vs Control.
  resolveRemoteDesktopHostAccess,
} from '../share/machine-access.js';
import { resolveEffectiveShareCoverage } from '../db/tab-sharing.js';
import {
  isAccountSessionJwt,
  isCompanionAccountSessionJwt,
  isEphemeralBindJwt,
  type CompanionAccountSessionJwtPayload,
  type EphemeralBindJwtPayload,
} from './account-session-jwt.js';
import type { CompanionAccountSource } from '../../../shared/multi-account.js';
import { verifyCompanionAuthorization } from './companion-ws.js';
import { evaluateUserAccess, loadUserAccess } from './user-status.js';
import { USER_STATUS, isUserStatusActive, userStatusDenialCode } from '../../../shared/user-status.js';
import { AUTH_ERROR_CODES, type AuthErrorCode } from '../../../shared/auth-error-codes.js';
import { API_KEY_SCOPE_BIND_ONLY, normalizeApiKeyScope, type ApiKeyScope } from '../../../shared/api-key-bind.js';
import { enforceDaemonTokenRoute } from './daemon-token-policy.js';
import {
  DAEMON_AUTH_CACHE_TTL_MS,
  MACHINE_ADMISSION_DB_GLOBAL_SCOPE,
  captureMachineAdmissionEpoch,
  recordAuthDbEpoch,
  recordAuthEpochSnapshot,
  withSubCacheLookup,
  type CachedDaemonAuth,
} from '../share/machine-admission-cache.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamIds,
} from './effective-team-membership.js';

export type Role = 'owner' | 'admin' | 'member' | 'unauthenticated';
export type AuthCredentialKind = 'interactive' | 'api_key' | 'daemon' | 'companion' | 'doc_collaborator';

export interface AuthContext {
  userId: string;
  role: Role;
  credentialKind?: AuthCredentialKind;
  keyId?: string;
  /** Set when authenticated from a login JWT; carries its integer-second `iat`. */
  issuedAt?: number;
  /** Account `sessions_valid_after` epoch (ms) verified when this credential resolved. */
  sva?: number;
  /** Set when the credential is a restricted document-only collaborator session. */
  scope?: 'doc_collaborator';
  /** Set when authenticated via an API key (`'full'` or `'bind_only'`). */
  apiKeyScope?: ApiKeyScope;
  /** Set when the credential is a daemon server-token; the machine's node role. */
  nodeRole?: NodeRole;
  /** Set when the credential is a daemon server-token; its server id. */
  serverId?: string;
  /** Set when authenticated via a companion-account JWT; parent interactive account id. */
  companionParentUserId?: string;
  /** Companion credential origin (`'slot'` | `'plugin'`). */
  companionSource?: CompanionAccountSource;
  /** For `'slot'` companion credentials, SHA-256 hex digest of the active slot family_id. */
  companionSlotFamilyHash?: string;
  /** Parent interactive session `iat` (seconds) carried by the companion credential. */
  companionParentIssuedAt?: number;
}

/**
 * The outcome of resolving a credential: who it is, or -- when the credential is genuine but its ACCOUNT may not act (disabled, pending,
 * sessions ended) -- why it was refused. A credential that is simply unknown or invalid is `{ auth: null }` with no reason: saying
 * "disabled" would confirm to a stranger that the credential was once real.
 */
export interface ResolveAuthOptions {
  /**
   * Opt out of default `X-IMCodes-Expected-User-Id` enforcement only on explicit
   * multi-account discovery, switch, login, registration, and explicit slot/all logout endpoints.
   */
  allowChangedClientIdentity?: boolean;
  /**
   * Allow a restricted `bind_only` API key (`api_keys.scope = 'bind_only'`) to resolve here.
   * Defaults to false so bind-only keys are fail-closed on all non-bind routes.
   */
  allowBindOnlyKey?: boolean;
}

export type AuthResolution =
  | { auth: AuthContext; denied?: undefined; identityChanged?: undefined; bindOnlyKeyDenied?: undefined; passwordMustChangeAuth?: undefined }
  | { auth: null; denied?: AuthErrorCode; identityChanged?: boolean; bindOnlyKeyDenied?: boolean; passwordMustChangeAuth?: AuthContext };

/** The response a middleware sends for a refused resolution. */
export function authFailureResponse(c: Pick<Context, 'json'>, resolution: AuthResolution): Response {
  if (resolution.identityChanged) {
    return c.json({ error: AUTH_IDENTITY_ERRORS.CHANGED }, 409);
  }
  if (resolution.bindOnlyKeyDenied) {
    return c.json({ error: 'forbidden', reason: BIND_ONLY_KEY_SCOPE_REFUSAL }, 403);
  }
  return resolution.denied
    ? c.json({ error: resolution.denied }, 403)
    : c.json({ error: 'unauthorized' }, 401);
}

/**
 * Resolve auth context from request.
 * Priority: rcc_session cookie → Authorization: Bearer (API key / JWT).
 * Bearer is preserved for daemon server-token, API keys, and CLI clients.
 *
 * EVERY branch ends in the account check (shared/user-status.ts): an API key, a login token and a daemon server-token all act as a user,
 * and a disabled user keeps none of them. The check is a join in the credential's own lookup where there is one, and a primary-key read
 * for a stateless JWT -- never a per-pod cache, so a disable is honoured by every replica on its next request.
 */
export function isAllowedPasswordMustChangeRoute(method: string, rawPath: string): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'OPTIONS') return true;
  const path = rawPath.startsWith('/api') ? rawPath : `/api${rawPath.startsWith('/') ? '' : '/'}${rawPath}`;
  if (upperMethod === 'GET' && (path === '/api/auth/me' || path === '/api/auth/user/me' || path === '/api/me' || path === '/api/user/me')) {
    return true;
  }
  if (upperMethod === 'POST' && (path === '/api/auth/logout' || path === '/api/auth/password/change' || path === '/api/logout' || path === '/api/password/change')) {
    return true;
  }
  return false;
}

export function isAllowedDocCollaboratorRoute(method: string, rawPath: string): boolean {
  if (method.toUpperCase() === 'OPTIONS') return true;
  const path = rawPath.startsWith('/api') ? rawPath : `/api${rawPath.startsWith('/') ? '' : '/'}${rawPath}`;
  const upperMethod = method.toUpperCase();

  // Session verification & lifecycle endpoints
  if (upperMethod === 'GET' && (path === '/api/auth/user/me' || path === '/api/auth/me')) return true;
  if (upperMethod === 'POST' && (path === '/api/auth/refresh' || path === '/api/auth/logout')) return true;

  // ONLYOFFICE endpoints (top-level and scoped to server)
  if (path === '/api/onlyoffice' || path.startsWith('/api/onlyoffice/')) return true;
  if (/^\/api\/server\/[^/]+\/onlyoffice(\/.*)?$/.test(path)) return true;

  // Doc shares external/public & collaboration endpoints
  if (path === '/api/doc-shares' || path.startsWith('/api/doc-shares/')) return true;
  if (upperMethod === 'GET' && /^\/api\/server\/[^/]+\/doc-shares\/browse$/.test(path)) return true;
  if (upperMethod === 'POST' && /^\/api\/server\/[^/]+\/doc-shares\/create-item$/.test(path)) return true;
  if (upperMethod === 'GET' && /^\/api\/server\/[^/]+\/doc-shares\/file$/.test(path)) return true;

  return false;
}

interface MemoizedAuthEntry {
  cookieHeader: string;
  authHeader: string;
  serverIdHeader: string;
  method: string;
  path: string;
  db: Database;
  signingKey: string;
  usedDaemonCache: boolean;
  promise: Promise<AuthResolution>;
}

/**
 * Single-request memoization for resolveAuthOutcome/resolveAuth.
 * Keyed by the underlying Request object (or fallback Context object when synthetic)
 * plus auth input fingerprints so it never leaks auth state across requests.
 */
const authOutcomeRequestCache = new WeakMap<object, MemoizedAuthEntry>();

async function computeAuthOutcome(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: { bypassDaemonCache?: boolean },
): Promise<AuthResolution> {
  // Single-credential selection: when Authorization is present, resolve ONLY
  // Bearer auth and never fall back to COOKIE_SESSION on any null or error
  // outcome (prevents bogus-Bearer CSRF bypass and credential-downgrade smuggling).
  const authHeader = c.req.header('Authorization');
  if (authHeader && authHeader.trim().length > 0) {
    return computeBearerOutcome(c, options?.bypassDaemonCache);
  }

  // Try HttpOnly session cookie (browser sessions)
  const cookieToken = getCookieFromHeader(c.req.header('Cookie'), COOKIE_SESSION);
  if (cookieToken && c.env.JWT_SIGNING_KEY) {
    const payload = verifyJwt(cookieToken, c.env.JWT_SIGNING_KEY);
    if (isAccountSessionJwt(payload)) {
      return resolveLoginTokenUser(c.env.DB, payload, c.req.path, c.req.method);
    }
  }

  return { auth: null };
}

function applyChangedClientIdentity(
  c: Pick<Context<{ Bindings: Env }>, 'req'>,
  resolution: AuthResolution,
  options?: ResolveAuthOptions,
): AuthResolution {
  if (options?.allowChangedClientIdentity) return resolution;
  const resolvedUserId = resolution.auth?.userId ?? resolution.passwordMustChangeAuth?.userId;
  if (!resolvedUserId) return resolution;
  if (hasChangedClientIdentity(c, resolvedUserId)) {
    return { auth: null, identityChanged: true };
  }
  return resolution;
}

function applyResolutionOptions(
  c: Pick<Context<{ Bindings: Env }>, 'req'>,
  resolution: AuthResolution,
  options?: ResolveAuthOptions,
): AuthResolution {
  const afterIdentity = applyChangedClientIdentity(c, resolution, options);
  if (!options?.allowBindOnlyKey && afterIdentity.auth?.credentialKind === 'api_key' && afterIdentity.auth.apiKeyScope === API_KEY_SCOPE_BIND_ONLY) {
    return { auth: null, bindOnlyKeyDenied: true };
  }
  return afterIdentity;
}

async function resolveAuthOutcomeInternal(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options: ResolveAuthOptions | undefined,
  allowDaemonCache: boolean,
): Promise<AuthResolution> {
  const rawReq = (c.req as { raw?: unknown }).raw;
  const cacheKey: object = rawReq && typeof rawReq === 'object' ? rawReq : (c as object);
  const cookieHeader = c.req.header('Cookie') ?? '';
  const authHeader = c.req.header('Authorization') ?? '';
  const serverIdHeader = c.req.header(SERVER_ID_HEADER) ?? '';
  const method = c.req.method ?? '';
  const path = c.req.path ?? '';
  const db = c.env.DB;
  const signingKey = c.env.JWT_SIGNING_KEY ?? '';

  const cached = authOutcomeRequestCache.get(cacheKey);
  if (
    cached
    && cached.cookieHeader === cookieHeader
    && cached.authHeader === authHeader
    && cached.serverIdHeader === serverIdHeader
    && cached.method === method
    && cached.path === path
    && cached.db === db
    && cached.signingKey === signingKey
    && (allowDaemonCache || !cached.usedDaemonCache)
  ) {
    return applyResolutionOptions(c, await cached.promise, options);
  }

  // Cache only credential resolution, never the identity-mismatch / bind-only checks, so an
  // opt-out or permissive pre-middleware never poisons or masks downstream enforcement.
  const promise = computeAuthOutcome(c, { bypassDaemonCache: !allowDaemonCache });
  authOutcomeRequestCache.set(cacheKey, {
    cookieHeader,
    authHeader,
    serverIdHeader,
    method,
    path,
    db,
    signingKey,
    usedDaemonCache: allowDaemonCache,
    promise,
  });
  return applyResolutionOptions(c, await promise, options);
}

/**
 * Default authoritative auth resolver (request-scoped memoization only; never reuses
 * cross-request daemon auth cache for callers without an intent DB epoch barrier).
 */
export async function resolveAuthOutcome(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: ResolveAuthOptions,
): Promise<AuthResolution> {
  return resolveAuthOutcomeInternal(c, options, false);
}

/**
 * Daemon-auth-cache-enabled resolver strictly for barrier-protected callers
 * (such as `machine-exec.ts` which verifies `authEpoch` and `authDbEpoch` against `intentStore.record`).
 */
export async function resolveAuthOutcomeCached(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: ResolveAuthOptions,
): Promise<AuthResolution> {
  return resolveAuthOutcomeInternal(c, options, true);
}

export async function resolveAuthOutcomeFresh(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: ResolveAuthOptions,
): Promise<AuthResolution> {
  return applyResolutionOptions(c, await computeAuthOutcome(c, { bypassDaemonCache: true }), options);
}

export async function resolveAuth(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: ResolveAuthOptions,
): Promise<AuthContext | null> {
  return (await resolveAuthOutcome(c, options)).auth;
}

export async function resolveAuthCached(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: ResolveAuthOptions,
): Promise<AuthContext | null> {
  return (await resolveAuthOutcomeCached(c, options)).auth;
}

async function resolveLoginTokenUser(
  db: Database,
  payload: Record<string, unknown> & { sub: string },
  reqPath?: string,
  reqMethod = 'GET',
): Promise<AuthResolution> {
  const access = await loadUserAccess(db, payload.sub);
  const decision = evaluateUserAccess(access, typeof payload.iat === 'number' ? payload.iat : undefined);
  if (!decision.ok) return { auth: null, denied: decision.code };
  const scope = payload.scope === 'doc_collaborator' ? 'doc_collaborator' : undefined;
  if (scope === 'doc_collaborator' && reqPath && !isAllowedDocCollaboratorRoute(reqMethod, reqPath)) {
    throw new HTTPException(403, {
      res: Response.json({ error: 'forbidden', reason: DOC_COLLABORATOR_SCOPE_REFUSAL }, { status: 403 }),
    });
  }
  const auth: AuthContext = {
    userId: payload.sub,
    role: (payload.role as Role) ?? 'member',
    credentialKind: scope === 'doc_collaborator' ? 'doc_collaborator' : 'interactive',
    ...(typeof payload.iat === 'number' ? { issuedAt: payload.iat } : {}),
    sva: access?.sessionsValidAfter ?? 0,
    ...(scope ? { scope } : {}),
  };
  if (access?.passwordMustChange) {
    if (!reqPath || !isAllowedPasswordMustChangeRoute(reqMethod, reqPath)) {
      return { auth: null, denied: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED, passwordMustChangeAuth: auth };
    }
  }
  return { auth };
}

async function resolveCompanionTokenUser(
  db: Database,
  payload: CompanionAccountSessionJwtPayload,
): Promise<AuthResolution> {
  if ('scope' in payload && payload.scope) return { auth: null };

  const targetIat = typeof payload.iat === 'number' ? payload.iat : undefined;
  const parentIat = typeof payload.parentIat === 'number' ? payload.parentIat : undefined;
  const check = await verifyCompanionAuthorization(db, {
    targetUserId: payload.sub,
    parentUserId: payload.parentSub,
    source: payload.source,
    ...(payload.source === 'slot' ? { slotFamilyHash: payload.slotFamilyHash } : {}),
    ...(parentIat !== undefined ? { parentIat } : {}),
    ...(targetIat !== undefined ? { targetIat } : {}),
  });
  if (!check.ok) {
    return check.denied ? { auth: null, denied: check.denied } : { auth: null };
  }

  return {
    auth: {
      userId: payload.sub,
      role: 'member',
      credentialKind: 'companion',
      ...(targetIat !== undefined ? { issuedAt: targetIat } : {}),
      sva: check.targetAccess.sessionsValidAfter ?? 0,
      companionParentUserId: payload.parentSub,
      companionSource: payload.source,
      ...(payload.source === 'slot' && payload.slotFamilyHash ? { companionSlotFamilyHash: payload.slotFamilyHash } : {}),
      ...(parentIat !== undefined ? { companionParentIssuedAt: parentIat } : {}),
    },
  };
}

async function resolveEphemeralBindTokenUser(
  db: Database,
  payload: EphemeralBindJwtPayload,
  reqPath?: string,
  reqMethod = 'GET',
): Promise<AuthResolution> {
  const access = await loadUserAccess(db, payload.sub);
  if (!access) return { auth: null, denied: userStatusDenialCode(USER_STATUS.DISABLED) };
  if (!isUserStatusActive(access.status)) return { auth: null, denied: userStatusDenialCode(access.status) };
  if (access.sessionsValidAfter > payload.sva) {
    return { auth: null, denied: userStatusDenialCode(USER_STATUS.DISABLED) };
  }
  const decision = evaluateUserAccess(access, payload.iat);
  if (!decision.ok) return { auth: null, denied: decision.code };
  const auth: AuthContext = {
    userId: payload.sub,
    role: 'member',
    credentialKind: 'api_key',
    apiKeyScope: API_KEY_SCOPE_BIND_ONLY,
    issuedAt: payload.iat,
    sva: access.sessionsValidAfter,
  };
  if (access.passwordMustChange) {
    if (!reqPath || !isAllowedPasswordMustChangeRoute(reqMethod, reqPath)) {
      return { auth: null, denied: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED, passwordMustChangeAuth: auth };
    }
  }
  return { auth };
}

/**
 * Resolve only the Authorization bearer supplied by the request.
 *
 * Account-sensitive routes use this after observing an Authorization header so
 * an invalid bearer can never fall back to a valid browser cookie. Keep the
 * credential parsing in one place with the ordinary authorization middleware.
 */
export async function resolveBearerAuth(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: ResolveAuthOptions,
): Promise<AuthContext | null> {
  return (await resolveBearerOutcome(c, options)).auth;
}

export async function resolveBearerOutcome(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  options?: ResolveAuthOptions,
): Promise<AuthResolution> {
  return applyResolutionOptions(c, await computeBearerOutcome(c), options);
}

async function computeBearerOutcome(
  c: Pick<Context<{ Bindings: Env }>, 'req' | 'env'>,
  bypassDaemonCache = false,
): Promise<AuthResolution> {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return { auth: null };

  const token = authHeader.slice(7);

  // Try daemon server-token auth: X-Server-Id header + Bearer <server-token>
  // Allows the daemon to call REST endpoints without a user JWT.
  const daemonServerId = c.req.header(SERVER_ID_HEADER);
  if (daemonServerId) {
    // Read node_role + revoked_at authoritatively from the DB (never from the
    // client). A revoked credential is denied everywhere; a `controlled` node's
    // role is carried so the guards below default-deny it on control APIs (10.2).
    // The OWNER's account is read in the same statement (a scalar subquery: one round trip): a daemon acts as its owner, so a disabled
    // owner's daemons are refused too.
    // Valid active daemon credentials are cached briefly per DB instance and invalidated immediately on revoke/rotate/owner status change.
    const tokenHash = sha256Hex(token);
    type DaemonLookupResult =
      | { outcome: 'valid'; auth: CachedDaemonAuth }
      | { outcome: 'revoked' }
      | { outcome: 'owner_disabled'; denied: AuthErrorCode }
      | { outcome: 'mismatch' };
    const loadDaemonCredential = async (): Promise<DaemonLookupResult> => {
      const server = await c.env.DB.queryOne<{
        token_hash: string; user_id: string; node_role: string | null; revoked_at: number | null; owner_status: string | null;
      }>(
        `SELECT token_hash, user_id, node_role, revoked_at,
                (SELECT u.status FROM users u WHERE u.id = servers.user_id) AS owner_status
           FROM servers WHERE id = $1`,
        [daemonServerId],
      );
      // X-Server-Id is also a routing hint on account requests. It establishes daemon
      // authority only when the bearer matches this row, not merely when present.
      if (!server || tokenHash !== server.token_hash) return { outcome: 'mismatch' };
      if (server.revoked_at != null) return { outcome: 'revoked' }; // genuine revoked token never falls through
      if (!isUserStatusActive(server.owner_status)) {
        return { outcome: 'owner_disabled', denied: userStatusDenialCode(server.owner_status ?? USER_STATUS.DISABLED) };
      }
      const nodeRole: NodeRole = server.node_role === NODE_ROLE.CONTROLLED ? NODE_ROLE.CONTROLLED : NODE_ROLE.FULL;
      return { outcome: 'valid', auth: { userId: server.user_id, nodeRole } };
    };
    const now = Date.now();
    const lookupRes = bypassDaemonCache
      ? { result: await loadDaemonCredential(), hit: false, coalesced: false, dbEpoch: null as number | null }
      : await withSubCacheLookup<CachedDaemonAuth, DaemonLookupResult>(
          c.env.DB,
          'daemonAuth',
          `${daemonServerId}\u0000${tokenHash}`,
          now,
          { serverIds: [daemonServerId], userIdsKnown: false, teamIdsKnown: true },
          loadDaemonCredential,
          {
            dbEpochScopeKeys: [MACHINE_ADMISSION_DB_GLOBAL_SCOPE, `server:${daemonServerId}`],
            toCache: (res) => (res.outcome === 'valid'
              ? {
                  value: { userId: res.auth.userId, nodeRole: res.auth.nodeRole },
                  expiresAt: now + DAEMON_AUTH_CACHE_TTL_MS,
                  tags: { serverIds: [daemonServerId], userIds: [res.auth.userId], userIdsKnown: true, teamIdsKnown: true },
                }
              : null),
            fromCache: (cached) => ({ outcome: 'valid', auth: cached }),
          },
        );
    const lookup = lookupRes.result;
    if (lookup.outcome === 'revoked') return { auth: null };
    if (lookup.outcome === 'owner_disabled') return { auth: null, denied: lookup.denied };
    if (lookup.outcome === 'valid') {
      enforceDaemonTokenRoute(c.req, daemonServerId, lookup.auth.nodeRole);
      const auth: AuthContext = {
        userId: lookup.auth.userId,
        role: 'owner' as Role,
        credentialKind: 'daemon',
        nodeRole: lookup.auth.nodeRole,
        serverId: daemonServerId,
      };
      recordAuthEpochSnapshot(auth, captureMachineAdmissionEpoch(c.env.DB, {
        sourceServerId: daemonServerId,
        targetServerId: '',
        userId: lookup.auth.userId,
      }));
      recordAuthDbEpoch(auth, lookupRes.dbEpoch);
      return { auth };
    }
  }

  // Try API key lookup (deck_ prefix)
  if (token.startsWith('deck_')) {
    const keyHash = sha256Hex(token);
    const now = Date.now();
    const row = await c.env.DB.queryOne<{
      id: string; user_id: string; scope?: string | null; user_status: string | null; password_must_change?: boolean | null; sessions_valid_after?: string | number | null;
    }>(
      `SELECT id, user_id, scope,
              (SELECT u.status FROM users u WHERE u.id = api_keys.user_id) AS user_status,
              (SELECT u.password_must_change FROM users u WHERE u.id = api_keys.user_id) AS password_must_change,
              (SELECT u.sessions_valid_after FROM users u WHERE u.id = api_keys.user_id) AS sessions_valid_after
         FROM api_keys
        WHERE key_hash = $1
          AND revoked_at IS NULL
          AND (grace_expires_at IS NULL OR grace_expires_at > $2)`,
      [keyHash, now],
    );
    if (!row) return { auth: null };
    if (!isUserStatusActive(row.user_status)) return { auth: null, denied: userStatusDenialCode(row.user_status ?? USER_STATUS.DISABLED) };
    const auth: AuthContext = {
      userId: row.user_id,
      role: 'member',
      credentialKind: 'api_key',
      apiKeyScope: normalizeApiKeyScope(row.scope),
      keyId: row.id,
      sva: Number(row.sessions_valid_after ?? 0) || 0,
    }; // API keys default to member
    if (row.password_must_change) {
      if (!isAllowedPasswordMustChangeRoute(c.req.method, c.req.path)) {
        return { auth: null, denied: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED, passwordMustChangeAuth: auth };
      }
    }
    return { auth };
  }

  // Try JWT (access token) — verify HMAC-SHA256 signature
  // Reject special-purpose tokens (e.g. ws-ticket) from being used as session auth
  if (!c.env.JWT_SIGNING_KEY) return { auth: null };
  const payload = verifyJwt(token, c.env.JWT_SIGNING_KEY);
  if (!payload) return { auth: null };
  if (isAccountSessionJwt(payload)) {
    return resolveLoginTokenUser(c.env.DB, payload, c.req.path, c.req.method);
  }
  if (isCompanionAccountSessionJwt(payload)) {
    return resolveCompanionTokenUser(c.env.DB, payload);
  }
  if (isEphemeralBindJwt(payload)) {
    return resolveEphemeralBindTokenUser(c.env.DB, payload, c.req.path, c.req.method);
  }
  return { auth: null }; // special-purpose tokens (tickets, machine authority, capability blobs) are not logins
}

export function getCookieFromHeader(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(/;\s*/);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq) !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * A browser tab can retain account A in memory after another tab replaces the
 * origin-wide auth cookie with account B. Updated clients attach the account
 * they believe they are using; reject a mismatch before any route side effect.
 * The header remains optional here for non-browser/legacy API clients. Routes
 * that mint durable credentials may additionally require it.
 */
export function hasChangedClientIdentity(
  c: Pick<Context, 'req'>,
  authenticatedUserId: string,
): boolean {
  const expectedUserId = c.req.header(EXPECTED_USER_ID_HEADER)?.trim();
  return Boolean(expectedUserId && expectedUserId !== authenticatedUserId);
}

// ── Permission matrix ─────────────────────────────────────────────────────────

type Operation = 'read' | 'write' | 'admin' | 'owner';

const ROLE_PERMISSIONS: Record<Role, Set<Operation>> = {
  owner: new Set(['read', 'write', 'admin', 'owner']),
  admin: new Set(['read', 'write', 'admin']),
  member: new Set(['read', 'write']),
  unauthenticated: new Set(),
};

function canPerform(role: Role, op: Operation): boolean {
  return ROLE_PERMISSIONS[role].has(op);
}

// ── Middleware factories ───────────────────────────────────────────────────────

/**
 * Require authenticated request (any role).
 * Sets c.var.userId and c.var.role.
 */
export const DAEMON_CREDENTIAL_REFUSAL = 'daemon_credential_not_accepted';
export const COMPANION_CREDENTIAL_REFUSAL = 'companion_credential_not_accepted';
export const CREDENTIAL_KIND_REFUSAL = 'credential_kind_not_accepted';
export const DOC_COLLABORATOR_SCOPE_REFUSAL = 'doc_collaborator_scope_restricted';
export const BIND_ONLY_KEY_SCOPE_REFUSAL = 'bind_only_key_scope';

export interface RequireAuthOptions {
  /**
   * Refuse a daemon server-token (X-Server-Id + Bearer). That credential resolves to the OWNER's account with role `owner`, and it
   * sits in a file the owner's agents can read (a participant-driven turn included), so account administration and credential
   * minting must not accept it: only a login, an API key or a CLI key reaches those routes.
   */
  refuseDaemonCredential?: boolean;
  /**
   * Refuse a short-lived companion-account JWT (`companion_account_session`). Companion sessions
   * may operate on workbench resources as target user B, never mint/manage credentials or chain companions.
   */
  refuseCompanionCredential?: boolean;
  /**
   * Explicitly restrict allowed credential categories when specified.
   */
  allowedCredentialKinds?: readonly AuthCredentialKind[];
  /**
   * Allow a restricted `doc_collaborator` session (minted by Magic Invite or Keyless Auth Relay)
   * to access this route. Defaults to false so document-only sessions are default-denied on all
   * ordinary server/session/team/account endpoints.
   */
  allowDocCollaborator?: boolean;
  /**
   * Allow a restricted `bind_only` API key (`api_keys.scope = 'bind_only'`) to access this route.
   * Defaults to false so bind-only keys can reach only device-binding / local node setup endpoints.
   */
  allowBindOnlyKey?: boolean;
  /**
   * Allow a user with `password_must_change = true` to access this route even when not on the global auth allowlist.
   */
  allowPasswordMustChange?: boolean;
  /**
   * Opt out of default `X-IMCodes-Expected-User-Id` enforcement only for explicit multi-account routes.
   */
  allowChangedClientIdentity?: boolean;
}

async function resolveMiddlewareAuth(
  c: Context<{ Bindings: Env }>,
  options: RequireAuthOptions,
): Promise<{ ok: true; auth: AuthContext } | { ok: false; response: Response }> {
  const resolution = await resolveAuthOutcome(c, {
    allowChangedClientIdentity: options.allowChangedClientIdentity,
    allowBindOnlyKey: options.allowBindOnlyKey,
  });
  const auth = resolution.auth ?? (options.allowPasswordMustChange ? (resolution.passwordMustChangeAuth ?? null) : null);
  if (!auth) return { ok: false, response: authFailureResponse(c, resolution) };
  if (!options.allowBindOnlyKey && auth.credentialKind === 'api_key' && auth.apiKeyScope === API_KEY_SCOPE_BIND_ONLY) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: BIND_ONLY_KEY_SCOPE_REFUSAL }, 403) };
  }
  if (options.refuseDaemonCredential && (auth.serverId || auth.credentialKind === 'daemon')) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: DAEMON_CREDENTIAL_REFUSAL }, 403) };
  }
  if (options.refuseCompanionCredential && (auth.companionParentUserId || auth.credentialKind === 'companion')) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: COMPANION_CREDENTIAL_REFUSAL }, 403) };
  }
  if (auth.scope === 'doc_collaborator' && !options.allowDocCollaborator) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: DOC_COLLABORATOR_SCOPE_REFUSAL }, 403) };
  }
  if (options.allowedCredentialKinds && (!auth.credentialKind || !options.allowedCredentialKinds.includes(auth.credentialKind))) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: CREDENTIAL_KIND_REFUSAL }, 403) };
  }
  // Global default-deny: a controlled-node credential may ONLY reach the WS
  // presence/heartbeat + MACHINE_EXEC_RESULT surface, never a normal REST API (10.2).
  if (auth.nodeRole === NODE_ROLE.CONTROLLED) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: NODE_ROLE_REFUSAL.CONTROLLED_NODE }, 403) };
  }
  return { ok: true, auth };
}

function applyAuthContextVars(c: Context<{ Bindings: Env }>, auth: AuthContext): void {
  c.set('userId' as never, auth.userId);
  c.set('role' as never, auth.role);
  if (auth.credentialKind) c.set('authCredentialKind' as never, auth.credentialKind);
  if (auth.issuedAt !== undefined) c.set('authIssuedAt' as never, auth.issuedAt);
  if (auth.sva !== undefined) c.set('authSessionsValidAfter' as never, auth.sva);
  if (auth.scope) c.set('authScope' as never, auth.scope);
  if (auth.apiKeyScope) c.set('apiKeyScope' as never, auth.apiKeyScope);
  if (auth.keyId) c.set('keyId' as never, auth.keyId);
  if (auth.nodeRole) c.set('nodeRole' as never, auth.nodeRole);
  if (auth.serverId) c.set('authServerId' as never, auth.serverId);
  if (auth.companionParentUserId) c.set('companionParentUserId' as never, auth.companionParentUserId);
  if (auth.companionSource) c.set('companionSource' as never, auth.companionSource);
  if (auth.companionSlotFamilyHash) c.set('companionSlotFamilyHash' as never, auth.companionSlotFamilyHash);
  if (auth.companionParentIssuedAt !== undefined) c.set('companionParentIssuedAt' as never, auth.companionParentIssuedAt);
}

export function requireAuth(options: RequireAuthOptions = {}) {
  return async (c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> => {
    const resolved = await resolveMiddlewareAuth(c, options);
    if (!resolved.ok) return resolved.response;
    applyAuthContextVars(c, resolved.auth);
    await next();
  };
}

/**
 * Require at minimum the given role.
 */
export function requireRole(minRole: Role, options: RequireAuthOptions = {}) {
  const minPerm: Operation = minRole === 'owner' ? 'owner'
    : minRole === 'admin' ? 'admin'
    : 'read';

  return async (c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> => {
    const resolved = await resolveMiddlewareAuth(c, options);
    if (!resolved.ok) return resolved.response;
    const { auth } = resolved;

    if (!canPerform(auth.role, minPerm)) {
      return c.json({ error: 'forbidden', required: minRole, actual: auth.role }, 403);
    }

    applyAuthContextVars(c, auth);
    await next();
  };
}

/**
 * Require write access (member or above).
 */
export const requireWrite = (options?: RequireAuthOptions) => requireRole('member', options);

/**
 * Require admin access.
 */
export const requireAdmin = (options?: RequireAuthOptions) => requireRole('admin', options);

/**
 * Require owner access.
 */
export const requireOwner = (options?: RequireAuthOptions) => requireRole('owner', options);

/**
 * Require team membership at a minimum role level.
 * Reads teamId from c.req.param('id') by default, or from the provided paramName.
 * Sets c.var.teamRole to the user's team role.
 */
export function requireTeamRole(
  minRole: 'owner' | 'admin' | 'member' = 'member',
  paramName = 'id',
  options: RequireAuthOptions = {},
) {
  return async (c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> => {
    const resolved = await resolveMiddlewareAuth(c, options);
    if (!resolved.ok) return resolved.response;
    const { auth } = resolved;

    const teamId = c.req.param(paramName);
    const row = await c.env.DB.queryOne<{ role: Role }>(
      'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, auth.userId],
    );

    if (!row) return c.json({ error: 'forbidden', reason: 'not_a_team_member' }, 403);

    // Check minimum role level
    const roleRank: Record<Role, number> = { owner: 3, admin: 2, member: 1, unauthenticated: 0 };
    if (roleRank[row.role] < roleRank[minRole]) {
      return c.json({ error: 'forbidden', required: minRole, actual: row.role }, 403);
    }

    c.set('userId' as never, auth.userId);
    c.set('role' as never, row.role);
    c.set('teamRole' as never, row.role);
    await next();
  };
}

export type ServerRole = 'owner' | 'admin' | 'member' | 'none';
export type ServerWebSocketAccess =
  | { kind: 'standard'; role: Exclude<ServerRole, 'none'> }
  | { kind: 'controlled'; role: 'owner' | 'participant' | 'viewer' };

/**
 * Resolve the user's role for a specific server.
 * Checks server ownership first, then team membership.
 */
async function resolveServerGroupMembershipRole(
  db: Database,
  serverId: string,
  userId: string,
): Promise<ServerRole> {
  if (isEffectiveTeamMembershipPluginActive()) {
    const { membershipByTeamId } = await resolveEffectiveTeamIds(db, userId);
    if (membershipByTeamId.size === 0) return 'none';
    const groupRows = await db.query<{ team_id: string }>(
      'SELECT team_id FROM machine_groups WHERE server_id = $1',
      [serverId],
    );
    let best: ServerRole = 'none';
    for (const row of groupRows) {
      const membership = membershipByTeamId.get(row.team_id);
      if (!membership) continue;
      if (membership.role === 'owner' || membership.role === 'admin') {
        return 'admin';
      }
      best = 'member';
    }
    return best;
  }

  // Through any group this machine is in. A machine can be in several, so the
  // strongest role across all of them decides -- being a plain member of one
  // group must not cancel out running another that holds the same machine.
  const member = await db.queryOne<{ role: string }>(
    `SELECT tm.role FROM machine_groups mg
       JOIN team_members tm ON tm.team_id = mg.team_id
      WHERE mg.server_id = $1 AND tm.user_id = $2
      ORDER BY CASE tm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END
      LIMIT 1`,
    [serverId, userId],
  );
  if (member) {
    if (member.role === 'owner' || member.role === 'admin') return 'admin';
    return 'member';
  }

  return 'none';
}

/**
 * Resolve a user's membership role on a server ('owner' | 'admin' | 'member' | 'none').
 * Checks server ownership first, then team membership.
 */
export async function resolveServerMembershipRole(
  db: Database,
  serverId: string,
  userId: string,
): Promise<ServerRole> {
  // The actor's and the owner's accounts are read in the same statement (security/user-status.ts): a disabled user holds no role on any
  // server, and a server whose owner is disabled has no members -- it acts as its owner, whose daemon is refused.
  const server = await db.queryOne<{ user_id: string; owner_status: string | null; actor_status: string | null }>(
    `SELECT user_id, (SELECT o.status FROM users o WHERE o.id = servers.user_id) AS owner_status,
            (SELECT a.status FROM users a WHERE a.id = $2) AS actor_status
       FROM servers WHERE id = $1`,
    [serverId, userId],
  );

  if (!server) return 'none';
  if (!isUserStatusActive(server.owner_status) || !isUserStatusActive(server.actor_status)) return 'none';

  // Direct owner
  if (server.user_id === userId) return 'owner';

  return resolveServerGroupMembershipRole(db, serverId, userId);
}

/**
 * Operational server authority. An active whole-server Participant is the
 * owner's delegated operator for that server; a main/sub-session grant is not.
 * Grant management must use resolveServerMembershipRole instead so delegated
 * operators can never re-share or escalate access.
 */
export async function resolveServerRole(
  db: Database,
  serverId: string,
  userId: string,
  now?: number,
): Promise<ServerRole> {
  const membership = await resolveServerMembershipRole(db, serverId, userId);
  if (membership !== 'none') return membership;
  const coverage = await resolveEffectiveShareCoverage(db, {
    userId,
    target: { kind: 'server', serverId },
    now: now ?? Date.now(),
  });
  return coverage?.effectiveRole === 'participant' ? 'owner' : 'none';
}

/**
 * WebSocket admission includes every active controlled-machine share grant,
 * including read-only Viewers, while keeping unrelated users out. Returning the target
 * kind lets WsBridge default-deny every non-remote-desktop browser frame even
 * while the controlled daemon is offline or reconnecting.
 */
export async function resolveServerWebSocketAccess(
  db: Database,
  serverId: string,
  userId: string,
  now = Date.now(),
): Promise<ServerWebSocketAccess | null> {
  const target = await db.queryOne<{
    node_role: string | null;
    user_id: string;
    owner_status: string | null;
    actor_status: string | null;
  }>(
    `SELECT node_role, user_id,
            (SELECT o.status FROM users o WHERE o.id = servers.user_id) AS owner_status,
            (SELECT a.status FROM users a WHERE a.id = $2) AS actor_status
       FROM servers
      WHERE id = $1 AND revoked_at IS NULL`,
    [serverId, userId],
  );
  if (!target) return null;

  if (target.node_role === NODE_ROLE.CONTROLLED) {
    const host = await resolveRemoteDesktopHostAccess(db, userId, serverId, now);
    if (!host) return null;
    return { kind: 'controlled', role: host.access_role };
  }
  // Shared operators must enter through a share ticket so their provenance is
  // retained and every relayed action is stamped. Never let the ordinary WS
  // endpoint erase that authority boundary by treating them as a member.
  if (!isUserStatusActive(target.owner_status) || !isUserStatusActive(target.actor_status)) return null;
  if (target.user_id === userId) return { kind: 'standard', role: 'owner' };
  const role = await resolveServerGroupMembershipRole(db, serverId, userId);
  return role === 'none' ? null : { kind: 'standard', role };
}

/**
 * Check if a server belongs to a team the user is a member of.
 * Used before server operations to enforce team-scoped access.
 */
export async function checkServerTeamAccess(
  c: Context<{ Bindings: Env }>,
  serverId: string,
  userId: string,
): Promise<boolean> {
  const role = await resolveServerRole(c.env.DB, serverId, userId);
  return role !== 'none';
}
