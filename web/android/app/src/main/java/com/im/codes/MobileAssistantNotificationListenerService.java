package com.im.codes;

import android.app.Notification;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Opt-in Android {@link NotificationListenerService} that forwards qualifying app
 * notifications to {@code POST /api/mobile-assistant/sms/ingest} using the shared
 * {@code android_notification} / {@code app_notification} wire contract.
 *
 * Defaults strictly OFF ({@link MobileAssistantStore#CAP_APP_NOTIFICATIONS} = {@code false}),
 * ignores our own package, ongoing notifications, and group summary notifications,
 * evaluates on-device app/OTP/sender/keyword filters on UNTRUNCATED text strictly
 * BEFORE truncating for transport or uploading, and pauses upload after account switches
 * until the active account's filter policy is restored (independent of SMS permissions).
 */
public class MobileAssistantNotificationListenerService extends NotificationListenerService {
    private static final String TAG = "MobileAssistantNotif";
    static final String OWN_PACKAGE_FALLBACK = "com.im.codes";
    static final int MAX_DEDUP_ENTRIES = 256;
    static final long DEDUP_TTL_MS = 300_000L;
    static final long SOURCE_MSG_ID_BUCKET_MS = 60_000L;
    static final long FILTER_REFRESH_COOLDOWN_MS = 30_000L;
    private static final int MAX_APP_NAME_CACHE = 256;
    private static final int HTTP_TIMEOUT_MS = 12_000;
    private static final int MAX_HTTP_RESPONSE_BYTES = 16 * 1024;

    // Constant values from android.app.Notification so pure JVM unit tests do not depend on stubs.
    static final int FLAG_ONGOING_EVENT_COMPAT = 0x00000002;
    static final int FLAG_GROUP_SUMMARY_COMPAT = 0x00000200;

    private static final Object DEDUP_LOCK = new Object();
    private static final LinkedHashMap<String, Long> SEEN_KEYS = new LinkedHashMap<>(64, 0.75f, false);
    private static final ConcurrentHashMap<String, String> APP_NAME_CACHE = new ConcurrentHashMap<>();
    private static final AtomicLong LAST_FILTER_REFRESH_ATTEMPT_MS = new AtomicLong(0L);
    @Nullable
    private static volatile String lastFilterRefreshScope = null;
    private static final ExecutorService UPLOAD_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-notif");
        t.setDaemon(true);
        return t;
    });

    interface IngestTransport {
        MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) throws Exception;
    }

    /** Untruncated notification text used strictly for on-device filtering before wire capping. */
    static final class NotificationRawInput {
        final String packageName;
        final String appName;
        final String title;
        final String sender;
        final String body;
        final long receivedAtMs;

        NotificationRawInput(
                String packageName,
                String appName,
                String title,
                String sender,
                String body,
                long receivedAtMs) {
            this.packageName = packageName;
            this.appName = appName;
            this.title = title;
            this.sender = sender;
            this.body = body;
            this.receivedAtMs = receivedAtMs;
        }
    }

    static final class NotificationPayload {
        final String packageName;
        final String appName;
        final String title;
        final String sender;
        final String body;
        final long receivedAtMs;
        final String sourceMsgId;

        NotificationPayload(
                String packageName,
                String appName,
                String title,
                String sender,
                String body,
                long receivedAtMs,
                String sourceMsgId) {
            this.packageName = packageName;
            this.appName = appName;
            this.title = title;
            this.sender = sender;
            this.body = body;
            this.receivedAtMs = receivedAtMs;
            this.sourceMsgId = sourceMsgId;
        }
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null) {
            return;
        }
        final Context appCtx = getApplicationContext();
        final MobileAssistantStore store = new MobileAssistantStore(appCtx);
        final MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        final long capturedGen = store.currentAccountGeneration();
        final String capturedScope = auth != null ? auth.scopeKey() : null;
        final boolean enabled = capturedScope != null
                && store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS, capturedScope, capturedGen);

        Notification notification = sbn.getNotification();
        int flags = notification != null ? notification.flags : 0;
        boolean ongoing = sbn.isOngoing();
        String sourcePackage = sbn.getPackageName();
        String ownPackage = getPackageName();
        if (!shouldProcessNotification(enabled, auth != null, ownPackage, sourcePackage, ongoing, flags)) {
            return;
        }
        if (notification == null) {
            return;
        }

        // Fail closed after account switches until this account's filter rules are loaded.
        if (!store.isSmsFilterReady(capturedScope, capturedGen)) {
            maybeRefreshFilterFromServerAsync(appCtx, capturedScope, capturedGen);
            return;
        }

        Bundle extras = notification.extras;
        String rawTitle = extras != null ? charSequenceToString(extras.getCharSequence(Notification.EXTRA_TITLE)) : null;
        String rawText = extras != null ? charSequenceToString(extras.getCharSequence(Notification.EXTRA_TEXT)) : null;
        String rawBigText = extras != null ? charSequenceToString(extras.getCharSequence(Notification.EXTRA_BIG_TEXT)) : null;
        String rawSubText = extras != null ? charSequenceToString(extras.getCharSequence(Notification.EXTRA_SUB_TEXT)) : null;
        String appName = resolveAppName(appCtx, sourcePackage);
        long postTimeMs = sbn.getPostTime() > 0L ? sbn.getPostTime() : System.currentTimeMillis();

        final NotificationRawInput rawInput = extractRawNotificationInput(
                rawTitle, rawText, rawBigText, rawSubText, appName, sourcePackage, postTimeMs
        );
        if (rawInput == null) {
            return;
        }

        // Evaluate on-device filter on UNTRUNCATED text strictly BEFORE truncating or queueing upload.
        final MobileAssistantStore.SmsFilterSnapshot filterSnapshot =
                store.getSmsFilterSnapshot(capturedScope, capturedGen);
        if (!shouldAllowRawNotification(rawInput, filterSnapshot.config)) {
            return;
        }

        final NotificationPayload payload = buildBoundedPayload(rawInput);
        if (payload == null) {
            return;
        }

        final String dedupKey = computeDedupKey(capturedScope, rawInput.packageName, rawInput.title, rawInput.body);
        final long nowMs = System.currentTimeMillis();
        if (!tryClaimDedupKey(SEEN_KEYS, dedupKey, nowMs, DEDUP_LOCK)) {
            return;
        }

        final long expectedFilterVersion = filterSnapshot.version;
        final String deviceId = store.getDeviceId();
        final String deviceName = MobileAssistantSmsSync.resolveEffectiveDeviceName(store);
        UPLOAD_EXECUTOR.execute(() -> {
            boolean ok = uploadNotification(
                    store,
                    new DefaultIngestTransport(),
                    capturedScope,
                    capturedGen,
                    expectedFilterVersion,
                    deviceId,
                    deviceName,
                    rawInput,
                    payload
            );
            if (!ok) {
                releaseDedupKey(SEEN_KEYS, dedupKey, DEDUP_LOCK);
            }
        });
    }

    /**
     * Unified execution body for queued notification filter refreshes. Re-checks
     * {@link MobileAssistantStore#CAP_APP_NOTIFICATIONS} right before issuing any
     * network request so disabling the listener while queued yields zero traffic.
     */
    static boolean runNotificationFilterRefresh(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return false;
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS, expectedScope, expectedGen)) {
            return false;
        }
        return MobileAssistantSmsSync.refreshFilterFromServerIfPossible(
                store,
                transport,
                expectedScope,
                expectedGen
        );
    }

    /**
     * Triggers an SMS-independent refresh of {@code GET /api/mobile-assistant/sms/filter}
     * so notification filtering recovers after account switches even when SMS capability
     * or SMS permissions are unavailable.
     */
    static void refreshFilterFromServerAsync(Context context) {
        if (context == null) {
            return;
        }
        final Context appCtx = context.getApplicationContext();
        final MobileAssistantStore store = new MobileAssistantStore(appCtx);
        final MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        final long capturedGen = store.currentAccountGeneration();
        final String capturedScope = auth != null ? auth.scopeKey() : null;
        if (capturedScope == null
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS, capturedScope, capturedGen)) {
            return;
        }
        LAST_FILTER_REFRESH_ATTEMPT_MS.set(System.currentTimeMillis());
        lastFilterRefreshScope = capturedScope;
        UPLOAD_EXECUTOR.execute(() -> runNotificationFilterRefresh(
                store,
                new DefaultIngestTransportAsSmsTransport(),
                capturedScope,
                capturedGen
        ));
    }

    private static void maybeRefreshFilterFromServerAsync(
            Context context,
            String capturedScope,
            long capturedGen) {
        long now = System.currentTimeMillis();
        long prev = LAST_FILTER_REFRESH_ATTEMPT_MS.get();
        if (capturedScope.equals(lastFilterRefreshScope) && now - prev < FILTER_REFRESH_COOLDOWN_MS) {
            return;
        }
        if (!LAST_FILTER_REFRESH_ATTEMPT_MS.compareAndSet(prev, now)) {
            return;
        }
        lastFilterRefreshScope = capturedScope;
        final Context appCtx = context.getApplicationContext();
        UPLOAD_EXECUTOR.execute(() -> runNotificationFilterRefresh(
                new MobileAssistantStore(appCtx),
                new DefaultIngestTransportAsSmsTransport(),
                capturedScope,
                capturedGen
        ));
    }

    static boolean shouldProcessNotification(
            boolean capabilityEnabled,
            boolean hasAuth,
            @Nullable String ownPackage,
            @Nullable String sourcePackage,
            boolean isOngoing,
            int flags) {
        if (!capabilityEnabled || !hasAuth) {
            return false;
        }
        String src = sourcePackage != null ? sourcePackage.trim() : "";
        if (src.isEmpty()) {
            return false;
        }
        String own = ownPackage != null ? ownPackage.trim() : "";
        if ((!own.isEmpty() && own.equals(src)) || OWN_PACKAGE_FALLBACK.equals(src)) {
            return false;
        }
        if (isOngoing) {
            return false;
        }
        if ((flags & FLAG_ONGOING_EVENT_COMPAT) != 0) {
            return false;
        }
        if ((flags & FLAG_GROUP_SUMMARY_COMPAT) != 0) {
            return false;
        }
        return true;
    }

    @Nullable
    static NotificationRawInput extractRawNotificationInput(
            @Nullable String rawTitle,
            @Nullable String rawText,
            @Nullable String rawBigText,
            @Nullable String rawSubText,
            @Nullable String rawAppName,
            @Nullable String rawPackageName,
            long receivedAtMs) {
        String pkg = trimOrEmpty(rawPackageName);
        if (pkg.isEmpty()) {
            return null;
        }
        String title = trimOrEmpty(rawTitle);
        String text = trimOrEmpty(rawText);
        String bigText = trimOrEmpty(rawBigText);
        String subText = trimOrEmpty(rawSubText);
        String chosenBody = (!bigText.isEmpty() && bigText.length() >= text.length()) ? bigText : text;
        if (chosenBody.isEmpty() && !subText.isEmpty()) {
            chosenBody = subText;
        }
        if (title.isEmpty() && chosenBody.isEmpty()) {
            return null;
        }
        String appNameRaw = trimOrEmpty(rawAppName);
        String appName = appNameRaw.isEmpty() ? pkg : appNameRaw;
        String sender = !title.isEmpty() ? title : appName;
        String body = !chosenBody.isEmpty() ? chosenBody : title;
        long safeTs = receivedAtMs > 0L ? receivedAtMs : System.currentTimeMillis();
        return new NotificationRawInput(pkg, appName, title, sender, body, safeTs);
    }

    static boolean shouldAllowRawNotification(
            NotificationRawInput rawInput,
            MobileAssistantSmsHelper.SmsFilterConfig config) {
        return MobileAssistantSmsFilter.evaluateSmsFilter(
                rawInput.sender,
                rawInput.body,
                config,
                rawInput.appName,
                rawInput.packageName,
                rawInput.title
        ) == MobileAssistantSmsHelper.FilterDecision.ALLOW;
    }

    @Nullable
    static NotificationPayload buildBoundedPayload(NotificationRawInput rawInput) {
        if (rawInput == null) {
            return null;
        }
        String pkg = MobileAssistantSmsHelper.truncateSafe(rawInput.packageName, MobileAssistantSmsHelper.MAX_PACKAGE_NAME_CHARS).trim();
        String appName = MobileAssistantSmsHelper.truncateSafe(rawInput.appName, MobileAssistantSmsHelper.MAX_APP_NAME_CHARS).trim();
        String title = MobileAssistantSmsHelper.truncateSafe(rawInput.title, MobileAssistantSmsHelper.MAX_TITLE_CHARS).trim();
        String sender = MobileAssistantSmsHelper.truncateSafe(rawInput.sender, MobileAssistantSmsHelper.MAX_SENDER_CHARS).trim();
        String body = MobileAssistantSmsHelper.truncateSafe(rawInput.body, MobileAssistantSmsHelper.MAX_BODY_CHARS).trim();
        if (pkg.isEmpty() || sender.isEmpty() || body.isEmpty()) {
            return null;
        }
        if (appName.isEmpty()) {
            appName = pkg;
        }
        String sourceMsgId = computeSourceMsgId(pkg, title, body, rawInput.receivedAtMs);
        return new NotificationPayload(pkg, appName, title, sender, body, rawInput.receivedAtMs, sourceMsgId);
    }

    @Nullable
    static NotificationPayload extractNotificationPayload(
            @Nullable String rawTitle,
            @Nullable String rawText,
            @Nullable String rawBigText,
            @Nullable String rawAppName,
            @Nullable String rawPackageName,
            long receivedAtMs) {
        return extractNotificationPayload(rawTitle, rawText, rawBigText, null, rawAppName, rawPackageName, receivedAtMs);
    }

    @Nullable
    static NotificationPayload extractNotificationPayload(
            @Nullable String rawTitle,
            @Nullable String rawText,
            @Nullable String rawBigText,
            @Nullable String rawSubText,
            @Nullable String rawAppName,
            @Nullable String rawPackageName,
            long receivedAtMs) {
        NotificationRawInput raw = extractRawNotificationInput(
                rawTitle, rawText, rawBigText, rawSubText, rawAppName, rawPackageName, receivedAtMs
        );
        return raw != null ? buildBoundedPayload(raw) : null;
    }

    static String computeDedupKey(
            String scope,
            String packageName,
            String title,
            String body) {
        String raw = scope + '\0' + packageName + '\0' + title + '\0' + body;
        return scope + '\0' + sha256Hex(raw);
    }

    static String computeSourceMsgId(
            String packageName,
            String title,
            String body,
            long receivedAtMs) {
        long bucket = Math.max(0L, receivedAtMs) / SOURCE_MSG_ID_BUCKET_MS;
        String digest = sha256Hex(packageName + '\0' + title + '\0' + body + '\0' + bucket);
        return "notif:" + digest.substring(0, 24);
    }

    static boolean tryClaimDedupKey(
            LinkedHashMap<String, Long> map,
            String key,
            long nowMs,
            Object lock) {
        synchronized (lock) {
            pruneDedupLocked(map, nowMs);
            Long existing = map.get(key);
            if (existing != null && nowMs - existing < DEDUP_TTL_MS) {
                return false;
            }
            map.put(key, nowMs);
            while (map.size() > MAX_DEDUP_ENTRIES) {
                Iterator<String> it = map.keySet().iterator();
                if (it.hasNext()) {
                    it.next();
                    it.remove();
                } else {
                    break;
                }
            }
            return true;
        }
    }

    static void releaseDedupKey(LinkedHashMap<String, Long> map, String key, Object lock) {
        synchronized (lock) {
            map.remove(key);
        }
    }

    private static void pruneDedupLocked(LinkedHashMap<String, Long> map, long nowMs) {
        Iterator<Map.Entry<String, Long>> it = map.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, Long> entry = it.next();
            Long ts = entry.getValue();
            if (ts == null || nowMs - ts >= DEDUP_TTL_MS || ts > nowMs + DEDUP_TTL_MS) {
                it.remove();
            }
        }
    }

    static JSONObject buildIngestRequestJson(
            String deviceId,
            String deviceName,
            boolean blockOtp,
            NotificationPayload payload) throws JSONException {
        JSONObject msg = new JSONObject();
        msg.put("sourceMsgId", payload.sourceMsgId);
        msg.put("sender", payload.sender);
        msg.put("body", payload.body);
        msg.put("receivedAtMs", payload.receivedAtMs);
        msg.put("category", MobileAssistantSmsHelper.CATEGORY_APP_NOTIFICATION);
        if (!payload.title.isEmpty()) {
            msg.put("title", payload.title);
        }
        msg.put("appName", payload.appName);
        msg.put("packageName", payload.packageName);

        JSONArray messages = new JSONArray();
        messages.put(msg);

        JSONObject root = new JSONObject();
        root.put("deviceId", deviceId);
        root.put("deviceName", deviceName);
        root.put("source", MobileAssistantSmsHelper.SOURCE_ANDROID_NOTIFICATION);
        root.put("blockOtp", blockOtp);
        root.put("messages", messages);
        return root;
    }

    /**
     * Uploads a notification ONLY if the account scope, generation, {@code appNotifications}
     * capability, and filter-ready state all still match AND the notification still passes
     * the live filter snapshot (re-evaluating full raw text whenever filter version changed).
     */
    static boolean uploadNotification(
            MobileAssistantStore store,
            IngestTransport transport,
            String expectedScope,
            long expectedGen,
            long expectedFilterVersion,
            String deviceId,
            String deviceName,
            NotificationRawInput rawInput,
            NotificationPayload payload) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return true;
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS, expectedScope, expectedGen)) {
            return true;
        }
        if (!store.isSmsFilterReady(expectedScope, expectedGen)) {
            return true;
        }
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null || !expectedScope.equals(auth.scopeKey())) {
            return true;
        }
        MobileAssistantStore.SmsFilterSnapshot liveSnapshot = store.getSmsFilterSnapshot(expectedScope, expectedGen);
        if (!shouldAllowRawNotification(rawInput, liveSnapshot.config)) {
            return true;
        }
        try {
            JSONObject body = buildIngestRequestJson(deviceId, deviceName, liveSnapshot.config.blockOtp, payload);
            String url = auth.serverUrl + "/api/mobile-assistant/sms/ingest";
            MobileAssistantBackgroundRunner.HttpResponse resp = transport.post(url, auth.apiKey, body.toString());
            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return true;
            }
            return resp != null && resp.statusCode >= 200 && resp.statusCode < 300;
        } catch (Throwable t) {
            logWarn("App notification upload failed", t);
            return false;
        }
    }

    private static String resolveAppName(Context context, String packageName) {
        String cached = APP_NAME_CACHE.get(packageName);
        if (cached != null) {
            return cached;
        }
        String resolved = packageName;
        try {
            PackageManager pm = context.getPackageManager();
            if (pm != null) {
                ApplicationInfo info = pm.getApplicationInfo(packageName, 0);
                CharSequence label = pm.getApplicationLabel(info);
                if (label != null && label.length() > 0) {
                    resolved = label.toString().trim();
                }
            }
        } catch (Throwable ignored) {
            resolved = packageName;
        }
        if (APP_NAME_CACHE.size() >= MAX_APP_NAME_CACHE) {
            APP_NAME_CACHE.clear();
        }
        APP_NAME_CACHE.put(packageName, resolved);
        return resolved;
    }

    private static String charSequenceToString(@Nullable CharSequence cs) {
        return cs != null ? cs.toString() : "";
    }

    private static String trimOrEmpty(@Nullable String s) {
        return s == null ? "" : s.trim();
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] bytes = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(input.hashCode());
        }
    }

    private static void logWarn(String msg, @Nullable Throwable t) {
        try {
            Log.w(TAG, msg, t);
        } catch (Throwable ignored) {
            // Safe no-op in pure JVM unit tests.
        }
    }

    private static final class DefaultIngestTransportAsSmsTransport implements MobileAssistantSmsHelper.SmsIngestTransport {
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
                String body = DefaultIngestTransport.readBounded(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
                return new MobileAssistantBackgroundRunner.HttpResponse(code, body);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        @Override
        public MobileAssistantBackgroundRunner.HttpResponse post(String urlStr, String apiKey, String jsonBody) throws Exception {
            return new DefaultIngestTransport().post(urlStr, apiKey, jsonBody);
        }
    }

    private static final class DefaultIngestTransport implements IngestTransport {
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

        static String readBounded(@Nullable InputStream in) throws Exception {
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
