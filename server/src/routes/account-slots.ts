import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { COOKIE_ACCOUNTS } from '../../../shared/cookie-names.js';

export const MAX_ACCOUNT_SLOTS = 5;
export const COOKIE_ACCOUNTS_PATH = '/api/auth';
const MAX_COOKIE_ACCOUNTS_BYTES = 3600;
const ACCOUNT_COOKIE_MAX_AGE_SECONDS = 30 * 86400;

export function isSecureCookieRequest(c: Context<any>): boolean {
  const forwardedProto = c.req.header('x-forwarded-proto') ?? '';
  return c.env?.NODE_ENV === 'production' || forwardedProto.includes('https') || c.req.url.startsWith('https://');
}

export interface AccountCookieSlot {
  u: string;
  t: string;
}

/** Parse and sanitize the HttpOnly `rcc_accounts` JSON array, deduplicated by userId (MRU first). */
export function parseAccountSlotsCookie(raw: string | undefined | null): AccountCookieSlot[] {
  if (!raw || typeof raw !== 'string') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const result: AccountCookieSlot[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const u = (entry as { u?: unknown }).u;
    const t = (entry as { t?: unknown }).t;
    if (typeof u !== 'string' || u.length === 0 || u.length > 128) continue;
    if (typeof t !== 'string' || t.length === 0 || t.length > 256) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    result.push({ u, t });
    if (result.length >= MAX_ACCOUNT_SLOTS) break;
  }
  return result;
}

function encodeBoundedAccountSlots(slots: AccountCookieSlot[]): string {
  const trimmed = [...slots].slice(0, MAX_ACCOUNT_SLOTS);
  while (trimmed.length > 0) {
    const json = JSON.stringify(trimmed);
    if (Buffer.byteLength(encodeURIComponent(json), 'utf8') <= MAX_COOKIE_ACCOUNTS_BYTES) {
      return json;
    }
    trimmed.pop();
  }
  return '[]';
}

export function writeAccountSlotsCookie(
  c: Context<any>,
  slots: AccountCookieSlot[],
  isSecure: boolean,
): void {
  const deduped = parseAccountSlotsCookie(JSON.stringify(slots));
  if (deduped.length === 0) {
    deleteCookie(c, COOKIE_ACCOUNTS, { path: COOKIE_ACCOUNTS_PATH });
    return;
  }
  setCookie(c, COOKIE_ACCOUNTS, encodeBoundedAccountSlots(deduped), {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    path: COOKIE_ACCOUNTS_PATH,
    maxAge: ACCOUNT_COOKIE_MAX_AGE_SECONDS,
  });
}

export function upsertAccountSlotCookie(
  c: Context<any>,
  userId: string,
  refreshToken: string,
  isSecure: boolean,
): void {
  if (!userId || !refreshToken) return;
  const existing = parseAccountSlotsCookie(getCookie(c, COOKIE_ACCOUNTS));
  const next: AccountCookieSlot[] = [
    { u: userId, t: refreshToken },
    ...existing.filter((slot) => slot.u !== userId),
  ].slice(0, MAX_ACCOUNT_SLOTS);
  writeAccountSlotsCookie(c, next, isSecure);
}

export function removeAccountSlotCookie(
  c: Context<any>,
  userId: string,
  isSecure: boolean,
): AccountCookieSlot[] {
  const existing = parseAccountSlotsCookie(getCookie(c, COOKIE_ACCOUNTS));
  const next = existing.filter((slot) => slot.u !== userId);
  if (next.length !== existing.length) {
    writeAccountSlotsCookie(c, next, isSecure);
  }
  return next;
}

export function clearAllAccountSlotsCookie(c: Context<any>): void {
  deleteCookie(c, COOKIE_ACCOUNTS, { path: COOKIE_ACCOUNTS_PATH });
}
