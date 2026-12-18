package com.im.codes;

/**
 * Pure-Java installation decision policy, Play Store vs. direct-sideload detection,
 * targetSdk / API matrix checks, and process-restart recovery reconciliation for Android APK updates.
 *
 * <h2>Official Android PackageInstaller Unprompted-Update Matrix</h2>
 * <ul>
 *   <li><b>Manifest permission</b>: {@code android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION}
 *       plus {@code android.permission.REQUEST_INSTALL_PACKAGES}.</li>
 *   <li><b>User install permission</b>: {@code PackageManager.canRequestPackageInstalls()} must be {@code true}
 *       on Android 8.0+ (API 26+).</li>
 *   <li><b>Minimum OS level</b>: Android 12 (API 31) for
 *       {@code SessionParams.setRequireUserAction(USER_ACTION_NOT_REQUIRED)}. Devices on API 24-30
 *       cannot use unprompted PackageInstaller updates and fall back to {@code Intent.ACTION_VIEW}.</li>
 *   <li><b>Installer relationship</b>: Per Android's {@code PackageInstaller.SessionParams.setRequireUserAction}
 *       contract, the installer app must either be <i>updating itself</i> (target package == installer package)
 *       OR be the <i>installer of record</i> / update owner of the installed package. Consequently, the first
 *       self-update after a browser/file-manager sideload satisfies the "updating itself" branch, though OEM
 *       or update-ownership policies may still emit {@code STATUS_PENDING_USER_ACTION}; subsequent updates
 *       installed by {@code com.im.codes} also hold installer-of-record status.</li>
 *   <li><b>Update ownership (Android 14+ / API 34)</b>: {@code setRequestUpdateOwnership(true)} only takes
 *       effect on initial install and requires {@code ENFORCE_UPDATE_OWNERSHIP}; non-privileged self-updates
 *       do not rely on it and handle {@code STATUS_PENDING_USER_ACTION} if ownership differs.</li>
 *   <li><b>Target SDK floor on incoming APK</b>: API 31-32 requires {@code targetSdk >= 29};
 *       API 33 requires {@code >= 30}; API 34 requires {@code >= 31}; API 35 requires {@code >= 33};
 *       API 36 requires {@code >= 34}; API 37 requires {@code >= 35}. This app compiles/targets SDK 36.</li>
 *   <li><b>statusReceiver PendingIntent mutability (targetSdk >= 35)</b>: Android 15+ rejects immutable
 *       {@code statusReceiver} intents passed to {@code PackageInstaller.Session.commit(...)}, while Android 14+
 *       rejects {@code FLAG_MUTABLE} combined with an implicit {@code Intent}. Always supply an <b>explicit</b>
 *       {@code Intent} targeting {@code ApkUpdateInstallReceiver} with {@code FLAG_UPDATE_CURRENT | FLAG_MUTABLE}
 *       on API 31+.</li>
 *   <li><b>Play Store vs. Direct-install isolation</b>: {@code build.gradle} only defines push flavors
 *       ({@code withFcm}/{@code withoutFcm}). Runtime installation via Google Play ({@code com.android.vending})
 *       is detected from {@code InstallSourceInfo} / {@code getInstallerPackageName} and disables in-app
 *       self-updates completely.</li>
 * </ul>
 */
final class ApkUpdateInstallPolicy {

    static final String PLAY_STORE_INSTALLER_PACKAGE = "com.android.vending";

    static final int ANDROID_8_O = 26;
    static final int ANDROID_12_S = 31;
    static final int ANDROID_13_T = 33;
    static final int ANDROID_14_U = 34;
    static final int ANDROID_15_V = 35;
    static final int ANDROID_16_B = 36;

    // Matching android.content.pm.PackageInstaller status codes without requiring API 31 compile stubs in JVM tests.
    static final int PI_STATUS_PENDING_USER_ACTION = -1;
    static final int PI_STATUS_SUCCESS = 0;
    static final int PI_STATUS_FAILURE = 1;
    static final int PI_STATUS_FAILURE_BLOCKED = 2;
    static final int PI_STATUS_FAILURE_ABORTED = 3;
    static final int PI_STATUS_FAILURE_INVALID = 4;
    static final int PI_STATUS_FAILURE_CONFLICT = 5;
    static final int PI_STATUS_FAILURE_STORAGE = 6;
    static final int PI_STATUS_FAILURE_INCOMPATIBLE = 7;

    // Matching PendingIntent.FLAG_UPDATE_CURRENT (0x08000000) and PendingIntent.FLAG_MUTABLE (0x02000000).
    static final int FLAG_UPDATE_CURRENT = 0x08000000;
    static final int FLAG_MUTABLE = 0x02000000;

    static final String INSTALL_STATE_NONE = "none";
    static final String INSTALL_STATE_DOWNLOADED = "downloaded";
    static final String INSTALL_STATE_PERMISSION_REQUIRED = "permission_required";
    static final String INSTALL_STATE_WRITING_SESSION = "writing_session";
    static final String INSTALL_STATE_INSTALLING = "installing";
    static final String INSTALL_STATE_PENDING_USER_ACTION = "pending_user_action";
    static final String INSTALL_STATE_FALLBACK_DEFERRED = "fallback_deferred";
    static final String INSTALL_STATE_CANCELLED = "cancelled";
    static final String INSTALL_STATE_FAILED = "failed";

    enum InstallStrategy {
        BLOCKED_PLAY_STORE,
        PERMISSION_REQUIRED,
        PACKAGE_INSTALLER_UNPROMPTED,
        ACTION_VIEW_FALLBACK
    }

    enum PendingActionHandling {
        LAUNCH_CONFIRMATION_NOW,
        DEFER_TO_FOREGROUND
    }

    enum StatusOutcome {
        PENDING_USER_ACTION_FOREGROUND,
        PENDING_USER_ACTION_DEFERRED,
        SUCCEEDED,
        CANCELLED_RETAIN_CACHE,
        FAILED_FALLBACK_ACTION_VIEW,
        FAILED_FALLBACK_DEFERRED,
        FAILED_RETAIN_CACHE
    }

    enum RecoveryAction {
        NONE,
        COMPLETED_AND_CLEAN,
        RECOVER_DOWNLOADED,
        RECOVER_INSTALLING,
        RECOVER_PENDING_USER_ACTION,
        RECOVER_FALLBACK_DEFERRED,
        RECOVER_PERMISSION_REQUIRED,
        RECOVER_CANCELLED,
        RECOVER_FAILED,
        STALE_CLEAN
    }

    static final class PersistedUpdateState {
        final String filePath;
        final String sha256;
        final long sizeBytes;
        final String version;
        final long versionCode;
        final String installState;
        final int sessionId;
        final boolean pendingActionShown;

        PersistedUpdateState(
                String filePath,
                String sha256,
                long sizeBytes,
                String version,
                long versionCode,
                String installState,
                int sessionId
        ) {
            this(filePath, sha256, sizeBytes, version, versionCode, installState, sessionId, false);
        }

        PersistedUpdateState(
                String filePath,
                String sha256,
                long sizeBytes,
                String version,
                long versionCode,
                String installState,
                int sessionId,
                boolean pendingActionShown
        ) {
            this.filePath = filePath;
            this.sha256 = sha256;
            this.sizeBytes = sizeBytes;
            this.version = version;
            this.versionCode = versionCode;
            this.installState = installState;
            this.sessionId = sessionId;
            this.pendingActionShown = pendingActionShown;
        }
    }

    private ApkUpdateInstallPolicy() {}

    static boolean isPlayStoreInstaller(String installingPackage, String initiatingPackage) {
        return PLAY_STORE_INSTALLER_PACKAGE.equals(installingPackage)
                || PLAY_STORE_INSTALLER_PACKAGE.equals(initiatingPackage);
    }

    static boolean supportsUnpromptedPackageInstaller(int sdkInt) {
        return sdkInt >= ANDROID_12_S;
    }

    static int minTargetSdkForUnpromptedUpdate(int deviceSdkInt) {
        if (deviceSdkInt < ANDROID_12_S) return Integer.MAX_VALUE;
        if (deviceSdkInt <= 32) return 29;
        if (deviceSdkInt == ANDROID_13_T) return 30;
        if (deviceSdkInt == ANDROID_14_U) return 31;
        if (deviceSdkInt == ANDROID_15_V) return 33;
        if (deviceSdkInt == ANDROID_16_B) return 34;
        return 35;
    }

    static boolean meetsUnpromptedTargetSdkFloor(int deviceSdkInt, int incomingAppTargetSdk) {
        return incomingAppTargetSdk >= minTargetSdkForUnpromptedUpdate(deviceSdkInt);
    }

    static int resolveStatusPendingIntentFlags(int sdkInt) {
        if (sdkInt >= ANDROID_12_S) {
            return FLAG_UPDATE_CURRENT | FLAG_MUTABLE;
        }
        return FLAG_UPDATE_CURRENT;
    }

    static InstallStrategy selectInstallStrategy(
            int sdkInt,
            boolean isPlayStoreManaged,
            boolean canRequestPackageInstalls,
            boolean preferFallbackActionView
    ) {
        if (isPlayStoreManaged) {
            return InstallStrategy.BLOCKED_PLAY_STORE;
        }
        if (sdkInt >= ANDROID_8_O && !canRequestPackageInstalls) {
            return InstallStrategy.PERMISSION_REQUIRED;
        }
        if (!preferFallbackActionView && supportsUnpromptedPackageInstaller(sdkInt)) {
            return InstallStrategy.PACKAGE_INSTALLER_UNPROMPTED;
        }
        return InstallStrategy.ACTION_VIEW_FALLBACK;
    }

    static PendingActionHandling decidePendingUserActionHandling(boolean hasForegroundActivity) {
        return hasForegroundActivity
                ? PendingActionHandling.LAUNCH_CONFIRMATION_NOW
                : PendingActionHandling.DEFER_TO_FOREGROUND;
    }

    static boolean isNetworkEligibleForAutoDownload(
            boolean hasInternetCapability,
            boolean isCellularTransport,
            boolean isNotMeteredCapability,
            boolean isActiveNetworkMetered
    ) {
        return hasInternetCapability
                && !isCellularTransport
                && isNotMeteredCapability
                && !isActiveNetworkMetered;
    }

    static boolean isMatchingInstallCallback(
            PersistedUpdateState saved,
            int callbackSessionId,
            String callbackSha256,
            long callbackVersionCode,
            String callbackFilePath
    ) {
        if (saved == null) {
            return false;
        }
        if (saved.sessionId > 0 && callbackSessionId > 0 && saved.sessionId != callbackSessionId) {
            return false;
        }
        if (callbackSha256 != null && saved.sha256 != null && !callbackSha256.equalsIgnoreCase(saved.sha256)) {
            return false;
        }
        if (callbackVersionCode > 0L && saved.versionCode > 0L && callbackVersionCode != saved.versionCode) {
            return false;
        }
        if (callbackFilePath != null && saved.filePath != null && !callbackFilePath.equals(saved.filePath)) {
            return false;
        }
        return true;
    }

    static StatusOutcome resolvePackageInstallerOutcome(
            int piStatus,
            boolean hasForegroundActivity,
            boolean actionViewFallbackAllowed
    ) {
        if (piStatus == PI_STATUS_SUCCESS) {
            return StatusOutcome.SUCCEEDED;
        }
        if (piStatus == PI_STATUS_PENDING_USER_ACTION) {
            return decidePendingUserActionHandling(hasForegroundActivity) == PendingActionHandling.LAUNCH_CONFIRMATION_NOW
                    ? StatusOutcome.PENDING_USER_ACTION_FOREGROUND
                    : StatusOutcome.PENDING_USER_ACTION_DEFERRED;
        }
        if (piStatus == PI_STATUS_FAILURE_ABORTED) {
            return StatusOutcome.CANCELLED_RETAIN_CACHE;
        }
        if (actionViewFallbackAllowed
                && piStatus != PI_STATUS_FAILURE_CONFLICT
                && piStatus != PI_STATUS_FAILURE_INCOMPATIBLE
                && piStatus != PI_STATUS_FAILURE_STORAGE) {
            return hasForegroundActivity
                    ? StatusOutcome.FAILED_FALLBACK_ACTION_VIEW
                    : StatusOutcome.FAILED_FALLBACK_DEFERRED;
        }
        return StatusOutcome.FAILED_RETAIN_CACHE;
    }

    static boolean shouldRetainVerifiedApkAfterOutcome(StatusOutcome outcome) {
        return outcome != StatusOutcome.SUCCEEDED;
    }

    static RecoveryAction reconcileRecoveredState(
            long installedVersionCode,
            PersistedUpdateState saved,
            boolean cachedApkStillValid,
            boolean canRequestPackageInstalls,
            boolean activeSystemSessionExists
    ) {
        return reconcileRecoveredState(
                installedVersionCode,
                saved,
                cachedApkStillValid,
                canRequestPackageInstalls,
                activeSystemSessionExists,
                activeSystemSessionExists,
                false
        );
    }

    static RecoveryAction reconcileRecoveredState(
            long installedVersionCode,
            PersistedUpdateState saved,
            boolean cachedApkStillValid,
            boolean canRequestPackageInstalls,
            boolean activeSystemSessionExists,
            boolean activeSystemSessionSealed,
            boolean writingInCurrentProcess
    ) {
        if (saved == null || saved.versionCode <= 0L) {
            return RecoveryAction.NONE;
        }
        if (installedVersionCode >= saved.versionCode) {
            return RecoveryAction.COMPLETED_AND_CLEAN;
        }
        if (!cachedApkStillValid || saved.filePath == null || saved.filePath.trim().isEmpty()) {
            return RecoveryAction.STALE_CLEAN;
        }
        if (INSTALL_STATE_WRITING_SESSION.equals(saved.installState)) {
            if (writingInCurrentProcess || (activeSystemSessionExists && activeSystemSessionSealed)) {
                return RecoveryAction.RECOVER_INSTALLING;
            }
            return RecoveryAction.RECOVER_DOWNLOADED;
        }
        if (INSTALL_STATE_INSTALLING.equals(saved.installState)) {
            if (activeSystemSessionExists) {
                return activeSystemSessionSealed ? RecoveryAction.RECOVER_INSTALLING : RecoveryAction.RECOVER_DOWNLOADED;
            }
            return RecoveryAction.RECOVER_FAILED;
        }
        if (INSTALL_STATE_CANCELLED.equals(saved.installState)) {
            return RecoveryAction.RECOVER_CANCELLED;
        }
        if (INSTALL_STATE_FAILED.equals(saved.installState)) {
            return RecoveryAction.RECOVER_FAILED;
        }
        if (INSTALL_STATE_FALLBACK_DEFERRED.equals(saved.installState)) {
            return RecoveryAction.RECOVER_FALLBACK_DEFERRED;
        }
        if (INSTALL_STATE_PENDING_USER_ACTION.equals(saved.installState)) {
            return RecoveryAction.RECOVER_PENDING_USER_ACTION;
        }
        if (INSTALL_STATE_PERMISSION_REQUIRED.equals(saved.installState) && !canRequestPackageInstalls) {
            return RecoveryAction.RECOVER_PERMISSION_REQUIRED;
        }
        return RecoveryAction.RECOVER_DOWNLOADED;
    }
}
