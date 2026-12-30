/**
 * Signature verification, replay protection, challenge handshake,
 * and inbound event/delivery extraction for Automation Webhook Triggers.
 */

import { createHash, createHmac, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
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

function verifyFeishuLarkSignature(
  rawBody: Buffer,
  secret: string,
  headers: Headers,
  nowMs: number,
): boolean {
  const signature = (
    headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_SIGNATURE)
    ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_ALT_SIGNATURE)
  )?.trim();
  const timestamp = headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_TIMESTAMP)?.trim();
  const nonce = headers.get(AUTOMATION_WEBHOOK_HEADERS.LARK_NONCE)?.trim();

  if (!signature || !timestamp || !nonce) return false;
  if (!DIGITS_ONLY_RE.test(timestamp)) return false;
  if (!HEX_64_RE.test(signature)) return false;

  const tsSeconds = Number(timestamp);
  if (!Number.isSafeInteger(tsSeconds)) return false;
  if (Math.abs(nowMs / 1000 - tsSeconds) > AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS) {
    return false;
  }

  // Feishu signature formula: SHA-256(secret + timestamp + nonce + body)
  const expected = createHash('sha256')
    .update(secret, 'utf8')
    .update(timestamp, 'utf8')
    .update(nonce, 'utf8')
    .update(rawBody)
    .digest();
  const actual = Buffer.from(signature, 'hex');
  if (expected.length !== actual.length) return false;
  return nodeTimingSafeEqual(expected, actual);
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
    case AUTOMATION_WEBHOOK_PROVIDERS.GITEE:
      raw = headers.get(AUTOMATION_WEBHOOK_HEADERS.GITEE_EVENT_UUID)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.IMCODES_DELIVERY)
        ?? headers.get(AUTOMATION_WEBHOOK_HEADERS.GITEE_TIMESTAMP)
        ?? undefined;
      break;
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
      raw = asTrimmedString(headerObj?.event_id, AUTOMATION_WEBHOOK_MAX_DELIVERY_ID_CHARS)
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
