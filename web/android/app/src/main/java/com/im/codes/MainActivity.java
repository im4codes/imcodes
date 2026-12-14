package com.im.codes;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;

import com.getcapacitor.BridgeActivity;
import com.imcodes.speech.SpeechModelExtractor;
import com.imcodes.speech.StreamingSpeechPlugin;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Register custom plugins before super.onCreate (which initializes the bridge)
        registerPlugin(AuthSessionPlugin.class);
        registerPlugin(ShareReceiverPlugin.class);
        registerPlugin(NativeClipboardPlugin.class);
        registerPlugin(FileTransferKeepAlivePlugin.class);
        registerPlugin(BackgroundPushPlugin.class);
        registerPlugin(PushReplyAuthPlugin.class);
        registerPlugin(AndroidApkUpdaterPlugin.class);
        registerPlugin(LocalTcpTunnelPlugin.class);
        if (!isPluginListedInCapacitorPlugins("com.imcodes.speech.StreamingSpeechPlugin")) {
            registerPlugin(StreamingSpeechPlugin.class);
        }
        super.onCreate(savedInstanceState);
        SpeechModelExtractor.warmUpAsync(this);
        // Lock OS-level accessibility font scaling so fixed-width mobile controls/cards stay proportional.
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setWebChromeClient(new AndroidMediaWebChromeClient(getBridge()));
            if (savedInstanceState != null) {
                getBridge().getWebView().addJavascriptInterface(new SplashBridge(true), "__imcodesAndroidSplashBridge");
            }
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
    public void onPause() {
        super.onPause();
        FileTransferKeepAlivePlugin.resumeWebViewTimersIfActive(getBridge());
    }

    @Override
    public void onDestroy() {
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
