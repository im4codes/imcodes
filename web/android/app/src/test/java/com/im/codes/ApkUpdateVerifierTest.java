package com.im.codes;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ApkUpdateVerifierTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void verifyParsedApkIdentityEnforcesPackageAndStrictFlavorIsolation() {
        ApkUpdateVerifier.VerificationResult okWithFcm = ApkUpdateVerifier.verifyParsedApkIdentity(
                "com.im.codes",
                "withFcm",
                "com.im.codes",
                "withFcm",
                Collections.singletonList(ApkUpdateVerifier.SERVICE_FCM)
        );
        assertTrue(okWithFcm.ok);

        ApkUpdateVerifier.VerificationResult okWithoutFcm = ApkUpdateVerifier.verifyParsedApkIdentity(
                "com.im.codes",
                "withoutFcm",
                "com.im.codes",
                "withoutFcm",
                Collections.singletonList(".BackgroundPushService")
        );
        assertTrue(okWithoutFcm.ok);

        // Cross-flavor rejection via meta-data and via service fallback
        ApkUpdateVerifier.VerificationResult crossViaMeta = ApkUpdateVerifier.verifyParsedApkIdentity(
                "com.im.codes",
                "withoutFcm",
                "com.im.codes",
                "withFcm",
                Collections.emptyList()
        );
        assertFalse(crossViaMeta.ok);
        assertEquals("flavor_mismatch", crossViaMeta.errorCode);

        ApkUpdateVerifier.VerificationResult crossViaService = ApkUpdateVerifier.verifyParsedApkIdentity(
                "com.im.codes",
                "withoutFcm",
                "com.im.codes",
                null,
                Collections.singletonList(ApkUpdateVerifier.SERVICE_FCM)
        );
        assertFalse(crossViaService.ok);
        assertEquals("flavor_mismatch", crossViaService.errorCode);

        ApkUpdateVerifier.VerificationResult withFcmRejectsBgPush = ApkUpdateVerifier.verifyParsedApkIdentity(
                "com.im.codes",
                "withFcm",
                "com.im.codes",
                null,
                Arrays.asList(ApkUpdateVerifier.SERVICE_BACKGROUND_PUSH)
        );
        assertFalse(withFcmRejectsBgPush.ok);
        assertEquals("flavor_mismatch", withFcmRejectsBgPush.errorCode);

        // Wrong package rejection
        ApkUpdateVerifier.VerificationResult wrongPkg = ApkUpdateVerifier.verifyParsedApkIdentity(
                "com.im.codes",
                "withFcm",
                "com.other.app",
                "withFcm",
                Collections.singletonList(ApkUpdateVerifier.SERVICE_FCM)
        );
        assertFalse(wrongPkg.ok);
        assertEquals("package_mismatch", wrongPkg.errorCode);
    }

    @Test
    public void cacheCheckDeletesSameNameWrongLengthAndInstallRejectsUnverifiedFiles() throws Exception {
        File cacheDir = tmp.newFolder("apk-updates");
        byte[] payload = "valid-apk-payload-bytes".getBytes(StandardCharsets.UTF_8);
        File targetApk = new File(cacheDir, "imcodes-1.2.apk");
        try (FileOutputStream out = new FileOutputStream(targetApk)) {
            out.write("short".getBytes(StandardCharsets.UTF_8));
        }

        String expectedHash = sha256Of(payload);
        // Same-name wrong-length cached file must be deleted and not treated as cache hit
        boolean hit = ApkUpdateVerifier.prepareCacheAndCheckHit(
                cacheDir,
                targetApk,
                payload.length,
                expectedHash,
                file -> ApkUpdateVerifier.VerificationResult.success()
        );
        assertFalse(hit);
        assertFalse(targetApk.exists());

        // Write unverified file directly into cache dir -> installDownloadedApk verifier must reject & remove it
        try (FileOutputStream out = new FileOutputStream(targetApk)) {
            out.write(payload);
        }
        ApkUpdateVerifier.VerificationResult unverified = ApkUpdateVerifier.verifyFileForInstall(
                cacheDir,
                targetApk,
                null,
                file -> ApkUpdateVerifier.VerificationResult.success()
        );
        assertFalse(unverified.ok);
        assertEquals("unverified_apk", unverified.errorCode);
        assertFalse(targetApk.exists());

        // Verified download succeeds when canonical path, size, hash, and archive identity all match
        try (FileOutputStream out = new FileOutputStream(targetApk)) {
            out.write(payload);
        }
        ApkUpdateVerifier.VerifiedApkRecord record = new ApkUpdateVerifier.VerifiedApkRecord(
                targetApk.getCanonicalPath(),
                expectedHash,
                payload.length
        );
        ApkUpdateVerifier.VerificationResult verified = ApkUpdateVerifier.verifyFileForInstall(
                cacheDir,
                targetApk,
                record,
                file -> ApkUpdateVerifier.VerificationResult.success()
        );
        assertTrue(verified.ok);
    }

    private static String sha256Of(byte[] data) throws Exception {
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
        return ApkUpdateVerifier.toHex(md.digest(data));
    }
}
