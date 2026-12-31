package com.im.codes;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.CalendarContract;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.TimeZone;
import java.util.UUID;

/**
 * Pure Android SDK {@link CalendarContract} CRUD + locally persisted reminders
 * with due-time {@link AlarmManager} notifications.
 */
public final class MobileAssistantCalendarHelper {
    private static final String TAG = "MobileAssistantCal";
    private static final long DEFAULT_SPAN_MS = 7L * 24L * 3600L * 1000L;
    private static final long MAX_SPAN_MS = 366L * 24L * 3600L * 1000L;
    private static final String OCCURRENCE_SEP = "@@";

    private MobileAssistantCalendarHelper() {}

    public static boolean hasCalendarReadPermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean hasCalendarWritePermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_CALENDAR)
                == PackageManager.PERMISSION_GRANTED;
    }

    // ── Calendar Events ──────────────────────────────────────────────────────

    public static JSONObject listEvents(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Calendar capability is turned off."
            );
        }
        if (!hasCalendarReadPermission(context)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "Calendar read permission not granted."
            );
        }
        long nowMs = System.currentTimeMillis();
        Long startMs = payload != null && payload.has("startIso")
                ? MobileAssistantStore.parseIsoToEpochMs(payload.optString("startIso", null))
                : (payload != null ? MobileAssistantStore.strictLong(payload, "startAtMs") : null);
        Long endMs = payload != null && payload.has("endIso")
                ? MobileAssistantStore.parseIsoToEpochMs(payload.optString("endIso", null))
                : (payload != null ? MobileAssistantStore.strictLong(payload, "endAtMs") : null);
        long start = startMs != null ? startMs : nowMs;
        long end = endMs != null && endMs > start ? endMs : (start + DEFAULT_SPAN_MS);
        if (end - start > MAX_SPAN_MS) end = start + MAX_SPAN_MS;
        int limit = MobileAssistantStore.clampListLimit(payload);

        Uri.Builder builder = CalendarContract.Instances.CONTENT_URI.buildUpon();
        ContentUris.appendId(builder, start);
        ContentUris.appendId(builder, end);
        String[] projection = {
                CalendarContract.Instances.EVENT_ID,
                CalendarContract.Instances.TITLE,
                CalendarContract.Instances.BEGIN,
                CalendarContract.Instances.END,
                CalendarContract.Instances.ALL_DAY,
                CalendarContract.Instances.EVENT_LOCATION,
                CalendarContract.Instances.DESCRIPTION,
                CalendarContract.Instances.CALENDAR_ID,
                CalendarContract.Instances.RRULE,
        };

        JSONArray items = new JSONArray();
        try (Cursor cursor = context.getContentResolver().query(
                builder.build(),
                projection,
                null,
                null,
                CalendarContract.Instances.BEGIN + " ASC")) {
            if (cursor != null) {
                while (cursor.moveToNext() && items.length() < limit) {
                    long eventId = cursor.getLong(0);
                    String title = cursor.getString(1);
                    long beginMs = cursor.getLong(2);
                    long endValMs = cursor.getLong(3);
                    boolean allDay = cursor.getInt(4) == 1;
                    String location = cursor.getString(5);
                    String notes = cursor.getString(6);
                    long calId = cursor.getLong(7);
                    String rrule = cursor.getString(8);

                    boolean recurring = rrule != null && !rrule.isEmpty();
                    JSONObject item = new JSONObject();
                    item.put("id", recurring ? (eventId + OCCURRENCE_SEP + beginMs) : String.valueOf(eventId));
                    item.put("title", title != null ? title : "");
                    item.put("startIso", MobileAssistantStore.formatEpochMsToIso(beginMs));
                    item.put("endIso", MobileAssistantStore.formatEpochMsToIso(endValMs));
                    item.put("startAtMs", beginMs);
                    item.put("endAtMs", endValMs);
                    item.put("allDay", allDay);
                    item.put("isRecurring", recurring);
                    item.put("calendarId", String.valueOf(calId));
                    if (location != null && !location.isEmpty()) item.put("location", location);
                    if (notes != null && !notes.isEmpty()) item.put("notes", notes);
                    items.put(item);
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "calendar.list_events failed", t);
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
        }
        return MobileAssistantStore.okResult(
                MobileAssistantStore.fitListResult("events", items, MobileAssistantStore.SAFE_RESULT_BYTES)
        );
    }

    public static JSONObject createEvent(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Calendar capability is turned off."
            );
        }
        if (!hasCalendarWritePermission(context)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "Calendar write permission not granted."
            );
        }
        String title = MobileAssistantStore.sanitizeText(payload, "title", MobileAssistantStore.MAX_TITLE_CHARS);
        Long startMs = payload != null && payload.has("startIso")
                ? MobileAssistantStore.parseIsoToEpochMs(payload.optString("startIso", null))
                : (payload != null ? MobileAssistantStore.strictLong(payload, "startAtMs") : null);
        Long endMs = payload != null && payload.has("endIso")
                ? MobileAssistantStore.parseIsoToEpochMs(payload.optString("endIso", null))
                : (payload != null ? MobileAssistantStore.strictLong(payload, "endAtMs") : null);
        if (title == null || startMs == null || endMs == null || endMs < startMs) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_REQUEST,
                    "Valid title, startIso, and endIso are required."
            );
        }

        Boolean allDayOpt = payload.has("allDay")
                ? MobileAssistantStore.strictBoolean(payload, "allDay")
                : Boolean.FALSE;
        if (allDayOpt == null) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_REQUEST,
                    "allDay must be a boolean."
            );
        }
        String location = MobileAssistantStore.sanitizeText(payload, "location", MobileAssistantStore.MAX_LOCATION_CHARS);
        String notes = MobileAssistantStore.sanitizeText(payload, "notes", MobileAssistantStore.MAX_NOTES_CHARS);
        Integer alarmOffsetMinutes = null;
        if (payload.has("alarmOffsetMinutes") && !payload.isNull("alarmOffsetMinutes")) {
            alarmOffsetMinutes = MobileAssistantStore.strictInt(payload, "alarmOffsetMinutes");
            if (alarmOffsetMinutes == null || alarmOffsetMinutes < -10_080 || alarmOffsetMinutes > 10_080) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_REQUEST,
                        "Invalid alarmOffsetMinutes."
                );
            }
        }

        Long calendarId = findPrimaryWritableCalendarId(context);
        if (calendarId == null) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_NO_WRITABLE_CALENDAR,
                    "No writable visible calendar found on device."
            );
        }

        try {
            ContentResolver cr = context.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(CalendarContract.Events.CALENDAR_ID, calendarId);
            values.put(CalendarContract.Events.TITLE, title);
            values.put(CalendarContract.Events.DTSTART, startMs);
            values.put(CalendarContract.Events.DTEND, endMs);
            values.put(CalendarContract.Events.ALL_DAY, allDayOpt ? 1 : 0);
            values.put(CalendarContract.Events.EVENT_TIMEZONE, TimeZone.getDefault().getID());
            if (location != null) values.put(CalendarContract.Events.EVENT_LOCATION, location);
            if (notes != null) values.put(CalendarContract.Events.DESCRIPTION, notes);

            Uri created = cr.insert(CalendarContract.Events.CONTENT_URI, values);
            if (created == null) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Insert failed.");
            }
            long eventId = ContentUris.parseId(created);
            if (alarmOffsetMinutes != null) {
                ContentValues remVals = new ContentValues();
                remVals.put(CalendarContract.Reminders.EVENT_ID, eventId);
                remVals.put(CalendarContract.Reminders.MINUTES, Math.abs(alarmOffsetMinutes));
                remVals.put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT);
                cr.insert(CalendarContract.Reminders.CONTENT_URI, remVals);
            }

            JSONObject eventObj = new JSONObject();
            eventObj.put("id", String.valueOf(eventId));
            eventObj.put("title", title);
            eventObj.put("startIso", MobileAssistantStore.formatEpochMsToIso(startMs));
            eventObj.put("endIso", MobileAssistantStore.formatEpochMsToIso(endMs));
            eventObj.put("startAtMs", startMs);
            eventObj.put("endAtMs", endMs);
            eventObj.put("allDay", allDayOpt);
            eventObj.put("calendarId", String.valueOf(calendarId));
            JSONObject out = new JSONObject();
            out.put("event", eventObj);
            return MobileAssistantStore.okResult(out);
        } catch (Throwable t) {
            Log.w(TAG, "calendar.create_event failed", t);
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
        }
    }

    public static JSONObject deleteEvent(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Calendar capability is turned off."
            );
        }
        if (!hasCalendarWritePermission(context)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "Calendar write permission not granted."
            );
        }
        String rawId = MobileAssistantStore.sanitizeText(payload, "id", 256);
        if (rawId == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Event id is required.");
        }
        String baseIdStr = rawId;
        Long occurrenceStartMs = null;
        int sepIdx = rawId.indexOf(OCCURRENCE_SEP);
        if (sepIdx > 0) {
            baseIdStr = rawId.substring(0, sepIdx);
            try {
                occurrenceStartMs = Long.parseLong(rawId.substring(sepIdx + OCCURRENCE_SEP.length()));
            } catch (NumberFormatException ignored) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Invalid occurrence timestamp.");
            }
        }
        long eventId;
        try {
            eventId = Long.parseLong(baseIdStr);
        } catch (NumberFormatException ignored) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Invalid event id.");
        }
        try {
            if (occurrenceStartMs != null) {
                // Cancel only this specific occurrence rather than deleting the entire recurring series.
                Uri exceptionUri = Uri.withAppendedPath(CalendarContract.Events.CONTENT_EXCEPTION_URI, String.valueOf(eventId));
                ContentValues values = new ContentValues();
                values.put(CalendarContract.Events.ORIGINAL_INSTANCE_TIME, occurrenceStartMs);
                values.put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CANCELED);
                Uri inserted = context.getContentResolver().insert(exceptionUri, values);
                if (inserted == null) {
                    return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Unable to cancel recurring occurrence.");
                }
            } else {
                Uri uri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId);
                int deleted = context.getContentResolver().delete(uri, null, null);
                if (deleted <= 0) {
                    return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_NOT_FOUND, "Event not found.");
                }
            }
            JSONObject out = new JSONObject();
            out.put("id", rawId);
            out.put("deleted", true);
            return MobileAssistantStore.okResult(out);
        } catch (Throwable t) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
        }
    }

    @Nullable
    private static Long findPrimaryWritableCalendarId(Context context) {
        String[] projection = {
                CalendarContract.Calendars._ID,
                CalendarContract.Calendars.IS_PRIMARY,
        };
        String selection = CalendarContract.Calendars.VISIBLE + " = 1 AND "
                + CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL + " >= ?";
        String[] args = { String.valueOf(CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR) };
        Long first = null;
        try (Cursor cursor = context.getContentResolver().query(
                CalendarContract.Calendars.CONTENT_URI,
                projection,
                selection,
                args,
                CalendarContract.Calendars.IS_PRIMARY + " DESC")) {
            if (cursor != null) {
                while (cursor.moveToNext()) {
                    long id = cursor.getLong(0);
                    int primary = cursor.getInt(1);
                    if (primary == 1) return id;
                    if (first == null) first = id;
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "Failed querying writable calendars", t);
        }
        return first;
    }

    // ── Local Persisted Reminders ────────────────────────────────────────────

    public static JSONObject listReminders(MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Reminders capability is turned off."
            );
        }
        boolean includeCompleted = payload != null
                && Boolean.TRUE.equals(MobileAssistantStore.strictBoolean(payload, "includeCompleted"));
        int limit = MobileAssistantStore.clampListLimit(payload);
        JSONArray stored = store.loadReminders();
        List<JSONObject> filtered = new ArrayList<>();
        for (int i = 0; i < stored.length(); i++) {
            JSONObject obj = stored.optJSONObject(i);
            if (obj == null) continue;
            if (!includeCompleted && obj.optBoolean("completed", false)) continue;
            filtered.add(obj);
        }
        Collections.sort(filtered, Comparator.comparingLong(o -> o.optLong("dueAtMs", Long.MAX_VALUE)));
        JSONArray sliced = new JSONArray();
        for (int i = 0; i < Math.min(limit, filtered.size()); i++) {
            sliced.put(filtered.get(i));
        }
        return MobileAssistantStore.okResult(
                MobileAssistantStore.fitListResult("reminders", sliced, MobileAssistantStore.SAFE_RESULT_BYTES)
        );
    }

    public static JSONObject createReminder(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Reminders capability is turned off."
            );
        }
        String title = MobileAssistantStore.sanitizeText(payload, "title", MobileAssistantStore.MAX_TITLE_CHARS);
        if (title == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Title is required.");
        }
        String notes = MobileAssistantStore.sanitizeText(payload, "notes", MobileAssistantStore.MAX_NOTES_CHARS);
        Long dueMs = null;
        if (payload != null && payload.has("dueIso") && !payload.isNull("dueIso")) {
            dueMs = MobileAssistantStore.parseIsoToEpochMs(payload.optString("dueIso", null));
            if (dueMs == null) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Invalid dueIso.");
            }
        }
        int priority = 0;
        if (payload != null && payload.has("priority") && !payload.isNull("priority")) {
            Integer p = MobileAssistantStore.strictInt(payload, "priority");
            if (p == null || p < 0 || p > MobileAssistantStore.MAX_PRIORITY) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Invalid priority.");
            }
            priority = p;
        }

        String id = "rem_" + UUID.randomUUID().toString().replace("-", "").substring(0, 16);
        JSONObject record = new JSONObject();
        try {
            record.put("id", id);
            record.put("title", title);
            record.put("completed", false);
            record.put("priority", priority);
            record.put("createdAtMs", System.currentTimeMillis());
            if (notes != null) record.put("notes", notes);
            if (dueMs != null) {
                record.put("dueAtMs", dueMs);
                record.put("dueIso", MobileAssistantStore.formatEpochMsToIso(dueMs));
            }
        } catch (JSONException ignored) {
        }
        JSONArray list = store.loadReminders();
        list.put(record);
        store.saveReminders(list);

        if (dueMs != null && dueMs > System.currentTimeMillis()) {
            scheduleReminderNotification(context, id, title, dueMs);
        }
        JSONObject out = new JSONObject();
        try {
            out.put("reminder", record);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(out);
    }

    public static JSONObject completeReminder(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Reminders capability is turned off."
            );
        }
        String id = MobileAssistantStore.sanitizeText(payload, "id", 256);
        if (id == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Reminder id is required.");
        }
        boolean completed = payload == null || !payload.has("completed")
                || Boolean.TRUE.equals(MobileAssistantStore.strictBoolean(payload, "completed"));
        JSONArray list = store.loadReminders();
        JSONObject matched = null;
        for (int i = 0; i < list.length(); i++) {
            JSONObject obj = list.optJSONObject(i);
            if (obj != null && id.equals(obj.optString("id", ""))) {
                try {
                    obj.put("completed", completed);
                    matched = obj;
                } catch (JSONException ignored) {
                }
                break;
            }
        }
        if (matched == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_NOT_FOUND, "Reminder not found.");
        }
        store.saveReminders(list);
        if (completed) {
            cancelReminderNotification(context, id);
        }
        JSONObject out = new JSONObject();
        try {
            out.put("id", id);
            out.put("completed", completed);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(out);
    }

    public static JSONObject deleteReminder(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Reminders capability is turned off."
            );
        }
        String id = MobileAssistantStore.sanitizeText(payload, "id", 256);
        if (id == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Reminder id is required.");
        }
        JSONArray list = store.loadReminders();
        JSONArray kept = new JSONArray();
        boolean removed = false;
        for (int i = 0; i < list.length(); i++) {
            JSONObject obj = list.optJSONObject(i);
            if (obj == null) continue;
            if (id.equals(obj.optString("id", ""))) {
                removed = true;
            } else {
                kept.put(obj);
            }
        }
        if (!removed) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_NOT_FOUND, "Reminder not found.");
        }
        store.saveReminders(kept);
        cancelReminderNotification(context, id);
        JSONObject out = new JSONObject();
        try {
            out.put("id", id);
            out.put("deleted", true);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(out);
    }

    public static void scheduleReminderNotification(Context context, String id, String title, long dueAtMs) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return;
        PendingIntent pi = buildReminderPendingIntent(context, id, title);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, dueAtMs, pi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, dueAtMs, pi);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Failed scheduling reminder alert", t);
        }
    }

    public static void cancelReminderNotification(Context context, String id) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return;
        PendingIntent pi = buildReminderPendingIntent(context, id, "");
        am.cancel(pi);
        pi.cancel();
    }

    private static PendingIntent buildReminderPendingIntent(Context context, String id, String title) {
        Intent intent = new Intent(context, MobileAssistantAlarmReceiver.class);
        intent.setAction(MobileAssistantAlarmReceiver.ACTION_REMINDER_FIRE);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_REMINDER_ID, id);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_LABEL, title);
        return PendingIntent.getBroadcast(
                context,
                Math.abs(("rem:" + id).hashCode()),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }
}
