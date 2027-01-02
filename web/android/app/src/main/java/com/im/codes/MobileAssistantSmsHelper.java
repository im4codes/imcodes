package com.im.codes;

import android.Manifest;
import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.provider.Telephony;

import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Read-only Android SMS helper coordinating unified on-device filtering,
 * atomic first-enable watermark seeding, bounded multi-page {@code sms.list}
 * queries, incremental {@code _id}-cursor sync with bounded continuation,
 * best-effort CAS filter refresh, and PDU-to-inbox push reconciliation.
 */
public final class MobileAssistantSmsHelper {
    
    public static final String SOURCE_ANDROID_PUSH = "android_push";
    public static final String SOURCE_ANDROID_PULL = "android_pull";
    public static final String SOURCE_ANDROID_NOTIFICATION = "android_notification";
    public static final String CATEGORY_APP_NOTIFICATION = "app_notification";
    public static final String FILTER_MODE_BLACKLIST = "blacklist";
    public static final String FILTER_MODE_WHITELIST = "whitelist";
    public static final int MAX_FILTER_LIST_ITEMS = 50;
    public static final int MAX_FILTER_ITEM_CHARS = 64;
    public static final int MAX_BODY_CHARS = 2_000;
    public static final int MAX_SENDER_CHARS = 128;
    public static final int MAX_TITLE_CHARS = 200;
    public static final int MAX_APP_NAME_CHARS = 128;
    public static final int MAX_PACKAGE_NAME_CHARS = 128;
    public static final int MAX_BATCH_LIMIT = 50;
    public static final int MAX_SYNC_BATCHES_PER_WAKE = 10;
    public static final int MAX_SYNC_CONTINUATIONS = 20;
    public static final int MAX_LIST_SCAN_PAGES = 10;
    public static final long PDU_INBOX_MATCH_WINDOW_MS = MobileAssistantSmsFilter.PDU_INBOX_MATCH_WINDOW_MS;
    static final int HTTP_TIMEOUT_MS = 12_000;
    static final int MAX_HTTP_RESPONSE_BYTES = 16 * 1024;
    static final int MAX_SCAN_WINDOW = 200;
    private static final int MAX_RAW_ROWS_PER_PAGE = MAX_SCAN_WINDOW * 4;

    
    private MobileAssistantSmsHelper() {}

    public enum FilterDecision {
        ALLOW,
        DROP_OTP,
        DROP_DENY_SENDER,
        DROP_DENY_KEYWORD,
        DROP_DENY_APP,
        DROP_NOT_ALLOWED
    }

    @FunctionalInterface
    public interface SmsPermissionChecker {
        boolean isGranted();
    }

    @FunctionalInterface
    public interface Sleeper {
        void sleep(long millis) throws InterruptedException;
    }

    /** Immutable value object mirroring the server SMS filter policy contract. */
    public static final class SmsFilterConfig {
        public final String filterMode;
        public final boolean blockOtp;
        public final List<String> allowSenders;
        public final List<String> allowKeywords;
        public final List<String> denySenders;
        public final List<String> denyKeywords;
        public final List<String> allowApps;
        public final List<String> denyApps;

        public SmsFilterConfig(
                @Nullable String filterMode,
                boolean blockOtp,
                @Nullable List<String> allowSenders,
                @Nullable List<String> allowKeywords,
                @Nullable List<String> denySenders,
                @Nullable List<String> denyKeywords) {
            this(filterMode, blockOtp, allowSenders, allowKeywords, denySenders, denyKeywords, null, null);
        }

        public SmsFilterConfig(
                @Nullable String filterMode,
                boolean blockOtp,
                @Nullable List<String> allowSenders,
                @Nullable List<String> allowKeywords,
                @Nullable List<String> denySenders,
                @Nullable List<String> denyKeywords,
                @Nullable List<String> allowApps,
                @Nullable List<String> denyApps) {
            this.filterMode = normalizeFilterMode(filterMode);
            this.blockOtp = blockOtp;
            this.allowSenders = sanitizeStringList(allowSenders);
            this.allowKeywords = sanitizeStringList(allowKeywords);
            this.denySenders = sanitizeStringList(denySenders);
            this.denyKeywords = sanitizeStringList(denyKeywords);
            this.allowApps = sanitizeStringList(allowApps);
            this.denyApps = sanitizeStringList(denyApps);
        }

        public static SmsFilterConfig defaultConfig() {
            return new SmsFilterConfig(
                    FILTER_MODE_BLACKLIST,
                    true,
                    Collections.emptyList(),
                    Collections.emptyList(),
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
                    filterMode, nextBlockOtp, allowSenders, allowKeywords, denySenders, denyKeywords, allowApps, denyApps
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
            List<String> nextAllowApps = patch.has("allowApps") && !patch.isNull("allowApps")
                    ? readStringArray(patch.optJSONArray("allowApps"))
                    : allowApps;
            List<String> nextDenyApps = patch.has("denyApps") && !patch.isNull("denyApps")
                    ? readStringArray(patch.optJSONArray("denyApps"))
                    : denyApps;
            return new SmsFilterConfig(
                    nextMode, nextBlockOtp, nextAllowSenders, nextAllowKeywords,
                    nextDenySenders, nextDenyKeywords, nextAllowApps, nextDenyApps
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
                obj.put("allowApps", toJsonArray(allowApps));
                obj.put("denyApps", toJsonArray(denyApps));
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

        /** Serializes wire-safe fields with length truncation applied strictly at emission time. */
        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("sourceMsgId", sourceMsgId);
                obj.put("sender", truncateSafe(sender, MAX_SENDER_CHARS));
                obj.put("body", truncateSafe(body, MAX_BODY_CHARS));
                obj.put("receivedAtMs", receivedAtMs);
            } catch (JSONException ignored) {
            }
            return obj;
        }
    }

    /** Result of a single bounded raw-scan page from an {@link SmsInboxSource}. */
    public static final class InboxPage {
        public final List<SmsMessageRecord> rows;
        public final boolean hasMoreRawRows;
        public final long lastRawScannedId;

        public InboxPage(@Nullable List<SmsMessageRecord> rows, boolean hasMoreRawRows, long lastRawScannedId) {
            this.rows = rows != null ? rows : Collections.emptyList();
            this.hasMoreRawRows = hasMoreRawRows;
            this.lastRawScannedId = lastRawScannedId;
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

        /**
         * Reads one bounded raw-scan page with continuation metadata so sparse matches
         * beyond a single scan window are never mistaken for end-of-inbox.
         */
        default InboxPage queryInboxPage(
                @Nullable Long sinceId,
                @Nullable Long sinceMs,
                @Nullable Long untilMs,
                @Nullable String senderFilter,
                @Nullable String queryFilter,
                int maxScanLimit,
                boolean ascending,
                @Nullable Long beforeId) {
            List<SmsMessageRecord> raw = queryInbox(sinceId, sinceMs, untilMs, senderFilter, queryFilter, maxScanLimit, ascending);
            List<SmsMessageRecord> filtered = new ArrayList<>();
            long lastId = -1L;
            if (raw != null) {
                for (SmsMessageRecord r : raw) {
                    if (r == null) continue;
                    if (beforeId != null && r.id >= beforeId) continue;
                    if (lastId < 0L) {
                        lastId = r.id;
                    } else {
                        lastId = ascending ? Math.max(lastId, r.id) : Math.min(lastId, r.id);
                    }
                    filtered.add(r);
                }
            }
            boolean more = raw != null && raw.size() >= maxScanLimit;
            return new InboxPage(filtered, more, lastId);
        }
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
        public final boolean hasMore;
        public final int accepted;
        public final int duplicates;
        public final int filteredOtp;
        public final int filteredByFilter;
        public final long lastSyncedSmsId;
        public final List<SmsMessageRecord> syncedMessages;
        public final List<SmsMessageRecord> filteredMessages;
        @Nullable public final String errorCode;
        @Nullable public final String errorMessage;

        private SmsSyncResult(
                boolean ok,
                boolean seededInitialWatermark,
                boolean hasMore,
                int accepted,
                int duplicates,
                int filteredOtp,
                int filteredByFilter,
                long lastSyncedSmsId,
                @Nullable List<SmsMessageRecord> syncedMessages,
                @Nullable List<SmsMessageRecord> filteredMessages,
                @Nullable String errorCode,
                @Nullable String errorMessage) {
            this.ok = ok;
            this.seededInitialWatermark = seededInitialWatermark;
            this.hasMore = hasMore;
            this.accepted = accepted;
            this.duplicates = duplicates;
            this.filteredOtp = filteredOtp;
            this.filteredByFilter = filteredByFilter;
            this.lastSyncedSmsId = lastSyncedSmsId;
            this.syncedMessages = syncedMessages != null
                    ? Collections.unmodifiableList(new ArrayList<>(syncedMessages))
                    : Collections.emptyList();
            this.filteredMessages = filteredMessages != null
                    ? Collections.unmodifiableList(new ArrayList<>(filteredMessages))
                    : Collections.emptyList();
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }

        static SmsSyncResult ok(
                boolean seeded,
                boolean hasMore,
                int accepted,
                int duplicates,
                int filteredOtp,
                int filteredByFilter,
                long lastSyncedSmsId,
                @Nullable List<SmsMessageRecord> syncedMessages,
                @Nullable List<SmsMessageRecord> filteredMessages) {
            return new SmsSyncResult(
                    true, seeded, hasMore, accepted, duplicates, filteredOtp, filteredByFilter,
                    lastSyncedSmsId, syncedMessages, filteredMessages, null, null
            );
        }

        static SmsSyncResult error(String code, @Nullable String msg, long lastSyncedSmsId) {
            return new SmsSyncResult(false, false, false, 0, 0, 0, 0, lastSyncedSmsId, null, null, code, msg);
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
                if (hasMore) obj.put("hasMore", true);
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

    // ── Filter & PDU Delegation ──────────────────────────────────────────────

    public static String normalizeSender(@Nullable String raw) {
        return MobileAssistantSmsFilter.normalizeSender(raw);
    }

    public static FilterDecision evaluateSmsFilter(
            @Nullable String sender,
            @Nullable String body,
            @Nullable SmsFilterConfig config) {
        return MobileAssistantSmsFilter.evaluateSmsFilter(sender, body, config);
    }

    public static boolean isLikelyOtpSms(@Nullable String sender, @Nullable String body) {
        return MobileAssistantSmsFilter.isLikelyOtpSms(sender, body);
    }

    public static List<SmsMessageRecord> reassembleMultipartSms(@Nullable List<SmsPduPart> parts) {
        return MobileAssistantSmsFilter.reassembleMultipartSms(parts);
    }

    public static boolean recordMatchesPdu(@Nullable SmsMessageRecord inboxRow, @Nullable SmsMessageRecord pdu) {
        return MobileAssistantSmsFilter.recordMatchesPdu(inboxRow, pdu);
    }

    static String truncateSafe(@Nullable String value, int maxChars) {
        return MobileAssistantSmsFilter.truncateSafe(value, maxChars);
    }

    // ── On-Demand `sms.list` Query ───────────────────────────────────────────

    public static JSONObject listSms(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!hasSmsPermission(context)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "SMS permissions not granted."
            );
        }
        return listSms(
                store,
                new ContentResolverSmsInboxSource(context),
                payload,
                expectedScope,
                expectedGen,
                () -> hasSmsPermission(context)
        );
    }

    public static JSONObject listSms(
            MobileAssistantStore store,
            SmsInboxSource source,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        return listSms(store, source, payload, expectedScope, expectedGen, () -> true);
    }

    public static JSONObject listSms(
            MobileAssistantStore store,
            SmsInboxSource source,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen,
            SmsPermissionChecker permissionChecker) {
        if (!permissionChecker.isGranted()) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "SMS permissions not granted."
            );
        }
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
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_PAYLOAD, "Invalid sinceId.");
            }
        }
        Long sinceMs = null;
        if (payload != null && payload.has("sinceMs") && !payload.isNull("sinceMs")) {
            sinceMs = MobileAssistantStore.strictLong(payload, "sinceMs");
            if (sinceMs == null || sinceMs < 0L) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_PAYLOAD, "Invalid sinceMs.");
            }
        }
        Long untilMs = null;
        if (payload != null && payload.has("untilMs") && !payload.isNull("untilMs")) {
            untilMs = MobileAssistantStore.strictLong(payload, "untilMs");
            if (untilMs == null || untilMs < 0L) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_PAYLOAD, "Invalid untilMs.");
            }
        }
        if (sinceMs != null && untilMs != null && sinceMs > untilMs) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_PAYLOAD, "sinceMs cannot exceed untilMs.");
        }
        boolean requestedIncludeOtp = false;
        if (payload != null && payload.has("includeOtp") && !payload.isNull("includeOtp")) {
            Boolean parsed = MobileAssistantStore.strictBoolean(payload, "includeOtp");
            if (parsed == null) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_PAYLOAD, "Invalid includeOtp.");
            }
            requestedIncludeOtp = parsed;
        }
        String senderFilter = normalizeFilter(MobileAssistantStore.sanitizeText(payload, "sender", MAX_SENDER_CHARS));
        String queryFilter = normalizeFilter(MobileAssistantStore.sanitizeText(payload, "query", 200));
        int limit = MobileAssistantStore.clampListLimit(payload);
        boolean ascending = (sinceId != null);

        MobileAssistantStore.SmsFilterSnapshot snapshot = store.getSmsFilterSnapshot(expectedScope, expectedGen);
        long lastFilterVersion = snapshot.version;
        SmsFilterConfig effectiveFilter = resolveEffectiveListFilter(snapshot.config, requestedIncludeOtp);

        int scanLimit = Math.min(MAX_SCAN_WINDOW, Math.max(limit * 4, MAX_BATCH_LIMIT));
        Long pageSinceId = sinceId;
        Long pageBeforeId = null;

        List<SmsMessageRecord> keptFull = new ArrayList<>();
        int filteredOtpCount = 0;
        int filteredByFilterCount = 0;
        long maxScannedId = -1L;
        boolean truncated = false;

        for (int pageIdx = 0; pageIdx < MAX_LIST_SCAN_PAGES; pageIdx++) {
            InboxPage page;
            try {
                page = source.queryInboxPage(
                        pageSinceId, sinceMs, untilMs, senderFilter, queryFilter, scanLimit, ascending, pageBeforeId
                );
            } catch (Throwable t) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_EXECUTION_FAILED,
                        "Unable to query SMS inbox."
                );
            }
            if (page == null) {
                page = new InboxPage(Collections.emptyList(), false, -1L);
            }

            if (!permissionChecker.isGranted()) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_PERMISSION_DENIED,
                        "SMS permissions revoked while reading SMS."
                );
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return MobileAssistantStore.skipReportErrorResult(
                        MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                        "Account changed while reading SMS."
                );
            }
            if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                        "SMS capability was disabled while reading SMS."
                );
            }
            if (store.currentSmsFilterVersion() != lastFilterVersion) {
                snapshot = store.getSmsFilterSnapshot(expectedScope, expectedGen);
                lastFilterVersion = snapshot.version;
                effectiveFilter = resolveEffectiveListFilter(snapshot.config, requestedIncludeOtp);
            }

            boolean hitLimit = false;
            for (SmsMessageRecord msg : page.rows) {
                if (msg == null) continue;
                if (!matchesFilters(msg, sinceId, sinceMs, untilMs, senderFilter, queryFilter)) {
                    continue;
                }
                if (keptFull.size() >= limit) {
                    truncated = true;
                    hitLimit = true;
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
                keptFull.add(msg);
            }
            if (hitLimit) {
                break;
            }
            if (!page.hasMoreRawRows) {
                break;
            }

            // Advance cursor over raw rows even when zero rows matched sender/query filters.
            long nextCursor = page.lastRawScannedId;
            boolean progressed;
            if (ascending) {
                long prevCursor = pageSinceId != null ? pageSinceId : -1L;
                progressed = nextCursor >= 0L && nextCursor > prevCursor;
                if (progressed) {
                    pageSinceId = nextCursor;
                    if (nextCursor > maxScannedId) maxScannedId = nextCursor;
                }
            } else {
                long prevCursor = pageBeforeId != null ? pageBeforeId : Long.MAX_VALUE;
                progressed = nextCursor >= 0L && nextCursor < prevCursor;
                if (progressed) {
                    pageBeforeId = nextCursor;
                    if (maxScannedId < 0L) maxScannedId = nextCursor;
                }
            }
            if (!progressed || pageIdx == MAX_LIST_SCAN_PAGES - 1) {
                if (maxScannedId < 0L && nextCursor >= 0L) {
                    maxScannedId = nextCursor;
                }
                truncated = true;
                break;
            }
        }

        // Final live check immediately before results leave the device.
        if (!permissionChecker.isGranted()) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "SMS permissions revoked before returning SMS."
            );
        }
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before returning SMS."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "SMS capability was disabled before returning SMS."
            );
        }
        if (store.currentSmsFilterVersion() != lastFilterVersion) {
            snapshot = store.getSmsFilterSnapshot(expectedScope, expectedGen);
            effectiveFilter = resolveEffectiveListFilter(snapshot.config, requestedIncludeOtp);
        }

        List<SmsMessageRecord> keptForWire = new ArrayList<>(keptFull.size());
        for (SmsMessageRecord msg : keptFull) {
            FilterDecision decision = evaluateSmsFilter(msg.sender, msg.body, effectiveFilter);
            if (decision == FilterDecision.DROP_OTP) {
                filteredOtpCount++;
                continue;
            }
            if (decision != FilterDecision.ALLOW) {
                filteredByFilterCount++;
                continue;
            }
            keptForWire.add(MobileAssistantSmsFilter.truncateRecordForWire(msg));
        }

        return MobileAssistantStore.okResult(
                fitSmsListResult(keptForWire, maxScannedId, truncated, filteredOtpCount, filteredByFilterCount, ascending)
        );
    }

    private static SmsFilterConfig resolveEffectiveListFilter(SmsFilterConfig deviceFilter, boolean requestedIncludeOtp) {
        // On-device OTP shield can NEVER be bypassed by caller passing includeOtp=true.
        return (deviceFilter.blockOtp || !requestedIncludeOtp)
                ? deviceFilter.withBlockOtp(true)
                : deviceFilter.withBlockOtp(false);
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

    // ── Sync, Seeding & Push Reconciliation Delegation ───────────────────────

    public static boolean refreshFilterFromServerIfPossible(
            MobileAssistantStore store,
            SmsIngestTransport transport,
            @Nullable String expectedScope,
            long expectedGen) {
        return MobileAssistantSmsSync.refreshFilterFromServerIfPossible(store, transport, expectedScope, expectedGen);
    }

    public static long enableSmsAfterSeeding(
            Context context,
            MobileAssistantStore store,
            @Nullable String expectedScope,
            long expectedGen) {
        return MobileAssistantSmsSync.enableSmsAfterSeeding(context, store, expectedScope, expectedGen);
    }

    public static long enableSmsAfterSeeding(
            MobileAssistantStore store,
            SmsInboxSource source,
            @Nullable String expectedScope,
            long expectedGen,
            SmsPermissionChecker permissionChecker) {
        return MobileAssistantSmsSync.enableSmsAfterSeeding(store, source, expectedScope, expectedGen, permissionChecker);
    }

    public static long seedInitialWatermarkIfUnset(
            MobileAssistantStore store,
            SmsInboxSource source,
            @Nullable String expectedScope,
            long expectedGen) {
        return MobileAssistantSmsSync.seedInitialWatermarkIfUnset(store, source, expectedScope, expectedGen);
    }

    public static void syncIncrementalToServerAsync(Context context, String sourceTag) {
        MobileAssistantSmsSync.syncIncrementalToServerAsync(context, sourceTag);
    }

    public static void syncIncrementalToServerAsync(
            Context context,
            String sourceTag,
            @Nullable String expectedScope,
            long expectedGen) {
        MobileAssistantSmsSync.syncIncrementalToServerAsync(context, sourceTag, expectedScope, expectedGen);
    }

    public static SmsSyncResult syncIncrementalToServer(
            Context context,
            MobileAssistantStore store,
            String sourceTag) {
        return MobileAssistantSmsSync.syncIncrementalToServer(context, store, sourceTag);
    }

    public static SmsSyncResult syncIncrementalToServer(
            Context context,
            MobileAssistantStore store,
            String sourceTag,
            @Nullable String expectedScope,
            long expectedGen) {
        return MobileAssistantSmsSync.syncIncrementalToServer(context, store, sourceTag, expectedScope, expectedGen);
    }

    public static SmsSyncResult syncIncrementalToServer(
            MobileAssistantStore store,
            SmsInboxSource source,
            SmsIngestTransport transport,
            String sourceTag,
            String deviceName,
            @Nullable String expectedScope,
            long expectedGen) {
        return MobileAssistantSmsSync.syncIncrementalToServer(
                store, source, transport, sourceTag, deviceName, expectedScope, expectedGen
        );
    }

    public static SmsSyncResult syncIncrementalWithContinuation(
            MobileAssistantStore store,
            SmsInboxSource source,
            SmsIngestTransport transport,
            String sourceTag,
            String deviceName,
            @Nullable String expectedScope,
            long expectedGen,
            SmsPermissionChecker permissionChecker,
            int maxContinuations) {
        return MobileAssistantSmsSync.syncIncrementalWithContinuation(
                store, source, transport, sourceTag, deviceName, expectedScope, expectedGen,
                permissionChecker, maxContinuations
        );
    }

    public static SmsSyncResult syncIncrementalToServer(
            MobileAssistantStore store,
            SmsInboxSource source,
            SmsIngestTransport transport,
            String sourceTag,
            String deviceName,
            @Nullable String expectedScope,
            long expectedGen,
            SmsPermissionChecker permissionChecker) {
        return MobileAssistantSmsSync.syncIncrementalToServer(
                store, source, transport, sourceTag, deviceName, expectedScope, expectedGen, permissionChecker
        );
    }

    public static SmsSyncResult handleIncomingPushWithRetry(
            Context context,
            MobileAssistantStore store,
            List<SmsMessageRecord> reassembledPdus,
            @Nullable String expectedScope,
            long expectedGen,
            long[] retryDelaysMs) {
        return MobileAssistantSmsSync.handleIncomingPushWithRetry(
                context, store, reassembledPdus, expectedScope, expectedGen, retryDelaysMs
        );
    }

    public static SmsSyncResult handleIncomingPushWithRetry(
            MobileAssistantStore store,
            SmsInboxSource source,
            SmsIngestTransport transport,
            String deviceName,
            @Nullable List<SmsMessageRecord> reassembledPdus,
            @Nullable String expectedScope,
            long expectedGen,
            SmsPermissionChecker permissionChecker,
            long[] retryDelaysMs,
            Sleeper sleeper) {
        return MobileAssistantSmsSync.handleIncomingPushWithRetry(
                store, source, transport, deviceName, reassembledPdus, expectedScope, expectedGen,
                permissionChecker, retryDelaysMs, sleeper
        );
    }

    public static SmsSyncResult ingestPushMessages(
            MobileAssistantStore store,
            SmsIngestTransport transport,
            String deviceName,
            @Nullable List<SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen) {
        return MobileAssistantSmsSync.ingestPushMessages(
                store, transport, deviceName, messages, expectedScope, expectedGen
        );
    }

    public static SmsSyncResult ingestPushMessages(
            MobileAssistantStore store,
            SmsIngestTransport transport,
            String deviceName,
            @Nullable List<SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen,
            SmsPermissionChecker permissionChecker) {
        return MobileAssistantSmsSync.ingestPushMessages(
                store, transport, deviceName, messages, expectedScope, expectedGen, permissionChecker
        );
    }

    public static SmsSyncResult ingestPushMessages(
            Context context,
            MobileAssistantStore store,
            List<SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen) {
        return MobileAssistantSmsSync.ingestPushMessages(context, store, messages, expectedScope, expectedGen);
    }

    static String resolveEffectiveDeviceName(MobileAssistantStore store) {
        return MobileAssistantSmsSync.resolveEffectiveDeviceName(store);
    }

    private static void logDebug(String msg, @Nullable Throwable t) {
        MobileAssistantSmsSync.logDebug(msg, t);
    }

    // ── Android ContentResolver & HTTP Implementations ───────────────────────

    static final class ContentResolverSmsInboxSource implements SmsInboxSource {
        private final Context context;

        ContentResolverSmsInboxSource(Context context) {
            this.context = context.getApplicationContext();
        }

        @Override
        public long getMaxInboxId() {
            if (!hasSmsPermission(context)) return -1L;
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
            return queryInboxPage(sinceId, sinceMs, untilMs, senderFilter, queryFilter, maxScanLimit, ascending, null).rows;
        }

        @Override
        public InboxPage queryInboxPage(
                @Nullable Long sinceId,
                @Nullable Long sinceMs,
                @Nullable Long untilMs,
                @Nullable String senderFilter,
                @Nullable String queryFilter,
                int maxScanLimit,
                boolean ascending,
                @Nullable Long beforeId) {
            List<SmsMessageRecord> out = new ArrayList<>();
            if (!hasSmsPermission(context)) {
                return new InboxPage(out, false, -1L);
            }
            ContentResolver cr = context.getContentResolver();
            if (cr == null) {
                return new InboxPage(out, false, -1L);
            }

            StringBuilder sel = new StringBuilder();
            List<String> selArgs = new ArrayList<>();
            if (sinceId != null) {
                sel.append(Telephony.Sms._ID).append(" > ?");
                selArgs.add(Long.toString(sinceId));
            }
            if (beforeId != null) {
                if (sel.length() > 0) sel.append(" AND ");
                sel.append(Telephony.Sms._ID).append(" < ?");
                selArgs.add(Long.toString(beforeId));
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

            long lastRawScannedId = -1L;
            boolean hasMoreRawRows = false;
            try (Cursor c = cr.query(Telephony.Sms.Inbox.CONTENT_URI, projection, selection, selectionArgs, sortOrder)) {
                if (c == null) {
                    return new InboxPage(out, false, -1L);
                }
                int idIdx = c.getColumnIndex(Telephony.Sms._ID);
                int addrIdx = c.getColumnIndex(Telephony.Sms.ADDRESS);
                int bodyIdx = c.getColumnIndex(Telephony.Sms.BODY);
                int dateIdx = c.getColumnIndex(Telephony.Sms.DATE);
                if (idIdx < 0 || bodyIdx < 0) {
                    return new InboxPage(out, false, -1L);
                }

                int scanned = 0;
                while (c.moveToNext()) {
                    if (out.size() >= maxScanLimit || scanned >= MAX_RAW_ROWS_PER_PAGE) {
                        hasMoreRawRows = true;
                        break;
                    }
                    scanned++;
                    long id = c.getLong(idIdx);
                    lastRawScannedId = id;
                    String rawSender = addrIdx >= 0 ? c.getString(addrIdx) : "";
                    String rawBody = c.getString(bodyIdx);
                    long dateMs = dateIdx >= 0 ? c.getLong(dateIdx) : System.currentTimeMillis();
                    String fullSender = (rawSender != null && !rawSender.trim().isEmpty()) ? rawSender.trim() : "unknown";
                    String fullBody = rawBody != null ? rawBody : "";
                    // Keep full untruncated text for filter matching and OTP evaluation.
                    SmsMessageRecord rec = new SmsMessageRecord(id, Long.toString(id), fullSender, fullBody, dateMs);
                    if (matchesFilters(rec, sinceId, sinceMs, untilMs, senderFilter, queryFilter)) {
                        out.add(rec);
                    }
                }
            } catch (Throwable t) {
                logDebug("SMS inbox query skipped", t);
            }
            return new InboxPage(out, hasMoreRawRows, lastRawScannedId);
        }
    }

}
