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

    static final class Credentials {
        final String serverUrl;
        final String apiKey;

        Credentials(String serverUrl, String apiKey) {
            this.serverUrl = serverUrl;
            this.apiKey = apiKey;
        }
    }

    @PluginMethod
    public void syncAuth(PluginCall call) {
        Context context = getContext();
        String serverUrl = call.getString("serverUrl");
        String apiKey = call.getString("apiKey");
        boolean ok = saveAuth(context, serverUrl, apiKey);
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

    static boolean saveAuth(@Nullable Context context, @Nullable String rawServerUrl, @Nullable String rawApiKey) {
        if (context == null) {
            return false;
        }
        String normalizedUrl = BackgroundPushService.normalizeServerUrl(context, rawServerUrl);
        String apiKey = rawApiKey != null ? rawApiKey.trim() : "";
        if (normalizedUrl == null || apiKey.isEmpty()) {
            return false;
        }
        prefs(context).edit()
                .putString(KEY_SERVER_URL, normalizedUrl)
                .putString(KEY_API_KEY, apiKey)
                .commit();
        return true;
    }

    @Nullable
    static Credentials loadSavedAuth(@Nullable Context context) {
        if (context == null) {
            return null;
        }
        SharedPreferences p = prefs(context);
        String serverUrl = BackgroundPushService.normalizeServerUrl(context, p.getString(KEY_SERVER_URL, null));
        String rawKey = p.getString(KEY_API_KEY, null);
        String apiKey = rawKey != null ? rawKey.trim() : "";
        if (serverUrl == null || apiKey.isEmpty()) {
            return null;
        }
        return new Credentials(serverUrl, apiKey);
    }

    static void clearSavedAuth(@Nullable Context context) {
        if (context == null) {
            return;
        }
        prefs(context).edit()
                .remove(KEY_SERVER_URL)
                .remove(KEY_API_KEY)
                .commit();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }
}
