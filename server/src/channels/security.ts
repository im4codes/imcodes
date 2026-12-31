import { createHmac, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import {
  CHANNEL_FIELD_TYPES,
  CHANNEL_LIMITS,
  isChannelCategory,
  isChannelTransport,
  isValidChannelPluginId,
  type ChannelNotifyConfig,
  type ChannelPluginManifest,
  type ChannelTransport,
} from '../../../shared/channel-plugins.js';

export function signHmacSha256Hex(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

export function formatHmacSha256Header(secret: string, body: string): string {
  return `sha256=${signHmacSha256Hex(secret, body)}`;
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return nodeTimingSafeEqual(bufA, bufB);
}

export function verifyHmacSha256Header(
  headerValue: string | null | undefined,
  secret: string | undefined,
  rawBody: string,
): boolean {
  if (!headerValue || !secret) return false;
  const provided = headerValue.trim().toLowerCase().replace(/^sha256=/, '');
  if (!/^[a-f0-9]{64}$/.test(provided)) return false;
  const expected = signHmacSha256Hex(secret, rawBody);
  return timingSafeStringEqual(provided, expected);
}

export function sanitizeChannelError(err: unknown, secrets: string[] = []): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'unknown_error');
  for (const s of secrets) {
    if (s && s.length >= 6 && msg.includes(s)) {
      msg = msg.split(s).join('[redacted]');
    }
  }
  // Redact common secret query/token patterns & Telegram bot tokens
  msg = msg.replace(/\/bot\d{5,}:[A-Za-z0-9_-]{10,}/g, '/bot[redacted]');
  msg = msg.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi, '$1[redacted]');
  msg = msg.replace(/([?&](?:token|secret|key|access_token|webhook_key)=)[^&\s"'<>]+/gi, '$1[redacted]');
  return msg.slice(0, 500);
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, CHANNEL_LIMITS.MAX_ALLOWLIST_ENTRIES);
  } catch {
    return [];
  }
}

export function parseNotifyConfig(raw: string | null | undefined): ChannelNotifyConfig {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    const out: ChannelNotifyConfig = {};
    if (typeof obj.askQuestion === 'boolean') out.askQuestion = obj.askQuestion;
    if (typeof obj.workReports === 'boolean') out.workReports = obj.workReports;
    if (typeof obj.cronAlerts === 'boolean') out.cronAlerts = obj.cronAlerts;
    if (typeof obj.targetChannelId === 'string' && obj.targetChannelId.trim()) {
      out.targetChannelId = obj.targetChannelId.trim().slice(0, 255);
    }
    return out;
  } catch {
    return {};
  }
}

export function isAllowedByAllowlist(allowlist: readonly string[], candidate: string | null | undefined): boolean {
  if (allowlist.length === 0) return true;
  if (!candidate) return false;
  const trimmed = candidate.trim();
  return allowlist.includes('*') || allowlist.includes(trimmed);
}

export function normalizeStringList(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > CHANNEL_LIMITS.MAX_ALLOWLIST_ENTRIES) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 255) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export function validateBotConfigAgainstManifest(
  manifest: ChannelPluginManifest,
  transport: ChannelTransport,
  config: Record<string, string>,
): { ok: true } | { ok: false; missing: string[]; invalid: string[] } {
  const missing: string[] = [];
  const invalid: string[] = [];
  for (const field of manifest.configFields) {
    const requiredForThis = Boolean(
      field.required
      || (field.requiredForTransports && field.requiredForTransports.includes(transport)),
    );
    const val = (config[field.key] ?? '').trim();
    if (!val) {
      if (requiredForThis) missing.push(field.key);
      continue;
    }
    if (val.length > CHANNEL_LIMITS.MAX_CONFIG_VALUE_CHARS) {
      invalid.push(field.key);
      continue;
    }
    if (field.type === CHANNEL_FIELD_TYPES.URL) {
      try {
        const u = new URL(val);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') invalid.push(field.key);
      } catch {
        invalid.push(field.key);
      }
    }
  }
  if (missing.length > 0 || invalid.length > 0) {
    return { ok: false, missing, invalid };
  }
  return { ok: true };
}

export function mergeBotConfigKeepingSecrets(
  existing: Record<string, string>,
  patch: Record<string, string>,
  manifest?: ChannelPluginManifest,
): Record<string, string> {
  const secretKeys = new Set(
    (manifest?.configFields ?? [])
      .filter((f) => f.type === CHANNEL_FIELD_TYPES.SECRET)
      .map((f) => f.key),
  );
  const merged: Record<string, string> = { ...existing };
  for (const [k, v] of Object.entries(patch)) {
    if (typeof k !== 'string' || !k || k.length > CHANNEL_LIMITS.MAX_CONFIG_KEY_CHARS) continue;
    if (typeof v !== 'string') continue;
    // Empty string for a secret field preserves the previously stored encrypted credential.
    if (v === '' && (secretKeys.has(k) || existing[k])) {
      continue;
    }
    if (v === '') {
      delete merged[k];
    } else {
      merged[k] = v;
    }
  }
  return merged;
}

export function isValidChannelPluginManifest(raw: unknown): raw is ChannelPluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const m = raw as Record<string, unknown>;
  if (!isValidChannelPluginId(m.id)) return false;
  if (typeof m.name !== 'string' || !m.name.trim()) return false;
  if (!isChannelCategory(m.category)) return false;
  if (!Array.isArray(m.transports) || m.transports.length === 0 || !m.transports.every(isChannelTransport)) {
    return false;
  }
  if (!isChannelTransport(m.defaultTransport) || !m.transports.includes(m.defaultTransport)) return false;
  if (typeof m.maxMessageLength !== 'number' || m.maxMessageLength < 64) return false;
  if (!Array.isArray(m.configFields)) return false;
  return true;
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function readConfiguredKeyNames(config: Record<string, string>): string[] {
  return Object.entries(config)
    .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
    .map(([k]) => k)
    .sort();
}
