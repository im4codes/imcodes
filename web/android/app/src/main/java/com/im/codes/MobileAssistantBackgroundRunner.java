package com.im.codes;

import android.content.Context;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Shared silent background command runner invoked by BOTH the withoutFcm SSE service
 * ({@link BackgroundPushService}) and the withFcm FCM service. Executes without a WebView.
 */
public final class MobileAssistantBackgroundRunner {
    private static final String TAG = "MobileAssistantRunner";
    private static final int HTTP_TIMEOUT_MS = 12_000;
    private static final int MAX_HTTP_RESPONSE_BYTES = 64 * 1024;
    private static final ExecutorService EXECUTOR = Executors.newFixedThreadPool(2, r -> {
        Thread t = new Thread(r, "imcodes-pa-bg");
        t.setDaemon(true);
        return t;
    });

    public interface HttpTransport {
        HttpResponse get(String url, String apiKey) throws Exception;
        HttpResponse post(String url, String apiKey, String jsonBody) throws Exception;
    }

    public static final class HttpResponse {
        public final int statusCode;
        public final String body;

        public HttpResponse(int statusCode, String body) {
            this.statusCode = statusCode;
            this.body = body != null ? body : "";
        }
    }

    public interface CommandDispatcher {
        JSONObject dispatch(String command, JSONObject payload);
    }

    public interface ScopedCommandDispatcher extends CommandDispatcher {
        JSONObject dispatchScoped(String command, JSONObject payload, @Nullable String expectedScope, long expectedGen);
    }

    public interface Clock {
        long nowMs();
    }

    private final MobileAssistantStore store;
    private final HttpTransport http;
    private final CommandDispatcher dispatcher;
    private final Clock clock;

    public MobileAssistantBackgroundRunner(
            MobileAssistantStore store,
            HttpTransport http,
            CommandDispatcher dispatcher,
            Clock clock) {
        this.store = store;
        this.http = http;
        this.dispatcher = dispatcher;
        this.clock = clock;
    }

    public static boolean isSilentWakeEvent(@Nullable JSONObject data) {
        return data != null && MobileAssistantStore.WAKE_PUSH_TYPE.equals(data.optString("type", ""));
    }

    public static boolean isSilentWakeMap(@Nullable Map<String, String> data) {
        return data != null && MobileAssistantStore.WAKE_PUSH_TYPE.equals(data.get("type"));
    }

    public static void handleSilentWakeFromJson(Context context, @Nullable JSONObject data) {
        if (!isSilentWakeEvent(data)) return;
        handleSilentWake(context, MobileAssistantStore.fromJsonToMap(data));
    }

    public static void handleSilentWake(Context context, @Nullable Map<String, String> data) {
        if (context == null || !isSilentWakeMap(data)) return;
        final Context appCtx = context.getApplicationContext();
        EXECUTOR.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(appCtx);
            MobileAssistantBackgroundRunner runner = new MobileAssistantBackgroundRunner(
                    store,
                    new DefaultHttpTransport(),
                    new ScopedCommandDispatcher() {
                        @Override
                        public JSONObject dispatch(String cmd, JSONObject payload) {
                            return dispatchNativeCommand(appCtx, store, cmd, payload);
                        }

                        @Override
                        public JSONObject dispatchScoped(String cmd, JSONObject payload, @Nullable String expectedScope, long expectedGen) {
                            return dispatchNativeCommand(appCtx, store, cmd, payload, expectedScope, expectedGen);
                        }
                    },
                    System::currentTimeMillis
            );
            runner.processWake(data);
        });
    }

    public static JSONObject dispatchNativeCommand(
            Context context,
            MobileAssistantStore store,
            String command,
            JSONObject payload) {
        return dispatchNativeCommand(context, store, command, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject dispatchNativeCommand(
            Context context,
            MobileAssistantStore store,
            String command,
            JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (command == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_UNSUPPORTED, "Missing command.");
        }
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before command dispatch."
            );
        }
        switch (command) {
            case MobileAssistantStore.CMD_LOCATION_GET_CURRENT:
                return MobileAssistantLocationHelper.getCurrentLocation(context, store, 8_000L, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_ALARM_LIST:
                return MobileAssistantAlarmHelper.listAlarms(store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_ALARM_CREATE:
                return MobileAssistantAlarmHelper.createAlarm(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_ALARM_CANCEL:
                return MobileAssistantAlarmHelper.cancelAlarm(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_CALENDAR_LIST_EVENTS:
                return MobileAssistantCalendarHelper.listEvents(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_CALENDAR_CREATE_EVENT:
                return MobileAssistantCalendarHelper.createEvent(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_CALENDAR_UPDATE_EVENT:
                return MobileAssistantCalendarHelper.updateEvent(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_CALENDAR_DELETE_EVENT:
                return MobileAssistantCalendarHelper.deleteEvent(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_REMINDERS_LIST:
                return MobileAssistantCalendarHelper.listReminders(store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_REMINDERS_CREATE:
                return MobileAssistantCalendarHelper.createReminder(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_REMINDERS_COMPLETE:
                return MobileAssistantCalendarHelper.completeReminder(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_REMINDERS_DELETE:
                return MobileAssistantCalendarHelper.deleteReminder(context, store, payload, expectedScope, expectedGen);
            case MobileAssistantStore.CMD_SMS_LIST:
                return MobileAssistantSmsHelper.listSms(context, store, payload, expectedScope, expectedGen);
            default:
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_UNSUPPORTED,
                        "Unsupported command: " + command
                );
        }
    }

    /** Returns true when a command was claimed, executed, and reported cleanly. */
    public boolean processWake(@Nullable Map<String, String> data) {
        if (!isSilentWakeMap(data)) return false;

        String commandId = trimOrEmpty(data.get("commandId"));
        String payloadDeviceId = trimOrEmpty(data.get("deviceId"));
        String payloadUserId = trimOrEmpty(data.get("userId"));
        String rawOrigin = trimOrEmpty(data.get("serverOrigin"));
        long nowMs = clock.nowMs();

        if (!MobileAssistantStore.isValidId(commandId)) return false;

        String localDeviceId = store.getDeviceId();
        if (payloadDeviceId.isEmpty() || !localDeviceId.equals(payloadDeviceId)) {
            return false;
        }

        long expiresAt = parseLongSafe(data.get("expiresAt"));
        if (expiresAt <= nowMs) {
            return false;
        }

        long capturedGen = store.currentAccountGeneration();
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null) return false;
        if (!payloadUserId.isEmpty() && !auth.userId.equals(payloadUserId)) {
            return false;
        }
        if (!rawOrigin.isEmpty()) {
            String normalizedOrigin = MobileAssistantStore.normalizeOrigin(rawOrigin);
            if (normalizedOrigin == null || !normalizedOrigin.equals(auth.serverUrl)) {
                return false;
            }
        }
        String scopeKey = auth.scopeKey();
        if (!store.tryClaimCommand(commandId, scopeKey, nowMs)) {
            return false;
        }

        boolean completed = false;
        try {
            String fetchUrl = auth.serverUrl + "/api/mobile-assistant/commands/" + commandId;
            HttpResponse fetchResp = http.get(fetchUrl, auth.apiKey);
            if (fetchResp.statusCode < 200 || fetchResp.statusCode >= 300) {
                return false;
            }
            if (!isLiveAccountMatching(capturedGen, scopeKey) || clock.nowMs() >= expiresAt) {
                return false;
            }

            JSONObject root = new JSONObject(fetchResp.body);
            JSONObject cmdObj = root.optJSONObject("command");
            if (cmdObj == null) cmdObj = root;

            String status = cmdObj.optString("status", "");
            if (!"pending".equals(status)) return false;

            String recordDeviceId = cmdObj.optString("deviceId", "");
            if (!localDeviceId.equals(recordDeviceId)) return false;

            long recordExpiresAt = cmdObj.optLong("expiresAt", 0L);
            if (recordExpiresAt <= clock.nowMs()) return false;

            String commandName = cmdObj.optString("command", "");
            JSONObject payload = cmdObj.optJSONObject("payload");
            if (payload == null) payload = new JSONObject();

            if (!isLiveAccountMatching(capturedGen, scopeKey)) {
                return false;
            }

            JSONObject execResult = (dispatcher instanceof ScopedCommandDispatcher)
                    ? ((ScopedCommandDispatcher) dispatcher).dispatchScoped(commandName, payload, scopeKey, capturedGen)
                    : dispatcher.dispatch(commandName, payload);
            execResult = enforceResultSizeCap(execResult);

            if (!isLiveAccountMatching(capturedGen, scopeKey)) {
                return false;
            }

            store.markCommandCompleted(commandId, scopeKey, execResult, clock.nowMs());
            completed = true;

            String resultUrl = auth.serverUrl + "/api/mobile-assistant/commands/" + commandId + "/result";
            HttpResponse postResp = http.post(resultUrl, auth.apiKey, execResult.toString());
            return postResp.statusCode >= 200 && postResp.statusCode < 300;
        } catch (Throwable t) {
            Log.w(TAG, "Silent wake command execution failed: " + commandId, t);
            return false;
        } finally {
            if (!completed) {
                store.releaseCommandClaim(commandId, scopeKey);
            }
        }
    }

    private boolean isLiveAccountMatching(long capturedGen, String expectedScope) {
        if (capturedGen != store.currentAccountGeneration()) return false;
        MobileAssistantStore.AuthCredentials live = store.loadAuth();
        return live != null && expectedScope.equals(live.scopeKey());
    }

    static JSONObject enforceResultSizeCap(@Nullable JSONObject result) {
        if (result == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Null result.");
        }
        if (result.optBoolean("ok", false)) {
            Object data = result.opt("data");
            if (data != null && MobileAssistantStore.encodedBytes(data) > MobileAssistantStore.MAX_RESULT_JSON_BYTES) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_REQUEST,
                        "Command result exceeds 32KB limit."
                );
            }
        }
        return result;
    }

    private static String trimOrEmpty(@Nullable String s) {
        return s == null ? "" : s.trim();
    }

    private static long parseLongSafe(@Nullable String raw) {
        if (raw == null || raw.trim().isEmpty()) return 0L;
        try {
            return Long.parseLong(raw.trim());
        } catch (NumberFormatException ignored) {
            return 0L;
        }
    }

    private static final class DefaultHttpTransport implements HttpTransport {
        @Override
        public HttpResponse get(String urlStr, String apiKey) throws Exception {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(HTTP_TIMEOUT_MS);
                conn.setReadTimeout(HTTP_TIMEOUT_MS);
                conn.setRequestProperty("Authorization", "Bearer " + apiKey);
                int code = conn.getResponseCode();
                String body = readBounded(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
                return new HttpResponse(code, body);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        @Override
        public HttpResponse post(String urlStr, String apiKey, String jsonBody) throws Exception {
            HttpURLConnection conn = null;
            try {
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("POST");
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
                return new HttpResponse(code, body);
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
