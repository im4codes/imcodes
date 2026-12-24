package com.im.codes;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.net.URI;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;

/**
 * Native Capacitor L4 TCP loopback tunnel plugin for Android (withFcm and withoutFcm).
 * Opens a loopback-only ServerSocket on 127.0.0.1 (trying optional sticky preferredPorts
 * before falling back to ephemeral port 0) and bridges multiplexed streams over a WebSocket
 * connection using {@link LocalTcpTunnelSession}.
 */
@CapacitorPlugin(name = "LocalTcpTunnel")
public class LocalTcpTunnelPlugin extends Plugin {

    private static final int MAX_TUNNELS = 8;
    private static final String EVENT_TUNNEL_CLOSED = "tunnelClosed";

    private final ConcurrentHashMap<String, LocalTcpTunnelSession> tunnels = new ConcurrentHashMap<>();
    private final Object tunnelsLock = new Object();
    private final ExecutorService openExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "LocalTcpTunnelPlugin-Open");
        t.setDaemon(true);
        return t;
    });
    private final OkHttpClient httpClient = new OkHttpClient.Builder()
            .connectTimeout(LocalTcpTunnelSession.CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .pingInterval(30, TimeUnit.SECONDS)
            .build();

    private volatile boolean destroyed = false;

    @PluginMethod
    public void open(PluginCall call) {
        if (destroyed) {
            call.reject("Plugin destroyed", "plugin_destroyed");
            return;
        }
        String rawWsUrl = call.getString("wsUrl");
        URI validated = LocalTcpTunnelSession.validateWsUrl(rawWsUrl);
        if (validated == null) {
            call.reject("Invalid tunnel WebSocket URL", "invalid_tunnel_ws_url");
            return;
        }

        int[] preferredPorts = extractPreferredPorts(call.getArray("preferredPorts"));

        String tunnelId = UUID.randomUUID().toString();
        LocalTcpTunnelSession session;
        synchronized (tunnelsLock) {
            if (destroyed) {
                call.reject("Plugin destroyed", "plugin_destroyed");
                return;
            }
            if (tunnels.size() >= MAX_TUNNELS) {
                call.reject("Too many active tunnels", "tunnel_limit_exceeded");
                return;
            }
            session = new LocalTcpTunnelSession(
                    tunnelId,
                    validated.toString(),
                    httpClient,
                    this::handleUnexpectedTunnelClosed,
                    preferredPorts
            );
            tunnels.put(tunnelId, session);
            try {
                openExecutor.execute(() -> runOpenSession(tunnelId, session, call));
            } catch (RuntimeException rejected) {
                tunnels.remove(tunnelId, session);
                session.close("open_rejected", false);
                call.reject("Plugin destroyed", "plugin_destroyed");
            }
        }
    }

    private void runOpenSession(String tunnelId, LocalTcpTunnelSession session, PluginCall call) {
        try {
            int localPort = session.open(LocalTcpTunnelSession.CONNECT_TIMEOUT_MS);
            synchronized (tunnelsLock) {
                if (destroyed || session.isClosed() || tunnels.get(tunnelId) != session) {
                    tunnels.remove(tunnelId, session);
                    session.close("tunnel_aborted", false);
                    call.reject("Tunnel aborted", "tunnel_aborted");
                    return;
                }
                JSObject result = new JSObject();
                result.put("tunnelId", tunnelId);
                result.put("localPort", localPort);
                result.put("localUrl", "http://127.0.0.1:" + localPort);
                call.resolve(result);
            }
        } catch (Exception e) {
            synchronized (tunnelsLock) {
                tunnels.remove(tunnelId, session);
            }
            session.close("open_failed", false);
            String msg = e.getMessage() != null ? e.getMessage() : "tunnel_open_failed";
            call.reject(msg, "tunnel_open_failed");
        }
    }

    @PluginMethod
    public void close(PluginCall call) {
        String tunnelId = call.getString("tunnelId");
        if (tunnelId == null || tunnelId.trim().isEmpty()) {
            JSObject result = new JSObject();
            result.put("closed", false);
            call.resolve(result);
            return;
        }
        LocalTcpTunnelSession session;
        synchronized (tunnelsLock) {
            session = tunnels.remove(tunnelId);
        }
        if (session != null) {
            session.close("client_closed", false);
        }
        JSObject result = new JSObject();
        result.put("closed", session != null);
        call.resolve(result);
    }

    @PluginMethod
    public void closeAll(PluginCall call) {
        closeAllInternal("close_all");
        JSObject result = new JSObject();
        result.put("closed", true);
        call.resolve(result);
    }

    @Override
    protected void handleOnDestroy() {
        List<LocalTcpTunnelSession> snapshot;
        synchronized (tunnelsLock) {
            destroyed = true;
            snapshot = new ArrayList<>(tunnels.values());
            tunnels.clear();
            openExecutor.shutdownNow();
        }
        for (LocalTcpTunnelSession session : snapshot) {
            session.close("plugin_destroyed", false);
        }
        try {
            httpClient.dispatcher().executorService().shutdownNow();
            httpClient.connectionPool().evictAll();
        } catch (Throwable ignored) {
        }
        super.handleOnDestroy();
    }

    private void closeAllInternal(String reason) {
        List<LocalTcpTunnelSession> snapshot;
        synchronized (tunnelsLock) {
            snapshot = new ArrayList<>(tunnels.values());
            tunnels.clear();
        }
        for (LocalTcpTunnelSession session : snapshot) {
            session.close(reason, false);
        }
    }

    private static int[] extractPreferredPorts(JSArray rawArray) {
        if (rawArray == null || rawArray.length() == 0) {
            return new int[0];
        }
        int len = rawArray.length();
        int[] raw = new int[len];
        int count = 0;
        for (int i = 0; i < len; i++) {
            Object item = rawArray.opt(i);
            if (!(item instanceof Number) || item instanceof Boolean) {
                continue;
            }
            double val = ((Number) item).doubleValue();
            if (!Double.isFinite(val) || Math.floor(val) != val) {
                continue;
            }
            if (val < LocalTcpTunnelSession.STICKY_MIN_PORT || val > 65535.0) {
                continue;
            }
            raw[count++] = (int) val;
        }
        if (count == 0) {
            return new int[0];
        }
        int[] trimmed = new int[count];
        System.arraycopy(raw, 0, trimmed, 0, count);
        return LocalTcpTunnelSession.sanitizePreferredPorts(trimmed);
    }

    private void handleUnexpectedTunnelClosed(String tunnelId, String reason) {
        synchronized (tunnelsLock) {
            tunnels.remove(tunnelId);
        }
        if (destroyed) {
            return;
        }
        JSObject payload = new JSObject();
        payload.put("tunnelId", tunnelId);
        payload.put("reason", reason != null ? reason : "tunnel_closed");
        notifyListeners(EVENT_TUNNEL_CLOSED, payload);
    }
}
