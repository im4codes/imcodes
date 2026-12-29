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

const ANY_HTTP_URL_RE = /\s*\(https?:\/\/[^\s)]+\)|\bhttps?:\/\/[^\s"'<>)]+/gi;
const PARENTHESIZED_PUBLIC_URL_RE = /\s*\((https?:\/\/[^\s)]+)\)/gi;
const SENSITIVE_URL_CONTENT_RE = /(?:bearer|sk-|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|credential|cookie|authorization|\/\/[^/\s:@]+:[^@\s/]+@)/i;

const PRIVACY_SAFE_TRACE_BLOB_RE = /\s*\((?:[^)]*(?:requestId|traceId|request_id|trace_id|userMessageId|spanId|correlationId|\btrace\b|\breq\b)[^)]*|[0-9a-f]{8,}(?:[/-][0-9a-f]{4,})*|[A-Z0-9_-]{4,}\d+[A-Z0-9_-]*)\)\.?/gi;
const TRACE_KEYWORD_RE = /\b(?:requestId|traceId|request_id|trace_id|userMessageId|spanId|correlationId)\b/i;

const KNOWN_CN_FEATURE_RE = '(?:CLI\\s*功能|CLI|此功能|该功能|当前功能|本功能|该模型|当前模型)';
const KNOWN_EN_FEATURE_RE = '(?:the\\s+CLI|CLI|this\\s+feature|this\\s+command|this\\s+model)';

const PUBLIC_ACCOUNT_MODEL_REFUSAL_RE = /^(?:Your account(?:\s+type)? does not support this model\.?|当前(?:账号|账户)类型(?:暂)?不支持该模型[。.]?|Unsupported model\.?|Unknown model\.?|(?:This )?model is not supported(?:\s+for your account)?\.?|暂不支持该模型[。.]?|不支持当前模型[。.]?)$/i;
const PUBLIC_MODEL_TIER_NOT_ALLOWED_RE = /^(?:(\d{3})\s+)?model\s+\[([a-z0-9._:-]+(?:\/[a-z0-9._:-]+)?)\]\s+is not allowed(?:\s+for user type\s+\[([a-z0-9._-]+)\])?\.?$/i;
// Closed feature-name enums ONLY (no free-text slots) so appended prompts or secrets always fail closed.
const PUBLIC_ACCOUNT_ENTITLEMENT_REFUSAL_RE = new RegExp(
  [
    `会员(?:用户)?(?:才)?可使用\\s*${KNOWN_CN_FEATURE_RE}(?:[，,]\\s*请升级(?:会员|权益|套餐|订阅|专业版|Pro))?[。.]?`,
    '(?:仅限|需要)(?:付费|专业版|高级|Pro\\s*)?(?:会员|订阅)(?:用户)?(?:使用|可用)?(?:[，,]\\s*请升级(?:会员|权益|套餐|订阅|专业版|Pro))?[。.]?',
    `请升级(?:您的)?(?:会员|权益|套餐|订阅|专业版|Pro)(?:后|以)?(?:继续)?(?:使用\\s*${KNOWN_CN_FEATURE_RE})?[。.]?`,
    `当前(?:账号|账户|套餐|权益)(?:暂)?不支持(?:使用)?\\s*${KNOWN_CN_FEATURE_RE}(?:[，,]\\s*请升级(?:会员|权益|套餐|订阅|专业版|Pro))?[。.]?`,
    '(?:当前)?(?:账号|账户)(?:余额|额度|积分)不足(?:[，,]\\s*请(?:充值|升级(?:会员|权益|套餐|订阅)))?[。.]?',
    `(?:A\\s+)?(?:paid\\s+|active\\s+|pro\\s+)?(?:membership|subscription|plan|pro(?:\\s+plan)?)(?:\\s+is)?\\s+required(?:\\s+to\\s+use\\s+${KNOWN_EN_FEATURE_RE})?(?:[.,!]\\s*please\\s+upgrade(?:\\s+your\\s+(?:plan|subscription|membership|account|tier))?)?[。.]?`,
    `please\\s+upgrade\\s+your\\s+(?:plan|subscription|membership|account|tier)(?:\\s+to\\s+(?:use|access)\\s+${KNOWN_EN_FEATURE_RE})?[。.]?`,
    `upgrade\\s+(?:your\\s+)?(?:plan|subscription|membership|tier)\\s+to\\s+(?:use|access)\\s+${KNOWN_EN_FEATURE_RE}[。.]?`,
    `your\\s+current\\s+(?:plan|subscription|membership|tier)\\s+does\\s+not\\s+include\\s+${KNOWN_EN_FEATURE_RE}[。.]?`,
  ].map((branch) => `^(?:${branch})$`).join('|'),
  'i',
);

const MAX_RAW_REJECTION_CHARS = 400;
const MAX_PUBLIC_REJECTION_CHARS = 200;

/**
 * Strips ALL HTTP(S) URLs (parenthesized, bare, or carrying query/token params)
 * strictly for error classification so URL params like `utm_content=login_blocked`
 * can never trigger false AUTH_FAILED/auto-login flows.
 */
export function stripAllUrlsForClassification(text: string): string {
  if (!text) return text;
  return text.replace(ANY_HTTP_URL_RE, ' ').replace(/\(\s*\)/g, ' ').replace(/\s+/g, ' ').trim();
}

export function extractErrorDataMessage(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const data = (err as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return '';
  const msg = (data as { message?: unknown }).message;
  return typeof msg === 'string' ? msg.trim() : '';
}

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
  // Reject embedded newlines or NULs so appended secrets/prompts cannot be flattened onto an allowlisted line.
  if (/[\r\n\0]/.test(raw.trim())) return null;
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
