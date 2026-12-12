import { parseQrAuthPayload, type ParsedQrAuthPayload } from '@shared/anonymous-qr-auth.js';
import { getApiBaseUrl } from '../api.js';

export type ValidateQrScanResult =
  | { ok: true; payload: ParsedQrAuthPayload }
  | { ok: false; reason: 'invalid_qr' | 'wrong_origin' };

/**
 * Strictly validate scanned QR text against the IM.codes QR auth contract and connected server origin.
 * Accepts `imcodes://qr-auth?s=...&t=...` or same-origin `https?://<origin>/qr-auth?s=...&t=...`.
 */
export function validateQrAuthScan(raw: string, expectedOrigin?: string | null): ValidateQrScanResult {
  const payload = parseQrAuthPayload(raw);
  if (!payload) {
    return { ok: false, reason: 'invalid_qr' };
  }
  if (payload.origin) {
    let targetOrigin: string | null = null;
    const candidate = expectedOrigin?.trim() || getApiBaseUrl();
    if (candidate) {
      try {
        targetOrigin = new URL(candidate).origin;
      } catch {
        targetOrigin = null;
      }
    }
    if (!targetOrigin && typeof window !== 'undefined' && window.location?.origin) {
      targetOrigin = window.location.origin;
    }
    if (!targetOrigin || payload.origin !== targetOrigin) {
      return { ok: false, reason: 'wrong_origin' };
    }
  }
  return { ok: true, payload };
}
