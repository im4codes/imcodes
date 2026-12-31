package com.im.codes;

import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.imcodes.speech.SpeechModelExtractor;
import com.imcodes.speech.StreamingSpeechPlugin;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

public class MainActivity extends BridgeActivity {

    private static final String SPLASH_PREFS_NAME = "imcodes_splash";
    private static final String LAST_BACKGROUND_AT_KEY = "imcodes_last_background_at";
    private static final String CLEAN_TERMINATED_KEY = "imcodes_clean_terminated";
    private static final long WARM_RESTORE_MAX_AGE_MS = 12L * 60L * 60L * 1000L;

    private boolean pendingWarmRestoreLaunch;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        boolean backgroundWarmRestore = consumeBackgroundWarmRestore();
        if (savedInstanceState != null) {
            pendingWarmRestoreLaunch = true;
        } else {
            pendingWarmRestoreLaunch = backgroundWarmRestore;
        }
        // Register custom plugins before super.onCreate (which initializes the bridge)
        registerPlugin(SplashWarmRestorePlugin.class);
        registerPlugin(AuthSessionPlugin.class);
        registerPlugin(ShareReceiverPlugin.class);
        registerPlugin(NativeClipboardPlugin.class);
        registerPlugin(FileTransferKeepAlivePlugin.class);
        registerPlugin(BackgroundPushPlugin.class);
        registerPlugin(PushReplyAuthPlugin.class);
        registerPlugin(AndroidApkUpdaterPlugin.class);
        registerPlugin(LocalTcpTunnelPlugin.class);
        registerPlugin(ProximityPresencePlugin.class);
        registerPlugin(MobileAssistantPlugin.class);
        if (!isPluginListedInCapacitorPlugins("com.imcodes.speech.StreamingSpeechPlugin")) {
            registerPlugin(StreamingSpeechPlugin.class);
        }
        super.onCreate(savedInstanceState);
        SpeechModelExtractor.warmUpAsync(this);
        // Lock OS-level accessibility font scaling so fixed-width mobile controls/cards stay proportional.
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setWebChromeClient(new AndroidMediaWebChromeClient(getBridge()));
            WebSettings settings = getBridge().getWebView().getSettings();
            if (settings != null) {
                settings.setTextZoom(100);
            }
        }
        // SystemBars (Capacitor 8) owns systemBars + IME bottom insets on DecorView across all
        // API levels (and exposes --safe-area-inset-bottom / env() on WebView >= 140); avoid a
        // secondary WebView-parent inset listener that would double-apply IME padding.
        ShareReceiverPlugin.handleShareIntent(this, getIntent());
        BackgroundPushPlugin.handleNotificationIntent(getIntent());
        handleAuthCallbackIntent(getIntent());
    }

    @Override
    public void onResume() {
        super.onResume();
        clearBackgroundEnterForActiveSession();
        AndroidApkUpdaterPlugin.setHostForeground(true);
    }

    @Override
    public void onPause() {
        AndroidApkUpdaterPlugin.setHostForeground(false);
        recordBackgroundEnterForWarmLaunch();
        super.onPause();
        FileTransferKeepAlivePlugin.resumeWebViewTimersIfActive(getBridge());
    }

    @Override
    public void onDestroy() {
        if (isFinishing()) {
            recordCleanTerminationForWarmLaunch();
        }
        FileTransferForegroundService.stop(this);
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        setIntent(intent);
        super.onNewIntent(intent);
        BackgroundPushPlugin.handleNotificationIntent(intent);
        // Forward external file/text shares to ShareReceiverPlugin
        if (ShareReceiverPlugin.handleShareIntent(this, intent)) {
            return;
        }
        // Forward deep link callbacks to AuthSessionPlugin
        handleAuthCallbackIntent(intent);
    }

    private void handleAuthCallbackIntent(Intent intent) {
        if (AuthSessionPlugin.handleAuthCallbackIntent(this, getBridge(), intent)) {
            intent.setData(null);
        }
    }

    private boolean isPluginListedInCapacitorPlugins(String classpath) {
        String quoted = "\"" + classpath + "\"";
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(getAssets().open("capacitor.plugins.json"), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.contains(quoted)) {
                    return true;
                }
            }
        } catch (Exception ignored) {
            // Asset may be absent or stale in cap-copy-only builds; fall back to explicit registration.
        }
        return false;
    }

    static boolean isWarmRestoreLaunch(long lastBackgroundAtMs, boolean cleanTerminated, long nowMs) {
        if (cleanTerminated) {
            return false;
        }
        if (lastBackgroundAtMs <= 0L) {
            return false;
        }
        long elapsedMs = nowMs - lastBackgroundAtMs;
        return elapsedMs >= 0L && elapsedMs <= WARM_RESTORE_MAX_AGE_MS;
    }

    private SharedPreferences getSplashPrefs() {
        return getSharedPreferences(SPLASH_PREFS_NAME, MODE_PRIVATE);
    }

    private void recordBackgroundEnterForWarmLaunch() {
        getSplashPrefs()
                .edit()
                .putLong(LAST_BACKGROUND_AT_KEY, System.currentTimeMillis())
                .putBoolean(CLEAN_TERMINATED_KEY, false)
                .apply();
    }

    private void clearBackgroundEnterForActiveSession() {
        getSplashPrefs()
                .edit()
                .remove(LAST_BACKGROUND_AT_KEY)
                .putBoolean(CLEAN_TERMINATED_KEY, false)
                .apply();
    }

    private void recordCleanTerminationForWarmLaunch() {
        getSplashPrefs()
                .edit()
                .putBoolean(CLEAN_TERMINATED_KEY, true)
                .remove(LAST_BACKGROUND_AT_KEY)
                .apply();
    }

    private boolean consumeBackgroundWarmRestore() {
        SharedPreferences prefs = getSplashPrefs();
        long lastBackgroundAtMs = prefs.getLong(LAST_BACKGROUND_AT_KEY, 0L);
        boolean cleanTerminated = prefs.getBoolean(CLEAN_TERMINATED_KEY, false);
        boolean warmRestore = isWarmRestoreLaunch(lastBackgroundAtMs, cleanTerminated, System.currentTimeMillis());
        prefs.edit()
                .remove(LAST_BACKGROUND_AT_KEY)
                .putBoolean(CLEAN_TERMINATED_KEY, false)
                .apply();
        return warmRestore;
    }

    boolean consumePendingWarmRestoreForBridge() {
        if (!pendingWarmRestoreLaunch) {
            return false;
        }
        pendingWarmRestoreLaunch = false;
        return true;
    }

    @CapacitorPlugin(name = "SplashWarmRestore")
    public static final class SplashWarmRestorePlugin extends Plugin {
        @Override
        public void load() {
            super.load();
            if (getActivity() instanceof MainActivity) {
                MainActivity activity = (MainActivity) getActivity();
                if (activity.consumePendingWarmRestoreForBridge() && getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().addJavascriptInterface(new SplashBridge(true), "__imcodesAndroidSplashBridge");
                }
            }
        }
    }

    static final class SplashBridge {
        private boolean warmRestorePending;

        SplashBridge(boolean warmRestorePending) {
            this.warmRestorePending = warmRestorePending;
        }

        @JavascriptInterface
        public synchronized boolean consumeWarmRestore() {
            if (!warmRestorePending) {
                return false;
            }
            warmRestorePending = false;
            return true;
        }
    }
}
