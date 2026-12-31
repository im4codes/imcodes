package com.im.codes;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.annotation.Nullable;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Persists and clears validated Bearer API credentials for background interactive
 * notification reply actions across both withoutFcm and withFcm Android builds.
 */
@CapacitorPlugin(name = "PushReplyAuth")
public class PushReplyAuthPlugin extends Plugin {
    private static final String PREFS_NAME = "imcodes_reply_auth_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_API_KEY = "api_key";
    private static final String KEY_USER_ID = "user_id";

    static final class Credentials {
        final String serverUrl;
        final String apiKey;
        final String userId;

        Credentials(String serverUrl, String apiKey, String userId) {
            this.serverUrl = serverUrl;
            this.apiKey = apiKey;
            this.userId = userId;
        }
    }

    @PluginMethod
    public void syncAuth(PluginCall call) {
        Context context = getContext();
        String serverUrl = call.getString("serverUrl");
        String apiKey = call.getString("apiKey");
        String userId = call.getString("userId");
        boolean ok = saveAuth(context, serverUrl, apiKey, userId);
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearAuth(PluginCall call) {
        clearSavedAuth(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    static boolean saveAuth(
            @Nullable Context context,
            @Nullable String rawServerUrl,
            @Nullable String rawApiKey,
            @Nullable String rawUserId) {
        if (context == null) {
            return false;
        }
        String normalizedUrl = BackgroundPushService.normalizeServerUrl(context, rawServerUrl);
        String apiKey = rawApiKey != null ? rawApiKey.trim() : "";
        String userId = rawUserId != null ? rawUserId.trim() : "";
        if (normalizedUrl == null || apiKey.isEmpty() || userId.isEmpty()) {
            return false;
        }
        boolean switched;
        NotificationActionReceiver.InvalidationResult invalidated = null;
        synchronized (NotificationActionReceiver.AUTH_STATE_LOCK) {
            Credentials existing = loadSavedAuthLocked(context);
            switched = existing != null && (!normalizedUrl.equals(existing.serverUrl) || !userId.equals(existing.userId));
            if (switched) {
                invalidated = NotificationActionReceiver.invalidateActiveAccountStateLocked();
            }
            prefs(context).edit()
                    .putString(KEY_SERVER_URL, normalizedUrl)
                    .putString(KEY_API_KEY, apiKey)
                    .putString(KEY_USER_ID, userId)
                    .commit();
        }
        if (invalidated != null) {
            NotificationActionReceiver.completeInvalidation(context, invalidated, true);
        }
        MobileAssistantStore.onExternalAuthChanged(context, normalizedUrl, userId, apiKey);
        return true;
    }

    @Nullable
    static Credentials loadSavedAuth(@Nullable Context context) {
        synchronized (NotificationActionReceiver.AUTH_STATE_LOCK) {
            return loadSavedAuthLocked(context);
        }
    }

    /** Caller must hold {@link NotificationActionReceiver#AUTH_STATE_LOCK}. */
    @Nullable
    static Credentials loadSavedAuthLocked(@Nullable Context context) {
        if (context == null) {
            return null;
        }
        SharedPreferences p = prefs(context);
        String serverUrl = BackgroundPushService.normalizeServerUrl(context, p.getString(KEY_SERVER_URL, null));
        String rawKey = p.getString(KEY_API_KEY, null);
        String rawUserId = p.getString(KEY_USER_ID, null);
        String apiKey = rawKey != null ? rawKey.trim() : "";
        String userId = rawUserId != null ? rawUserId.trim() : "";
        if (serverUrl == null || apiKey.isEmpty() || userId.isEmpty()) {
            return null;
        }
        return new Credentials(serverUrl, apiKey, userId);
    }

    static void clearSavedAuth(@Nullable Context context) {
        if (context == null) {
            return;
        }
        NotificationActionReceiver.InvalidationResult invalidated;
        synchronized (NotificationActionReceiver.AUTH_STATE_LOCK) {
            prefs(context).edit()
                    .remove(KEY_SERVER_URL)
                    .remove(KEY_API_KEY)
                    .remove(KEY_USER_ID)
                    .commit();
            invalidated = NotificationActionReceiver.invalidateActiveAccountStateLocked();
        }
        NotificationActionReceiver.completeInvalidation(context, invalidated, true);
        MobileAssistantStore.onExternalAuthChanged(context, null, null, null);
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }
}
