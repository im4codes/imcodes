package com.im.codes;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;

/**
 * Pure-SDK, account-scoped local store and validation helper for the Android
 * Personal Assistant plugin. Zero GMS/Firebase/JPush dependencies.
 *
 * All capabilities strictly default to {@code false}. Cached location, auth,
 * and command deduplication state are isolated per {@code (serverOrigin, userId)}.
 */
public final class MobileAssistantStore {
    public static final String PREFS_NAME = "imcodes_mobile_assistant_prefs";
    public static final String WAKE_PUSH_TYPE = "mobile_assistant.command";

    public static final String CAP_LOCATION = "location";
    public static final String CAP_BACKGROUND_LOCATION = "backgroundLocation";
    public static final String CAP_ALARM = "alarm";
    public static final String CAP_CALENDAR = "calendar";
    public static final String CAP_REMINDERS = "reminders";

    public static final String[] ALL_CAPABILITIES = {
            CAP_LOCATION,
            CAP_BACKGROUND_LOCATION,
            CAP_ALARM,
            CAP_CALENDAR,
            CAP_REMINDERS,
    };

    public static final String CMD_LOCATION_GET_CURRENT = "location.get_current";
    public static final String CMD_ALARM_LIST = "alarm.list";
    public static final String CMD_ALARM_CREATE = "alarm.create";
    public static final String CMD_ALARM_CANCEL = "alarm.cancel";
    public static final String CMD_CALENDAR_LIST_EVENTS = "calendar.list_events";
    public static final String CMD_CALENDAR_CREATE_EVENT = "calendar.create_event";
    public static final String CMD_CALENDAR_DELETE_EVENT = "calendar.delete_event";
    public static final String CMD_REMINDERS_LIST = "reminders.list";
    public static final String CMD_REMINDERS_CREATE = "reminders.create";
    public static final String CMD_REMINDERS_COMPLETE = "reminders.complete";
    public static final String CMD_REMINDERS_DELETE = "reminders.delete";

    public static final int MAX_STORED_ITEMS = 200;
    public static final int MAX_LIST_LIMIT = 50;
    public static final int DEFAULT_LIST_LIMIT = 20;
    public static final int MAX_DEDUP_ENTRIES = 128;
    public static final long DEDUP_TTL_MS = 300_000L;
    public static final int MAX_RESULT_JSON_BYTES = 32_768;
    public static final int SAFE_RESULT_BYTES = 31_500;
    public static final int MAX_COUNTDOWN_SECONDS = 7 * 24 * 3600;
    public static final int MAX_LABEL_CHARS = 200;
    public static final int MAX_TITLE_CHARS = 300;
    public static final int MAX_NOTES_CHARS = 2_000;
    public static final int MAX_LOCATION_CHARS = 300;
    public static final int MAX_PRIORITY = 9;
    public static final long MAX_SAFE_EPOCH_MS = 9_007_199_254_740_991L;

    public static final String ERROR_CAPABILITY_DISABLED = "capability_disabled";
    public static final String ERROR_PERMISSION_DENIED = "permission_denied";
    public static final String ERROR_INVALID_REQUEST = "invalid_request";
    public static final String ERROR_NOT_FOUND = "not_found";
    public static final String ERROR_NO_WRITABLE_CALENDAR = "no_writable_calendar";
    public static final String ERROR_ACCOUNT_MISMATCH = "account_mismatch";
    public static final String ERROR_EXECUTION_FAILED = "execution_failed";
    public static final String ERROR_DEVICE_TIMEOUT = "device_timeout";
    public static final String ERROR_UNSUPPORTED = "unsupported_command";

    private static final String KEY_DEVICE_ID = "device_id";
    private static final String KEY_CAP_PREFIX = "cap_";
    private static final String KEY_AUTH_SERVER_URL = "auth_server_url";
    private static final String KEY_AUTH_USER_ID = "auth_user_id";
    private static final String KEY_AUTH_API_KEY = "auth_api_key";
    private static final String KEY_ACTIVE_SCOPE = "active_scope";
    private static final String KEY_CACHED_LOCATION = "cached_location_envelope";
    private static final String KEY_ALARMS_JSON = "alarms_json";
    private static final String KEY_REMINDERS_JSON = "reminders_json";
    private static final String KEY_DEDUP_JSON = "dedup_json";

    private static final Pattern SAFE_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._:-]{1,128}$");
    private static final AtomicLong ACCOUNT_GENERATION = new AtomicLong(1L);
    private static final Object STORE_LOCK = new Object();
    private static final Set<String> IN_FLIGHT_COMMANDS = new HashSet<>();

    /** Minimal key-value backing interface so unit tests can run on pure JVM without Robolectric. */
    public interface Backing {
        @Nullable String getString(String key, @Nullable String defValue);
        boolean getBoolean(String key, boolean defValue);
        void putString(String key, @Nullable String value);
        void putBoolean(String key, boolean value);
        void remove(String key);
    }

    public static final class AuthCredentials {
        public final String serverUrl;
        public final String userId;
        public final String apiKey;

        public AuthCredentials(String serverUrl, String userId, String apiKey) {
            this.serverUrl = serverUrl;
            this.userId = userId;
            this.apiKey = apiKey;
        }

        public String scopeKey() {
            return makeScopeKey(serverUrl, userId);
        }
    }

    private final Backing backing;
    @Nullable private final Context appContext;

    public MobileAssistantStore(Context context) {
        this.appContext = context.getApplicationContext();
        final SharedPreferences prefs = this.appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.backing = new SharedPrefsBacking(prefs);
    }

    /** Constructor for pure JVM unit tests. */
    public MobileAssistantStore(Backing backing) {
        this.appContext = null;
        this.backing = backing;
    }

    private static final class SharedPrefsBacking implements Backing {
        private final SharedPreferences prefs;

        SharedPrefsBacking(SharedPreferences prefs) {
            this.prefs = prefs;
        }

        @Override
        @Nullable
        public String getString(String key, @Nullable String defValue) {
            return prefs.getString(key, defValue);
        }

        @Override
        public boolean getBoolean(String key, boolean defValue) {
            return prefs.getBoolean(key, defValue);
        }

        @Override
        public void putString(String key, @Nullable String value) {
            prefs.edit().putString(key, value).commit();
        }

        @Override
        public void putBoolean(String key, boolean value) {
            prefs.edit().putBoolean(key, value).commit();
        }

        @Override
        public void remove(String key) {
            prefs.edit().remove(key).commit();
        }
    }

    public static String makeScopeKey(@Nullable String serverUrl, @Nullable String userId) {
        String s = normalizeOrigin(serverUrl);
        String u = userId != null ? userId.trim() : "";
        if (s == null || u.isEmpty()) return "";
        return s + "|" + u;
    }

    @Nullable
    public static String normalizeOrigin(@Nullable String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        try {
            java.net.URI uri = new java.net.URI(trimmed);
            String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "";
            String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
            if (!"https".equals(scheme) && !"http".equals(scheme)) return null;
            if (host.isEmpty()) return null;
            int port = uri.getPort();
            boolean defaultPort = ("http".equals(scheme) && port == 80) || ("https".equals(scheme) && port == 443);
            if (port > 0 && !defaultPort) {
                return scheme + "://" + host + ":" + port;
            }
            return scheme + "://" + host;
        } catch (Exception ignored) {
            return null;
        }
    }

    public static boolean isValidId(@Nullable String raw) {
        if (raw == null) return false;
        String trimmed = raw.trim();
        return !trimmed.isEmpty() && !trimmed.contains("..") && SAFE_ID_PATTERN.matcher(trimmed).matches();
    }

    public static boolean isValidCapability(@Nullable String raw) {
        if (raw == null) return false;
        for (String cap : ALL_CAPABILITIES) {
            if (cap.equals(raw)) return true;
        }
        return false;
    }

    @Nullable
    public static String normalizeCapability(@Nullable String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if ("background_location".equals(trimmed)) return CAP_BACKGROUND_LOCATION;
        return isValidCapability(trimmed) ? trimmed : null;
    }

    public long currentAccountGeneration() {
        return ACCOUNT_GENERATION.get();
    }

    public String getDeviceId() {
        synchronized (STORE_LOCK) {
            String existing = backing.getString(KEY_DEVICE_ID, null);
            if (existing != null && !existing.trim().isEmpty()) {
                return existing.trim();
            }
            String fresh = UUID.randomUUID().toString().toLowerCase(Locale.US);
            backing.putString(KEY_DEVICE_ID, fresh);
            return fresh;
        }
    }

    // ── Capabilities (ALL default false) ─────────────────────────────────────

    public boolean isCapabilityEnabled(String capability) {
        String cap = normalizeCapability(capability);
        if (cap == null) return false;
        synchronized (STORE_LOCK) {
            if (CAP_BACKGROUND_LOCATION.equals(cap) && !backing.getBoolean(KEY_CAP_PREFIX + CAP_LOCATION, false)) {
                return false;
            }
            return backing.getBoolean(KEY_CAP_PREFIX + cap, false);
        }
    }

    public void setCapabilityEnabled(String capability, boolean enabled) {
        String cap = normalizeCapability(capability);
        if (cap == null) return;
        synchronized (STORE_LOCK) {
            backing.putBoolean(KEY_CAP_PREFIX + cap, enabled);
            if (CAP_LOCATION.equals(cap) && !enabled) {
                backing.putBoolean(KEY_CAP_PREFIX + CAP_BACKGROUND_LOCATION, false);
            } else if (CAP_BACKGROUND_LOCATION.equals(cap) && enabled) {
                backing.putBoolean(KEY_CAP_PREFIX + CAP_LOCATION, true);
            }
        }
    }

    public JSONObject getStoredCapabilities() {
        JSONObject out = new JSONObject();
        synchronized (STORE_LOCK) {
            boolean loc = backing.getBoolean(KEY_CAP_PREFIX + CAP_LOCATION, false);
            try {
                out.put(CAP_LOCATION, loc);
                out.put(CAP_BACKGROUND_LOCATION, loc && backing.getBoolean(KEY_CAP_PREFIX + CAP_BACKGROUND_LOCATION, false));
                out.put(CAP_ALARM, backing.getBoolean(KEY_CAP_PREFIX + CAP_ALARM, false));
                out.put(CAP_CALENDAR, backing.getBoolean(KEY_CAP_PREFIX + CAP_CALENDAR, false));
                out.put(CAP_REMINDERS, backing.getBoolean(KEY_CAP_PREFIX + CAP_REMINDERS, false));
            } catch (JSONException ignored) {
            }
        }
        return out;
    }

    // ── Auth & Account Isolation ─────────────────────────────────────────────

    @Nullable
    public String getActiveScope() {
        synchronized (STORE_LOCK) {
            String s = backing.getString(KEY_ACTIVE_SCOPE, null);
            return (s == null || s.isEmpty()) ? null : s;
        }
    }

    public boolean configureAuth(@Nullable String rawServerUrl, @Nullable String rawUserId, @Nullable String rawApiKey) {
        String normalized = normalizeOrigin(rawServerUrl);
        String userId = rawUserId != null ? rawUserId.trim() : "";
        String apiKey = rawApiKey != null ? rawApiKey.trim() : "";
        if (normalized == null || userId.isEmpty() || apiKey.isEmpty()) {
            return false;
        }
        String nextScope = makeScopeKey(normalized, userId);
        synchronized (STORE_LOCK) {
            String prevScope = backing.getString(KEY_ACTIVE_SCOPE, null);
            if (!nextScope.equals(prevScope)) {
                ACCOUNT_GENERATION.incrementAndGet();
                backing.remove(KEY_CACHED_LOCATION);
                backing.remove(KEY_DEDUP_JSON);
                IN_FLIGHT_COMMANDS.clear();
                backing.putString(KEY_ACTIVE_SCOPE, nextScope);
            }
            backing.putString(KEY_AUTH_SERVER_URL, normalized);
            backing.putString(KEY_AUTH_USER_ID, userId);
            backing.putString(KEY_AUTH_API_KEY, apiKey);
        }
        return true;
    }

    public void clearAuth() {
        synchronized (STORE_LOCK) {
            ACCOUNT_GENERATION.incrementAndGet();
            backing.remove(KEY_AUTH_SERVER_URL);
            backing.remove(KEY_AUTH_USER_ID);
            backing.remove(KEY_AUTH_API_KEY);
            backing.remove(KEY_ACTIVE_SCOPE);
            backing.remove(KEY_CACHED_LOCATION);
            backing.remove(KEY_DEDUP_JSON);
            IN_FLIGHT_COMMANDS.clear();
        }
    }

    @Nullable
    public AuthCredentials loadAuth() {
        synchronized (STORE_LOCK) {
            String server = normalizeOrigin(backing.getString(KEY_AUTH_SERVER_URL, null));
            String userId = backing.getString(KEY_AUTH_USER_ID, null);
            String apiKey = backing.getString(KEY_AUTH_API_KEY, null);
            if (server != null && userId != null && !userId.trim().isEmpty()
                    && apiKey != null && !apiKey.trim().isEmpty()) {
                return new AuthCredentials(server, userId.trim(), apiKey.trim());
            }
        }
        // Fallback to existing PushReplyAuthPlugin credential store when present so
        // normal login flows work seamlessly before an explicit configureAuth call.
        if (appContext != null) {
            PushReplyAuthPlugin.Credentials saved = PushReplyAuthPlugin.loadSavedAuth(appContext);
            if (saved != null) {
                String normalized = normalizeOrigin(saved.serverUrl);
                if (normalized != null && !saved.userId.isEmpty() && !saved.apiKey.isEmpty()) {
                    synchronized (STORE_LOCK) {
                        String nextScope = makeScopeKey(normalized, saved.userId);
                        String prevScope = backing.getString(KEY_ACTIVE_SCOPE, null);
                        if (!nextScope.equals(prevScope)) {
                            ACCOUNT_GENERATION.incrementAndGet();
                            backing.remove(KEY_CACHED_LOCATION);
                            backing.remove(KEY_DEDUP_JSON);
                            IN_FLIGHT_COMMANDS.clear();
                            backing.putString(KEY_ACTIVE_SCOPE, nextScope);
                        }
                    }
                    return new AuthCredentials(normalized, saved.userId, saved.apiKey);
                }
            }
        }
        return null;
    }

    /** Hook invoked by PushReplyAuthPlugin when credentials change or clear. */
    public static void onExternalAuthChanged(
            @Nullable Context context,
            @Nullable String serverUrl,
            @Nullable String userId,
            @Nullable String apiKey) {
        if (context == null) return;
        MobileAssistantStore store = new MobileAssistantStore(context);
        if (serverUrl == null || userId == null || apiKey == null) {
            store.clearAuth();
        } else {
            store.configureAuth(serverUrl, userId, apiKey);
        }
    }

    // ── Account-Scoped Cached Location ───────────────────────────────────────

    public boolean saveCachedLocation(JSONObject location, @Nullable String expectedScope, long expectedGen) {
        if (location == null) return false;
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String currentScope = backing.getString(KEY_ACTIVE_SCOPE, null);
            if (expectedScope != null && !expectedScope.equals(currentScope)) return false;
            if (currentScope == null || currentScope.isEmpty()) return false;
            try {
                JSONObject env = new JSONObject();
                env.put("scope", currentScope);
                env.put("location", location);
                backing.putString(KEY_CACHED_LOCATION, env.toString());
                return true;
            } catch (JSONException ignored) {
                return false;
            }
        }
    }

    @Nullable
    public JSONObject loadCachedLocation(@Nullable String expectedScope) {
        if (expectedScope == null || expectedScope.isEmpty()) return null;
        synchronized (STORE_LOCK) {
            String raw = backing.getString(KEY_CACHED_LOCATION, null);
            if (raw == null || raw.isEmpty()) return null;
            try {
                JSONObject env = new JSONObject(raw);
                String storedScope = env.optString("scope", "");
                if (!expectedScope.equals(storedScope)) {
                    return null;
                }
                return env.optJSONObject("location");
            } catch (JSONException ignored) {
                return null;
            }
        }
    }

    public void clearCachedLocation() {
        synchronized (STORE_LOCK) {
            backing.remove(KEY_CACHED_LOCATION);
        }
    }

    // ── Persisted Alarms & Reminders (bounded 200 stored / 50 listed) ────────

    public JSONArray loadAlarms() {
        return loadJsonArray(KEY_ALARMS_JSON);
    }

    public void saveAlarms(JSONArray alarms) {
        saveJsonArrayBounded(KEY_ALARMS_JSON, alarms);
    }

    public JSONArray loadReminders() {
        return loadJsonArray(KEY_REMINDERS_JSON);
    }

    public void saveReminders(JSONArray reminders) {
        saveJsonArrayBounded(KEY_REMINDERS_JSON, reminders);
    }

    private JSONArray loadJsonArray(String key) {
        synchronized (STORE_LOCK) {
            String raw = backing.getString(key, null);
            if (raw == null || raw.isEmpty()) return new JSONArray();
            try {
                return new JSONArray(raw);
            } catch (JSONException ignored) {
                return new JSONArray();
            }
        }
    }

    private void saveJsonArrayBounded(String key, JSONArray array) {
        JSONArray bounded = array != null ? array : new JSONArray();
        if (bounded.length() > MAX_STORED_ITEMS) {
            JSONArray trimmed = new JSONArray();
            int start = bounded.length() - MAX_STORED_ITEMS;
            for (int i = start; i < bounded.length(); i++) {
                trimmed.put(bounded.opt(i));
            }
            bounded = trimmed;
        }
        synchronized (STORE_LOCK) {
            backing.putString(key, bounded.toString());
        }
    }

    // ── Command Deduplication (WS + SSE/FCM shared, bounded 128) ─────────────

    public boolean tryClaimCommand(String commandId, String scopeKey, long nowMs) {
        if (!isValidId(commandId) || scopeKey == null || scopeKey.isEmpty()) return false;
        String dedupKey = scopeKey + "|" + commandId;
        synchronized (STORE_LOCK) {
            JSONObject map = pruneDedupLocked(nowMs);
            if (map.has(dedupKey) || IN_FLIGHT_COMMANDS.contains(dedupKey)) {
                return false;
            }
            IN_FLIGHT_COMMANDS.add(dedupKey);
            return true;
        }
    }

    public void releaseCommandClaim(String commandId, String scopeKey) {
        if (commandId == null || scopeKey == null) return;
        synchronized (STORE_LOCK) {
            IN_FLIGHT_COMMANDS.remove(scopeKey + "|" + commandId);
        }
    }

    public void markCommandCompleted(String commandId, String scopeKey, JSONObject result, long nowMs) {
        if (!isValidId(commandId) || scopeKey == null || scopeKey.isEmpty()) return;
        String dedupKey = scopeKey + "|" + commandId;
        synchronized (STORE_LOCK) {
            IN_FLIGHT_COMMANDS.remove(dedupKey);
            JSONObject map = pruneDedupLocked(nowMs);
            try {
                JSONObject entry = new JSONObject();
                entry.put("ts", nowMs);
                entry.put("result", result != null ? result : new JSONObject());
                map.put(dedupKey, entry);
                enforceMaxDedupEntries(map);
                backing.putString(KEY_DEDUP_JSON, map.toString());
            } catch (JSONException ignored) {
            }
        }
    }

    @Nullable
    public JSONObject getCompletedCommandResult(String commandId, String scopeKey, long nowMs) {
        if (!isValidId(commandId) || scopeKey == null || scopeKey.isEmpty()) return null;
        String dedupKey = scopeKey + "|" + commandId;
        synchronized (STORE_LOCK) {
            JSONObject map = pruneDedupLocked(nowMs);
            JSONObject entry = map.optJSONObject(dedupKey);
            return entry != null ? entry.optJSONObject("result") : null;
        }
    }

    private JSONObject pruneDedupLocked(long nowMs) {
        String raw = backing.getString(KEY_DEDUP_JSON, null);
        JSONObject map;
        try {
            map = (raw != null && !raw.isEmpty()) ? new JSONObject(raw) : new JSONObject();
        } catch (JSONException ignored) {
            map = new JSONObject();
        }
        long cutoff = nowMs - DEDUP_TTL_MS;
        List<String> expired = new ArrayList<>();
        Iterator<String> it = map.keys();
        while (it.hasNext()) {
            String k = it.next();
            JSONObject e = map.optJSONObject(k);
            if (e == null || e.optLong("ts", 0L) < cutoff) {
                expired.add(k);
            }
        }
        for (String k : expired) {
            map.remove(k);
        }
        if (!expired.isEmpty()) {
            backing.putString(KEY_DEDUP_JSON, map.toString());
        }
        return map;
    }

    private static void enforceMaxDedupEntries(JSONObject map) {
        while (map.length() > MAX_DEDUP_ENTRIES) {
            String oldestKey = null;
            long oldestTs = Long.MAX_VALUE;
            Iterator<String> it = map.keys();
            while (it.hasNext()) {
                String k = it.next();
                JSONObject e = map.optJSONObject(k);
                long ts = e != null ? e.optLong("ts", 0L) : 0L;
                if (ts < oldestTs) {
                    oldestTs = ts;
                    oldestKey = k;
                }
            }
            if (oldestKey == null) break;
            map.remove(oldestKey);
        }
    }

    // ── Result UTF-8 Byte Budget (32 KiB server limit) ───────────────────────

    public static JSONObject fitListResult(String itemsKey, JSONArray items, int maxBytes) {
        JSONArray working = cloneArray(items);
        if (encodedBytes(wrapList(itemsKey, working, false)) <= maxBytes) {
            return wrapList(itemsKey, working, false);
        }
        // Phase 1: trim optional long text fields while preserving IDs and timestamps.
        for (int i = 0; i < working.length(); i++) {
            JSONObject obj = working.optJSONObject(i);
            if (obj == null) continue;
            trimField(obj, "notes", 120);
            trimField(obj, "location", 80);
        }
        if (encodedBytes(wrapList(itemsKey, working, true)) <= maxBytes) {
            return wrapList(itemsKey, working, true);
        }
        // Phase 2: drop optional `notes` and `location` entirely.
        for (int i = 0; i < working.length(); i++) {
            JSONObject obj = working.optJSONObject(i);
            if (obj == null) continue;
            obj.remove("notes");
            obj.remove("location");
        }
        if (encodedBytes(wrapList(itemsKey, working, true)) <= maxBytes) {
            return wrapList(itemsKey, working, true);
        }
        // Phase 3: drop trailing entries until serialized UTF-8 fits.
        while (working.length() > 0 && encodedBytes(wrapList(itemsKey, working, true)) > maxBytes) {
            working.remove(working.length() - 1);
        }
        return wrapList(itemsKey, working, true);
    }

    private static JSONObject wrapList(String itemsKey, JSONArray items, boolean truncated) {
        JSONObject out = new JSONObject();
        try {
            out.put(itemsKey, items);
            out.put("count", items.length());
            if (truncated) out.put("truncated", true);
        } catch (JSONException ignored) {
        }
        return out;
    }

    private static JSONArray cloneArray(JSONArray src) {
        JSONArray copy = new JSONArray();
        if (src == null) return copy;
        for (int i = 0; i < src.length(); i++) {
            JSONObject obj = src.optJSONObject(i);
            if (obj != null) {
                try {
                    copy.put(new JSONObject(obj.toString()));
                } catch (JSONException ignored) {
                    copy.put(obj);
                }
            }
        }
        return copy;
    }

    private static void trimField(JSONObject obj, String key, int maxLen) {
        String val = obj.optString(key, null);
        if (val != null && val.length() > maxLen) {
            try {
                obj.put(key, val.substring(0, maxLen));
            } catch (JSONException ignored) {
            }
        }
    }

    public static int encodedBytes(@Nullable Object value) {
        if (value == null) return 0;
        return value.toString().getBytes(StandardCharsets.UTF_8).length;
    }

    // ── Result Envelope Helpers ──────────────────────────────────────────────

    public static JSONObject okResult(@Nullable Object data) {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", true);
            if (data != null) out.put("data", data);
        } catch (JSONException ignored) {
        }
        return out;
    }

    public static JSONObject errorResult(String errorCode, @Nullable String errorMessage) {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", false);
            out.put("errorCode", errorCode != null ? errorCode : ERROR_EXECUTION_FAILED);
            if (errorMessage != null && !errorMessage.trim().isEmpty()) {
                out.put("errorMessage", errorMessage.trim().length() > 500
                        ? errorMessage.trim().substring(0, 500)
                        : errorMessage.trim());
            }
        } catch (JSONException ignored) {
        }
        return out;
    }

    // ── Strict JSON Parsing & ISO-8601 Date Helpers (API 24+ Safe) ───────────

    @Nullable
    public static Integer strictInt(@Nullable JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        return strictIntFromValue(obj.opt(key));
    }

    @Nullable
    public static Integer strictIntFromValue(@Nullable Object raw) {
        if (raw == null || raw instanceof Boolean || raw == JSONObject.NULL) return null;
        if (raw instanceof Integer) return (Integer) raw;
        if (raw instanceof Long) {
            long v = (Long) raw;
            return (v >= Integer.MIN_VALUE && v <= Integer.MAX_VALUE) ? (int) v : null;
        }
        if (raw instanceof Double || raw instanceof Float) {
            double d = ((Number) raw).doubleValue();
            if (!Double.isFinite(d) || Math.rint(d) != d) return null;
            if (d < Integer.MIN_VALUE || d > Integer.MAX_VALUE) return null;
            return (int) d;
        }
        return null;
    }

    @Nullable
    public static Long strictLong(@Nullable JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        return strictLongFromValue(obj.opt(key));
    }

    @Nullable
    public static Long strictLongFromValue(@Nullable Object raw) {
        if (raw == null || raw instanceof Boolean || raw == JSONObject.NULL) return null;
        if (raw instanceof Long) {
            long v = (Long) raw;
            return (v >= -MAX_SAFE_EPOCH_MS && v <= MAX_SAFE_EPOCH_MS) ? v : null;
        }
        if (raw instanceof Integer) {
            return ((Integer) raw).longValue();
        }
        if (raw instanceof Double || raw instanceof Float) {
            double d = ((Number) raw).doubleValue();
            if (!Double.isFinite(d) || Math.rint(d) != d) return null;
            if (d < -MAX_SAFE_EPOCH_MS || d > MAX_SAFE_EPOCH_MS) return null;
            return (long) d;
        }
        return null;
    }

    @Nullable
    public static Boolean strictBoolean(@Nullable JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        Object raw = obj.opt(key);
        return (raw instanceof Boolean) ? (Boolean) raw : null;
    }

    @Nullable
    public static String sanitizeText(@Nullable JSONObject obj, String key, int maxLen) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        Object raw = obj.opt(key);
        if (!(raw instanceof String)) return null;
        String trimmed = ((String) raw).trim();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() <= maxLen ? trimmed : trimmed.substring(0, maxLen);
    }

    public static int clampListLimit(@Nullable JSONObject obj) {
        if (obj == null || !obj.has("limit") || obj.isNull("limit")) return DEFAULT_LIST_LIMIT;
        Integer raw = strictInt(obj, "limit");
        if (raw == null) return DEFAULT_LIST_LIMIT;
        return Math.max(1, Math.min(MAX_LIST_LIMIT, raw));
    }

    public static String formatEpochMsToIso(long epochMs) {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date(epochMs));
    }

    @Nullable
    public static Long parseIsoToEpochMs(@Nullable String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty() || s.length() > 64) return null;
        // Normalize trailing 'Z' to '+0000' and strip colon inside timezone offset for API 24 SimpleDateFormat.
        String normalized = s;
        if (normalized.endsWith("Z") || normalized.endsWith("z")) {
            normalized = normalized.substring(0, normalized.length() - 1) + "+0000";
        } else if (normalized.matches(".*[+-]\\d{2}:\\d{2}$")) {
            normalized = normalized.substring(0, normalized.length() - 3) + normalized.substring(normalized.length() - 2);
        }
        String[] patterns = {
                "yyyy-MM-dd'T'HH:mm:ss.SSSZ",
                "yyyy-MM-dd'T'HH:mm:ssZ",
                "yyyy-MM-dd'T'HH:mm:ss.SSS",
                "yyyy-MM-dd'T'HH:mm:ss",
                "yyyy-MM-dd",
        };
        for (String pattern : patterns) {
            try {
                SimpleDateFormat fmt = new SimpleDateFormat(pattern, Locale.US);
                fmt.setLenient(false);
                fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
                Date parsed = fmt.parse(normalized);
                if (parsed != null) return parsed.getTime();
            } catch (ParseException ignored) {
            }
        }
        return null;
    }

    public static JSONObject toMapJson(@Nullable Map<String, String> map) {
        JSONObject out = new JSONObject();
        if (map == null) return out;
        for (Map.Entry<String, String> e : map.entrySet()) {
            try {
                out.put(e.getKey(), e.getValue());
            } catch (JSONException ignored) {
            }
        }
        return out;
    }

    public static Map<String, String> fromJsonToMap(@Nullable JSONObject obj) {
        Map<String, String> out = new HashMap<>();
        if (obj == null) return out;
        Iterator<String> it = obj.keys();
        while (it.hasNext()) {
            String k = it.next();
            Object v = obj.opt(k);
            if (v != null && v != JSONObject.NULL) {
                out.put(k, String.valueOf(v));
            }
        }
        return out;
    }
}
