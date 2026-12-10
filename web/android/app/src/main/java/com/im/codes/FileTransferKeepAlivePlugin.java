package com.im.codes;

import android.content.Context;
import android.webkit.WebView;

import androidx.annotation.Nullable;

import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Capacitor plugin bridging active WebView uploads to FileTransferForegroundService
 * and keeping WebView JS timers running while backgrounded during an upload.
 */
@CapacitorPlugin(name = "FileTransferKeepAlive")
public class FileTransferKeepAlivePlugin extends Plugin {
    interface ForegroundServiceOps {
        boolean start(@Nullable String title, @Nullable String text);

        void stop();
    }

    static final class KeepAliveCoordinator {
        private final Object lock = new Object();
        private int generation = 0;
        private boolean active = false;

        int beginStart() {
            synchronized (lock) {
                generation += 1;
                return generation;
            }
        }

        boolean completeStartOnUiThread(
                int startGen,
                @Nullable String title,
                @Nullable String text,
                ForegroundServiceOps ops,
                @Nullable Runnable onActivatedUi) {
            synchronized (lock) {
                if (generation != startGen) {
                    return false;
                }
                boolean started = ops.start(title, text);
                if (!started) {
                    active = false;
                    return false;
                }
                active = true;
                if (onActivatedUi != null) {
                    onActivatedUi.run();
                }
                return true;
            }
        }

        void stop(ForegroundServiceOps ops) {
            synchronized (lock) {
                generation += 1;
                active = false;
                ops.stop();
            }
        }

        boolean isActive() {
            synchronized (lock) {
                return active;
            }
        }
    }

    private static final KeepAliveCoordinator COORDINATOR = new KeepAliveCoordinator();

    private static ForegroundServiceOps opsFor(@Nullable Context context) {
        return new ForegroundServiceOps() {
            @Override
            public boolean start(@Nullable String title, @Nullable String text) {
                return context != null && FileTransferForegroundService.start(context, title, text);
            }

            @Override
            public void stop() {
                if (context != null) {
                    FileTransferForegroundService.stop(context);
                }
            }
        };
    }

    @PluginMethod
    public void start(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            call.resolve(ret);
            return;
        }
        String title = call.getString("title");
        String text = call.getString("text");
        final int startGen = COORDINATOR.beginStart();
        final ForegroundServiceOps ops = opsFor(context);

        Runnable startTask = () -> {
            boolean started = COORDINATOR.completeStartOnUiThread(
                    startGen,
                    title,
                    text,
                    ops,
                    () -> resumeWebViewTimersIfActive(getBridge()));
            JSObject ret = new JSObject();
            ret.put("started", started);
            call.resolve(ret);
        };

        if (getActivity() != null) {
            getActivity().runOnUiThread(startTask);
        } else {
            startTask.run();
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        COORDINATOR.stop(opsFor(getContext()));
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        if (!COORDINATOR.isActive()) {
            return;
        }
        Bridge bridge = getBridge();
        WebView webView = bridge != null ? bridge.getWebView() : null;
        if (webView != null) {
            webView.post(() -> resumeWebViewTimersIfActive(bridge));
        }
    }

    @Override
    protected void handleOnDestroy() {
        COORDINATOR.stop(opsFor(getContext()));
        super.handleOnDestroy();
    }

    public static void resumeWebViewTimersIfActive(@Nullable Bridge bridge) {
        if (!COORDINATOR.isActive()) {
            return;
        }
        resumeWebViewTimers(bridge);
    }

    private static void resumeWebViewTimers(@Nullable Bridge bridge) {
        WebView webView = bridge != null ? bridge.getWebView() : null;
        if (webView != null) {
            webView.resumeTimers();
        }
    }
}
