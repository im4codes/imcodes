package com.im.codes;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ApkUpdateInstallPolicyTest {

    @Test
    public void playStoreInstallerIsolationDisablesUpdatesWhileDirectSideloadAndSelfUpdateAllowThem() {
        assertTrue(ApkUpdateInstallPolicy.isPlayStoreInstaller("com.android.vending", null));
        assertTrue(ApkUpdateInstallPolicy.isPlayStoreInstaller(null, "com.android.vending"));
        assertFalse(ApkUpdateInstallPolicy.isPlayStoreInstaller("com.android.chrome", "com.android.packageinstaller"));
        assertFalse(ApkUpdateInstallPolicy.isPlayStoreInstaller("com.im.codes", "com.im.codes"));
        assertFalse(ApkUpdateInstallPolicy.isPlayStoreInstaller(null, null));

        assertEquals(
                ApkUpdateInstallPolicy.InstallStrategy.BLOCKED_PLAY_STORE,
                ApkUpdateInstallPolicy.selectInstallStrategy(36, true, true, false)
        );
        assertEquals(
                ApkUpdateInstallPolicy.InstallStrategy.PERMISSION_REQUIRED,
                ApkUpdateInstallPolicy.selectInstallStrategy(31, false, false, false)
        );
    }

    @Test
    public void installStrategyMatrixCoversMinSdkToAndroid36AndActionViewFallback() {
        // Android 7..11 (API 24..30) cannot use USER_ACTION_NOT_REQUIRED -> always fallback to ACTION_VIEW
        assertEquals(
                ApkUpdateInstallPolicy.InstallStrategy.ACTION_VIEW_FALLBACK,
                ApkUpdateInstallPolicy.selectInstallStrategy(24, false, true, false)
        );
        assertEquals(
                ApkUpdateInstallPolicy.InstallStrategy.ACTION_VIEW_FALLBACK,
                ApkUpdateInstallPolicy.selectInstallStrategy(30, false, true, false)
        );

        // Android 12..16 (API 31..36) selects PackageInstaller USER_ACTION_NOT_REQUIRED when permitted
        assertEquals(
                ApkUpdateInstallPolicy.InstallStrategy.PACKAGE_INSTALLER_UNPROMPTED,
                ApkUpdateInstallPolicy.selectInstallStrategy(31, false, true, false)
        );
        assertEquals(
                ApkUpdateInstallPolicy.InstallStrategy.PACKAGE_INSTALLER_UNPROMPTED,
                ApkUpdateInstallPolicy.selectInstallStrategy(36, false, true, false)
        );

        // Explicit fallback flag switches back to ACTION_VIEW even on API 36
        assertEquals(
                ApkUpdateInstallPolicy.InstallStrategy.ACTION_VIEW_FALLBACK,
                ApkUpdateInstallPolicy.selectInstallStrategy(36, false, true, true)
        );

        // Official targetSdk floors per Android version
        assertFalse(ApkUpdateInstallPolicy.supportsUnpromptedPackageInstaller(30));
        assertTrue(ApkUpdateInstallPolicy.supportsUnpromptedPackageInstaller(31));
        assertTrue(ApkUpdateInstallPolicy.meetsUnpromptedTargetSdkFloor(31, 29));
        assertFalse(ApkUpdateInstallPolicy.meetsUnpromptedTargetSdkFloor(33, 29));
        assertTrue(ApkUpdateInstallPolicy.meetsUnpromptedTargetSdkFloor(34, 31));
        assertTrue(ApkUpdateInstallPolicy.meetsUnpromptedTargetSdkFloor(35, 33));
        assertTrue(ApkUpdateInstallPolicy.meetsUnpromptedTargetSdkFloor(36, 36));
        assertFalse(ApkUpdateInstallPolicy.meetsUnpromptedTargetSdkFloor(36, 33));
    }

    @Test
    public void pendingIntentFlagsRequireMutableForTarget35PlusAndExplicitStatusHandlingDistinguishesForegroundVsBackground() {
        int flags30 = ApkUpdateInstallPolicy.resolveStatusPendingIntentFlags(30);
        assertEquals(ApkUpdateInstallPolicy.FLAG_UPDATE_CURRENT, flags30);

        int flags35Plus = ApkUpdateInstallPolicy.resolveStatusPendingIntentFlags(36);
        assertTrue((flags35Plus & ApkUpdateInstallPolicy.FLAG_UPDATE_CURRENT) != 0);
        assertTrue((flags35Plus & ApkUpdateInstallPolicy.FLAG_MUTABLE) != 0);

        // Foreground pending_user_action launches immediately; background defers to avoid BAL block
        assertEquals(
                ApkUpdateInstallPolicy.StatusOutcome.PENDING_USER_ACTION_FOREGROUND,
                ApkUpdateInstallPolicy.resolvePackageInstallerOutcome(
                        ApkUpdateInstallPolicy.PI_STATUS_PENDING_USER_ACTION,
                        true,
                        true
                )
        );
        assertEquals(
                ApkUpdateInstallPolicy.StatusOutcome.PENDING_USER_ACTION_DEFERRED,
                ApkUpdateInstallPolicy.resolvePackageInstallerOutcome(
                        ApkUpdateInstallPolicy.PI_STATUS_PENDING_USER_ACTION,
                        false,
                        true
                )
        );

        // Aborted retains verified cache without immediate loop into ACTION_VIEW
        ApkUpdateInstallPolicy.StatusOutcome abortedOutcome = ApkUpdateInstallPolicy.resolvePackageInstallerOutcome(
                ApkUpdateInstallPolicy.PI_STATUS_FAILURE_ABORTED,
                true,
                true
        );
        assertEquals(ApkUpdateInstallPolicy.StatusOutcome.CANCELLED_RETAIN_CACHE, abortedOutcome);
        assertTrue(ApkUpdateInstallPolicy.shouldRetainVerifiedApkAfterOutcome(abortedOutcome));

        // Recoverable PackageInstaller failure triggers ACTION_VIEW fallback and retains verified cache
        ApkUpdateInstallPolicy.StatusOutcome fallbackOutcome = ApkUpdateInstallPolicy.resolvePackageInstallerOutcome(
                ApkUpdateInstallPolicy.PI_STATUS_FAILURE,
                true,
                true
        );
        assertEquals(ApkUpdateInstallPolicy.StatusOutcome.FAILED_FALLBACK_ACTION_VIEW, fallbackOutcome);
        assertTrue(ApkUpdateInstallPolicy.shouldRetainVerifiedApkAfterOutcome(fallbackOutcome));

        // Background PackageInstaller failure with ACTION_VIEW allowed defers fallback safely to foreground
        ApkUpdateInstallPolicy.StatusOutcome bgFallbackOutcome = ApkUpdateInstallPolicy.resolvePackageInstallerOutcome(
                ApkUpdateInstallPolicy.PI_STATUS_FAILURE,
                false,
                true
        );
        assertEquals(ApkUpdateInstallPolicy.StatusOutcome.FAILED_FALLBACK_DEFERRED, bgFallbackOutcome);
        assertTrue(ApkUpdateInstallPolicy.shouldRetainVerifiedApkAfterOutcome(bgFallbackOutcome));

        assertFalse(ApkUpdateInstallPolicy.shouldRetainVerifiedApkAfterOutcome(
                ApkUpdateInstallPolicy.StatusOutcome.SUCCEEDED
        ));
    }

    @Test
    public void networkEligibilityRejectsUnmeteredCellularMeteredWifiAndUnknownNetworks() {
        assertTrue(ApkUpdateInstallPolicy.isNetworkEligibleForAutoDownload(true, false, true, false));
        // Unmetered cellular MUST still be blocked from auto-downloading
        assertFalse(ApkUpdateInstallPolicy.isNetworkEligibleForAutoDownload(true, true, true, false));
        // Metered Wi-Fi or missing NOT_METERED capability MUST be blocked
        assertFalse(ApkUpdateInstallPolicy.isNetworkEligibleForAutoDownload(true, false, false, false));
        assertFalse(ApkUpdateInstallPolicy.isNetworkEligibleForAutoDownload(true, false, true, true));
        // Unknown / no internet MUST fail closed
        assertFalse(ApkUpdateInstallPolicy.isNetworkEligibleForAutoDownload(false, false, true, false));
    }

    @Test
    public void staleInstallCallbacksAreRejectedAcrossSessionIdsAndVersions() {
        ApkUpdateInstallPolicy.PersistedUpdateState activeV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING,
                202
        );
        assertTrue(ApkUpdateInstallPolicy.isMatchingInstallCallback(
                activeV5, 202, "a".repeat(64), 5L, "/cache/apk-updates/imcodes-1.5.apk"
        ));
        assertFalse(ApkUpdateInstallPolicy.isMatchingInstallCallback(
                activeV5, 199, "a".repeat(64), 5L, "/cache/apk-updates/imcodes-1.5.apk"
        ));
        assertFalse(ApkUpdateInstallPolicy.isMatchingInstallCallback(
                activeV5, 202, "b".repeat(64), 5L, "/cache/apk-updates/imcodes-1.5.apk"
        ));
        assertFalse(ApkUpdateInstallPolicy.isMatchingInstallCallback(
                activeV5, 202, "a".repeat(64), 4L, "/cache/apk-updates/imcodes-1.5.apk"
        ));
        assertFalse(ApkUpdateInstallPolicy.isMatchingInstallCallback(
                null, 202, "a".repeat(64), 5L, "/cache/apk-updates/imcodes-1.5.apk"
        ));
    }

    @Test
    public void reconcileRecoveredStatePreservesValidApkAcrossKillFailureCancelAndCleansAfterUpgrade() {
        ApkUpdateInstallPolicy.PersistedUpdateState pendingUnshownV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION,
                101,
                false
        );
        assertFalse(pendingUnshownV5.pendingActionShown);
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_PENDING_USER_ACTION,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, pendingUnshownV5, true, true, false, false, false)
        );

        ApkUpdateInstallPolicy.PersistedUpdateState pendingShownV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION,
                101,
                true
        );
        assertTrue(pendingShownV5.pendingActionShown);
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_PENDING_USER_ACTION,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, pendingShownV5, true, true, false, false, false)
        );

        ApkUpdateInstallPolicy.PersistedUpdateState writingV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_WRITING_SESSION,
                105
        );
        // Active stream write in the live process keeps INSTALLING
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_INSTALLING,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, writingV5, true, true, true, false, true)
        );
        // Process killed mid-write (unsealed session after restart) recovers to retryable DOWNLOADED (abandoning session)
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_DOWNLOADED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, writingV5, true, true, true, false, false)
        );
        // Process killed mid-write where session already vanished recovers cleanly to retryable DOWNLOADED
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_DOWNLOADED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, writingV5, true, true, false, false, false)
        );
        // Edge window: session already sealed before prefs healed to INSTALLING -> RECOVER_INSTALLING
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_INSTALLING,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, writingV5, true, true, true, true, false)
        );

        ApkUpdateInstallPolicy.PersistedUpdateState installingV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_INSTALLING,
                102
        );
        // Active sealed PackageInstaller session prevents duplicate session creation on restart
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_INSTALLING,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, installingV5, true, true, true, true, false)
        );
        // Unsealed session (killed right before session.commit()) recovers cleanly to retryable DOWNLOADED
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_DOWNLOADED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, installingV5, true, true, true, false, false)
        );
        // Vanished committed session degrades to manual retry without auto-re-submit loop
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_FAILED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, installingV5, true, true, false, false, false)
        );

        ApkUpdateInstallPolicy.PersistedUpdateState cancelledV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_CANCELLED,
                -1
        );
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_CANCELLED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, cancelledV5, true, true, false)
        );

        ApkUpdateInstallPolicy.PersistedUpdateState deferredV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_FALLBACK_DEFERRED,
                -1
        );
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_FALLBACK_DEFERRED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, deferredV5, true, true, false)
        );

        ApkUpdateInstallPolicy.PersistedUpdateState failedV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_FAILED,
                -1
        );
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_FAILED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, failedV5, true, true, false)
        );

        // If process was terminated during PackageInstaller replacement and app restarted at versionCode 5 -> completed!
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.COMPLETED_AND_CLEAN,
                ApkUpdateInstallPolicy.reconcileRecoveredState(5L, failedV5, true, true, false)
        );

        // Missing/corrupted APK file cleans stale persisted record
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.STALE_CLEAN,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, failedV5, false, true, false)
        );
    }
}
