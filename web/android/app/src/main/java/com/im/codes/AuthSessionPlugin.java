package com.im.codes;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;

import androidx.annotation.Nullable;
import androidx.browser.customtabs.CustomTabsIntent;

import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.UUID;

/**
 * Android equivalent of the iOS AuthSessionPlugin.
 * Opens a Chrome Custom Tab for passkey authentication,
 * then captures the imcodes:// deep link callback across both warm onNewIntent
 * and Activity/process recreation cold-launch recovery.
 */
@CapacitorPlugin(name = "AuthSession")
public class AuthSessionPlugin extends Plugin {

    static final String ERROR_MISSING_PARAMETERS = "missing_parameters";
    static final String ERROR_NO_BROWSER_AVAILABLE = "no_browser_available";
    static final String ERROR_USER_CANCELLED = "user_cancelled";
    static final long ATTEMPT_TTL_MS = 15L * 60L * 1000L;
    private static final int CALLBACK_TIMEOUT_MS = 3000;

    private static final String PREFS_NAME = "imcodes_auth_session_prefs";
    private static final String KEY_ATTEMPT_ID = "pending_attempt_id";
    private static final String KEY_CALLBACK_SCHEME = "pending_callback_scheme";
    private static final String KEY_SERVER_ORIGIN = "pending_server_origin";
    private static final String KEY_STARTED_AT_MS = "pending_started_at_ms";
    private static final String KEY_COLD_URL = "cold_callback_url";
    private static final String KEY_COLD_HOST = "cold_callback_host";
    private static final String KEY_COLD_SCHEME = "cold_callback_scheme";
    private static final String KEY_COLD_ORIGIN = "cold_callback_origin";
    private static final String KEY_COLD_ATTEMPT_ID = "cold_callback_attempt_id";
    private static final String KEY_COLD_RECEIVED_AT_MS = "cold_callback_received_at_ms";

    interface CallHandle {
        void resolveUrl(String url);

        void rejectError(String message, String code);
    }

    static final class SavedAttempt {
        final String attemptId;
        final String callbackScheme;
        @Nullable
        final String serverOrigin;
        final long startedAtMs;

        SavedAttempt(
                String attemptId,
                String callbackScheme,
                @Nullable String serverOrigin,
                long startedAtMs) {
            this.attemptId = attemptId;
            this.callbackScheme = callbackScheme;
            this.serverOrigin = serverOrigin;
            this.startedAtMs = startedAtMs;
        }
    }

    static final class ColdCallbackResult {
        final String url;
        final String host;
        final String callbackScheme;
        @Nullable
        final String serverOrigin;
        @Nullable
        final String attemptId;
        final long receivedAtMs;

        ColdCallbackResult(
                String url,
                String host,
                String callbackScheme,
                @Nullable String serverOrigin,
                @Nullable String attemptId,
                long receivedAtMs) {
            this.url = url;
            this.host = host;
            this.callbackScheme = callbackScheme;
            this.serverOrigin = serverOrigin;
            this.attemptId = attemptId;
            this.receivedAtMs = receivedAtMs;
        }
    }

    interface AttemptStore {
        void savePendingAttempt(String attemptId, String callbackScheme, @Nullable String serverOrigin, long startedAtMs);

        @Nullable
        SavedAttempt loadPendingAttempt();

        void clearPendingAttempt();

        void saveColdCallback(
                String url,
                String host,
                String callbackScheme,
                @Nullable String serverOrigin,
                @Nullable String attemptId,
                long receivedAtMs);

        @Nullable
        ColdCallbackResult loadColdCallback();

        void clearColdCallback();
    }

    private static final class SharedPreferencesAttemptStore implements AttemptStore {
        private final SharedPreferences prefs;

        SharedPreferencesAttemptStore(Context context) {
            this.prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        }

        @Override
        public void savePendingAttempt(
                String attemptId,
                String callbackScheme,
                @Nullable String serverOrigin,
                long startedAtMs) {
            prefs.edit()
                    .putString(KEY_ATTEMPT_ID, attemptId)
                    .putString(KEY_CALLBACK_SCHEME, callbackScheme)
                    .putString(KEY_SERVER_ORIGIN, serverOrigin)
                    .putLong(KEY_STARTED_AT_MS, startedAtMs)
                    .commit();
        }

        @Nullable
        @Override
        public SavedAttempt loadPendingAttempt() {
            String attemptId = prefs.getString(KEY_ATTEMPT_ID, null);
            String scheme = prefs.getString(KEY_CALLBACK_SCHEME, null);
            long startedAt = prefs.getLong(KEY_STARTED_AT_MS, 0L);
            if (attemptId == null || scheme == null || startedAt <= 0L) {
                return null;
            }
            return new SavedAttempt(attemptId, scheme, prefs.getString(KEY_SERVER_ORIGIN, null), startedAt);
        }

        @Override
        public void clearPendingAttempt() {
            prefs.edit()
                    .remove(KEY_ATTEMPT_ID)
                    .remove(KEY_CALLBACK_SCHEME)
                    .remove(KEY_SERVER_ORIGIN)
                    .remove(KEY_STARTED_AT_MS)
                    .commit();
        }

        @Override
        public void saveColdCallback(
                String url,
                String host,
                String callbackScheme,
                @Nullable String serverOrigin,
                @Nullable String attemptId,
                long receivedAtMs) {
            prefs.edit()
                    .putString(KEY_COLD_URL, url)
                    .putString(KEY_COLD_HOST, host)
                    .putString(KEY_COLD_SCHEME, callbackScheme)
                    .putString(KEY_COLD_ORIGIN, serverOrigin)
                    .putString(KEY_COLD_ATTEMPT_ID, attemptId)
                    .putLong(KEY_COLD_RECEIVED_AT_MS, receivedAtMs)
                    .commit();
        }

        @Nullable
        @Override
        public ColdCallbackResult loadColdCallback() {
            String url = prefs.getString(KEY_COLD_URL, null);
            String host = prefs.getString(KEY_COLD_HOST, null);
            String scheme = prefs.getString(KEY_COLD_SCHEME, null);
            long receivedAt = prefs.getLong(KEY_COLD_RECEIVED_AT_MS, 0L);
            if (url == null || host == null || scheme == null || receivedAt <= 0L) {
                return null;
            }
            return new ColdCallbackResult(
                    url,
                    host,
                    scheme,
                    prefs.getString(KEY_COLD_ORIGIN, null),
                    prefs.getString(KEY_COLD_ATTEMPT_ID, null),
                    receivedAt);
        }

        @Override
        public void clearColdCallback() {
            prefs.edit()
                    .remove(KEY_COLD_URL)
                    .remove(KEY_COLD_HOST)
                    .remove(KEY_COLD_SCHEME)
                    .remove(KEY_COLD_ORIGIN)
                    .remove(KEY_COLD_ATTEMPT_ID)
                    .remove(KEY_COLD_RECEIVED_AT_MS)
                    .commit();
        }
    }

    enum HandleOutcome {
        IGNORED,
        RESOLVED_WARM,
        RETAINED_COLD
    }

    static final class AuthSessionState {
        private final Object lock = new Object();
        private AttemptStore store;
        @Nullable
        private CallHandle pendingCall;
        @Nullable
        private Object pendingOwner;
        @Nullable
        private String callbackScheme;
        private boolean callbackReceived;
        private int callGeneration;
        @Nullable
        private ColdCallbackResult inMemoryColdCallback;

        AuthSessionState(AttemptStore store) {
            this.store = store;
        }

        void attachStore(AttemptStore nextStore) {
            synchronized (lock) {
                this.store = nextStore;
            }
        }

        static boolean isAuthCallbackHost(@Nullable String host) {
            return "auth".equals(host) || "password-setup".equals(host);
        }

        @Nullable
        static String extractOrigin(@Nullable String rawUrl) {
            if (rawUrl == null || rawUrl.trim().isEmpty()) {
                return null;
            }
            try {
                URI uri = new URI(rawUrl.trim());
                String scheme = uri.getScheme();
                String host = uri.getHost();
                if (scheme == null || host == null || host.isEmpty()) {
                    return null;
                }
                String lowerScheme = scheme.toLowerCase(Locale.ROOT);
                String lowerHost = host.toLowerCase(Locale.ROOT);
                int port = uri.getPort();
                boolean omitPort = port < 0
                        || ("http".equals(lowerScheme) && port == 80)
                        || ("https".equals(lowerScheme) && port == 443);
                return omitPort
                        ? lowerScheme + "://" + lowerHost
                        : lowerScheme + "://" + lowerHost + ":" + port;
            } catch (URISyntaxException e) {
                return null;
            }
        }

        static final class ResumeToken {
            @Nullable
            final CallHandle call;
            final int generation;

            ResumeToken(@Nullable CallHandle call, int generation) {
                this.call = call;
                this.generation = generation;
            }
        }

        int beginStart(
                Object owner,
                CallHandle call,
                String url,
                String nextScheme,
                @Nullable String explicitAttemptId,
                long nowMs) {
            CallHandle superseded = null;
            int nextGen;
            synchronized (lock) {
                if (pendingCall != null) {
                    superseded = pendingCall;
                }
                inMemoryColdCallback = null;
                store.clearColdCallback();
                callGeneration += 1;
                nextGen = callGeneration;
                pendingCall = call;
                pendingOwner = owner;
                callbackScheme = nextScheme;
                callbackReceived = false;
                String attemptId = (explicitAttemptId != null && !explicitAttemptId.trim().isEmpty())
                        ? explicitAttemptId.trim()
                        : UUID.randomUUID().toString();
                store.savePendingAttempt(attemptId, nextScheme, extractOrigin(url), nowMs);
            }
            if (superseded != null) {
                superseded.rejectError("Superseded by new authentication request", ERROR_USER_CANCELLED);
            }
            return nextGen;
        }

        void detachOwner(Object owner) {
            synchronized (lock) {
                if (pendingCall != null && pendingOwner == owner) {
                    pendingCall = null;
                    pendingOwner = null;
                    callbackScheme = null;
                    callbackReceived = false;
                    callGeneration += 1;
                }
            }
        }

        void onOwnerLoaded(Object newOwner) {
            synchronized (lock) {
                if (pendingCall != null && pendingOwner != newOwner) {
                    pendingCall = null;
                    pendingOwner = null;
                    callbackScheme = null;
                    callbackReceived = false;
                    callGeneration += 1;
                }
            }
        }

        void onBrowserLaunchFailed(CallHandle call) {
            boolean shouldReject = false;
            synchronized (lock) {
                if (pendingCall == call) {
                    pendingCall = null;
                    pendingOwner = null;
                    callbackScheme = null;
                    callbackReceived = false;
                    callGeneration += 1;
                    store.clearPendingAttempt();
                    shouldReject = true;
                }
            }
            if (shouldReject) {
                call.rejectError("No browser available for authentication", ERROR_NO_BROWSER_AVAILABLE);
            }
        }

        HandleOutcome handleIncomingUri(
                @Nullable String uriString,
                @Nullable String scheme,
                @Nullable String host,
                long nowMs) {
            if (uriString == null || scheme == null || scheme.trim().isEmpty()) {
                return HandleOutcome.IGNORED;
            }
            CallHandle callToResolve = null;
            synchronized (lock) {
                if (pendingCall != null) {
                    if (scheme.equals(callbackScheme)) {
                        callToResolve = pendingCall;
                        callbackReceived = true;
                        pendingCall = null;
                        pendingOwner = null;
                        callbackScheme = null;
                        callGeneration += 1;
                        inMemoryColdCallback = null;
                        store.clearPendingAttempt();
                        store.clearColdCallback();
                    } else {
                        return HandleOutcome.IGNORED;
                    }
                } else {
                    if (!isAuthCallbackHost(host)) {
                        return HandleOutcome.IGNORED;
                    }
                    SavedAttempt saved = store.loadPendingAttempt();
                    if (saved == null) {
                        return HandleOutcome.IGNORED;
                    }
                    long elapsed = nowMs - saved.startedAtMs;
                    if (!scheme.equals(saved.callbackScheme) || elapsed < 0L || elapsed > ATTEMPT_TTL_MS) {
                        store.clearPendingAttempt();
                        return HandleOutcome.IGNORED;
                    }
                    ColdCallbackResult retained = new ColdCallbackResult(
                            uriString,
                            host,
                            saved.callbackScheme,
                            saved.serverOrigin,
                            saved.attemptId,
                            nowMs);
                    inMemoryColdCallback = retained;
                    store.saveColdCallback(
                            retained.url,
                            retained.host,
                            retained.callbackScheme,
                            retained.serverOrigin,
                            retained.attemptId,
                            retained.receivedAtMs);
                    store.clearPendingAttempt();
                    return HandleOutcome.RETAINED_COLD;
                }
            }
            if (callToResolve != null) {
                callToResolve.resolveUrl(uriString);
                return HandleOutcome.RESOLVED_WARM;
            }
            return HandleOutcome.IGNORED;
        }

        @Nullable
        ColdCallbackResult consumeColdCallback(@Nullable String expectedHost, long nowMs) {
            synchronized (lock) {
                ColdCallbackResult cb = inMemoryColdCallback != null
                        ? inMemoryColdCallback
                        : store.loadColdCallback();
                if (cb == null) {
                    return null;
                }
                if (expectedHost != null && !expectedHost.isEmpty() && !expectedHost.equals(cb.host)) {
                    return null;
                }
                inMemoryColdCallback = null;
                store.clearColdCallback();
                long age = nowMs - cb.receivedAtMs;
                if (age < 0L || age > ATTEMPT_TTL_MS) {
                    return null;
                }
                return cb;
            }
        }

        @Nullable
        ResumeToken captureResumeToken() {
            synchronized (lock) {
                if (pendingCall == null || callbackReceived) {
                    return null;
                }
                return new ResumeToken(pendingCall, callGeneration);
            }
        }

        void rejectIfResumeTokenMatches(ResumeToken token, String message, String code) {
            CallHandle toReject = null;
            synchronized (lock) {
                if (pendingCall == token.call && callGeneration == token.generation && !callbackReceived) {
                    toReject = pendingCall;
                    pendingCall = null;
                    pendingOwner = null;
                    callbackScheme = null;
                    callbackReceived = false;
                    callGeneration += 1;
                    store.clearPendingAttempt();
                }
            }
            if (toReject != null) {
                toReject.rejectError(message, code);
            }
        }
    }

    private static final Object STATIC_LOCK = new Object();
    @Nullable
    private static AuthSessionState sharedState;

    private static AuthSessionState getSharedState(Context context) {
        synchronized (STATIC_LOCK) {
            if (sharedState == null) {
                sharedState = new AuthSessionState(new SharedPreferencesAttemptStore(context));
            } else {
                sharedState.attachStore(new SharedPreferencesAttemptStore(context));
            }
            return sharedState;
        }
    }

    private static CallHandle wrapCall(PluginCall call) {
        return new CallHandle() {
            @Override
            public void resolveUrl(String url) {
                JSObject ret = new JSObject();
                ret.put("url", url);
                call.resolve(ret);
            }

            @Override
            public void rejectError(String message, String code) {
                call.reject(message, code);
            }
        };
    }

    /**
     * Forwards deep-link auth callbacks from MainActivity.onCreate / onNewIntent.
     * Returns true when an auth callback URI was consumed or retained cleanly.
     */
    public static boolean handleAuthCallbackIntent(
            @Nullable Context context,
            @Nullable Bridge bridge,
            @Nullable Intent intent) {
        if (context == null || intent == null) {
            return false;
        }
        Uri uri = intent.getData();
        if (uri == null || !"imcodes".equals(uri.getScheme())) {
            return false;
        }
        AuthSessionState state = getSharedState(context);
        HandleOutcome outcome = state.handleIncomingUri(
                uri.toString(),
                uri.getScheme(),
                uri.getHost(),
                System.currentTimeMillis());
        return outcome != HandleOutcome.IGNORED;
    }

    @Override
    public void load() {
        super.load();
        Context context = getContext();
        if (context != null) {
            getSharedState(context).onOwnerLoaded(this);
        }
    }

    @Override
    protected void handleOnDestroy() {
        Context context = getContext();
        if (context != null) {
            getSharedState(context).detachOwner(this);
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void start(PluginCall call) {
        String url = call.getString("url");
        String nextScheme = call.getString("callbackScheme");

        if (url == null || nextScheme == null) {
            call.reject("Missing url or callbackScheme", ERROR_MISSING_PARAMETERS);
            return;
        }

        Context context = getContext();
        if (context == null) {
            call.reject("No browser available for authentication", ERROR_NO_BROWSER_AVAILABLE);
            return;
        }

        String attemptId = call.getString("attemptId");
        AuthSessionState state = getSharedState(context);
        CallHandle handle = wrapCall(call);
        state.beginStart(this, handle, url, nextScheme, attemptId, System.currentTimeMillis());

        Uri uri = Uri.parse(url);
        if (launchCustomTab(uri) || launchBrowserIntent(uri)) {
            call.setKeepAlive(true);
            return;
        }

        state.onBrowserLaunchFailed(handle);
    }

    @PluginMethod
    public void consumePendingCallback(PluginCall call) {
        Context context = getContext();
        JSObject ret = new JSObject();
        if (context == null) {
            ret.put("callback", JSObject.NULL);
            call.resolve(ret);
            return;
        }
        String hostFilter = call.getString("host");
        ColdCallbackResult cb = getSharedState(context).consumeColdCallback(hostFilter, System.currentTimeMillis());
        if (cb == null) {
            ret.put("callback", JSObject.NULL);
            call.resolve(ret);
            return;
        }
        JSObject payload = new JSObject();
        payload.put("url", cb.url);
        payload.put("callbackScheme", cb.callbackScheme);
        if (cb.serverOrigin != null) {
            payload.put("serverOrigin", cb.serverOrigin);
        }
        if (cb.attemptId != null) {
            payload.put("attemptId", cb.attemptId);
        }
        ret.put("callback", payload);
        call.resolve(ret);
    }

    private boolean launchCustomTab(Uri uri) {
        if (getActivity() == null) {
            return false;
        }
        try {
            CustomTabsIntent customTabsIntent = new CustomTabsIntent.Builder().build();
            customTabsIntent.launchUrl(getActivity(), uri);
            return true;
        } catch (ActivityNotFoundException exception) {
            return false;
        }
    }

    private boolean launchBrowserIntent(Uri uri) {
        if (getActivity() == null) {
            return false;
        }
        Intent viewIntent = new Intent(Intent.ACTION_VIEW, uri);
        viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (getActivity().getPackageManager().resolveActivity(viewIntent, PackageManager.MATCH_DEFAULT_ONLY) == null) {
            return false;
        }
        try {
            getActivity().startActivity(viewIntent);
            return true;
        } catch (ActivityNotFoundException exception) {
            return false;
        }
    }

    /**
     * Called by MainActivity when a deep link with the callback scheme is received.
     */
    public void handleCallback(Uri uri) {
        Context context = getContext();
        if (context == null || uri == null) {
            return;
        }
        getSharedState(context).handleIncomingUri(
                uri.toString(),
                uri.getScheme(),
                uri.getHost(),
                System.currentTimeMillis());
    }

    /**
     * Called when user returns to app without completing auth (e.g. back button).
     */
    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        Context context = getContext();
        if (context == null) {
            return;
        }
        AuthSessionState state = getSharedState(context);
        final AuthSessionState.ResumeToken token = state.captureResumeToken();
        if (token != null) {
            if (getBridge() == null || getBridge().getWebView() == null) {
                return;
            }
            getBridge().getWebView().postDelayed(() -> {
                state.rejectIfResumeTokenMatches(token, "Authentication cancelled", ERROR_USER_CANCELLED);
            }, CALLBACK_TIMEOUT_MS);
        }
    }
}
