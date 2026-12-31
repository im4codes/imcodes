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
 * Assistant contract (`location`, `backgroundLocation`, `alarm`, `calendar`, `reminders`).
 * All 5 capabilities default strictly to {@code false}; permissions are requested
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
        call.resolve(buildStatusObject(ctx));
    }

    @PluginMethod
    public void configureAuth(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        boolean ok = store.configureAuth(
                call.getString("serverOrigin"),
                call.getString("userId"),
                call.getString("apiKey")
        );
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearAuth(PluginCall call) {
        Context ctx = getContext();
        MobileAssistantStore store = new MobileAssistantStore(ctx);
        store.clearAuth();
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
        }

        store.setCapabilityEnabled(capability, true);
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
        // Alarms & reminders still work even if notification permission was denied; keep user intent clear.
        boolean enable = granted
                || MobileAssistantStore.CAP_ALARM.equals(capability)
                || MobileAssistantStore.CAP_REMINDERS.equals(capability);
        store.setCapabilityEnabled(capability, enable);
        MobileAssistantLocationHelper.syncBackgroundMonitoring(ctx, store);
        call.resolve(buildToggleResponse(ctx, enable, enable));
    }

    @PluginMethod
    public void executePersonalAssistantCommand(PluginCall call) {
        Context ctx = getContext();
        String commandId = call.getString("commandId");
        String command = call.getString("command");
        JSObject payloadObj = call.getObject("payload", new JSObject());
        if (command == null || command.trim().isEmpty()) {
            call.resolve(toJSObject(MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_REQUEST,
                    "Missing command."
            )));
            return;
        }
        final JSONObject payloadJson = payloadObj != null ? toJSONObject(payloadObj) : new JSONObject();
        final String cleanCommandId = commandId != null ? commandId.trim() : "";

        EXEC.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(ctx);
            MobileAssistantStore.AuthCredentials auth = store.loadAuth();
            String scopeKey = auth != null ? auth.scopeKey() : (store.getActiveScope() != null ? store.getActiveScope() : "local");
            long nowMs = System.currentTimeMillis();

            if (!cleanCommandId.isEmpty() && MobileAssistantStore.isValidId(cleanCommandId)) {
                JSONObject cached = store.getCompletedCommandResult(cleanCommandId, scopeKey, nowMs);
                if (cached != null) {
                    call.resolve(toJSObject(cached));
                    return;
                }
                if (!store.tryClaimCommand(cleanCommandId, scopeKey, nowMs)) {
                    call.resolve(toJSObject(MobileAssistantStore.errorResult(
                            MobileAssistantStore.ERROR_EXECUTION_FAILED,
                            "Command already in progress."
                    )));
                    return;
                }
            }

            JSONObject result;
            boolean finished = false;
            try {
                result = MobileAssistantBackgroundRunner.dispatchNativeCommand(ctx, store, command.trim(), payloadJson);
                result = MobileAssistantBackgroundRunner.enforceResultSizeCap(result);
                if (!cleanCommandId.isEmpty() && MobileAssistantStore.isValidId(cleanCommandId)) {
                    store.markCommandCompleted(cleanCommandId, scopeKey, result, System.currentTimeMillis());
                    finished = true;
                }
            } catch (Throwable t) {
                result = MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
            } finally {
                if (!finished && !cleanCommandId.isEmpty() && MobileAssistantStore.isValidId(cleanCommandId)) {
                    store.releaseCommandClaim(cleanCommandId, scopeKey);
                }
            }
            call.resolve(toJSObject(result));
        });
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
    public void runPermissionSelfCheck(PluginCall call) {
        Context ctx = getContext();
        JSObject out = buildStatusObject(ctx);
        out.put("ok", true);
        call.resolve(out);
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
                return MobileAssistantAlarmHelper.canScheduleExactAlarms(ctx);
            case MobileAssistantStore.CAP_REMINDERS:
                return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                        || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                        == PackageManager.PERMISSION_GRANTED;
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
        boolean notifGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;

        JSObject effectiveCaps = new JSObject();
        boolean locEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_LOCATION, false);
        boolean bgLocEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_BACKGROUND_LOCATION, false);
        boolean alarmEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_ALARM, false);
        boolean calEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_CALENDAR, false);
        boolean remEnabled = storedCaps.optBoolean(MobileAssistantStore.CAP_REMINDERS, false);

        effectiveCaps.put(MobileAssistantStore.CAP_LOCATION, locEnabled && fgLocGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_BACKGROUND_LOCATION, locEnabled && bgLocEnabled && bgLocGranted);
        effectiveCaps.put(MobileAssistantStore.CAP_ALARM, alarmEnabled);
        effectiveCaps.put(MobileAssistantStore.CAP_CALENDAR, calEnabled && calRead && calWrite);
        effectiveCaps.put(MobileAssistantStore.CAP_REMINDERS, remEnabled);

        JSObject permissions = new JSObject();
        permissions.put(MobileAssistantStore.CAP_LOCATION, permissionEntry(locEnabled, fgLocGranted ? "granted" : "denied"));
        permissions.put(MobileAssistantStore.CAP_BACKGROUND_LOCATION, permissionEntry(locEnabled && bgLocEnabled, bgLocGranted ? "granted" : "denied"));
        permissions.put(MobileAssistantStore.CAP_ALARM, permissionEntry(alarmEnabled, exactAlarmAllowed ? "granted" : "denied"));
        permissions.put(MobileAssistantStore.CAP_CALENDAR, permissionEntry(calEnabled, (calRead && calWrite) ? "granted" : (calRead ? "read_only" : "denied")));
        permissions.put(MobileAssistantStore.CAP_REMINDERS, permissionEntry(remEnabled, notifGranted ? "granted" : "denied"));

        JSObject status = new JSObject();
        status.put("supported", true);
        status.put("deviceId", store.getDeviceId());
        status.put("platform", "android");
        status.put("deviceName", Build.MANUFACTURER + " " + Build.MODEL);
        status.put("osVersion", "Android " + Build.VERSION.RELEASE);
        status.put("capabilities", effectiveCaps);
        status.put("permissions", permissions);
        status.put("exactAlarmAllowed", exactAlarmAllowed);
        status.put("notificationsAllowed", notifGranted);

        if (locEnabled && fgLocGranted && activeScope != null) {
            JSONObject cachedLoc = store.loadCachedLocation(activeScope);
            if (cachedLoc != null) {
                status.put("cachedLocation", toJSObject(cachedLoc));
            }
        }
        return status;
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
