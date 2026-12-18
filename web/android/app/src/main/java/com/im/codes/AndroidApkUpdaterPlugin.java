package com.im.codes;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.InstallSourceInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.Socket;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

/**
 * Native Android APK auto-updater bridge:
 * - Exposes installed versionCode/versionName, flavor (withFcm/withoutFcm), Play-installer detection,
 *   metered network state, install permission state, and verified download recovery across process restarts.
 * - Downloads APK updates with progress events, redirect safety, cancellation gating, SHA-256 + byte-size
 *   verification, signing certificate match, monotonic versionCode check, and flavor isolation.
 * - Installs verified APKs via PackageInstaller (USER_ACTION_NOT_REQUIRED on API 31+ with explicit
 *   BroadcastReceiver + FLAG_MUTABLE PendingIntent for targetSdk 35+) or Intent.ACTION_VIEW fallback.
 */
@CapacitorPlugin(name = "AndroidApkUpdater")
public class AndroidApkUpdaterPlugin extends Plugin {

    private static final String APK_CACHE_SUBDIR = "apk-updates";
    private static final String PREFS_NAME = "imcodes_apk_update_state";
    private static final String PREF_FILE_PATH = "file_path";
    private static final String PREF_SHA256 = "sha256";
    private static final String PREF_SIZE_BYTES = "size_bytes";
    private static final String PREF_VERSION = "version";
    private static final String PREF_VERSION_CODE = "version_code";
    private static final String PREF_INSTALL_STATE = "install_state";
    private static final String PREF_SESSION_ID = "install_session_id";
    private static final String PREF_PENDING_ACTION_SHOWN = "pending_action_shown";

    private static final String EVENT_PROGRESS = "apkDownloadProgress";
    private static final String EVENT_INSTALL_STATUS = "apkInstallStatusChanged";
    private static final Pattern SHA256_PATTERN = Pattern.compile("^[0-9a-f]{64}$");
    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int BUFFER_BYTES = 32 * 1024;
    private static final long PROGRESS_EMIT_INTERVAL_MS = 150L;
    private static final long NETWORK_RECHECK_INTERVAL_MS = 1_000L;

    private static final class MeteredNetworkAbortException extends IOException {
        MeteredNetworkAbortException(String message) {
            super(message);
        }
    }

    private static volatile WeakReference<AndroidApkUpdaterPlugin> activeInstance = new WeakReference<>(null);
    private static volatile boolean hostInForeground = false;
    private static volatile Intent pendingConfirmationIntent = null;
    private static volatile String pendingConfirmationFilePath = null;
    private static volatile boolean writingSessionInProcess = false;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService cancelExecutor = Executors.newCachedThreadPool();
    private final Object downloadLock = new Object();
    private final AtomicLong downloadSeq = new AtomicLong(0L);
    private volatile long activeDownloadId = 0L;
    private volatile AtomicBoolean activeCancelFlag = null;
    private volatile HttpURLConnection activeConnection = null;
    private volatile InputStream activeInputStream = null;
    private final AtomicReference<Socket> activeSocketRef = new AtomicReference<>(null);
    private volatile ApkUpdateVerifier.VerifiedApkRecord verifiedApkRecord = null;

    @Override
    public void load() {
        super.load();
        activeInstance = new WeakReference<>(this);
    }

    static void setHostForeground(boolean inForeground) {
        hostInForeground = inForeground;
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "context_unavailable");
            return;
        }
        activeInstance = new WeakReference<>(this);

        String packageName = context.getPackageName();
        long versionCode = BuildConfig.VERSION_CODE;
        String versionName = BuildConfig.VERSION_NAME;

        PackageManager pm = context.getPackageManager();
        try {
            PackageInfo info = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
                    : pm.getPackageInfo(packageName, 0);
            if (info != null) {
                versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                        ? info.getLongVersionCode()
                        : info.versionCode;
                if (info.versionName != null && !info.versionName.trim().isEmpty()) {
                    versionName = info.versionName.trim();
                }
            }
        } catch (PackageManager.NameNotFoundException ignored) {
            // Fall back to BuildConfig metadata above.
        }

        String[] installSources = readInstallSourcePackages(pm, packageName);
        boolean isPlayStoreManaged = ApkUpdateInstallPolicy.isPlayStoreInstaller(installSources[0], installSources[1]);
        boolean canInstall = canRequestPackageInstalls(context);
        boolean autoDownloadNetworkEligible = isNetworkEligibleForAutoDownload(context);
        boolean isMetered = !autoDownloadNetworkEligible;
        boolean supportsUnprompted = ApkUpdateInstallPolicy.supportsUnpromptedPackageInstaller(Build.VERSION.SDK_INT)
                && !isPlayStoreManaged;

        JSObject ret = new JSObject();
        ret.put("versionCode", versionCode);
        ret.put("versionName", versionName);
        ret.put("flavor", currentFlavor());
        ret.put("packageName", packageName);
        ret.put("canRequestPackageInstalls", canInstall);
        ret.put("isPlayStoreManaged", isPlayStoreManaged);
        ret.put("installerPackageName", installSources[0]);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        ret.put("supportsUnpromptedUpdate", supportsUnprompted);
        ret.put("isAutoDownloadNetworkEligible", autoDownloadNetworkEligible);
        ret.put("isMeteredConnection", isMetered);
        ret.put("isAppInForeground", hostInForeground);

        JSObject recovered = recoverOrCleanPersistedDownload(context, versionCode, canInstall);
        if (recovered != null) {
            ret.put("recoveredDownload", recovered);
        }

        call.resolve(ret);
    }

    @PluginMethod
    public void downloadApk(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "context_unavailable");
            return;
        }
        if (isPlayStoreManaged(context)) {
            call.reject("In-app APK updates are disabled for Play Store installs", "play_store_managed");
            return;
        }

        String rawUrl = call.getString("url");
        String rawSha256 = call.getString("expectedSha256");
        String expectedServerOrigin = call.getString("expectedServerOrigin");
        Long expectedSizeObj = readPositiveLong(call, "expectedSizeBytes");
        String version = call.getString("version", "update");
        boolean automatic = Boolean.TRUE.equals(call.getBoolean("automatic", false));

        if (automatic && !isNetworkEligibleForAutoDownload(context)) {
            call.reject("Auto-download paused on cellular, metered, or unknown network", "metered_network");
            return;
        }

        if (rawUrl == null || !ApkUpdateVerifier.isSafeDownloadUrl(rawUrl)
                || !ApkUpdateVerifier.isTrustedDownloadHost(rawUrl, expectedServerOrigin, currentFlavor())) {
            call.reject("Invalid or untrusted APK download URL", "invalid_parameters");
            return;
        }
        if (!ApkUpdateVerifier.isUrlCompatibleWithFlavor(rawUrl, currentFlavor())) {
            call.reject("APK download URL does not match installed flavor", "flavor_mismatch");
            return;
        }
        String expectedSha256 = rawSha256 == null ? "" : rawSha256.trim().toLowerCase(Locale.US);
        if (!SHA256_PATTERN.matcher(expectedSha256).matches() || expectedSizeObj == null || expectedSizeObj <= 0L) {
            call.reject("Invalid APK checksum or size metadata", "invalid_parameters");
            return;
        }
        long expectedSizeBytes = expectedSizeObj;

        final File cacheDir;
        try {
            cacheDir = ensureApkCacheDir(context);
        } catch (IOException e) {
            call.reject("Failed to prepare APK cache directory", "file_error", e);
            return;
        }

        String safeVersion = sanitizeVersionToken(version);
        String finalFileName = "imcodes-" + safeVersion + "-" + expectedSha256.substring(0, 12) + ".apk";
        File finalFile = new File(cacheDir, finalFileName);

        final long taskId = downloadSeq.incrementAndGet();
        final AtomicBoolean cancelFlag = new AtomicBoolean(false);
        final HttpURLConnection oldConn;
        final InputStream oldStream;
        final Socket oldSocket;
        synchronized (downloadLock) {
            if (activeCancelFlag != null) {
                activeCancelFlag.set(true);
            }
            oldConn = activeConnection;
            oldStream = activeInputStream;
            oldSocket = activeSocketRef.getAndSet(null);
            verifiedApkRecord = null;
            pendingConfirmationIntent = null;
            pendingConfirmationFilePath = null;
            activeDownloadId = taskId;
            activeCancelFlag = cancelFlag;
            activeConnection = null;
            activeInputStream = null;
        }
        abortActiveConnectionAsync(oldConn, oldStream, oldSocket);

        executor.execute(() -> runDownloadTask(
                context,
                call,
                cacheDir,
                finalFile,
                rawUrl,
                expectedServerOrigin,
                expectedSha256,
                expectedSizeBytes,
                version,
                automatic,
                taskId,
                cancelFlag
        ));
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        boolean hadActive;
        final HttpURLConnection connToClose;
        final InputStream streamToClose;
        final Socket socketToClose;
        synchronized (downloadLock) {
            hadActive = activeCancelFlag != null || activeDownloadId != 0L;
            if (activeCancelFlag != null) {
                activeCancelFlag.set(true);
            }
            activeDownloadId = 0L;
            connToClose = activeConnection;
            streamToClose = activeInputStream;
            socketToClose = activeSocketRef.getAndSet(null);
            activeConnection = null;
            activeInputStream = null;
        }
        abortActiveConnectionAsync(connToClose, streamToClose, socketToClose);
        JSObject ret = new JSObject();
        ret.put("cancelled", hadActive);
        call.resolve(ret);
    }

    @PluginMethod
    public void installDownloadedApk(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "context_unavailable");
            return;
        }
        activeInstance = new WeakReference<>(this);
        if (isPlayStoreManaged(context)) {
            call.reject("In-app APK updates are disabled for Play Store installs", "play_store_managed");
            return;
        }

        String filePath = call.getString("filePath");
        if (filePath == null || filePath.trim().isEmpty()) {
            call.reject("Missing APK filePath", "invalid_file_path");
            return;
        }

        final File cacheDir;
        try {
            cacheDir = new File(context.getCacheDir(), APK_CACHE_SUBDIR).getCanonicalFile();
        } catch (IOException e) {
            call.reject("Invalid APK cache directory", "invalid_file_path", e);
            return;
        }

        File targetFile = new File(filePath);
        if (verifiedApkRecord == null) {
            restoreVerifiedRecordFromPrefs(context, targetFile);
        }

        ApkUpdateVerifier.VerificationResult installCheck = ApkUpdateVerifier.verifyFileForInstall(
                cacheDir,
                targetFile,
                verifiedApkRecord,
                apkFile -> verifyApkArchive(context, apkFile)
        );
        if (!installCheck.ok) {
            verifiedApkRecord = null;
            clearPersistedUpdateState(context);
            call.reject(installCheck.message, installCheck.errorCode);
            return;
        }

        final File canonicalTarget;
        try {
            canonicalTarget = targetFile.getCanonicalFile();
        } catch (IOException e) {
            call.reject("Invalid APK file path", "invalid_file_path", e);
            return;
        }

        boolean canInstall = canRequestPackageInstalls(context);
        boolean preferFallback = Boolean.TRUE.equals(call.getBoolean("preferFallback", false));
        ApkUpdateInstallPolicy.InstallStrategy strategy = ApkUpdateInstallPolicy.selectInstallStrategy(
                Build.VERSION.SDK_INT,
                false,
                canInstall,
                preferFallback
        );

        if (strategy == ApkUpdateInstallPolicy.InstallStrategy.PERMISSION_REQUIRED) {
            updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_PERMISSION_REQUIRED, -1);
            boolean openSettingsOnMissing = Boolean.TRUE.equals(call.getBoolean("openSettingsOnMissing", false));
            boolean settingsLaunched = false;
            if (openSettingsOnMissing && hostInForeground && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + context.getPackageName())
                );
                if (!launchIntent(context, settingsIntent)) {
                    call.reject("Cannot open unknown app sources settings", "settings_unavailable");
                    return;
                }
                settingsLaunched = true;
            }
            JSObject ret = new JSObject();
            ret.put("status", "permission_required");
            ret.put("launched", settingsLaunched);
            ret.put("requiresUserAction", true);
            call.resolve(ret);
            return;
        }

        if (strategy == ApkUpdateInstallPolicy.InstallStrategy.PACKAGE_INSTALLER_UNPROMPTED) {
            ApkUpdateInstallPolicy.PersistedUpdateState existingSaved = readPersistedUpdateState(context);
            if (existingSaved != null && existingSaved.sessionId > 0) {
                PackageInstaller.SessionInfo existingInfo = getPackageInstallerSessionInfo(context, existingSaved.sessionId);
                boolean existingSealed = isSessionSealed(existingInfo);
                if (existingInfo != null
                        && existingSealed
                        && (ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING.equals(existingSaved.installState)
                            || ApkUpdateInstallPolicy.INSTALL_STATE_WRITING_SESSION.equals(existingSaved.installState))
                        && canonicalTarget.getPath().equals(existingSaved.filePath)
                        && verifiedApkRecord != null
                        && verifiedApkRecord.sha256.equalsIgnoreCase(existingSaved.sha256)) {
                    if (!ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING.equals(existingSaved.installState)) {
                        updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING, existingSaved.sessionId);
                    }
                    JSObject ret = new JSObject();
                    ret.put("status", "session_committed");
                    ret.put("method", "package_installer");
                    ret.put("sessionId", existingSaved.sessionId);
                    ret.put("requiresUserAction", false);
                    call.resolve(ret);
                    return;
                }
                if (!writingSessionInProcess
                        && (ApkUpdateInstallPolicy.INSTALL_STATE_WRITING_SESSION.equals(existingSaved.installState)
                            || (existingInfo != null && !existingSealed))) {
                    abandonPackageInstallerSessionQuietly(context, existingSaved.sessionId);
                }
            }
            if (!writingSessionInProcess) {
                abandonUncommittedOwnSessionsQuietly(context);
            }
            try {
                int sessionId = installWithPackageInstaller(context, canonicalTarget);
                JSObject ret = new JSObject();
                ret.put("status", "session_committed");
                ret.put("method", "package_installer");
                ret.put("sessionId", sessionId);
                ret.put("requiresUserAction", false);
                call.resolve(ret);
                return;
            } catch (Exception ignored) {
                updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_DOWNLOADED, -1);
                // Fall back to ACTION_VIEW when PackageInstaller session setup or commit fails.
            }
        }

        if (!hostInForeground) {
            updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_FALLBACK_DEFERRED, -1);
            JSObject ret = new JSObject();
            ret.put("status", "deferred_to_foreground");
            ret.put("method", "action_view");
            ret.put("launched", false);
            ret.put("requiresUserAction", true);
            call.resolve(ret);
            return;
        }

        if (!launchActionViewInstaller(context, canonicalTarget)) {
            updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_FAILED, -1);
            call.reject("No package installer activity available", "installer_unavailable");
            return;
        }

        updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION, -1, true);
        JSObject ret = new JSObject();
        ret.put("status", "installer_launched");
        ret.put("method", "action_view");
        ret.put("launched", true);
        ret.put("requiresUserAction", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void confirmPendingUserAction(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "context_unavailable");
            return;
        }
        activeInstance = new WeakReference<>(this);
        if (isPlayStoreManaged(context)) {
            call.reject("In-app APK updates are disabled for Play Store installs", "play_store_managed");
            return;
        }
        Activity activity = getActivity();
        if (!hostInForeground || activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("App must be in foreground to confirm installation", "foreground_required");
            return;
        }
        if (!canRequestPackageInstalls(context)) {
            JSObject ret = new JSObject();
            ret.put("status", "permission_required");
            call.resolve(ret);
            return;
        }

        Intent confirmIntent = pendingConfirmationIntent;
        String filePath = call.getString("filePath", pendingConfirmationFilePath);
        if (confirmIntent != null) {
            pendingConfirmationIntent = null;
            if (launchIntent(context, confirmIntent)) {
                ApkUpdateInstallPolicy.PersistedUpdateState currentSaved = readPersistedUpdateState(context);
                int sid = currentSaved != null ? currentSaved.sessionId : -1;
                updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION, sid, true);
                JSObject ret = new JSObject();
                ret.put("status", "confirmation_launched");
                ret.put("method", "package_installer");
                call.resolve(ret);
                return;
            }
        }

        if (filePath != null && !filePath.trim().isEmpty()) {
            try {
                File cacheDir = new File(context.getCacheDir(), APK_CACHE_SUBDIR).getCanonicalFile();
                File targetFile = new File(filePath);
                if (verifiedApkRecord == null) {
                    restoreVerifiedRecordFromPrefs(context, targetFile);
                }
                ApkUpdateVerifier.VerificationResult check = ApkUpdateVerifier.verifyFileForInstall(
                        cacheDir,
                        targetFile,
                        verifiedApkRecord,
                        apkFile -> verifyApkArchive(context, apkFile)
                );
                if (check.ok && launchActionViewInstaller(context, targetFile.getCanonicalFile())) {
                    updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION, -1, true);
                    JSObject ret = new JSObject();
                    ret.put("status", "confirmation_launched");
                    ret.put("method", "action_view");
                    call.resolve(ret);
                    return;
                }
            } catch (IOException ignored) {
                // Handled by rejection below.
            }
        }

        call.reject("No recoverable pending installation action", "pending_action_unavailable");
    }

    static void handlePackageInstallerStatusIntent(Context appContext, Intent statusIntent) {
        if (appContext == null || statusIntent == null) return;

        int callbackSessionId = statusIntent.getIntExtra(
                PackageInstaller.EXTRA_SESSION_ID,
                statusIntent.getIntExtra(ApkUpdateInstallReceiver.EXTRA_SESSION_ID, -1)
        );
        int piStatus = statusIntent.getIntExtra(
                PackageInstaller.EXTRA_STATUS,
                ApkUpdateInstallPolicy.PI_STATUS_FAILURE
        );
        String message = statusIntent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        String filePath = statusIntent.getStringExtra(ApkUpdateInstallReceiver.EXTRA_FILE_PATH);
        String callbackSha256 = statusIntent.getStringExtra(ApkUpdateInstallReceiver.EXTRA_SHA256);
        long callbackVersionCode = statusIntent.getLongExtra(ApkUpdateInstallReceiver.EXTRA_VERSION_CODE, 0L);
        Intent confirmIntent = readExtraIntent(statusIntent);

        ApkUpdateInstallPolicy.PersistedUpdateState saved = readPersistedUpdateState(appContext);
        if (!ApkUpdateInstallPolicy.isMatchingInstallCallback(
                saved,
                callbackSessionId,
                callbackSha256,
                callbackVersionCode,
                filePath
        )) {
            return;
        }

        ApkUpdateInstallPolicy.StatusOutcome outcome = ApkUpdateInstallPolicy.resolvePackageInstallerOutcome(
                piStatus,
                hostInForeground,
                true
        );

        AndroidApkUpdaterPlugin plugin = activeInstance.get();

        switch (outcome) {
            case PENDING_USER_ACTION_FOREGROUND:
                if (confirmIntent != null && plugin != null && plugin.launchIntentOnActivity(confirmIntent)) {
                    pendingConfirmationIntent = null;
                    pendingConfirmationFilePath = filePath;
                    updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION, callbackSessionId, true);
                    emitInstallStatusEvent(plugin, "pending_user_action", true, message, filePath, false, callbackSessionId);
                    return;
                }
                pendingConfirmationIntent = confirmIntent;
                pendingConfirmationFilePath = filePath;
                updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION, callbackSessionId, false);
                emitInstallStatusEvent(plugin, "pending_user_action", false, message, filePath, false, callbackSessionId);
                return;

            case PENDING_USER_ACTION_DEFERRED:
                // Never call startActivity from backgrounded broadcast (Android 14+ BAL restriction).
                pendingConfirmationIntent = confirmIntent;
                pendingConfirmationFilePath = filePath;
                updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION, callbackSessionId, false);
                emitInstallStatusEvent(plugin, "pending_user_action", false, message, filePath, false, callbackSessionId);
                return;

            case SUCCEEDED:
                pendingConfirmationIntent = null;
                pendingConfirmationFilePath = null;
                clearPersistedUpdateState(appContext);
                if (filePath != null) {
                    ApkUpdateVerifier.deleteQuietly(new File(filePath));
                }
                emitInstallStatusEvent(plugin, "succeeded", false, null, null, false, callbackSessionId);
                return;

            case CANCELLED_RETAIN_CACHE:
                pendingConfirmationIntent = null;
                pendingConfirmationFilePath = filePath;
                updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_CANCELLED, -1);
                emitInstallStatusEvent(plugin, "cancelled", false, message, filePath, false, callbackSessionId);
                return;

            case FAILED_FALLBACK_ACTION_VIEW:
                pendingConfirmationIntent = null;
                pendingConfirmationFilePath = filePath;
                if (hostInForeground && plugin != null && filePath != null
                        && plugin.launchVerifiedActionViewFallback(appContext, new File(filePath))) {
                    updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION, -1, true);
                    emitInstallStatusEvent(plugin, "fallback_action_view", true, message, filePath, false, callbackSessionId);
                    return;
                }
                updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_FALLBACK_DEFERRED, -1);
                emitInstallStatusEvent(plugin, "fallback_deferred", false, message, filePath, true, callbackSessionId);
                return;

            case FAILED_FALLBACK_DEFERRED:
                pendingConfirmationIntent = null;
                pendingConfirmationFilePath = filePath;
                updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_FALLBACK_DEFERRED, -1);
                emitInstallStatusEvent(plugin, "fallback_deferred", false, message, filePath, true, callbackSessionId);
                return;

            case FAILED_RETAIN_CACHE:
            default:
                pendingConfirmationIntent = null;
                pendingConfirmationFilePath = filePath;
                updatePersistedInstallState(appContext, ApkUpdateInstallPolicy.INSTALL_STATE_FAILED, -1);
                emitInstallStatusEvent(plugin, "failed", false, message, filePath, false, callbackSessionId);
        }
    }

    @Override
    protected void handleOnDestroy() {
        final HttpURLConnection connToClose;
        final InputStream streamToClose;
        final Socket socketToClose;
        synchronized (downloadLock) {
            if (activeCancelFlag != null) {
                activeCancelFlag.set(true);
            }
            activeDownloadId = 0L;
            connToClose = activeConnection;
            streamToClose = activeInputStream;
            socketToClose = activeSocketRef.getAndSet(null);
            activeConnection = null;
            activeInputStream = null;
        }
        ApkUpdateVerifier.abortActiveConnection(connToClose, streamToClose, socketToClose);
        executor.shutdownNow();
        cancelExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private void abortActiveConnectionAsync(HttpURLConnection conn, InputStream stream, Socket socket) {
        if (conn == null && stream == null && socket == null) return;
        try {
            cancelExecutor.execute(() -> ApkUpdateVerifier.abortActiveConnection(conn, stream, socket));
        } catch (Exception ignored) {
        }
    }

    private boolean isCancelledOrSuperseded(long taskId, AtomicBoolean cancelFlag) {
        return cancelFlag.get() || activeDownloadId != taskId;
    }

    private void runDownloadTask(
            Context context,
            PluginCall call,
            File cacheDir,
            File finalFile,
            String rawUrl,
            String expectedServerOrigin,
            String expectedSha256,
            long expectedSizeBytes,
            String version,
            boolean automatic,
            long taskId,
            AtomicBoolean cancelFlag
    ) {
        File partFile = new File(cacheDir, finalFile.getName() + "." + taskId + ".part");
        HttpURLConnection conn = null;
        try {
            if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                call.reject("APK download cancelled", "cancelled");
                return;
            }
            if (automatic && !isNetworkEligibleForAutoDownload(context)) {
                call.reject("Auto-download paused on cellular, metered, or unknown network", "metered_network");
                return;
            }

            boolean cacheHit = ApkUpdateVerifier.prepareCacheAndCheckHit(
                    cacheDir,
                    finalFile,
                    expectedSizeBytes,
                    expectedSha256,
                    apkFile -> verifyApkArchive(context, apkFile)
            );
            if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                call.reject("APK download cancelled", "cancelled");
                return;
            }
            if (cacheHit) {
                String canonicalPath = finalFile.getCanonicalPath();
                long archiveVersionCode = readArchiveVersionCode(context, finalFile);
                synchronized (downloadLock) {
                    if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                        call.reject("APK download cancelled", "cancelled");
                        return;
                    }
                    verifiedApkRecord = new ApkUpdateVerifier.VerifiedApkRecord(canonicalPath, expectedSha256, expectedSizeBytes);
                    persistUpdateState(context, canonicalPath, expectedSha256, expectedSizeBytes, version, archiveVersionCode, ApkUpdateInstallPolicy.INSTALL_STATE_DOWNLOADED, -1);
                }
                emitProgress(taskId, cancelFlag, expectedSizeBytes, expectedSizeBytes, 100);
                JSObject cachedRet = new JSObject();
                cachedRet.put("filePath", canonicalPath);
                cachedRet.put("sha256", expectedSha256);
                cachedRet.put("sizeBytes", expectedSizeBytes);
                call.resolve(cachedRet);
                return;
            }

            conn = openWithRedirects(context, rawUrl, expectedServerOrigin, automatic, taskId, cancelFlag);
            if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                call.reject("APK download cancelled", "cancelled");
                return;
            }

            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                call.reject("HTTP " + status + " while downloading APK", "http_error");
                return;
            }

            long contentLength = conn.getContentLengthLong();
            if (contentLength > 0L && contentLength != expectedSizeBytes) {
                call.reject("APK content-length mismatch", "size_mismatch");
                return;
            }
            long totalBytes = contentLength > 0L ? contentLength : expectedSizeBytes;

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[BUFFER_BYTES];
            long loadedBytes = 0L;
            long lastEmitAt = 0L;
            long lastNetworkCheckAt = System.currentTimeMillis();
            int lastPercent = -1;

            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 OutputStream out = new FileOutputStream(partFile, false)) {
                synchronized (downloadLock) {
                    if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                        call.reject("APK download cancelled", "cancelled");
                        return;
                    }
                    activeInputStream = in;
                }
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                        call.reject("APK download cancelled", "cancelled");
                        return;
                    }
                    long now = System.currentTimeMillis();
                    if (automatic && now - lastNetworkCheckAt >= NETWORK_RECHECK_INTERVAL_MS) {
                        lastNetworkCheckAt = now;
                        if (!isNetworkEligibleForAutoDownload(context)) {
                            call.reject("Auto-download paused on cellular, metered, or unknown network", "metered_network");
                            return;
                        }
                    }
                    loadedBytes += read;
                    if (loadedBytes > expectedSizeBytes) {
                        call.reject("Downloaded APK exceeds expected size", "size_mismatch");
                        return;
                    }
                    digest.update(buffer, 0, read);
                    out.write(buffer, 0, read);

                    int percent = totalBytes > 0L
                            ? (int) Math.min(100L, (loadedBytes * 100L) / totalBytes)
                            : 0;
                    if (percent != lastPercent && (now - lastEmitAt >= PROGRESS_EMIT_INTERVAL_MS || loadedBytes == totalBytes)) {
                        lastEmitAt = now;
                        lastPercent = percent;
                        emitProgress(taskId, cancelFlag, loadedBytes, totalBytes, percent);
                    }
                }
                out.flush();
            }

            if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                call.reject("APK download cancelled", "cancelled");
                return;
            }
            if (loadedBytes != expectedSizeBytes) {
                call.reject("Downloaded APK size mismatch", "size_mismatch");
                return;
            }

            String actualSha256 = ApkUpdateVerifier.toHex(digest.digest());
            if (!expectedSha256.equals(actualSha256)) {
                call.reject("Downloaded APK SHA-256 verification failed", "sha256_mismatch");
                return;
            }

            ApkUpdateVerifier.VerificationResult identityResult = verifyApkArchive(context, partFile);
            if (!identityResult.ok) {
                call.reject(identityResult.message, identityResult.errorCode);
                return;
            }

            if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                call.reject("APK download cancelled", "cancelled");
                return;
            }

            ApkUpdateVerifier.deleteQuietly(finalFile);
            if (!partFile.renameTo(finalFile)) {
                call.reject("Failed to finalize downloaded APK", "file_error");
                return;
            }

            String canonicalPath = finalFile.getCanonicalPath();
            long archiveVersionCode = readArchiveVersionCode(context, finalFile);
            synchronized (downloadLock) {
                if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                    ApkUpdateVerifier.deleteQuietly(finalFile);
                    call.reject("APK download cancelled", "cancelled");
                    return;
                }
                verifiedApkRecord = new ApkUpdateVerifier.VerifiedApkRecord(canonicalPath, actualSha256, loadedBytes);
                persistUpdateState(context, canonicalPath, actualSha256, loadedBytes, version, archiveVersionCode, ApkUpdateInstallPolicy.INSTALL_STATE_DOWNLOADED, -1);
            }

            emitProgress(taskId, cancelFlag, expectedSizeBytes, expectedSizeBytes, 100);
            JSObject ret = new JSObject();
            ret.put("filePath", canonicalPath);
            ret.put("sha256", actualSha256);
            ret.put("sizeBytes", loadedBytes);
            call.resolve(ret);
        } catch (ApkUpdateVerifier.FlavorMismatchException e) {
            ApkUpdateVerifier.deleteQuietly(finalFile);
            call.reject(e.getMessage(), "flavor_mismatch", e);
        } catch (MeteredNetworkAbortException e) {
            ApkUpdateVerifier.deleteQuietly(finalFile);
            call.reject(e.getMessage(), "metered_network", e);
        } catch (Exception e) {
            ApkUpdateVerifier.deleteQuietly(finalFile);
            if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                call.reject("APK download cancelled", "cancelled");
            } else {
                call.reject("APK download failed: " + e.getMessage(), "download_failed", e);
            }
        } finally {
            ApkUpdateVerifier.deleteQuietly(partFile);
            if (conn != null) {
                conn.disconnect();
            }
            synchronized (downloadLock) {
                if (activeDownloadId == taskId) {
                    activeDownloadId = 0L;
                    activeCancelFlag = null;
                    activeConnection = null;
                    activeInputStream = null;
                    activeSocketRef.set(null);
                }
            }
        }
    }

    private int installWithPackageInstaller(Context context, File canonicalTarget) throws Exception {
        PackageManager pm = context.getPackageManager();
        PackageInstaller packageInstaller = pm.getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_FULL_INSTALL
        );
        params.setAppPackageName(context.getPackageName());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }

        int sessionId = packageInstaller.createSession(params);
        PackageInstaller.Session session = null;
        writingSessionInProcess = true;
        try {
            long archiveVersionCode = readArchiveVersionCode(context, canonicalTarget);
            ApkUpdateVerifier.VerifiedApkRecord record = verifiedApkRecord;
            if (record != null) {
                ApkUpdateInstallPolicy.PersistedUpdateState existing = readPersistedUpdateState(context);
                String savedVersion = existing != null && existing.version != null ? existing.version : "update";
                persistUpdateState(
                        context,
                        canonicalTarget.getPath(),
                        record.sha256,
                        record.sizeBytes,
                        savedVersion,
                        archiveVersionCode,
                        ApkUpdateInstallPolicy.INSTALL_STATE_WRITING_SESSION,
                        sessionId
                );
            } else {
                updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_WRITING_SESSION, sessionId);
            }

            session = packageInstaller.openSession(sessionId);
            long size = canonicalTarget.length();
            try (InputStream in = new BufferedInputStream(new FileInputStream(canonicalTarget));
                 OutputStream out = session.openWrite("imcodes-update.apk", 0L, size)) {
                byte[] buffer = new byte[BUFFER_BYTES];
                int n;
                while ((n = in.read(buffer)) != -1) {
                    out.write(buffer, 0, n);
                }
                session.fsync(out);
            }

            // Explicit BroadcastReceiver Intent + FLAG_MUTABLE satisfies API 34+ & API 35/36 statusReceiver rules.
            Intent statusIntent = new Intent(context, ApkUpdateInstallReceiver.class);
            statusIntent.setAction(ApkUpdateInstallReceiver.ACTION_INSTALL_STATUS);
            statusIntent.putExtra(ApkUpdateInstallReceiver.EXTRA_SESSION_ID, sessionId);
            statusIntent.putExtra(ApkUpdateInstallReceiver.EXTRA_FILE_PATH, canonicalTarget.getPath());
            if (record != null) {
                statusIntent.putExtra(ApkUpdateInstallReceiver.EXTRA_SHA256, record.sha256);
            }
            if (archiveVersionCode > 0L) {
                statusIntent.putExtra(ApkUpdateInstallReceiver.EXTRA_VERSION_CODE, archiveVersionCode);
            }

            PendingIntent statusPendingIntent = PendingIntent.getBroadcast(
                    context,
                    sessionId,
                    statusIntent,
                    ApkUpdateInstallPolicy.resolveStatusPendingIntentFlags(Build.VERSION.SDK_INT)
            );
            // Persist INSTALLING only right as we commit; if killed before session.commit() returns/seals,
            // recovery sees !isSealed() and abandons the uncommitted session rather than locking in INSTALLING.
            updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING, sessionId);
            session.commit(statusPendingIntent.getIntentSender());
            return sessionId;
        } catch (Throwable t) {
            updatePersistedInstallState(context, ApkUpdateInstallPolicy.INSTALL_STATE_DOWNLOADED, -1);
            if (session != null) {
                try {
                    session.abandon();
                } catch (Exception ignored) {
                }
            } else {
                try {
                    packageInstaller.abandonSession(sessionId);
                } catch (Exception ignored) {
                }
            }
            throw t;
        } finally {
            writingSessionInProcess = false;
            if (session != null) {
                try {
                    session.close();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private boolean launchVerifiedActionViewFallback(Context context, File targetFile) {
        try {
            File cacheDir = new File(context.getCacheDir(), APK_CACHE_SUBDIR).getCanonicalFile();
            if (verifiedApkRecord == null) {
                restoreVerifiedRecordFromPrefs(context, targetFile);
            }
            ApkUpdateVerifier.VerificationResult check = ApkUpdateVerifier.verifyFileForInstall(
                    cacheDir,
                    targetFile,
                    verifiedApkRecord,
                    apkFile -> verifyApkArchive(context, apkFile)
            );
            if (!check.ok) {
                return false;
            }
            return launchActionViewInstaller(context, targetFile.getCanonicalFile());
        } catch (IOException e) {
            return false;
        }
    }

    private boolean launchActionViewInstaller(Context context, File canonicalTarget) {
        String authority = context.getPackageName() + ".fileprovider";
        Uri contentUri;
        try {
            contentUri = FileProvider.getUriForFile(context, authority, canonicalTarget);
        } catch (IllegalArgumentException e) {
            return false;
        }
        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(contentUri, "application/vnd.android.package-archive");
        installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        return launchIntent(context, installIntent);
    }

    private ApkUpdateVerifier.VerificationResult verifyApkArchive(Context context, File apkFile) {
        String expectedPackageName = context.getPackageName();
        String expectedFlavor = currentFlavor();
        try {
            PackageManager pm = context.getPackageManager();
            int rawFlags = PackageManager.GET_SERVICES | PackageManager.GET_META_DATA | PackageManager.GET_SIGNATURES;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                rawFlags |= PackageManager.GET_SIGNING_CERTIFICATES;
            }
            PackageInfo archiveInfo = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? pm.getPackageArchiveInfo(apkFile.getPath(), PackageManager.PackageInfoFlags.of(rawFlags))
                    : pm.getPackageArchiveInfo(apkFile.getPath(), rawFlags);
            if (archiveInfo == null) {
                return ApkUpdateVerifier.VerificationResult.fail("archive_unreadable", "Unable to parse APK package archive");
            }
            String metaFlavor = null;
            if (archiveInfo.applicationInfo != null && archiveInfo.applicationInfo.metaData != null) {
                Bundle meta = archiveInfo.applicationInfo.metaData;
                metaFlavor = meta.getString(ApkUpdateVerifier.META_PUSH_FLAVOR);
            }
            List<String> services = new ArrayList<>();
            if (archiveInfo.services != null) {
                for (ServiceInfo svc : archiveInfo.services) {
                    if (svc != null && svc.name != null) {
                        services.add(svc.name);
                    }
                }
            }
            ApkUpdateVerifier.VerificationResult identity = ApkUpdateVerifier.verifyParsedApkIdentity(
                    expectedPackageName,
                    expectedFlavor,
                    archiveInfo.packageName,
                    metaFlavor,
                    services
            );
            if (!identity.ok) {
                return identity;
            }

            long installedVersionCode = readInstalledVersionCode(pm, expectedPackageName);
            long archiveVersionCode = readVersionCodeFromPackageInfo(archiveInfo);
            ApkUpdateVerifier.VerificationResult versionCheck = ApkUpdateVerifier.verifyVersionCodeAdvance(
                    installedVersionCode,
                    archiveVersionCode
            );
            if (!versionCheck.ok) {
                return versionCheck;
            }

            Set<String> installedSigs = readInstalledSigningDigests(pm, expectedPackageName);
            Set<String> archiveSigs = extractSigningDigests(archiveInfo);
            return ApkUpdateVerifier.verifySigningCertDigests(installedSigs, archiveSigs);
        } catch (Exception e) {
            return ApkUpdateVerifier.VerificationResult.fail("archive_unreadable", "Failed to inspect APK archive");
        }
    }

    private long readArchiveVersionCode(Context context, File apkFile) {
        try {
            PackageManager pm = context.getPackageManager();
            PackageInfo info = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? pm.getPackageArchiveInfo(apkFile.getPath(), PackageManager.PackageInfoFlags.of(0))
                    : pm.getPackageArchiveInfo(apkFile.getPath(), 0);
            return readVersionCodeFromPackageInfo(info);
        } catch (Exception ignored) {
            return 0L;
        }
    }

    private static long readInstalledVersionCode(PackageManager pm, String packageName) {
        try {
            PackageInfo info = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
                    : pm.getPackageInfo(packageName, 0);
            return readVersionCodeFromPackageInfo(info);
        } catch (Exception ignored) {
            return BuildConfig.VERSION_CODE;
        }
    }

    @SuppressWarnings("deprecation")
    private static long readVersionCodeFromPackageInfo(PackageInfo info) {
        if (info == null) return 0L;
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Set<String> readInstalledSigningDigests(PackageManager pm, String packageName) {
        try {
            int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? PackageManager.GET_SIGNING_CERTIFICATES | PackageManager.GET_SIGNATURES
                    : PackageManager.GET_SIGNATURES;
            PackageInfo info = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(flags))
                    : pm.getPackageInfo(packageName, flags);
            return extractSigningDigests(info);
        } catch (Exception ignored) {
            return Collections.emptySet();
        }
    }

    @SuppressWarnings("deprecation")
    private static Set<String> extractSigningDigests(PackageInfo info) {
        if (info == null) return Collections.emptySet();
        Set<String> digests = new HashSet<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && info.signingInfo != null) {
            SigningInfo signingInfo = info.signingInfo;
            Signature[] certs = signingInfo.hasMultipleSigners()
                    ? signingInfo.getApkContentsSigners()
                    : signingInfo.getSigningCertificateHistory();
            addSignatureDigests(certs, digests);
        }
        if (digests.isEmpty() && info.signatures != null) {
            addSignatureDigests(info.signatures, digests);
        }
        return digests;
    }

    private static void addSignatureDigests(Signature[] signatures, Set<String> target) {
        if (signatures == null) return;
        for (Signature sig : signatures) {
            if (sig == null) continue;
            try {
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                target.add(ApkUpdateVerifier.toHex(md.digest(sig.toByteArray())));
            } catch (Exception ignored) {
            }
        }
    }

    private HttpURLConnection openWithRedirects(
            Context context,
            String initialUrl,
            String expectedServerOrigin,
            boolean automatic,
            long taskId,
            AtomicBoolean cancelFlag
    ) throws IOException {
        return ApkUpdateVerifier.openSafeHttpConnection(
                initialUrl,
                currentFlavor(),
                expectedServerOrigin,
                MAX_REDIRECTS,
                CONNECT_TIMEOUT_MS,
                READ_TIMEOUT_MS,
                () -> isCancelledOrSuperseded(taskId, cancelFlag),
                conn -> {
                    if (automatic && !isNetworkEligibleForAutoDownload(context)) {
                        conn.disconnect();
                        throw new MeteredNetworkAbortException("Auto-download paused on cellular, metered, or unknown network");
                    }
                    if (!ApkUpdateVerifier.isTrustedDownloadHost(conn.getURL().toString(), expectedServerOrigin, currentFlavor())) {
                        conn.disconnect();
                        throw new IOException("Untrusted APK redirect host");
                    }
                    synchronized (downloadLock) {
                        if (isCancelledOrSuperseded(taskId, cancelFlag)) {
                            conn.disconnect();
                            throw new IOException("Cancelled");
                        }
                        activeConnection = conn;
                    }
                },
                activeSocketRef
        );
    }

    private void emitProgress(long taskId, AtomicBoolean cancelFlag, long loadedBytes, long totalBytes, int percent) {
        if (isCancelledOrSuperseded(taskId, cancelFlag)) {
            return;
        }
        JSObject data = new JSObject();
        data.put("loadedBytes", loadedBytes);
        data.put("totalBytes", totalBytes);
        data.put("percent", percent);
        notifyListeners(EVENT_PROGRESS, data);
    }

    private static void emitInstallStatusEvent(
            AndroidApkUpdaterPlugin plugin,
            String status,
            boolean launched,
            String message,
            String filePath,
            boolean fallbackRecommended,
            int sessionId
    ) {
        if (plugin == null) return;
        JSObject data = new JSObject();
        data.put("status", status);
        data.put("launched", launched);
        data.put("fallbackRecommended", fallbackRecommended);
        if (sessionId > 0) {
            data.put("sessionId", sessionId);
        }
        if (message != null && !message.trim().isEmpty()) {
            data.put("message", message.trim());
        }
        if (filePath != null && !filePath.trim().isEmpty()) {
            data.put("filePath", filePath);
        }
        plugin.notifyListeners(EVENT_INSTALL_STATUS, data);
    }

    private JSObject recoverOrCleanPersistedDownload(Context context, long installedVersionCode, boolean canInstall) {
        ApkUpdateInstallPolicy.PersistedUpdateState saved = readPersistedUpdateState(context);
        if (saved == null) {
            return null;
        }

        boolean fileValid = false;
        File cachedFile = saved.filePath == null ? null : new File(saved.filePath);
        try {
            File cacheDir = new File(context.getCacheDir(), APK_CACHE_SUBDIR).getCanonicalFile();
            if (cachedFile != null) {
                ApkUpdateVerifier.VerifiedApkRecord record = new ApkUpdateVerifier.VerifiedApkRecord(
                        cachedFile.getCanonicalPath(),
                        saved.sha256,
                        saved.sizeBytes
                );
                ApkUpdateVerifier.VerificationResult check = ApkUpdateVerifier.verifyFileForInstall(
                        cacheDir,
                        cachedFile,
                        record,
                        apkFile -> verifyApkArchive(context, apkFile)
                );
                fileValid = check.ok;
                if (fileValid) {
                    verifiedApkRecord = record;
                }
            }
        } catch (IOException ignored) {
            fileValid = false;
        }

        PackageInstaller.SessionInfo sessionInfo = getPackageInstallerSessionInfo(context, saved.sessionId);
        boolean activeSession = sessionInfo != null;
        boolean sealedSession = activeSession && isSessionSealed(sessionInfo);
        ApkUpdateInstallPolicy.RecoveryAction action = ApkUpdateInstallPolicy.reconcileRecoveredState(
                installedVersionCode,
                saved,
                fileValid,
                canInstall,
                activeSession,
                sealedSession,
                writingSessionInProcess
        );

        int recoveredSessionId = saved.sessionId;
        boolean recoveredPendingActionShown = saved.pendingActionShown;
        final String recoveredState;
        switch (action) {
            case COMPLETED_AND_CLEAN:
            case STALE_CLEAN:
                verifiedApkRecord = null;
                pendingConfirmationIntent = null;
                pendingConfirmationFilePath = null;
                if (!writingSessionInProcess) {
                    abandonUncommittedOwnSessionsQuietly(context);
                }
                clearPersistedUpdateState(context);
                if (cachedFile != null) {
                    ApkUpdateVerifier.deleteQuietly(cachedFile);
                }
                return null;

            case RECOVER_INSTALLING:
                recoveredState = ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING;
                if (ApkUpdateInstallPolicy.INSTALL_STATE_WRITING_SESSION.equals(saved.installState)
                        && !writingSessionInProcess
                        && sealedSession) {
                    updatePersistedInstallState(context, recoveredState, saved.sessionId, false);
                }
                break;

            case RECOVER_PENDING_USER_ACTION:
                recoveredState = ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION;
                break;

            case RECOVER_FALLBACK_DEFERRED:
                recoveredState = ApkUpdateInstallPolicy.INSTALL_STATE_FALLBACK_DEFERRED;
                break;

            case RECOVER_PERMISSION_REQUIRED:
                recoveredState = ApkUpdateInstallPolicy.INSTALL_STATE_PERMISSION_REQUIRED;
                break;

            case RECOVER_CANCELLED:
                recoveredState = ApkUpdateInstallPolicy.INSTALL_STATE_CANCELLED;
                break;

            case RECOVER_FAILED:
                recoveredState = ApkUpdateInstallPolicy.INSTALL_STATE_FAILED;
                if (ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING.equals(saved.installState) && !activeSession) {
                    recoveredSessionId = -1;
                    recoveredPendingActionShown = false;
                    updatePersistedInstallState(context, recoveredState, -1, false);
                }
                break;

            case RECOVER_DOWNLOADED:
                recoveredState = ApkUpdateInstallPolicy.INSTALL_STATE_DOWNLOADED;
                if ((ApkUpdateInstallPolicy.INSTALL_STATE_WRITING_SESSION.equals(saved.installState)
                        || ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING.equals(saved.installState))
                        && !writingSessionInProcess) {
                    abandonPackageInstallerSessionQuietly(context, saved.sessionId);
                    abandonUncommittedOwnSessionsQuietly(context);
                    recoveredSessionId = -1;
                    recoveredPendingActionShown = false;
                    updatePersistedInstallState(context, recoveredState, -1, false);
                }
                break;

            case NONE:
            default:
                return null;
        }

        JSObject obj = new JSObject();
        obj.put("filePath", verifiedApkRecord != null ? verifiedApkRecord.canonicalPath : saved.filePath);
        obj.put("sha256", saved.sha256);
        obj.put("sizeBytes", saved.sizeBytes);
        obj.put("version", saved.version);
        obj.put("versionCode", saved.versionCode);
        obj.put("installState", recoveredState);
        if (recoveredSessionId > 0) {
            obj.put("sessionId", recoveredSessionId);
        }
        obj.put("pendingActionShown", recoveredPendingActionShown);
        obj.put("hasPendingConfirmationIntent", pendingConfirmationIntent != null);
        return obj;
    }

    private void restoreVerifiedRecordFromPrefs(Context context, File targetFile) {
        ApkUpdateInstallPolicy.PersistedUpdateState saved = readPersistedUpdateState(context);
        if (saved == null || saved.filePath == null || saved.sha256 == null) return;
        try {
            String targetCanon = targetFile.getCanonicalPath();
            String savedCanon = new File(saved.filePath).getCanonicalPath();
            if (targetCanon.equals(savedCanon)) {
                verifiedApkRecord = new ApkUpdateVerifier.VerifiedApkRecord(savedCanon, saved.sha256, saved.sizeBytes);
            }
        } catch (IOException ignored) {
        }
    }

    private static void persistUpdateState(
            Context context,
            String filePath,
            String sha256,
            long sizeBytes,
            String version,
            long versionCode,
            String installState,
            int sessionId
    ) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit()
                .putString(PREF_FILE_PATH, filePath)
                .putString(PREF_SHA256, sha256)
                .putLong(PREF_SIZE_BYTES, sizeBytes)
                .putString(PREF_VERSION, version)
                .putLong(PREF_VERSION_CODE, versionCode)
                .putString(PREF_INSTALL_STATE, installState)
                .putInt(PREF_SESSION_ID, sessionId)
                .putBoolean(PREF_PENDING_ACTION_SHOWN, false)
                .commit();
    }

    private static void updatePersistedInstallState(Context context, String installState, int sessionId) {
        updatePersistedInstallState(context, installState, sessionId, false);
    }

    private static void updatePersistedInstallState(
            Context context,
            String installState,
            int sessionId,
            boolean pendingActionShown
    ) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        if (!prefs.contains(PREF_FILE_PATH)) return;
        SharedPreferences.Editor editor = prefs.edit()
                .putString(PREF_INSTALL_STATE, installState)
                .putBoolean(PREF_PENDING_ACTION_SHOWN, pendingActionShown);
        if (sessionId > 0) {
            editor.putInt(PREF_SESSION_ID, sessionId);
        } else {
            editor.remove(PREF_SESSION_ID);
        }
        editor.commit();
    }

    private static ApkUpdateInstallPolicy.PersistedUpdateState readPersistedUpdateState(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String filePath = prefs.getString(PREF_FILE_PATH, null);
        String sha256 = prefs.getString(PREF_SHA256, null);
        long sizeBytes = prefs.getLong(PREF_SIZE_BYTES, 0L);
        String version = prefs.getString(PREF_VERSION, null);
        long versionCode = prefs.getLong(PREF_VERSION_CODE, 0L);
        String installState = prefs.getString(PREF_INSTALL_STATE, ApkUpdateInstallPolicy.INSTALL_STATE_NONE);
        int sessionId = prefs.getInt(PREF_SESSION_ID, -1);
        boolean pendingActionShown = prefs.getBoolean(PREF_PENDING_ACTION_SHOWN, false);
        if (filePath == null || sha256 == null || sizeBytes <= 0L || versionCode <= 0L) {
            return null;
        }
        return new ApkUpdateInstallPolicy.PersistedUpdateState(
                filePath,
                sha256,
                sizeBytes,
                version,
                versionCode,
                installState,
                sessionId,
                pendingActionShown
        );
    }

    private static void clearPersistedUpdateState(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().clear().commit();
    }

    @SuppressWarnings("deprecation")
    private static String[] readInstallSourcePackages(PackageManager pm, String packageName) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                InstallSourceInfo info = pm.getInstallSourceInfo(packageName);
                return new String[] {
                        info.getInstallingPackageName(),
                        info.getInitiatingPackageName()
                };
            }
            return new String[] { pm.getInstallerPackageName(packageName), null };
        } catch (Exception ignored) {
            return new String[] { null, null };
        }
    }

    private static boolean isPlayStoreManaged(Context context) {
        String[] sources = readInstallSourcePackages(context.getPackageManager(), context.getPackageName());
        return ApkUpdateInstallPolicy.isPlayStoreInstaller(sources[0], sources[1]);
    }

    private static PackageInstaller.SessionInfo getPackageInstallerSessionInfo(Context context, int sessionId) {
        if (sessionId <= 0) return null;
        try {
            PackageInstaller installer = context.getPackageManager().getPackageInstaller();
            return installer.getSessionInfo(sessionId);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static boolean isSessionSealed(PackageInstaller.SessionInfo info) {
        if (info == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                Object result = PackageInstaller.SessionInfo.class.getMethod("isSealed").invoke(info);
                if (result instanceof Boolean) {
                    return (Boolean) result;
                }
            } catch (Exception ignored) {
                return false;
            }
        }
        return true;
    }

    private static void abandonPackageInstallerSessionQuietly(Context context, int sessionId) {
        if (sessionId <= 0) return;
        try {
            PackageInstaller installer = context.getPackageManager().getPackageInstaller();
            installer.abandonSession(sessionId);
        } catch (Exception ignored) {
        }
    }

    private static void abandonUncommittedOwnSessionsQuietly(Context context) {
        try {
            PackageInstaller installer = context.getPackageManager().getPackageInstaller();
            for (PackageInstaller.SessionInfo info : installer.getMySessions()) {
                if (info != null && !isSessionSealed(info)) {
                    try {
                        installer.abandonSession(info.getSessionId());
                    } catch (Exception ignored) {
                    }
                }
            }
        } catch (Exception ignored) {
        }
    }

    @SuppressWarnings("deprecation")
    private static boolean isNetworkEligibleForAutoDownload(Context context) {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return false;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network activeNetwork = cm.getActiveNetwork();
                if (activeNetwork == null) {
                    return false;
                }
                NetworkCapabilities caps = cm.getNetworkCapabilities(activeNetwork);
                if (caps == null) {
                    return false;
                }
                boolean hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
                boolean isCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
                boolean isNotMetered = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
                boolean cmMetered = cm.isActiveNetworkMetered();
                return ApkUpdateInstallPolicy.isNetworkEligibleForAutoDownload(
                        hasInternet,
                        isCellular,
                        isNotMetered,
                        cmMetered
                );
            }
            NetworkInfo activeInfo = cm.getActiveNetworkInfo();
            if (activeInfo == null || !activeInfo.isConnected()) {
                return false;
            }
            boolean isCellular = activeInfo.getType() == ConnectivityManager.TYPE_MOBILE;
            return ApkUpdateInstallPolicy.isNetworkEligibleForAutoDownload(
                    true,
                    isCellular,
                    !cm.isActiveNetworkMetered(),
                    cm.isActiveNetworkMetered()
            );
        } catch (Exception ignored) {
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    private static Intent readExtraIntent(Intent container) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return container.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class);
        }
        return container.getParcelableExtra(Intent.EXTRA_INTENT);
    }

    private static String currentFlavor() {
        return BuildConfig.HAS_FCM
                ? ApkUpdateVerifier.FLAVOR_WITH_FCM
                : ApkUpdateVerifier.FLAVOR_WITHOUT_FCM;
    }

    private static boolean canRequestPackageInstalls(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        return context.getPackageManager().canRequestPackageInstalls();
    }

    private boolean launchIntentOnActivity(Intent intent) {
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            return false;
        }
        try {
            if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
                activity.startActivity(intent);
                return true;
            }
            activity.runOnUiThread(() -> {
                try {
                    activity.startActivity(intent);
                } catch (ActivityNotFoundException | SecurityException ignored) {
                }
            });
            return true;
        } catch (RuntimeException e) {
            return false;
        }
    }

    private boolean launchIntent(Context context, Intent intent) {
        try {
            Activity activity = getActivity();
            if (activity != null && !activity.isFinishing() && !activity.isDestroyed()) {
                activity.startActivity(intent);
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
            }
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            return false;
        }
    }

    private static File ensureApkCacheDir(Context context) throws IOException {
        File dir = new File(context.getCacheDir(), APK_CACHE_SUBDIR);
        if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("Cannot create cache dir: " + dir.getAbsolutePath());
        }
        return dir.getCanonicalFile();
    }

    private static Long readPositiveLong(PluginCall call, String key) {
        Object raw = call.getData().opt(key);
        if (raw instanceof Number) {
            long val = ((Number) raw).longValue();
            return val > 0L ? val : null;
        }
        if (raw instanceof String) {
            try {
                long val = Long.parseLong(((String) raw).trim());
                return val > 0L ? val : null;
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    private static String sanitizeVersionToken(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "update";
        String cleaned = raw.trim().replaceAll("[^A-Za-z0-9._-]", "_");
        if (cleaned.length() > 48) {
            cleaned = cleaned.substring(0, 48);
        }
        return cleaned.isEmpty() ? "update" : cleaned;
    }
}
