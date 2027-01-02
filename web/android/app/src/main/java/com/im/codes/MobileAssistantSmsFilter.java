package com.im.codes;

import androidx.annotation.Nullable;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Pure on-device SMS normalization, OTP classification, filter evaluation,
 * multi-part PDU reassembly, and PDU-to-inbox matching utilities.
 *
 * <p>All evaluation runs on untruncated {@code sender} and {@code body} text;
 * wire length limits are applied only after a message is allowed.</p>
 */
final class MobileAssistantSmsFilter {
    static final long PDU_INBOX_MATCH_WINDOW_MS = 120_000L;

    // Explicit auth/login/payment OTP markers always take precedence over parcel or bank context.
    private static final Pattern AUTH_OTP_CN_JA_KO_PATTERN = Pattern.compile(
            "验证码|校验码|动态码|动态密码|登录码|登陆码|确认码|安全码|一次性密码|短信验证|身份验证|授权码|交易验证|支付验证|重置密码"
                    + "|認証コード|確認コード|ワンタイムパスワード|セキュリティコード|ログインコード"
                    + "|인증번호|인증\\s*코드|일회용\\s*비밀번호|보안코드|로그인\\s*코드"
    );

    private static final Pattern AUTH_OTP_EN_PATTERN = Pattern.compile(
            "\\botp\\b"
                    + "|\\b2fa\\b"
                    + "|\\bmfa\\b"
                    + "|verification\\s+code"
                    + "|verify\\s+code"
                    + "|one[-\\s]?time\\s+(?:password|passcode|code|pin)"
                    + "|security\\s+code"
                    + "|login\\s+code"
                    + "|sign[-\\s]?in\\s+code"
                    + "|auth(?:entication)?\\s+code"
                    + "|confirmation\\s+code"
                    + "|reset\\s+code"
                    + "|\\bpasscode\\b"
                    + "|\\bpin\\s+code\\b"
                    + "|(?:verify|verification|authenticate|login|log\\s+in|sign[-\\s]?in|sign[-\\s]?up|reset|one[-\\s]?time)\\b[^.\\n]{0,40}\\b\\d{4,8}\\b"
                    + "|\\b\\d{4,8}\\b[^.\\n]{0,40}\\b(?:verify|verification|authenticate|login|log\\s+in|sign[-\\s]?in|one[-\\s]?time)\\b",
            Pattern.CASE_INSENSITIVE
    );

    private static final Pattern PARCEL_PICKUP_PATTERN = Pattern.compile(
            "取件码|提货码|驿站|丰巢|菜鸟|快递柜|自提|pick[-\\s]?up\\s+code|locker\\s+code|\\bparcel\\b",
            Pattern.CASE_INSENSITIVE
    );

    private static final Pattern GENERIC_EN_CODE_PATTERN = Pattern.compile(
            "\\b(?:your\\s+)?code\\s*(?:is|:)\\s*\\d{4,8}\\b"
                    + "|\\b(?:use|enter)\\s+\\d{4,8}\\b"
                    + "|\\b\\d{4,8}\\s+is\\s+your\\s+(?:[a-z]+\\s+)?code\\b",
            Pattern.CASE_INSENSITIVE
    );

    private static final Pattern SENDER_STRIP_PATTERN = Pattern.compile("[\\s\\-()]+");
    private static final Pattern COUNTRY_86_PREFIX_PATTERN = Pattern.compile("^\\+?86(?=\\d+$)");

    private MobileAssistantSmsFilter() {}

    /** Normalizes a phone number or sender ID (strips whitespace/hyphens/parens and +86/86 prefix). */
    static String normalizeSender(@Nullable String raw) {
        if (raw == null) return "";
        String stripped = SENDER_STRIP_PATTERN.matcher(raw.trim()).replaceAll("").toLowerCase(Locale.US);
        if (stripped.isEmpty()) return "";
        return COUNTRY_86_PREFIX_PATTERN.matcher(stripped).replaceFirst("");
    }

    private static boolean matchesAnySender(String normalizedSender, List<String> rules) {
        if (normalizedSender.isEmpty() || rules == null || rules.isEmpty()) return false;
        for (String rule : rules) {
            String normalizedRule = normalizeSender(rule);
            if (!normalizedRule.isEmpty() && normalizedSender.contains(normalizedRule)) {
                return true;
            }
        }
        return false;
    }

    private static boolean matchesAnyKeyword(String combinedLower, List<String> keywords) {
        if (combinedLower.isEmpty() || keywords == null || keywords.isEmpty()) return false;
        for (String kw : keywords) {
            if (kw == null) continue;
            String normalizedKw = kw.trim().toLowerCase(Locale.US);
            if (!normalizedKw.isEmpty() && combinedLower.contains(normalizedKw)) {
                return true;
            }
        }
        return false;
    }

    private static boolean matchesAnyApp(
            @Nullable String appName,
            @Nullable String packageName,
            List<String> patterns) {
        if (patterns == null || patterns.isEmpty()) return false;
        String appLower = appName != null ? appName.trim().toLowerCase(Locale.US) : "";
        String pkgLower = packageName != null ? packageName.trim().toLowerCase(Locale.US) : "";
        if (appLower.isEmpty() && pkgLower.isEmpty()) return false;
        for (String raw : patterns) {
            if (raw == null) continue;
            String needle = raw.trim().toLowerCase(Locale.US);
            if (needle.isEmpty()) continue;
            if ((!appLower.isEmpty() && (appLower.equals(needle) || appLower.contains(needle)))
                    || (!pkgLower.isEmpty() && (pkgLower.equals(needle) || pkgLower.contains(needle)))) {
                return true;
            }
        }
        return false;
    }

    static MobileAssistantSmsHelper.FilterDecision evaluateSmsFilter(
            @Nullable String sender,
            @Nullable String body,
            @Nullable MobileAssistantSmsHelper.SmsFilterConfig config) {
        return evaluateSmsFilter(sender, body, config, null, null, null);
    }

    /**
     * Evaluates the unified SMS/notification filter policy matching shared backend semantics:
     *   1. {@code blockOtp} (inspects sender + title + body)
     *   2. {@code denySenders} / {@code denyKeywords} / {@code denyApps}
     *   3. {@code whitelist} mode requires matching {@code allowSenders}, {@code allowKeywords}, or {@code allowApps}
     *   4. Otherwise allow.
     */
    static MobileAssistantSmsHelper.FilterDecision evaluateSmsFilter(
            @Nullable String sender,
            @Nullable String body,
            @Nullable MobileAssistantSmsHelper.SmsFilterConfig config,
            @Nullable String appName,
            @Nullable String packageName,
            @Nullable String title) {
        MobileAssistantSmsHelper.SmsFilterConfig safe = config != null
                ? config
                : MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
        String safeTitle = title != null ? title : "";
        String safeBody = body != null ? body : "";
        String otpBody = safeTitle.isEmpty() ? safeBody : (safeTitle + "\n" + safeBody);
        if (safe.blockOtp && isLikelyOtpSms(sender, otpBody)) {
            return MobileAssistantSmsHelper.FilterDecision.DROP_OTP;
        }
        String normalizedSender = normalizeSender(sender);
        String combinedLower = ((sender != null ? sender : "") + " " + otpBody).toLowerCase(Locale.US);
        if (matchesAnySender(normalizedSender, safe.denySenders)) {
            return MobileAssistantSmsHelper.FilterDecision.DROP_DENY_SENDER;
        }
        if (matchesAnyKeyword(combinedLower, safe.denyKeywords)) {
            return MobileAssistantSmsHelper.FilterDecision.DROP_DENY_KEYWORD;
        }
        if (matchesAnyApp(appName, packageName, safe.denyApps)) {
            return MobileAssistantSmsHelper.FilterDecision.DROP_DENY_APP;
        }
        if (MobileAssistantSmsHelper.FILTER_MODE_WHITELIST.equals(safe.filterMode)) {
            boolean hasAnyAllow = !safe.allowSenders.isEmpty()
                    || !safe.allowKeywords.isEmpty()
                    || !safe.allowApps.isEmpty();
            if (!hasAnyAllow) {
                return MobileAssistantSmsHelper.FilterDecision.DROP_NOT_ALLOWED;
            }
            if (matchesAnySender(normalizedSender, safe.allowSenders)
                    || matchesAnyKeyword(combinedLower, safe.allowKeywords)
                    || matchesAnyApp(appName, packageName, safe.allowApps)) {
                return MobileAssistantSmsHelper.FilterDecision.ALLOW;
            }
            return MobileAssistantSmsHelper.FilterDecision.DROP_NOT_ALLOWED;
        }
        return MobileAssistantSmsHelper.FilterDecision.ALLOW;
    }

    static boolean isLikelyOtpSms(@Nullable String sender, @Nullable String body) {
        String s = sender != null ? sender : "";
        String b = body != null ? body : "";
        String combined = (s + " " + b).trim();
        if (combined.isEmpty()) return false;
        if (AUTH_OTP_CN_JA_KO_PATTERN.matcher(combined).find()) {
            return true;
        }
        if (AUTH_OTP_EN_PATTERN.matcher(combined).find()) {
            return true;
        }
        if (PARCEL_PICKUP_PATTERN.matcher(combined).find()) {
            return false;
        }
        return GENERIC_EN_CODE_PATTERN.matcher(combined).find();
    }

    /**
     * Reassembles multi-part SMS PDU fragments grouped by originating address while
     * preserving FULL untruncated sender and body so local filter rules evaluate the
     * complete text before any wire-length truncation is applied.
     */
    static List<MobileAssistantSmsHelper.SmsMessageRecord> reassembleMultipartSms(
            @Nullable List<MobileAssistantSmsHelper.SmsPduPart> parts) {
        List<MobileAssistantSmsHelper.SmsMessageRecord> out = new ArrayList<>();
        if (parts == null || parts.isEmpty()) return out;

        final class Acc {
            final String sender;
            final StringBuilder body = new StringBuilder();
            long timestampMs = 0L;

            Acc(String sender) {
                this.sender = sender;
            }
        }

        Map<String, Acc> grouped = new LinkedHashMap<>();
        for (MobileAssistantSmsHelper.SmsPduPart part : parts) {
            if (part == null) continue;
            String rawSender = part.sender != null && !part.sender.trim().isEmpty()
                    ? part.sender.trim()
                    : "unknown";
            Acc acc = grouped.get(rawSender);
            if (acc == null) {
                acc = new Acc(rawSender);
                grouped.put(rawSender, acc);
            }
            if (part.body != null) {
                acc.body.append(part.body);
            }
            if (part.timestampMs > 0L && (acc.timestampMs == 0L || part.timestampMs < acc.timestampMs)) {
                acc.timestampMs = part.timestampMs;
            }
        }

        long fallbackNow = System.currentTimeMillis();
        for (Acc acc : grouped.values()) {
            String fullBody = acc.body.toString();
            long ts = acc.timestampMs > 0L ? acc.timestampMs : fallbackNow;
            String pduId = "pdu:" + sha256Prefix(acc.sender + "\0" + ts + "\0" + fullBody, 24);
            out.add(new MobileAssistantSmsHelper.SmsMessageRecord(0L, pduId, acc.sender, fullBody, ts));
        }
        return out;
    }

    /**
     * Checks whether a persisted inbox row corresponds to a received PDU record
     * using normalized sender equality, trimmed body equality, and a bounded
     * timestamp window to absorb carrier/device clock skew.
     */
    /**
     * Computes a non-reversible fingerprint for ACKed fallback push deduplication
     * using the same normalized sender and trimmed full body semantics as
     * {@link #recordMatchesPdu}. Never stores plaintext SMS content.
     */
    static String pushDedupFingerprint(@Nullable String sender, @Nullable String body) {
        String normSender = normalizeSender(sender);
        String trimmedBody = body != null ? body.trim() : "";
        if (normSender.isEmpty()) return "";
        return sha256Prefix(normSender + "\0" + trimmedBody, 24);
    }

    static boolean timestampsWithinMatchWindow(long tsA, long tsB) {
        if (tsA > 0L && tsB > 0L) {
            return Math.abs(tsA - tsB) <= PDU_INBOX_MATCH_WINDOW_MS;
        }
        return true;
    }

    static boolean recordMatchesPdu(
            @Nullable MobileAssistantSmsHelper.SmsMessageRecord inboxRow,
            @Nullable MobileAssistantSmsHelper.SmsMessageRecord pdu) {
        if (inboxRow == null || pdu == null) return false;
        String normRowSender = normalizeSender(inboxRow.sender);
        String normPduSender = normalizeSender(pdu.sender);
        if (normRowSender.isEmpty() || !normRowSender.equals(normPduSender)) {
            return false;
        }
        String rowBody = inboxRow.body != null ? inboxRow.body.trim() : "";
        String pduBody = pdu.body != null ? pdu.body.trim() : "";
        if (!rowBody.equals(pduBody)) {
            return false;
        }
        return timestampsWithinMatchWindow(inboxRow.receivedAtMs, pdu.receivedAtMs);
    }

    static MobileAssistantSmsHelper.SmsMessageRecord truncateRecordForWire(
            MobileAssistantSmsHelper.SmsMessageRecord rec) {
        String safeSender = truncateSafe(rec.sender, MobileAssistantSmsHelper.MAX_SENDER_CHARS);
        String safeBody = truncateSafe(rec.body, MobileAssistantSmsHelper.MAX_BODY_CHARS);
        if (safeSender.equals(rec.sender) && safeBody.equals(rec.body)) {
            return rec;
        }
        return new MobileAssistantSmsHelper.SmsMessageRecord(
                rec.id, rec.sourceMsgId, safeSender, safeBody, rec.receivedAtMs
        );
    }

    static String truncateSafe(@Nullable String value, int maxChars) {
        if (value == null) return "";
        if (value.length() <= maxChars) return value;
        int end = maxChars;
        if (end > 0 && Character.isHighSurrogate(value.charAt(end - 1))) {
            end -= 1;
        }
        return value.substring(0, Math.max(0, end));
    }

    static String sha256Prefix(String input, int hexLen) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(hexLen);
            for (int i = 0; i < digest.length && sb.length() < hexLen; i++) {
                sb.append(String.format(Locale.US, "%02x", digest[i] & 0xff));
            }
            return sb.length() > hexLen ? sb.substring(0, hexLen) : sb.toString();
        } catch (Exception ignored) {
            return Integer.toHexString(input.hashCode());
        }
    }
}
