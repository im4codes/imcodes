package com.im.codes;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.ContentProviderOperation;
import android.content.ContentProviderResult;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.OperationApplicationException;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.RemoteException;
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
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure Android SDK {@link CalendarContract} CRUD + locally persisted reminders
 * with due-time {@link AlarmManager} notifications.
 */
public final class MobileAssistantCalendarHelper {
    private static final String TAG = "MobileAssistantCal";
    private static final long DEFAULT_SPAN_MS = 7L * 24L * 3600L * 1000L;
    private static final long MAX_SPAN_MS = 366L * 24L * 3600L * 1000L;
    private static final String OCCURRENCE_SEP = "@@";
    private static final String EXCEPTION_LOOKUP_SELECTION =
            CalendarContract.Events.ORIGINAL_ID + " = ? AND " + CalendarContract.Events.ORIGINAL_INSTANCE_TIME + " = ?";
    static final String DEEP_LINK_PREFIX = "IM.codes: ";
    private static final Pattern RFC5545_DURATION_PATTERN = Pattern.compile(
            "^P(?:(\\d+)W)?(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)S)?)?$",
            Pattern.CASE_INSENSITIVE
    );
    // Android CalendarContract.Events.DURATION also uses the RFC 2445 shorthand "P3600S".
    private static final Pattern ANDROID_SECONDS_DURATION_PATTERN = Pattern.compile(
            "^P(\\d+)S$",
            Pattern.CASE_INSENSITIVE
    );

    private MobileAssistantCalendarHelper() {}

    public static boolean hasCalendarReadPermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean hasCalendarWritePermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_CALENDAR)
                == PackageManager.PERMISSION_GRANTED;
    }

    static boolean isValidDeepLinkMarkerLine(@Nullable String line) {
        if (line == null || !line.startsWith(DEEP_LINK_PREFIX)) return false;
        String candidate = line.substring(DEEP_LINK_PREFIX.length());
        return MobileAssistantStore.normalizeDeepLinkUrl(candidate) != null;
    }

    /**
     * Strips only valid {@code IM.codes: <valid-url>} marker lines (preserving ordinary user
     * notes that happen to start with {@code IM.codes: }) and optionally appends a single
     * canonical deep-link line so repeated calendar updates remain idempotent.
     */
    static String upsertDeepLinkInDescription(@Nullable String existingDescription, @Nullable String url) {
        StringBuilder body = new StringBuilder();
        if (existingDescription != null && !existingDescription.isEmpty()) {
            String normalized = existingDescription.replace("\r\n", "\n").replace('\r', '\n');
            String[] lines = normalized.split("\n", -1);
            List<String> kept = new ArrayList<>();
            for (String line : lines) {
                if (isValidDeepLinkMarkerLine(line)) continue;
                kept.add(line);
            }
            while (!kept.isEmpty() && kept.get(kept.size() - 1).trim().isEmpty()) {
                kept.remove(kept.size() - 1);
            }
            for (int i = 0; i < kept.size(); i++) {
                if (i > 0) body.append('\n');
                body.append(kept.get(i));
            }
        }
        String validUrl = MobileAssistantStore.normalizeDeepLinkUrl(url);
        if (validUrl == null) {
            return body.toString();
        }
        if (body.length() == 0) {
            return DEEP_LINK_PREFIX + validUrl;
        }
        return body.toString() + "\n\n" + DEEP_LINK_PREFIX + validUrl;
    }

    @Nullable
    static String extractDeepLinkFromDescription(@Nullable String description) {
        if (description == null || description.isEmpty()) return null;
        String normalized = description.replace("\r\n", "\n").replace('\r', '\n');
        String[] lines = normalized.split("\n");
        for (String line : lines) {
            if (isValidDeepLinkMarkerLine(line)) {
                return line.substring(DEEP_LINK_PREFIX.length());
            }
        }
        return null;
    }

    @Nullable
    static String resolveReminderLaunchUrl(@Nullable JSONObject reminder) {
        if (reminder == null) return null;
        return MobileAssistantStore.sanitizeUrl(reminder, "url");
    }

    static final class ReminderLaunchSpec {
        final boolean isDeepLink;
        @Nullable final String uri;
        @Nullable final String scopedPackage;

        ReminderLaunchSpec(boolean isDeepLink, @Nullable String uri, @Nullable String scopedPackage) {
            this.isDeepLink = isDeepLink;
            this.uri = uri;
            this.scopedPackage = scopedPackage;
        }
    }

    static ReminderLaunchSpec planReminderLaunch(@Nullable String rawUrl, @Nullable String packageName) {
        String validUrl = MobileAssistantStore.normalizeDeepLinkUrl(rawUrl);
        if (validUrl != null) {
            String scopedPkg = validUrl.toLowerCase(java.util.Locale.US).startsWith("imcodes:")
                    ? packageName
                    : null;
            return new ReminderLaunchSpec(true, validUrl, scopedPkg);
        }
        return new ReminderLaunchSpec(false, null, packageName);
    }

    /**
     * Builds the tap-target Intent for reminder notifications. When a valid {@code imcodes:}
     * or {@code https:} deep link is present, launches {@code ACTION_VIEW}; for {@code imcodes:}
     * schemes the Intent is explicitly scoped to this app package.
     */
    static Intent buildReminderOpenIntent(Context context, @Nullable String rawUrl) {
        ReminderLaunchSpec spec = planReminderLaunch(rawUrl, context.getPackageName());
        if (spec.isDeepLink && spec.uri != null) {
            Intent viewIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(spec.uri));
            if (spec.scopedPackage != null) {
                viewIntent.setPackage(spec.scopedPackage);
            }
            viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_ACTIVITY_SINGLE_TOP
                    | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            return viewIntent;
        }
        return new Intent(context, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    // ── Calendar Events ──────────────────────────────────────────────────────

    public static JSONObject listEvents(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        return listEvents(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject listEvents(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before listing calendar events."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR, expectedScope, expectedGen)) {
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
                    if (notes != null && !notes.isEmpty()) {
                        item.put("notes", notes);
                        String deepLink = extractDeepLinkFromDescription(notes);
                        if (deepLink != null) item.put("url", deepLink);
                    }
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
        return createEvent(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject createEvent(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before creating calendar event."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR, expectedScope, expectedGen)) {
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
        String deepLinkUrl = null;
        if (payload.has("url") && !payload.isNull("url")) {
            deepLinkUrl = MobileAssistantStore.sanitizeUrl(payload, "url");
            if (deepLinkUrl == null) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_PAYLOAD,
                        "Invalid deep-link url."
                );
            }
        }
        // Without a deep link, preserve caller notes verbatim (legacy behavior).
        String descriptionToWrite = deepLinkUrl != null
                ? upsertDeepLinkInDescription(notes, deepLinkUrl)
                : (notes != null ? notes : "");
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
            if (!descriptionToWrite.isEmpty()) values.put(CalendarContract.Events.DESCRIPTION, descriptionToWrite);

            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return MobileAssistantStore.skipReportErrorResult(
                        MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                        "Account changed before inserting calendar event."
                );
            }
            ArrayList<ContentProviderOperation> ops = new ArrayList<>();
            ops.add(ContentProviderOperation.newInsert(CalendarContract.Events.CONTENT_URI)
                    .withValues(values)
                    .build());
            if (alarmOffsetMinutes != null) {
                ContentValues remVals = new ContentValues();
                remVals.put(CalendarContract.Reminders.MINUTES, Math.abs(alarmOffsetMinutes));
                remVals.put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT);
                ops.add(ContentProviderOperation.newInsert(CalendarContract.Reminders.CONTENT_URI)
                        .withValueBackReference(CalendarContract.Reminders.EVENT_ID, 0)
                        .withValues(remVals)
                        .build());
            }
            ContentProviderResult[] results = cr.applyBatch(CalendarContract.AUTHORITY, ops);
            if (results == null || results.length != ops.size() || results[0] == null || results[0].uri == null) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Insert failed.");
            }
            if (alarmOffsetMinutes != null && (results[1] == null || results[1].uri == null)) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Reminder insert failed.");
            }
            long eventId = ContentUris.parseId(results[0].uri);

            JSONObject eventObj = new JSONObject();
            eventObj.put("id", String.valueOf(eventId));
            eventObj.put("title", title);
            eventObj.put("startIso", MobileAssistantStore.formatEpochMsToIso(startMs));
            eventObj.put("endIso", MobileAssistantStore.formatEpochMsToIso(endMs));
            eventObj.put("startAtMs", startMs);
            eventObj.put("endAtMs", endMs);
            eventObj.put("allDay", allDayOpt);
            eventObj.put("calendarId", String.valueOf(calendarId));
            if (deepLinkUrl != null) eventObj.put("url", deepLinkUrl);
            JSONObject out = new JSONObject();
            out.put("event", eventObj);
            return MobileAssistantStore.okResult(out);
        } catch (Throwable t) {
            Log.w(TAG, "calendar.create_event failed", t);
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
        }
    }

    /** Pure-JVM testable validator for `calendar.update_event`. */
    public static final class CalendarUpdateSpec {
        public final String rawId;
        public final long eventId;
        @Nullable public final Long occurrenceStartMs;
        public final boolean isRecurringOccurrence;
        @Nullable public final String title;
        @Nullable public final Long startAtMs;
        @Nullable public final Long endAtMs;
        @Nullable public final Boolean allDay;
        @Nullable public final String location;
        @Nullable public final String notes;
        @Nullable public final String url;
        public final boolean clearUrl;
        @Nullable public final Integer alarmOffsetMinutes;

        CalendarUpdateSpec(
                String rawId,
                long eventId,
                @Nullable Long occurrenceStartMs,
                @Nullable String title,
                @Nullable Long startAtMs,
                @Nullable Long endAtMs,
                @Nullable Boolean allDay,
                @Nullable String location,
                @Nullable String notes,
                @Nullable String url,
                boolean clearUrl,
                @Nullable Integer alarmOffsetMinutes) {
            this.rawId = rawId;
            this.eventId = eventId;
            this.occurrenceStartMs = occurrenceStartMs;
            this.isRecurringOccurrence = occurrenceStartMs != null;
            this.title = title;
            this.startAtMs = startAtMs;
            this.endAtMs = endAtMs;
            this.allDay = allDay;
            this.location = location;
            this.notes = notes;
            this.url = url;
            this.clearUrl = clearUrl;
            this.alarmOffsetMinutes = alarmOffsetMinutes;
        }
    }

    /** Pure-JVM snapshot of a recurring master event and any existing exception row for an occurrence. */
    static final class CalendarMasterSnapshot {
        final String title;
        @Nullable final Long durationMs;
        @Nullable final Long instanceBeginMs;
        @Nullable final Long instanceEndMs;
        final boolean allDay;
        final String timezone;
        @Nullable final String location;
        @Nullable final String notes;
        @Nullable final Long existingExceptionEventId;

        CalendarMasterSnapshot(
                String title,
                @Nullable Long durationMs,
                boolean allDay,
                String timezone,
                @Nullable String location,
                @Nullable String notes,
                @Nullable Long existingExceptionEventId) {
            this(title, durationMs, null, null, allDay, timezone, location, notes, existingExceptionEventId);
        }

        CalendarMasterSnapshot(
                String title,
                @Nullable Long durationMs,
                @Nullable Long instanceBeginMs,
                @Nullable Long instanceEndMs,
                boolean allDay,
                String timezone,
                @Nullable String location,
                @Nullable String notes,
                @Nullable Long existingExceptionEventId) {
            this.title = title;
            this.durationMs = durationMs;
            this.instanceBeginMs = instanceBeginMs;
            this.instanceEndMs = instanceEndMs;
            this.allDay = allDay;
            this.timezone = timezone;
            this.location = location;
            this.notes = notes;
            this.existingExceptionEventId = existingExceptionEventId;
        }
    }

    /**
     * Parses a non-negative RFC 5545 / 2445 duration string (e.g. {@code PT1H}, {@code P3600S},
     * {@code P1D}, {@code P1W}, {@code PT1H30M}) into milliseconds. Returns {@code null} for
     * blank, negative, empty ({@code P}/{@code PT}), malformed, or overflowing inputs.
     */
    @Nullable
    static Long parseRfc5545DurationMs(@Nullable String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        Matcher androidSec = ANDROID_SECONDS_DURATION_PATTERN.matcher(trimmed);
        if (androidSec.matches()) {
            try {
                return Math.multiplyExact(Long.parseLong(androidSec.group(1)), 1_000L);
            } catch (NumberFormatException | ArithmeticException ignored) {
                return null;
            }
        }
        Matcher m = RFC5545_DURATION_PATTERN.matcher(trimmed);
        if (!m.matches()) return null;
        boolean hasComponent = false;
        long totalSeconds = 0L;
        long[] multipliers = { 7L * 86_400L, 86_400L, 3_600L, 60L, 1L };
        for (int i = 0; i < multipliers.length; i++) {
            String group = m.group(i + 1);
            if (group == null) continue;
            hasComponent = true;
            try {
                long value = Long.parseLong(group);
                long part = Math.multiplyExact(value, multipliers[i]);
                totalSeconds = Math.addExact(totalSeconds, part);
            } catch (NumberFormatException | ArithmeticException ignored) {
                return null;
            }
        }
        if (!hasComponent) return null;
        try {
            return Math.multiplyExact(totalSeconds, 1_000L);
        } catch (ArithmeticException ignored) {
            return null;
        }
    }

    /**
     * Resolves an occurrence's duration without ever coercing a null {@code DTEND} to zero.
     * Priority: (1) exact {@code CalendarContract.Instances} BEGIN/END span (DST-safe),
     * (2) RFC 5545 {@code Events.DURATION}, (3) non-null {@code DTSTART}/{@code DTEND} delta.
     */
    @Nullable
    static Long resolveMasterDurationMs(
            @Nullable Long instanceBeginMs,
            @Nullable Long instanceEndMs,
            @Nullable Long dtStartMs,
            @Nullable Long dtEndMs,
            @Nullable String rfcDuration) {
        if (instanceBeginMs != null && instanceEndMs != null && instanceEndMs >= instanceBeginMs) {
            return instanceEndMs - instanceBeginMs;
        }
        Long parsed = parseRfc5545DurationMs(rfcDuration);
        if (parsed != null) {
            return parsed;
        }
        if (dtStartMs != null && dtEndMs != null && dtEndMs >= dtStartMs) {
            return dtEndMs - dtStartMs;
        }
        return null;
    }

    enum OpKind {
        ASSERT_DESCRIPTION,
        ASSERT_NO_EXCEPTION,
        UPDATE_EVENT,
        ASSERT_EVENT_EXISTS,
        INSERT_EXCEPTION,
        DELETE_REMINDERS,
        INSERT_REMINDER
    }

    static final class DescriptionRead {
        enum Status { FOUND, NOT_FOUND, ERROR }
        final Status status;
        @Nullable final String value;

        private DescriptionRead(Status status, @Nullable String value) {
            this.status = status;
            this.value = value;
        }

        static DescriptionRead found(@Nullable String value) {
            return new DescriptionRead(Status.FOUND, value);
        }

        static DescriptionRead notFound() {
            return new DescriptionRead(Status.NOT_FOUND, null);
        }

        static DescriptionRead error() {
            return new DescriptionRead(Status.ERROR, null);
        }
    }

    static final class MasterLoadResult {
        enum Status { FOUND, NOT_FOUND, ERROR }
        final Status status;
        @Nullable final CalendarMasterSnapshot snapshot;

        private MasterLoadResult(Status status, @Nullable CalendarMasterSnapshot snapshot) {
            this.status = status;
            this.snapshot = snapshot;
        }

        static MasterLoadResult found(CalendarMasterSnapshot snapshot) {
            return new MasterLoadResult(Status.FOUND, snapshot);
        }

        static MasterLoadResult notFound() {
            return new MasterLoadResult(Status.NOT_FOUND, null);
        }

        static MasterLoadResult error() {
            return new MasterLoadResult(Status.ERROR, null);
        }
    }

    static boolean isInvalidUrlField(@Nullable JSONObject payload) {
        if (payload == null || !payload.has("url")) return false;
        Object rawUrl = payload.opt("url");
        if (rawUrl == null || rawUrl == JSONObject.NULL || "".equals(rawUrl)) return false;
        if (!(rawUrl instanceof String)) return true;
        return MobileAssistantStore.normalizeDeepLinkUrl((String) rawUrl) == null;
    }

    static final class PlannedOp {
        final OpKind kind;
        final long targetEventId;
        @Nullable final Long originalInstanceTime;
        final int backRefOpIndex;
        final int expectedCount;
        @Nullable final String title;
        @Nullable final Long startAtMs;
        @Nullable final Long endAtMs;
        @Nullable final Boolean allDay;
        @Nullable final String timezone;
        @Nullable final String location;
        @Nullable final String notes;
        @Nullable final Integer alarmMinutes;

        PlannedOp(
                OpKind kind,
                long targetEventId,
                @Nullable Long originalInstanceTime,
                int backRefOpIndex,
                int expectedCount,
                @Nullable String title,
                @Nullable Long startAtMs,
                @Nullable Long endAtMs,
                @Nullable Boolean allDay,
                @Nullable String timezone,
                @Nullable String location,
                @Nullable String notes,
                @Nullable Integer alarmMinutes) {
            this.kind = kind;
            this.targetEventId = targetEventId;
            this.originalInstanceTime = originalInstanceTime;
            this.backRefOpIndex = backRefOpIndex;
            this.expectedCount = expectedCount;
            this.title = title;
            this.startAtMs = startAtMs;
            this.endAtMs = endAtMs;
            this.allDay = allDay;
            this.timezone = timezone;
            this.location = location;
            this.notes = notes;
            this.alarmMinutes = alarmMinutes;
        }

        boolean hasEventFields() {
            return title != null || startAtMs != null || endAtMs != null
                    || allDay != null || location != null || notes != null;
        }
    }

    static final class BatchOpResult {
        final boolean hasUri;
        final int count;

        BatchOpResult(boolean hasUri, int count) {
            this.hasUri = hasUri;
            this.count = count;
        }
    }

    static final class UpdateBatchResult {
        final boolean ok;
        @Nullable final String errorCode;
        @Nullable final String errorMessage;

        private UpdateBatchResult(boolean ok, @Nullable String errorCode, @Nullable String errorMessage) {
            this.ok = ok;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }

        static UpdateBatchResult success() {
            return new UpdateBatchResult(true, null, null);
        }

        static UpdateBatchResult fail(String errorCode, String errorMessage) {
            return new UpdateBatchResult(false, errorCode, errorMessage);
        }
    }

    interface BatchRunner {
        BatchOpResult[] apply(List<PlannedOp> ops) throws Exception;
    }

    @Nullable
    static List<PlannedOp> planEventUpdate(CalendarUpdateSpec spec, @Nullable CalendarMasterSnapshot master) {
        return planEventUpdate(spec, master, null);
    }

    @Nullable
    static List<PlannedOp> planEventUpdate(
            CalendarUpdateSpec spec,
            @Nullable CalendarMasterSnapshot master,
            @Nullable String existingDescription) {
        boolean hasNotesOrUrl = spec.notes != null || spec.url != null || spec.clearUrl;
        boolean hasEventFields = spec.title != null || spec.startAtMs != null || spec.endAtMs != null
                || spec.allDay != null || spec.location != null || hasNotesOrUrl;
        List<PlannedOp> ops = new ArrayList<>();

        if (spec.isRecurringOccurrence) {
            if (master == null) {
                return Collections.emptyList();
            }
            if (master.existingExceptionEventId != null) {
                // Update ONLY the existing exception row — never touch the master series.
                long excId = master.existingExceptionEventId;
                String mergedNotes = null;
                if (hasNotesOrUrl) {
                    ops.add(new PlannedOp(
                            OpKind.ASSERT_DESCRIPTION,
                            excId, null, -1, 1,
                            null, null, null, null, null, null, existingDescription, null
                    ));
                    mergedNotes = mergeDescriptionForUpdate(existingDescription, spec);
                }
                ops.add(new PlannedOp(
                        hasEventFields ? OpKind.UPDATE_EVENT : OpKind.ASSERT_EVENT_EXISTS,
                        excId, null, -1, 1,
                        spec.title, spec.startAtMs, spec.endAtMs, spec.allDay, null, spec.location, mergedNotes, null
                ));
                if (spec.alarmOffsetMinutes != null) {
                    ops.add(new PlannedOp(OpKind.DELETE_REMINDERS, excId, null, -1, 0,
                            null, null, null, null, null, null, null, null));
                    ops.add(new PlannedOp(OpKind.INSERT_REMINDER, excId, null, -1, 0,
                            null, null, null, null, null, null, null, Math.abs(spec.alarmOffsetMinutes)));
                }
                return ops;
            }
            // Insert a dedicated exception event for this single occurrence only.
            long effectiveStart = spec.startAtMs != null ? spec.startAtMs : spec.occurrenceStartMs;
            long effectiveEnd;
            if (spec.endAtMs != null) {
                effectiveEnd = spec.endAtMs;
            } else if (spec.startAtMs == null
                    && master.instanceBeginMs != null
                    && master.instanceEndMs != null
                    && master.instanceEndMs >= master.instanceBeginMs) {
                // Preserve exact CalendarContract.Instances end timestamp (handles DST shifts).
                effectiveStart = master.instanceBeginMs;
                effectiveEnd = master.instanceEndMs;
            } else if (master.durationMs != null) {
                effectiveEnd = effectiveStart + master.durationMs;
            } else {
                // Refuse to write a zero-length exception when duration cannot be resolved.
                return null;
            }
            if (effectiveEnd < effectiveStart) {
                return null;
            }
            String effectiveTitle = spec.title != null ? spec.title : master.title;
            boolean effectiveAllDay = spec.allDay != null ? spec.allDay : master.allDay;
            String effectiveLocation = spec.location != null ? spec.location : master.location;
            String effectiveNotes = master.notes;
            // Guard against concurrent first-exception inserts for the same recurring occurrence.
            ops.add(new PlannedOp(
                    OpKind.ASSERT_NO_EXCEPTION,
                    spec.eventId,
                    spec.occurrenceStartMs,
                    -1,
                    0,
                    null, null, null, null, null, null, null, null
            ));
            if (hasNotesOrUrl) {
                ops.add(new PlannedOp(
                        OpKind.ASSERT_DESCRIPTION,
                        spec.eventId, null, -1, 1,
                        null, null, null, null, null, null, master.notes, null
                ));
                effectiveNotes = mergeDescriptionForUpdate(master.notes, spec);
            }
            int excOpIndex = ops.size();
            ops.add(new PlannedOp(
                    OpKind.INSERT_EXCEPTION,
                    spec.eventId,
                    spec.occurrenceStartMs,
                    -1,
                    0,
                    effectiveTitle,
                    effectiveStart,
                    effectiveEnd,
                    effectiveAllDay,
                    master.timezone,
                    effectiveLocation,
                    effectiveNotes,
                    null
            ));
            if (spec.alarmOffsetMinutes != null) {
                ops.add(new PlannedOp(
                        OpKind.INSERT_REMINDER,
                        -1L,
                        null,
                        excOpIndex, // Attach reminder to the newly created exception row, never the master event.
                        0,
                        null, null, null, null, null, null, null,
                        Math.abs(spec.alarmOffsetMinutes)
                ));
            }
            return ops;
        }

        // Non-recurring event: optional optimistic description assertion + atomic update + reminder replacement.
        String mergedNotes = null;
        if (hasNotesOrUrl) {
            ops.add(new PlannedOp(
                    OpKind.ASSERT_DESCRIPTION,
                    spec.eventId, null, -1, 1,
                    null, null, null, null, null, null, existingDescription, null
            ));
            mergedNotes = mergeDescriptionForUpdate(existingDescription, spec);
        }
        ops.add(new PlannedOp(
                hasEventFields ? OpKind.UPDATE_EVENT : OpKind.ASSERT_EVENT_EXISTS,
                spec.eventId, null, -1, 1,
                spec.title, spec.startAtMs, spec.endAtMs, spec.allDay, null, spec.location, mergedNotes, null
        ));
        if (spec.alarmOffsetMinutes != null) {
            ops.add(new PlannedOp(OpKind.DELETE_REMINDERS, spec.eventId, null, -1, 0,
                    null, null, null, null, null, null, null, null));
            ops.add(new PlannedOp(OpKind.INSERT_REMINDER, spec.eventId, null, -1, 0,
                    null, null, null, null, null, null, null, Math.abs(spec.alarmOffsetMinutes)));
        }
        return ops;
    }

    static UpdateBatchResult executeUpdatePlan(List<PlannedOp> ops, BatchRunner runner) {
        if (ops.isEmpty()) {
            return UpdateBatchResult.fail(MobileAssistantStore.ERROR_NOT_FOUND, "Event not found.");
        }
        boolean hasDescriptionAssert = false;
        boolean hasExceptionAssert = false;
        for (PlannedOp op : ops) {
            if (op.kind == OpKind.ASSERT_DESCRIPTION) {
                hasDescriptionAssert = true;
            } else if (op.kind == OpKind.ASSERT_NO_EXCEPTION) {
                hasExceptionAssert = true;
            }
        }
        BatchOpResult[] results;
        try {
            results = runner.apply(ops);
        } catch (OperationApplicationException e) {
            if (hasExceptionAssert && hasDescriptionAssert) {
                return UpdateBatchResult.fail(
                        MobileAssistantStore.ERROR_EXECUTION_FAILED,
                        "Calendar event or occurrence exception changed concurrently."
                );
            }
            if (hasExceptionAssert) {
                return UpdateBatchResult.fail(
                        MobileAssistantStore.ERROR_EXECUTION_FAILED,
                        "Calendar occurrence exception changed concurrently."
                );
            }
            if (hasDescriptionAssert) {
                return UpdateBatchResult.fail(
                        MobileAssistantStore.ERROR_EXECUTION_FAILED,
                        "Calendar event description changed concurrently."
                );
            }
            return UpdateBatchResult.fail(MobileAssistantStore.ERROR_NOT_FOUND, "Event update rolled back.");
        } catch (Throwable t) {
            return UpdateBatchResult.fail(
                    MobileAssistantStore.ERROR_EXECUTION_FAILED,
                    t.getMessage() != null ? t.getMessage() : "Calendar batch update failed."
            );
        }
        if (results == null || results.length != ops.size()) {
            return UpdateBatchResult.fail(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Calendar batch returned incomplete results.");
        }
        for (int i = 0; i < ops.size(); i++) {
            PlannedOp op = ops.get(i);
            BatchOpResult res = results[i];
            if (res == null) {
                return UpdateBatchResult.fail(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Calendar batch step returned null result.");
            }
            if (op.kind == OpKind.ASSERT_NO_EXCEPTION) {
                if (res.count != op.expectedCount) {
                    return UpdateBatchResult.fail(
                            MobileAssistantStore.ERROR_EXECUTION_FAILED,
                            "Calendar occurrence exception changed concurrently."
                    );
                }
            } else if (op.kind == OpKind.ASSERT_DESCRIPTION) {
                if (res.count < op.expectedCount) {
                    return UpdateBatchResult.fail(
                            MobileAssistantStore.ERROR_EXECUTION_FAILED,
                            "Calendar event description changed concurrently."
                    );
                }
            } else if (op.kind == OpKind.UPDATE_EVENT || op.kind == OpKind.ASSERT_EVENT_EXISTS) {
                if (res.count < op.expectedCount) {
                    return UpdateBatchResult.fail(MobileAssistantStore.ERROR_NOT_FOUND, "Event not found.");
                }
            } else if (op.kind == OpKind.INSERT_EXCEPTION || op.kind == OpKind.INSERT_REMINDER) {
                if (!res.hasUri) {
                    return UpdateBatchResult.fail(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Calendar batch insert returned null URI.");
                }
            }
        }
        return UpdateBatchResult.success();
    }

    @Nullable
    public static CalendarUpdateSpec validateEventUpdate(@Nullable JSONObject payload) {
        if (payload == null) return null;
        String rawId = MobileAssistantStore.sanitizeText(payload, "id", 256);
        if (rawId == null) return null;
        String baseIdStr = rawId;
        Long occurrenceStartMs = null;
        int sepIdx = rawId.indexOf(OCCURRENCE_SEP);
        if (sepIdx >= 0) {
            if (sepIdx == 0 || rawId.indexOf(OCCURRENCE_SEP, sepIdx + OCCURRENCE_SEP.length()) >= 0) {
                return null;
            }
            baseIdStr = rawId.substring(0, sepIdx);
            String occStr = rawId.substring(sepIdx + OCCURRENCE_SEP.length());
            try {
                occurrenceStartMs = Long.parseLong(occStr);
            } catch (NumberFormatException ignored) {
                return null;
            }
            if (occurrenceStartMs <= 0L) return null;
        }
        long eventId;
        try {
            eventId = Long.parseLong(baseIdStr);
        } catch (NumberFormatException ignored) {
            return null;
        }
        if (eventId <= 0L) return null;

        boolean hasField = false;
        String title = null;
        if (payload.has("title") && !payload.isNull("title")) {
            title = MobileAssistantStore.sanitizeText(payload, "title", MobileAssistantStore.MAX_TITLE_CHARS);
            if (title == null) return null;
            hasField = true;
        }
        Long startMs = null;
        if (payload.has("startIso") && !payload.isNull("startIso")) {
            startMs = MobileAssistantStore.parseIsoToEpochMs(payload.optString("startIso", null));
            if (startMs == null) return null;
            hasField = true;
        } else if (payload.has("startAtMs") && !payload.isNull("startAtMs")) {
            startMs = MobileAssistantStore.strictLong(payload, "startAtMs");
            if (startMs == null || startMs <= 0L) return null;
            hasField = true;
        }
        Long endMs = null;
        if (payload.has("endIso") && !payload.isNull("endIso")) {
            endMs = MobileAssistantStore.parseIsoToEpochMs(payload.optString("endIso", null));
            if (endMs == null) return null;
            hasField = true;
        } else if (payload.has("endAtMs") && !payload.isNull("endAtMs")) {
            endMs = MobileAssistantStore.strictLong(payload, "endAtMs");
            if (endMs == null || endMs <= 0L) return null;
            hasField = true;
        }
        if (startMs != null && endMs != null && endMs < startMs) return null;

        Boolean allDay = null;
        if (payload.has("allDay") && !payload.isNull("allDay")) {
            allDay = MobileAssistantStore.strictBoolean(payload, "allDay");
            if (allDay == null) return null;
            hasField = true;
        }
        String location = null;
        if (payload.has("location") && !payload.isNull("location")) {
            location = MobileAssistantStore.sanitizeText(payload, "location", MobileAssistantStore.MAX_LOCATION_CHARS);
            if (location == null) return null;
            hasField = true;
        }
        String notes = null;
        if (payload.has("notes") && !payload.isNull("notes")) {
            notes = MobileAssistantStore.sanitizeText(payload, "notes", MobileAssistantStore.MAX_NOTES_CHARS);
            if (notes == null) return null;
            hasField = true;
        }
        String url = null;
        boolean clearUrl = false;
        if (payload.has("url")) {
            Object rawUrl = payload.opt("url");
            if (rawUrl == null || rawUrl == JSONObject.NULL || "".equals(rawUrl)) {
                clearUrl = true;
                hasField = true;
            } else if (rawUrl instanceof String) {
                url = MobileAssistantStore.normalizeDeepLinkUrl((String) rawUrl);
                if (url == null) return null;
                hasField = true;
            } else {
                return null;
            }
        }
        Integer alarmOffsetMinutes = null;
        if (payload.has("alarmOffsetMinutes") && !payload.isNull("alarmOffsetMinutes")) {
            alarmOffsetMinutes = MobileAssistantStore.strictInt(payload, "alarmOffsetMinutes");
            if (alarmOffsetMinutes == null || alarmOffsetMinutes < -10_080 || alarmOffsetMinutes > 10_080) return null;
            hasField = true;
        }
        if (!hasField) return null;
        return new CalendarUpdateSpec(rawId, eventId, occurrenceStartMs, title, startMs, endMs, allDay, location, notes, url, clearUrl, alarmOffsetMinutes);
    }

    private static String mergeDescriptionForUpdate(@Nullable String existingDescription, CalendarUpdateSpec spec) {
        String baseBody = spec.notes != null ? spec.notes : existingDescription;
        String targetUrl;
        if (spec.clearUrl) {
            targetUrl = null;
        } else if (spec.url != null) {
            targetUrl = spec.url;
        } else {
            targetUrl = extractDeepLinkFromDescription(existingDescription);
        }
        return upsertDeepLinkInDescription(baseBody, targetUrl);
    }

    static DescriptionRead loadEventDescription(ContentResolver cr, long eventId) {
        Uri uri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId);
        try (Cursor c = cr.query(uri, new String[]{ CalendarContract.Events.DESCRIPTION }, null, null, null)) {
            if (c == null) {
                return DescriptionRead.error();
            }
            if (!c.moveToFirst()) {
                return DescriptionRead.notFound();
            }
            return DescriptionRead.found(c.isNull(0) ? null : c.getString(0));
        } catch (Throwable t) {
            Log.w(TAG, "Failed reading event description", t);
            return DescriptionRead.error();
        }
    }

    private static MasterLoadResult loadMasterSnapshot(ContentResolver cr, long masterEventId, long occurrenceStartMs) {
        Long existingExceptionId = null;
        try (Cursor excCursor = cr.query(
                CalendarContract.Events.CONTENT_URI,
                new String[]{ CalendarContract.Events._ID },
                EXCEPTION_LOOKUP_SELECTION,
                new String[]{ String.valueOf(masterEventId), String.valueOf(occurrenceStartMs) },
                null)) {
            if (excCursor == null) {
                return MasterLoadResult.error();
            }
            if (excCursor.moveToFirst()) {
                existingExceptionId = excCursor.getLong(0);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Failed querying existing exception row", t);
            return MasterLoadResult.error();
        }
        Long instanceBeginMs = null;
        Long instanceEndMs = null;
        Uri.Builder instBuilder = CalendarContract.Instances.CONTENT_URI.buildUpon();
        ContentUris.appendId(instBuilder, occurrenceStartMs - 1_000L);
        ContentUris.appendId(instBuilder, occurrenceStartMs + 1_000L);
        try (Cursor instCursor = cr.query(
                instBuilder.build(),
                new String[]{
                        CalendarContract.Instances.BEGIN,
                        CalendarContract.Instances.END,
                },
                CalendarContract.Instances.EVENT_ID + " = ? AND " + CalendarContract.Instances.BEGIN + " = ?",
                new String[]{ String.valueOf(masterEventId), String.valueOf(occurrenceStartMs) },
                null)) {
            if (instCursor == null) {
                return MasterLoadResult.error();
            }
            if (instCursor.moveToFirst() && !instCursor.isNull(0) && !instCursor.isNull(1)) {
                instanceBeginMs = instCursor.getLong(0);
                instanceEndMs = instCursor.getLong(1);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Failed querying calendar instance span", t);
            return MasterLoadResult.error();
        }
        Uri masterUri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, masterEventId);
        try (Cursor c = cr.query(
                masterUri,
                new String[]{
                        CalendarContract.Events.TITLE,
                        CalendarContract.Events.DTSTART,
                        CalendarContract.Events.DTEND,
                        CalendarContract.Events.DURATION,
                        CalendarContract.Events.ALL_DAY,
                        CalendarContract.Events.EVENT_TIMEZONE,
                        CalendarContract.Events.EVENT_LOCATION,
                        CalendarContract.Events.DESCRIPTION,
                },
                null,
                null,
                null)) {
            if (c == null) {
                return MasterLoadResult.error();
            }
            if (!c.moveToFirst()) {
                return MasterLoadResult.notFound();
            }
            String title = c.getString(0) != null ? c.getString(0) : "";
            Long dtStart = c.isNull(1) ? null : c.getLong(1);
            Long dtEnd = c.isNull(2) ? null : c.getLong(2);
            String rfcDuration = c.isNull(3) ? null : c.getString(3);
            boolean allDay = c.getInt(4) == 1;
            String tz = c.getString(5) != null && !c.getString(5).isEmpty() ? c.getString(5) : TimeZone.getDefault().getID();
            String location = c.isNull(6) ? null : c.getString(6);
            String notes = c.isNull(7) ? null : c.getString(7);
            Long resolvedDurationMs = resolveMasterDurationMs(instanceBeginMs, instanceEndMs, dtStart, dtEnd, rfcDuration);
            return MasterLoadResult.found(new CalendarMasterSnapshot(
                    title,
                    resolvedDurationMs,
                    instanceBeginMs,
                    instanceEndMs,
                    allDay,
                    tz,
                    location,
                    notes,
                    existingExceptionId
            ));
        } catch (Throwable t) {
            Log.w(TAG, "Failed querying master calendar event", t);
            return MasterLoadResult.error();
        }
    }

    private static ArrayList<ContentProviderOperation> toAndroidOperations(List<PlannedOp> ops) {
        ArrayList<ContentProviderOperation> cpOps = new ArrayList<>(ops.size());
        for (PlannedOp op : ops) {
            switch (op.kind) {
                case ASSERT_DESCRIPTION: {
                    Uri eventUri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, op.targetEventId);
                    ContentProviderOperation.Builder builder = ContentProviderOperation.newAssertQuery(eventUri)
                            .withExpectedCount(op.expectedCount);
                    if (op.notes == null) {
                        builder.withSelection(CalendarContract.Events.DESCRIPTION + " IS NULL", null);
                    } else {
                        builder.withSelection(CalendarContract.Events.DESCRIPTION + " = ?", new String[]{ op.notes });
                    }
                    cpOps.add(builder.build());
                    break;
                }
                case ASSERT_NO_EXCEPTION: {
                    cpOps.add(ContentProviderOperation.newAssertQuery(CalendarContract.Events.CONTENT_URI)
                            .withSelection(
                                    EXCEPTION_LOOKUP_SELECTION,
                                    new String[]{ String.valueOf(op.targetEventId), String.valueOf(op.originalInstanceTime) }
                            )
                            .withExpectedCount(op.expectedCount)
                            .build());
                    break;
                }
                case UPDATE_EVENT: {
                    Uri eventUri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, op.targetEventId);
                    ContentValues values = new ContentValues();
                    if (op.title != null) values.put(CalendarContract.Events.TITLE, op.title);
                    if (op.startAtMs != null) values.put(CalendarContract.Events.DTSTART, op.startAtMs);
                    if (op.endAtMs != null) values.put(CalendarContract.Events.DTEND, op.endAtMs);
                    if (op.allDay != null) values.put(CalendarContract.Events.ALL_DAY, op.allDay ? 1 : 0);
                    if (op.location != null) values.put(CalendarContract.Events.EVENT_LOCATION, op.location);
                    if (op.notes != null) values.put(CalendarContract.Events.DESCRIPTION, op.notes);
                    cpOps.add(ContentProviderOperation.newUpdate(eventUri)
                            .withValues(values)
                            .withExpectedCount(op.expectedCount)
                            .build());
                    break;
                }
                case ASSERT_EVENT_EXISTS: {
                    Uri eventUri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, op.targetEventId);
                    cpOps.add(ContentProviderOperation.newAssertQuery(eventUri)
                            .withExpectedCount(op.expectedCount)
                            .build());
                    break;
                }
                case INSERT_EXCEPTION: {
                    Uri excUri = Uri.withAppendedPath(CalendarContract.Events.CONTENT_EXCEPTION_URI, String.valueOf(op.targetEventId));
                    ContentValues values = new ContentValues();
                    values.put(CalendarContract.Events.ORIGINAL_INSTANCE_TIME, op.originalInstanceTime);
                    values.put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CONFIRMED);
                    if (op.title != null) values.put(CalendarContract.Events.TITLE, op.title);
                    if (op.startAtMs != null) values.put(CalendarContract.Events.DTSTART, op.startAtMs);
                    if (op.endAtMs != null) values.put(CalendarContract.Events.DTEND, op.endAtMs);
                    if (op.allDay != null) values.put(CalendarContract.Events.ALL_DAY, op.allDay ? 1 : 0);
                    if (op.timezone != null) values.put(CalendarContract.Events.EVENT_TIMEZONE, op.timezone);
                    if (op.location != null) values.put(CalendarContract.Events.EVENT_LOCATION, op.location);
                    if (op.notes != null) values.put(CalendarContract.Events.DESCRIPTION, op.notes);
                    cpOps.add(ContentProviderOperation.newInsert(excUri)
                            .withValues(values)
                            .build());
                    break;
                }
                case DELETE_REMINDERS: {
                    cpOps.add(ContentProviderOperation.newDelete(CalendarContract.Reminders.CONTENT_URI)
                            .withSelection(CalendarContract.Reminders.EVENT_ID + " = ?", new String[]{ String.valueOf(op.targetEventId) })
                            .build());
                    break;
                }
                case INSERT_REMINDER: {
                    ContentValues remVals = new ContentValues();
                    remVals.put(CalendarContract.Reminders.MINUTES, op.alarmMinutes != null ? op.alarmMinutes : 0);
                    remVals.put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT);
                    ContentProviderOperation.Builder builder = ContentProviderOperation.newInsert(CalendarContract.Reminders.CONTENT_URI)
                            .withValues(remVals);
                    if (op.backRefOpIndex >= 0) {
                        builder.withValueBackReference(CalendarContract.Reminders.EVENT_ID, op.backRefOpIndex);
                    } else {
                        remVals.put(CalendarContract.Reminders.EVENT_ID, op.targetEventId);
                        builder.withValues(remVals);
                    }
                    cpOps.add(builder.build());
                    break;
                }
            }
        }
        return cpOps;
    }

    public static JSONObject updateEvent(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        return updateEvent(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject updateEvent(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before updating calendar event."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR, expectedScope, expectedGen)) {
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
        CalendarUpdateSpec spec = validateEventUpdate(payload);
        if (spec == null) {
            if (isInvalidUrlField(payload)) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_PAYLOAD,
                        "Invalid deep-link url."
                );
            }
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_INVALID_REQUEST,
                    "Valid event id and at least one updatable field are required."
            );
        }
        try {
            ContentResolver cr = context.getContentResolver();
            CalendarMasterSnapshot master = null;
            if (spec.isRecurringOccurrence) {
                MasterLoadResult masterLoad = loadMasterSnapshot(cr, spec.eventId, spec.occurrenceStartMs);
                if (masterLoad.status == MasterLoadResult.Status.ERROR) {
                    return MobileAssistantStore.errorResult(
                            MobileAssistantStore.ERROR_EXECUTION_FAILED,
                            "Unable to read recurring calendar event snapshot."
                    );
                }
                if (masterLoad.status == MasterLoadResult.Status.NOT_FOUND) {
                    return MobileAssistantStore.errorResult(
                            MobileAssistantStore.ERROR_NOT_FOUND,
                            "Event not found."
                    );
                }
                master = masterLoad.snapshot;
            }
            boolean needExistingDesc = spec.notes != null || spec.url != null || spec.clearUrl;
            String existingDescription = null;
            if (needExistingDesc) {
                Long descTargetId = null;
                if (spec.isRecurringOccurrence && master != null && master.existingExceptionEventId != null) {
                    descTargetId = master.existingExceptionEventId;
                } else if (!spec.isRecurringOccurrence) {
                    descTargetId = spec.eventId;
                }
                if (descTargetId != null) {
                    DescriptionRead read = loadEventDescription(cr, descTargetId);
                    if (read.status == DescriptionRead.Status.ERROR) {
                        return MobileAssistantStore.errorResult(
                                MobileAssistantStore.ERROR_EXECUTION_FAILED,
                                "Unable to read existing event description."
                        );
                    }
                    if (read.status == DescriptionRead.Status.NOT_FOUND) {
                        return MobileAssistantStore.errorResult(
                                MobileAssistantStore.ERROR_NOT_FOUND,
                                "Event not found."
                        );
                    }
                    existingDescription = read.value;
                }
            }
            List<PlannedOp> plan = planEventUpdate(spec, master, existingDescription);
            if (plan == null) {
                return MobileAssistantStore.errorResult(
                        MobileAssistantStore.ERROR_INVALID_REQUEST,
                        "Unable to resolve recurring occurrence duration or invalid time range."
                );
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return MobileAssistantStore.skipReportErrorResult(
                        MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                        "Account changed before applying calendar update."
                );
            }
            UpdateBatchResult batchResult = executeUpdatePlan(plan, ops -> {
                ContentProviderResult[] raw = cr.applyBatch(CalendarContract.AUTHORITY, toAndroidOperations(ops));
                if (raw == null) return null;
                BatchOpResult[] mapped = new BatchOpResult[raw.length];
                for (int i = 0; i < raw.length; i++) {
                    mapped[i] = raw[i] == null
                            ? null
                            : new BatchOpResult(raw[i].uri != null, raw[i].count != null ? raw[i].count : 0);
                }
                return mapped;
            });
            if (!batchResult.ok) {
                return MobileAssistantStore.errorResult(batchResult.errorCode, batchResult.errorMessage);
            }

            JSONObject eventObj = new JSONObject();
            eventObj.put("id", spec.rawId);
            if (spec.isRecurringOccurrence) eventObj.put("isRecurring", true);
            if (spec.title != null) eventObj.put("title", spec.title);
            if (spec.startAtMs != null) {
                eventObj.put("startAtMs", spec.startAtMs);
                eventObj.put("startIso", MobileAssistantStore.formatEpochMsToIso(spec.startAtMs));
            }
            if (spec.endAtMs != null) {
                eventObj.put("endAtMs", spec.endAtMs);
                eventObj.put("endIso", MobileAssistantStore.formatEpochMsToIso(spec.endAtMs));
            }
            if (spec.allDay != null) eventObj.put("allDay", spec.allDay);
            if (spec.location != null) eventObj.put("location", spec.location);
            if (spec.notes != null) eventObj.put("notes", spec.notes);
            if (spec.clearUrl) {
                eventObj.put("url", "");
            } else if (spec.url != null) {
                eventObj.put("url", spec.url);
            }
            JSONObject out = new JSONObject();
            out.put("event", eventObj);
            out.put("updated", true);
            return MobileAssistantStore.okResult(out);
        } catch (Throwable t) {
            Log.w(TAG, "calendar.update_event failed", t);
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
        }
    }

    public static JSONObject deleteEvent(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        return deleteEvent(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject deleteEvent(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before deleting calendar event."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR, expectedScope, expectedGen)) {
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
        return listReminders(store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject listReminders(
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before listing reminders."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Reminders capability is turned off."
            );
        }
        boolean includeCompleted = payload != null
                && Boolean.TRUE.equals(MobileAssistantStore.strictBoolean(payload, "includeCompleted"));
        int limit = MobileAssistantStore.clampListLimit(payload);
        JSONArray stored = store.loadRemindersForScope(expectedScope);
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
        return createReminder(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject createReminder(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before creating reminder."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, expectedScope, expectedGen)) {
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
        String deepLinkUrl = null;
        if (payload != null && payload.has("url") && !payload.isNull("url")) {
            deepLinkUrl = MobileAssistantStore.sanitizeUrl(payload, "url");
            if (deepLinkUrl == null) {
                return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_PAYLOAD, "Invalid deep-link url.");
            }
        }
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
            record.put("accountScope", expectedScope);
            record.put("createdAtMs", System.currentTimeMillis());
            if (notes != null) record.put("notes", notes);
            if (deepLinkUrl != null) record.put("url", deepLinkUrl);
            if (dueMs != null) {
                record.put("dueAtMs", dueMs);
                record.put("dueIso", MobileAssistantStore.formatEpochMsToIso(dueMs));
            }
        } catch (JSONException ignored) {
        }
        final boolean[] capacityExceeded = { false };
        MobileAssistantStore.MutationResult mutation = store.mutateRemindersScoped(expectedScope, expectedGen, current -> {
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
                    "Account changed while creating reminder."
            );
        }
        if (capacityExceeded[0]) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_LIMIT_REACHED,
                    "Maximum reminder limit (200) reached."
            );
        }

        if (dueMs != null && dueMs > System.currentTimeMillis() && store.isAccountMatching(expectedScope, expectedGen)) {
            scheduleReminderNotification(context, id, title, dueMs, expectedScope, deepLinkUrl);
        }
        JSONObject out = new JSONObject();
        try {
            out.put("reminder", record);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(out);
    }

    public static JSONObject completeReminder(Context context, MobileAssistantStore store, @Nullable JSONObject payload) {
        return completeReminder(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject completeReminder(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before completing reminder."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, expectedScope, expectedGen)) {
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
        final boolean[] found = { false };
        MobileAssistantStore.MutationResult mutation = store.mutateRemindersScoped(expectedScope, expectedGen, list -> {
            for (int i = 0; i < list.length(); i++) {
                JSONObject obj = list.optJSONObject(i);
                if (obj != null && id.equals(obj.optString("id", ""))) {
                    try {
                        obj.put("completed", completed);
                        found[0] = true;
                    } catch (JSONException ignored) {
                    }
                    break;
                }
            }
            return found[0] ? list : null;
        });
        if (mutation.scopeMismatch) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed while completing reminder."
            );
        }
        if (!found[0]) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_NOT_FOUND, "Reminder not found.");
        }
        if (completed && store.isAccountMatching(expectedScope, expectedGen)) {
            cancelReminderNotification(context, id, expectedScope);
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
        return deleteReminder(context, store, payload, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject deleteReminder(
            Context context,
            MobileAssistantStore store,
            @Nullable JSONObject payload,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before deleting reminder."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Reminders capability is turned off."
            );
        }
        String id = MobileAssistantStore.sanitizeText(payload, "id", 256);
        if (id == null) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_INVALID_REQUEST, "Reminder id is required.");
        }
        final boolean[] removed = { false };
        MobileAssistantStore.MutationResult mutation = store.mutateRemindersScoped(expectedScope, expectedGen, list -> {
            JSONArray kept = new JSONArray();
            for (int i = 0; i < list.length(); i++) {
                JSONObject obj = list.optJSONObject(i);
                if (obj == null) continue;
                if (id.equals(obj.optString("id", ""))) {
                    removed[0] = true;
                } else {
                    kept.put(obj);
                }
            }
            return removed[0] ? kept : null;
        });
        if (mutation.scopeMismatch) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed while deleting reminder."
            );
        }
        if (!removed[0]) {
            return MobileAssistantStore.errorResult(MobileAssistantStore.ERROR_NOT_FOUND, "Reminder not found.");
        }
        if (store.isAccountMatching(expectedScope, expectedGen)) {
            cancelReminderNotification(context, id, expectedScope);
        }
        JSONObject out = new JSONObject();
        try {
            out.put("id", id);
            out.put("deleted", true);
        } catch (JSONException ignored) {
        }
        return MobileAssistantStore.okResult(out);
    }

    public static void cancelScheduledRemindersForScope(Context context, @Nullable String scopeKey) {
        if (scopeKey == null || scopeKey.isEmpty()) return;
        MobileAssistantStore store = new MobileAssistantStore(context);
        JSONArray reminders = store.loadRemindersForScope(scopeKey);
        for (int i = 0; i < reminders.length(); i++) {
            JSONObject rem = reminders.optJSONObject(i);
            if (rem == null) continue;
            cancelReminderNotification(context, rem.optString("id", ""), scopeKey);
        }
    }

    public static void scheduleReminderNotification(Context context, String id, String title, long dueAtMs, @Nullable String accountScope) {
        scheduleReminderNotification(context, id, title, dueAtMs, accountScope, null);
    }

    public static void scheduleReminderNotification(
            Context context,
            String id,
            String title,
            long dueAtMs,
            @Nullable String accountScope,
            @Nullable String deepLinkUrl) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return;
        PendingIntent pi = buildReminderPendingIntent(context, id, title, accountScope, deepLinkUrl);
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

    public static void cancelReminderNotification(Context context, String id, @Nullable String accountScope) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null || id == null || id.isEmpty()) return;
        PendingIntent pi = buildReminderPendingIntent(context, id, "", accountScope, null);
        am.cancel(pi);
        pi.cancel();
    }

    private static PendingIntent buildReminderPendingIntent(
            Context context,
            String id,
            String title,
            @Nullable String accountScope,
            @Nullable String deepLinkUrl) {
        Intent intent = new Intent(context, MobileAssistantAlarmReceiver.class);
        intent.setAction(MobileAssistantAlarmReceiver.ACTION_REMINDER_FIRE);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_REMINDER_ID, id);
        intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_LABEL, title);
        if (accountScope != null) {
            intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_ACCOUNT_SCOPE, accountScope);
        }
        String validUrl = MobileAssistantStore.normalizeDeepLinkUrl(deepLinkUrl);
        if (validUrl != null) {
            intent.putExtra(MobileAssistantAlarmReceiver.EXTRA_URL, validUrl);
        }
        int requestCode = Math.abs(("rem:" + (accountScope != null ? accountScope : "") + ":" + id).hashCode());
        return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }
}
