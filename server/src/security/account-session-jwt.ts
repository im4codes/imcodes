/**
 * Which signed tokens are a user's LOGIN. Every token the server mints is signed with the same key and carries a `sub`, so "is this a
 * valid signature for a user" says nothing about what the token is for: the 24 h shared-session machine authority (sub = the share
 * participant), the capability blob token (sub = the owner), the ws tickets and the relay token all verify. Account auth therefore
 * accepts a token only when it IS a login token -- an allowlist, so a token type added later is not an account session by accident
 * (a deny-list of ticket names drifted: a participant's machine-authority token, which the owner's daemon sees, was accepted as the
 * participant's login and could mint a permanent API key).
 */
import {
  ACCOUNT_SESSION_JWT_TYPE,
  COMPANION_ACCOUNT_SESSION_JWT_TYPE,
  EPHEMERAL_BIND_JWT_TYPE,
} from '../../../shared/auth-token-types.js';
import { EPHEMERAL_BIND_TOKEN_TTL_SECONDS } from '../../../shared/api-key-bind.js';
import type { CompanionAccountSource } from '../../../shared/multi-account.js';

export interface CompanionAccountSessionJwtPayload extends Record<string, unknown> {
  sub: string;
  parentSub: string;
  type: typeof COMPANION_ACCOUNT_SESSION_JWT_TYPE;
  source: CompanionAccountSource;
  slotFamilyHash?: string;
  iat?: number;
  parentIat?: number;
}

export interface EphemeralBindJwtPayload extends Record<string, unknown> {
  sub: string;
  type: typeof EPHEMERAL_BIND_JWT_TYPE;
  sva: number;
  jti: string;
  iat: number;
  exp: number;
}

export function isAccountSessionJwt(payload: Record<string, unknown> | null | undefined): payload is Record<string, unknown> & { sub: string } {
  if (!payload || typeof payload.sub !== 'string' || !payload.sub) return false;
  return payload.type === undefined || payload.type === ACCOUNT_SESSION_JWT_TYPE;
}

export function isCompanionAccountSessionJwt(
  payload: Record<string, unknown> | null | undefined,
): payload is CompanionAccountSessionJwtPayload {
  if (!payload || payload.type !== COMPANION_ACCOUNT_SESSION_JWT_TYPE) return false;
  if (typeof payload.sub !== 'string' || !payload.sub) return false;
  if (typeof payload.parentSub !== 'string' || !payload.parentSub) return false;
  if (payload.sub === payload.parentSub) return false;
  if (payload.source !== 'slot' && payload.source !== 'plugin') return false;
  if (payload.source === 'slot' && (typeof payload.slotFamilyHash !== 'string' || !payload.slotFamilyHash)) {
    return false;
  }
  return true;
}

export function isEphemeralBindJwt(
  payload: Record<string, unknown> | null | undefined,
  nowMs = Date.now(),
): payload is EphemeralBindJwtPayload {
  if (!payload || payload.type !== EPHEMERAL_BIND_JWT_TYPE) return false;
  if (typeof payload.sub !== 'string' || !payload.sub) return false;
  if (typeof payload.jti !== 'string' || !payload.jti) return false;
  if (typeof payload.sva !== 'number' || !Number.isFinite(payload.sva) || payload.sva < 0) return false;
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return false;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return false;
  if (payload.exp < payload.iat || payload.exp - payload.iat > EPHEMERAL_BIND_TOKEN_TTL_SECONDS) {
    return false;
  }
  if (nowMs >= payload.exp * 1000) {
    return false;
  }
  return true;
}
