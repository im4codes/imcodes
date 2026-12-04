import { createHmac } from 'node:crypto';
import type { Env } from '../env.js';
import { signJwt } from '../security/crypto.js';
import { resolveOfficeEngine } from '../../../shared/office-engine.js';

export type OnlyOfficeDocumentInfoTriState = 'no_room_confirmed' | 'room_empty' | 'blocked';

export function resolveOnlyOfficeJwtSecret(env: Pick<Env, 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY'>): string {
  const explicit = env.ONLYOFFICE_JWT_SECRET?.trim();
  if (explicit) return explicit;
  return createHmac('sha256', env.JWT_SIGNING_KEY).update('imcodes-onlyoffice-jwt-secret').digest('hex');
}

export type OnlyOfficeRoomInfo =
  | { state: 'no_room_confirmed' | 'room_empty' | 'unavailable' }
  | { state: 'active'; users: string[] };

export async function getOnlyOfficeDocumentInfo(
  env: Pick<Env, 'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED' | 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY' | 'ONLYOFFICE_INTERNAL_URL'>,
  documentKey: string,
): Promise<OnlyOfficeRoomInfo> {
  if (resolveOfficeEngine(env) !== 'onlyoffice' || !documentKey.trim()) {
    return { state: 'unavailable' };
  }
  try {
    const internalBase = (env.ONLYOFFICE_INTERNAL_URL || 'http://onlyoffice:80').replace(/\/$/, '');
    const ooSecret = resolveOnlyOfficeJwtSecret(env);
    const body = {
      c: 'info',
      key: documentKey.trim(),
    };
    const token = signJwt(body, ooSecret, 300);
    const res = await fetch(`${internalBase}/coauthoring/CommandService.ashx`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ...body, token }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return { state: 'unavailable' };
    const parsed = (await res.json()) as { error?: unknown; users?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return { state: 'unavailable' };
    if (parsed.error === 1) {
      return { state: 'no_room_confirmed' };
    }
    if (parsed.error === 0 && Array.isArray(parsed.users) && parsed.users.length === 0) {
      return { state: 'room_empty' };
    }
    if (parsed.error === 0 && Array.isArray(parsed.users)
      && parsed.users.every((user) => typeof user === 'string' && user.length > 0)) {
      return { state: 'active', users: parsed.users };
    }
    return { state: 'unavailable' };
  } catch {
    return { state: 'unavailable' };
  }
}

/** Compatibility probe for callers that still need the conservative tri-state. */
export async function checkOnlyOfficeDocumentInfoState(
  ...args: Parameters<typeof getOnlyOfficeDocumentInfo>
): Promise<OnlyOfficeDocumentInfoTriState> {
  const { state } = await getOnlyOfficeDocumentInfo(...args);
  return state === 'active' || state === 'unavailable' ? 'blocked' : state;
}

/**
 * Best-effort eviction of active ONLYOFFICE coauthoring editors via Document Server CommandService `drop`.
 */
export async function evictOnlyOfficeDocumentSessions(
  env: Pick<Env, 'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED' | 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY' | 'ONLYOFFICE_INTERNAL_URL'>,
  documentKey: string,
  userIds: readonly string[],
): Promise<boolean> {
  if (resolveOfficeEngine(env) !== 'onlyoffice' || !documentKey.trim() || userIds.length === 0) {
    return false;
  }
  try {
    const internalBase = (env.ONLYOFFICE_INTERNAL_URL || 'http://onlyoffice:80').replace(/\/$/, '');
    const ooSecret = resolveOnlyOfficeJwtSecret(env);
    const body = {
      c: 'drop',
      key: documentKey.trim(),
      users: [...new Set(userIds)],
    };
    const token = signJwt(body, ooSecret, 300);
    const res = await fetch(`${internalBase}/coauthoring/CommandService.ashx`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ...body, token }),
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Trigger ONLYOFFICE Document Server `c:'forcesave'` with signed `userdata` (`opId`)
 * so `/callback` `status===6` can correlate the saved document bytes to the Phase 2 live op.
 */
export async function triggerOnlyOfficeForcesave(
  env: Pick<Env, 'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED' | 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY' | 'ONLYOFFICE_INTERNAL_URL'>,
  documentKey: string,
  userdata: string,
): Promise<{ ok: boolean; errorCode?: unknown }> {
  if (resolveOfficeEngine(env) !== 'onlyoffice' || !documentKey.trim() || !userdata.trim()) {
    return { ok: false };
  }
  try {
    const internalBase = (env.ONLYOFFICE_INTERNAL_URL || 'http://onlyoffice:80').replace(/\/$/, '');
    const ooSecret = resolveOnlyOfficeJwtSecret(env);
    const body = {
      c: 'forcesave',
      key: documentKey.trim(),
      userdata: userdata.trim(),
    };
    const token = signJwt(body, ooSecret, 300);
    const res = await fetch(`${internalBase}/coauthoring/CommandService.ashx`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ...body, token }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return { ok: false };
    const parsed = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return { ok: false };
    return { ok: parsed.error === 0, errorCode: parsed.error };
  } catch {
    return { ok: false };
  }
}
