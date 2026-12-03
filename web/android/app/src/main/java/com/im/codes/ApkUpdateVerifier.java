package com.im.codes;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Collection;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Pure verification helpers for cached APK integrity, path containment,
 * package identity, and strict withFcm/withoutFcm flavor isolation.
 */
final class ApkUpdateVerifier {

    static final String FLAVOR_WITH_FCM = "withFcm";
    static final String FLAVOR_WITHOUT_FCM = "withoutFcm";
    static final String META_PUSH_FLAVOR = "com.im.codes.PUSH_FLAVOR";
    static final String SERVICE_FCM = "com.google.firebase.messaging.FirebaseMessagingService";
    static final String SERVICE_BACKGROUND_PUSH = "com.im.codes.BackgroundPushService";

    private static final int HASH_BUFFER_BYTES = 32 * 1024;

    private ApkUpdateVerifier() {}

    static final class VerifiedApkRecord {
        final String canonicalPath;
        final String sha256;
        final long sizeBytes;

        VerifiedApkRecord(String canonicalPath, String sha256, long sizeBytes) {
            this.canonicalPath = canonicalPath;
            this.sha256 = sha256;
            this.sizeBytes = sizeBytes;
        }
    }

    static final class VerificationResult {
        final boolean ok;
        final String errorCode;
        final String message;

        private VerificationResult(boolean ok, String errorCode, String message) {
            this.ok = ok;
            this.errorCode = errorCode;
            this.message = message;
        }

        static VerificationResult success() {
            return new VerificationResult(true, null, null);
        }

        static VerificationResult fail(String errorCode, String message) {
            return new VerificationResult(false, errorCode, message);
        }
    }

    interface ArchiveVerifier {
        VerificationResult verify(File apkFile);
    }

    static boolean isSupportedFlavor(String flavor) {
        return FLAVOR_WITH_FCM.equals(flavor) || FLAVOR_WITHOUT_FCM.equals(flavor);
    }

    static VerificationResult verifyParsedApkIdentity(
            String expectedPackageName,
            String expectedFlavor,
            String archivePackageName,
            String metaFlavor,
            Collection<String> rawServiceNames
    ) {
        if (expectedPackageName == null || expectedPackageName.trim().isEmpty() || !isSupportedFlavor(expectedFlavor)) {
            return VerificationResult.fail("invalid_app_identity", "Expected package or flavor is invalid");
        }
        if (archivePackageName == null || archivePackageName.trim().isEmpty()) {
            return VerificationResult.fail("archive_unreadable", "APK archive metadata unavailable");
        }
        if (!expectedPackageName.equals(archivePackageName)) {
            return VerificationResult.fail(
                    "package_mismatch",
                    "APK package mismatch: expected " + expectedPackageName + ", got " + archivePackageName
            );
        }

        if (metaFlavor != null && !metaFlavor.trim().isEmpty()) {
            String trimmedMeta = metaFlavor.trim();
            if (!expectedFlavor.equals(trimmedMeta)) {
                return VerificationResult.fail(
                        "flavor_mismatch",
                        "APK flavor metadata mismatch: expected " + expectedFlavor + ", got " + trimmedMeta
                );
            }
        }

        Set<String> normalizedServices = new HashSet<>();
        if (rawServiceNames != null) {
            for (String svc : rawServiceNames) {
                if (svc == null) continue;
                String trimmed = svc.trim();
                if (trimmed.isEmpty()) continue;
                if (trimmed.startsWith(".")) {
                    normalizedServices.add(expectedPackageName + trimmed);
                } else {
                    normalizedServices.add(trimmed);
                }
            }
        }

        boolean hasFcmService = normalizedServices.contains(SERVICE_FCM);
        boolean hasBgPushService = normalizedServices.contains(SERVICE_BACKGROUND_PUSH);
        boolean metaMatched = expectedFlavor.equals(metaFlavor == null ? null : metaFlavor.trim());

        if (FLAVOR_WITH_FCM.equals(expectedFlavor)) {
            if (hasBgPushService) {
                return VerificationResult.fail("flavor_mismatch", "withoutFcm service present in withFcm update");
            }
            if (!metaMatched && !hasFcmService) {
                return VerificationResult.fail("flavor_mismatch", "Missing withFcm flavor marker or FCM service");
            }
        } else {
            if (hasFcmService) {
                return VerificationResult.fail("flavor_mismatch", "FCM service present in withoutFcm update");
            }
            if (!metaMatched && !hasBgPushService) {
                return VerificationResult.fail("flavor_mismatch", "Missing withoutFcm flavor marker or BackgroundPushService");
            }
        }

        return VerificationResult.success();
    }

    static boolean prepareCacheAndCheckHit(
            File cacheDir,
            File finalFile,
            long expectedSizeBytes,
            String expectedSha256,
            ArchiveVerifier archiveVerifier
    ) {
        cleanupStaleFiles(cacheDir, finalFile.getName());
        if (!finalFile.exists()) {
            return false;
        }
        if (isSymbolicLink(finalFile) || !finalFile.isFile() || finalFile.length() != expectedSizeBytes) {
            deleteQuietly(finalFile);
            return false;
        }
        try {
            String actualHash = computeFileSha256(finalFile);
            if (!expectedSha256.equals(actualHash)) {
                deleteQuietly(finalFile);
                return false;
            }
        } catch (Exception e) {
            deleteQuietly(finalFile);
            return false;
        }
        VerificationResult identityCheck = archiveVerifier.verify(finalFile);
        if (!identityCheck.ok) {
            deleteQuietly(finalFile);
            return false;
        }
        return true;
    }

    static VerificationResult verifyFileForInstall(
            File cacheDir,
            File requestedFile,
            VerifiedApkRecord verifiedRecord,
            ArchiveVerifier archiveVerifier
    ) {
        final File canonicalCache;
        final File canonicalTarget;
        try {
            canonicalCache = cacheDir.getCanonicalFile();
            canonicalTarget = requestedFile.getCanonicalFile();
        } catch (IOException e) {
            return VerificationResult.fail("invalid_file_path", "Invalid APK file path");
        }

        String cachePrefix = canonicalCache.getPath().endsWith(File.separator)
                ? canonicalCache.getPath()
                : canonicalCache.getPath() + File.separator;
        if (!canonicalTarget.getPath().startsWith(cachePrefix)
                || !canonicalTarget.getName().endsWith(".apk")
                || isSymbolicLink(requestedFile)
                || isSymbolicLink(canonicalTarget)) {
            return VerificationResult.fail("invalid_file_path", "APK path is outside allowed update cache");
        }
        if (!canonicalTarget.isFile() || canonicalTarget.length() <= 0L) {
            deleteQuietly(canonicalTarget);
            return VerificationResult.fail("file_not_found", "Downloaded APK file not found");
        }

        if (verifiedRecord == null || !canonicalTarget.getPath().equals(verifiedRecord.canonicalPath)) {
            deleteQuietly(canonicalTarget);
            return VerificationResult.fail("unverified_apk", "APK has not passed verified updater download");
        }
        if (canonicalTarget.length() != verifiedRecord.sizeBytes) {
            deleteQuietly(canonicalTarget);
            return VerificationResult.fail("size_mismatch", "Cached APK size does not match verified download");
        }
        try {
            String actualSha = computeFileSha256(canonicalTarget);
            if (!verifiedRecord.sha256.equals(actualSha)) {
                deleteQuietly(canonicalTarget);
                return VerificationResult.fail("sha256_mismatch", "Cached APK SHA-256 verification failed");
            }
        } catch (Exception e) {
            deleteQuietly(canonicalTarget);
            return VerificationResult.fail("sha256_mismatch", "Failed to verify cached APK SHA-256");
        }

        VerificationResult identity = archiveVerifier.verify(canonicalTarget);
        if (!identity.ok) {
            deleteQuietly(canonicalTarget);
            return identity;
        }

        return VerificationResult.success();
    }

    static void cleanupStaleFiles(File cacheDir, String keepFileName) {
        File[] files = cacheDir.listFiles();
        if (files == null) return;
        for (File child : files) {
            if (child != null && (keepFileName == null || !child.getName().equals(keepFileName))) {
                deleteRecursiveQuietly(child);
            }
        }
    }

    static String computeFileSha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buf = new byte[HASH_BUFFER_BYTES];
        try (InputStream in = new FileInputStream(file)) {
            int n;
            while ((n = in.read(buf)) != -1) {
                digest.update(buf, 0, n);
            }
        }
        return toHex(digest.digest());
    }

    static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    static boolean isSymbolicLink(File file) {
        try {
            return Files.isSymbolicLink(file.toPath());
        } catch (Exception ignored) {
            return false;
        }
    }

    static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    private static void deleteRecursiveQuietly(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory() && !isSymbolicLink(file)) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursiveQuietly(child);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
