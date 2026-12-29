import { createHash } from 'node:crypto';
import { authFailureResponse, COMPANION_CREDENTIAL_REFUSAL, hasChangedClientIdentity, resolveAuthOutcome, resolveAuthOutcomeFresh } from '../security/authorization.js';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { Context } from 'hono';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import type { Env } from '../env.js';
import { createUser, getUserById, getUserByUsername, withTransaction } from '../db/queries.js';
import { randomHex, sha256Hex, signJwt, verifyJwt, hashPassword } from '../security/crypto.js';
import { alignedSessionIssuedAt, evaluateUserAccess } from '../security/user-status.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { COOKIE_SESSION } from '../../../shared/cookie-names.js';
import { AUTH_ERROR_CODES, type AuthErrorCode } from '../../../shared/auth-error-codes.js';
import { AUTH_IDENTITY_ERRORS } from '../../../shared/auth-identity.js';
import { EXPECTED_USER_ID_HEADER } from '../../../shared/http-header-names.js';
import { isAccountSessionJwt } from '../security/account-session-jwt.js';
import { isRequestAccountWebSessionRevoked } from '../services/remote-desktop-account-auth.js';
import { isRemoteControlActiveForUser } from '../security/remote-control-lock.js';
import {
  buildDesktopPasskeyCallbackRedirectUrl,
  decodeDesktopPasskeyExchangeToken,
  isValidDesktopPasskeyCodeChallenge,
  parseDesktopPasskeyCallbackUrl,
  type ParsedDesktopPasskeyCallback,
} from '../../../shared/passkey-desktop.js';
import {
  DESKTOP_PASSKEY_NONCE_KEY_ID,
  DOC_RELAY_TICKET_ID_PREFIX,
  issueAuthNonce,
  issueDesktopPasskeyNonce,
  logAuthAudit,
  scheduleAuthNonceCleanup,
} from './auth.js';
import { isSecureCookieRequest, upsertAccountSlotCookie } from './account-slots.js';
import { z } from 'zod';
import logger from '../util/logger.js';
import { resolveWebAuthnRpInfo } from '../security/webauthn-rp.js';

type HonoEnv = { Bindings: Env };

export const passkeyRoutes = new Hono<HonoEnv>();

// Cache-Control: no-store on all passkey endpoints
passkeyRoutes.use('/*', async (c, next) => {
  scheduleAuthNonceCleanup(c.env.DB);
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
});

// ── Helpers ───────────────────────────────────────────────────────────────

/**
 * Derive rpId and expectedOrigin from the actual request host.
 * WebAuthn rpId MUST match the domain the user is actually on — SERVER_URL is
 * irrelevant here (it's for webhooks/callbacks, not for WebAuthn).
 */
/**
 * Encode a user ID into a WebAuthn `user.id` byte buffer (1..64 bytes).
 * Preserves raw hex decoding for legacy 1..128-char even hex IDs, and falls
 * back to UTF-8 (or SHA-256 32-byte digest if >64 bytes) for prefixed/UUID IDs.
 */
export function encodeWebAuthnUserId(userId: string): Uint8Array<ArrayBuffer> {
  if (/^[0-9a-f]+$/i.test(userId) && userId.length > 0 && userId.length % 2 === 0 && userId.length <= 128) {
    return Uint8Array.from(Buffer.from(userId, 'hex'));
  }
  const utf8 = Buffer.from(userId, 'utf8');
  if (utf8.length >= 1 && utf8.length <= 64) {
    return Uint8Array.from(utf8);
  }
  return Uint8Array.from(createHash('sha256').update(userId, 'utf8').digest());
}

function getRpInfo(c: Context<HonoEnv>): { rpId: string; origin: string } {
  return resolveWebAuthnRpInfo(c);
}

async function resolveAuthedUser(
  c: Context<HonoEnv>,
  options?: { fresh?: boolean },
): Promise<{ ok: true; userId: string } | { ok: false; identityChanged: boolean; revoked?: boolean; denied?: AuthErrorCode; response: Response }> {
  // The ONE credential resolver (security/authorization.ts). It used to accept a login of a DISABLED user here (no status check at all).
  const resolution = options?.fresh
    ? await resolveAuthOutcomeFresh(c)
    : await resolveAuthOutcome(c);
  if (resolution.identityChanged) {
    return { ok: false, identityChanged: true, response: authFailureResponse(c, resolution) };
  }
  if (resolution.denied) {
    return { ok: false, identityChanged: false, denied: resolution.denied, response: authFailureResponse(c, resolution) };
  }
  if (resolution.auth?.credentialKind === 'companion' || resolution.auth?.companionParentUserId) {
    return { ok: false, identityChanged: false, response: c.json({ error: 'forbidden', reason: COMPANION_CREDENTIAL_REFUSAL }, 403) };
  }
  const userId = resolution.auth && !resolution.auth.serverId ? resolution.auth.userId : null;
  if (!userId) {
    return { ok: false, identityChanged: false, response: c.json({ error: 'unauthorized' }, 401) };
  }
  if (await isRequestAccountWebSessionRevoked(c, userId, undefined, resolution.auth ?? undefined)) {
    return { ok: false, identityChanged: false, revoked: true, response: c.json({ error: 'unauthorized' }, 401) };
  }
  return { ok: true, userId };
}

function setSessionCookies<E extends { Bindings: Env }>(
  c: Context<E>,
  userId: string,
  accessToken: string,
  refreshToken: string,
): void {
  const isSecure = isSecureCookieRequest(c);
  setCookie(c, COOKIE_SESSION, accessToken, { httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 4 * 3600 });
  setCookie(c, 'rcc_refresh', refreshToken, { httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400 });
  setCookie(c, 'rcc_csrf', randomHex(32), { httpOnly: false, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 30 * 86400 });
  upsertAccountSlotCookie(c, userId, refreshToken, isSecure);
}

/**
 * Validate and canonicalize mobile native callback URLs strictly to `imcodes://<host>...`.
 * Desktop loopback callbacks are explicitly NOT accepted here so endpoints like
 * `/password/setup` remain mobile-only.
 */
export function validateNativeCallbackUrl(raw: string | undefined): string | null {
  if (!raw || !raw.startsWith('imcodes://')) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'imcodes:' || !parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  return parsed.toString();
}

type ValidatedPasskeyCallback =
  | { kind: 'mobile'; href: string }
  | { kind: 'desktop'; href: string; desktop: ParsedDesktopPasskeyCallback };

/**
 * Validate login/register passkey callback URLs supporting BOTH mobile `imcodes://`
 * and strict desktop loopback `http://127.0.0.1:<1025..65535>/auth/callback`.
 */
export function validatePasskeyCallbackUrl(raw: string | undefined): ValidatedPasskeyCallback | null {
  const mobile = validateNativeCallbackUrl(raw);
  if (mobile) return { kind: 'mobile', href: mobile };
  const desktop = parseDesktopPasskeyCallbackUrl(raw);
  if (desktop) return { kind: 'desktop', href: desktop.href, desktop };
  return null;
}

function parseDesktopCodeChallenge(c: Context<HonoEnv>): string | null {
  const method = c.req.query('code_challenge_method');
  const challenge = c.req.query('code_challenge');
  if (method !== 'S256' || !isValidDesktopPasskeyCodeChallenge(challenge)) return null;
  return challenge;
}

function computePkceS256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

export async function issueBrowserSessionForUser<E extends { Bindings: Env }>(
  c: Context<E>,
  userId: string,
): Promise<{ ok: true } | { ok: false; status: 403; error: string }> {
  const refreshToken = randomHex(32);
  const refreshHash = sha256Hex(refreshToken);
  const sessionTx = await withTransaction(c.env.DB, async (tx) => {
    const lockedUser = await tx.queryOne<{ status: string; sessions_valid_after: string | number }>(
      'SELECT status, sessions_valid_after FROM users WHERE id = $1 FOR UPDATE',
      [userId],
    );
    const decision = evaluateUserAccess(
      lockedUser ? { status: lockedUser.status, sessionsValidAfter: Number(lockedUser.sessions_valid_after ?? 0) || 0 } : null,
    );
    if (!decision.ok) return { ok: false as const, code: decision.code };
    const txNow = Date.now();
    await tx.execute(
      'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [randomHex(16), userId, refreshHash, randomHex(16), txNow + 30 * 24 * 3600 * 1000, txNow],
    );
    const token = signJwt(
      { sub: userId, iat: alignedSessionIssuedAt(Number(lockedUser!.sessions_valid_after ?? 0) || 0, txNow) },
      c.env.JWT_SIGNING_KEY,
      4 * 3600,
    );
    return { ok: true as const, token };
  });
  if (!sessionTx.ok) return { ok: false, status: 403, error: sessionTx.code };
  setSessionCookies(c, userId, sessionTx.token, refreshToken);
  return { ok: true };
}

async function issueDesktopPasskeyRedirect(
  c: Context<HonoEnv>,
  userId: string,
  callback: ParsedDesktopPasskeyCallback,
  codeChallenge: string,
): Promise<Response> {
  const nonce = await issueDesktopPasskeyNonce(c.env.DB, userId, codeChallenge);
  return c.redirect(buildDesktopPasskeyCallbackRedirectUrl(callback, { nonce, userId }), 302);
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeRefreshAttrUrl(value: string): string {
  return value
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

function setNativePageSecurityHeaders(c: Context<HonoEnv>, nonce: string, allowedFormOrigin?: string): void {
  const formAction = allowedFormOrigin ? `'self' ${allowedFormOrigin}` : `'self'`;
  c.header(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
  );
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
}

/**
 * Return an HTML page that redirects to a custom URL scheme.
 * ASWebAuthenticationSession reliably detects page-level navigations
 * but may not follow HTTP 302 redirects to non-HTTP schemes.
 */
function nativeRedirectPage(c: Context<HonoEnv>, url: string): Response {
  const validated = validateNativeCallbackUrl(url);
  if (!validated) return c.text('Invalid callback URL', 400);
  const nonce = randomHex(16);
  setNativePageSecurityHeaders(c, nonce);
  const html = `<!DOCTYPE html><html><head>
<meta http-equiv="refresh" content="0;url=${escapeRefreshAttrUrl(validated)}">
</head><body>
<script nonce="${nonce}">window.location.href=${safeInlineJson(validated)};</script>
</body></html>`;
  return c.html(html);
}

/**
 * Parse request body as JSON or form-encoded (for native form submissions).
 * Form submissions send a hidden field "json" containing the JSON payload.
 */
async function parseBody(c: Context<HonoEnv>): Promise<unknown> {
  const ct = c.req.header('content-type') ?? '';
  if (ct.includes('application/x-www-form-urlencoded')) {
    const formData = await c.req.parseBody();
    const raw = typeof formData.json === 'string' ? formData.json : null;
    if (raw) {
      try { return JSON.parse(raw); } catch { return null; }
    }
    return null;
  }
  return c.req.json().catch(() => null);
}

// ── DB-backed challenge store (multi-instance safe) ───────────────────────

interface PendingChallenge {
  challenge: string;
  userId: string | null;
  displayName: string;
}

interface StoredPasskeyCredential {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
}

const DOC_RELAY_TICKET_ID_LIKE = `${DOC_RELAY_TICKET_ID_PREFIX}%`;

async function saveChallenge(
  db: Env['DB'],
  id: string,
  challenge: string,
  userId: string | null,
  displayName: string,
): Promise<void> {
  const now = Date.now();
  await db.execute(
    'INSERT INTO passkey_challenges (id, challenge, user_id, display_name, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, challenge, userId, displayName, now + 5 * 60 * 1000, now],
  );
  // Clean up expired passkey challenges opportunistically without touching doc-relay-ticket rows (keyed by id prefix).
  await db.execute(
    'DELETE FROM passkey_challenges WHERE expires_at < $1 AND id NOT LIKE $2',
    [now, DOC_RELAY_TICKET_ID_LIKE],
  );
}

async function getChallenge(db: Env['DB'], id: string): Promise<PendingChallenge | null> {
  const row = await db.queryOne<{ challenge: string; user_id: string | null; display_name: string }>(
    'SELECT challenge, user_id, display_name FROM passkey_challenges WHERE id = $1 AND expires_at > $2 AND id NOT LIKE $3',
    [id, Date.now(), DOC_RELAY_TICKET_ID_LIKE],
  );
  if (!row) return null;
  return { challenge: row.challenge, userId: row.user_id, displayName: row.display_name };
}

async function consumeChallenge(db: Env['DB'], id: string): Promise<PendingChallenge | null> {
  const row = await db.queryOne<{ challenge: string; user_id: string | null; display_name: string }>(
    'DELETE FROM passkey_challenges WHERE id = $1 AND expires_at > $2 AND id NOT LIKE $3 RETURNING challenge, user_id, display_name',
    [id, Date.now(), DOC_RELAY_TICKET_ID_LIKE],
  );
  if (!row) return null;
  return { challenge: row.challenge, userId: row.user_id, displayName: row.display_name };
}

async function listUserCredentialIds(db: Env['DB'], userId: string): Promise<Array<{ id: string; type: 'public-key' }>> {
  const rows = await db.query<{ id: string }>(
    'SELECT id FROM passkey_credentials WHERE user_id = $1', [userId],
  );
  return rows.map((r) => ({ id: r.id, type: 'public-key' as const }));
}

async function getStoredPasskeyCredential(db: Env['DB'], credentialId: string): Promise<StoredPasskeyCredential | null> {
  return db.queryOne<StoredPasskeyCredential>(
    'SELECT id, user_id, public_key, counter, transports FROM passkey_credentials WHERE id = $1',
    [credentialId],
  );
}

function toWebAuthnCredential(storedCred: StoredPasskeyCredential) {
  return {
    id: storedCred.id,
    publicKey: Uint8Array.from(Buffer.from(storedCred.public_key, 'base64')),
    counter: storedCred.counter,
    transports: storedCred.transports ? JSON.parse(storedCred.transports) : undefined,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23505';
}

async function issueNativeAuthRedirect(
  c: Context<HonoEnv>,
  userId: string,
  callbackUrl: string,
  options: {
    keyLabel: string;
    includeLegacyParams?: boolean;
    extraParams?: Record<string, string>;
  },
): Promise<Response> {
  const keyId = randomHex(16);
  const rawKey = `deck_${randomHex(32)}`;
  const keyHash = sha256Hex(rawKey);
  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)',
    [keyId, userId, keyHash, options.keyLabel, now],
  );

  const nonce = await issueAuthNonce(c.env.DB, { apiKey: rawKey, userId, keyId });
  const cbUrl = new URL(callbackUrl);
  cbUrl.searchParams.set('nonce', nonce);
  if (options.includeLegacyParams !== false) {
    cbUrl.searchParams.set('key', rawKey);
    cbUrl.searchParams.set('userId', userId);
    cbUrl.searchParams.set('keyId', keyId);
  }
  for (const [key, value] of Object.entries(options.extraParams ?? {})) {
    cbUrl.searchParams.set(key, value);
  }
  return nativeRedirectPage(c, cbUrl.toString());
}

// ── POST /api/auth/passkey/register/begin ─────────────────────────────────
const registerBeginSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  newAccount: z.boolean().optional(),
});

passkeyRoutes.post('/register/begin', async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const parsed = registerBeginSchema.safeParse(body);
  // Desktop loopback sign-up runs in the user's system browser, which may already hold
  // an unrelated signed-in web session. `newAccount: true` ensures we create a fresh user
  // instead of silently adding a credential to whatever account happens to be signed in there.
  const forceNewAccount = parsed.data?.newAccount === true;
  const expectedUserId = c.req.header(EXPECTED_USER_ID_HEADER)?.trim();
  const hasExplicitBearer = Boolean(c.req.header('Authorization')?.trim());
  let existingUserId: string | null = null;
  if (!forceNewAccount) {
    const authed = await resolveAuthedUser(c, { fresh: true });
    if (!authed.ok) {
      if (authed.identityChanged || authed.denied || authed.revoked || expectedUserId || hasExplicitBearer) {
        return authed.response;
      }
    } else {
      existingUserId = authed.userId;
    }
  }

  // Check if registration is enabled (skip for existing users adding a new passkey)
  if (!existingUserId) {
    const { getSetting } = await import('../db/queries.js');
    const regEnabled = await getSetting(c.env.DB, 'registration_enabled');
    if (regEnabled === 'false') {
      return c.json({ error: AUTH_ERROR_CODES.REGISTRATION_DISABLED }, 403);
    }
  }
  let displayName = parsed.data?.displayName;
  let existingUser = null as Awaited<ReturnType<typeof getUserById>> | null;

  if (existingUserId) {
    existingUser = await getUserById(c.env.DB, existingUserId);
    if (!existingUser) return c.json({ error: 'user_not_found' }, 404);
    if (existingUser.status !== 'active') {
      return c.json({ error: existingUser.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
    }
  }

  // For existing users adding a new passkey, look up their display_name from DB
  if (!displayName && existingUser) {
    displayName = existingUser.display_name || undefined;
  }
  displayName = displayName || 'IM.codes User';

  const { rpId } = getRpInfo(c);

  // Exclude already-registered credentials for this user
  const excludeCredentials = existingUserId
    ? await listUserCredentialIds(c.env.DB, existingUserId)
    : [];

  const userIdBytes = existingUserId
    ? encodeWebAuthnUserId(existingUserId)
    : Buffer.from(randomHex(16), 'hex');

  const options = await generateRegistrationOptions({
    rpName: 'IM.codes',
    rpID: rpId,
    userID: userIdBytes,
    userName: displayName,
    userDisplayName: displayName,
    attestationType: 'none',
    excludeCredentials,
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
  });

  const challengeId = randomHex(16);
  await saveChallenge(c.env.DB, challengeId, options.challenge, existingUserId, displayName);

  return c.json({ ...options, challengeId });
});

// ── POST /api/auth/passkey/verify/begin ───────────────────────────────────
passkeyRoutes.post('/verify/begin', async (c) => {
  const authed = await resolveAuthedUser(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;
  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'user_not_found' }, 404);
  if (user.status !== 'active') {
    return c.json({ error: user.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
  }

  const allowCredentials = await listUserCredentialIds(c.env.DB, userId);
  if (allowCredentials.length === 0) return c.json({ error: 'no_passkeys' }, 400);

  const { rpId } = getRpInfo(c);
  const options = await generateAuthenticationOptions({
    rpID: rpId,
    userVerification: 'preferred',
    allowCredentials,
  });

  const challengeId = randomHex(16);
  await saveChallenge(c.env.DB, challengeId, options.challenge, userId, '');
  return c.json({ ...options, challengeId });
});

// ── POST /api/auth/passkey/register/complete ──────────────────────────────
const registerCompleteSchema = z.object({
  challengeId: z.string(),
  response: z.any(),
  deviceName: z.string().max(100).optional(),
});

passkeyRoutes.post('/register/complete', async (c) => {
  const rawNativeCallback = c.req.query('native_callback');
  const validatedCallback = validatePasskeyCallbackUrl(rawNativeCallback);
  if (rawNativeCallback !== undefined && !validatedCallback) {
    return c.json({ error: 'invalid_callback' }, 400);
  }
  const desktopCallback = validatedCallback?.kind === 'desktop' ? validatedCallback.desktop : null;
  const codeChallenge = desktopCallback ? parseDesktopCodeChallenge(c) : null;
  if (desktopCallback && !codeChallenge) {
    return c.json({ error: 'invalid_code_challenge' }, 400);
  }
  const failRegister = (status: 400 | 401 | 403 | 404 | 409, error: string): Response => {
    if (desktopCallback) {
      return c.redirect(buildDesktopPasskeyCallbackRedirectUrl(desktopCallback, { error }), 302);
    }
    return c.json({ error }, status);
  };

  const body = await parseBody(c);
  const parsed = registerCompleteSchema.safeParse(body);
  if (!parsed.success) return failRegister(400, 'invalid_body');

  const { challengeId, response, deviceName } = parsed.data;
  const pending = await consumeChallenge(c.env.DB, challengeId);
  if (!pending) return failRegister(400, 'challenge_expired');

  const { rpId, origin } = getRpInfo(c);
  logger.info({ rpId, origin }, '[passkey] register/complete verification');

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
    });
  } catch (err) {
    logger.warn({ err, rpId, origin }, '[passkey] registration verification failed');
    return failRegister(400, 'verification_failed');
  }

  if (!verification.verified || !verification.registrationInfo) {
    return failRegister(400, 'verification_failed');
  }

  const { id: credentialID, publicKey: credentialPublicKey, counter } = verification.registrationInfo.credential;

  const existing = await c.env.DB.queryOne<{ id: string }>(
    'SELECT id FROM passkey_credentials WHERE id = $1', [credentialID],
  );
  if (existing) return failRegister(409, 'credential_already_registered');

  let userId = pending.userId;
  let isPending = false;
  if (!userId) {
    userId = randomHex(16);
    await createUser(c.env.DB, userId);
    // Save the display name from registration to the user record
    if (pending.displayName && pending.displayName !== 'IM.codes User') {
      await c.env.DB.execute('UPDATE users SET display_name = $1 WHERE id = $2', [pending.displayName, userId]);
    }
    // Check if new registrations require admin approval
    const { getSetting, updateUserStatus } = await import('../db/queries.js');
    const requireApproval = await getSetting(c.env.DB, 'require_approval');
    if (requireApproval === 'true') {
      isPending = true;
      await updateUserStatus(c.env.DB, userId, 'pending');
    }
  } else {
    const user = await getUserById(c.env.DB, userId);
    if (!user) return failRegister(404, 'user_not_found');
    if (user.status !== 'active') {
      return failRegister(403, user.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED);
    }
    if (hasChangedClientIdentity(c, userId)) {
      return failRegister(409, AUTH_IDENTITY_ERRORS.CHANGED);
    }
    const sessionCookie = getCookie(c, COOKIE_SESSION);
    if (sessionCookie && c.env.JWT_SIGNING_KEY) {
      const cookiePayload = verifyJwt(sessionCookie, c.env.JWT_SIGNING_KEY);
      if (isAccountSessionJwt(cookiePayload) && typeof cookiePayload.sub === 'string' && cookiePayload.sub !== userId) {
        return failRegister(409, AUTH_IDENTITY_ERRORS.CHANGED);
      }
    }
    const currentOutcome = await resolveAuthOutcomeFresh(c);
    if (currentOutcome.identityChanged) {
      return failRegister(409, AUTH_IDENTITY_ERRORS.CHANGED);
    }
    if (currentOutcome.denied) {
      return failRegister(403, currentOutcome.denied);
    }
    if (currentOutcome.auth?.credentialKind === 'companion' || currentOutcome.auth?.companionParentUserId) {
      return failRegister(403, COMPANION_CREDENTIAL_REFUSAL);
    }
    const currentUserId = currentOutcome.auth && !currentOutcome.auth.serverId ? currentOutcome.auth.userId : null;
    if (!currentUserId) {
      return failRegister(401, 'unauthorized');
    }
    if (currentUserId !== userId) {
      return failRegister(409, AUTH_IDENTITY_ERRORS.CHANGED);
    }
    if (await isRequestAccountWebSessionRevoked(c, currentUserId, undefined, currentOutcome.auth ?? undefined)) {
      return failRegister(401, 'unauthorized');
    }
  }

  const now = Date.now();
  await c.env.DB.execute(
    'INSERT INTO passkey_credentials (id, user_id, public_key, counter, device_name, transports, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [credentialID, userId, Buffer.from(credentialPublicKey).toString('base64'), counter, deviceName ?? null, null, now],
  );

  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  await logAuthAudit(c, {
    userId,
    action: 'auth.passkey.register',
    ip,
    details: { credentialId: credentialID },
  }, c.env.DB);

  // Do not mint API keys or session cookies for pending accounts awaiting admin approval
  if (isPending) {
    if (desktopCallback) {
      return c.redirect(buildDesktopPasskeyCallbackRedirectUrl(desktopCallback, { error: AUTH_ERROR_CODES.ACCOUNT_PENDING }), 302);
    }
    return c.json({ ok: true, pending: true });
  }

  // Native callback: issue nonce + redirect (desktop loopback uses PKCE-bound cookie-exchange nonce without minting an API key)
  if (desktopCallback && codeChallenge) {
    return issueDesktopPasskeyRedirect(c, userId, desktopCallback, codeChallenge);
  }
  if (validatedCallback?.kind === 'mobile') {
    return issueNativeAuthRedirect(c, userId, validatedCallback.href, { keyLabel: 'mobile-app' });
  }

  // Adding a passkey to an existing authenticated account must not overwrite
  // browser cookies (or clobber another tab's active account).
  if (pending.userId) {
    return c.json({ ok: true, userId });
  }

  const sessionRes = await issueBrowserSessionForUser(c, userId);
  if (!sessionRes.ok) return c.json({ error: sessionRes.error }, sessionRes.status);

  return c.json({ ok: true, userId });
});

async function createPasskeyLoginChallenge(c: Context<HonoEnv>): Promise<Record<string, unknown> & { challengeId: string }> {
  const { rpId } = getRpInfo(c);

  const options = await generateAuthenticationOptions({
    rpID: rpId,
    userVerification: 'preferred',
  });

  const challengeId = randomHex(16);
  await saveChallenge(c.env.DB, challengeId, options.challenge, null, '');

  return { ...options, challengeId };
}

// ── POST /api/auth/passkey/login/begin ────────────────────────────────────
passkeyRoutes.post('/login/begin', async (c) => {
  return c.json(await createPasskeyLoginChallenge(c));
});

// ── POST /api/auth/passkey/login/complete ─────────────────────────────────
const loginCompleteSchema = z.object({
  challengeId: z.string(),
  response: z.any(),
});

passkeyRoutes.post('/login/complete', async (c) => {
  const rawNativeCallback = c.req.query('native_callback');
  const validatedCallback = validatePasskeyCallbackUrl(rawNativeCallback);
  if (rawNativeCallback !== undefined && !validatedCallback) {
    return c.json({ error: 'invalid_callback' }, 400);
  }
  const desktopCallback = validatedCallback?.kind === 'desktop' ? validatedCallback.desktop : null;
  const codeChallenge = desktopCallback ? parseDesktopCodeChallenge(c) : null;
  if (desktopCallback && !codeChallenge) {
    return c.json({ error: 'invalid_code_challenge' }, 400);
  }
  const failLogin = (status: 400 | 403 | 409, error: string): Response => {
    if (desktopCallback) {
      return c.redirect(buildDesktopPasskeyCallbackRedirectUrl(desktopCallback, { error }), 302);
    }
    return c.json({ error }, status);
  };

  const body = await parseBody(c);
  const parsed = loginCompleteSchema.safeParse(body);
  if (!parsed.success) return failLogin(400, 'invalid_body');

  const { challengeId, response } = parsed.data;
  const pending = await consumeChallenge(c.env.DB, challengeId);
  if (!pending) return failLogin(400, 'challenge_expired');

  const { rpId, origin } = getRpInfo(c);
  logger.info({ rpId, origin }, '[passkey] login/complete verification');

  const credentialId = response.id as string;
  const storedCred = await getStoredPasskeyCredential(c.env.DB, credentialId);

  if (!storedCred) return failLogin(403, 'wrong_passkey');

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      credential: toWebAuthnCredential(storedCred),
    });
  } catch (err) {
    logger.warn({ err, rpId, origin }, '[passkey] authentication verification failed');
    return failLogin(400, 'verification_failed');
  }

  if (!verification.verified) {
    return failLogin(400, 'verification_failed');
  }

  const user = await getUserById(c.env.DB, storedCred.user_id);
  if (!user) return failLogin(400, 'user_not_found');

  // Reject disabled/pending users
  if (user.status !== 'active') {
    return failLogin(403, user.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED);
  }
  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.canUseExternalAuth && !(await plugin.canUseExternalAuth(c.env.DB, user.id))) {
    return failLogin(403, AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH);
  }

  const now = Date.now();
  const counterUpdate = await c.env.DB.execute(
    'UPDATE passkey_credentials SET counter = $1, last_used_at = $2 WHERE id = $3 AND counter = $4',
    [verification.authenticationInfo.newCounter, now, storedCred.id, storedCred.counter],
  );
  if (counterUpdate.changes === 0) {
    return failLogin(409, 'verification_failed');
  }

  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  await logAuthAudit(c, {
    userId: user.id,
    action: 'auth.passkey.login',
    ip,
    details: { credentialId: storedCred.id },
  }, c.env.DB);

  const isNativeReq = c.req.query('native') === '1';

  if (isNativeReq || validatedCallback) {
    if (desktopCallback && codeChallenge) {
      return issueDesktopPasskeyRedirect(c, user.id, desktopCallback, codeChallenge);
    }
    // Native app: return a persistent API key instead of setting session cookies.
    // The client stores this key in biometric-protected storage.
    if (validatedCallback?.kind === 'mobile') {
      // If native_callback is provided, redirect via HTTP 302 so ASWebAuthenticationSession
      // detects the custom-scheme navigation (JS window.location.href is unreliable).
      return issueNativeAuthRedirect(c, user.id, validatedCallback.href, { keyLabel: 'mobile-app' });
    }

    const rawKey = `deck_${randomHex(32)}`;
    const keyHash = sha256Hex(rawKey);
    const keyId = randomHex(16);
    const now = Date.now();
    await c.env.DB.execute(
      'INSERT INTO api_keys (id, user_id, key_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)',
      [keyId, user.id, keyHash, 'mobile-app', now],
    );

    const nonce = await issueAuthNonce(c.env.DB, { apiKey: rawKey, userId: user.id, keyId });
    // Include legacy apiKey/keyId for backward compatibility with older iOS app versions
    // that don't support nonce exchange. New clients should prefer the nonce path.
    return c.json({ ok: true, userId: user.id, nonce, apiKey: rawKey, keyId });
  }

  const sessionRes = await issueBrowserSessionForUser(c, user.id);
  if (!sessionRes.ok) return c.json({ error: sessionRes.error }, sessionRes.status);

  return c.json({ ok: true });
});

// ── POST /api/auth/passkey/desktop/exchange ────────────────────────────────
const desktopExchangeSchema = z.object({
  nonce: z.string().min(1).max(512),
});

passkeyRoutes.post('/desktop/exchange', async (c) => {
  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  const body = await c.req.json().catch(() => null);
  const parsed = desktopExchangeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid_body' }, 400);
  }

  const decoded = decodeDesktopPasskeyExchangeToken(parsed.data.nonce);
  if (!decoded) {
    await logAuthAudit(c, {
      action: 'auth.passkey.desktop_exchange',
      ip,
      outcomeCode: 'desktop_exchange_failed',
      details: { reason: 'missing_or_invalid_verifier' },
    }, c.env.DB);
    return c.json({ error: 'invalid_or_expired_nonce' }, 401);
  }

  const expectedChallenge = computePkceS256Challenge(decoded.verifier);
  const now = Date.now();
  // Match BOTH nonce AND expectedChallenge atomically so a caller with a stolen nonce
  // and wrong verifier cannot consume the legitimate PC App instance's exchange opportunity.
  const nonceRow = await c.env.DB.queryOne<{ user_id: string }>(
    'DELETE FROM auth_nonces WHERE nonce = $1 AND expires_at > $2 AND key_id = $3 AND api_key = $4 RETURNING user_id',
    [decoded.nonce, now, DESKTOP_PASSKEY_NONCE_KEY_ID, expectedChallenge],
  );
  if (!nonceRow) {
    await logAuthAudit(c, {
      action: 'auth.passkey.desktop_exchange',
      ip,
      outcomeCode: 'desktop_exchange_failed',
      details: { reason: 'invalid_or_expired_nonce' },
    }, c.env.DB);
    return c.json({ error: 'invalid_or_expired_nonce' }, 401);
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.canUseExternalAuth && !(await plugin.canUseExternalAuth(c.env.DB, nonceRow.user_id))) {
    await logAuthAudit(c, {
      userId: nonceRow.user_id,
      action: 'auth.passkey.desktop_exchange',
      ip,
      outcomeCode: 'desktop_exchange_failed',
      details: { reason: 'enterprise_managed_auth' },
    }, c.env.DB);
    return c.json({ error: AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH }, 403);
  }

  const sessionRes = await issueBrowserSessionForUser(c, nonceRow.user_id);
  if (!sessionRes.ok) {
    await logAuthAudit(c, {
      userId: nonceRow.user_id,
      action: 'auth.passkey.desktop_exchange',
      ip,
      outcomeCode: 'desktop_exchange_failed',
      details: { reason: sessionRes.error },
    }, c.env.DB);
    return c.json({ error: sessionRes.error }, sessionRes.status);
  }

  await logAuthAudit(c, {
    userId: nonceRow.user_id,
    action: 'auth.passkey.desktop_exchange',
    ip,
    outcomeCode: 'success',
  }, c.env.DB);

  return c.json({ ok: true, userId: nonceRow.user_id });
});

// ── POST /api/auth/password/setup ─────────────────────────────────────────
const passwordSetupSchema = z.object({
  username: z.string().min(3).max(32),
  newPassword: z.string().min(8),
  challengeId: z.string().min(1).optional(),
  response: z.any().optional(),
});

passkeyRoutes.post('/password/setup', async (c) => {
  const authed = await resolveAuthedUser(c, { fresh: true });
  if (!authed.ok) return authed.response;
  const userId = authed.userId;

  const rawNativeCallback = c.req.query('native_callback');
  const nativeCallback = validateNativeCallbackUrl(rawNativeCallback);
  if (rawNativeCallback !== undefined && !nativeCallback) {
    return c.json({ error: 'invalid_callback' }, 400);
  }

  const body = await parseBody(c);
  const parsed = passwordSetupSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const { username, newPassword, challengeId, response } = parsed.data;

  // Validate password complexity
  const { validatePasswordComplexity } = await import('../../../shared/password-rules.js');
  const complexity = validatePasswordComplexity(newPassword);
  if (!complexity.valid) {
    return c.json({ error: complexity.errorKey }, 400);
  }

  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'user_not_found' }, 404);
  if (user.status !== 'active') {
    return c.json({ error: user.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
  }
  if (user.password_hash !== null && user.password_hash !== undefined) return c.json({ error: 'password_already_set' }, 400);
  if (await isRemoteControlActiveForUser(c.env.DB, userId)) {
    return c.json({ error: AUTH_ERROR_CODES.REMOTE_CONTROL_ACTIVE }, 409);
  }

  const normalizedUsername = username.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])?$/.test(normalizedUsername)) {
    return c.json({ error: AUTH_ERROR_CODES.INVALID_USERNAME_FORMAT }, 400);
  }

  const existingUser = await getUserByUsername(c.env.DB, normalizedUsername);
  if (existingUser && existingUser.id !== userId) {
    return c.json({ error: AUTH_ERROR_CODES.USERNAME_TAKEN }, 409);
  }

  const userPasskeyRows = await c.env.DB.query<{ id: string }>(
    'SELECT id FROM passkey_credentials WHERE user_id = $1',
    [userId],
  );
  const hasPasskey = Array.isArray(userPasskeyRows) && userPasskeyRows.length > 0;

  let verifiedCredId: string | null = null;
  let verifiedCredCounter: number | null = null;
  let verifiedNewCounter: number | null = null;

  if (hasPasskey) {
    if (!challengeId || !response || typeof response !== 'object') {
      return c.json({ error: 'passkey_verification_required' }, 400);
    }
    const pending = await getChallenge(c.env.DB, challengeId);
    if (!pending) return c.json({ error: 'challenge_expired' }, 400);
    if (pending.userId !== userId) return c.json({ error: 'challenge_user_mismatch' }, 403);

    const credentialId = (response as { id?: unknown }).id;
    if (typeof credentialId !== 'string' || !credentialId) {
      return c.json({ error: 'wrong_passkey' }, 403);
    }
    const storedCred = await getStoredPasskeyCredential(c.env.DB, credentialId);
    if (!storedCred) return c.json({ error: 'wrong_passkey' }, 403);
    if (storedCred.user_id !== userId) return c.json({ error: 'wrong_passkey' }, 403);

    const { rpId, origin } = getRpInfo(c);

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        credential: toWebAuthnCredential(storedCred),
      });
    } catch (err) {
      logger.warn({ err, rpId, origin }, '[passkey] password setup verification failed');
      return c.json({ error: 'verification_failed' }, 400);
    }

    if (!verification.verified) {
      return c.json({ error: 'verification_failed' }, 400);
    }
    verifiedCredId = storedCred.id;
    verifiedCredCounter = storedCred.counter;
    verifiedNewCounter = verification.authenticationInfo.newCounter;
  }

  const newHash = await hashPassword(newPassword);
  const now = Date.now();
  try {
    await c.env.DB.transaction(async (tx) => {
      const lockedUser = await tx.queryOne<{ password_hash: string | null }>(
        'SELECT password_hash FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!lockedUser) throw new Error('user_not_found');
      if (lockedUser.password_hash !== null && lockedUser.password_hash !== undefined) throw new Error('password_already_set');
      if (await isRemoteControlActiveForUser(tx, userId, { inTransaction: true })) {
        throw new Error(AUTH_ERROR_CODES.REMOTE_CONTROL_ACTIVE);
      }

      if (hasPasskey && challengeId && verifiedCredId && verifiedCredCounter !== null && verifiedNewCounter !== null) {
        const deleted = await tx.execute(
          'DELETE FROM passkey_challenges WHERE id = $1 AND expires_at > $2 AND user_id = $3 AND id NOT LIKE $4',
          [challengeId, Date.now(), userId, DOC_RELAY_TICKET_ID_LIKE],
        );
        if (deleted.changes === 0) throw new Error('challenge_expired');
        const counterUpdate = await tx.execute(
          'UPDATE passkey_credentials SET counter = $1, last_used_at = $2 WHERE id = $3 AND counter = $4',
          [verifiedNewCounter, now, verifiedCredId, verifiedCredCounter],
        );
        if (counterUpdate.changes === 0) throw new Error('verification_failed');
      } else {
        const txPasskeys = await tx.query<{ id: string }>(
          'SELECT id FROM passkey_credentials WHERE user_id = $1',
          [userId],
        );
        if (Array.isArray(txPasskeys) && txPasskeys.length > 0) {
          throw new Error('passkey_verification_required');
        }
      }

      await tx.execute(
        'UPDATE users SET username = $1, password_hash = $2, password_must_change = false WHERE id = $3',
        [normalizedUsername, newHash, userId],
      );
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'user_not_found') {
      return c.json({ error: 'user_not_found' }, 404);
    }
    if (err instanceof Error && err.message === 'password_already_set') {
      return c.json({ error: 'password_already_set' }, 400);
    }
    if (err instanceof Error && err.message === AUTH_ERROR_CODES.REMOTE_CONTROL_ACTIVE) {
      return c.json({ error: AUTH_ERROR_CODES.REMOTE_CONTROL_ACTIVE }, 409);
    }
    if (err instanceof Error && err.message === 'passkey_verification_required') {
      return c.json({ error: 'passkey_verification_required' }, 400);
    }
    if (err instanceof Error && err.message === 'challenge_expired') {
      return c.json({ error: 'challenge_expired' }, 400);
    }
    if (err instanceof Error && err.message === 'verification_failed') {
      return c.json({ error: 'verification_failed' }, 409);
    }
    if (isUniqueViolation(err)) {
      return c.json({ error: AUTH_ERROR_CODES.USERNAME_TAKEN }, 409);
    }
    throw err;
  }

  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  await logAuthAudit(c, {
    userId,
    action: hasPasskey ? 'auth.password_setup_with_passkey' : 'auth.password_setup_direct',
    ip,
    ...(verifiedCredId ? { details: { credentialId: verifiedCredId } } : {}),
  }, c.env.DB);

  if (nativeCallback) {
    return issueNativeAuthRedirect(c, userId, nativeCallback, {
      keyLabel: 'mobile-password-setup',
      includeLegacyParams: false,
      extraParams: {
        ok: '1',
        username: normalizedUsername,
      },
    });
  }

  return c.json({
    ok: true,
    user: {
      id: user.id,
      username: normalizedUsername,
      display_name: user.display_name,
      is_admin: user.is_admin,
      status: user.status,
      has_password: true,
      has_passkey: hasPasskey,
    },
  });
});

// ── GET /api/auth/passkey/credentials ─────────────────────────────────────
passkeyRoutes.get('/credentials', async (c) => {
  const authed = await resolveAuthedUser(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;
  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'user_not_found' }, 404);
  if (user.status !== 'active') {
    return c.json({ error: user.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
  }

  const rows = await c.env.DB.query<{ id: string; device_name: string | null; created_at: number; last_used_at: number | null }>(
    'SELECT id, device_name, created_at, last_used_at FROM passkey_credentials WHERE user_id = $1 ORDER BY created_at DESC',
    [userId],
  );

  return c.json({
    credentials: rows.map((r) => ({
      id: r.id,
      deviceName: r.device_name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    })),
  });
});

// ── GET /api/auth/passkey/native ───────────────────────────────────────────
// Lightweight self-contained HTML page for native iOS passkey auth.
// Replaces loading the full SPA bundle in ASWebAuthenticationSession.
passkeyRoutes.get('/native', async (c) => {
  const validatedCallback = validatePasskeyCallbackUrl(c.req.query('callback'));
  const action = c.req.query('action') === 'register' ? 'register' : 'login';

  if (!validatedCallback) {
    return c.text('Invalid callback URL', 400);
  }

  const desktopCallback = validatedCallback.kind === 'desktop' ? validatedCallback.desktop : null;
  const codeChallenge = desktopCallback ? parseDesktopCodeChallenge(c) : null;
  if (desktopCallback && !codeChallenge) {
    return c.text('Invalid code challenge', 400);
  }
  const isDesktop = desktopCallback !== null;
  const rawDisplayName = c.req.query('displayName')?.trim();
  const displayName = rawDisplayName
    ? rawDisplayName.slice(0, 100)
    : (isDesktop ? 'Desktop User' : 'Mobile User');
  const rawDeviceName = c.req.query('deviceName')?.trim();
  const deviceName = rawDeviceName ? rawDeviceName.slice(0, 100) : '';

  let initialOptions: (Record<string, unknown> & { challengeId: string }) | null = null;
  if (action === 'login') {
    try {
      initialOptions = await createPasskeyLoginChallenge(c);
    } catch (err) {
      logger.warn({ err }, '[passkey] native login pre-challenge failed');
    }
  }

  const nonce = randomHex(16);
  setNativePageSecurityHeaders(c, nonce, desktopCallback?.origin);

  const tapHintZh = isDesktop
    ? '请点击下方按钮以调起系统通行密钥弹窗'
    : '请轻触下方按钮以调起系统通行密钥弹窗';
  const tapBlockedGuideZh = isDesktop
    ? '若未弹出系统通行密钥窗口，请检查系统浏览器及系统的通行密钥 / Touch ID / Windows Hello 设置，或返回桌面应用使用密码或其他方式登录。'
    : '若未弹出 Face ID / 通行密钥窗口，请检查 iPhone「设置 → Apple ID → iCloud → 密码与钥匙串」及「设置 → 通用 → 自动填充与密码」是否已开启，或返回使用密码 / 其他方式登录。';
  const slowPromptZh = isDesktop
    ? '正在等待系统通行密钥响应…若长时间无弹窗，请检查系统浏览器或安全钥匙串权限，或返回桌面应用改用密码登录。'
    : '正在等待系统或 iCloud 钥匙串响应…若长时间无弹窗，请确认 iCloud「密码与钥匙串」和「自动填充与密码」已开启，或返回改用密码登录。';
  const tapHintEn = isDesktop
    ? 'Click below to open the system Passkey prompt'
    : 'Tap below to open the system Passkey prompt';
  const tapBlockedGuideEn = isDesktop
    ? 'If the system Passkey prompt did not appear, check your OS Passkey / Touch ID / Windows Hello or browser settings, or return to the desktop app and sign in with password/OAuth.'
    : 'If the Passkey prompt did not appear, check iPhone Settings → Apple ID → iCloud → Passwords & Keychain and Settings → General → AutoFill & Passwords, or go back and sign in with password/OAuth.';
  const slowPromptEn = isDesktop
    ? 'Still waiting for the system Passkey prompt… If nothing appears, check your browser/authenticator window or return and sign in with password.'
    : 'Still waiting for iOS / iCloud Keychain… If no prompt appears, check iCloud Passwords & Keychain and AutoFill settings, or return and sign in with password.';

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>IM.codes Auth</title>
<style nonce="${nonce}">
*{margin:0;padding:0;box-sizing:border-box}
body{background:#111;color:#e0e0e0;font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
.c{text-align:center;max-width:340px;width:100%}
.s{font-size:16px;margin-top:12px;color:#e0e0e0;font-weight:500}
.g{margin-top:10px;font-size:13px;line-height:1.5;color:#9ca3af;display:none}
.e{color:#f87171;margin-top:12px;font-size:14px;word-break:break-word}
.r{margin-top:18px;padding:12px 24px;width:100%;background:#2563eb;color:#fff;border:none;border-radius:10px;font-size:16px;font-weight:600;cursor:pointer;display:none}
.r:disabled{opacity:0.6;cursor:default}
.spinner{width:32px;height:32px;border:3px solid #333;border-top-color:#2563eb;border-radius:50%;animation:spin 0.8s linear infinite;margin:0 auto}
@keyframes spin{to{transform:rotate(360deg)}}
</style></head><body>
<div class="c">
<div class="spinner" id="sp"></div>
<div class="s" id="st">Authenticating\u2026</div>
<div class="g" id="gd"></div>
<div class="e" id="er"></div>
<button class="r" id="rt" type="button">Continue with Passkey</button>
</div>
<script nonce="${nonce}">
var CB=${safeInlineJson(validatedCallback.href)};
var ACTION=${safeInlineJson(action)};
var IS_DESKTOP=${safeInlineJson(isDesktop)};
var CODE_CHALLENGE=${safeInlineJson(codeChallenge ?? '')};
var DISPLAY_NAME=${safeInlineJson(displayName)};
var DEVICE_NAME=${safeInlineJson(deviceName)};
var INITIAL_OPTS=${safeInlineJson(initialOptions)};
var IS_ZH=/^zh/i.test(navigator.language||'');
var TXT=IS_ZH?{
auth:'正在调起通行密钥\\u2026',
verify:'正在验证\\u2026',
failed:'认证失败',
ctaLogin:'使用通行密钥登录',
ctaRegister:'创建通行密钥',
tapHint:${safeInlineJson(tapHintZh)},
tapBlockedTitle:'未能打开通行密钥弹窗',
tapBlockedGuide:${safeInlineJson(tapBlockedGuideZh)},
slowPrompt:${safeInlineJson(slowPromptZh)},
httpsRequired:'通行密钥需要受信任的 HTTPS 连接。请检查服务器地址是否使用有效 HTTPS 证书，或改用密码登录。',
unsupported:'当前浏览器或系统环境不支持通行密钥，请改用系统浏览器或密码登录。',
securityError:'通行密钥安全校验失败（域名与 RP ID 不匹配或 TLS 证书不受信任）。请确认通过正确的 HTTPS 域名访问，或改用密码登录。',
notSupportedError:'当前设备或浏览器无法完成此通行密钥操作（可能缺少安全锁屏/生物识别或浏览器受限），请改用密码登录。',
invalidStateError:'当前设备已存在该账号的通行密钥，或密钥状态无效。请尝试直接登录或改用密码登录。',
retry:'重试通行密钥'
}:{
auth:'Opening passkey\\u2026',
verify:'Verifying\\u2026',
failed:'Authentication failed',
ctaLogin:'Continue with Passkey',
ctaRegister:'Create Passkey',
tapHint:${safeInlineJson(tapHintEn)},
tapBlockedTitle:'Unable to open Passkey prompt',
tapBlockedGuide:${safeInlineJson(tapBlockedGuideEn)},
slowPrompt:${safeInlineJson(slowPromptEn)},
httpsRequired:'Passkeys require a trusted HTTPS connection. Please verify your server URL uses valid HTTPS or sign in with password.',
unsupported:'Passkeys are not supported in this browser or OS environment. Try the system browser or sign in with password.',
securityError:'Passkey security check failed (domain/RP ID mismatch or untrusted HTTPS origin). Please access via a valid HTTPS domain or sign in with password.',
notSupportedError:'This device or browser cannot complete the Passkey request (check screen lock/biometrics or use system browser), or sign in with password.',
invalidStateError:'A Passkey for this account already exists on this device or is invalid. Try signing in directly or with password.',
retry:'Retry Passkey'
};
function gc(n){var m=document.cookie.match(new RegExp('(?:^|;\\\\s*)'+n+'=([^;]+)'));return m?decodeURIComponent(m[1]):'';}
function $(i){return document.getElementById(i);}
function prepareOptions(raw){
if(!raw||!raw.challengeId)return null;
var pk=Object.assign({},raw);
var cid=pk.challengeId;
delete pk.challengeId;
if(ACTION==='register'){
pk.user=Object.assign({},pk.user,{id:base64ToBuffer(pk.user.id)});
pk.challenge=base64ToBuffer(pk.challenge);
if(pk.excludeCredentials)pk.excludeCredentials=pk.excludeCredentials.map(function(c){return Object.assign({},c,{id:base64ToBuffer(c.id)});});
}else{
pk.challenge=base64ToBuffer(pk.challenge);
if(pk.allowCredentials)pk.allowCredentials=pk.allowCredentials.map(function(c){return Object.assign({},c,{id:base64ToBuffer(c.id)});});
}
return {challengeId:cid,publicKey:pk,createdAt:Date.now()};
}
var prepared=prepareOptions(INITIAL_OPTS);
var prefetchInFlight=null;
var inFlight=false;
var slowPromptTimer=null;
function clearSlowPromptTimer(){
if(slowPromptTimer!==null&&typeof clearTimeout==='function'){clearTimeout(slowPromptTimer);slowPromptTimer=null;}
}
function checkWebAuthnEnvironment(){
if(typeof window!=='undefined'&&'isSecureContext' in window&&window.isSecureContext===false){
return TXT.httpsRequired;
}
var hasCredentials=typeof navigator!=='undefined'&&navigator.credentials&&typeof navigator.credentials.create==='function'&&typeof navigator.credentials.get==='function';
var hasPk=typeof window==='undefined'?hasCredentials:(typeof PublicKeyCredential!=='undefined'&&hasCredentials);
if(!hasPk){
return TXT.unsupported;
}
return null;
}
async function fetchBeginOptions(){
var csrf=gc('rcc_csrf');
var h={'Content-Type':'application/json'};
if(csrf&&!(IS_DESKTOP&&ACTION==='register'))h['X-CSRF-Token']=csrf;
var beginUrl=ACTION==='register'?'/api/auth/passkey/register/begin':'/api/auth/passkey/login/begin';
var r=await fetch(beginUrl,{method:'POST',headers:h,credentials:(IS_DESKTOP&&ACTION==='register')?'omit':'include',body:ACTION==='register'?JSON.stringify(IS_DESKTOP?{displayName:DISPLAY_NAME,newAccount:true}:{displayName:DISPLAY_NAME}):'{}'});
if(!r.ok){
var b=await r.json().catch(function(){return null;});
throw new Error((b&&b.error)?String(b.error):('Server error: '+r.status));
}
return prepareOptions(await r.json());
}
function prefetchNext(){
if(prepared||prefetchInFlight)return prefetchInFlight;
prefetchInFlight=fetchBeginOptions().then(function(p){prepared=p;return p;}).catch(function(){return null;}).finally(function(){
prefetchInFlight=null;
var btn=$('rt');
if(btn&&btn.disabled){btn.disabled=false;btn.textContent=btn.dataset.readyLabel||TXT.retry;}
});
return prefetchInFlight;
}
function showButton(label,status,guide){
$('sp').style.display='none';
$('st').textContent=status;
if(guide){$('gd').textContent=guide;$('gd').style.display='block';}else{$('gd').textContent='';$('gd').style.display='none';}
$('er').textContent='';
var btn=$('rt');
btn.dataset.readyLabel=label;
if(prefetchInFlight&&!prepared){
btn.disabled=true;
btn.textContent=TXT.auth;
}else{
btn.disabled=false;
btn.textContent=label;
}
btn.style.display='inline-block';
}
function err(m){$('sp').style.display='none';$('gd').style.display='none';$('er').textContent=m;var btn=$('rt');btn.disabled=false;btn.textContent=TXT.retry;btn.style.display='inline-block';$('st').textContent=TXT.failed;}
async function run(source){
if(inFlight)return;
inFlight=true;
var webAuthnStartedAt=0;
var current=null;
$('sp').style.display='block';$('er').textContent='';$('gd').textContent='';$('gd').style.display='none';$('rt').style.display='none';$('st').textContent=TXT.auth;
try{
var envErr=checkWebAuthnEnvironment();
if(envErr){err(envErr);return;}
if(prepared&&(Date.now()-prepared.createdAt)<240000){
current=prepared;
prepared=null;
}else{
prepared=null;
current=prefetchInFlight?(await prefetchInFlight):(await fetchBeginOptions());
}
if(!current)throw new Error('Failed to load passkey options');
webAuthnStartedAt=Date.now();
if(typeof setTimeout==='function'){
slowPromptTimer=setTimeout(function(){
if(inFlight&&$('gd')&&!$('gd').textContent){
$('gd').textContent=TXT.slowPrompt;
$('gd').style.display='block';
}
},7000);
}
var cred=ACTION==='register'
?await navigator.credentials.create({publicKey:current.publicKey})
:await navigator.credentials.get({publicKey:current.publicKey});
clearSlowPromptTimer();
if(!cred)throw new Error('NotAllowedError');
var cbEnc=encodeURIComponent(CB);
var completeUrl=(ACTION==='register'?'/api/auth/passkey/register/complete':'/api/auth/passkey/login/complete')+'?native=1&native_callback='+cbEnc+(CODE_CHALLENGE?('&code_challenge='+encodeURIComponent(CODE_CHALLENGE)+'&code_challenge_method=S256'):'');
var bodyObj={challengeId:current.challengeId,response:credToJSON(cred)};
if(ACTION==='register'&&DEVICE_NAME)bodyObj.deviceName=DEVICE_NAME;
var payload=JSON.stringify(bodyObj);
$('st').textContent=TXT.verify;
var f=document.createElement('form');f.method='POST';f.action=completeUrl;
var inp=document.createElement('input');inp.type='hidden';inp.name='json';inp.value=payload;
f.appendChild(inp);document.body.appendChild(f);f.submit();
}catch(e){
clearSlowPromptTimer();
var name=(e&&e.name)?String(e.name):'';
var m=(e&&e.message)?String(e.message):String(e);
var isNotAllowed=name==='NotAllowedError'||m.indexOf('NotAllowedError')!==-1||m.toLowerCase().indexOf('cancel')!==-1;
var isSecurity=name==='SecurityError'||m.indexOf('SecurityError')!==-1;
var isNotSupported=name==='NotSupportedError'||m.indexOf('NotSupportedError')!==-1;
var isInvalidState=name==='InvalidStateError'||m.indexOf('InvalidStateError')!==-1;
if(source==='auto'&&isNotAllowed){
if(current&&webAuthnStartedAt>0&&(Date.now()-webAuthnStartedAt)<500){
prepared=current;
}else if(current){
prefetchNext();
}
showButton(ACTION==='register'?TXT.ctaRegister:TXT.ctaLogin,TXT.tapHint,TXT.tapBlockedGuide);
}else if(isNotAllowed){
if(current)prefetchNext();
showButton(TXT.retry,TXT.tapBlockedTitle,TXT.tapBlockedGuide);
}else if(isSecurity){
if(current)prefetchNext();
err(TXT.securityError);
}else if(isNotSupported){
if(current)prefetchNext();
err(TXT.notSupportedError);
}else if(isInvalidState){
if(current)prefetchNext();
err(TXT.invalidStateError);
}else{
if(current)prefetchNext();
err(m);
}
}finally{
clearSlowPromptTimer();
inFlight=false;
}}
function base64ToBuffer(s){s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';var b=atob(s),a=new Uint8Array(b.length);for(var i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return a.buffer;}
function bufferToBase64(b){var a=new Uint8Array(b),s='';for(var i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}
function credToJSON(c){
if(ACTION==='register')return{id:c.id,rawId:bufferToBase64(c.rawId),type:c.type,response:{attestationObject:bufferToBase64(c.response.attestationObject),clientDataJSON:bufferToBase64(c.response.clientDataJSON)},clientExtensionResults:c.getClientExtensionResults()};
return{id:c.id,rawId:bufferToBase64(c.rawId),type:c.type,response:{authenticatorData:bufferToBase64(c.response.authenticatorData),clientDataJSON:bufferToBase64(c.response.clientDataJSON),signature:bufferToBase64(c.response.signature),userHandle:c.response.userHandle?bufferToBase64(c.response.userHandle):null},clientExtensionResults:c.getClientExtensionResults()};}
$('rt').addEventListener('click',function(){run('tap');});
run('auto');
</script></body></html>`;

  return c.html(html);
});

// ── DELETE /api/auth/passkey/credentials/:credId ──────────────────────────
passkeyRoutes.delete('/credentials/:credId', async (c) => {
  const authed = await resolveAuthedUser(c);
  if (!authed.ok) return authed.response;
  const userId = authed.userId;
  const user = await getUserById(c.env.DB, userId);
  if (!user) return c.json({ error: 'user_not_found' }, 404);
  if (user.status !== 'active') {
    return c.json({ error: user.status === 'pending' ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
  }

  const credId = c.req.param('credId');
  const result = await c.env.DB.execute(
    'DELETE FROM passkey_credentials WHERE id = $1 AND user_id = $2', [credId, userId],
  );

  if (result.changes === 0) return c.json({ error: 'not_found' }, 404);

  const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
  await logAuthAudit(c, {
    userId,
    action: 'auth.passkey.delete',
    ip,
    details: { credentialId: credId },
  }, c.env.DB);

  return c.json({ ok: true });
});
