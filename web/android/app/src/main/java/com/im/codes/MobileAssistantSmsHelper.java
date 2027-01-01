package com.im.codes;

import android.Manifest;
import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.Telephony;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * Read-only Android SMS helper providing:
 * <ul>
 *   <li>Unified on-device SMS filtering ({@link SmsFilterConfig}: {@code blockOtp},
 *       {@code denySenders}, {@code denyKeywords}, {@code filterMode} whitelist/blacklist,
 *       {@code allowSenders}, {@code allowKeywords}).</li>
 *   <li>On-device OTP classification (blocks auth/login/payment verification codes while preserving
 *       parcel pickup codes and normal bank transaction alerts).</li>
 *   <li>Multi-part PDU reassembly by originating address.</li>
 *   <li>On-demand bounded {@code sms.list} inbox queries within the 31.5 KiB payload cap.</li>
 *   <li>Best-effort filter refresh from {@code GET /api/mobile-assistant/sms/filter?deviceId=...}
 *       and incremental {@code _id}-cursor watermark sync to
 *       {@code POST /api/mobile-assistant/sms/ingest} with first-enable max-{@code _id} seeding
 *       and strict account isolation.</li>
 * </ul>
 */
public final class MobileAssistantSmsHelper {
    private static final String TAG = "MobileAssistantSms";

    public static final String SOURCE_ANDROID_PUSH = "android_push";
    public static final String SOURCE_ANDROID_PULL = "android_pull";
    public static final String FILTER_MODE_BLACKLIST = "blacklist";
    public static final String FILTER_MODE_WHITELIST = "whitelist";
    public static final int MAX_FILTER_LIST_ITEMS = 50;
    public static final int MAX_FILTER_ITEM_CHARS = 64;
    public static final int MAX_BODY_CHARS = 2_000;
    public static final int MAX_SENDER_CHARS = 128;
    public static final int MAX_BATCH_LIMIT = 50;
    public static final int MAX_SYNC_BATCHES_PER_WAKE = 10;
    private static final int HTTP_TIMEOUT_MS = 12_000;
    private static final int MAX_HTTP_RESPONSE_BYTES = 16 * 1024;
    private static final int MAX_SCAN_WINDOW = 200;

    private static final Object SYNC_LOCK = new Object();
    private static final ExecutorService SYNC_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-sms");
        t.setDaemon(true);
        return t;
    });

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

    private MobileAssistantSmsHelper() {}

    public enum FilterDecision {
        ALLOW,
        DROP_OTP,
        DROP_DENY_SENDER,
        DROP_DENY_KEYWORD,
        DROP_NOT_ALLOWED
    }

    /** Immutable value object mirroring the server SMS filter policy contract. */
    public static final class SmsFilterConfig {
        public final String filterMode;
        public final boolean blockOtp;
        public final List<String> allowSenders;
        public final List<String> allowKeywords;
        public final List<String> denySenders;
        public final List<String> denyKeywords;

        public SmsFilterConfig(
                @Nullable String filterMode,
                boolean blockOtp,
                @Nullable List<String> allowSenders,
                @Nullable List<String> allowKeywords,
                @Nullable List<String> denySenders,
                @Nullable List<String> denyKeywords) {
            this.filterMode = normalizeFilterMode(filterMode);
            this.blockOtp = blockOtp;
            this.allowSenders = sanitizeStringList(allowSenders);
            this.allowKeywords = sanitizeStringList(allowKeywords);
            this.denySenders = sanitizeStringList(denySenders);
            this.denyKeywords = sanitizeStringList(denyKeywords);
        }

        public static SmsFilterConfig defaultConfig() {
            return new SmsFilterConfig(
                    FILTER_MODE_BLACKLIST,
                    true,
                    Collections.emptyList(),
                    Collections.emptyList(),
                    Collections.emptyList(),
                    Collections.emptyList()
            );
        }

        public static String normalizeFilterMode(@Nullable String raw) {
            if (raw == null) return FILTER_MODE_BLACKLIST;
            String trimmed = raw.trim().toLowerCase(Locale.US);
            return FILTER_MODE_WHITELIST.equals(trimmed) ? FILTER_MODE_WHITELIST : FILTER_MODE_BLACKLIST;
        }

        public SmsFilterConfig withBlockOtp(boolean nextBlockOtp) {
            return new SmsFilterConfig(
                    filterMode,
                    nextBlockOtp,
                    allowSenders,
                    allowKeywords,
                    denySenders,
                    denyKeywords
            );
        }

        /** Merges partial option updates onto this config (null/absent fields stay unchanged). */
        public SmsFilterConfig mergeFromJson(@Nullable JSONObject patch) {
            if (patch == null) return this;
            String nextMode = patch.has("filterMode") && !patch.isNull("filterMode")
                    ? normalizeFilterMode(patch.optString("filterMode", filterMode))
                    : filterMode;
            boolean nextBlockOtp = blockOtp;
            if (patch.has("blockOtp") && !patch.isNull("blockOtp")) {
                Boolean parsed = MobileAssistantStore.strictBoolean(patch, "blockOtp");
                if (parsed != null) nextBlockOtp = parsed;
            }
            List<String> nextAllowSenders = patch.has("allowSenders") && !patch.isNull("allowSenders")
                    ? readStringArray(patch.optJSONArray("allowSenders"))
                    : allowSenders;
            List<String> nextAllowKeywords = patch.has("allowKeywords") && !patch.isNull("allowKeywords")
                    ? readStringArray(patch.optJSONArray("allowKeywords"))
                    : allowKeywords;
            List<String> nextDenySenders = patch.has("denySenders") && !patch.isNull("denySenders")
                    ? readStringArray(patch.optJSONArray("denySenders"))
                    : denySenders;
            List<String> nextDenyKeywords = patch.has("denyKeywords") && !patch.isNull("denyKeywords")
                    ? readStringArray(patch.optJSONArray("denyKeywords"))
                    : denyKeywords;
            return new SmsFilterConfig(
                    nextMode,
                    nextBlockOtp,
                    nextAllowSenders,
                    nextAllowKeywords,
                    nextDenySenders,
                    nextDenyKeywords
            );
        }

        public static SmsFilterConfig fromJson(@Nullable JSONObject obj) {
            return defaultConfig().mergeFromJson(obj);
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("filterMode", filterMode);
                obj.put("blockOtp", blockOtp);
                obj.put("allowSenders", toJsonArray(allowSenders));
                obj.put("allowKeywords", toJsonArray(allowKeywords));
                obj.put("denySenders", toJsonArray(denySenders));
                obj.put("denyKeywords", toJsonArray(denyKeywords));
            } catch (JSONException ignored) {
            }
            return obj;
        }

        private static List<String> sanitizeStringList(@Nullable List<String> raw) {
            if (raw == null || raw.isEmpty()) return Collections.emptyList();
            Set<String> dedup = new LinkedHashSet<>();
            for (String item : raw) {
                if (dedup.size() >= MAX_FILTER_LIST_ITEMS) break;
                if (item == null) continue;
                String trimmed = truncateSafe(item.trim(), MAX_FILTER_ITEM_CHARS).trim();
                if (!trimmed.isEmpty()) {
                    dedup.add(trimmed);
                }
            }
            return Collections.unmodifiableList(new ArrayList<>(dedup));
        }

        private static List<String> readStringArray(@Nullable JSONArray arr) {
            if (arr == null) return Collections.emptyList();
            List<String> out = new ArrayList<>();
            for (int i = 0; i < arr.length() && out.size() < MAX_FILTER_LIST_ITEMS * 2; i++) {
                Object raw = arr.opt(i);
                if (raw instanceof String) {
                    out.add((String) raw);
                }
            }
            return out;
        }

        private static JSONArray toJsonArray(List<String> list) {
            JSONArray arr = new JSONArray();
            for (String item : list) {
                arr.put(item);
            }
            return arr;
        }
    }

    public static final class SmsPduPart {
        @Nullable public final String sender;
        @Nullable public final String body;
        public final long timestampMs;

        public SmsPduPart(@Nullable String sender, @Nullable String body, long timestampMs) {
            this.sender = sender;
            this.body = body;
            this.timestampMs = timestampMs;
        }
    }

    public static final class SmsMessageRecord {
        public final long id;
        public final String sourceMsgId;
        public final String sender;
        public final String body;
        public final long receivedAtMs;

        public SmsMessageRecord(long id, String sourceMsgId, String sender, String body, long receivedAtMs) {
            this.id = id;
            this.sourceMsgId = sourceMsgId;
            this.sender = sender;
            this.body = body;
            this.receivedAtMs = receivedAtMs;
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("sourceMsgId", sourceMsgId);
                obj.put("sender", sender);
                obj.put("body", body);
                obj.put("receivedAtMs", receivedAtMs);
            } catch (JSONException ignored) {
            }
            return obj;
        }
    }

    public interface SmsInboxSource {
        /** Returns current maximum inbox `_id` (`0` if empty), or `-1` if unavailable. */
        long getMaxInboxId();

        /**
         * Reads inbox rows matching optional filters.
         * Implementations return rows ordered by `_id` ascending when {@code ascending} is true,
         * or descending when false, capped at {@code maxScanLimit}.
         */
        List<SmsMessageRecord> queryInbox(
                @Nullable Long sinceId,
                @Nullable Long sinceMs,
                @Nullable Long untilMs,
                @Nullable String senderFilter,
                @Nullable String queryFilter,
                int maxScanLimit,
                boolean ascending
        );
    }

    public interface SmsIngestTransport {
        MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) throws Exception;

        /** Best-effort GET for filter refresh; default returns 404 so existing callers keep working. */
        default MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) throws Exception {
            return new MobileAssistantBackgroundRunner.HttpResponse(404, "");
        }
    }

    public static final class SmsSyncResult {
        public final boolean ok;
        public final boolean seededInitialWatermark;
        public final int accepted;
        public final int duplicates;
        public final int filteredOtp;
        public final int filteredByFilter;
        public final long lastSyncedSmsId;
        @Nullable public final String errorCode;
        @Nullable public final String errorMessage;

        private SmsSyncResult(
                boolean ok,
                boolean seededInitialWatermark,
                int accepted,
                int duplicates,
                int filteredOtp,
                int filteredByFilter,
                long lastSyncedSmsId,
                @Nullable String errorCode,
                @Nullable String errorMessage) {
            this.ok = ok;
            this.seededInitialWatermark = seededInitialWatermark;
            this.accepted = accepted;
            this.duplicates = duplicates;
            this.filteredOtp = filteredOtp;
            this.filteredByFilter = filteredByFilter;
            this.lastSyncedSmsId = lastSyncedSmsId;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }

        static SmsSyncResult ok(
                boolean seeded,
                int accepted,
                int duplicates,
                int filteredOtp,
                int filteredByFilter,
                long lastSyncedSmsId) {
            return new SmsSyncResult(true, seeded, accepted, duplicates, filteredOtp, filteredByFilter, lastSyncedSmsId, null, null);
        }

        static SmsSyncResult error(String code, @Nullable String msg, long lastSyncedSmsId) {
            return new SmsSyncResult(false, false, 0, 0, 0, 0, lastSyncedSmsId, code, msg);
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("ok", ok);
                obj.put("accepted", accepted);
                obj.put("duplicates", duplicates);
                obj.put("filteredOtp", filteredOtp);
                obj.put("filteredByFilter", filteredByFilter);
                obj.put("lastSyncedSmsId", lastSyncedSmsId);
                if (seededInitialWatermark) obj.put("seeded", true);
                if (errorCode != null) obj.put("errorCode", errorCode);
                if (errorMessage != null) obj.put("errorMessage", errorMessage);
            } catch (JSONException ignored) {
            }
            return obj;
        }
    }

    // ── Permissions ──────────────────────────────────────────────────────────

    public static boolean hasSmsReadPermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean hasSmsReceivePermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.RECEIVE_SMS)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean hasSmsPermission(Context context) {
        return hasSmsReadPermission(context) && hasSmsReceivePermission(context);
    }

    // ── Unified Filter Evaluation & OTP Classification ───────────────────────

    /** Normalizes a phone number or sender ID (strips whitespace/hyphens/parens and +86/86 prefix). */
    public static String normalizeSender(@Nullable String raw) {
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

    /**
     * Evaluates an SMS against the unified on-device filter policy.
     * Strict precedence:
     * <ol>
     *   <li>{@code blockOtp && isLikelyOtpSms} -&gt; {@link FilterDecision#DROP_OTP}</li>
     *   <li>{@code denySenders} match -&gt; {@link FilterDecision#DROP_DENY_SENDER}</li>
     *   <li>{@code denyKeywords} match -&gt; {@link FilterDecision#DROP_DENY_KEYWORD}</li>
     *   <li>If {@code filterMode == "whitelist"}: require {@code allowSenders} or
     *       {@code allowKeywords} match (empty allowlist fails closed!) -&gt;
     *       else {@link FilterDecision#DROP_NOT_ALLOWED}</li>
     *   <li>Otherwise -&gt; {@link FilterDecision#ALLOW}</li>
     * </ol>
     */
    public static FilterDecision evaluateSmsFilter(
            @Nullable String sender,
            @Nullable String body,
            @Nullable SmsFilterConfig config) {
        SmsFilterConfig safe = config != null ? config : SmsFilterConfig.defaultConfig();
        if (safe.blockOtp && isLikelyOtpSms(sender, body)) {
            return FilterDecision.DROP_OTP;
        }
        String normalizedSender = normalizeSender(sender);
        String combinedLower = ((sender != null ? sender : "") + " " + (body != null ? body : "")).toLowerCase(Locale.US);
        if (matchesAnySender(normalizedSender, safe.denySenders)) {
            return FilterDecision.DROP_DENY_SENDER;
        }
        if (matchesAnyKeyword(combinedLower, safe.denyKeywords)) {
            return FilterDecision.DROP_DENY_KEYWORD;
        }
        if (FILTER_MODE_WHITELIST.equals(safe.filterMode)) {
            if (matchesAnySender(normalizedSender, safe.allowSenders)
                    || matchesAnyKeyword(combinedLower, safe.allowKeywords)) {
                return FilterDecision.ALLOW;
            }
            return FilterDecision.DROP_NOT_ALLOWED;
        }
        return FilterDecision.ALLOW;
    }

    /**
     * Classifies whether an SMS is likely a login/auth/payment OTP verification code.
     * Explicit auth/OTP wording always blocks (even when mixed with parcel or bank text).
     * Parcel pickup codes (`取件码`, `提货码`, `pickup code`, etc.) and normal bank
     * transaction notifications pass through cleanly.
     */
    public static boolean isLikelyOtpSms(@Nullable String sender, @Nullable String body) {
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
     * preserving order of appearance and earliest positive arrival timestamp.
     */
    public static List<SmsMessageRecord> reassembleMultipartSms(@Nullable List<SmsPduPart> parts) {
        List<SmsMessageRecord> out = new ArrayList<>();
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
        for (SmsPduPart part : parts) {
            if (part == null) continue;
            String normalizedSender = truncateSafe(
                    part.sender != null && !part.sender.trim().isEmpty() ? part.sender.trim() : "unknown",
                    MAX_SENDER_CHARS
            );
            Acc acc = grouped.get(normalizedSender);
            if (acc == null) {
                acc = new Acc(normalizedSender);
                grouped.put(normalizedSender, acc);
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
            String fullBody = truncateSafe(acc.body.toString(), MAX_BODY_CHARS);
            long ts = acc.timestampMs > 0L ? acc.timestampMs : fallbackNow;
            String pduId = "pdu:" + sha256Prefix(acc.sender + "\0" + ts + "\0" + fullBody, 24);
            out.add(new SmsMessageRecord(0L, pduId, acc.sender, fullBody, ts));
        }
        return out;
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

    private static String sha256Prefix(String input, int hexLen) {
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

    // ── On-Demand `sms.list` Query ───────────────────────────────────────────

    public static JSONObject listSms(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!hasSmsReadPermission(context)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "SMS read permission not granted."
            );
        }
        return listSms(store, new ContentResolverSmsInboxSource(context), payload, expectedScope, expectedGen);
    }

    public static JSONObject listSms(
            MobileAssistantStore store,
            SmsInboxSource source,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before reading SMS."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "SMS capability is turned off."
            );
        }

        Long sinceId = null;
        if (payload != null && payload.has("sinceId") && !payload.isNull("sinceId")) {
            sinceId = parseNonNegativeId(payload.opt("sinceId"));
            if (sinceId == null) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_PAYLOAD,
                        "Invalid sinceId."
                );
            }
        }
        Long sinceMs = null;
        if (payload != null && payload.has("sinceMs") && !payload.isNull("sinceMs")) {
            sinceMs = MobileAssistantStore.strictLong(payload, "sinceMs");
            if (sinceMs == null || sinceMs < 0L) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_PAYLOAD,
                        "Invalid sinceMs."
                );
            }
        }
        Long untilMs = null;
        if (payload != null && payload.has("untilMs") && !payload.isNull("untilMs")) {
            untilMs = MobileAssistantStore.strictLong(payload, "untilMs");
            if (untilMs == null || untilMs < 0L) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_PAYLOAD,
                        "Invalid untilMs."
                );
            }
        }
        if (sinceMs != null && untilMs != null && sinceMs > untilMs) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_PAYLOAD,
                    "sinceMs cannot exceed untilMs."
            );
        }
        boolean requestedIncludeOtp = false;
        if (payload != null && payload.has("includeOtp") && !payload.isNull("includeOtp")) {
            Boolean parsed = MobileAssistantStore.strictBoolean(payload, "includeOtp");
            if (parsed == null) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_PAYLOAD,
                        "Invalid includeOtp."
                );
            }
            requestedIncludeOtp = parsed;
        }
        String senderFilter = normalizeFilter(MobileAssistantStore.sanitizeText(payload, "sender", MAX_SENDER_CHARS));
        String queryFilter = normalizeFilter(MobileAssistantStore.sanitizeText(payload, "query", 200));
        int limit = MobileAssistantStore.clampListLimit(payload);
        boolean ascending = (sinceId != null);

        SmsFilterConfig deviceFilter = store.getSmsFilterConfig(expectedScope, expectedGen);
        // On-device OTP shield can NEVER be bypassed by caller passing includeOtp=true.
        SmsFilterConfig effectiveFilter = (deviceFilter.blockOtp || !requestedIncludeOtp)
                ? deviceFilter.withBlockOtp(true)
                : deviceFilter.withBlockOtp(false);

        int scanLimit = Math.min(MAX_SCAN_WINDOW, Math.max(limit * 4, MAX_BATCH_LIMIT));
        List<SmsMessageRecord> scanned;
        try {
            scanned = source.queryInbox(sinceId, sinceMs, untilMs, senderFilter, queryFilter, scanLimit, ascending);
        } catch (Throwable t) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_EXECUTION_FAILED,
                    "Unable to query SMS inbox."
            );
        }
        if (scanned == null) {
            scanned = new ArrayList<>();
        }

        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed while reading SMS."
            );
        }

        List<SmsMessageRecord> kept = new ArrayList<>();
        int filteredOtpCount = 0;
        int filteredByFilterCount = 0;
        long maxScannedId = -1L;
        boolean truncated = false;

        for (int i = 0; i < scanned.size(); i++) {
            SmsMessageRecord msg = scanned.get(i);
            if (msg == null) continue;
            if (!matchesFilters(msg, sinceId, sinceMs, untilMs, senderFilter, queryFilter)) {
                continue;
            }
            if (kept.size() >= limit) {
                truncated = true;
                break;
            }
            if (msg.id > maxScannedId) {
                maxScannedId = msg.id;
            }
            FilterDecision decision = evaluateSmsFilter(msg.sender, msg.body, effectiveFilter);
            if (decision == FilterDecision.DROP_OTP) {
                filteredOtpCount++;
                continue;
            }
            if (decision != FilterDecision.ALLOW) {
                filteredByFilterCount++;
                continue;
            }
            kept.add(msg);
        }
        if (!truncated && scanned.size() >= scanLimit) {
            truncated = true;
        }

        return MobileAssistantStore.okResult(
                fitSmsListResult(kept, maxScannedId, truncated, filteredOtpCount, filteredByFilterCount, ascending)
        );
    }

    static JSONObject fitSmsListResult(
            List<SmsMessageRecord> messages,
            long maxScannedId,
            boolean truncated,
            int filteredOtpCount,
            int filteredByFilterCount,
            boolean ascending) {
        List<SmsMessageRecord> working = new ArrayList<>(messages);
        boolean didTruncate = truncated;
        long effectiveMaxId = maxScannedId;

        JSONObject candidate = buildSmsListPayload(working, effectiveMaxId, didTruncate, filteredOtpCount, filteredByFilterCount);
        if (MobileAssistantStore.encodedBytes(candidate) <= MobileAssistantStore.SAFE_RESULT_BYTES) {
            return candidate;
        }

        // Trim trailing entries until UTF-8 payload fits strictly within SAFE_RESULT_BYTES.
        didTruncate = true;
        while (!working.isEmpty()) {
            working.remove(working.size() - 1);
            if (ascending) {
                // Keep cursor anchored to last delivered row so dropped rows are re-fetched next page.
                effectiveMaxId = working.isEmpty() ? -1L : working.get(working.size() - 1).id;
            }
            candidate = buildSmsListPayload(working, effectiveMaxId, true, filteredOtpCount, filteredByFilterCount);
            if (MobileAssistantStore.encodedBytes(candidate) <= MobileAssistantStore.SAFE_RESULT_BYTES) {
                return candidate;
            }
        }
        return buildSmsListPayload(working, ascending ? -1L : effectiveMaxId, didTruncate, filteredOtpCount, filteredByFilterCount);
    }

    private static JSONObject buildSmsListPayload(
            List<SmsMessageRecord> messages,
            long maxSourceId,
            boolean truncated,
            int filteredOtpCount,
            int filteredByFilterCount) {
        JSONArray arr = new JSONArray();
        for (SmsMessageRecord m : messages) {
            arr.put(m.toJson());
        }
        JSONObject data = new JSONObject();
        try {
            data.put("messages", arr);
            data.put("maxSourceId", maxSourceId >= 0L ? Long.toString(maxSourceId) : JSONObject.NULL);
            data.put("truncated", truncated);
            data.put("filteredOtpCount", filteredOtpCount);
            data.put("filteredByFilterCount", filteredByFilterCount);
        } catch (JSONException ignored) {
        }
        return data;
    }

    @Nullable
    static Long parseNonNegativeId(@Nullable Object raw) {
        if (raw == null || raw == JSONObject.NULL || raw instanceof Boolean) return null;
        if (raw instanceof String) {
            String trimmed = ((String) raw).trim();
            if (trimmed.isEmpty() || !trimmed.matches("^\\d{1,19}$")) return null;
            try {
                long v = Long.parseLong(trimmed);
                return v >= 0L ? v : null;
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        Long v = MobileAssistantStore.strictLongFromValue(raw);
        return (v != null && v >= 0L) ? v : null;
    }

    @Nullable
    private static String normalizeFilter(@Nullable String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim().toLowerCase(Locale.US);
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static boolean matchesFilters(
            SmsMessageRecord msg,
            @Nullable Long sinceId,
            @Nullable Long sinceMs,
            @Nullable Long untilMs,
            @Nullable String senderFilter,
            @Nullable String queryFilter) {
        if (sinceId != null && msg.id <= sinceId) return false;
        if (sinceMs != null && msg.receivedAtMs < sinceMs) return false;
        if (untilMs != null && msg.receivedAtMs > untilMs) return false;
        if (senderFilter != null) {
            String normSender = normalizeSender(msg.sender);
            String normFilter = normalizeSender(senderFilter);
            if (!msg.sender.toLowerCase(Locale.US).contains(senderFilter)
                    && (normFilter.isEmpty() || !normSender.contains(normFilter))) {
                return false;
            }
        }
        if (queryFilter != null) {
            String senderLower = msg.sender.toLowerCase(Locale.US);
            String bodyLower = msg.body.toLowerCase(Locale.US);
            if (!senderLower.contains(queryFilter) && !bodyLower.contains(queryFilter)) {
                return false;
            }
        }
        return true;
    }

    // ── Best-Effort Filter Pull From Server ──────────────────────────────────

    /**
     * Pulls the latest SMS filter policy from {@code GET /api/mobile-assistant/sms/filter?deviceId=...}.
     * Silently retains the existing local filter on older servers (404), network failures,
     * malformed payloads, or account switches.
     */
    public static boolean refreshFilterFromServerIfPossible(
            MobileAssistantStore store,
            SmsIngestTransport transport,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) return false;
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null || expectedScope == null || !expectedScope.equals(auth.scopeKey())) {
            return false;
        }
        try {
            String encodedDeviceId = URLEncoder.encode(store.getDeviceId(), StandardCharsets.UTF_8.name());
            String url = auth.serverUrl + "/api/mobile-assistant/sms/filter?deviceId=" + encodedDeviceId;
            MobileAssistantBackgroundRunner.HttpResponse resp = transport.get(url, auth.apiKey);
            if (resp == null || resp.statusCode < 200 || resp.statusCode >= 300) {
                return false;
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return false;
            }
            JSONObject root = new JSONObject(resp.body);
            if (!root.optBoolean("ok", false)) return false;
            JSONObject filterObj = root.optJSONObject("filter");
            if (filterObj == null) return false;
            SmsFilterConfig pulled = SmsFilterConfig.fromJson(filterObj);
            return store.setSmsFilterScoped(pulled, expectedScope, expectedGen);
        } catch (Throwable t) {
            logDebug("SMS filter refresh skipped", t);
            return false;
        }
    }

    // ── Watermark Seeding & Incremental Sync ─────────────────────────────────

    public static void seedInitialWatermarkIfUnsetAsync(Context context) {
        if (context == null) return;
        final Context appCtx = context.getApplicationContext();
        SYNC_EXECUTOR.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(appCtx);
            long gen = store.currentAccountGeneration();
            MobileAssistantStore.AuthCredentials auth = store.loadAuth();
            if (auth == null || !hasSmsReadPermission(appCtx)) return;
            seedInitialWatermarkIfUnset(store, new ContentResolverSmsInboxSource(appCtx), auth.scopeKey(), gen);
        });
    }

    public static long seedInitialWatermarkIfUnset(
            MobileAssistantStore store,
            SmsInboxSource source,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) return -1L;
        long existing = store.getLastSyncedSmsId(expectedScope, expectedGen);
        if (existing >= 0L) return existing;
        long maxId;
        try {
            maxId = source.getMaxInboxId();
        } catch (Throwable ignored) {
            return -1L;
        }
        if (maxId < 0L) return -1L;
        return store.seedLastSyncedSmsIdIfUnset(maxId, expectedScope, expectedGen);
    }

    public static void syncIncrementalToServerAsync(Context context, String sourceTag) {
        if (context == null) return;
        final Context appCtx = context.getApplicationContext();
        SYNC_EXECUTOR.execute(() -> syncIncrementalToServer(appCtx, new MobileAssistantStore(appCtx), sourceTag));
    }

    public static SmsSyncResult syncIncrementalToServer(
            Context context,
            MobileAssistantStore store,
            String sourceTag) {
        if (!hasSmsReadPermission(context)) {
            return SmsSyncResult.error(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "SMS read permission not granted.",
                    store.getLastSyncedSmsId()
            );
        }
        long gen = store.currentAccountGeneration();
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null) {
            return SmsSyncResult.error(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "No active account.",
                    -1L
            );
        }
        String deviceName = resolveEffectiveDeviceName(store);
        return syncIncrementalToServer(
                store,
                new ContentResolverSmsInboxSource(context),
                new DefaultSmsIngestTransport(),
                sourceTag,
                deviceName,
                auth.scopeKey(),
                gen
        );
    }

    public static SmsSyncResult syncIncrementalToServer(
            MobileAssistantStore store,
            SmsInboxSource source,
            SmsIngestTransport transport,
            String sourceTag,
            String deviceName,
            @Nullable String expectedScope,
            long expectedGen) {
        synchronized (SYNC_LOCK) {
            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.", -1L);
            }
            if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                return SmsSyncResult.error(
                        MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                        "SMS capability is turned off.",
                        store.getLastSyncedSmsId(expectedScope, expectedGen)
                );
            }
            MobileAssistantStore.AuthCredentials auth = store.loadAuth();
            if (auth == null || expectedScope == null || !expectedScope.equals(auth.scopeKey())) {
                return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.", -1L);
            }

            // Best-effort refresh from server so Web/desktop filter edits take effect before syncing.
            refreshFilterFromServerIfPossible(store, transport, expectedScope, expectedGen);

            if (!store.isAccountMatching(expectedScope, expectedGen)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account or capability changed.", -1L);
            }

            long lastId = store.getLastSyncedSmsId(expectedScope, expectedGen);
            if (lastId < 0L) {
                // First enable / post-clearAuth: seed watermark to current max _id instead of bulk-uploading history.
                long maxId;
                try {
                    maxId = source.getMaxInboxId();
                } catch (Throwable t) {
                    return SmsSyncResult.error(MobileAssistantStore.ERROR_EXECUTION_FAILED, "SMS provider unavailable.", -1L);
                }
                if (maxId < 0L) {
                    return SmsSyncResult.error(MobileAssistantStore.ERROR_EXECUTION_FAILED, "SMS provider unavailable.", -1L);
                }
                long seeded = store.seedLastSyncedSmsIdIfUnset(maxId, expectedScope, expectedGen);
                if (seeded < 0L) {
                    return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed during seeding.", -1L);
                }
                return SmsSyncResult.ok(true, 0, 0, 0, 0, seeded);
            }

            int totalAccepted = 0;
            int totalDuplicates = 0;
            int totalFilteredOtp = 0;
            int totalFilteredByFilter = 0;
            String safeSource = SOURCE_ANDROID_PUSH.equals(sourceTag) ? SOURCE_ANDROID_PUSH : SOURCE_ANDROID_PULL;

            for (int batchIdx = 0; batchIdx < MAX_SYNC_BATCHES_PER_WAKE; batchIdx++) {
                if (!store.isAccountMatching(expectedScope, expectedGen)
                        || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                    return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account or capability changed.", lastId);
                }
                List<SmsMessageRecord> batch;
                try {
                    batch = source.queryInbox(lastId, null, null, null, null, MAX_BATCH_LIMIT, true);
                } catch (Throwable t) {
                    return SmsSyncResult.error(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Unable to query SMS inbox.", lastId);
                }
                if (batch == null || batch.isEmpty()) {
                    break;
                }

                SmsFilterConfig filterConfig = store.getSmsFilterConfig(expectedScope, expectedGen);
                List<SmsMessageRecord> toUpload = new ArrayList<>();
                int batchFilteredOtp = 0;
                int batchFilteredByFilter = 0;
                long batchMaxId = lastId;
                for (SmsMessageRecord msg : batch) {
                    if (msg == null || msg.id <= lastId) continue;
                    if (msg.id > batchMaxId) batchMaxId = msg.id;
                    FilterDecision decision = evaluateSmsFilter(msg.sender, msg.body, filterConfig);
                    if (decision == FilterDecision.DROP_OTP) {
                        batchFilteredOtp++;
                        continue;
                    }
                    if (decision != FilterDecision.ALLOW) {
                        batchFilteredByFilter++;
                        continue;
                    }
                    toUpload.add(msg);
                }

                if (!toUpload.isEmpty()) {
                    IngestPostResult post = postIngestBatch(
                            store, transport, safeSource, deviceName, filterConfig.blockOtp, toUpload, expectedScope, expectedGen
                    );
                    if (!post.ok) {
                        return SmsSyncResult.error(post.errorCode, post.errorMessage, lastId);
                    }
                    totalAccepted += post.accepted;
                    totalDuplicates += post.duplicates;
                } else if (!store.isAccountMatching(expectedScope, expectedGen)) {
                    return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed during sync.", lastId);
                }

                totalFilteredOtp += batchFilteredOtp;
                totalFilteredByFilter += batchFilteredByFilter;
                if (batchMaxId > lastId) {
                    if (!store.advanceLastSyncedSmsId(batchMaxId, expectedScope, expectedGen)) {
                        return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed before watermark advance.", lastId);
                    }
                    lastId = batchMaxId;
                }
                if (batch.size() < MAX_BATCH_LIMIT) {
                    break;
                }
            }

            return SmsSyncResult.ok(false, totalAccepted, totalDuplicates, totalFilteredOtp, totalFilteredByFilter, lastId);
        }
    }

    /**
     * Uploads directly reassembled PDU messages from {@link MobileAssistantSmsReceiver}
     * without modifying the inbox {@code _id} watermark.
     */
    public static SmsSyncResult ingestPushMessages(
            MobileAssistantStore store,
            SmsIngestTransport transport,
            String deviceName,
            @Nullable List<SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.", -1L);
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
            return SmsSyncResult.error(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "SMS capability is turned off.",
                    store.getLastSyncedSmsId(expectedScope, expectedGen)
            );
        }
        long currentWatermark = store.getLastSyncedSmsId(expectedScope, expectedGen);
        if (messages == null || messages.isEmpty()) {
            return SmsSyncResult.ok(false, 0, 0, 0, 0, currentWatermark);
        }
        SmsFilterConfig filterConfig = store.getSmsFilterConfig(expectedScope, expectedGen);
        List<SmsMessageRecord> toUpload = new ArrayList<>();
        int filteredOtp = 0;
        int filteredByFilter = 0;
        for (SmsMessageRecord msg : messages) {
            if (msg == null) continue;
            FilterDecision decision = evaluateSmsFilter(msg.sender, msg.body, filterConfig);
            if (decision == FilterDecision.DROP_OTP) {
                filteredOtp++;
                continue;
            }
            if (decision != FilterDecision.ALLOW) {
                filteredByFilter++;
                continue;
            }
            toUpload.add(msg);
        }
        if (toUpload.isEmpty()) {
            return SmsSyncResult.ok(false, 0, 0, filteredOtp, filteredByFilter, currentWatermark);
        }
        IngestPostResult post = postIngestBatch(
                store, transport, SOURCE_ANDROID_PUSH, deviceName, filterConfig.blockOtp, toUpload, expectedScope, expectedGen
        );
        if (!post.ok) {
            return SmsSyncResult.error(post.errorCode, post.errorMessage, currentWatermark);
        }
        return SmsSyncResult.ok(false, post.accepted, post.duplicates, filteredOtp, filteredByFilter, currentWatermark);
    }

    public static SmsSyncResult ingestPushMessages(
            Context context,
            MobileAssistantStore store,
            List<SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen) {
        return ingestPushMessages(
                store,
                new DefaultSmsIngestTransport(),
                resolveEffectiveDeviceName(store),
                messages,
                expectedScope,
                expectedGen
        );
    }

    private static final class IngestPostResult {
        final boolean ok;
        final int accepted;
        final int duplicates;
        @Nullable final String errorCode;
        @Nullable final String errorMessage;

        IngestPostResult(boolean ok, int accepted, int duplicates, @Nullable String errorCode, @Nullable String errorMessage) {
            this.ok = ok;
            this.accepted = accepted;
            this.duplicates = duplicates;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }
    }

    private static IngestPostResult postIngestBatch(
            MobileAssistantStore store,
            SmsIngestTransport transport,
            String source,
            String deviceName,
            boolean blockOtp,
            List<SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
            return new IngestPostResult(false, 0, 0, MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed before upload.");
        }
        MobileAssistantStore.AuthCredentials liveAuth = store.loadAuth();
        if (liveAuth == null || expectedScope == null || !expectedScope.equals(liveAuth.scopeKey())) {
            return new IngestPostResult(false, 0, 0, MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.");
        }

        JSONObject body = new JSONObject();
        JSONArray arr = new JSONArray();
        for (SmsMessageRecord m : messages) {
            arr.put(m.toJson());
        }
        try {
            body.put("deviceId", store.getDeviceId());
            body.put("deviceName", deviceName);
            body.put("source", source);
            body.put("blockOtp", blockOtp);
            body.put("messages", arr);
        } catch (JSONException e) {
            return new IngestPostResult(false, 0, 0, MobileAssistantStore.ERROR_EXECUTION_FAILED, e.getMessage());
        }

        String url = liveAuth.serverUrl + "/api/mobile-assistant/sms/ingest";
        MobileAssistantBackgroundRunner.HttpResponse resp;
        try {
            resp = transport.post(url, liveAuth.apiKey, body.toString());
        } catch (Throwable t) {
            logWarn("SMS ingest upload failed", t);
            return new IngestPostResult(false, 0, 0, MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
        }

        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return new IngestPostResult(false, 0, 0, MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed during upload.");
        }
        if (resp == null || resp.statusCode < 200 || resp.statusCode >= 300) {
            int code = resp != null ? resp.statusCode : 0;
            return new IngestPostResult(false, 0, 0, MobileAssistantStore.ERROR_EXECUTION_FAILED, "HTTP " + code);
        }

        int accepted = messages.size();
        int duplicates = 0;
        if (resp.body != null && !resp.body.trim().isEmpty()) {
            try {
                JSONObject json = new JSONObject(resp.body);
                if (json.has("accepted")) accepted = Math.max(0, json.optInt("accepted", accepted));
                if (json.has("duplicates")) duplicates = Math.max(0, json.optInt("duplicates", 0));
            } catch (JSONException ignored) {
            }
        }
        return new IngestPostResult(true, accepted, duplicates, null, null);
    }

    static String resolveEffectiveDeviceName(MobileAssistantStore store) {
        String custom = store.getCustomDeviceName();
        if (custom != null) return custom;
        return MobileAssistantPlugin.resolveDefaultDeviceName(Build.MANUFACTURER, Build.MODEL);
    }

    private static void logDebug(String msg, @Nullable Throwable t) {
        try {
            Log.d(TAG, msg, t);
        } catch (Throwable ignored) {
            // Safe no-op in pure JVM unit tests where android.util.Log is unmocked.
        }
    }

    private static void logWarn(String msg, @Nullable Throwable t) {
        try {
            Log.w(TAG, msg, t);
        } catch (Throwable ignored) {
            // Safe no-op in pure JVM unit tests where android.util.Log is unmocked.
        }
    }

    // ── Android ContentResolver & HTTP Implementations ───────────────────────

    static final class ContentResolverSmsInboxSource implements SmsInboxSource {
        private final Context context;

        ContentResolverSmsInboxSource(Context context) {
            this.context = context.getApplicationContext();
        }

        @Override
        public long getMaxInboxId() {
            if (!hasSmsReadPermission(context)) return -1L;
            ContentResolver cr = context.getContentResolver();
            if (cr == null) return -1L;
            Uri uri = Telephony.Sms.Inbox.CONTENT_URI;
            String[] projection = { Telephony.Sms._ID };
            try (Cursor c = cr.query(uri, projection, null, null, Telephony.Sms._ID + " DESC LIMIT 1")) {
                if (c == null) return -1L;
                if (!c.moveToFirst()) return 0L;
                return Math.max(0L, c.getLong(0));
            } catch (Throwable t) {
                // Retry without inline LIMIT clause for providers that reject SQL LIMIT in sortOrder.
                try (Cursor c = cr.query(uri, projection, null, null, Telephony.Sms._ID + " DESC")) {
                    if (c == null) return -1L;
                    if (!c.moveToFirst()) return 0L;
                    return Math.max(0L, c.getLong(0));
                } catch (Throwable ignored) {
                    logDebug("SMS inbox unavailable", t);
                    return -1L;
                }
            }
        }

        @Override
        public List<SmsMessageRecord> queryInbox(
                @Nullable Long sinceId,
                @Nullable Long sinceMs,
                @Nullable Long untilMs,
                @Nullable String senderFilter,
                @Nullable String queryFilter,
                int maxScanLimit,
                boolean ascending) {
            List<SmsMessageRecord> out = new ArrayList<>();
            if (!hasSmsReadPermission(context)) return out;
            ContentResolver cr = context.getContentResolver();
            if (cr == null) return out;

            StringBuilder sel = new StringBuilder();
            List<String> selArgs = new ArrayList<>();
            if (sinceId != null) {
                sel.append(Telephony.Sms._ID).append(" > ?");
                selArgs.add(Long.toString(sinceId));
            }
            if (sinceMs != null) {
                if (sel.length() > 0) sel.append(" AND ");
                sel.append(Telephony.Sms.DATE).append(" >= ?");
                selArgs.add(Long.toString(sinceMs));
            }
            if (untilMs != null) {
                if (sel.length() > 0) sel.append(" AND ");
                sel.append(Telephony.Sms.DATE).append(" <= ?");
                selArgs.add(Long.toString(untilMs));
            }

            String[] projection = {
                    Telephony.Sms._ID,
                    Telephony.Sms.ADDRESS,
                    Telephony.Sms.BODY,
                    Telephony.Sms.DATE,
            };
            String sortOrder = Telephony.Sms._ID + (ascending ? " ASC" : " DESC");
            String selection = sel.length() > 0 ? sel.toString() : null;
            String[] selectionArgs = selArgs.isEmpty() ? null : selArgs.toArray(new String[0]);

            try (Cursor c = cr.query(Telephony.Sms.Inbox.CONTENT_URI, projection, selection, selectionArgs, sortOrder)) {
                if (c == null) return out;
                int idIdx = c.getColumnIndex(Telephony.Sms._ID);
                int addrIdx = c.getColumnIndex(Telephony.Sms.ADDRESS);
                int bodyIdx = c.getColumnIndex(Telephony.Sms.BODY);
                int dateIdx = c.getColumnIndex(Telephony.Sms.DATE);
                if (idIdx < 0 || bodyIdx < 0) return out;

                int scanned = 0;
                while (c.moveToNext() && out.size() < maxScanLimit && scanned < MAX_SCAN_WINDOW * 4) {
                    scanned++;
                    long id = c.getLong(idIdx);
                    String sender = addrIdx >= 0 ? c.getString(addrIdx) : "";
                    String body = c.getString(bodyIdx);
                    long dateMs = dateIdx >= 0 ? c.getLong(dateIdx) : System.currentTimeMillis();
                    String safeSender = truncateSafe(sender != null && !sender.trim().isEmpty() ? sender.trim() : "unknown", MAX_SENDER_CHARS);
                    String safeBody = truncateSafe(body != null ? body : "", MAX_BODY_CHARS);
                    SmsMessageRecord rec = new SmsMessageRecord(id, Long.toString(id), safeSender, safeBody, dateMs);
                    if (matchesFilters(rec, sinceId, sinceMs, untilMs, senderFilter, queryFilter)) {
                        out.add(rec);
                    }
                }
            } catch (Throwable t) {
                logDebug("SMS inbox query skipped", t);
            }
            return out;
        }
    }

    private static final class DefaultSmsIngestTransport implements SmsIngestTransport {
        @Override
        public MobileAssistantBackgroundRunner.HttpResponse get(String urlStr, String apiKey) throws Exception {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("GET");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(HTTP_TIMEOUT_MS);
                conn.setReadTimeout(HTTP_TIMEOUT_MS);
                conn.setRequestProperty("Authorization", "Bearer " + apiKey);
                int code = conn.getResponseCode();
                String body = readBounded(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
                return new MobileAssistantBackgroundRunner.HttpResponse(code, body);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        @Override
        public MobileAssistantBackgroundRunner.HttpResponse post(String urlStr, String apiKey, String jsonBody) throws Exception {
            HttpURLConnection conn = null;
            try {
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("POST");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(HTTP_TIMEOUT_MS);
                conn.setReadTimeout(HTTP_TIMEOUT_MS);
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + apiKey);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                }
                int code = conn.getResponseCode();
                String body = readBounded(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
                return new MobileAssistantBackgroundRunner.HttpResponse(code, body);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        private static String readBounded(@Nullable InputStream in) throws Exception {
            if (in == null) return "";
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                StringBuilder sb = new StringBuilder();
                char[] buf = new char[1024];
                int n;
                while ((n = reader.read(buf)) >= 0) {
                    if (sb.length() + n > MAX_HTTP_RESPONSE_BYTES) {
                        sb.append(buf, 0, Math.max(0, MAX_HTTP_RESPONSE_BYTES - sb.length()));
                        break;
                    }
                    sb.append(buf, 0, n);
                }
                return sb.toString();
            }
        }
    }
}
