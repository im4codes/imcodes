package com.im.codes;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * Handles reverse Personal Assistant action pushes ({@code type="mobile_assistant.action"})
 * delivered over SSE, FCM, or optional JPush extras payloads.
 *
 * Security invariants:
 *   - Strictly disabled by default ({@link MobileAssistantStore#CAP_ACTIONS} = {@code false});
 *     when disabled, performs ZERO network traffic, notifications, broadcasts, or acks.
 *   - UI actions use {@link PendingIntent#getActivity} directly targeting the non-exported
 *     {@link MobileAssistantActionActivity} (zero BroadcastReceiver trampolines on Android 12+).
 *   - Every notification binds the persisted {@code authSessionId} so logout + re-login to the
 *     same account invalidates stale notifications even across process restarts.
 *   - Zero silent SMS sending or silent calling (strictly ACTION_SENDTO / ACTION_DIAL).
 *   - Broadcast actions require an exact case-sensitive match in {@code allowedBroadcastActions},
 *     a mandatory explicit non-self {@code packageName}, and strictly bounded string extras.
 */
final class MobileAssistantActionHelper {
    private static final String TAG = "MobileAssistantAction";

    static final String PUSH_TYPE_ACTION = "mobile_assistant.action";
    static final String ACTION_MOBILE_ASSISTANT_ACTION = "com.im.codes.action.MOBILE_ASSISTANT_ACTION";
    static final String KEY_JPUSH_EXTRA = "cn.jpush.android.EXTRA";
    static final int ACTION_NOTIFICATION_BASE_ID = 40_000;
    static final int ACTION_NOTIFICATION_RANGE = 10_000;
    static final String OWN_PACKAGE_FALLBACK = "com.im.codes";

    static final String TYPE_OPEN_URL = "open_url";
    static final String TYPE_DIAL_PHONE = "dial_phone";
    static final String TYPE_COMPOSE_SMS = "compose_sms";
    static final String TYPE_COMPOSE_EMAIL = "compose_email";
    static final String TYPE_OPEN_NAVIGATION = "open_navigation";
    static final String TYPE_COPY_CLIPBOARD = "copy_clipboard";
    static final String TYPE_ANDROID_BROADCAST = "android_broadcast";

    static final String INTENT_ACTION_VIEW = "android.intent.action.VIEW";
    static final String INTENT_ACTION_DIAL = "android.intent.action.DIAL";
    static final String INTENT_ACTION_SENDTO = "android.intent.action.SENDTO";

    static final String EXTRA_ACTION_ID = "pa_action_id";
    static final String EXTRA_ACTION_TYPE = "pa_action_type";
    static final String EXTRA_PAYLOAD_JSON = "pa_payload_json";
    static final String EXTRA_TITLE = "pa_title";
    static final String EXTRA_BODY = "pa_body";
    static final String EXTRA_EXPIRES_AT = "pa_expires_at";
    static final String EXTRA_DEVICE_ID = "pa_device_id";
    static final String EXTRA_USER_ID = "pa_user_id";
    static final String EXTRA_SERVER_ORIGIN = "pa_server_origin";
    static final String EXTRA_AUTH_SESSION_ID = "pa_auth_session_id";
    static final String EXTRA_NOTIFICATION_ID = "pa_notification_id";

    static final int MAX_ID_CHARS = 128;
    static final int MAX_URL_CHARS = 2_048;
    static final int MAX_PHONE_CHARS = 32;
    static final int MAX_RECIPIENTS = 20;
    static final int MAX_EMAIL_CHARS = 320;
    static final int MAX_EMAIL_SUBJECT_CHARS = 200;
    static final int MAX_EMAIL_BODY_CHARS = 4_000;
    static final int MAX_SMS_BODY_CHARS = 2_000;
    static final int MAX_DESTINATION_CHARS = 300;
    static final int MAX_CLIPBOARD_CHARS = 4_096;
    static final int MAX_BROADCAST_ACTION_CHARS = 128;
    static final int MAX_EXTRA_KEY_CHARS = 64;
    static final int MAX_EXTRAS_BYTES = 2_048;
    static final int MAX_ERROR_CHARS = 500;
    static final int MAX_RESULT_BYTES = 8_192;

    private static final int HTTP_TIMEOUT_MS = 12_000;
    private static final int MAX_HTTP_RESPONSE_BYTES = 64 * 1024;
    private static final int MAX_ACKED_DEDUP = 128;

    private static final Pattern SAFE_ACTION_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._:-]{1,128}$");
    private static final Pattern SAFE_PHONE_PATTERN = Pattern.compile("^[0-9+*#() -]{1,32}$");
    private static final Pattern DIGIT_PATTERN = Pattern.compile("\\d");
    private static final Pattern SAFE_BROADCAST_ACTION_PATTERN = Pattern.compile("^[A-Za-z0-9._-]{1,128}$");
    private static final Pattern CONTROL_CHAR_PATTERN = Pattern.compile("[\\x00-\\x1F\\x7F]");
    private static final Pattern WHITESPACE_OR_CONTROL_PATTERN = Pattern.compile("[\\s\\x00-\\x1F\\x7F]");
    private static final Pattern URL_SCHEME_PREFIX_PATTERN = Pattern.compile("^(?:https?|imcodes)://", Pattern.CASE_INSENSITIVE);
    private static final Pattern URL_USERINFO_PATTERN = Pattern.compile("^(?:https?|imcodes)://[^/?#]*@", Pattern.CASE_INSENSITIVE);
    private static final String[] VALID_NAV_MODES = {"driving", "walking", "transit", "bicycling"};

    private static final Object NOTIFICATION_IDS_LOCK = new Object();
    private static final Set<Integer> ACTIVE_NOTIFICATION_IDS = new HashSet<>();
    private static final Object ACK_LOCK = new Object();
    private static final LinkedHashMap<String, Boolean> ACKED_ACTION_IDS = new LinkedHashMap<>(32, 0.75f, false);

    private static final ExecutorService ACTION_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-action");
        t.setDaemon(true);
        return t;
    });

    interface HttpTransport {
        MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) throws Exception;
        MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) throws Exception;
    }

    interface Clock {
        long nowMs();
    }

    interface NotificationPresenter {
        boolean postActionNotification(
                String actionId,
                String actionType,
                String title,
                String body,
                JSONObject payload,
                long expiresAtMs,
                @Nullable String deviceId,
                String userId,
                String serverOrigin,
                String authSessionId);
    }

    interface BroadcastSender {
        void sendBroadcast(ActionSpec spec) throws Exception;
    }

    interface ActionExecutor {
        String execute(ActionSpec spec) throws Exception;
    }

    static final class ActionSpec {
        final boolean ok;
        @Nullable final String error;
        final String actionType;
        @Nullable final String intentAction;
        @Nullable final String uriString;
        @Nullable final String smsBody;
        final List<String> emailRecipients;
        @Nullable final String emailSubject;
        @Nullable final String emailBody;
        @Nullable final String clipboardText;
        @Nullable final String broadcastAction;
        @Nullable final String broadcastPackage;
        final Map<String, String> broadcastExtras;

        private ActionSpec(
                boolean ok,
                @Nullable String error,
                String actionType,
                @Nullable String intentAction,
                @Nullable String uriString,
                @Nullable String smsBody,
                List<String> emailRecipients,
                @Nullable String emailSubject,
                @Nullable String emailBody,
                @Nullable String clipboardText,
                @Nullable String broadcastAction,
                @Nullable String broadcastPackage,
                Map<String, String> broadcastExtras) {
            this.ok = ok;
            this.error = error;
            this.actionType = actionType != null ? actionType : "";
            this.intentAction = intentAction;
            this.uriString = uriString;
            this.smsBody = smsBody;
            this.emailRecipients = emailRecipients != null
                    ? Collections.unmodifiableList(new ArrayList<>(emailRecipients))
                    : Collections.emptyList();
            this.emailSubject = emailSubject;
            this.emailBody = emailBody;
            this.clipboardText = clipboardText;
            this.broadcastAction = broadcastAction;
            this.broadcastPackage = broadcastPackage;
            this.broadcastExtras = broadcastExtras != null
                    ? Collections.unmodifiableMap(new LinkedHashMap<>(broadcastExtras))
                    : Collections.emptyMap();
        }

        static ActionSpec fail(String actionType, String error) {
            return new ActionSpec(false, error, actionType, null, null, null, null, null, null, null, null, null, null);
        }

        static ActionSpec viewIntent(String actionType, String uriString) {
            return new ActionSpec(true, null, actionType, INTENT_ACTION_VIEW, uriString, null, null, null, null, null, null, null, null);
        }

        static ActionSpec dialIntent(String uriString) {
            return new ActionSpec(true, null, TYPE_DIAL_PHONE, INTENT_ACTION_DIAL, uriString, null, null, null, null, null, null, null, null);
        }

        static ActionSpec smsIntent(String uriString, String smsBody) {
            return new ActionSpec(true, null, TYPE_COMPOSE_SMS, INTENT_ACTION_SENDTO, uriString, smsBody, null, null, null, null, null, null, null);
        }

        static ActionSpec emailIntent(List<String> recipients, @Nullable String subject, @Nullable String body) {
            return new ActionSpec(true, null, TYPE_COMPOSE_EMAIL, INTENT_ACTION_SENDTO, "mailto:", null, recipients, subject, body, null, null, null, null);
        }

        static ActionSpec clipboard(String text) {
            return new ActionSpec(true, null, TYPE_COPY_CLIPBOARD, null, null, null, null, null, null, text, null, null, null);
        }

        static ActionSpec broadcast(String action, String pkg, Map<String, String> extras) {
            return new ActionSpec(true, null, TYPE_ANDROID_BROADCAST, action, null, null, null, null, null, null, action, pkg, extras);
        }
    }

    static final class ActionTapRequest {
        final String actionId;
        final String actionType;
        final String payloadJson;
        final long expiresAtMs;
        final String targetDeviceId;
        final String expectedUserId;
        final String expectedOriginRaw;
        final String expectedAuthSessionId;
        final int notificationId;

        ActionTapRequest(
                String actionId,
                String actionType,
                @Nullable String payloadJson,
                long expiresAtMs,
                @Nullable String targetDeviceId,
                @Nullable String expectedUserId,
                @Nullable String expectedOriginRaw,
                @Nullable String expectedAuthSessionId,
                int notificationId) {
            this.actionId = trimOrEmpty(actionId);
            this.actionType = trimOrEmpty(actionType);
            this.payloadJson = payloadJson != null ? payloadJson : "";
            this.expiresAtMs = expiresAtMs;
            this.targetDeviceId = trimOrEmpty(targetDeviceId);
            this.expectedUserId = trimOrEmpty(expectedUserId);
            this.expectedOriginRaw = trimOrEmpty(expectedOriginRaw);
            this.expectedAuthSessionId = trimOrEmpty(expectedAuthSessionId);
            this.notificationId = notificationId;
        }
    }

    private MobileAssistantActionHelper() {}

    // ── Push & Optional JPush Extras Extraction ──────────────────────────────

    public static boolean isActionPushEvent(@Nullable JSONObject data) {
        return extractActionPushMap(null, data) != null;
    }

    public static boolean isActionPushMap(@Nullable Map<String, String> data) {
        return extractActionPushMap(data) != null;
    }

    /**
     * Extracts normalized action push fields from flat {@code data}, root {@code type},
     * nested {@code extras}, {@code notification.android.extras}, or {@code cn.jpush.android.EXTRA}
     * (object or JSON string). Returns {@code null} when not a valid {@code mobile_assistant.action} push.
     */
    @Nullable
    static Map<String, String> extractActionPushMap(@Nullable JSONObject root, @Nullable JSONObject data) {
        JSONObject[] candidates = new JSONObject[5];
        int count = 0;
        if (data != null) {
            candidates[count++] = data;
            JSONObject nested = parseEmbeddedJsonObject(data.opt("extras"));
            if (nested != null) candidates[count++] = nested;
            JSONObject jpush = parseEmbeddedJsonObject(data.opt(KEY_JPUSH_EXTRA));
            if (jpush != null) candidates[count++] = jpush;
        }
        if (root != null) {
            if (PUSH_TYPE_ACTION.equals(root.optString("type", ""))) {
                candidates[count++] = root;
            }
            JSONObject rootExtras = parseEmbeddedJsonObject(root.opt("extras"));
            if (rootExtras != null && count < candidates.length) candidates[count++] = rootExtras;
            JSONObject jpushRoot = parseEmbeddedJsonObject(root.opt(KEY_JPUSH_EXTRA));
            if (jpushRoot != null && count < candidates.length) candidates[count++] = jpushRoot;
            JSONObject notif = root.optJSONObject("notification");
            if (notif != null) {
                JSONObject androidObj = notif.optJSONObject("android");
                JSONObject androidExtras = androidObj != null ? parseEmbeddedJsonObject(androidObj.opt("extras")) : null;
                if (androidExtras != null && count < candidates.length) candidates[count++] = androidExtras;
            }
        }
        for (int i = 0; i < count; i++) {
            JSONObject obj = candidates[i];
            if (obj != null && PUSH_TYPE_ACTION.equals(trimOrEmpty(obj.optString("type", "")))) {
                return MobileAssistantStore.fromJsonToMap(obj);
            }
        }
        return null;
    }

    @Nullable
    static Map<String, String> extractActionPushMap(@Nullable Map<String, String> data) {
        if (data == null || data.isEmpty()) {
            return null;
        }
        if (PUSH_TYPE_ACTION.equals(trimOrEmpty(data.get("type")))) {
            return new HashMap<>(data);
        }
        String[] extraKeys = {"extras", KEY_JPUSH_EXTRA};
        for (String key : extraKeys) {
            JSONObject parsed = parseEmbeddedJsonObject(data.get(key));
            if (parsed != null && PUSH_TYPE_ACTION.equals(trimOrEmpty(parsed.optString("type", "")))) {
                return MobileAssistantStore.fromJsonToMap(parsed);
            }
        }
        String notifRaw = data.get("notification");
        if (notifRaw != null && !notifRaw.trim().isEmpty()) {
            JSONObject notifObj = parseEmbeddedJsonObject(notifRaw);
            if (notifObj != null) {
                JSONObject androidObj = notifObj.optJSONObject("android");
                JSONObject androidExtras = androidObj != null ? parseEmbeddedJsonObject(androidObj.opt("extras")) : null;
                if (androidExtras != null && PUSH_TYPE_ACTION.equals(trimOrEmpty(androidExtras.optString("type", "")))) {
                    return MobileAssistantStore.fromJsonToMap(androidExtras);
                }
            }
        }
        return null;
    }

    @Nullable
    private static JSONObject parseEmbeddedJsonObject(@Nullable Object raw) {
        if (raw == null || raw == JSONObject.NULL) {
            return null;
        }
        if (raw instanceof JSONObject) {
            return (JSONObject) raw;
        }
        if (raw instanceof String) {
            String trimmed = ((String) raw).trim();
            if (!trimmed.startsWith("{")) {
                return null;
            }
            try {
                return new JSONObject(trimmed);
            } catch (JSONException ignored) {
                return null;
            }
        }
        return null;
    }

    public static void handleActionPushFromJson(Context context, @Nullable JSONObject data) {
        Map<String, String> extracted = extractActionPushMap(null, data);
        if (extracted != null) {
            handleActionPush(context, extracted);
        }
    }

    public static void handleActionPush(Context context, @Nullable Map<String, String> data) {
        if (context == null) {
            return;
        }
        final Map<String, String> normalized = extractActionPushMap(data);
        if (normalized == null) {
            return;
        }
        final Context appCtx = context.getApplicationContext();
        final MobileAssistantStore store = new MobileAssistantStore(appCtx);
        final MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        final long capturedGen = store.currentAccountGeneration();
        final String capturedScope = auth != null ? auth.scopeKey() : null;
        final String capturedSessionId = store.getAuthSessionId();
        if (capturedScope == null
                || capturedSessionId == null
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, capturedScope, capturedGen)) {
            return;
        }

        ACTION_EXECUTOR.execute(() -> processActionPush(
                normalized,
                store,
                new DefaultHttpTransport(),
                (actionId, actionType, title, body, payload, expiresAtMs, deviceId, userId, serverOrigin, authSessionId) ->
                        postActionNotification(appCtx, actionId, actionType, title, body, payload, expiresAtMs, deviceId, userId, serverOrigin, authSessionId),
                spec -> dispatchExplicitBroadcast(appCtx, spec),
                System::currentTimeMillis,
                appCtx.getPackageName(),
                capturedScope,
                capturedGen,
                capturedSessionId
        ));
    }

    static void cancelActionNotifications(@Nullable Context context) {
        if (context == null) {
            return;
        }
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) {
            return;
        }
        int[] ids;
        synchronized (NOTIFICATION_IDS_LOCK) {
            ids = new int[ACTIVE_NOTIFICATION_IDS.size()];
            int i = 0;
            for (Integer id : ACTIVE_NOTIFICATION_IDS) {
                ids[i++] = id;
            }
            ACTIVE_NOTIFICATION_IDS.clear();
        }
        for (int id : ids) {
            try {
                manager.cancel(id);
            } catch (RuntimeException ignored) {
            }
        }
    }

    /**
     * Fetches the latest {@code allowedBroadcastActions} from
     * {@code GET /api/mobile-assistant/actions/settings} using CAS.
     * Strictly aborts with zero HTTP calls when {@code actions} capability is disabled
     * or the account/session changed.
     */
    static boolean refreshAllowedBroadcastActionsIfPossible(
            MobileAssistantStore store,
            HttpTransport http,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, expectedScope, expectedGen)) {
            return false;
        }
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null || expectedScope == null || !expectedScope.equals(auth.scopeKey())) {
            return false;
        }
        long startVersion = store.currentActionSettingsVersion();
        try {
            String url = auth.serverUrl + "/api/mobile-assistant/actions/settings";
            MobileAssistantBackgroundRunner.HttpResponse resp = http.get(url, auth.apiKey);
            if (resp == null || resp.statusCode < 200 || resp.statusCode >= 300) {
                return false;
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, expectedScope, expectedGen)) {
                return false;
            }
            JSONObject root = new JSONObject(resp.body);
            if (!root.optBoolean("ok", false)) {
                return false;
            }
            JSONObject settings = root.optJSONObject("settings");
            if (settings == null) {
                return false;
            }
            JSONArray arr = settings.optJSONArray("allowedBroadcastActions");
            List<String> list = new ArrayList<>();
            if (arr != null) {
                for (int i = 0; i < arr.length() && list.size() < MobileAssistantStore.MAX_BROADCAST_ACTIONS * 2; i++) {
                    Object item = arr.opt(i);
                    if (item instanceof String) {
                        list.add((String) item);
                    }
                }
            }
            return store.setAllowedBroadcastActionsIfUnchanged(list, expectedScope, expectedGen, startVersion);
        } catch (Throwable t) {
            logDebug("Action settings refresh skipped", t);
            return false;
        }
    }

    static void refreshAllowedBroadcastActionsAsync(Context context) {
        if (context == null) {
            return;
        }
        final Context appCtx = context.getApplicationContext();
        final MobileAssistantStore store = new MobileAssistantStore(appCtx);
        final MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        final long gen = store.currentAccountGeneration();
        final String scope = auth != null ? auth.scopeKey() : null;
        if (scope == null || !store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, scope, gen)) {
            return;
        }
        ACTION_EXECUTOR.execute(() -> refreshAllowedBroadcastActionsIfPossible(
                store, new DefaultHttpTransport(), scope, gen
        ));
    }

    static boolean processActionPush(
            @Nullable Map<String, String> data,
            MobileAssistantStore store,
            HttpTransport http,
            NotificationPresenter presenter,
            BroadcastSender broadcastSender,
            Clock clock,
            @Nullable String ownPackageName,
            @Nullable String expectedScope,
            long expectedGen,
            @Nullable String expectedAuthSessionId) {
        Map<String, String> normalized = extractActionPushMap(data);
        if (normalized == null) {
            return false;
        }
        if (!store.matchesAuthSession(expectedScope, expectedGen, expectedAuthSessionId)
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, expectedScope, expectedGen)) {
            return false;
        }
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null || expectedScope == null || !expectedScope.equals(auth.scopeKey())) {
            return false;
        }

        String actionId = trimOrEmpty(normalized.get("actionId"));
        if (!isValidActionId(actionId)) {
            return false;
        }
        String localDeviceId = store.getDeviceId();
        String pushDeviceId = trimOrEmpty(normalized.get("deviceId"));
        if (!pushDeviceId.isEmpty() && !localDeviceId.equals(pushDeviceId)) {
            return false;
        }
        String pushUserId = trimOrEmpty(normalized.get("userId"));
        if (!pushUserId.isEmpty() && !auth.userId.equals(pushUserId)) {
            return false;
        }
        String pushOriginRaw = trimOrEmpty(normalized.get("serverOrigin"));
        if (!pushOriginRaw.isEmpty()) {
            String pushOrigin = MobileAssistantStore.normalizeOrigin(pushOriginRaw);
            if (pushOrigin == null || !pushOrigin.equals(auth.serverUrl)) {
                return false;
            }
        }
        long pushExpiresAt = parseLongSafe(normalized.get("expiresAt"));
        if (pushExpiresAt > 0L && clock.nowMs() >= pushExpiresAt) {
            return false;
        }

        JSONObject actionObj;
        try {
            String getUrl = auth.serverUrl + "/api/mobile-assistant/actions/" + encodePathSegment(actionId);
            MobileAssistantBackgroundRunner.HttpResponse resp = http.get(getUrl, auth.apiKey);
            if (resp == null || resp.statusCode < 200 || resp.statusCode >= 300) {
                return false;
            }
            JSONObject root = new JSONObject(resp.body);
            if (!root.optBoolean("ok", false)) {
                return false;
            }
            actionObj = root.optJSONObject("action");
            if (actionObj == null) {
                return false;
            }
        } catch (Throwable t) {
            logWarn("Failed to fetch action " + actionId, t);
            return false;
        }

        if (!store.matchesAuthSession(expectedScope, expectedGen, expectedAuthSessionId)
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, expectedScope, expectedGen)) {
            return false;
        }
        if (!"pending".equals(trimOrEmpty(actionObj.optString("status", "")))) {
            return false;
        }
        String targetDeviceId = actionObj.isNull("deviceId") ? "" : trimOrEmpty(actionObj.optString("deviceId", ""));
        if (!targetDeviceId.isEmpty() && !localDeviceId.equals(targetDeviceId)) {
            return false;
        }
        long expiresAtMs = actionObj.optLong("expiresAt", pushExpiresAt);
        if (expiresAtMs > 0L && clock.nowMs() >= expiresAtMs) {
            return false;
        }

        String actionType = trimOrEmpty(actionObj.optString("actionType", ""));
        String title = trimOrEmpty(actionObj.optString("title", ""));
        String body = trimOrEmpty(actionObj.optString("body", ""));
        JSONObject payload = actionObj.optJSONObject("payload");
        if (payload == null) {
            payload = new JSONObject();
        }

        if (TYPE_ANDROID_BROADCAST.equals(actionType)) {
            refreshAllowedBroadcastActionsIfPossible(store, http, expectedScope, expectedGen);
            // Re-check capability, login session, and expiry AFTER the async settings refresh.
            if (!store.matchesAuthSession(expectedScope, expectedGen, expectedAuthSessionId)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, expectedScope, expectedGen)) {
                return false;
            }
            if (expiresAtMs > 0L && clock.nowMs() >= expiresAtMs) {
                return false;
            }
            List<String> allowed = store.getAllowedBroadcastActions(expectedScope, expectedGen);
            ActionSpec spec = parseAndValidateAction(actionType, payload, allowed, true, ownPackageName);
            if (!spec.ok) {
                postAck(http, auth, actionId, localDeviceId, false, null, spec.error);
                return false;
            }
            try {
                broadcastSender.sendBroadcast(spec);
                JSONObject result = new JSONObject();
                result.put("actionType", TYPE_ANDROID_BROADCAST);
                result.put("executedVia", "broadcast");
                result.put("action", spec.broadcastAction);
                return postAck(http, auth, actionId, localDeviceId, true, result, null);
            } catch (Throwable t) {
                postAck(http, auth, actionId, localDeviceId, false, null, t.getMessage());
                return false;
            }
        }

        ActionSpec spec = parseAndValidateAction(
                actionType,
                payload,
                store.getAllowedBroadcastActions(expectedScope, expectedGen),
                true,
                ownPackageName
        );
        if (!spec.ok) {
            postAck(http, auth, actionId, localDeviceId, false, null, spec.error);
            return false;
        }
        String displayTitle = !title.isEmpty() ? title : actionType;
        boolean posted = presenter.postActionNotification(
                actionId,
                actionType,
                displayTitle,
                body,
                payload,
                expiresAtMs,
                targetDeviceId.isEmpty() ? null : targetDeviceId,
                auth.userId,
                auth.serverUrl,
                expectedAuthSessionId
        );
        if (!posted) {
            postAck(http, auth, actionId, localDeviceId, false, null, "failed to post action notification");
        }
        return posted;
    }

    /**
     * Foreground entry point invoked directly by {@link MobileAssistantActionActivity}
     * via {@link PendingIntent#getActivity} (zero BroadcastReceiver trampoline).
     */
    public static void handleActionActivityLaunch(Activity activity, @Nullable Intent intent) {
        if (activity == null || intent == null || !ACTION_MOBILE_ASSISTANT_ACTION.equals(intent.getAction())) {
            return;
        }
        final Context appCtx = activity.getApplicationContext();
        final ActionTapRequest request = new ActionTapRequest(
                intent.getStringExtra(EXTRA_ACTION_ID),
                intent.getStringExtra(EXTRA_ACTION_TYPE),
                intent.getStringExtra(EXTRA_PAYLOAD_JSON),
                intent.getLongExtra(EXTRA_EXPIRES_AT, 0L),
                intent.getStringExtra(EXTRA_DEVICE_ID),
                intent.getStringExtra(EXTRA_USER_ID),
                intent.getStringExtra(EXTRA_SERVER_ORIGIN),
                intent.getStringExtra(EXTRA_AUTH_SESSION_ID),
                intent.getIntExtra(EXTRA_NOTIFICATION_ID, -1)
        );
        if (request.notificationId >= 0) {
            NotificationManager manager = appCtx.getSystemService(NotificationManager.class);
            if (manager != null) {
                try {
                    manager.cancel(request.notificationId);
                } catch (RuntimeException ignored) {
                }
            }
            synchronized (NOTIFICATION_IDS_LOCK) {
                ACTIVE_NOTIFICATION_IDS.remove(request.notificationId);
            }
        }
        final MobileAssistantStore store = new MobileAssistantStore(appCtx);
        handleActionTap(
                request,
                store,
                new DefaultHttpTransport(),
                spec -> executeActionSpec(activity, spec),
                System::currentTimeMillis,
                appCtx.getPackageName(),
                true
        );
    }

    /**
     * Validates capability, persisted login session, expiry, and action spec before executing
     * directly in the foreground. Disabled capability, stale session, or expired action exits
     * immediately with ZERO execution and ZERO ack network traffic.
     */
    static boolean handleActionTap(
            ActionTapRequest request,
            MobileAssistantStore store,
            HttpTransport http,
            ActionExecutor executor,
            Clock clock,
            @Nullable String ownPackageName,
            boolean asyncAck) {
        if (request == null || !isValidActionId(request.actionId)) {
            return false;
        }
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        long capturedGen = store.currentAccountGeneration();
        if (auth == null) {
            return false;
        }
        String capturedScope = auth.scopeKey();
        if (!store.isCurrentAuthSessionId(request.expectedAuthSessionId)) {
            return false;
        }
        if (!request.expectedUserId.isEmpty() && !auth.userId.equals(request.expectedUserId)) {
            return false;
        }
        if (!request.expectedOriginRaw.isEmpty()) {
            String normalizedOrigin = MobileAssistantStore.normalizeOrigin(request.expectedOriginRaw);
            if (normalizedOrigin == null || !normalizedOrigin.equals(auth.serverUrl)) {
                return false;
            }
        }
        String localDeviceId = store.getDeviceId();
        if (!request.targetDeviceId.isEmpty() && !localDeviceId.equals(request.targetDeviceId)) {
            return false;
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, capturedScope, capturedGen)) {
            return false;
        }
        if (request.expiresAtMs > 0L && clock.nowMs() >= request.expiresAtMs) {
            return false;
        }

        JSONObject payload;
        try {
            payload = !request.payloadJson.trim().isEmpty()
                    ? new JSONObject(request.payloadJson)
                    : new JSONObject();
        } catch (JSONException e) {
            submitAckOnce(http, store, auth, capturedScope, capturedGen, request.expectedAuthSessionId,
                    request.actionId, localDeviceId, false, null, "invalid action payload JSON", asyncAck);
            return false;
        }

        List<String> allowed = store.getAllowedBroadcastActions(capturedScope, capturedGen);
        ActionSpec spec = parseAndValidateAction(request.actionType, payload, allowed, true, ownPackageName);
        if (!spec.ok) {
            submitAckOnce(http, store, auth, capturedScope, capturedGen, request.expectedAuthSessionId,
                    request.actionId, localDeviceId, false, null, spec.error, asyncAck);
            return false;
        }

        boolean ok;
        JSONObject result = null;
        String error = null;
        try {
            String executedVia = executor.execute(spec);
            result = new JSONObject();
            result.put("actionType", spec.actionType);
            result.put("executedVia", executedVia);
            ok = true;
        } catch (ActivityNotFoundException e) {
            ok = false;
            error = "no app found to handle action";
        } catch (Throwable t) {
            ok = false;
            error = t.getMessage();
        }
        submitAckOnce(http, store, auth, capturedScope, capturedGen, request.expectedAuthSessionId,
                request.actionId, localDeviceId, ok, result, error, asyncAck);
        return ok;
    }

    private static void submitAckOnce(
            HttpTransport http,
            MobileAssistantStore store,
            MobileAssistantStore.AuthCredentials auth,
            String expectedScope,
            long expectedGen,
            String expectedAuthSessionId,
            String actionId,
            String deviceId,
            boolean ok,
            @Nullable JSONObject result,
            @Nullable String error,
            boolean async) {
        String dedupKey = expectedAuthSessionId + '\0' + actionId;
        synchronized (ACK_LOCK) {
            if (ACKED_ACTION_IDS.containsKey(dedupKey)) {
                return;
            }
            ACKED_ACTION_IDS.put(dedupKey, Boolean.TRUE);
            while (ACKED_ACTION_IDS.size() > MAX_ACKED_DEDUP) {
                Iterator<String> it = ACKED_ACTION_IDS.keySet().iterator();
                if (it.hasNext()) {
                    it.next();
                    it.remove();
                } else {
                    break;
                }
            }
        }
        Runnable task = () -> {
            if (!store.matchesAuthSession(expectedScope, expectedGen, expectedAuthSessionId)) {
                return;
            }
            if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS, expectedScope, expectedGen)) {
                return;
            }
            postAck(http, auth, actionId, deviceId, ok, result, error);
        };
        if (async) {
            ACTION_EXECUTOR.execute(task);
        } else {
            task.run();
        }
    }

    static String executeActionSpec(Context context, ActionSpec spec) throws Exception {
        if (TYPE_COPY_CLIPBOARD.equals(spec.actionType)) {
            ClipboardManager cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null) {
                throw new IllegalStateException("clipboard service unavailable");
            }
            cm.setPrimaryClip(ClipData.newPlainText("IM.codes", spec.clipboardText));
            return "clipboard";
        }
        if (TYPE_ANDROID_BROADCAST.equals(spec.actionType)) {
            dispatchExplicitBroadcast(context, spec);
            return "broadcast";
        }
        Intent intent = new Intent(spec.intentAction);
        if (spec.uriString != null) {
            intent.setData(Uri.parse(spec.uriString));
        }
        if (TYPE_COMPOSE_SMS.equals(spec.actionType) && spec.smsBody != null) {
            intent.putExtra("sms_body", spec.smsBody);
        } else if (TYPE_COMPOSE_EMAIL.equals(spec.actionType)) {
            if (!spec.emailRecipients.isEmpty()) {
                intent.putExtra(Intent.EXTRA_EMAIL, spec.emailRecipients.toArray(new String[0]));
            }
            if (spec.emailSubject != null && !spec.emailSubject.isEmpty()) {
                intent.putExtra(Intent.EXTRA_SUBJECT, spec.emailSubject);
            }
            if (spec.emailBody != null && !spec.emailBody.isEmpty()) {
                intent.putExtra(Intent.EXTRA_TEXT, spec.emailBody);
            }
        }
        if (!(context instanceof Activity)) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        context.startActivity(intent);
        return "intent";
    }

    private static void dispatchExplicitBroadcast(Context context, ActionSpec spec) {
        if (spec.broadcastPackage == null || spec.broadcastPackage.trim().isEmpty()) {
            throw new IllegalArgumentException("explicit broadcast target packageName is required");
        }
        Intent intent = new Intent(spec.broadcastAction);
        intent.setPackage(spec.broadcastPackage);
        for (Map.Entry<String, String> entry : spec.broadcastExtras.entrySet()) {
            intent.putExtra(entry.getKey(), entry.getValue());
        }
        context.sendBroadcast(intent);
    }

    static int getActionPendingIntentFlags(int sdkInt) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (sdkInt >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return flags;
    }

    static Intent buildActionTapIntent(
            Context context,
            int notificationId,
            String actionId,
            String actionType,
            String title,
            String body,
            JSONObject payload,
            long expiresAtMs,
            @Nullable String deviceId,
            String userId,
            String serverOrigin,
            String authSessionId) {
        Intent tapIntent = new Intent(context, MobileAssistantActionActivity.class);
        tapIntent.setAction(ACTION_MOBILE_ASSISTANT_ACTION);
        tapIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        tapIntent.putExtra(EXTRA_ACTION_ID, actionId);
        tapIntent.putExtra(EXTRA_ACTION_TYPE, actionType);
        tapIntent.putExtra(EXTRA_PAYLOAD_JSON, payload.toString());
        tapIntent.putExtra(EXTRA_TITLE, title);
        tapIntent.putExtra(EXTRA_BODY, body);
        tapIntent.putExtra(EXTRA_EXPIRES_AT, expiresAtMs);
        if (deviceId != null && !deviceId.isEmpty()) {
            tapIntent.putExtra(EXTRA_DEVICE_ID, deviceId);
        }
        tapIntent.putExtra(EXTRA_USER_ID, userId);
        tapIntent.putExtra(EXTRA_SERVER_ORIGIN, serverOrigin);
        tapIntent.putExtra(EXTRA_AUTH_SESSION_ID, authSessionId);
        tapIntent.putExtra(EXTRA_NOTIFICATION_ID, notificationId);
        return tapIntent;
    }

    private static boolean postActionNotification(
            Context context,
            String actionId,
            String actionType,
            String title,
            String body,
            JSONObject payload,
            long expiresAtMs,
            @Nullable String deviceId,
            String userId,
            String serverOrigin,
            String authSessionId) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) {
            return false;
        }
        ensureAlertsChannel(context, manager);
        int notificationId = ACTION_NOTIFICATION_BASE_ID + Math.abs(actionId.hashCode() % ACTION_NOTIFICATION_RANGE);
        Intent tapIntent = buildActionTapIntent(
                context, notificationId, actionId, actionType, title, body,
                payload, expiresAtMs, deviceId, userId, serverOrigin, authSessionId
        );
        PendingIntent pendingIntent = PendingIntent.getActivity(
                context, notificationId, tapIntent, getActionPendingIntentFlags(Build.VERSION.SDK_INT)
        );
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, NotificationActionReceiver.ALERTS_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(pendingIntent);
        try {
            manager.notify(notificationId, builder.build());
            synchronized (NOTIFICATION_IDS_LOCK) {
                ACTIVE_NOTIFICATION_IDS.add(notificationId);
            }
            return true;
        } catch (RuntimeException e) {
            logWarn("Failed to post action notification", e);
            return false;
        }
    }

    private static void ensureAlertsChannel(Context context, NotificationManager manager) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        if (manager.getNotificationChannel(NotificationActionReceiver.ALERTS_CHANNEL_ID) == null) {
            NotificationChannel alertChannel = new NotificationChannel(
                    NotificationActionReceiver.ALERTS_CHANNEL_ID,
                    context.getString(R.string.bg_push_alert_channel_name),
                    NotificationManager.IMPORTANCE_HIGH
            );
            alertChannel.enableVibration(true);
            alertChannel.setShowBadge(true);
            manager.createNotificationChannel(alertChannel);
        }
    }

    static boolean postAck(
            HttpTransport http,
            MobileAssistantStore.AuthCredentials auth,
            String actionId,
            String deviceId,
            boolean ok,
            @Nullable JSONObject result,
            @Nullable String error) {
        try {
            JSONObject body = new JSONObject();
            body.put("ok", ok);
            if (deviceId != null && !deviceId.isEmpty()) {
                body.put("deviceId", deviceId);
            }
            if (ok) {
                JSONObject safeResult = result != null ? result : new JSONObject();
                if (safeResult.toString().getBytes(StandardCharsets.UTF_8).length <= MAX_RESULT_BYTES) {
                    body.put("result", safeResult);
                }
            } else {
                String msg = trimOrEmpty(error);
                if (msg.isEmpty()) {
                    msg = "action failed";
                }
                body.put("error", MobileAssistantSmsHelper.truncateSafe(msg, MAX_ERROR_CHARS));
            }
            String url = auth.serverUrl + "/api/mobile-assistant/actions/" + encodePathSegment(actionId) + "/ack";
            MobileAssistantBackgroundRunner.HttpResponse resp = http.post(url, auth.apiKey, body.toString());
            return resp != null && resp.statusCode >= 200 && resp.statusCode < 300;
        } catch (Throwable t) {
            logWarn("Failed to ack action " + actionId, t);
            return false;
        }
    }

    // ── Pure JVM Validators ──────────────────────────────────────────────────

    static boolean isValidActionId(@Nullable String raw) {
        if (raw == null) return false;
        String trimmed = raw.trim();
        return !trimmed.isEmpty()
                && trimmed.length() <= MAX_ID_CHARS
                && SAFE_ACTION_ID_PATTERN.matcher(trimmed).matches();
    }

    @Nullable
    static String validateActionUrl(@Nullable String value) {
        if (value == null || value.isEmpty() || value.length() > MAX_URL_CHARS) return null;
        if (WHITESPACE_OR_CONTROL_PATTERN.matcher(value).find()) return null;
        if (!URL_SCHEME_PREFIX_PATTERN.matcher(value).find()) return null;
        if (URL_USERINFO_PATTERN.matcher(value).find()) return null;
        int schemeEnd = value.indexOf("://");
        if (schemeEnd < 0) return null;
        int afterScheme = schemeEnd + 3;
        int pathStart = value.length();
        for (int i = afterScheme; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '/' || c == '?' || c == '#') {
                pathStart = i;
                break;
            }
        }
        String authority = value.substring(afterScheme, pathStart);
        if (authority.indexOf('\\') >= 0 || authority.indexOf('@') >= 0) return null;
        URI uri;
        try {
            uri = URI.create(value);
        } catch (IllegalArgumentException e) {
            return null;
        }
        String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "";
        if (!"https".equals(scheme) && !"http".equals(scheme) && !"imcodes".equals(scheme)) return null;
        if (uri.getRawUserInfo() != null || uri.getUserInfo() != null) return null;
        if ("https".equals(scheme) || "http".equals(scheme)) {
            if (uri.getHost() == null || uri.getHost().isEmpty()) return null;
        } else {
            String path = uri.getPath() != null ? uri.getPath().replaceAll("^/+", "") : "";
            String host = uri.getHost() != null ? uri.getHost() : "";
            if (host.isEmpty() && path.isEmpty()) return null;
        }
        return value;
    }

    @Nullable
    static String validatePhoneNumber(@Nullable String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_PHONE_CHARS) return null;
        if (!SAFE_PHONE_PATTERN.matcher(trimmed).matches()) return null;
        if (!DIGIT_PATTERN.matcher(trimmed).find()) return null;
        return trimmed;
    }

    static ActionSpec parseAndValidateAction(
            @Nullable String rawActionType,
            @Nullable JSONObject payload,
            @Nullable List<String> allowedBroadcastActions,
            boolean actionsEnabled,
            @Nullable String ownPackageName) {
        String actionType = trimOrEmpty(rawActionType);
        if (!actionsEnabled) {
            return ActionSpec.fail(actionType, "actions capability is disabled");
        }
        if (actionType.isEmpty() || payload == null) {
            return ActionSpec.fail(actionType, "missing actionType or payload");
        }
        switch (actionType) {
            case TYPE_OPEN_URL: {
                String url = validateActionUrl(payload.isNull("url") ? null : payload.optString("url", null));
                return url != null
                        ? ActionSpec.viewIntent(TYPE_OPEN_URL, url)
                        : ActionSpec.fail(actionType, "url must use https:, http:, or imcodes: scheme");
            }
            case TYPE_DIAL_PHONE: {
                String rawPhone = !payload.isNull("phoneNumber") && payload.has("phoneNumber")
                        ? payload.optString("phoneNumber", null)
                        : (!payload.isNull("phone") ? payload.optString("phone", null) : null);
                String phone = validatePhoneNumber(rawPhone);
                return phone != null
                        ? ActionSpec.dialIntent("tel:" + encodeTelNumber(phone))
                        : ActionSpec.fail(actionType, "valid phoneNumber is required");
            }
            case TYPE_COMPOSE_SMS: {
                if (!payload.has("body") || !(payload.opt("body") instanceof String)) {
                    return ActionSpec.fail(actionType, "sms body is required");
                }
                String body = payload.optString("body", "").replace("\r\n", "\n").replace("\r", "\n");
                if (body.length() > MAX_SMS_BODY_CHARS) {
                    return ActionSpec.fail(actionType, "sms body too long");
                }
                List<String> recipients = new ArrayList<>();
                if (payload.has("recipient") && !payload.isNull("recipient")) {
                    String single = payload.optString("recipient", "");
                    if (!single.isEmpty()) {
                        String valid = validatePhoneNumber(single);
                        if (valid == null) return ActionSpec.fail(actionType, "invalid recipient");
                        recipients.add(valid);
                    }
                }
                if (payload.has("recipients") && !payload.isNull("recipients")) {
                    JSONArray arr = payload.optJSONArray("recipients");
                    if (arr == null || arr.length() > MAX_RECIPIENTS) {
                        return ActionSpec.fail(actionType, "invalid recipients list");
                    }
                    for (int i = 0; i < arr.length(); i++) {
                        Object entry = arr.opt(i);
                        if (!(entry instanceof String)) return ActionSpec.fail(actionType, "invalid recipient entry");
                        String valid = validatePhoneNumber((String) entry);
                        if (valid == null) return ActionSpec.fail(actionType, "invalid recipient entry");
                        recipients.add(valid);
                    }
                }
                StringBuilder uri = new StringBuilder("smsto:");
                for (int i = 0; i < recipients.size(); i++) {
                    if (i > 0) uri.append(';');
                    uri.append(encodeTelNumber(recipients.get(i)));
                }
                return ActionSpec.smsIntent(uri.toString(), body);
            }
            case TYPE_COMPOSE_EMAIL: {
                List<String> toList = new ArrayList<>();
                if (payload.has("to") && !payload.isNull("to")) {
                    Object rawTo = payload.opt("to");
                    if (rawTo instanceof String) {
                        String trimmed = ((String) rawTo).trim();
                        if (trimmed.isEmpty() || trimmed.length() > MAX_EMAIL_CHARS || hasControlChar(trimmed)) {
                            return ActionSpec.fail(actionType, "invalid email recipient");
                        }
                        toList.add(trimmed);
                    } else if (rawTo instanceof JSONArray) {
                        JSONArray arr = (JSONArray) rawTo;
                        if (arr.length() > MAX_RECIPIENTS) {
                            return ActionSpec.fail(actionType, "too many email recipients");
                        }
                        for (int i = 0; i < arr.length(); i++) {
                            Object entry = arr.opt(i);
                            if (!(entry instanceof String)) return ActionSpec.fail(actionType, "invalid email recipient");
                            String trimmed = ((String) entry).trim();
                            if (trimmed.isEmpty() || trimmed.length() > MAX_EMAIL_CHARS || hasControlChar(trimmed)) {
                                return ActionSpec.fail(actionType, "invalid email recipient");
                            }
                            toList.add(trimmed);
                        }
                    } else {
                        return ActionSpec.fail(actionType, "invalid email recipient");
                    }
                }
                String subject = null;
                if (payload.has("subject") && !payload.isNull("subject")) {
                    Object rawSubject = payload.opt("subject");
                    if (!(rawSubject instanceof String)) return ActionSpec.fail(actionType, "invalid email subject");
                    String s = (String) rawSubject;
                    if (s.length() > MAX_EMAIL_SUBJECT_CHARS || hasControlChar(s)) {
                        return ActionSpec.fail(actionType, "invalid email subject");
                    }
                    subject = s.trim();
                }
                String body = null;
                if (payload.has("body") && !payload.isNull("body")) {
                    Object rawBody = payload.opt("body");
                    if (!(rawBody instanceof String)) return ActionSpec.fail(actionType, "invalid email body");
                    String b = (String) rawBody;
                    if (b.length() > MAX_EMAIL_BODY_CHARS) return ActionSpec.fail(actionType, "invalid email body");
                    body = b.replace("\r\n", "\n").replace("\r", "\n");
                }
                if (toList.isEmpty() && (subject == null || subject.isEmpty()) && (body == null || body.isEmpty())) {
                    return ActionSpec.fail(actionType, "email requires to, subject, or body");
                }
                return ActionSpec.emailIntent(toList, subject, body);
            }
            case TYPE_OPEN_NAVIGATION: {
                String dest = "";
                if (payload.has("destination") && !payload.isNull("destination")) {
                    Object rawDest = payload.opt("destination");
                    if (!(rawDest instanceof String)) return ActionSpec.fail(actionType, "invalid destination");
                    dest = ((String) rawDest).trim();
                    if (dest.length() > MAX_DESTINATION_CHARS || hasControlChar(dest)) {
                        return ActionSpec.fail(actionType, "invalid destination");
                    }
                }
                boolean hasLat = payload.has("latitude") && !payload.isNull("latitude");
                boolean hasLng = payload.has("longitude") && !payload.isNull("longitude");
                if (dest.isEmpty() && !(hasLat && hasLng)) {
                    return ActionSpec.fail(actionType, "destination or latitude+longitude is required");
                }
                Double lat = null;
                Double lng = null;
                if (hasLat || hasLng) {
                    if (!hasLat || !hasLng) return ActionSpec.fail(actionType, "invalid coordinates");
                    Object rawLat = payload.opt("latitude");
                    Object rawLng = payload.opt("longitude");
                    if (!(rawLat instanceof Number) || !(rawLng instanceof Number)) {
                        return ActionSpec.fail(actionType, "invalid coordinates");
                    }
                    double lv = ((Number) rawLat).doubleValue();
                    double gv = ((Number) rawLng).doubleValue();
                    if (!Double.isFinite(lv) || !Double.isFinite(gv) || lv < -90.0 || lv > 90.0 || gv < -180.0 || gv > 180.0) {
                        return ActionSpec.fail(actionType, "invalid coordinates");
                    }
                    lat = lv;
                    lng = gv;
                }
                if (payload.has("mode") && !payload.isNull("mode")) {
                    if (!isValidNavMode(payload.optString("mode", ""))) {
                        return ActionSpec.fail(actionType, "invalid navigation mode");
                    }
                }
                String geoUri;
                if (lat != null && lng != null && !dest.isEmpty()) {
                    geoUri = "geo:" + lat + "," + lng + "?q=" + lat + "," + lng + "(" + urlEncode(dest) + ")";
                } else if (lat != null && lng != null) {
                    geoUri = "geo:" + lat + "," + lng + "?q=" + lat + "," + lng;
                } else {
                    geoUri = "geo:0,0?q=" + urlEncode(dest);
                }
                return ActionSpec.viewIntent(TYPE_OPEN_NAVIGATION, geoUri);
            }
            case TYPE_COPY_CLIPBOARD: {
                Object rawText = payload.opt("text");
                if (!(rawText instanceof String) || ((String) rawText).isEmpty()) {
                    return ActionSpec.fail(actionType, "clipboard text is required");
                }
                String text = (String) rawText;
                return text.length() <= MAX_CLIPBOARD_CHARS
                        ? ActionSpec.clipboard(text)
                        : ActionSpec.fail(actionType, "clipboard text too long");
            }
            case TYPE_ANDROID_BROADCAST: {
                Object rawAction = payload.opt("action");
                if (!(rawAction instanceof String)) {
                    return ActionSpec.fail(actionType, "broadcast action is required");
                }
                String act = ((String) rawAction).trim();
                if (act.isEmpty() || act.length() > MAX_BROADCAST_ACTION_CHARS || !SAFE_BROADCAST_ACTION_PATTERN.matcher(act).matches()) {
                    return ActionSpec.fail(actionType, "invalid broadcast action");
                }
                boolean allowed = false;
                if (allowedBroadcastActions != null) {
                    for (String entry : allowedBroadcastActions) {
                        if (entry != null && act.equals(entry)) {
                            allowed = true;
                            break;
                        }
                    }
                }
                if (!allowed) {
                    return ActionSpec.fail(actionType, "broadcast action is not in allowedBroadcastActions");
                }
                // Explicit target package is mandatory so we NEVER emit implicit broadcasts.
                Object rawPkg = payload.opt("packageName");
                if (!(rawPkg instanceof String)) {
                    return ActionSpec.fail(actionType, "broadcast target packageName is required");
                }
                String pkg = ((String) rawPkg).trim();
                if (pkg.isEmpty() || pkg.length() > MAX_BROADCAST_ACTION_CHARS || !SAFE_BROADCAST_ACTION_PATTERN.matcher(pkg).matches()) {
                    return ActionSpec.fail(actionType, "broadcast target packageName is required");
                }
                String own = trimOrEmpty(ownPackageName);
                if ((!own.isEmpty() && own.equals(pkg)) || OWN_PACKAGE_FALLBACK.equals(pkg)) {
                    return ActionSpec.fail(actionType, "broadcast cannot target own package");
                }
                Map<String, String> extras = new HashMap<>();
                if (payload.has("extras") && !payload.isNull("extras")) {
                    JSONObject rawExtras = payload.optJSONObject("extras");
                    if (rawExtras == null) {
                        return ActionSpec.fail(actionType, "extras must be a plain object");
                    }
                    JSONObject normalized = new JSONObject();
                    Iterator<String> keys = rawExtras.keys();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        if (k == null || k.isEmpty() || k.length() > MAX_EXTRA_KEY_CHARS || hasControlChar(k)) {
                            return ActionSpec.fail(actionType, "invalid extras key");
                        }
                        Object v = rawExtras.opt(k);
                        if (v == null || v == JSONObject.NULL) {
                            continue;
                        }
                        if (!(v instanceof String)) {
                            return ActionSpec.fail(actionType, "extras values must be strings");
                        }
                        String sv = (String) v;
                        extras.put(k, sv);
                        try { normalized.put(k, sv); } catch (JSONException ignored) {}
                    }
                    if (normalized.toString().getBytes(StandardCharsets.UTF_8).length > MAX_EXTRAS_BYTES) {
                        return ActionSpec.fail(actionType, "extras exceeds max " + MAX_EXTRAS_BYTES + " bytes");
                    }
                }
                return ActionSpec.broadcast(act, pkg, extras);
            }
            default:
                return ActionSpec.fail(actionType, "unsupported actionType on Android");
        }
    }

    private static boolean isValidNavMode(String mode) {
        for (String m : VALID_NAV_MODES) {
            if (m.equals(mode)) return true;
        }
        return false;
    }

    private static boolean hasControlChar(String s) {
        return CONTROL_CHAR_PATTERN.matcher(s).find();
    }

    private static String encodeTelNumber(String phone) {
        StringBuilder sb = new StringBuilder(phone.length());
        for (int i = 0; i < phone.length(); i++) {
            char c = phone.charAt(i);
            if ((c >= '0' && c <= '9') || c == '+' || c == '*' || c == '#' || c == '-') {
                sb.append(c);
            } else if (c == ' ') {
                sb.append("%20");
            } else if (c == '(') {
                sb.append("%28");
            } else if (c == ')') {
                sb.append("%29");
            }
        }
        return sb.toString();
    }

    private static String urlEncode(String s) {
        try {
            return URLEncoder.encode(s, StandardCharsets.UTF_8.name());
        } catch (UnsupportedEncodingException e) {
            return s;
        }
    }

    private static String encodePathSegment(String s) {
        return NotificationActionReceiver.escapePathSegment(s);
    }

    private static long parseLongSafe(@Nullable String raw) {
        if (raw == null || raw.trim().isEmpty()) return 0L;
        try {
            return Long.parseLong(raw.trim());
        } catch (NumberFormatException ignored) {
            return 0L;
        }
    }

    private static String trimOrEmpty(@Nullable String s) {
        return s == null ? "" : s.trim();
    }

    private static void logDebug(String msg, @Nullable Throwable t) {
        try { Log.d(TAG, msg, t); } catch (Throwable ignored) {}
    }

    private static void logWarn(String msg, @Nullable Throwable t) {
        try { Log.w(TAG, msg, t); } catch (Throwable ignored) {}
    }

    private static final class DefaultHttpTransport implements HttpTransport {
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
