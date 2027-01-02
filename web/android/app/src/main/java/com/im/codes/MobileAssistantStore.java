package com.im.codes;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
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
    public static final String CAP_SMS = "sms";
    public static final String CAP_APP_NOTIFICATIONS = "appNotifications";
    public static final String CAP_ACTIONS = "actions";

    public static final String[] ALL_CAPABILITIES = {
            CAP_LOCATION,
            CAP_BACKGROUND_LOCATION,
            CAP_ALARM,
            CAP_CALENDAR,
            CAP_REMINDERS,
            CAP_SMS,
            CAP_APP_NOTIFICATIONS,
            CAP_ACTIONS,
    };

    public static final String CMD_LOCATION_GET_CURRENT = "location.get_current";
    public static final String CMD_ALARM_LIST = "alarm.list";
    public static final String CMD_ALARM_CREATE = "alarm.create";
    public static final String CMD_ALARM_CANCEL = "alarm.cancel";
    public static final String CMD_CALENDAR_LIST_EVENTS = "calendar.list_events";
    public static final String CMD_CALENDAR_CREATE_EVENT = "calendar.create_event";
    public static final String CMD_CALENDAR_UPDATE_EVENT = "calendar.update_event";
    public static final String CMD_CALENDAR_DELETE_EVENT = "calendar.delete_event";
    public static final String CMD_REMINDERS_LIST = "reminders.list";
    public static final String CMD_REMINDERS_CREATE = "reminders.create";
    public static final String CMD_REMINDERS_COMPLETE = "reminders.complete";
    public static final String CMD_REMINDERS_DELETE = "reminders.delete";
    public static final String CMD_SMS_LIST = "sms.list";

    public static final int MAX_STORED_ITEMS = 200;
    public static final int MAX_LIST_LIMIT = 50;
    public static final int DEFAULT_LIST_LIMIT = 20;
    public static final int MAX_DEDUP_ENTRIES = 128;
    public static final long DEDUP_TTL_MS = 300_000L;
    public static final int MAX_RESULT_JSON_BYTES = 32_768;
    public static final int SAFE_RESULT_BYTES = 31_500;
    public static final int MAX_COUNTDOWN_SECONDS = 7 * 24 * 3600;
    public static final int MAX_LABEL_CHARS = 200;
    public static final int MAX_DEVICE_NAME_CHARS = 120;
    public static final int MAX_TITLE_CHARS = 300;
    public static final int MAX_NOTES_CHARS = 2_000;
    public static final int MAX_URL_CHARS = 512;
    public static final int MAX_LOCATION_CHARS = 300;
    public static final int MAX_PRIORITY = 9;
    public static final long MAX_SAFE_EPOCH_MS = 9_007_199_254_740_991L;

    public static final String ERROR_CAPABILITY_DISABLED = "capability_disabled";
    public static final String ERROR_PERMISSION_DENIED = "permission_denied";
    public static final String ERROR_INVALID_REQUEST = "invalid_request";
    public static final String ERROR_INVALID_PAYLOAD = "invalid_payload";
    public static final String ERROR_NOT_FOUND = "not_found";
    public static final String ERROR_NO_WRITABLE_CALENDAR = "no_writable_calendar";
    public static final String ERROR_ACCOUNT_MISMATCH = "account_mismatch";
    public static final String ERROR_COMMAND_EXPIRED = "command_expired";
    public static final String ERROR_COMMAND_IN_FLIGHT = "command_in_flight";
    public static final String ERROR_LIMIT_REACHED = "limit_reached";
    public static final String ERROR_EXECUTION_FAILED = "execution_failed";
    public static final String ERROR_DEVICE_TIMEOUT = "device_timeout";
    public static final String ERROR_UNSUPPORTED = "unsupported_command";

    private static final String KEY_DEVICE_ID = "device_id";
    private static final String KEY_CUSTOM_DEVICE_NAME = "custom_device_name";
    private static final String KEY_CAP_PREFIX = "cap_";
    private static final String KEY_AUTH_SERVER_URL = "auth_server_url";
    private static final String KEY_AUTH_USER_ID = "auth_user_id";
    private static final String KEY_AUTH_API_KEY = "auth_api_key";
    private static final String KEY_ACTIVE_SCOPE = "active_scope";
    private static final String KEY_CACHED_LOCATION = "cached_location_envelope";
    private static final String KEY_ALARMS_JSON = "alarms_json";
    private static final String KEY_REMINDERS_JSON = "reminders_json";
    private static final String KEY_DEDUP_JSON = "dedup_json";
    private static final String KEY_SMS_FILTER_PREFIX = "sms_filter";
    private static final String KEY_SMS_FILTER_READY_PREFIX = "sms_filter_ready";
    private static final String KEY_SMS_LAST_SYNCED_ID_PREFIX = "sms_last_synced_id";
    private static final String KEY_SMS_PUSH_DEDUP_PREFIX = "sms_push_dedup";
    private static final String KEY_AUTH_SESSION_ID = "auth_session_id";
    private static final String KEY_DEVICE_REGISTERED_PREFIX = "device_registered";
    private static final String KEY_ALLOWED_BROADCAST_ACTIONS_PREFIX = "allowed_broadcast_actions";
    public static final int MAX_BROADCAST_ACTIONS = 100;
    public static final int MAX_BROADCAST_ACTION_CHARS = 128;
    private static final Pattern SAFE_BROADCAST_ACTION_PATTERN = Pattern.compile("^[A-Za-z0-9._-]{1,128}$");
    static final int MAX_SMS_PUSH_DEDUP_ENTRIES = 64;
    static final long SMS_PUSH_DEDUP_TTL_MS = 24L * 3600L * 1000L;

    private static final Pattern SAFE_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._:-]{1,128}$");
    private static final Pattern RAW_AUTHORITY_USERINFO_PATTERN = Pattern.compile("^(?:imcodes|https)://[^/?#]*@", Pattern.CASE_INSENSITIVE);
    private static final AtomicLong ACCOUNT_GENERATION = new AtomicLong(1L);
    private static final AtomicLong SMS_FILTER_VERSION = new AtomicLong(1L);
    private static final AtomicLong ACTION_SETTINGS_VERSION = new AtomicLong(1L);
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
        if ("app_notifications".equals(trimmed)) return CAP_APP_NOTIFICATIONS;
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

    /**
     * Normalize a user-supplied custom device name to match the shared 120-char
     * contract without splitting UTF-16 surrogate pairs. Blank/null resets to default.
     */
    @Nullable
    public static String normalizeCustomDeviceName(@Nullable String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        if (trimmed.length() <= MAX_DEVICE_NAME_CHARS) return trimmed;
        int end = MAX_DEVICE_NAME_CHARS;
        if (Character.isHighSurrogate(trimmed.charAt(end - 1))) {
            end -= 1;
        }
        String bounded = trimmed.substring(0, end).trim();
        return bounded.isEmpty() ? null : bounded;
    }

    /** Return the persisted device-local custom name, or {@code null} when using hardware default. */
    @Nullable
    public String getCustomDeviceName() {
        synchronized (STORE_LOCK) {
            return normalizeCustomDeviceName(backing.getString(KEY_CUSTOM_DEVICE_NAME, null));
        }
    }

    /** Persist a custom device-local name (blank/null clears back to default). */
    @Nullable
    public String setCustomDeviceName(@Nullable String rawName) {
        String normalized = normalizeCustomDeviceName(rawName);
        synchronized (STORE_LOCK) {
            if (normalized == null) {
                backing.remove(KEY_CUSTOM_DEVICE_NAME);
            } else {
                backing.putString(KEY_CUSTOM_DEVICE_NAME, normalized);
            }
            return normalized;
        }
    }

    public enum ClaimStatus {
        CLAIMED,
        IN_FLIGHT,
        COMPLETED
    }

    public static final class AuthChange {
        @Nullable public final String previousScope;
        @Nullable public final String nextScope;
        public final boolean changed;

        AuthChange(@Nullable String previousScope, @Nullable String nextScope, boolean changed) {
            this.previousScope = previousScope;
            this.nextScope = nextScope;
            this.changed = changed;
        }
    }

    public static final class MutationResult {
        public final boolean applied;
        public final boolean scopeMismatch;
        public final JSONArray array;

        private MutationResult(boolean applied, boolean scopeMismatch, JSONArray array) {
            this.applied = applied;
            this.scopeMismatch = scopeMismatch;
            this.array = array;
        }

        static MutationResult applied(JSONArray array) {
            return new MutationResult(true, false, array);
        }

        static MutationResult unchanged(JSONArray array) {
            return new MutationResult(false, false, array);
        }

        static MutationResult mismatch() {
            return new MutationResult(false, true, new JSONArray());
        }
    }

    public interface ArrayMutator {
        /** Transforms current list under STORE_LOCK. Return null to abort without saving. */
        @Nullable JSONArray mutate(JSONArray current);
    }

    public static String scopeHash(@Nullable String scopeKey) {
        if (scopeKey == null || scopeKey.isEmpty()) return "";
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(scopeKey.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(24);
            for (int i = 0; i < 12; i++) {
                sb.append(String.format(Locale.US, "%02x", digest[i] & 0xff));
            }
            return sb.toString();
        } catch (Exception ignored) {
            return Integer.toHexString(scopeKey.hashCode());
        }
    }

    private String scopedKey(String base, @Nullable String scopeKey) {
        String hash = scopeHash(scopeKey);
        return hash.isEmpty() ? null : (base + "_" + hash);
    }

    private String resolveActiveScopeLocked() {
        String s = backing.getString(KEY_ACTIVE_SCOPE, null);
        return (s == null || s.isEmpty()) ? null : s;
    }

    // ── Capabilities (ALL default false, strictly partitioned per account) ──

    public boolean isAccountMatching(@Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            return expectedScope != null && !expectedScope.isEmpty() && expectedScope.equals(active);
        }
    }

    public boolean isCapabilityEnabled(String capability) {
        String cap = normalizeCapability(capability);
        if (cap == null) return false;
        synchronized (STORE_LOCK) {
            String scope = resolveActiveScopeLocked();
            return isCapabilityEnabledForScopeLocked(cap, scope);
        }
    }

    public boolean isCapabilityEnabled(String capability, @Nullable String expectedScope, long expectedGen) {
        String cap = normalizeCapability(capability);
        if (cap == null) return false;
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            return isCapabilityEnabledForScopeLocked(cap, expectedScope);
        }
    }

    private boolean isCapabilityEnabledForScopeLocked(String cap, @Nullable String scope) {
        String locKey = scopedKey(KEY_CAP_PREFIX + CAP_LOCATION, scope);
        String capKey = scopedKey(KEY_CAP_PREFIX + cap, scope);
        if (locKey == null || capKey == null) return false;
        if (CAP_BACKGROUND_LOCATION.equals(cap) && !backing.getBoolean(locKey, false)) {
            return false;
        }
        return backing.getBoolean(capKey, false);
    }

    public void setCapabilityEnabled(String capability, boolean enabled) {
        String cap = normalizeCapability(capability);
        if (cap == null) return;
        synchronized (STORE_LOCK) {
            setCapabilityEnabledForScopeLocked(cap, resolveActiveScopeLocked(), enabled);
        }
    }

    public boolean setCapabilityEnabledScoped(
            String capability,
            boolean enabled,
            @Nullable String expectedScope,
            long expectedGen) {
        String cap = normalizeCapability(capability);
        if (cap == null) return false;
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            return setCapabilityEnabledForScopeLocked(cap, expectedScope, enabled);
        }
    }

    private boolean setCapabilityEnabledForScopeLocked(String cap, @Nullable String scope, boolean enabled) {
        String capKey = scopedKey(KEY_CAP_PREFIX + cap, scope);
        String locKey = scopedKey(KEY_CAP_PREFIX + CAP_LOCATION, scope);
        String bgKey = scopedKey(KEY_CAP_PREFIX + CAP_BACKGROUND_LOCATION, scope);
        if (capKey == null || locKey == null || bgKey == null) return false;
        backing.putBoolean(capKey, enabled);
        if (CAP_LOCATION.equals(cap) && !enabled) {
            backing.putBoolean(bgKey, false);
        } else if (CAP_BACKGROUND_LOCATION.equals(cap) && enabled) {
            backing.putBoolean(locKey, true);
        }
        return true;
    }

    public JSONObject getStoredCapabilities() {
        JSONObject out = new JSONObject();
        synchronized (STORE_LOCK) {
            String scope = resolveActiveScopeLocked();
            String locKey = scopedKey(KEY_CAP_PREFIX + CAP_LOCATION, scope);
            String bgKey = scopedKey(KEY_CAP_PREFIX + CAP_BACKGROUND_LOCATION, scope);
            String alarmKey = scopedKey(KEY_CAP_PREFIX + CAP_ALARM, scope);
            String calKey = scopedKey(KEY_CAP_PREFIX + CAP_CALENDAR, scope);
            String remKey = scopedKey(KEY_CAP_PREFIX + CAP_REMINDERS, scope);
            String smsKey = scopedKey(KEY_CAP_PREFIX + CAP_SMS, scope);
            String appNotifKey = scopedKey(KEY_CAP_PREFIX + CAP_APP_NOTIFICATIONS, scope);
            String actionsKey = scopedKey(KEY_CAP_PREFIX + CAP_ACTIONS, scope);
            boolean loc = locKey != null && backing.getBoolean(locKey, false);
            try {
                out.put(CAP_LOCATION, loc);
                out.put(CAP_BACKGROUND_LOCATION, loc && bgKey != null && backing.getBoolean(bgKey, false));
                out.put(CAP_ALARM, alarmKey != null && backing.getBoolean(alarmKey, false));
                out.put(CAP_CALENDAR, calKey != null && backing.getBoolean(calKey, false));
                out.put(CAP_REMINDERS, remKey != null && backing.getBoolean(remKey, false));
                out.put(CAP_SMS, smsKey != null && backing.getBoolean(smsKey, false));
                out.put(CAP_APP_NOTIFICATIONS, appNotifKey != null && backing.getBoolean(appNotifKey, false));
                out.put(CAP_ACTIONS, actionsKey != null && backing.getBoolean(actionsKey, false));
            } catch (JSONException ignored) {
            }
        }
        return out;
    }

    // ── Auth & Account Isolation ─────────────────────────────────────────────

    @Nullable
    public String getActiveScope() {
        synchronized (STORE_LOCK) {
            return resolveActiveScopeLocked();
        }
    }

    private void resetAccountScopedRuntimeLocked(@Nullable String prevScope, @Nullable String nextScope) {
        ACCOUNT_GENERATION.incrementAndGet();
        SMS_FILTER_VERSION.incrementAndGet();
        ACTION_SETTINGS_VERSION.incrementAndGet();
        backing.remove(KEY_CACHED_LOCATION);
        backing.remove(KEY_DEDUP_JSON);
        removeSmsWatermarkForScopeLocked(prevScope);
        removeSmsWatermarkForScopeLocked(nextScope);
        removeSmsFilterForScopeLocked(prevScope);
        removeSmsFilterForScopeLocked(nextScope);
        removeSmsFilterReadyForScopeLocked(prevScope);
        removeSmsFilterReadyForScopeLocked(nextScope);
        removeSmsPushDedupForScopeLocked(prevScope);
        removeSmsPushDedupForScopeLocked(nextScope);
        removeAllowedBroadcastActionsForScopeLocked(prevScope);
        removeAllowedBroadcastActionsForScopeLocked(nextScope);
        removeDeviceRegisteredForScopeLocked(prevScope);
        removeDeviceRegisteredForScopeLocked(nextScope);
        IN_FLIGHT_COMMANDS.clear();
        if (nextScope != null) {
            backing.putString(KEY_ACTIVE_SCOPE, nextScope);
            backing.putString(KEY_AUTH_SESSION_ID, UUID.randomUUID().toString());
        } else {
            backing.remove(KEY_ACTIVE_SCOPE);
            backing.remove(KEY_AUTH_SESSION_ID);
        }
        STORE_LOCK.notifyAll();
    }

    public AuthChange configureAuthWithResult(@Nullable String rawServerUrl, @Nullable String rawUserId, @Nullable String rawApiKey) {
        String normalized = normalizeOrigin(rawServerUrl);
        String userId = rawUserId != null ? rawUserId.trim() : "";
        String apiKey = rawApiKey != null ? rawApiKey.trim() : "";
        if (normalized == null || userId.isEmpty() || apiKey.isEmpty()) {
            return new AuthChange(getActiveScope(), getActiveScope(), false);
        }
        String nextScope = makeScopeKey(normalized, userId);
        synchronized (STORE_LOCK) {
            String prevScope = resolveActiveScopeLocked();
            boolean changed = !nextScope.equals(prevScope);
            if (changed) {
                resetAccountScopedRuntimeLocked(prevScope, nextScope);
            }
            backing.putString(KEY_AUTH_SERVER_URL, normalized);
            backing.putString(KEY_AUTH_USER_ID, userId);
            backing.putString(KEY_AUTH_API_KEY, apiKey);
            return new AuthChange(prevScope, nextScope, changed);
        }
    }

    public boolean configureAuth(@Nullable String rawServerUrl, @Nullable String rawUserId, @Nullable String rawApiKey) {
        String normalized = normalizeOrigin(rawServerUrl);
        String userId = rawUserId != null ? rawUserId.trim() : "";
        String apiKey = rawApiKey != null ? rawApiKey.trim() : "";
        if (normalized == null || userId.isEmpty() || apiKey.isEmpty()) {
            return false;
        }
        configureAuthWithResult(normalized, userId, apiKey);
        return true;
    }

    public AuthChange clearAuthWithResult() {
        synchronized (STORE_LOCK) {
            String prevScope = resolveActiveScopeLocked();
            backing.remove(KEY_AUTH_SERVER_URL);
            backing.remove(KEY_AUTH_USER_ID);
            backing.remove(KEY_AUTH_API_KEY);
            resetAccountScopedRuntimeLocked(prevScope, null);
            return new AuthChange(prevScope, null, prevScope != null);
        }
    }

    public void clearAuth() {
        clearAuthWithResult();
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
                            resetAccountScopedRuntimeLocked(prevScope, nextScope);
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
        AuthChange change;
        if (serverUrl == null || userId == null || apiKey == null) {
            change = store.clearAuthWithResult();
        } else {
            change = store.configureAuthWithResult(serverUrl, userId, apiKey);
        }
        if (change.changed) {
            MobileAssistantAlarmHelper.handleAccountChanged(context, change);
        }
    }

    // ── Account-Scoped Cached Location ───────────────────────────────────────

    public boolean saveCachedLocation(JSONObject location, @Nullable String expectedScope, long expectedGen) {
        return saveAndMergeCachedLocation(location, expectedScope, expectedGen) != null;
    }

    /**
     * Store a location fix monotonically for the active account scope. When the
     * incoming snapshot matches the stored fix (`timestampMs`, `latitude`,
     * `longitude`), missing or blank place fields (`address`, `locality`) inherit
     * the previously resolved values so re-reads or partial geocodes never wipe them.
     *
     * @return the persisted (possibly merged) snapshot, or {@code null} if rejected
     */
    @Nullable
    public JSONObject saveAndMergeCachedLocation(
            JSONObject location,
            @Nullable String expectedScope,
            long expectedGen) {
        if (location == null) return null;
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return null;
            String currentScope = backing.getString(KEY_ACTIVE_SCOPE, null);
            if (expectedScope != null && !expectedScope.equals(currentScope)) return null;
            if (currentScope == null || currentScope.isEmpty()) return null;
            JSONObject existing = readCachedLocationLocked(currentScope);
            long incomingTs = location.optLong("timestampMs", -1L);
            if (existing != null && incomingTs >= 0L) {
                long existingTs = existing.optLong("timestampMs", -1L);
                if (existingTs > incomingTs) {
                    return null;
                }
            }
            JSONObject toStore = (existing != null && isSameLocationFix(existing, location))
                    ? mergeSameFixPlaceFields(existing, location)
                    : location;
            try {
                JSONObject env = new JSONObject();
                env.put("scope", currentScope);
                env.put("location", toStore);
                backing.putString(KEY_CACHED_LOCATION, env.toString());
                return cloneJson(toStore);
            } catch (JSONException ignored) {
                return null;
            }
        }
    }

    /**
     * Write reverse-geocoded place fields only if the stored cache still holds the
     * exact same fix (`timestampMs`, `latitude`, `longitude`) for this account scope.
     * Returns {@code true} only when new or updated place metadata was persisted.
     */
    public boolean enrichCachedLocationIfSameFix(
            JSONObject enriched,
            @Nullable String expectedScope,
            long expectedGen) {
        if (enriched == null) return false;
        boolean hasPlace = readTrimmedPlace(enriched, "address") != null
                || readTrimmedPlace(enriched, "locality") != null;
        if (!hasPlace) return false;
        return mergeCachedLocationIfSameFixInternal(enriched, expectedScope, expectedGen, true) != null;
    }

    /**
     * Merge a candidate snapshot with the cached place metadata if the cache still
     * holds the exact same fix (`timestampMs`, `latitude`, `longitude`). Persists
     * the merged result only when it adds or updates `address`/`locality`.
     *
     * @return the merged snapshot when the same fix is still cached, else {@code null}
     */
    @Nullable
    public JSONObject mergeCachedLocationIfSameFix(
            JSONObject candidate,
            @Nullable String expectedScope,
            long expectedGen) {
        if (candidate == null) return null;
        return mergeCachedLocationIfSameFixInternal(candidate, expectedScope, expectedGen, false);
    }

    @Nullable
    private JSONObject mergeCachedLocationIfSameFixInternal(
            JSONObject candidate,
            @Nullable String expectedScope,
            long expectedGen,
            boolean requireWrite) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return null;
            String currentScope = backing.getString(KEY_ACTIVE_SCOPE, null);
            if (expectedScope != null && !expectedScope.equals(currentScope)) return null;
            if (currentScope == null || currentScope.isEmpty()) return null;
            JSONObject existing = readCachedLocationLocked(currentScope);
            if (existing == null || !isSameLocationFix(existing, candidate)) {
                return null;
            }
            JSONObject merged = mergeSameFixPlaceFields(existing, candidate);
            boolean placeChanged = !equalsNullable(
                    readTrimmedPlace(existing, "address"),
                    readTrimmedPlace(merged, "address"))
                    || !equalsNullable(
                    readTrimmedPlace(existing, "locality"),
                    readTrimmedPlace(merged, "locality"));
            if (placeChanged) {
                try {
                    JSONObject env = new JSONObject();
                    env.put("scope", currentScope);
                    env.put("location", merged);
                    backing.putString(KEY_CACHED_LOCATION, env.toString());
                } catch (JSONException ignored) {
                    return null;
                }
            } else if (requireWrite) {
                return null;
            }
            return cloneJson(merged);
        }
    }

    private static JSONObject mergeSameFixPlaceFields(JSONObject existing, JSONObject incoming) {
        JSONObject merged = cloneJson(incoming);
        mergePlaceField(merged, existing, incoming, "address");
        mergePlaceField(merged, existing, incoming, "locality");
        return merged;
    }

    private static void mergePlaceField(
            JSONObject target,
            JSONObject existing,
            JSONObject incoming,
            String key) {
        String incomingVal = readTrimmedPlace(incoming, key);
        String existingVal = readTrimmedPlace(existing, key);
        String resolved = incomingVal != null ? incomingVal : existingVal;
        try {
            if (resolved != null) {
                target.put(key, resolved);
            } else {
                target.remove(key);
            }
        } catch (JSONException ignored) {
        }
    }

    @Nullable
    private static String readTrimmedPlace(JSONObject obj, String key) {
        Object raw = obj.opt(key);
        if (!(raw instanceof String)) return null;
        String trimmed = ((String) raw).trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static boolean equalsNullable(@Nullable String a, @Nullable String b) {
        return a == null ? b == null : a.equals(b);
    }

    private static JSONObject cloneJson(JSONObject src) {
        try {
            return new JSONObject(src.toString());
        } catch (JSONException ignored) {
            return src;
        }
    }

    @Nullable
    private JSONObject readCachedLocationLocked(String currentScope) {
        String raw = backing.getString(KEY_CACHED_LOCATION, null);
        if (raw == null || raw.isEmpty()) return null;
        try {
            JSONObject env = new JSONObject(raw);
            if (!currentScope.equals(env.optString("scope", ""))) return null;
            return env.optJSONObject("location");
        } catch (JSONException ignored) {
            return null;
        }
    }

    private static boolean isSameLocationFix(JSONObject a, JSONObject b) {
        return a.optLong("timestampMs", Long.MIN_VALUE) == b.optLong("timestampMs", Long.MAX_VALUE)
                && Double.compare(a.optDouble("latitude", Double.NaN), b.optDouble("latitude", Double.NaN)) == 0
                && Double.compare(a.optDouble("longitude", Double.NaN), b.optDouble("longitude", Double.NaN)) == 0;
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

    // ── Account-Scoped SMS Filter & Incremental Watermark ────────────────────

    private void removeSmsWatermarkForScopeLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_SMS_LAST_SYNCED_ID_PREFIX, scopeKey);
        if (key != null) {
            backing.remove(key);
        }
    }

    private void removeSmsFilterForScopeLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_SMS_FILTER_PREFIX, scopeKey);
        if (key != null) {
            backing.remove(key);
        }
    }

    private void removeSmsFilterReadyForScopeLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_SMS_FILTER_READY_PREFIX, scopeKey);
        if (key != null) {
            backing.remove(key);
        }
    }

    private void markSmsFilterReadyLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_SMS_FILTER_READY_PREFIX, scopeKey);
        if (key != null) {
            backing.putBoolean(key, true);
        }
    }

    private void removeDeviceRegisteredForScopeLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_DEVICE_REGISTERED_PREFIX, scopeKey);
        if (key != null) {
            backing.remove(key);
        }
    }

    /**
     * Returns the persisted cross-process login-session token for the active account.
     * Regenerated on every account switch and cleared on logout so stale notifications
     * from a previous A login cannot execute after logout and re-login to A.
     */
    @Nullable
    public String getAuthSessionId() {
        synchronized (STORE_LOCK) {
            String existing = backing.getString(KEY_AUTH_SESSION_ID, null);
            if (existing != null && !existing.trim().isEmpty()) {
                return existing.trim();
            }
            if (resolveActiveScopeLocked() != null) {
                String generated = UUID.randomUUID().toString();
                backing.putString(KEY_AUTH_SESSION_ID, generated);
                return generated;
            }
            return null;
        }
    }

    public boolean matchesAuthSession(
            @Nullable String expectedScope,
            long expectedGen,
            @Nullable String expectedAuthSessionId) {
        if (expectedAuthSessionId == null || expectedAuthSessionId.trim().isEmpty()) {
            return false;
        }
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            String liveSession = backing.getString(KEY_AUTH_SESSION_ID, null);
            return liveSession != null && expectedAuthSessionId.trim().equals(liveSession.trim());
        }
    }

    public boolean isCurrentAuthSessionId(@Nullable String expectedAuthSessionId) {
        if (expectedAuthSessionId == null || expectedAuthSessionId.trim().isEmpty()) {
            return false;
        }
        synchronized (STORE_LOCK) {
            String active = resolveActiveScopeLocked();
            if (active == null) return false;
            String liveSession = backing.getString(KEY_AUTH_SESSION_ID, null);
            return liveSession != null && expectedAuthSessionId.trim().equals(liveSession.trim());
        }
    }

    public boolean isSmsFilterReady(@Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            String key = scopedKey(KEY_SMS_FILTER_READY_PREFIX, expectedScope);
            return key != null && backing.getBoolean(key, false);
        }
    }

    public boolean isDeviceRegisteredForActiveAccount(@Nullable String expectedServerOrigin) {
        synchronized (STORE_LOCK) {
            String active = resolveActiveScopeLocked();
            if (active == null) return false;
            if (expectedServerOrigin != null) {
                String normalized = normalizeOrigin(expectedServerOrigin);
                String authUrl = backing.getString(KEY_AUTH_SERVER_URL, null);
                if (normalized == null || authUrl == null || !normalized.equals(authUrl)) {
                    return false;
                }
            }
            String key = scopedKey(KEY_DEVICE_REGISTERED_PREFIX, active);
            return key != null && backing.getBoolean(key, false);
        }
    }

    @Nullable
    public String getRegisteredDeviceIdForServer(@Nullable String expectedServerOrigin) {
        if (!isDeviceRegisteredForActiveAccount(expectedServerOrigin)) {
            return null;
        }
        String devId = getDeviceId();
        return (devId == null || devId.trim().isEmpty()) ? null : devId.trim();
    }

    public boolean setDeviceRegisteredScoped(boolean registered, @Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            String key = scopedKey(KEY_DEVICE_REGISTERED_PREFIX, expectedScope);
            if (key == null) return false;
            backing.putBoolean(key, registered);
            return true;
        }
    }

    public boolean clearDeviceRegisteredIfServerMatches(@Nullable String expectedServerOrigin) {
        synchronized (STORE_LOCK) {
            String active = resolveActiveScopeLocked();
            if (active == null) return false;
            if (expectedServerOrigin != null) {
                String normalized = normalizeOrigin(expectedServerOrigin);
                String authUrl = backing.getString(KEY_AUTH_SERVER_URL, null);
                if (normalized == null || authUrl == null || !normalized.equals(authUrl)) {
                    return false;
                }
            }
            String key = scopedKey(KEY_DEVICE_REGISTERED_PREFIX, active);
            if (key == null) return false;
            backing.putBoolean(key, false);
            return true;
        }
    }

    private void removeSmsPushDedupForScopeLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_SMS_PUSH_DEDUP_PREFIX, scopeKey);
        if (key != null) {
            backing.remove(key);
        }
    }

    /** Bounded, non-plaintext fingerprint of an ACKed direct {@code android_push} fallback SMS. */
    static final class AckedPushFingerprint {
        final String fingerprint;
        final long messageTimestampMs;
        final long ackedAtMs;
        final String sourceMsgId;

        AckedPushFingerprint(String fingerprint, long messageTimestampMs, long ackedAtMs, String sourceMsgId) {
            this.fingerprint = fingerprint;
            this.messageTimestampMs = messageTimestampMs;
            this.ackedAtMs = ackedAtMs;
            this.sourceMsgId = sourceMsgId;
        }
    }

    List<AckedPushFingerprint> loadAckedPushFingerprints(
            @Nullable String expectedScope,
            long expectedGen,
            long nowMs) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return new ArrayList<>();
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return new ArrayList<>();
            }
            return readAckedPushFingerprintsLocked(expectedScope, nowMs);
        }
    }

    boolean recordAckedPushFingerprints(
            List<AckedPushFingerprint> additions,
            @Nullable String expectedScope,
            long expectedGen,
            long nowMs) {
        if (additions == null || additions.isEmpty()) return true;
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            List<AckedPushFingerprint> merged = readAckedPushFingerprintsLocked(expectedScope, nowMs);
            for (AckedPushFingerprint entry : additions) {
                if (entry == null || entry.fingerprint == null || entry.fingerprint.isEmpty()) continue;
                int existingIdx = -1;
                if (entry.sourceMsgId != null && !entry.sourceMsgId.isEmpty()) {
                    for (int i = 0; i < merged.size(); i++) {
                        if (entry.sourceMsgId.equals(merged.get(i).sourceMsgId)) {
                            existingIdx = i;
                            break;
                        }
                    }
                }
                if (existingIdx >= 0) {
                    // Upsert by non-empty sourceMsgId so duplicate ACKs never mint extra credits.
                    merged.set(existingIdx, entry);
                } else {
                    merged.add(entry);
                }
            }
            writeAckedPushFingerprintsLocked(expectedScope, merged, nowMs);
            return true;
        }
    }

    boolean saveRemainingAckedPushFingerprints(
            List<AckedPushFingerprint> remaining,
            @Nullable String expectedScope,
            long expectedGen,
            long nowMs) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            writeAckedPushFingerprintsLocked(expectedScope, remaining != null ? remaining : new ArrayList<>(), nowMs);
            return true;
        }
    }

    private List<AckedPushFingerprint> readAckedPushFingerprintsLocked(@Nullable String scopeKey, long nowMs) {
        List<AckedPushFingerprint> out = new ArrayList<>();
        String key = scopedKey(KEY_SMS_PUSH_DEDUP_PREFIX, scopeKey);
        if (key == null) return out;
        String raw = backing.getString(key, null);
        if (raw == null || raw.trim().isEmpty()) return out;
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                String fp = obj.optString("fp", "");
                if (fp.isEmpty()) continue;
                long ts = obj.optLong("ts", 0L);
                long ackedAt = obj.optLong("ackedAt", 0L);
                if (ackedAt > 0L && nowMs > ackedAt && (nowMs - ackedAt) > SMS_PUSH_DEDUP_TTL_MS) {
                    continue;
                }
                String srcId = obj.optString("srcId", "");
                out.add(new AckedPushFingerprint(fp, ts, ackedAt, srcId));
            }
        } catch (JSONException ignored) {
        }
        return out;
    }

    private void writeAckedPushFingerprintsLocked(
            @Nullable String scopeKey,
            List<AckedPushFingerprint> entries,
            long nowMs) {
        String key = scopedKey(KEY_SMS_PUSH_DEDUP_PREFIX, scopeKey);
        if (key == null) return;
        List<AckedPushFingerprint> live = new ArrayList<>();
        for (AckedPushFingerprint entry : entries) {
            if (entry == null || entry.fingerprint == null || entry.fingerprint.isEmpty()) continue;
            if (entry.ackedAtMs > 0L && nowMs > entry.ackedAtMs && (nowMs - entry.ackedAtMs) > SMS_PUSH_DEDUP_TTL_MS) {
                continue;
            }
            live.add(entry);
        }
        int start = Math.max(0, live.size() - MAX_SMS_PUSH_DEDUP_ENTRIES);
        if (start >= live.size()) {
            backing.remove(key);
            return;
        }
        JSONArray arr = new JSONArray();
        for (int i = start; i < live.size(); i++) {
            AckedPushFingerprint entry = live.get(i);
            try {
                JSONObject obj = new JSONObject();
                obj.put("fp", entry.fingerprint);
                obj.put("ts", entry.messageTimestampMs);
                obj.put("ackedAt", entry.ackedAtMs);
                obj.put("srcId", entry.sourceMsgId);
                arr.put(obj);
            } catch (JSONException ignored) {
            }
        }
        backing.putString(key, arr.toString());
    }

    /** Returns raw persisted SMS filter JSON for the active account, or {@code null} when unset. */
    @Nullable
    public String getSmsFilterJson() {
        synchronized (STORE_LOCK) {
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, resolveActiveScopeLocked());
            if (key == null) return null;
            String raw = backing.getString(key, null);
            return (raw == null || raw.trim().isEmpty()) ? null : raw;
        }
    }

    /** Account-checked raw SMS filter JSON reader; returns {@code null} on mismatch or when unset. */
    @Nullable
    public String getSmsFilterJson(@Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return null;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return null;
            }
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, expectedScope);
            if (key == null) return null;
            String raw = backing.getString(key, null);
            return (raw == null || raw.trim().isEmpty()) ? null : raw;
        }
    }

    /** Immutable snapshot pairing an SMS filter config with its monotonic version. */
    public static final class SmsFilterSnapshot {
        public final MobileAssistantSmsHelper.SmsFilterConfig config;
        public final long version;

        SmsFilterSnapshot(MobileAssistantSmsHelper.SmsFilterConfig config, long version) {
            this.config = config;
            this.version = version;
        }
    }

    public long currentSmsFilterVersion() {
        return SMS_FILTER_VERSION.get();
    }

    /** Reads the account-scoped SMS filter and its version atomically under STORE_LOCK. */
    public SmsFilterSnapshot getSmsFilterSnapshot(@Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            long version = SMS_FILTER_VERSION.get();
            if (expectedGen != ACCOUNT_GENERATION.get()) {
                return new SmsFilterSnapshot(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig(), version);
            }
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return new SmsFilterSnapshot(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig(), version);
            }
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, expectedScope);
            if (key == null) {
                return new SmsFilterSnapshot(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig(), version);
            }
            String raw = backing.getString(key, null);
            if (raw == null || raw.trim().isEmpty()) {
                return new SmsFilterSnapshot(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig(), version);
            }
            try {
                return new SmsFilterSnapshot(MobileAssistantSmsHelper.SmsFilterConfig.fromJson(new JSONObject(raw)), version);
            } catch (JSONException ignored) {
                return new SmsFilterSnapshot(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig(), version);
            }
        }
    }

    public MobileAssistantSmsHelper.SmsFilterConfig getSmsFilterConfig() {
        String raw = getSmsFilterJson();
        if (raw == null) {
            return MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
        }
        try {
            return MobileAssistantSmsHelper.SmsFilterConfig.fromJson(new JSONObject(raw));
        } catch (JSONException ignored) {
            return MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
        }
    }

    /** Account-checked SMS filter config reader; fails closed to default ({@code blockOtp=true}) on mismatch. */
    public MobileAssistantSmsHelper.SmsFilterConfig getSmsFilterConfig(@Nullable String expectedScope, long expectedGen) {
        return getSmsFilterSnapshot(expectedScope, expectedGen).config;
    }

    public void setSmsFilter(MobileAssistantSmsHelper.SmsFilterConfig config) {
        MobileAssistantSmsHelper.SmsFilterConfig safe = config != null
                ? config
                : MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
        synchronized (STORE_LOCK) {
            String scope = resolveActiveScopeLocked();
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, scope);
            if (key != null) {
                backing.putString(key, safe.toJson().toString());
                markSmsFilterReadyLocked(scope);
                SMS_FILTER_VERSION.incrementAndGet();
            }
        }
    }

    /** Account-checked writer for SMS filter config (used after async server refresh or options update). */
    public boolean setSmsFilterScoped(
            MobileAssistantSmsHelper.SmsFilterConfig config,
            @Nullable String expectedScope,
            long expectedGen) {
        MobileAssistantSmsHelper.SmsFilterConfig safe = config != null
                ? config
                : MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, expectedScope);
            if (key == null) return false;
            backing.putString(key, safe.toJson().toString());
            markSmsFilterReadyLocked(expectedScope);
            SMS_FILTER_VERSION.incrementAndGet();
            return true;
        }
    }

    /**
     * Compare-and-swap writer for SMS filter config so stale async server refreshes
     * cannot overwrite newer local edits or account resets.
     */
    public boolean setSmsFilterIfUnchanged(
            MobileAssistantSmsHelper.SmsFilterConfig config,
            @Nullable String expectedScope,
            long expectedGen,
            long expectedFilterVersion) {
        MobileAssistantSmsHelper.SmsFilterConfig safe = config != null
                ? config
                : MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            if (expectedFilterVersion != SMS_FILTER_VERSION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, expectedScope);
            if (key == null) return false;
            backing.putString(key, safe.toJson().toString());
            markSmsFilterReadyLocked(expectedScope);
            SMS_FILTER_VERSION.incrementAndGet();
            return true;
        }
    }

    static boolean patchIncludesAppRules(@Nullable JSONObject patch) {
        if (patch == null) return false;
        return patch.has("allowApps") && !patch.isNull("allowApps") && patch.optJSONArray("allowApps") != null
                && patch.has("denyApps") && !patch.isNull("denyApps") && patch.optJSONArray("denyApps") != null;
    }

    /** Atomically reads, merges a JSON patch, persists, and bumps SMS_FILTER_VERSION. */
    @Nullable
    public MobileAssistantSmsHelper.SmsFilterConfig updateSmsFilterFromPatch(
            @Nullable JSONObject patch,
            @Nullable String expectedScope,
            long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return null;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return null;
            }
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, expectedScope);
            if (key == null) return null;
            MobileAssistantSmsHelper.SmsFilterConfig cur = MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
            String raw = backing.getString(key, null);
            if (raw != null && !raw.trim().isEmpty()) {
                try {
                    cur = MobileAssistantSmsHelper.SmsFilterConfig.fromJson(new JSONObject(raw));
                } catch (JSONException ignored) {
                }
            }
            MobileAssistantSmsHelper.SmsFilterConfig next = cur.mergeFromJson(patch);
            backing.putString(key, next.toJson().toString());
            // Partial SMS-only patches lack allowApps/denyApps and must not mark app rules ready.
            if (patchIncludesAppRules(patch)) {
                markSmsFilterReadyLocked(expectedScope);
            }
            SMS_FILTER_VERSION.incrementAndGet();
            return next;
        }
    }

    /** Returns whether on-device OTP filtering is enabled for the active account (default {@code true}). */
    public boolean isSmsBlockOtp() {
        return getSmsFilterConfig().blockOtp;
    }

    // ── Account-Scoped Reverse Action Broadcast Allowlist (Case-Sensitive) ──

    public static boolean isValidBroadcastActionName(@Nullable String raw) {
        if (raw == null) return false;
        String trimmed = raw.trim();
        return !trimmed.isEmpty()
                && trimmed.length() <= MAX_BROADCAST_ACTION_CHARS
                && SAFE_BROADCAST_ACTION_PATTERN.matcher(trimmed).matches();
    }

    public static List<String> sanitizeBroadcastActionList(@Nullable List<String> raw) {
        List<String> out = new ArrayList<>();
        if (raw == null || raw.isEmpty()) return out;
        Set<String> seen = new HashSet<>();
        for (String item : raw) {
            if (out.size() >= MAX_BROADCAST_ACTIONS) break;
            if (item == null) continue;
            String trimmed = item.trim();
            if (!isValidBroadcastActionName(trimmed)) continue;
            // Android IntentFilter matches action strings case-sensitively.
            if (seen.add(trimmed)) {
                out.add(trimmed);
            }
        }
        return out;
    }

    public long currentActionSettingsVersion() {
        return ACTION_SETTINGS_VERSION.get();
    }

    private void removeAllowedBroadcastActionsForScopeLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_ALLOWED_BROADCAST_ACTIONS_PREFIX, scopeKey);
        if (key != null) {
            backing.remove(key);
        }
    }

    public List<String> getAllowedBroadcastActions() {
        synchronized (STORE_LOCK) {
            return readAllowedBroadcastActionsLocked(resolveActiveScopeLocked());
        }
    }

    public List<String> getAllowedBroadcastActions(@Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return new ArrayList<>();
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return new ArrayList<>();
            }
            return readAllowedBroadcastActionsLocked(expectedScope);
        }
    }

    public boolean isBroadcastActionAllowed(@Nullable String actionName, @Nullable String expectedScope, long expectedGen) {
        if (!isValidBroadcastActionName(actionName)) return false;
        String clean = actionName.trim();
        List<String> allowlist = getAllowedBroadcastActions(expectedScope, expectedGen);
        for (String entry : allowlist) {
            if (clean.equals(entry)) {
                return true;
            }
        }
        return false;
    }

    public boolean setAllowedBroadcastActionsScoped(
            @Nullable List<String> actions,
            @Nullable String expectedScope,
            long expectedGen) {
        List<String> safe = sanitizeBroadcastActionList(actions);
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            writeAllowedBroadcastActionsLocked(expectedScope, safe);
            ACTION_SETTINGS_VERSION.incrementAndGet();
            return true;
        }
    }

    public boolean setAllowedBroadcastActionsIfUnchanged(
            @Nullable List<String> actions,
            @Nullable String expectedScope,
            long expectedGen,
            long expectedVersion) {
        List<String> safe = sanitizeBroadcastActionList(actions);
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            if (expectedVersion != ACTION_SETTINGS_VERSION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            writeAllowedBroadcastActionsLocked(expectedScope, safe);
            ACTION_SETTINGS_VERSION.incrementAndGet();
            return true;
        }
    }

    private List<String> readAllowedBroadcastActionsLocked(@Nullable String scopeKey) {
        List<String> out = new ArrayList<>();
        String key = scopedKey(KEY_ALLOWED_BROADCAST_ACTIONS_PREFIX, scopeKey);
        if (key == null) return out;
        String raw = backing.getString(key, null);
        if (raw == null || raw.trim().isEmpty()) return out;
        try {
            JSONArray arr = new JSONArray(raw);
            List<String> parsed = new ArrayList<>();
            for (int i = 0; i < arr.length() && parsed.size() < MAX_BROADCAST_ACTIONS * 2; i++) {
                Object item = arr.opt(i);
                if (item instanceof String) {
                    parsed.add((String) item);
                }
            }
            return sanitizeBroadcastActionList(parsed);
        } catch (JSONException ignored) {
            return out;
        }
    }

    private void writeAllowedBroadcastActionsLocked(@Nullable String scopeKey, List<String> actions) {
        String key = scopedKey(KEY_ALLOWED_BROADCAST_ACTIONS_PREFIX, scopeKey);
        if (key == null) return;
        JSONArray arr = new JSONArray();
        for (String item : actions) {
            arr.put(item);
        }
        backing.putString(key, arr.toString());
    }

    /** Account-checked OTP shield reader; fails closed to {@code true} on scope/generation mismatch. */
    public boolean isSmsBlockOtp(@Nullable String expectedScope, long expectedGen) {
        return getSmsFilterConfig(expectedScope, expectedGen).blockOtp;
    }

    public void setSmsBlockOtp(boolean blockOtp) {
        synchronized (STORE_LOCK) {
            String scope = resolveActiveScopeLocked();
            String key = scopedKey(KEY_SMS_FILTER_PREFIX, scope);
            if (key == null) return;
            MobileAssistantSmsHelper.SmsFilterConfig cur = MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
            String raw = backing.getString(key, null);
            if (raw != null && !raw.trim().isEmpty()) {
                try {
                    cur = MobileAssistantSmsHelper.SmsFilterConfig.fromJson(new JSONObject(raw));
                } catch (JSONException ignored) {
                }
            }
            MobileAssistantSmsHelper.SmsFilterConfig updated = cur.withBlockOtp(blockOtp);
            backing.putString(key, updated.toJson().toString());
            SMS_FILTER_VERSION.incrementAndGet();
        }
    }

    /**
     * Atomically seeds the initial SMS watermark (if unset) and enables {@link #CAP_SMS}
     * while {@code (expectedScope, expectedGen)} still matches the active account.
     * Refuses to enable when {@code maxInboxId < 0} or on account mismatch.
     */
    public long enableSmsWithSeededWatermark(long maxInboxId, @Nullable String expectedScope, long expectedGen) {
        if (maxInboxId < 0L) return -1L;
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return -1L;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return -1L;
            }
            long current = readSmsWatermarkLocked(expectedScope);
            long effectiveWatermark = current >= 0L ? current : maxInboxId;
            if (current < 0L) {
                String wmKey = scopedKey(KEY_SMS_LAST_SYNCED_ID_PREFIX, expectedScope);
                if (wmKey == null) return -1L;
                backing.putString(wmKey, Long.toString(effectiveWatermark));
            }
            if (!setCapabilityEnabledForScopeLocked(CAP_SMS, expectedScope, true)) {
                return -1L;
            }
            return effectiveWatermark;
        }
    }

    /** Returns last ACKed system inbox `_id`, or {@code -1L} when unset. */
    public long getLastSyncedSmsId() {
        synchronized (STORE_LOCK) {
            return readSmsWatermarkLocked(resolveActiveScopeLocked());
        }
    }

    /** Account-checked reader for the incremental SMS sync watermark ({@code -1L} if unset or mismatched). */
    public long getLastSyncedSmsId(@Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return -1L;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return -1L;
            }
            return readSmsWatermarkLocked(expectedScope);
        }
    }

    public void setLastSyncedSmsId(long smsId) {
        synchronized (STORE_LOCK) {
            String key = scopedKey(KEY_SMS_LAST_SYNCED_ID_PREFIX, resolveActiveScopeLocked());
            if (key == null) return;
            if (smsId < 0L) {
                backing.remove(key);
            } else {
                backing.putString(key, Long.toString(smsId));
            }
        }
    }

    /**
     * Atomically seeds the initial SMS watermark to {@code maxInboxId} only if unset ({@code < 0})
     * and the account still matches. Returns the resulting watermark, or {@code -1L} on mismatch.
     */
    public long seedLastSyncedSmsIdIfUnset(long maxInboxId, @Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return -1L;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return -1L;
            }
            long current = readSmsWatermarkLocked(expectedScope);
            if (current >= 0L) {
                return current;
            }
            long seed = Math.max(0L, maxInboxId);
            String key = scopedKey(KEY_SMS_LAST_SYNCED_ID_PREFIX, expectedScope);
            if (key != null) {
                backing.putString(key, Long.toString(seed));
            }
            return seed;
        }
    }

    /**
     * Monotonically advances the SMS watermark only while {@code (expectedScope, expectedGen)}
     * still match the active account.
     */
    public boolean advanceLastSyncedSmsId(long candidateId, @Nullable String expectedScope, long expectedGen) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) return false;
            String active = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(active)) {
                return false;
            }
            long current = readSmsWatermarkLocked(expectedScope);
            if (candidateId > current) {
                String key = scopedKey(KEY_SMS_LAST_SYNCED_ID_PREFIX, expectedScope);
                if (key != null) {
                    backing.putString(key, Long.toString(candidateId));
                }
            }
            return true;
        }
    }

    private long readSmsWatermarkLocked(@Nullable String scopeKey) {
        String key = scopedKey(KEY_SMS_LAST_SYNCED_ID_PREFIX, scopeKey);
        if (key == null) return -1L;
        String raw = backing.getString(key, null);
        if (raw == null || raw.trim().isEmpty()) return -1L;
        try {
            long val = Long.parseLong(raw.trim());
            return val >= 0L ? val : -1L;
        } catch (NumberFormatException ignored) {
            return -1L;
        }
    }

    // ── Persisted Alarms & Reminders (scoped per account, atomic RMW, max 200) ──

    public JSONArray loadAlarms() {
        synchronized (STORE_LOCK) {
            return loadJsonArrayForScopeLocked(KEY_ALARMS_JSON, resolveActiveScopeLocked());
        }
    }

    public JSONArray loadAlarmsForScope(@Nullable String scopeKey) {
        synchronized (STORE_LOCK) {
            return loadJsonArrayForScopeLocked(KEY_ALARMS_JSON, scopeKey);
        }
    }

    public void saveAlarms(JSONArray alarms) {
        synchronized (STORE_LOCK) {
            saveJsonArrayForScopeLocked(KEY_ALARMS_JSON, resolveActiveScopeLocked(), alarms);
        }
    }

    /** Atomically reads, mutates, and persists the active account's alarms under STORE_LOCK. */
    public JSONArray mutateAlarms(ArrayMutator mutator) {
        return mutateAlarmsScoped(getActiveScope(), currentAccountGeneration(), mutator).array;
    }

    /**
     * Atomically verifies {@code (expectedScope, expectedGen)} under STORE_LOCK before reading,
     * mutating, or writing alarms. Aborts with {@code scopeMismatch=true} if the account switched.
     */
    public MutationResult mutateAlarmsScoped(@Nullable String expectedScope, long expectedGen, ArrayMutator mutator) {
        return mutateJsonArrayScoped(KEY_ALARMS_JSON, expectedScope, expectedGen, mutator);
    }

    public JSONArray loadReminders() {
        synchronized (STORE_LOCK) {
            return loadJsonArrayForScopeLocked(KEY_REMINDERS_JSON, resolveActiveScopeLocked());
        }
    }

    public JSONArray loadRemindersForScope(@Nullable String scopeKey) {
        synchronized (STORE_LOCK) {
            return loadJsonArrayForScopeLocked(KEY_REMINDERS_JSON, scopeKey);
        }
    }

    public void saveReminders(JSONArray reminders) {
        synchronized (STORE_LOCK) {
            saveJsonArrayForScopeLocked(KEY_REMINDERS_JSON, resolveActiveScopeLocked(), reminders);
        }
    }

    /** Atomically reads, mutates, and persists the active account's reminders under STORE_LOCK. */
    public JSONArray mutateReminders(ArrayMutator mutator) {
        return mutateRemindersScoped(getActiveScope(), currentAccountGeneration(), mutator).array;
    }

    /**
     * Atomically verifies {@code (expectedScope, expectedGen)} under STORE_LOCK before reading,
     * mutating, or writing reminders. Aborts with {@code scopeMismatch=true} if the account switched.
     */
    public MutationResult mutateRemindersScoped(@Nullable String expectedScope, long expectedGen, ArrayMutator mutator) {
        return mutateJsonArrayScoped(KEY_REMINDERS_JSON, expectedScope, expectedGen, mutator);
    }

    private MutationResult mutateJsonArrayScoped(
            String baseKey,
            @Nullable String expectedScope,
            long expectedGen,
            ArrayMutator mutator) {
        synchronized (STORE_LOCK) {
            if (expectedGen != ACCOUNT_GENERATION.get()) {
                return MutationResult.mismatch();
            }
            String activeScope = resolveActiveScopeLocked();
            if (expectedScope == null || expectedScope.isEmpty() || !expectedScope.equals(activeScope)) {
                return MutationResult.mismatch();
            }
            JSONArray current = loadJsonArrayForScopeLocked(baseKey, expectedScope);
            JSONArray next = mutator.mutate(current);
            if (next == null) {
                return MutationResult.unchanged(current);
            }
            saveJsonArrayForScopeLocked(baseKey, expectedScope, next);
            return MutationResult.applied(next);
        }
    }

    private JSONArray loadJsonArrayForScopeLocked(String baseKey, @Nullable String scopeKey) {
        String key = scopedKey(baseKey, scopeKey);
        if (key == null) return new JSONArray();
        String raw = backing.getString(key, null);
        if (raw == null || raw.isEmpty()) return new JSONArray();
        try {
            return new JSONArray(raw);
        } catch (JSONException ignored) {
            return new JSONArray();
        }
    }

    private void saveJsonArrayForScopeLocked(String baseKey, @Nullable String scopeKey, JSONArray array) {
        String key = scopedKey(baseKey, scopeKey);
        if (key == null) return;
        JSONArray bounded = array != null ? array : new JSONArray();
        if (bounded.length() > MAX_STORED_ITEMS) {
            JSONArray trimmed = new JSONArray();
            int start = bounded.length() - MAX_STORED_ITEMS;
            for (int i = start; i < bounded.length(); i++) {
                trimmed.put(bounded.opt(i));
            }
            bounded = trimmed;
        }
        backing.putString(key, bounded.toString());
    }

    // ── Command Deduplication (WS + SSE/FCM shared, bounded 128) ─────────────

    public ClaimStatus tryClaimCommandDetailed(String commandId, String scopeKey, long nowMs) {
        if (!isValidId(commandId) || scopeKey == null || scopeKey.isEmpty()) return ClaimStatus.IN_FLIGHT;
        String dedupKey = scopeKey + "|" + commandId;
        synchronized (STORE_LOCK) {
            JSONObject map = pruneDedupLocked(nowMs);
            if (map.has(dedupKey)) {
                return ClaimStatus.COMPLETED;
            }
            if (IN_FLIGHT_COMMANDS.contains(dedupKey)) {
                return ClaimStatus.IN_FLIGHT;
            }
            IN_FLIGHT_COMMANDS.add(dedupKey);
            return ClaimStatus.CLAIMED;
        }
    }

    public boolean tryClaimCommand(String commandId, String scopeKey, long nowMs) {
        return tryClaimCommandDetailed(commandId, scopeKey, nowMs) == ClaimStatus.CLAIMED;
    }

    /**
     * Waits up to {@code timeoutMs} for an in-flight duplicate command owned by another wake channel
     * to finish and populate its real result. Returns {@code null} if still in flight or released.
     */
    @Nullable
    public JSONObject awaitCommandResult(String commandId, String scopeKey, long timeoutMs, long expectedGen) {
        if (!isValidId(commandId) || scopeKey == null || scopeKey.isEmpty()) return null;
        String dedupKey = scopeKey + "|" + commandId;
        long deadlineMs = System.currentTimeMillis() + Math.max(0L, timeoutMs);
        synchronized (STORE_LOCK) {
            while (true) {
                if (expectedGen != ACCOUNT_GENERATION.get()) return null;
                JSONObject map = pruneDedupLocked(System.currentTimeMillis());
                JSONObject entry = map.optJSONObject(dedupKey);
                if (entry != null) {
                    return entry.optJSONObject("result");
                }
                if (!IN_FLIGHT_COMMANDS.contains(dedupKey)) {
                    return null;
                }
                long remaining = deadlineMs - System.currentTimeMillis();
                if (remaining <= 0L) {
                    return null;
                }
                try {
                    STORE_LOCK.wait(Math.min(remaining, 500L));
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
        }
    }

    public void releaseCommandClaim(String commandId, String scopeKey) {
        if (commandId == null || scopeKey == null) return;
        synchronized (STORE_LOCK) {
            IN_FLIGHT_COMMANDS.remove(scopeKey + "|" + commandId);
            STORE_LOCK.notifyAll();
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
            STORE_LOCK.notifyAll();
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

    public static JSONObject skipReportErrorResult(String errorCode, @Nullable String errorMessage) {
        JSONObject out = errorResult(errorCode, errorMessage);
        try {
            out.put("skipReport", true);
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

    /**
     * Strictly validates a hierarchical deep-link URL for calendar events and reminders.
     * Allows only {@code imcodes://} and {@code https://} with no userinfo, whitespace,
     * or control characters (no implicit trimming).
     */
    @Nullable
    public static String normalizeDeepLinkUrl(@Nullable String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_URL_CHARS) return null;
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch <= 0x1F || ch == 0x7F || Character.isWhitespace(ch)) {
                return null;
            }
        }
        String lower = raw.toLowerCase(Locale.US);
        if (!lower.startsWith("imcodes://") && !lower.startsWith("https://")) {
            return null;
        }
        if (RAW_AUTHORITY_USERINFO_PATTERN.matcher(raw).find()) return null;
        try {
            java.net.URI uri = new java.net.URI(raw);
            String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "";
            if (!"imcodes".equals(scheme) && !"https".equals(scheme)) {
                return null;
            }
            if (uri.getRawUserInfo() != null) {
                return null;
            }
            if ("https".equals(scheme)) {
                String host = uri.getHost();
                if (host == null || host.isEmpty()) return null;
            } else {
                String host = uri.getHost();
                String rawPath = uri.getRawPath();
                boolean hasHost = host != null && !host.isEmpty();
                boolean hasPath = rawPath != null && !rawPath.replaceAll("^/+", "").isEmpty();
                if (!hasHost && !hasPath) return null;
            }
            return raw;
        } catch (Exception ignored) {
            return null;
        }
    }

    @Nullable
    public static String sanitizeUrl(@Nullable JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        Object raw = obj.opt(key);
        if (!(raw instanceof String)) return null;
        return normalizeDeepLinkUrl((String) raw);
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
