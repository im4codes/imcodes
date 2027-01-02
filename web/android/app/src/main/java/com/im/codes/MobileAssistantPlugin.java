package com.im.codes;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Pure Android SDK / Capacitor plugin implementing the platform-neutral Personal
 * Assistant contract (`location`, `backgroundLocation`, `alarm`, `calendar`, `reminders`, `sms`).
 * All capabilities default strictly to {@code false}; permissions are requested
 * strictly on demand when the user toggles a capability ON.
 */
@CapacitorPlugin(
        name = "MobileAssistant",
        permissions = {
                @Permission(
                        alias = "location",
                        strings = {
                                Manifest.permission.ACCESS_COARSE_LOCATION,
                                Manifest.permission.ACCESS_FINE_LOCATION
                        }
                ),
                @Permission(
                        alias = "backgroundLocation",
                        strings = {
                                Manifest.permission.ACCESS_BACKGROUND_LOCATION
                        }
                ),
                @Permission(
                        alias = "calendar",
                        strings = {
                                Manifest.permission.READ_CALENDAR,
                                Manifest.permission.WRITE_CALENDAR
                        }
                ),
                @Permission(
                        alias = "notifications",
                        strings = {
                                Manifest.permission.POST_NOTIFICATIONS
                        }
                ),
                @Permission(
                        alias = "sms",
                        strings = {
                                Manifest.permission.READ_SMS,
                                Manifest.permission.RECEIVE_SMS
                        }
                )
        }
)
public class MobileAssistantPlugin extends Plugin {
    private static final class ScopedCallBinding {
        @Nullable final String scope;
        final long gen;

        ScopedCallBinding(@Nullable String scope, long gen) {
            this.scope = scope;
            this.gen = gen;
        }
    }

    private final ConcurrentHashMap<String, ScopedCallBinding> pendingPermissionBindings =
            new ConcurrentHashMap<>();

    private static final ExecutorService EXEC = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-plugin");
        t.setDaemon(true);
        return t;
    });

    @PluginMethod
    public void getPersonalAssistantStatus(PluginCall call) {
        call.resolve(buildStatusObject(getContext()));
    }

    @PluginMethod
    public void setPersonalAssistantDeviceName(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        String saved = store.setCustomDeviceName(call.getString("deviceName", ""));
        String defaultName = resolveDefaultDeviceName(Build.MANUFACTURER, Build.MODEL);
        String effectiveName = saved != null ? saved : defaultName;
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("deviceName", effectiveName);
        ret.put("defaultDeviceName", defaultName);
        ret.put("customDeviceName", saved != null ? saved : JSONObject.NULL);
        call.resolve(ret);
    }

    @PluginMethod
    public void syncPersonalAssistantDevice(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        String serverOrigin = call.getString("serverOrigin");
        String userId = call.getString("userId");
        String apiKey = call.getString("apiKey");
        if (serverOrigin != null && userId != null && apiKey != null) {
            MobileAssistantStore.AuthChange change = store.configureAuthWithResult(serverOrigin, userId, apiKey);
            if (change.changed) {
                MobileAssistantAlarmHelper.handleAccountChanged(ctx, change);
                MobileAssistantActionHelper.cancelActionNotifications(ctx);
            }
        }
        MobileAssistantStore.AuthCredentials activeAuth = store.loadAuth();
        if (activeAuth != null) {
            store.setDeviceRegisteredScoped(true, activeAuth.scopeKey(), store.currentAccountGeneration());
        }
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        if (store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS)
                && MobileAssistantSmsHelper.hasSmsPermission(ctx)) {
            MobileAssistantSmsHelper.syncIncrementalToServerAsync(ctx, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL);
        }
        if (store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS)) {
            MobileAssistantNotificationListenerService.refreshFilterFromServerAsync(ctx);
        }
        if (store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS)) {
            MobileAssistantActionHelper.refreshAllowedBroadcastActionsAsync(ctx);
        }
        BackgroundPushService.notifyBindingChanged(ctx);
        call.resolve(buildStatusObject(ctx));
    }

    @PluginMethod
    public void configureAuth(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        MobileAssistantStore.AuthChange change = store.configureAuthWithResult(
                call.getString("serverOrigin"),
                call.getString("userId"),
                call.getString("apiKey")
        );
        if (change.changed) {
            MobileAssistantAlarmHelper.handleAccountChanged(ctx, change);
            MobileAssistantActionHelper.cancelActionNotifications(ctx);
        }
        if (store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS)) {
            MobileAssistantNotificationListenerService.refreshFilterFromServerAsync(ctx);
        }
        BackgroundPushService.notifyBindingChanged(ctx);
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        JSObject ret = new JSObject();
        ret.put("ok", change.nextScope != null);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearAuth(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        MobileAssistantStore.AuthChange change = store.clearAuthWithResult();
        MobileAssistantAlarmHelper.handleAccountChanged(ctx, change);
        MobileAssistantActionHelper.cancelActionNotifications(ctx);
        BackgroundPushService.notifyBindingChanged(ctx);
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void setPersonalAssistantCapability(PluginCall call) {
        Context ctx = getContext();
        String capability = MobileAssistantStore.normalizeCapability(call.getString("capability"));
        if (capability == null) {
            JSObject err = new JSObject();
            err.put("ok", false);
            err.put("errorCode", MobileAssistantStore.ERROR_INVALID_REQUEST);
            call.resolve(err);
            return;
        }
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        final MobileAssistantStore.AuthCredentials capturedAuth = store.loadAuth();
        final long capturedGen = store.currentAccountGeneration();
        final String capturedScope = capturedAuth != null ? capturedAuth.scopeKey() : store.getActiveScope();

        if (!enabled) {
            boolean ok = store.setCapabilityEnabledScoped(capability, false, capturedScope, capturedGen);
            MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
            call.resolve(buildToggleResponse(ctx, ok, false));
            return;
        }

        // Request required runtime permission on demand ONLY when toggling ON.
        if (MobileAssistantStore.CAP_LOCATION.equals(capability)) {
            if (!MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx)) {
                requestScopedPermission(call, "location", "onPermissionResult", capturedScope, capturedGen);
                return;
            }
        } else if (MobileAssistantStore.CAP_BACKGROUND_LOCATION.equals(capability)) {
            // Android 10+ requires two-step request: foreground location FIRST, then background location.
            if (!MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx)) {
                requestScopedPermission(call, "location", "onBgStepForegroundResult", capturedScope, capturedGen);
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                    && !MobileAssistantLocationHelper.hasBackgroundLocationPermission(ctx)) {
                requestScopedPermission(call, "backgroundLocation", "onPermissionResult", capturedScope, capturedGen);
                return;
            }
        } else if (MobileAssistantStore.CAP_CALENDAR.equals(capability)) {
            if (!MobileAssistantCalendarHelper.hasCalendarReadPermission(ctx)
                    || !MobileAssistantCalendarHelper.hasCalendarWritePermission(ctx)) {
                requestScopedPermission(call, "calendar", "onPermissionResult", capturedScope, capturedGen);
                return;
            }
        } else if (MobileAssistantStore.CAP_ALARM.equals(capability)
                || MobileAssistantStore.CAP_REMINDERS.equals(capability)
                || MobileAssistantStore.CAP_ACTIONS.equals(capability)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                requestScopedPermission(call, "notifications", "onPermissionResult", capturedScope, capturedGen);
                return;
            }
        } else if (MobileAssistantStore.CAP_APP_NOTIFICATIONS.equals(capability)) {
            if (!hasNotificationListenerPermission(ctx)) {
                JSObject denied = buildToggleResponse(ctx, false, false);
                denied.put("needsNotificationListenerSettings", true);
                call.resolve(denied);
                return;
            }
        } else if (MobileAssistantStore.CAP_SMS.equals(capability)) {
            if (!MobileAssistantSmsHelper.hasSmsPermission(ctx)) {
                requestScopedPermission(call, "sms", "onPermissionResult", capturedScope, capturedGen);
                return;
            }
            // Seed the initial inbox watermark on EXEC and enable CAP_SMS atomically before resolving.
            enableSmsOnExecutor(ctx, call, capturedScope, capturedGen);
            return;
        }

        boolean ok = store.setCapabilityEnabledScoped(capability, true, capturedScope, capturedGen);
        if (ok && MobileAssistantStore.CAP_APP_NOTIFICATIONS.equals(capability)) {
            MobileAssistantNotificationListenerService.refreshFilterFromServerAsync(ctx);
        }
        if (ok && MobileAssistantStore.CAP_ACTIONS.equals(capability)) {
            MobileAssistantActionHelper.refreshAllowedBroadcastActionsAsync(ctx);
        }
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        call.resolve(buildToggleResponse(ctx, ok, ok));
    }

    private void requestScopedPermission(
            PluginCall call,
            String alias,
            String callbackName,
            @Nullable String scope,
            long gen) {
        String callbackId = call.getCallbackId();
        if (callbackId != null) {
            pendingPermissionBindings.put(callbackId, new ScopedCallBinding(scope, gen));
        }
        requestPermissionForAlias(alias, call, callbackName);
    }

    @Nullable
    private ScopedCallBinding consumePermissionBinding(PluginCall call) {
        String callbackId = call.getCallbackId();
        return callbackId != null ? pendingPermissionBindings.remove(callbackId) : null;
    }

    private void enableSmsOnExecutor(
            Context ctx,
            PluginCall call,
            @Nullable String expectedScope,
            long expectedGen) {
        EXEC.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(ctx);
            long watermark = MobileAssistantSmsHelper.enableSmsAfterSeeding(ctx, store, expectedScope, expectedGen);
            boolean ok = watermark >= 0L;
            if (ok) {
                MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
            }
            call.resolve(buildToggleResponse(ctx, ok, ok));
        });
    }

    @PermissionCallback
    private void onBgStepForegroundResult(PluginCall call) {
        Context ctx = getContext();
        ScopedCallBinding binding = consumePermissionBinding(call);
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        if (binding == null || !store.isAccountMatching(binding.scope, binding.gen)) {
            call.resolve(buildToggleResponse(ctx, false, false));
            return;
        }
        if (!MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx)) {
            store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_BACKGROUND_LOCATION, false, binding.scope, binding.gen);
            call.resolve(buildToggleResponse(ctx, false, false));
            return;
        }
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_LOCATION, true, binding.scope, binding.gen);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                && !MobileAssistantLocationHelper.hasBackgroundLocationPermission(ctx)) {
            requestScopedPermission(call, "backgroundLocation", "onPermissionResult", binding.scope, binding.gen);
            return;
        }
        boolean ok = store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_BACKGROUND_LOCATION, true, binding.scope, binding.gen);
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        call.resolve(buildToggleResponse(ctx, ok, ok));
    }

    @PermissionCallback
    private void onPermissionResult(PluginCall call) {
        Context ctx = getContext();
        ScopedCallBinding binding = consumePermissionBinding(call);
        String capability = MobileAssistantStore.normalizeCapability(call.getString("capability"));
        if (capability == null || binding == null) {
            call.resolve(buildToggleResponse(ctx, false, false));
            return;
        }
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        if (!store.isAccountMatching(binding.scope, binding.gen)) {
            call.resolve(buildToggleResponse(ctx, false, false));
            return;
        }
        boolean granted = isCapabilityPermissionGranted(ctx, capability);
        // Never force-enable alarm/reminders when notifications are denied — receiver relies on notifications.
        boolean enable = MobileAssistantStore.CAP_ALARM.equals(capability)
                ? hasNotificationPermission(ctx)
                : granted;
        if (MobileAssistantStore.CAP_SMS.equals(capability) && enable) {
            enableSmsOnExecutor(ctx, call, binding.scope, binding.gen);
            return;
        }
        boolean applied = store.setCapabilityEnabledScoped(capability, enable, binding.scope, binding.gen);
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        call.resolve(buildToggleResponse(ctx, applied && enable, applied && enable));
    }

    @PluginMethod
    public void executePersonalAssistantCommand(PluginCall call) {
        Context ctx = getContext();
        String commandId = call.getString("commandId");
        String command = call.getString("command");
        JSObject payloadObj = call.getObject("payload", new JSObject());
        Long expiresAtObj = call.getLong("expiresAt");
        final long expiresAtMs = expiresAtObj != null ? expiresAtObj : 0L;
        final String expectedUserId = call.getString("userId");
        final String expectedOriginRaw = call.getString("serverOrigin");
        if (command == null || command.trim().isEmpty()) {
            call.resolve(toJSObject(MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_REQUEST,
                    "Missing command."
            )));
            return;
        }
        final JSONObject payloadJson = payloadObj != null ? toJSONObject(payloadObj) : new JSONObject();
        final String cleanCommandId = commandId != null ? commandId.trim() : "";

        // Capture account identity & generation BEFORE entering the single-threaded queue.
        MobileAssistantStore enqueueStore = new MobileAssistantStore(ctx);
        final long capturedGen = enqueueStore.currentAccountGeneration();
        final MobileAssistantStore.AuthCredentials enqueueAuth = enqueueStore.loadAuth();
        final String capturedScope = enqueueAuth != null ? enqueueAuth.scopeKey() : enqueueStore.getActiveScope();

        EXEC.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(ctx);
            long nowMs = System.currentTimeMillis();

            // Re-verify account generation, identity, and expiry after waiting in EXEC queue.
            if (capturedGen != store.currentAccountGeneration()) {
                call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                        MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                        "Account changed before command executed."
                )));
                return;
            }
            MobileAssistantStore.AuthCredentials liveAuth = store.loadAuth();
            if (capturedScope == null || liveAuth == null || !capturedScope.equals(liveAuth.scopeKey())) {
                call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                        MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                        "No matching active account for command."
                )));
                return;
            }
            if (expectedUserId != null && !expectedUserId.trim().isEmpty()
                    && !liveAuth.userId.equals(expectedUserId.trim())) {
                call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                        MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                        "User mismatch before command executed."
                )));
                return;
            }
            if (expectedOriginRaw != null && !expectedOriginRaw.trim().isEmpty()) {
                String expectedOrigin = MobileAssistantStore.normalizeOrigin(expectedOriginRaw);
                if (expectedOrigin == null || !expectedOrigin.equals(liveAuth.serverUrl)) {
                    call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                            MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                            "Server origin mismatch before command executed."
                    )));
                    return;
                }
            }
            if (expiresAtMs > 0L && nowMs >= expiresAtMs) {
                call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                        MobileAssistantStore.ERROR_COMMAND_EXPIRED,
                        "Command expired before execution."
                )));
                return;
            }

            if (!cleanCommandId.isEmpty() && MobileAssistantStore.isValidId(cleanCommandId)) {
                MobileAssistantStore.ClaimStatus status = store.tryClaimCommandDetailed(cleanCommandId, capturedScope, nowMs);
                if (status == MobileAssistantStore.ClaimStatus.COMPLETED) {
                    JSONObject cached = store.getCompletedCommandResult(cleanCommandId, capturedScope, nowMs);
                    if (cached != null) {
                        call.resolve(markDuplicateSkipReport(toJSObject(cached)));
                        return;
                    }
                    call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                            MobileAssistantStore.ERROR_COMMAND_IN_FLIGHT,
                            "Command already completed."
                    )));
                    return;
                }
                if (status == MobileAssistantStore.ClaimStatus.IN_FLIGHT) {
                    long waitMs = expiresAtMs > 0L
                            ? Math.max(0L, Math.min(10_000L, expiresAtMs - System.currentTimeMillis()))
                            : 5_000L;
                    JSONObject waited = store.awaitCommandResult(cleanCommandId, capturedScope, waitMs, capturedGen);
                    if (waited != null) {
                        call.resolve(markDuplicateSkipReport(toJSObject(waited)));
                        return;
                    }
                    call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                            MobileAssistantStore.ERROR_COMMAND_IN_FLIGHT,
                            "Command already executing on another wake channel."
                    )));
                    return;
                }
            }

            JSONObject result;
            boolean finished = false;
            try {
                result = MobileAssistantBackgroundRunner.dispatchNativeCommand(
                        ctx,
                        store,
                        command.trim(),
                        payloadJson,
                        capturedScope,
                        capturedGen
                );
                result = MobileAssistantBackgroundRunner.enforceResultSizeCap(result);
                if (capturedGen != store.currentAccountGeneration()) {
                    call.resolve(toJSObject(MobileAssistantStore.skipReportErrorResult(
                            MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                            "Account changed during command execution."
                    )));
                    return;
                }
                if (!cleanCommandId.isEmpty() && MobileAssistantStore.isValidId(cleanCommandId)) {
                    store.markCommandCompleted(cleanCommandId, capturedScope, result, System.currentTimeMillis());
                    finished = true;
                }
            } catch (Throwable t) {
                result = MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
            } finally {
                if (!finished && !cleanCommandId.isEmpty() && MobileAssistantStore.isValidId(cleanCommandId)) {
                    store.releaseCommandClaim(cleanCommandId, capturedScope);
                }
            }
            call.resolve(toJSObject(result));
        });
    }

    private static JSObject markDuplicateSkipReport(JSObject obj) {
        obj.put("duplicate", true);
        obj.put("skipReport", true);
        return obj;
    }

    @PluginMethod
    public void openSystemSettings(PluginCall call) {
        Context ctx = getContext();
        String section = call.getString("section", "");
        try {
            Intent intent;
            if ("alarm".equals(section) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                intent.setData(Uri.parse("package:" + ctx.getPackageName()));
            } else if ("notification_listener".equals(section)) {
                intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
            } else {
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                intent.setData(Uri.parse("package:" + ctx.getPackageName()));
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Throwable t) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("errorMessage", t.getMessage());
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void setPersonalAssistantSmsOptions(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        long capturedGen = store.currentAccountGeneration();
        String capturedScope = auth != null ? auth.scopeKey() : store.getActiveScope();
        JSONObject patch = call.getData() != null ? toJSONObject(call.getData()) : new JSONObject();
        MobileAssistantSmsHelper.SmsFilterConfig next = store.updateSmsFilterFromPatch(patch, capturedScope, capturedGen);
        if (next == null) {
            JSObject err = buildStatusObject(ctx);
            err.put("ok", false);
            err.put("errorCode", MobileAssistantStore.ERROR_ACCOUNT_MISMATCH);
            call.resolve(err);
            return;
        }
        JSObject ret = buildStatusObject(ctx);
        ret.put("ok", true);
        ret.put("smsBlockOtp", next.blockOtp);
        ret.put("smsFilter", toJSObject(next.toJson()));
        call.resolve(ret);
    }

    @PluginMethod
    public void syncPersonalAssistantSmsNow(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore enqueueStore = new MobileAssistantStore(ctx);
        final MobileAssistantStore.AuthCredentials auth = enqueueStore.loadAuth();
        final long capturedGen = enqueueStore.currentAccountGeneration();
        final String capturedScope = auth != null ? auth.scopeKey() : enqueueStore.getActiveScope();
        EXEC.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(ctx);
            MobileAssistantSmsHelper.SmsSyncResult res =
                    MobileAssistantSmsHelper.syncIncrementalToServer(
                            ctx,
                            store,
                            MobileAssistantSmsHelper.SOURCE_ANDROID_PULL,
                            capturedScope,
                            capturedGen
                    );
            call.resolve(toJSObject(res.toJson()));
        });
    }

    @PluginMethod
    public void openNotificationListenerSettings(PluginCall call) {
        Context ctx = getContext();
        try {
            Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Throwable t) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("errorMessage", t.getMessage());
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void setPersonalAssistantActionOptions(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        long capturedGen = store.currentAccountGeneration();
        String capturedScope = auth != null ? auth.scopeKey() : store.getActiveScope();
        JSONObject data = call.getData() != null ? toJSONObject(call.getData()) : new JSONObject();
        List<String> actions = new ArrayList<>();
        if (data.has("allowedBroadcastActions") && !data.isNull("allowedBroadcastActions")) {
            JSONArray arr = data.optJSONArray("allowedBroadcastActions");
            if (arr != null) {
                for (int i = 0; i < arr.length() && actions.size() < MobileAssistantStore.MAX_BROADCAST_ACTIONS * 2; i++) {
                    Object item = arr.opt(i);
                    if (item instanceof String) {
                        actions.add((String) item);
                    }
                }
            }
        }
        boolean ok = store.setAllowedBroadcastActionsScoped(actions, capturedScope, capturedGen);
        if (!ok) {
            JSObject err = buildStatusObject(ctx);
            err.put("ok", false);
            err.put("errorCode", MobileAssistantStore.ERROR_ACCOUNT_MISMATCH);
            call.resolve(err);
            return;
        }
        JSObject ret = buildStatusObject(ctx);
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void runPermissionSelfCheck(PluginCall call) {
        Context ctx = getContext();
        JSObject out = buildStatusObject(ctx);
        out.put("ok", true);
        call.resolve(out);
    }

    private boolean hasNotificationPermission(Context ctx) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasNotificationListenerPermission(Context ctx) {
        try {
            String flat = Settings.Secure.getString(
                    ctx.getContentResolver(),
                    "enabled_notification_listeners"
            );
            return isNotificationListenerEnabledForPackage(
                    flat,
                    ctx.getPackageName(),
                    MobileAssistantNotificationListenerService.class.getName()
            );
        } catch (Throwable ignored) {
            return false;
        }
    }

    static boolean isNotificationListenerEnabledForPackage(
            @Nullable String flatListeners,
            @Nullable String packageName,
            @Nullable String serviceClassName) {
        if (flatListeners == null || flatListeners.trim().isEmpty()
                || packageName == null || packageName.trim().isEmpty()
                || serviceClassName == null || serviceClassName.trim().isEmpty()) {
            return false;
        }
        String targetPkg = packageName.trim();
        String targetClass = serviceClassName.trim();
        String shortClass = targetClass.startsWith(targetPkg + ".")
                ? targetClass.substring(targetPkg.length())
                : null;
        String[] entries = flatListeners.split(":");
        for (String rawEntry : entries) {
            if (rawEntry == null) continue;
            String entry = rawEntry.trim();
            if (entry.isEmpty()) continue;
            int slash = entry.indexOf('/');
            if (slash <= 0 || slash >= entry.length() - 1) continue;
            String entryPkg = entry.substring(0, slash).trim();
            String entryClass = entry.substring(slash + 1).trim();
            if (!targetPkg.equals(entryPkg)) continue;
            if (targetClass.equals(entryClass) || (shortClass != null && shortClass.equals(entryClass))) {
                return true;
            }
        }
        return false;
    }

    private boolean isCapabilityPermissionGranted(Context ctx, String capability) {
        switch (capability) {
            case MobileAssistantStore.CAP_LOCATION:
                return MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx);
            case MobileAssistantStore.CAP_BACKGROUND_LOCATION:
                return MobileAssistantLocationHelper.hasBackgroundLocationPermission(ctx);
            case MobileAssistantStore.CAP_CALENDAR:
                return MobileAssistantCalendarHelper.hasCalendarReadPermission(ctx)
                        && MobileAssistantCalendarHelper.hasCalendarWritePermission(ctx);
            case MobileAssistantStore.CAP_ALARM:
                return hasNotificationPermission(ctx) && MobileAssistantAlarmHelper.canScheduleExactAlarms(ctx);
            case MobileAssistantStore.CAP_REMINDERS:
            case MobileAssistantStore.CAP_ACTIONS:
                return hasNotificationPermission(ctx);
            case MobileAssistantStore.CAP_SMS:
                return MobileAssistantSmsHelper.hasSmsPermission(ctx);
            case MobileAssistantStore.CAP_APP_NOTIFICATIONS:
                return hasNotificationListenerPermission(ctx);
            default:
                return false;
        }
    }

    private JSObject buildToggleResponse(Context ctx, boolean ok, boolean enabled) {
        JSObject ret = buildStatusObject(ctx);
        ret.put("ok", ok);
        ret.put("enabled", enabled);
        return ret;
    }

    private JSObject buildStatusObject(Context ctx) {
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        String activeScope = auth != null ? auth.scopeKey() : store.getActiveScope();
        JSONObject storedCaps = store.getStoredCapabilities();

        boolean fgLocGranted = MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx);
        boolean bgLocGranted = MobileAssistantLocationHelper.hasBackgroundLocationPermission(ctx);
        boolean exactAlarmAllowed = MobileAssistantAlarmHelper.canScheduleExactAlarms(ctx);
        boolean calRead = MobileAssistantCalendarHelper.hasCalendarReadPermission(ctx);
        boolean calWrite = MobileAssistantCalendarHelper.hasCalendarWritePermission(ctx);
        boolean notifGranted = hasNotificationPermission(ctx);
        boolean smsRead = MobileAssistantSmsHelper.hasSmsReadPermission(ctx);
        boolean smsGranted = MobileAssistantSmsHelper.hasSmsPermission(ctx);
        boolean notifListenerGranted = hasNotificationListenerPermission(ctx);

        JSObject effectiveCaps = new JSObject();
        boolean locEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_LOCATION, false);
        boolean bgLocEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_BACKGROUND_LOCATION, false);
        boolean alarmEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_ALARM, false);
        boolean calEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_CALENDAR, false);
        boolean remEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_REMINDERS, false);
        boolean smsEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_SMS, false);
        boolean appNotifEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_APP_NOTIFICATIONS, false);
        boolean actionsEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_ACTIONS, false);

        effectiveCaps.put(MobileAssistantStore.CAP_LOCATION, locEnabled && fgLocGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_BACKGROUND_LOCATION, locEnabled && bgLocEnabled && bgLocGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_ALARM, alarmEnabled && notifGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_CALENDAR, calEnabled && calRead && calWrite);
        effectiveCaps.put(MobileAssistantStore.CAP_REMINDERS, remEnabled && notifGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_SMS, smsEnabled && smsGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_APP_NOTIFICATIONS, appNotifEnabled && notifListenerGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_ACTIONS, actionsEnabled && notifGranted);

        String alarmPermState = !notifGranted ? "denied" : (exactAlarmAllowed ? "granted" : "inexact");
        JSObject alarmPermEntry = permissionEntry(alarmEnabled, alarmPermState);
        alarmPermEntry.put("exactAlarmAllowed", exactAlarmAllowed);
        alarmPermEntry.put("notificationsAllowed", notifGranted);

        JSObject permissions = new JSObject();
        permissions.put(MobileAssistantStore.CAP_LOCATION, permissionEntry(locEnabled, fgLocGranted ? "granted" : "denied"));
        permissions.put(MobileAssistantStore.CAP_BACKGROUND_LOCATION, permissionEntry(locEnabled && bgLocEnabled, bgLocGranted ? "granted" : "denied"));
        permissions.put(MobileAssistantStore.CAP_ALARM, alarmPermEntry);
        permissions.put(MobileAssistantStore.CAP_CALENDAR, permissionEntry(calEnabled, (calRead && calWrite) ? "granted" : (calRead ? "read_only" : "denied")));
        permissions.put(MobileAssistantStore.CAP_REMINDERS, permissionEntry(remEnabled, notifGranted ? "granted" : "denied"));
        permissions.put(MobileAssistantStore.CAP_SMS, permissionEntry(smsEnabled, smsGranted ? "granted" : (smsRead ? "read_only" : "denied")));
        permissions.put(MobileAssistantStore.CAP_APP_NOTIFICATIONS, permissionEntry(appNotifEnabled, notifListenerGranted ? "granted" : "denied"));
        permissions.put(MobileAssistantStore.CAP_ACTIONS, permissionEntry(actionsEnabled, notifGranted ? "granted" : "denied"));

        String defaultName = resolveDefaultDeviceName(Build.MANUFACTURER, Build.MODEL);
        String customName = store.getCustomDeviceName();
        String effectiveName = customName != null ? customName : defaultName;

        JSObject status = new JSObject();
        status.put("supported", true);
        status.put("deviceId", store.getDeviceId());
        status.put("platform", "android");
        status.put("deviceName", effectiveName);
        status.put("defaultDeviceName", defaultName);
        status.put("customDeviceName", customName != null ? customName : JSONObject.NULL);
        status.put("osVersion", "Android " + Build.VERSION.RELEASE);
        status.put("capabilities", effectiveCaps);
        status.put("permissions", permissions);
        status.put("exactAlarmAllowed", exactAlarmAllowed);
        status.put("notificationsAllowed", notifGranted);
        status.put("notificationListenerGranted", notifListenerGranted);
        JSONArray allowedBroadcastArr = new JSONArray();
        for (String act : store.getAllowedBroadcastActions()) {
            allowedBroadcastArr.put(act);
        }
        status.put("allowedBroadcastActions", allowedBroadcastArr);
        MobileAssistantSmsHelper.SmsFilterConfig smsFilter = store.getSmsFilterConfig();
        status.put("smsBlockOtp", smsFilter.blockOtp);
        status.put("smsFilter", toJSObject(smsFilter.toJson()));

        if (locEnabled && fgLocGranted && activeScope != null) {
            JSONObject cachedLoc = store.loadCachedLocation(activeScope);
            if (cachedLoc != null) {
                status.put("cachedLocation", toJSObject(cachedLoc));
            }
        }
        return status;
    }

    static String resolveDefaultDeviceName(String manufacturer, String model) {
        String mfr = manufacturer != null ? manufacturer.trim() : "";
        String mdl = model != null ? model.trim() : "";
        String combined = (mfr + " " + mdl).trim();
        return combined.isEmpty() ? "Android" : combined;
    }

    private static JSObject permissionEntry(boolean enabled, String state) {
        JSObject obj = new JSObject();
        obj.put("enabled", enabled);
        obj.put("permission", state);
        return obj;
    }

    private static JSONObject toJSONObject(JSObject src) {
        try {
            return new JSONObject(src.toString());
        } catch (JSONException ignored) {
            return new JSONObject();
        }
    }

    private static JSObject toJSObject(JSONObject src) {
        try {
            return new JSObject(src.toString());
        } catch (JSONException ignored) {
            return new JSObject();
        }
    }
}
