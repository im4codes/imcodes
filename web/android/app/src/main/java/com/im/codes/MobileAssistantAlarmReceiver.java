package com.im.codes;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Handles alarm triggers (with Dismiss & 5-min Snooze), reminder due alerts
 * (with Complete action), and boot/package-replace rescheduling.
 */
public final class MobileAssistantAlarmReceiver extends BroadcastReceiver {
    public static final String ACTION_ALARM_FIRE = "com.im.codes.action.PA_ALARM_FIRE";
    public static final String ACTION_ALARM_DISMISS = "com.im.codes.action.PA_ALARM_DISMISS";
    public static final String ACTION_ALARM_SNOOZE = "com.im.codes.action.PA_ALARM_SNOOZE";
    public static final String ACTION_REMINDER_FIRE = "com.im.codes.action.PA_REMINDER_FIRE";
    public static final String ACTION_REMINDER_COMPLETE = "com.im.codes.action.PA_REMINDER_COMPLETE";

    public static final String EXTRA_ALARM_ID = "alarm_id";
    public static final String EXTRA_REMINDER_ID = "reminder_id";
    public static final String EXTRA_LABEL = "label";
    public static final String EXTRA_NOTIFICATION_ID = "notification_id";
    public static final String EXTRA_ACCOUNT_SCOPE = "account_scope";
    public static final String EXTRA_URL = "deep_link_url";

    private static final String ALARM_CHANNEL_ID = "imcodes_pa_alarms";
    private static final String REMINDER_CHANNEL_ID = "imcodes_pa_reminders";
    private static final int ALARM_NOTIF_BASE = 71_000;
    private static final int REMINDER_NOTIF_BASE = 72_000;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            MobileAssistantAlarmHelper.rescheduleAll(context);
            MobileAssistantSmsHelper.syncIncrementalToServerAsync(context, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL);
            return;
        }
        if (ACTION_ALARM_FIRE.equals(action)) {
            handleAlarmFire(context, intent);
        } else if (ACTION_ALARM_DISMISS.equals(action)) {
            dismissNotification(context, intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0));
        } else if (ACTION_ALARM_SNOOZE.equals(action)) {
            handleAlarmSnooze(context, intent);
        } else if (ACTION_REMINDER_FIRE.equals(action)) {
            handleReminderFire(context, intent);
        } else if (ACTION_REMINDER_COMPLETE.equals(action)) {
            handleReminderComplete(context, intent);
        }
    }

    static boolean isScopeActive(MobileAssistantStore store, @Nullable String intentScope) {
        String activeScope = store.getActiveScope();
        return intentScope != null && !intentScope.isEmpty() && intentScope.equals(activeScope);
    }

    @Nullable
    static String resolveAlarmDeepLinkUrl(
            @Nullable String intentUrl,
            @Nullable JSONArray storedAlarms,
            @Nullable String alarmId) {
        String valid = MobileAssistantStore.normalizeDeepLinkUrl(intentUrl);
        if (valid != null) return valid;
        if (storedAlarms == null || alarmId == null || alarmId.isEmpty()) return null;
        for (int i = 0; i < storedAlarms.length(); i++) {
            JSONObject alm = storedAlarms.optJSONObject(i);
            if (alm != null && alarmId.equals(alm.optString("id", ""))) {
                return MobileAssistantStore.sanitizeUrl(alm, "url");
            }
        }
        return null;
    }

    private void handleAlarmFire(Context context, Intent intent) {
        String id = intent.getStringExtra(EXTRA_ALARM_ID);
        String label = intent.getStringExtra(EXTRA_LABEL);
        String intentScope = intent.getStringExtra(EXTRA_ACCOUNT_SCOPE);
        if (label == null || label.isEmpty()) label = "IM.codes Alarm";
        if (id == null || id.isEmpty()) return;

        MobileAssistantStore store = new MobileAssistantStore(context);
        long expectedGen = store.currentAccountGeneration();
        if (!store.isAccountMatching(intentScope, expectedGen)) {
            return;
        }

        ensureChannels(context);
        int notifId = ALARM_NOTIF_BASE + Math.abs(id.hashCode() % 900);

        String deepLinkUrl = resolveAlarmDeepLinkUrl(
                intent.getStringExtra(EXTRA_URL),
                store.loadAlarmsForScope(intentScope),
                id
        );

        Intent dismissIntent = new Intent(context, MobileAssistantAlarmReceiver.class)
                .setAction(ACTION_ALARM_DISMISS)
                .putExtra(EXTRA_NOTIFICATION_ID, notifId);
        PendingIntent dismissPi = PendingIntent.getBroadcast(
                context, notifId + 1, dismissIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent snoozeIntent = new Intent(context, MobileAssistantAlarmReceiver.class)
                .setAction(ACTION_ALARM_SNOOZE)
                .putExtra(EXTRA_ALARM_ID, id)
                .putExtra(EXTRA_LABEL, label)
                .putExtra(EXTRA_ACCOUNT_SCOPE, intentScope)
                .putExtra(EXTRA_NOTIFICATION_ID, notifId);
        if (deepLinkUrl != null) {
            snoozeIntent.putExtra(EXTRA_URL, deepLinkUrl);
        }
        PendingIntent snoozePi = PendingIntent.getBroadcast(
                context, notifId + 2, snoozeIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent openIntent = MobileAssistantCalendarHelper.buildReminderOpenIntent(context, deepLinkUrl);
        PendingIntent openPi = PendingIntent.getActivity(
                context, notifId, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Uri alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, ALARM_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(label)
                .setContentText("IM.codes")
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setAutoCancel(true)
                .setSound(alarmSound)
                .setVibrate(new long[]{0, 500, 300, 500})
                .setContentIntent(openPi)
                .addAction(0, context.getString(android.R.string.ok), dismissPi)
                .addAction(0, "+5m", snoozePi);

        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(notifId, builder.build());

        // Auto-reschedule repeating weekday alarms atomically; remove one-shot alarms.
        final long[] nextFireOut = { 0L };
        final String[] nextUrlOut = { deepLinkUrl };
        final String finalLabel = label;
        long nowMs = System.currentTimeMillis();
        MobileAssistantStore.MutationResult mutation = store.mutateAlarmsScoped(intentScope, expectedGen, list -> {
            JSONArray updated = new JSONArray();
            for (int i = 0; i < list.length(); i++) {
                JSONObject obj = list.optJSONObject(i);
                if (obj == null) continue;
                if (!id.equals(obj.optString("id", ""))) {
                    updated.put(obj);
                    continue;
                }
                JSONArray weekdays = obj.optJSONArray("weekdays");
                if (MobileAssistantAlarmHelper.KIND_RELATIVE.equals(obj.optString("kind"))
                        && weekdays != null && weekdays.length() > 0) {
                    long nextFire = MobileAssistantAlarmHelper.computeNextRelativeTriggerMs(
                            obj.optInt("hour", 0),
                            obj.optInt("minute", 0),
                            weekdays,
                            nowMs + 1000L
                    );
                    try {
                        obj.put("fireAtMs", nextFire);
                        obj.put("fireIso", MobileAssistantStore.formatEpochMsToIso(nextFire));
                    } catch (JSONException ignored) {
                    }
                    nextFireOut[0] = nextFire;
                    String storedUrl = MobileAssistantStore.sanitizeUrl(obj, "url");
                    if (storedUrl != null) {
                        nextUrlOut[0] = storedUrl;
                    }
                    updated.put(obj);
                }
            }
            return updated;
        });
        if (!mutation.scopeMismatch && nextFireOut[0] > 0L && store.isAccountMatching(intentScope, expectedGen)) {
            MobileAssistantAlarmHelper.scheduleAlarmIntent(context, id, finalLabel, nextFireOut[0], intentScope, nextUrlOut[0]);
        }
    }

    private void handleAlarmSnooze(Context context, Intent intent) {
        dismissNotification(context, intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0));
        String id = intent.getStringExtra(EXTRA_ALARM_ID);
        String label = intent.getStringExtra(EXTRA_LABEL);
        String intentScope = intent.getStringExtra(EXTRA_ACCOUNT_SCOPE);
        if (id == null || id.isEmpty()) return;
        MobileAssistantStore store = new MobileAssistantStore(context);
        long expectedGen = store.currentAccountGeneration();
        if (!store.isAccountMatching(intentScope, expectedGen)) {
            return;
        }
        String deepLinkUrl = MobileAssistantStore.normalizeDeepLinkUrl(intent.getStringExtra(EXTRA_URL));
        long nextFire = System.currentTimeMillis() + MobileAssistantAlarmHelper.SNOOZE_DURATION_MS;
        MobileAssistantAlarmHelper.scheduleAlarmIntent(
                context,
                id + "_snooze",
                label != null ? label : "IM.codes Alarm",
                nextFire,
                intentScope,
                deepLinkUrl
        );
    }

    private void handleReminderFire(Context context, Intent intent) {
        String id = intent.getStringExtra(EXTRA_REMINDER_ID);
        String label = intent.getStringExtra(EXTRA_LABEL);
        String intentScope = intent.getStringExtra(EXTRA_ACCOUNT_SCOPE);
        if (id == null || id.isEmpty()) return;
        if (label == null || label.isEmpty()) label = "IM.codes Reminder";

        MobileAssistantStore store = new MobileAssistantStore(context);
        long expectedGen = store.currentAccountGeneration();
        if (!store.isAccountMatching(intentScope, expectedGen)) {
            return;
        }

        ensureChannels(context);
        int notifId = REMINDER_NOTIF_BASE + Math.abs(id.hashCode() % 900);

        String deepLinkUrl = MobileAssistantStore.normalizeDeepLinkUrl(intent.getStringExtra(EXTRA_URL));
        if (deepLinkUrl == null) {
            JSONArray storedReminders = store.loadRemindersForScope(intentScope);
            for (int i = 0; i < storedReminders.length(); i++) {
                JSONObject rem = storedReminders.optJSONObject(i);
                if (rem != null && id.equals(rem.optString("id", ""))) {
                    deepLinkUrl = MobileAssistantCalendarHelper.resolveReminderLaunchUrl(rem);
                    break;
                }
            }
        }
        Intent openIntent = MobileAssistantCalendarHelper.buildReminderOpenIntent(context, deepLinkUrl);
        PendingIntent openPi = PendingIntent.getActivity(
                context, notifId, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent completeIntent = new Intent(context, MobileAssistantAlarmReceiver.class)
                .setAction(ACTION_REMINDER_COMPLETE)
                .putExtra(EXTRA_REMINDER_ID, id)
                .putExtra(EXTRA_ACCOUNT_SCOPE, intentScope)
                .putExtra(EXTRA_NOTIFICATION_ID, notifId);
        PendingIntent completePi = PendingIntent.getBroadcast(
                context, notifId + 1, completeIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, REMINDER_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(label)
                .setContentText("IM.codes")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setAutoCancel(true)
                .setContentIntent(openPi)
                .addAction(0, context.getString(android.R.string.ok), completePi);

        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(notifId, builder.build());
    }

    private void handleReminderComplete(Context context, Intent intent) {
        dismissNotification(context, intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0));
        String id = intent.getStringExtra(EXTRA_REMINDER_ID);
        String intentScope = intent.getStringExtra(EXTRA_ACCOUNT_SCOPE);
        if (id == null || id.isEmpty()) return;
        MobileAssistantStore store = new MobileAssistantStore(context);
        long expectedGen = store.currentAccountGeneration();
        if (!store.isAccountMatching(intentScope, expectedGen)) {
            return;
        }
        try {
            JSONObject payload = new JSONObject();
            payload.put("id", id);
            payload.put("completed", true);
            MobileAssistantCalendarHelper.completeReminder(context, store, payload, intentScope, expectedGen);
        } catch (JSONException ignored) {
        }
    }

    private static void dismissNotification(Context context, int notifId) {
        if (notifId == 0) return;
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.cancel(notifId);
    }

    private static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        if (nm.getNotificationChannel(ALARM_CHANNEL_ID) == null) {
            NotificationChannel ch = new NotificationChannel(
                    ALARM_CHANNEL_ID,
                    "Alarms",
                    NotificationManager.IMPORTANCE_HIGH
            );
            ch.enableVibration(true);
            ch.setBypassDnd(true);
            Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            ch.setSound(sound, new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build());
            nm.createNotificationChannel(ch);
        }

        if (nm.getNotificationChannel(REMINDER_CHANNEL_ID) == null) {
            NotificationChannel ch = new NotificationChannel(
                    REMINDER_CHANNEL_ID,
                    "Reminders",
                    NotificationManager.IMPORTANCE_HIGH
            );
            ch.enableVibration(true);
            nm.createNotificationChannel(ch);
        }
    }
}
