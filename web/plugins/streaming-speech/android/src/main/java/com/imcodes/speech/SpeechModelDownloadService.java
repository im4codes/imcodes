package com.imcodes.speech;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Keeps on-device speech model downloads alive when the app moves to the background using
 * a low-priority dataSync foreground service and a bounded partial wake lock, isolated by
 * monotonic download generation so stale stops or updates never touch a newer retry.
 */
public final class SpeechModelDownloadService extends Service {
    public static final String ACTION_START = "com.imcodes.speech.action.MODEL_DOWNLOAD_START";
    public static final String ACTION_STOP = "com.imcodes.speech.action.MODEL_DOWNLOAD_STOP";
    public static final String EXTRA_PROGRESS_PCT = "progressPct";
    public static final String EXTRA_GENERATION = "generation";

    private static final String CHANNEL_ID = "imcodes_speech_model_download";
    private static final int NOTIFICATION_ID = 4208;
    private static final long MAX_WAKE_LOCK_TIMEOUT_MS = 30L * 60L * 1000L;

    private static final Object GENERATION_LOCK = new Object();
    private static long latestAcceptedGeneration = 0L;

    private PowerManager.WakeLock wakeLock;
    private long activeServiceGeneration = 0L;

    public static void start(Context context, long generation, int progressPct) {
        if (context == null || generation <= 0L) return;
        synchronized (GENERATION_LOCK) {
            if (generation < latestAcceptedGeneration) {
                return;
            }
            latestAcceptedGeneration = generation;
        }
        Intent intent = new Intent(context, SpeechModelDownloadService.class);
        intent.setAction(ACTION_START);
        intent.putExtra(EXTRA_GENERATION, generation);
        intent.putExtra(EXTRA_PROGRESS_PCT, Math.max(0, Math.min(100, progressPct)));
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
        } catch (RuntimeException ignored) {
            // Android 12+ background start limits degrade gracefully: active downloads resume via HTTP Range on return.
        }
    }

    public static void stop(Context context, long generation) {
        if (context == null) return;
        synchronized (GENERATION_LOCK) {
            if (generation > 0L && generation < latestAcceptedGeneration) {
                return;
            }
            if (generation > latestAcceptedGeneration) {
                latestAcceptedGeneration = generation;
            }
        }
        try {
            context.stopService(new Intent(context, SpeechModelDownloadService.class));
        } catch (RuntimeException ignored) {
            // Ignore when running in unit tests or already stopped.
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        long intentGen = intent != null ? intent.getLongExtra(EXTRA_GENERATION, 0L) : 0L;
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            if (intentGen == 0L || intentGen >= activeServiceGeneration) {
                stopForegroundAndSelf(startId);
            }
            return START_NOT_STICKY;
        }
        synchronized (GENERATION_LOCK) {
            if (intentGen > 0L && intentGen < latestAcceptedGeneration) {
                return START_NOT_STICKY;
            }
        }
        if (intentGen > activeServiceGeneration) {
            activeServiceGeneration = intentGen;
        }
        int pct = intent != null ? intent.getIntExtra(EXTRA_PROGRESS_PCT, 0) : 0;
        ensureNotificationChannel();
        acquireWakeLock();
        Notification notification = buildNotification(pct);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (RuntimeException ignored) {
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "Offline Speech Model",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    @SuppressWarnings("deprecation")
    private Notification buildNotification(int progressPct) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        int clamped = Math.max(0, Math.min(100, progressPct));
        builder.setContentTitle("IM.codes");
        builder.setContentText("Downloading offline speech model (" + clamped + "%)");
        builder.setSmallIcon(android.R.drawable.stat_sys_download);
        builder.setOngoing(true);
        builder.setOnlyAlertOnce(true);
        builder.setProgress(100, clamped, clamped <= 0);
        return builder.build();
    }

    private void acquireWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) return;
        PowerManager powerManager = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (powerManager == null) return;
        try {
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "imcodes:speech-model-download");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(MAX_WAKE_LOCK_TIMEOUT_MS);
        } catch (RuntimeException ignored) {
            wakeLock = null;
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null) {
            try {
                if (wakeLock.isHeld()) {
                    wakeLock.release();
                }
            } catch (RuntimeException ignored) {
                // Ignore already released wake locks.
            }
            wakeLock = null;
        }
    }

    private void stopForegroundAndSelf(int startId) {
        releaseWakeLock();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (RuntimeException ignored) {
            // Ignore.
        }
        stopSelf(startId);
    }
}
