package com.im.codes;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

/**
 * Pure Android SDK alarm/timer scheduler using {@link AlarmManager#setAlarmClock}
 * (Doze-safe without requiring Play Store USE_EXACT_ALARM).
 */
public final class MobileAssistantAlarmHelper {
    private static final String TAG = "MobileAssistantAlarm";
    public static final long SNOOZE_DURATION_MS = 5L * 60L * 1000L;

    public static final String KIND_FIXED = "fixed";
    public static final String KIND_RELATIVE = "relative";
    public static final String KIND_COUNTDOWN = "countdown";

    /** Testable scheduling seam covering exact allowed, exact denied, and SecurityException fallback. */
    public interface AlarmScheduler {
        boolean canScheduleExactAlarms();
        void scheduleExact(String id, String label, long fireAtMs, @Nullable String accountScope);
        void scheduleInexact(String id, String label, long fireAtMs, @Nullable String accountScope);
        void cancel(String id, @Nullable String accountScope);
    }

    public static String scheduleWithFallback(
            AlarmScheduler scheduler,
            String id,
            String label,
            long fireAtMs,
            @Nullable String accountScope) {
        if (scheduler.canScheduleExactAlarms()) {
            try {
                scheduler.scheduleExact(id, label, fireAtMs, accountScope);
                return "exact";
            } catch (SecurityException se) {
                try {
                    Log.w(TAG, "Exact alarm permission revoked; falling back to inexact", se);
                } catch (RuntimeException ignored) {
                    // Android Log stub may throw on pure-JVM unit tests.
                }
            }
        }
        scheduler.scheduleInexact(id, label, fireAtMs, accountScope);
        return "inexact";
    }

    private MobileAssistantAlarmHelper() {}

    public static boolean canScheduleExactAlarms(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return am.canScheduleExactAlarms();
        }
        return true;
    }

    /**
     * Pure-JVM validated builder for `alarm.create`. Accepts wire kinds (`fixed`, `relative`,
     * `countdown`) plus aliases (`alarm`, `timer`), strictly validates numeric bounds, and
     * computes the next `fireAtMs`.
     */
    @Nullable
    public static JSONObject validateAndBuildAlarm(@Nullable JSONObject payload, long nowMs) {
        if (payload == null) return null;
        String label = MobileAssistantStore.sanitizeText(payload, "label", MobileAssistantStore.MAX_LABEL_CHARS);
        if (label == null) {
            label = MobileAssistantStore.sanitizeText(payload, "title", MobileAssistantStore.MAX_LABEL_CHARS);
        }
        if (label == null) label = "IM.codes Alarm";

        String rawKind = payload.has("kind") && !payload.isNull("kind")
                ? payload.optString("kind", "").trim().toLowerCase()
                : "";
        boolean hasDuration = payload.has("durationSeconds") || payload.has("countdownSeconds");
        boolean hasFireAt = payload.has("fireAtMs") || payload.has("triggerAt") || payload.has("fireIso");
        boolean hasHourMin = payload.has("hour") || payload.has("minute");

        String kind;
        if ("countdown".equals(rawKind) || "timer".equals(rawKind)) {
            kind = KIND_COUNTDOWN;
        } else if ("fixed".equals(rawKind)) {
            kind = KIND_FIXED;
        } else if ("relative".equals(rawKind) || "alarm".equals(rawKind)) {
            kind = hasFireAt && !hasHourMin ? KIND_FIXED : KIND_RELATIVE;
        } else if (rawKind.isEmpty()) {
            if (hasDuration && !hasHourMin && !hasFireAt) {
                kind = KIND_COUNTDOWN;
            } else if (hasFireAt && !hasHourMin) {
                kind = KIND_FIXED;
            } else {
                kind = KIND_RELATIVE;
            }
        } else {
            return null;
        }

        String id = "alm_" + UUID.randomUUID().toString().replace("-", "").substring(0, 16);
        JSONObject record = new JSONObject();
        try {
            record.put("id", id);
            record.put("label", label);
            record.put("kind", kind);
            record.put("state", "scheduled");
            record.put("createdAtMs", nowMs);

            if (payload.has("url") && !payload.isNull("url")) {
                Object rawUrl = payload.opt("url");
                if (!(rawUrl instanceof String)) {
                    return null;
                }
                String validUrl = MobileAssistantStore.normalizeDeepLinkUrl((String) rawUrl);
                if (validUrl == null) {
                    return null;
                }
                record.put("url", validUrl);
            }

            if (KIND_COUNTDOWN.equals(kind)) {
                Integer duration = payload.has("durationSeconds")
                        ? MobileAssistantStore.strictInt(payload, "durationSeconds")
                        : MobileAssistantStore.strictInt(payload, "countdownSeconds");
                if (duration == null || duration < 1 || duration > MobileAssistantStore.MAX_COUNTDOWN_SECONDS) {
                    return null;
                }
                long fireAt = nowMs + duration.longValue() * 1000L;
                record.put("durationSeconds", duration);
                record.put("fireAtMs", fireAt);
                record.put("fireIso", MobileAssistantStore.formatEpochMsToIso(fireAt));
            } else if (KIND_FIXED.equals(kind)) {
                Long fireAt = resolveFireAtMs(payload);
                if (fireAt == null || fireAt <= 0L) {
                    return null;
                }
                record.put("fireAtMs", fireAt);
                record.put("fireIso", MobileAssistantStore.formatEpochMsToIso(fireAt));
            } else {
                Integer hour = MobileAssistantStore.strictInt(payload, "hour");
                Integer minute = MobileAssistantStore.strictInt(payload, "minute");
                if (hour == null || minute == null || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
                    return null;
                }
                JSONArray weekdays = new JSONArray();
                if (payload.has("weekdays") && !payload.isNull("weekdays")) {
                    JSONArray rawDays = payload.optJSONArray("weekdays");
                    if (rawDays == null || rawDays.length() > 7) return null;
                    Set<Integer> seen = new HashSet<>();
                    List<Integer> sorted = new ArrayList<>();
                    for (int i = 0; i < rawDays.length(); i++) {
                        Integer day = MobileAssistantStore.strictIntFromValue(rawDays.opt(i));
                        if (day == null || day < 0 || day > 6) return null;
                        if (seen.add(day)) sorted.add(day);
                    }
                    Collections.sort(sorted);
                    for (Integer d : sorted) weekdays.put(d);
                }
                record.put("hour", hour);
                record.put("minute", minute);
                record.put("weekdays", weekdays);
                long fireAt = computeNextRelativeTriggerMs(hour, minute, weekdays, nowMs);
                record.put("fireAtMs", fireAt);
                record.put("fireIso", MobileAssistantStore.formatEpochMsToIso(fireAt));
            }
            return record;
        } catch (JSONException ignored) {
            return null;
        }
    }

    @Nullable
    private static Long resolveFireAtMs(JSONObject payload) {
        if (payload.has("fireIso") && !payload.isNull("fireIso")) {
            return MobileAssistantStore.parseIsoToEpochMs(payload.optString("fireIso", null));
        }
        if (payload.has("fireAtMs")) {
            return MobileAssistantStore.strictLong(payload, "fireAtMs");
        }
        if (payload.has("triggerAt")) {
            return MobileAssistantStore.strictLong(payload, "triggerAt");
        }
        return null;
    }

    /** Computes next wall-clock fire timestamp for wire weekdays `0=Sunday .. 6=Saturday`. */
    public static long computeNextRelativeTriggerMs(int hour, int minute, @Nullable JSONArray wireWeekdays, long nowMs) {
        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(nowMs);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        cal.set(Calendar.HOUR_OF_DAY, hour);
        cal.set(Calendar.MINUTE, minute);

        if (wireWeekdays == null || wireWeekdays.length() == 0) {
            if (cal.getTimeInMillis() <= nowMs) {
                cal.add(Calendar.DAY_OF_MONTH, 1);
            }
            return cal.getTimeInMillis();
        }

        Set<Integer> allowedCalendarDays = new HashSet<>();
        for (int i = 0; i < wireWeekdays.length(); i++) {
            Integer d = MobileAssistantStore.strictIntFromValue(wireWeekdays.opt(i));
            if (d != null && d >= 0 && d <= 6) {
                allowedCalendarDays.add(d + 1); // Calendar.SUNDAY == 1 .. Calendar.SATURDAY == 7
            }
        }
        if (allowedCalendarDays.isEmpty()) {
            if (cal.getTimeInMillis() <= nowMs) {
                cal.add(Calendar.DAY_OF_MONTH, 1);
            }
            return cal.getTimeInMillis();
        }

        for (int offset = 0; offset <= 7; offset++) {
            Calendar candidate = (Calendar) cal.clone();
            candidate.add(Calendar.DAY_OF_MONTH, offset);
            if (allowedCalendarDays.contains(candidate.get(Calendar.DAY_OF_WEEK))
                    && candidate.getTimeInMillis() > nowMs) {
                return candidate.getTimeInMillis();
            }
        }
        cal.add(Calendar.DAY_OF_MONTH, 7);
        return cal.getTimeInMillis();
    }

    public static JSONObject listAlarms(MobileAssistantStore store, @Nullable JSONObject payload) {
        return listAlarms(store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject listAlarms(
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before listing alarms."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Alarm capability is turned off."
            );
        }
        int limit = MobileAssistantStore.clampListLimit(payload);
        JSONArray stored = store.loadAlarmsForScope(expectedScope);
        List<JSONObject> sorted = new ArrayList<>();
        for (int i = 0; i < stored.length(); i++) {
            JSONObject obj = stored.optJSONObject(i);
            if (obj != null) sorted.add(obj);
        }
        Collections.sort(sorted, Comparator.comparingLong(o -> o.optLong("fireAtMs", Long.MAX_VALUE)));
        JSONArray sliced = new JSONArray();
        for (int i = 0; i < Math.min(limit, sorted.size()); i++) {
            sliced.put(sorted.get(i));
        }
        return MobileAssistantStore.okResult(
                MobileAssistantStore.fitListResult("alarms", sliced, MobileAssistantStore.SAFE_RESULT_BYTES)
        );
    }

    public static JSONObject createAlarm(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        return createAlarm(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject createAlarm(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before creating alarm."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Alarm capability is turned off."
            );
        }
        long nowMs = System.currentTimeMillis();
        JSONObject record = validateAndBuildAlarm(payload, nowMs);
        if (record == null) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_REQUEST,
                    "Invalid alarm parameters."
            );
        }
        try {
            record.put("accountScope", expectedScope);
        } catch (JSONException ignored) {
        }

        final boolean[] capacityExceeded = { false };
        MobileAssistantStore.MutationResult mutation = store.mutateAlarmsScoped(expectedScope, expectedGen, current -> {
            if (current.length() >= MobileAssistantStore.MAX_STORED_ITEMS) {
                capacityExceeded[0] = true;
                return null;
            }
            current.put(record);
            return current;
        });
        if (mutation.scopeMismatch) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed while creating alarm."
            );
        }
        if (capacityExceeded[0]) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_LIMIT_REACHED,
                    "Maximum alarm limit (200) reached."
            );
        }

        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before scheduling alarm."
            );
        }
        long fireAtMs = record.optLong("fireAtMs", 0L);
        String deepLinkUrl = MobileAssistantStore.sanitizeUrl(record, "url");
        String mode = scheduleAlarmIntent(context, record.optString("id"), record.optString("label"), fireAtMs, expectedScope, deepLinkUrl);
        try {
            record.put("scheduleMode", mode);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(wrapSingleAlarm(record));
    }

    public static JSONObject cancelAlarm(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        return cancelAlarm(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject cancelAlarm(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before cancelling alarm."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Alarm capability is turned off."
            );
        }
        boolean cancelAll = payload != null && Boolean.TRUE.equals(MobileAssistantStore.strictBoolean(payload, "all"));
        String targetId = MobileAssistantStore.sanitizeText(payload, "id", 256);
        if (!cancelAll && targetId == null) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_REQUEST,
                    "Alarm id is required."
            );
        }

        List<String> removedIds = new ArrayList<>();
        MobileAssistantStore.MutationResult mutation = store.mutateAlarmsScoped(expectedScope, expectedGen, list -> {
            JSONArray kept = new JSONArray();
            for (int i = 0; i < list.length(); i++) {
                JSONObject obj = list.optJSONObject(i);
                if (obj == null) continue;
                String id = obj.optString("id", "");
                if (cancelAll || id.equals(targetId)) {
                    removedIds.add(id);
                } else {
                    kept.put(obj);
                }
            }
            return removedIds.isEmpty() ? null : kept;
        });
        if (mutation.scopeMismatch) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed while cancelling alarm."
            );
        }
        for (String id : removedIds) {
            cancelAlarmIntent(context, id, expectedScope);
        }
        int removed = removedIds.size();
        if (removed == 0 && !cancelAll) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_NOT_FOUND, "Alarm not found.");
        }

        JSONObject res = new JSONObject();
        try {
            if (targetId != null) res.put("id", targetId);
            res.put("cancelled", removed);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(res);
    }

    public static String scheduleAlarmIntent(Context context, String id, String label, long fireAtMs, @Nullable String accountScope) {
        return scheduleAlarmIntent(context, id, label, fireAtMs, accountScope, null);
    }

    public static String scheduleAlarmIntent(
            Context context,
            String id,
            String label,
            long fireAtMs,
            @Nullable String accountScope,
            @Nullable String rawUrl) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return "inexact";
        String validUrl = MobileAssistantStore.normalizeDeepLinkUrl(rawUrl);
        AlarmScheduler systemScheduler = new AlarmScheduler() {
            @Override
            public boolean canScheduleExactAlarms() {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    return am.canScheduleExactAlarms();
                }
                return true;
            }

            @Override
            public void scheduleExact(String alarmId, String alarmLabel, long ts, @Nullable String scope) {
                PendingIntent pi = buildAlarmPendingIntent(context, alarmId, alarmLabel, scope, validUrl);
                Intent showLaunch = MobileAssistantCalendarHelper.buildReminderOpenIntent(context, validUrl);
                PendingIntent showIntent = PendingIntent.getActivity(
                        context,
                        Math.abs((scope + ":" + alarmId).hashCode()),
                        showLaunch,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );
                am.setAlarmClock(new AlarmManager.AlarmClockInfo(ts, showIntent), pi);
            }

            @Override
            public void scheduleInexact(String alarmId, String alarmLabel, long ts, @Nullable String scope) {
                PendingIntent pi = buildAlarmPendingIntent(context, alarmId, alarmLabel, scope, validUrl);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, ts, pi);
                } else {
                    am.set(AlarmManager.RTC_WAKEUP, ts, pi);
                }
            }

            @Override
            public void cancel(String alarmId, @Nullable String scope) {
                cancelAlarmIntent(context, alarmId, scope);
            }
        };
        return scheduleWithFallback(systemScheduler, id, label, fireAtMs, accountScope);
    }

    public static void cancelAlarmIntent(Context context, String id, @Nullable String accountScope) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return;
        PendingIntent pi = buildAlarmPendingIntent(context, id, "", accountScope, null);
        am.cancel(pi);
        pi.cancel();
    }

    public static void cancelScheduledForScope(Context context, @Nullable String scopeKey) {
        if (scopeKey == null || scopeKey.isEmpty()) return;
        MobileAssistantStore store = new MobileAssistantStore(context);
        JSONArray alarms = store.loadAlarmsForScope(scopeKey);
        for (int i = 0; i < alarms.length(); i++) {
            JSONObject obj = alarms.optJSONObject(i);
            if (obj == null) continue;
            cancelAlarmIntent(context, obj.optString("id", ""), scopeKey);
        }
        MobileAssistantCalendarHelper.cancelScheduledRemindersForScope(context, scopeKey);
    }

    public static void handleAccountChanged(Context context, MobileAssistantStore.AuthChange change) {
        if (context == null || change == null || !change.changed) return;
        if (change.previousScope != null && !change.previousScope.isEmpty()) {
            cancelScheduledForScope(context, change.previousScope);
        }
        if (change.nextScope != null && !change.nextScope.isEmpty()) {
            rescheduleAll(context);
        }
    }

    private static PendingIntent buildAlarmPendingIntent(
            Context context,
            String id,
            String label,
            @Nullable String accountScope,
            @Nullable String validUrl) {
        Intent intent = new Intent(context, MobileAssistantAlarmReceiver.class);
        intent.setAction(MobileAssistantAlarmReceiver.ACTION_ALARM_FIRE);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_ALARM_ID, id);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_LABEL, label);
        if (accountScope != null) {
            intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_ACCOUNT_SCOPE, accountScope);
        }
        if (validUrl != null) {
            intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_URL, validUrl);
        }
        int requestCode = Math.abs(("alarm:" + (accountScope != null ? accountScope : "") + ":" + id).hashCode());
        return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    public static void rescheduleAll(Context context) {
        MobileAssistantStore store = new MobileAssistantStore(context);
        long expectedGen = store.currentAccountGeneration();
        String activeScope = store.getActiveScope();
        if (activeScope == null || activeScope.isEmpty()) return;
        long nowMs = System.currentTimeMillis();

        // Reschedule active account's alarms atomically.
        List<JSONObject> toScheduleAlarms = new ArrayList<>();
        MobileAssistantStore.MutationResult mutation = store.mutateAlarmsScoped(activeScope, expectedGen, alarms -> {
            JSONArray keptAlarms = new JSONArray();
            for (int i = 0; i < alarms.length(); i++) {
                JSONObject obj = alarms.optJSONObject(i);
                if (obj == null) continue;
                String id = obj.optString("id", "");
                String label = obj.optString("label", "IM.codes Alarm");
                long fireAtMs = obj.optLong("fireAtMs", 0L);
                String kind = obj.optString("kind", "");
                JSONArray weekdays = obj.optJSONArray("weekdays");
                if (KIND_RELATIVE.equals(kind) && weekdays != null && weekdays.length() > 0) {
                    if (fireAtMs <= nowMs) {
                        fireAtMs = computeNextRelativeTriggerMs(
                                obj.optInt("hour", 0),
                                obj.optInt("minute", 0),
                                weekdays,
                                nowMs
                        );
                        try {
                            obj.put("fireAtMs", fireAtMs);
                            obj.put("fireIso", MobileAssistantStore.formatEpochMsToIso(fireAtMs));
                        } catch (JSONException ignored) {
                        }
                    }
                    keptAlarms.put(obj);
                    toScheduleAlarms.add(obj);
                } else if (fireAtMs > nowMs) {
                    keptAlarms.put(obj);
                    toScheduleAlarms.add(obj);
                }
            }
            return keptAlarms;
        });
        if (mutation.scopeMismatch) return;
        for (JSONObject obj : toScheduleAlarms) {
            if (!store.isAccountMatching(activeScope, expectedGen)) return;
            scheduleAlarmIntent(
                    context,
                    obj.optString("id", ""),
                    obj.optString("label", "IM.codes Alarm"),
                    obj.optLong("fireAtMs", 0L),
                    activeScope,
                    MobileAssistantStore.sanitizeUrl(obj, "url")
            );
        }

        // Reschedule active account's incomplete reminders with future due times.
        JSONArray reminders = store.loadRemindersForScope(activeScope);
        for (int i = 0; i < reminders.length(); i++) {
            if (!store.isAccountMatching(activeScope, expectedGen)) return;
            JSONObject rem = reminders.optJSONObject(i);
            if (rem == null || rem.optBoolean("completed", false)) continue;
            long dueAtMs = rem.optLong("dueAtMs", 0L);
            if (dueAtMs > nowMs) {
                MobileAssistantCalendarHelper.scheduleReminderNotification(
                        context,
                        rem.optString("id", ""),
                        rem.optString("title", "Reminder"),
                        dueAtMs,
                        activeScope,
                        rem.optString("url", null)
                );
            }
        }
    }

    private static JSONObject wrapSingleAlarm(JSONObject record) {
        JSONObject out = new JSONObject();
        try {
            out.put("alarm", record);
        } catch (JSONException ignored) {
        }
        return out;
    }
}
