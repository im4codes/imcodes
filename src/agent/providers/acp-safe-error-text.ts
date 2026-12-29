/**
 * Pure privacy-safe upstream ACP rejection text extractor and URL scrubber.
 *
 * Shared by privacy-safe ACP providers (TRAE CLI, Doubao CLI, CodeBuddy, AGY, etc.)
 * so clear, user-actionable account/model/membership rejections surface cleanly
 * without leaking local paths, tokens, secrets, query strings, or arbitrary stderr.
 */

export const UNSAFE_PRIVACY_TEXT_RE = new RegExp(
  [
    'bearer\\s+[a-z0-9._~+/=-]+',
    '\\bsk-[a-z0-9_-]{8,}',
    '\\b(?:cookie|authorization|x-api-key|api[_-]?key|token|secret|password|passwd|credential)\\s*[:=]',
    'https?:\\/\\/[^\\s]*\\?',
    'file:\\/\\/',
    '(?:^|[\\s=:\'"(,])\\/(?:Users|home|var|tmp|etc|opt|Applications|private|root|usr|bin|sbin|Library|System|Volumes)\\/',
    '(?:^|[\\s=:\'"(,])\\/[^\\s/]+\\/[^\\s]*',
    '(?:^|[\\s=:\'"(,])[A-Za-z]:[\\\\/]',
    '\\\\\\\\[^\\s\\\\]+\\\\[^\\s]+',
  ].join('|'),
  'i',
);

const PARENTHESIZED_PUBLIC_URL_RE = /\s*\((https?:\/\/[^\s)]+)\)/gi;
const SENSITIVE_URL_CONTENT_RE = /(?:bearer|sk-|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|credential|cookie|authorization|\/\/[^/\s:@]+:[^@\s/]+@)/i;

const PRIVACY_SAFE_TRACE_BLOB_RE = /\s*\((?:[^)]*(?:requestId|traceId|request_id|trace_id|userMessageId|spanId|correlationId|\btrace\b|\breq\b)[^)]*|[0-9a-f]{8,}(?:[/-][0-9a-f]{4,})*|[A-Z0-9_-]{4,}\d+[A-Z0-9_-]*)\)\.?/gi;
const TRACE_KEYWORD_RE = /\b(?:requestId|traceId|request_id|trace_id|userMessageId|spanId|correlationId)\b/i;

const PUBLIC_ACCOUNT_MODEL_REFUSAL_RE = /^(?:Your account(?:\s+type)? does not support this model\.?|当前(?:账号|账户)类型(?:暂)?不支持该模型[。.]?|Unsupported model\.?|Unknown model\.?|(?:This )?model is not supported(?:\s+for your account)?\.?|暂不支持该模型[。.]?|不支持当前模型[。.]?)$/i;
const PUBLIC_MODEL_TIER_NOT_ALLOWED_RE = /^(?:(\d{3})\s+)?model\s+\[([a-z0-9._:-]+(?:\/[a-z0-9._:-]+)?)\]\s+is not allowed(?:\s+for user type\s+\[([a-z0-9._-]+)\])?\.?$/i;
const PUBLIC_ACCOUNT_ENTITLEMENT_REFUSAL_RE = /^(?:会员(?:用户)?(?:才)?可使用\s*[A-Za-z0-9_ -]{1,24}(?:功能)?(?:[，,]\s*请升级(?:会员|权益|套餐|订阅|专业版|Pro))?[。.]?|(?:仅限|需要)(?:付费|专业版|高级|Pro\s*)?(?:会员|订阅)(?:用户)?(?:使用|可用)?(?:[，,]\s*请升级(?:会员|权益|套餐|订阅|专业版|Pro))?[。.]?|请升级(?:您的)?(?:会员|权益|套餐|订阅|专业版|Pro)(?:后|以)?(?:继续)?(?:使用[A-Za-z0-9_\s-]{0,24})?[。.]?|当前(?:账号|账户|套餐|权益)(?:暂)?不支持(?:使用)?\s*[A-Za-z0-9_\s-]{1,24}(?:[，,]\s*请升级(?:会员|权益|套餐|订阅|专业版|Pro))?[。.]?|(?:当前)?(?:账号|账户)(?:余额|额度|积分)不足(?:[，,]\s*请(?:充值|升级(?:会员|权益|套餐|订阅)))?[。.]?|(?:A\s+)?(?:paid\s+|active\s+|pro\s+)?(?:membership|subscription|plan|pro(?:\s+plan)?)(?:\s+is)?\s+required(?:\s+to\s+use\s+[A-Za-z0-9_\s-]{1,32})?(?:[.,!]\s*please\s+upgrade(?:\s+your\s+(?:plan|subscription|membership|account|tier))?)?[。.]?|please\s+upgrade\s+your\s+(?:plan|subscription|membership|account|tier)(?:\s+to\s+(?:use|access)\s+[A-Za-z0-9_\s-]{1,32})?[。.]?|upgrade\s+(?:your\s+)?(?:plan|subscription|membership|tier)\s+to\s+(?:use|access)\s+[A-Za-z0-9_\s-]{1,32}[。.]?|your\s+current\s+(?:plan|subscription|membership|tier)\s+does\s+not\s+include\s+[A-Za-z0-9_\s-]{1,32}[。.]?)$/i;

const MAX_RAW_REJECTION_CHARS = 400;
const MAX_PUBLIC_REJECTION_CHARS = 200;

/**
 * Removes parenthesized public pricing/docs URLs unless the URL carries
 * credential/token-like markers (which remain untouched so privacy guards fail closed).
 */
export function stripParenthesizedPublicUrls(text: string): string {
  if (!text) return text;
  return text.replace(PARENTHESIZED_PUBLIC_URL_RE, (full, url: string) => (
    SENSITIVE_URL_CONTENT_RE.test(url) ? full : ''
  ));
}

export function extractAllowlistedPublicRejectionText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.length > MAX_RAW_REJECTION_CHARS) return null;

  const withoutUrls = stripParenthesizedPublicUrls(trimmed).replace(/\s+/g, ' ').trim();
  if (!withoutUrls) return null;
  if (UNSAFE_PRIVACY_TEXT_RE.test(withoutUrls)) return null;

  const stripped = withoutUrls
    .replace(PRIVACY_SAFE_TRACE_BLOB_RE, '')
    .replace(/\.{2,}$/, '.')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped || stripped.length > MAX_PUBLIC_REJECTION_CHARS) return null;
  if (TRACE_KEYWORD_RE.test(stripped)) return null;

  if (
    PUBLIC_ACCOUNT_MODEL_REFUSAL_RE.test(stripped)
    || PUBLIC_ACCOUNT_ENTITLEMENT_REFUSAL_RE.test(stripped)
  ) {
    return stripped;
  }
  const tierMatch = PUBLIC_MODEL_TIER_NOT_ALLOWED_RE.exec(stripped);
  if (tierMatch) {
    const [, statusCode, modelId, userType] = tierMatch;
    if (!modelId) return null;
    const prefix = statusCode ? `${statusCode} ` : '';
    return userType
      ? `${prefix}model [${modelId}] is not allowed for user type [${userType}]`
      : `${prefix}model [${modelId}] is not allowed`;
  }
  return null;
}

export function extractSafeUpstreamRejectionMessage(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const record = err as { message?: unknown; data?: unknown };
  const data = record.data && typeof record.data === 'object'
    ? record.data as { displayMsg?: unknown; details?: unknown; message?: unknown }
    : null;
  if (data?.displayMsg !== undefined) {
    const dm = data.displayMsg;
    if (typeof dm === 'string') {
      const safe = extractAllowlistedPublicRejectionText(dm);
      if (safe) return safe;
    } else if (dm && typeof dm === 'object') {
      const dmRecord = dm as { en?: unknown; zh?: unknown };
      const preferred = extractAllowlistedPublicRejectionText(dmRecord.en)
        ?? extractAllowlistedPublicRejectionText(dmRecord.zh);
      if (preferred) return preferred;
    }
  }
  const fromDetails = extractAllowlistedPublicRejectionText(data?.details);
  if (fromDetails) return fromDetails;
  const fromDataMessage = extractAllowlistedPublicRejectionText(data?.message);
  if (fromDataMessage) return fromDataMessage;
  return extractAllowlistedPublicRejectionText(record.message);
}
