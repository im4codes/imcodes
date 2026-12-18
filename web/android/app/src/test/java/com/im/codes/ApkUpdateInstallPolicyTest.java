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

        assertFalse(ApkUpdateInstallPolicy.shouldRetainVerifiedApkAfterOutcome(
                ApkUpdateInstallPolicy.StatusOutcome.SUCCEEDED
        ));
    }

    @Test
    public void reconcileRecoveredStatePreservesValidApkAcrossKillFailureCancelAndCleansAfterUpgrade() {
        ApkUpdateInstallPolicy.PersistedUpdateState pendingV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_PENDING_USER_ACTION
        );
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_PENDING_USER_ACTION,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, pendingV5, true, true)
        );

        ApkUpdateInstallPolicy.PersistedUpdateState failedV5 = new ApkUpdateInstallPolicy.PersistedUpdateState(
                "/cache/apk-updates/imcodes-1.5.apk",
                "a".repeat(64),
                12345L,
                "1.5",
                5L,
                ApkUpdateInstallPolicy.INSTALL_STATE_FAILED
        );
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.RECOVER_DOWNLOADED,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, failedV5, true, true)
        );

        // If process was terminated during PackageInstaller replacement and app restarted at versionCode 5 -> completed!
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.COMPLETED_AND_CLEAN,
                ApkUpdateInstallPolicy.reconcileRecoveredState(5L, failedV5, true, true)
        );

        // Missing/corrupted APK file cleans stale persisted record
        assertEquals(
                ApkUpdateInstallPolicy.RecoveryAction.STALE_CLEAN,
                ApkUpdateInstallPolicy.reconcileRecoveredState(4L, failedV5, false, true)
        );
    }
}
