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

import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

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

    static final String ALERTS_CHANNEL_ID = "imcodes_bg_push_alerts";
    static final int ASK_ANSWER_MAX_BYTES = 16 * 1024;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 15_000;

    // Constant values from android.app.PendingIntent so pure JVM unit tests can assert API 23/31 flag masks.
    static final int FLAG_IMMUTABLE_COMPAT = 1 << 26; // PendingIntent.FLAG_IMMUTABLE (API 23+)
    static final int FLAG_MUTABLE_COMPAT = 1 << 25;   // PendingIntent.FLAG_MUTABLE (API 31+)

    private static final ExecutorService EXECUTOR = Executors.newCachedThreadPool();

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
            @Nullable String title) {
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
        return intent;
    }

    public static Intent createReplyIntent(
            Context context,
            int notificationId,
            String serverId,
            String session,
            @Nullable String toolUseId,
            @Nullable String title) {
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
        return intent;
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
        JSONObject payload = new JSONObject();
        payload.put("sessionName", sessionName);
        payload.put("answer", answer);
        if (toolUseId != null && !toolUseId.trim().isEmpty()) {
            payload.put("toolUseId", toolUseId.trim());
        }
        if (commandId != null && !commandId.trim().isEmpty()) {
            payload.put("commandId", commandId.trim());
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

        final String answer;
        if (ACTION_APPROVE_RECOMMENDED.equals(action)) {
            answer = trimOrEmpty(intent.getStringExtra(EXTRA_RECOMMENDED_ANSWER));
        } else {
            Bundle remoteInput = RemoteInput.getResultsFromIntent(intent);
            CharSequence rawReply = remoteInput != null ? remoteInput.getCharSequence(KEY_TEXT_REPLY) : null;
            answer = rawReply != null ? rawReply.toString().trim() : "";
        }

        if (serverId.isEmpty() || session.isEmpty() || answer.isEmpty()) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }
        if (answer.getBytes(StandardCharsets.UTF_8).length > ASK_ANSWER_MAX_BYTES) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }

        final PushReplyAuthPlugin.Credentials creds = resolveCredentials(context);
        if (creds == null) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }

        final String endpoint = buildAskAnswerUrl(creds.serverUrl, serverId);
        if (endpoint == null) {
            showErrorNotification(context, notificationId, title, serverId, session);
            return;
        }

        final PendingResult pendingResult = goAsync();
        final Context appContext = context.getApplicationContext();
        EXECUTOR.execute(() -> {
            try {
                String body = buildAskAnswerRequestBody(session, answer, toolUseId, UUID.randomUUID().toString());
                int status = postAskAnswer(endpoint, creds.apiKey, body);
                if (status >= 200 && status < 300) {
                    if (notificationId >= 0) {
                        NotificationManager manager = appContext.getSystemService(NotificationManager.class);
                        if (manager != null) {
                            manager.cancel(notificationId);
                        }
                    }
                } else {
                    Log.w(TAG, "ask-answer HTTP status=" + status);
                    showErrorNotification(appContext, notificationId, title, serverId, session);
                }
            } catch (Exception e) {
                Log.w(TAG, "ask-answer background post failed", e);
                showErrorNotification(appContext, notificationId, title, serverId, session);
            } finally {
                pendingResult.finish();
            }
        });
    }

    @Nullable
    private static PushReplyAuthPlugin.Credentials resolveCredentials(Context context) {
        PushReplyAuthPlugin.Credentials primary = PushReplyAuthPlugin.loadSavedAuth(context);
        if (primary != null) {
            return primary;
        }
        return BackgroundPushService.readSavedCredentials(context);
    }

    private static int postAskAnswer(String endpoint, String apiKey, String jsonBody) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(endpoint).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setDoOutput(true);
        conn.setRequestProperty("Authorization", "Bearer " + apiKey);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
        conn.setFixedLengthStreamingMode(bytes.length);
        try {
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            return conn.getResponseCode();
        } finally {
            conn.disconnect();
        }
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
        int targetId = notificationId >= 0 ? notificationId : 5999;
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
                targetId,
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
            manager.notify(targetId, builder.build());
        } catch (RuntimeException e) {
            Log.w(TAG, "Failed to update notification with reply error", e);
        }
    }

    private static String trimOrEmpty(@Nullable String value) {
        return value == null ? "" : value.trim();
    }
}
