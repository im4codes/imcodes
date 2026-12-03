package com.im.codes;

import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.RemoteInput;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Handles interactive notification actions (Quick Approve Recommended and Direct Reply)
 * triggered from Android notifications in the background without opening MainActivity.
 */
public class NotificationActionReceiver extends BroadcastReceiver {
    private static final String TAG = "NotificationActionRx";

    public static final String ACTION_APPROVE_RECOMMENDED = "com.im.codes.action.ASK_APPROVE_RECOMMENDED";
    public static final String ACTION_DIRECT_REPLY = "com.im.codes.action.ASK_DIRECT_REPLY";

    public static final String KEY_TEXT_REPLY = "key_ask_direct_reply";
    public static final String EXTRA_NOTIFICATION_ID = "notification_id";
    public static final String EXTRA_SERVER_ID = "server_id";
    public static final String EXTRA_SESSION = "session";
    public static final String EXTRA_TOOL_USE_ID = "tool_use_id";
    public static final String EXTRA_RECOMMENDED_ANSWER = "recommended_answer";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_USER_ID = "user_id";
    public static final String EXTRA_SERVER_ORIGIN = "server_origin";
    public static final String EXTRA_REPLY_AUTH = "reply_auth";

    static final String ALERTS_CHANNEL_ID = "imcodes_bg_push_alerts";
    static final int ERROR_NOTIFICATION_BASE_ID = 30_000;
    static final int ASK_ANSWER_MAX_BYTES = 16 * 1024;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 15_000;
    private static final int MAX_RESPONSE_BYTES = 4096;

    // Constant values from android.app.PendingIntent so pure JVM unit tests can assert API 23/31 flag masks.
    static final int FLAG_IMMUTABLE_COMPAT = 1 << 26; // PendingIntent.FLAG_IMMUTABLE (API 23+)
    static final int FLAG_MUTABLE_COMPAT = 1 << 25;   // PendingIntent.FLAG_MUTABLE (API 31+)

    private static final ExecutorService EXECUTOR = Executors.newCachedThreadPool();
    static final Object AUTH_STATE_LOCK = new Object();
    private static final AtomicLong AUTH_GENERATION = new AtomicLong(1);
    private static final Set<HttpURLConnection> ACTIVE_CONNECTIONS = new HashSet<>();

    interface ConnectionOpener {
        HttpURLConnection open(String endpoint) throws IOException;
    }

    interface CredentialsProvider {
        @Nullable
        PushReplyAuthPlugin.Credentials load();
    }

    static final class InvalidationResult {
        final HttpURLConnection[] snapshot;

        InvalidationResult(HttpURLConnection[] snapshot) {
            this.snapshot = snapshot;
        }
    }

    static final class PostResult {
        final int statusCode;
        final boolean confirmedOk;

        PostResult(int statusCode, boolean confirmedOk) {
            this.statusCode = statusCode;
            this.confirmedOk = confirmedOk;
        }
    }

    public static boolean isInteractiveAskQuestion(@Nullable String type) {
        return "ask.question".equals(type);
    }

    public static int getApprovePendingIntentFlags(int sdkInt) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (sdkInt >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return flags;
    }

    public static int getDirectReplyPendingIntentFlags(int sdkInt) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (sdkInt >= Build.VERSION_CODES.S) {
            flags |= PendingIntent.FLAG_MUTABLE;
        }
        return flags;
    }

    public static Intent createApproveIntent(
            Context context,
            int notificationId,
            String serverId,
            String session,
            @Nullable String toolUseId,
            String recommendedAnswer,
            @Nullable String title,
            @Nullable String userId,
            @Nullable String serverOrigin,
            @Nullable String replyAuth) {
        Intent intent = new Intent(context, NotificationActionReceiver.class);
        intent.setAction(ACTION_APPROVE_RECOMMENDED);
        intent.putExtra(EXTRA_NOTIFICATION_ID, notificationId);
        intent.putExtra(EXTRA_SERVER_ID, serverId);
        intent.putExtra(EXTRA_SESSION, session);
        if (toolUseId != null && !toolUseId.isEmpty()) {
            intent.putExtra(EXTRA_TOOL_USE_ID, toolUseId);
        }
        intent.putExtra(EXTRA_RECOMMENDED_ANSWER, recommendedAnswer);
        if (title != null) {
            intent.putExtra(EXTRA_TITLE, title);
        }
        if (userId != null && !userId.isEmpty()) {
            intent.putExtra(EXTRA_USER_ID, userId);
        }
        if (serverOrigin != null && !serverOrigin.isEmpty()) {
            intent.putExtra(EXTRA_SERVER_ORIGIN, serverOrigin);
        }
        if (replyAuth != null && !replyAuth.isEmpty()) {
            intent.putExtra(EXTRA_REPLY_AUTH, replyAuth);
        }
        return intent;
    }

    public static Intent createReplyIntent(
            Context context,
            int notificationId,
            String serverId,
            String session,
            @Nullable String toolUseId,
            @Nullable String title,
            @Nullable String userId,
            @Nullable String serverOrigin,
            @Nullable String replyAuth) {
        Intent intent = new Intent(context, NotificationActionReceiver.class);
        intent.setAction(ACTION_DIRECT_REPLY);
        intent.putExtra(EXTRA_NOTIFICATION_ID, notificationId);
        intent.putExtra(EXTRA_SERVER_ID, serverId);
        intent.putExtra(EXTRA_SESSION, session);
        if (toolUseId != null && !toolUseId.isEmpty()) {
            intent.putExtra(EXTRA_TOOL_USE_ID, toolUseId);
        }
        if (title != null) {
            intent.putExtra(EXTRA_TITLE, title);
        }
        if (userId != null && !userId.isEmpty()) {
            intent.putExtra(EXTRA_USER_ID, userId);
        }
        if (serverOrigin != null && !serverOrigin.isEmpty()) {
            intent.putExtra(EXTRA_SERVER_ORIGIN, serverOrigin);
        }
        if (replyAuth != null && !replyAuth.isEmpty()) {
            intent.putExtra(EXTRA_REPLY_AUTH, replyAuth);
        }
        return intent;
    }

    @Nullable
    public static String extractOrigin(@Nullable String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            return null;
        }
        try {
            URI uri = URI.create(rawUrl.trim());
            String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : null;
            String host = uri.getHost() != null ? uri.getHost().toLowerCase() : null;
            if (scheme == null || host == null || host.isEmpty()) {
                return null;
            }
            int port = uri.getPort();
            boolean defaultPort = (port < 0)
                    || ("https".equals(scheme) && port == 443)
                    || ("http".equals(scheme) && port == 80);
            return defaultPort ? (scheme + "://" + host) : (scheme + "://" + host + ":" + port);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    static boolean isNotificationBindingAllowed(
            @Nullable String notifUserId,
            @Nullable String notifServerOrigin,
            @Nullable String replyAuth,
            @Nullable PushReplyAuthPlugin.Credentials creds) {
        if (creds == null) {
            return false;
        }
        String activeOrigin = extractOrigin(creds.serverUrl);
        if (activeOrigin == null) {
            return false;
        }
        String expectedUser = trimOrEmpty(notifUserId);
        if (expectedUser.isEmpty() || !expectedUser.equals(creds.userId)) {
            return false;
        }
        String expectedOriginRaw = trimOrEmpty(notifServerOrigin);
        if (expectedOriginRaw.isEmpty()) {
            return false;
        }
        String normalizedExpectedOrigin = extractOrigin(expectedOriginRaw);
        if (normalizedExpectedOrigin == null || !normalizedExpectedOrigin.equals(activeOrigin)) {
            return false;
        }
        if (trimOrEmpty(replyAuth).isEmpty()) {
            return false;
        }
        return true;
    }

    static boolean isConfirmedAcceptedResponse(int statusCode, @Nullable String responseBody) {
        if (statusCode < 200 || statusCode >= 300 || responseBody == null || responseBody.trim().isEmpty()) {
            return false;
        }
        try {
            JSONObject obj = new JSONObject(responseBody);
            return obj.optBoolean("ok", false);
        } catch (JSONException e) {
            return false;
        }
    }

    static long currentAuthGeneration() {
        synchronized (AUTH_STATE_LOCK) {
            return AUTH_GENERATION.get();
        }
    }

    static int activeConnectionCountForTesting() {
        synchronized (AUTH_STATE_LOCK) {
            return ACTIVE_CONNECTIONS.size();
        }
    }

    /** Caller must hold {@link #AUTH_STATE_LOCK}. */
    static InvalidationResult invalidateActiveAccountStateLocked() {
        AUTH_GENERATION.incrementAndGet();
        HttpURLConnection[] snapshot = ACTIVE_CONNECTIONS.toArray(new HttpURLConnection[0]);
        ACTIVE_CONNECTIONS.clear();
        return new InvalidationResult(snapshot);
    }

    static void completeInvalidation(
            @Nullable Context context,
            InvalidationResult result,
            boolean clearDeliveredNotifications) {
        for (HttpURLConnection conn : result.snapshot) {
            try {
                conn.disconnect();
            } catch (RuntimeException ignored) {
                // ignore
            }
        }
        if (clearDeliveredNotifications && context != null) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) {
                try {
                    manager.cancelAll();
                } catch (RuntimeException ignored) {
                    // ignore
                }
            }
        }
    }

    static void invalidateActiveAccountState(@Nullable Context context, boolean clearDeliveredNotifications) {
        InvalidationResult result;
        synchronized (AUTH_STATE_LOCK) {
            result = invalidateActiveAccountStateLocked();
        }
        completeInvalidation(context, result, clearDeliveredNotifications);
    }

    @Nullable
    static HttpURLConnection openRegisteredConnectionIfCurrent(
            long capturedGeneration,
            @Nullable String notifUserId,
            @Nullable String notifServerOrigin,
            @Nullable String replyAuth,
            @Nullable String endpoint,
            CredentialsProvider credsProvider,
            ConnectionOpener opener) throws IOException {
        if (endpoint == null) {
            return null;
        }
        synchronized (AUTH_STATE_LOCK) {
            if (AUTH_GENERATION.get() != capturedGeneration) {
                return null;
            }
            PushReplyAuthPlugin.Credentials latestCreds = credsProvider.load();
            if (!isNotificationBindingAllowed(notifUserId, notifServerOrigin, replyAuth, latestCreds)) {
                return null;
            }
            HttpURLConnection conn = opener.open(endpoint);
            if (conn != null) {
                ACTIVE_CONNECTIONS.add(conn);
            }
            return conn;
        }
    }

    static void unregisterConnection(@Nullable HttpURLConnection conn) {
        if (conn == null) {
            return;
        }
        synchronized (AUTH_STATE_LOCK) {
            ACTIVE_CONNECTIONS.remove(conn);
        }
    }

    @Nullable
    public static String buildAskAnswerUrl(@Nullable String serverUrl, @Nullable String serverId) {
        if (serverUrl == null || serverUrl.trim().isEmpty() || serverId == null || serverId.trim().isEmpty()) {
            return null;
        }
        String base = serverUrl.trim();
        while (base.endsWith("/")) {
            base = base.substring(0, base.length() - 1);
        }
        return base + "/api/server/" + escapePathSegment(serverId.trim()) + "/session/ask-answer";
    }

    public static String buildAskAnswerRequestBody(
            String sessionName,
            String answer,
            @Nullable String toolUseId,
            @Nullable String commandId) throws JSONException {
        return buildAskAnswerRequestBody(sessionName, answer, toolUseId, commandId, null, null, null);
    }

    public static String buildAskAnswerRequestBody(
            String sessionName,
            String answer,
            @Nullable String toolUseId,
            @Nullable String commandId,
            @Nullable String expectedUserId,
            @Nullable String expectedServerOrigin,
            @Nullable String replyAuth) throws JSONException {
        JSONObject payload = new JSONObject();
        payload.put("sessionName", sessionName);
        payload.put("answer", answer);
        if (toolUseId != null && !toolUseId.trim().isEmpty()) {
            payload.put("toolUseId", toolUseId.trim());
        }
        if (commandId != null && !commandId.trim().isEmpty()) {
            payload.put("commandId", commandId.trim());
        }
        if (expectedUserId != null && !expectedUserId.trim().isEmpty()) {
            payload.put("expectedUserId", expectedUserId.trim());
        }
        if (expectedServerOrigin != null && !expectedServerOrigin.trim().isEmpty()) {
            payload.put("expectedServerOrigin", expectedServerOrigin.trim());
        }
        if (replyAuth != null && !replyAuth.trim().isEmpty()) {
            payload.put("replyAuth", replyAuth.trim());
        }
        return payload.toString();
    }

    static String escapePathSegment(String value) {
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder(bytes.length);
        for (byte b : bytes) {
            int ch = b & 0xff;
            boolean unreserved =
                    (ch >= 'a' && ch <= 'z')
                    || (ch >= 'A' && ch <= 'Z')
                    || (ch >= '0' && ch <= '9')
                    || ch == '-' || ch == '.' || ch == '_' || ch == '~';
            if (unreserved) {
                sb.append((char) ch);
            } else {
                sb.append('%');
                sb.append(Character.toUpperCase(Character.forDigit((ch >> 4) & 0xF, 16)));
                sb.append(Character.toUpperCase(Character.forDigit(ch & 0xF, 16)));
            }
        }
        return sb.toString();
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }
        String action = intent.getAction();
        if (!ACTION_APPROVE_RECOMMENDED.equals(action) && !ACTION_DIRECT_REPLY.equals(action)) {
            return;
        }

        final int notificationId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, -1);
        final String serverId = trimOrEmpty(intent.getStringExtra(EXTRA_SERVER_ID));
        final String session = trimOrEmpty(intent.getStringExtra(EXTRA_SESSION));
        final String toolUseId = trimOrEmpty(intent.getStringExtra(EXTRA_TOOL_USE_ID));
        final String title = trimOrEmpty(intent.getStringExtra(EXTRA_TITLE));
        final String notifUserId = trimOrEmpty(intent.getStringExtra(EXTRA_USER_ID));
        final String notifServerOrigin = trimOrEmpty(intent.getStringExtra(EXTRA_SERVER_ORIGIN));
        final String replyAuth = trimOrEmpty(intent.getStringExtra(EXTRA_REPLY_AUTH));

        final String answer;
        if (ACTION_APPROVE_RECOMMENDED.equals(action)) {
            answer = trimOrEmpty(intent.getStringExtra(EXTRA_RECOMMENDED_ANSWER));
        } else {
            Bundle remoteInput = RemoteInput.getResultsFromIntent(intent);
            CharSequence rawReply = remoteInput != null ? remoteInput.getCharSequence(KEY_TEXT_REPLY) : null;
            answer = rawReply != null ? rawReply.toString().trim() : "";
        }

        if (serverId.isEmpty()
                || session.isEmpty()
                || toolUseId.isEmpty()
                || notifUserId.isEmpty()
                || notifServerOrigin.isEmpty()
                || replyAuth.isEmpty()
                || answer.isEmpty()) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }
        if (answer.getBytes(StandardCharsets.UTF_8).length > ASK_ANSWER_MAX_BYTES) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }

        final long capturedGeneration;
        final PushReplyAuthPlugin.Credentials creds;
        synchronized (AUTH_STATE_LOCK) {
            capturedGeneration = AUTH_GENERATION.get();
            creds = PushReplyAuthPlugin.loadSavedAuthLocked(context);
        }
        if (!isNotificationBindingAllowed(notifUserId, notifServerOrigin, replyAuth, creds)) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }

        final String endpoint = buildAskAnswerUrl(creds.serverUrl, serverId);
        final String activeOrigin = extractOrigin(creds.serverUrl);
        if (endpoint == null || activeOrigin == null) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }

        final PendingResult pendingResult = goAsync();
        final Context appContext = context.getApplicationContext();
        EXECUTOR.execute(() -> {
            try {
                String body = buildAskAnswerRequestBody(
                        session,
                        answer,
                        toolUseId,
                        UUID.randomUUID().toString(),
                        creds.userId,
                        activeOrigin,
                        replyAuth);
                HttpURLConnection conn = openRegisteredConnectionIfCurrent(
                        capturedGeneration,
                        notifUserId,
                        notifServerOrigin,
                        replyAuth,
                        endpoint,
                        () -> PushReplyAuthPlugin.loadSavedAuthLocked(appContext),
                        (urlStr) -> (HttpURLConnection) new URL(urlStr).openConnection());
                if (conn == null) {
                    return;
                }
                PostResult result = postAskAnswer(conn, creds.apiKey, creds.userId, body);
                if (currentAuthGeneration() != capturedGeneration) {
                    return;
                }
                if (result.confirmedOk) {
                    if (notificationId >= 0) {
                        NotificationManager manager = appContext.getSystemService(NotificationManager.class);
                        if (manager != null) {
                            manager.cancel(notificationId);
                        }
                    }
                } else {
                    Log.w(TAG, "ask-answer failed or unconfirmed: HTTP status=" + result.statusCode);
                    showErrorNotification(appContext, notificationId, title, serverId, session);
                }
            } catch (Exception e) {
                if (currentAuthGeneration() == capturedGeneration) {
                    Log.w(TAG, "ask-answer background post failed", e);
                    showErrorNotification(appContext, notificationId, title, serverId, session);
                }
            } finally {
                pendingResult.finish();
            }
        });
    }

    private static PostResult postAskAnswer(
            HttpURLConnection conn,
            String apiKey,
            String expectedUserId,
            String jsonBody) throws IOException {
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setDoOutput(true);
        conn.setRequestProperty("Authorization", "Bearer " + apiKey);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        conn.setRequestProperty("x-imcodes-expected-user-id", expectedUserId);
        byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
        conn.setFixedLengthStreamingMode(bytes.length);
        try {
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            int status = conn.getResponseCode();
            String body = readBoundedBody(status >= 200 && status < 400 ? conn.getInputStream() : conn.getErrorStream());
            return new PostResult(status, isConfirmedAcceptedResponse(status, body));
        } finally {
            unregisterConnection(conn);
            conn.disconnect();
        }
    }

    private static String readBoundedBody(@Nullable InputStream stream) throws IOException {
        if (stream == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            char[] buf = new char[512];
            int total = 0;
            int read;
            while (total < MAX_RESPONSE_BYTES && (read = reader.read(buf)) != -1) {
                int take = Math.min(read, MAX_RESPONSE_BYTES - total);
                sb.append(buf, 0, take);
                total += take;
            }
        }
        return sb.toString();
    }

    private static void showErrorNotification(
            Context context,
            int notificationId,
            String originalTitle,
            String serverId,
            String session) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) {
            return;
        }
        int baseOffset = notificationId >= 0 ? (Math.abs(notificationId) % 10_000) : 9999;
        int errorNotifId = ERROR_NOTIFICATION_BASE_ID + baseOffset;
        Intent launchIntent = new Intent(context, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (!serverId.isEmpty()) {
            launchIntent.putExtra(BackgroundPushService.EXTRA_PUSH_SERVER_ID, serverId);
        }
        if (!session.isEmpty()) {
            launchIntent.putExtra(BackgroundPushService.EXTRA_PUSH_SESSION, session);
        }
        PendingIntent contentIntent = PendingIntent.getActivity(
                context,
                errorNotifId,
                launchIntent,
                getApprovePendingIntentFlags(Build.VERSION.SDK_INT));

        String failedPrefix = context.getString(R.string.notification_action_reply_failed_title);
        String displayTitle = originalTitle.isEmpty() ? failedPrefix : originalTitle + " · " + failedPrefix;
        String failedBody = context.getString(R.string.notification_action_reply_failed);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, ALERTS_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(displayTitle)
                .setContentText(failedBody)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(contentIntent);
        try {
            manager.notify(errorNotifId, builder.build());
        } catch (RuntimeException e) {
            Log.w(TAG, "Failed to update notification with reply error", e);
        }
    }

    private static String trimOrEmpty(@Nullable String value) {
        return value == null ? "" : value.trim();
    }
}
