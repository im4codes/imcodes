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
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Alarm capability is turned off."
            );
        }
        int limit = MobileAssistantStore.clampListLimit(payload);
        JSONArray stored = store.loadAlarms();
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
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM)) {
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
        long fireAtMs = record.optLong("fireAtMs", 0L);
        scheduleAlarmIntent(context, record.optString("id"), record.optString("label"), fireAtMs);

        JSONArray list = store.loadAlarms();
        list.put(record);
        store.saveAlarms(list);
        return MobileAssistantStore.okResult(wrapSingleAlarm(record));
    }

    public static JSONObject cancelAlarm(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM)) {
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

        JSONArray list = store.loadAlarms();
        JSONArray kept = new JSONArray();
        int removed = 0;
        for (int i = 0; i < list.length(); i++) {
            JSONObject obj = list.optJSONObject(i);
            if (obj == null) continue;
            String id = obj.optString("id", "");
            if (cancelAll || id.equals(targetId)) {
                cancelAlarmIntent(context, id);
                removed++;
            } else {
                kept.put(obj);
            }
        }
        if (removed == 0 && !cancelAll) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_NOT_FOUND, "Alarm not found.");
        }
        store.saveAlarms(kept);

        JSONObject res = new JSONObject();
        try {
            if (targetId != null) res.put("id", targetId);
            res.put("cancelled", removed);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(res);
    }

    public static void scheduleAlarmIntent(Context context, String id, String label, long fireAtMs) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return;
        PendingIntent pi = buildAlarmPendingIntent(context, id, label);
        PendingIntent showIntent = PendingIntent.getActivity(
                context,
                Math.abs(id.hashCode()),
                new Intent(context, MainActivity.class),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        try {
            am.setAlarmClock(new AlarmManager.AlarmClockInfo(fireAtMs, showIntent), pi);
        } catch (SecurityException se) {
            Log.w(TAG, "Exact alarm permission unavailable; falling back to setAndAllowWhileIdle", se);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAtMs, pi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, fireAtMs, pi);
            }
        }
    }

    public static void cancelAlarmIntent(Context context, String id) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return;
        PendingIntent pi = buildAlarmPendingIntent(context, id, "");
        am.cancel(pi);
        pi.cancel();
    }

    private static PendingIntent buildAlarmPendingIntent(Context context, String id, String label) {
        Intent intent = new Intent(context, MobileAssistantAlarmReceiver.class);
        intent.setAction(MobileAssistantAlarmReceiver.ACTION_ALARM_FIRE);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_ALARM_ID, id);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_LABEL, label);
        return PendingIntent.getBroadcast(
                context,
                Math.abs(("alarm:" + id).hashCode()),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    public static void rescheduleAll(Context context) {
        MobileAssistantStore store = new MobileAssistantStore(context);
        long nowMs = System.currentTimeMillis();

        // Reschedule active alarms (update repeating weekday alarms past nowMs).
        JSONArray alarms = store.loadAlarms();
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
                scheduleAlarmIntent(context, id, label, fireAtMs);
                keptAlarms.put(obj);
            } else if (fireAtMs > nowMs) {
                scheduleAlarmIntent(context, id, label, fireAtMs);
                keptAlarms.put(obj);
            }
        }
        store.saveAlarms(keptAlarms);

        // Reschedule incomplete reminders with future due times.
        JSONArray reminders = store.loadReminders();
        for (int i = 0; i < reminders.length(); i++) {
            JSONObject rem = reminders.optJSONObject(i);
            if (rem == null || rem.optBoolean("completed", false)) continue;
            long dueAtMs = rem.optLong("dueAtMs", 0L);
            if (dueAtMs > nowMs) {
                MobileAssistantCalendarHelper.scheduleReminderNotification(
                        context,
                        rem.optString("id", ""),
                        rem.optString("title", "Reminder"),
                        dueAtMs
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
