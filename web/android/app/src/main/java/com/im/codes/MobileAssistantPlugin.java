package com.im.codes;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Iterator;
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
            store.configureAuth(serverOrigin, userId, apiKey);
        }
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        if (store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS)
                && MobileAssistantSmsHelper.hasSmsReadPermission(ctx)) {
            MobileAssistantSmsHelper.syncIncrementalToServerAsync(ctx, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL);
        }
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
        }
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

        if (!enabled) {
            store.setCapabilityEnabled(capability, false);
            MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
            call.resolve(buildToggleResponse(ctx, true, false));
            return;
        }

        // Request required runtime permission on demand ONLY when toggling ON.
        if (MobileAssistantStore.CAP_LOCATION.equals(capability)) {
            if (!MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx)) {
                requestPermissionForAlias("location", call, "onPermissionResult");
                return;
            }
        } else if (MobileAssistantStore.CAP_BACKGROUND_LOCATION.equals(capability)) {
            // Android 10+ requires two-step request: foreground location FIRST, then background location.
            if (!MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx)) {
                requestPermissionForAlias("location", call, "onBgStepForegroundResult");
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                    && !MobileAssistantLocationHelper.hasBackgroundLocationPermission(ctx)) {
                requestPermissionForAlias("backgroundLocation", call, "onPermissionResult");
                return;
            }
        } else if (MobileAssistantStore.CAP_CALENDAR.equals(capability)) {
            if (!MobileAssistantCalendarHelper.hasCalendarReadPermission(ctx)
                    || !MobileAssistantCalendarHelper.hasCalendarWritePermission(ctx)) {
                requestPermissionForAlias("calendar", call, "onPermissionResult");
                return;
            }
        } else if (MobileAssistantStore.CAP_ALARM.equals(capability)
                || MobileAssistantStore.CAP_REMINDERS.equals(capability)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                requestPermissionForAlias("notifications", call, "onPermissionResult");
                return;
            }
        } else if (MobileAssistantStore.CAP_SMS.equals(capability)) {
            if (!MobileAssistantSmsHelper.hasSmsPermission(ctx)) {
                requestPermissionForAlias("sms", call, "onPermissionResult");
                return;
            }
        }

        store.setCapabilityEnabled(capability, true);
        if (MobileAssistantStore.CAP_SMS.equals(capability)) {
            MobileAssistantSmsHelper.seedInitialWatermarkIfUnsetAsync(ctx);
        }
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        call.resolve(buildToggleResponse(ctx, true, true));
    }

    @PermissionCallback
    private void onBgStepForegroundResult(PluginCall call) {
        Context ctx = getContext();
        if (!MobileAssistantLocationHelper.hasForegroundLocationPermission(ctx)) {
            MobileAssistantStore store = new MobileAssistantStore(ctx);
            store.setCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION, false);
            call.resolve(buildToggleResponse(ctx, false, false));
            return;
        }
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        store.setCapabilityEnabled(MobileAssistantStore.CAP_LOCATION, true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                && !MobileAssistantLocationHelper.hasBackgroundLocationPermission(ctx)) {
            requestPermissionForAlias("backgroundLocation", call, "onPermissionResult");
            return;
        }
        store.setCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION, true);
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        call.resolve(buildToggleResponse(ctx, true, true));
    }

    @PermissionCallback
    private void onPermissionResult(PluginCall call) {
        Context ctx = getContext();
        String capability = MobileAssistantStore.normalizeCapability(call.getString("capability"));
        if (capability == null) {
            call.resolve(buildToggleResponse(ctx, false, false));
            return;
        }
        boolean granted = isCapabilityPermissionGranted(ctx, capability);
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        // Never force-enable alarm/reminders when notifications are denied — receiver relies on notifications.
        boolean enable;
        if (MobileAssistantStore.CAP_ALARM.equals(capability)) {
            enable = hasNotificationPermission(ctx);
        } else {
            enable = granted;
        }
        store.setCapabilityEnabled(capability, enable);
        if (MobileAssistantStore.CAP_SMS.equals(capability) && enable) {
            MobileAssistantSmsHelper.seedInitialWatermarkIfUnsetAsync(ctx);
        }
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        call.resolve(buildToggleResponse(ctx, enable, enable));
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
        JSONObject patch = call.getData() != null ? toJSONObject(call.getData()) : new JSONObject();
        MobileAssistantSmsHelper.SmsFilterConfig next = store.getSmsFilterConfig().mergeFromJson(patch);
        store.setSmsFilter(next);
        JSObject ret = buildStatusObject(ctx);
        ret.put("ok", true);
        ret.put("smsBlockOtp", next.blockOtp);
        ret.put("smsFilter", toJSObject(next.toJson()));
        call.resolve(ret);
    }

    @PluginMethod
    public void syncPersonalAssistantSmsNow(PluginCall call) {
        Context ctx = getContext();
        EXEC.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(ctx);
            MobileAssistantSmsHelper.SmsSyncResult res =
                    MobileAssistantSmsHelper.syncIncrementalToServer(
                            ctx,
                            store,
                            MobileAssistantSmsHelper.SOURCE_ANDROID_PULL
                    );
            call.resolve(toJSObject(res.toJson()));
        });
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
                return hasNotificationPermission(ctx);
            case MobileAssistantStore.CAP_SMS:
                return MobileAssistantSmsHelper.hasSmsPermission(ctx);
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

        JSObject effectiveCaps = new JSObject();
        boolean locEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_LOCATION, false);
        boolean bgLocEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_BACKGROUND_LOCATION, false);
        boolean alarmEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_ALARM, false);
        boolean calEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_CALENDAR, false);
        boolean remEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_REMINDERS, false);
        boolean smsEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_SMS, false);

        effectiveCaps.put(MobileAssistantStore.CAP_LOCATION, locEnabled && fgLocGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_BACKGROUND_LOCATION, locEnabled && bgLocEnabled && bgLocGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_ALARM, alarmEnabled && notifGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_CALENDAR, calEnabled && calRead && calWrite);
        effectiveCaps.put(MobileAssistantStore.CAP_REMINDERS, remEnabled && notifGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_SMS, smsEnabled && smsGranted);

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
