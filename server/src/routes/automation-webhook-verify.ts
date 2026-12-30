/**
 * Signature verification, replay protection, challenge handshake,
 * and inbound event/delivery extraction for Automation Webhook Triggers.
 */

import { createDecipheriv, createHash, createHmac, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { AUTHORIZATION_HEADER } from '../../../shared/http-header-names.js';
import {
  AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES,
  AUTOMATION_WEBHOOK_HEADERS,
  AUTOMATION_WEBHOOK_MAX_CHALLENGE_CHARS,
  AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS,
  AUTOMATION_WEBHOOK_PROVIDERS,
  AUTOMATION_WEBHOOK_REPLAY_WINDOW_MS,
  AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS,
  AUTOMATION_WEBHOOK_SIGNATURE_PREFIX,
  asRecord,
  asTrimmedString,
  type AutomationWebhookProvider,
} from '../../../shared/automation-webhooks.js';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const DIGITS_ONLY_RE = /^\d+$/;
const SECONDS_TIMESTAMP_CUTOFF = 10_000_000_000;

/** Constant-time string compare via fixed-length SHA-256 digests so lengths never leak. */
export function timingSafeEqualSecret(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const actualDigest = createHash('sha256').update(actual, 'utf8').digest();
  return nodeTimingSafeEqual(expectedDigest, actualDigest);
}

export function verifyHmacSha256Signature(
  rawBody: Buffer,
  secret: string,
  headerValue: string | undefined,
  options?: { requirePrefix?: boolean },
): boolean {
  if (!headerValue) return false;
  const requirePrefix = options?.requirePrefix ?? true;
  const trimmed = headerValue.trim();
  let hex = trimmed;
  if (requirePrefix) {
    if (!trimmed.toLowerCase().startsWith(AUTOMATION_WEBHOOK_SIGNATURE_PREFIX)) {
      return false;
    }
    hex = trimmed.slice(AUTOMATION_WEBHOOK_SIGNATURE_PREFIX.length);
  }
  if (!HEX_64_RE.test(hex)) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(hex, 'hex');
  if (expected.length !== actual.length) return false;
  return nodeTimingSafeEqual(expected, actual);
}

export function verifyBearerSecret(secret: string, authHeader: string | undefined): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return false;
  return timingSafeEqualSecret(secret, match[1] ?? '');
}

function verifyGiteeAuth(secret: string, headers: Headers, nowMs: number): boolean {
  const token = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITEE_TOKEN)?.trim();
  if (!token) return false;

  const timestamp = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP)?.trim();
  if (timestamp !== undefined) {
    // Gitee signing mode: require valid timestamp within 5-minute replay window + Base64 HMAC-SHA256.
    if (!DIGITS_ONLY_RE.test(timestamp)) return false;
    const rawTs = Number(timestamp);
    if (!Number.isSafeInteger(rawTs)) return false;
    const tsMs = rawTs < SECONDS_TIMESTAMP_CUTOFF ? rawTs * 1000 : rawTs;
    if (Math.abs(nowMs - tsMs) > AUTOMATION_WEBHOOK_REPLAY_WINDOW_MS) {
      return false;
    }
    const expectedSig = createHmac('sha256', secret)
      .update(`${timestamp}\n${secret}`, 'utf8')
      .digest('base64');
    return timingSafeEqualSecret(expectedSig, token);
  }

  // Plain secret token mode (no timestamp header).
  return timingSafeEqualSecret(secret, token);
}

function verifyFeishuDigest(
  rawBody: Buffer,
  secret: string,
  signature: string | undefined,
  timestamp: string | undefined,
  nonce: string | undefined,
  nowMs: number,
  mode: 'request_header' | 'official_header',
): boolean {
  if (!signature || !timestamp || !nonce) return false;
  if (!DIGITS_ONLY_RE.test(timestamp)) return false;
  if (!HEX_64_RE.test(signature)) return false;

  const tsSeconds = Number(timestamp);
  if (!Number.isSafeInteger(tsSeconds)) return false;
  if (Math.abs(nowMs / 1000 - tsSeconds) > AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS) {
    return false;
  }

  // Task-specified `X-Lark-Request-Signature`: SHA-256(secret + timestamp + nonce + body).
  // Official Feishu/Lark `X-Lark-Signature`:  SHA-256(timestamp + nonce + encrypt_key + body).
  const hasher = createHash('sha256');
  if (mode === 'request_header') {
    hasher.update(secret, 'utf8').update(timestamp, 'utf8').update(nonce, 'utf8');
  } else {
    hasher.update(timestamp, 'utf8').update(nonce, 'utf8').update(secret, 'utf8');
  }
  const expected = hasher.update(rawBody).digest();
  const actual = Buffer.from(signature, 'hex');
  if (expected.length !== actual.length) return false;
  return nodeTimingSafeEqual(expected, actual);
}

function verifyFeishuLarkSignature(
  rawBody: Buffer,
  secret: string,
  headers: Headers,
  nowMs: number,
): boolean {
  const timestamp = headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP)?.trim();
  const nonce = headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE)?.trim();

  if (headers.has(AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE)) {
    return verifyFeishuDigest(
      rawBody,
      secret,
      headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE)?.trim(),
      timestamp,
      nonce,
      nowMs,
      'request_header',
    );
  }

  if (headers.has(AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE)) {
    return verifyFeishuDigest(
      rawBody,
      secret,
      headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE)?.trim(),
      timestamp,
      nonce,
      nowMs,
      'official_header',
    );
  }

  return false;
}

/**
 * Unwrap an official Feishu/Lark AES-256-CBC encrypted callback envelope
 * (`{ "encrypt": "<base64>" }`) strictly AFTER signature verification succeeds.
 */
export function unwrapFeishuEncryptedPayload(
  payload: Record<string, unknown>,
  secret: string,
): { ok: true; payload: Record<string, unknown> } | { ok: false } {
  if (typeof payload.encrypt !== 'string') {
    return { ok: true, payload };
  }
  const encoded = payload.encrypt.trim();
  if (!encoded) return { ok: false };

  let decoded: Buffer;
  try {
    decoded = Buffer.from(encoded, 'base64');
  } catch {
    return { ok: false };
  }
  // Must contain a 16-byte IV plus at least one 16-byte AES block.
  if (decoded.byteLength < 32 || (decoded.byteLength - 16) % 16 !== 0) {
    return { ok: false };
  }

  try {
    const key = createHash('sha256').update(secret, 'utf8').digest();
    const iv = decoded.subarray(0, 16);
    const ciphertext = decoded.subarray(16);
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed: unknown = JSON.parse(plaintext);
    const obj = asRecord(parsed);
    if (!obj) return { ok: false };
    return { ok: true, payload: obj };
  } catch {
    return { ok: false };
  }
}

export function hasExplicitFeishuAuthHeader(headers: Headers): boolean {
  return (
    headers.has(AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE)
    || headers.has(AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE)
    || headers.has(AUTOMATION_WEBHOOK_HEADERS.IMCODES_SIGNATURE_256)
    || headers.has(AUTHORIZATION_HEADER)
  );
}

export function verifyInboundSignature(
  provider: AutomationWebhookProvider,
  rawBody: Buffer,
  secret: string,
  headers: Headers,
  nowMs = Date.now(),
): boolean {
  switch (provider) {
    case AUTOMATION_WEBHOOK_PROVIDERS.GITHUB:
      return verifyHmacSha256Signature(
        rawBody,
        secret,
        headers.get(AUTOMATION_WEBHOOK_HEADERS.GITHUB_SIGNATURE_256) ?? undefined,
      );

    case AUTOMATION_WEBHOOK_PROVIDERS.GITLAB: {
      const token = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITLAB_TOKEN)?.trim();
      return Boolean(token && timingSafeEqualSecret(secret, token));
    }

    case AUTOMATION_WEBHOOK_PROVIDERS.GITEE:
      return verifyGiteeAuth(secret, headers, nowMs);

    case AUTOMATION_WEBHOOK_PROVIDERS.JIRA: {
      const jiraSig = headers.get(AUTOMATION_WEBHOOK_HEADERS.JIRA_SIGNATURE) ?? undefined;
      if (jiraSig !== undefined) {
        return verifyHmacSha256Signature(rawBody, secret, jiraSig);
      }
      return verifyBearerSecret(secret, headers.get(AUTHORIZATION_HEADER) ?? undefined);
    }

    case AUTOMATION_WEBHOOK_PROVIDERS.SENTRY:
      return verifyHmacSha256Signature(
        rawBody,
        secret,
        headers.get(AUTOMATION_WEBHOOK_HEADERS.SENTRY_SIGNATURE) ?? undefined,
        { requirePrefix: false },
      );

    case AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE: {
      if (
        headers.has(AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE)
        || headers.has(AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE)
      ) {
        return verifyFeishuLarkSignature(rawBody, secret, headers, nowMs);
      }
      const sigHeader = headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_SIGNATURE_256) ?? undefined;
      if (sigHeader !== undefined) {
        return verifyHmacSha256Signature(rawBody, secret, sigHeader);
      }
      return verifyBearerSecret(secret, headers.get(AUTHORIZATION_HEADER) ?? undefined);
    }

    case AUTOMATION_WEBHOOK_PROVIDERS.GENERIC:
    default: {
      const sigHeader = headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_SIGNATURE_256) ?? undefined;
      if (sigHeader !== undefined) {
        return verifyHmacSha256Signature(rawBody, secret, sigHeader);
      }
      return verifyBearerSecret(secret, headers.get(AUTHORIZATION_HEADER) ?? undefined);
    }
  }
}

export function extractFeishuChallenge(payload: Record<string, unknown>): string | null {
  if (payload.type !== AUTOMATION_WEBHOOK_FEISHU_EVENT_NAMES.URL_VERIFICATION) return null;
  if (typeof payload.challenge !== 'string') return null;
  const challenge = payload.challenge;
  if (!challenge || challenge.length > AUTOMATION_WEBHOOK_MAX_CHALLENGE_CHARS) return null;
  return challenge;
}

/**
 * Verify a Feishu `url_verification` challenge request using its JSON `token` field
 * ONLY when no explicit auth header was sent (so invalid signatures can never fall back).
 */
export function verifyFeishuChallengeToken(rawBody: Buffer, secret: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const obj = asRecord(parsed);
  if (!obj) return null;
  const challenge = extractFeishuChallenge(obj);
  if (!challenge) return null;
  if (typeof obj.token !== 'string' || !obj.token.trim()) return null;
  return timingSafeEqualSecret(secret, obj.token.trim()) ? challenge : null;
}

export function extractInboundEventName(
  provider: AutomationWebhookProvider,
  headers: Headers,
): string | undefined {
  switch (provider) {
    case AUTOMATION_WEBHOOK_PROVIDERS.GITHUB:
      return headers.get(AUTOMATION_WEBHOOK_HEADERS.GITHUB_EVENT) ?? undefined;
    case AUTOMATION_WEBHOOK_PROVIDERS.GITLAB:
      return headers.get(AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT) ?? undefined;
    case AUTOMATION_WEBHOOK_PROVIDERS.GITEE:
      return headers.get(AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT) ?? undefined;
    case AUTOMATION_WEBHOOK_PROVIDERS.SENTRY:
      return headers.get(AUTOMATION_WEBHOOK_HEADERS.SENTRY_RESOURCE) ?? undefined;
    case AUTOMATION_WEBHOOK_PROVIDERS.JIRA:
    case AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE:
    case AUTOMATION_WEBHOOK_PROVIDERS.GENERIC:
    default:
      return headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_EVENT) ?? undefined;
  }
}

export function extractInboundDeliveryId(
  provider: AutomationWebhookProvider,
  headers: Headers,
  payload: Record<string, unknown>,
  rawBody: Buffer = Buffer.alloc(0),
  eventName?: string,
): string | undefined {
  let raw: string | undefined;
  switch (provider) {
    case AUTOMATION_WEBHOOK_PROVIDERS.GITHUB:
      raw = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITHUB_DELIVERY) ?? undefined;
      break;
    case AUTOMATION_WEBHOOK_PROVIDERS.GITLAB:
      raw = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITLAB_EVENT_UUID)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
        ?? undefined;
      break;
    case AUTOMATION_WEBHOOK_PROVIDERS.GITEE: {
      const explicit = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT_UUID)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
        ?? undefined;
      if (explicit) {
        raw = explicit;
      } else {
        const ts = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP)?.trim();
        if (ts) {
          const digest = createHash('sha256')
            .update(ts, 'utf8')
            .update('\0', 'utf8')
            .update((eventName ?? '').trim(), 'utf8')
            .update('\0', 'utf8')
            .update(rawBody)
            .digest('hex')
            .slice(0, 32);
          raw = `gitee:${ts}:${digest}`;
        }
      }
      break;
    }
    case AUTOMATION_WEBHOOK_PROVIDERS.JIRA:
      raw = headers.get(AUTOMATION_WEBHOOK_HEADERS.ATLASSIAN_WEBHOOK_ID)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
        ?? undefined;
      break;
    case AUTOMATION_WEBHOOK_PROVIDERS.SENTRY:
      raw = headers.get(AUTOMATION_WEBHOOK_HEADERS.SENTRY_REQUEST_ID)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
        ?? undefined;
      break;
    case AUTOMATION_WEBHOOK_PROVIDERS.FEISHU_BITABLE: {
      const headerObj = asRecord(payload.header);
      // v2 uses `header.event_id`; v1 uses top-level `uuid`; flat custom payloads may send `event_id`.
      raw = asTrimmedString(headerObj?.event_id, AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS)
        ?? asTrimmedString(payload.uuid, AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS)
        ?? asTrimmedString(payload.event_id, AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
        ?? undefined;
      break;
    }
    case AUTOMATION_WEBHOOK_PROVIDERS.GENERIC:
    default:
      raw = headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.GITHUB_DELIVERY)
        ?? undefined;
      break;
  }
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS);
}
