package com.im.codes;

import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Socket;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Collection;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocketFactory;

/**
 * Pure verification helpers for cached APK integrity, path containment,
 * API-24-compatible symlink detection, flavor-safe HTTP redirects, package
 * identity, and strict withFcm/withoutFcm flavor isolation.
 */
final class ApkUpdateVerifier {

    static final String FLAVOR_WITH_FCM = "withFcm";
    static final String FLAVOR_WITHOUT_FCM = "withoutFcm";
    static final String META_PUSH_FLAVOR = "com.im.codes.PUSH_FLAVOR";
    static final String SERVICE_FCM = "com.google.firebase.messaging.FirebaseMessagingService";
    static final String SERVICE_BACKGROUND_PUSH = "com.im.codes.BackgroundPushService";

    private static final String EXPECTED_PATH_WITH_FCM = "/api/downloads/latest/android-with-fcm";
    private static final String EXPECTED_PATH_WITHOUT_FCM = "/api/downloads/latest/android-without-fcm";
    private static final Pattern TRUSTED_CDN_APK_PATH = Pattern.compile(
            "^/(?:master|dev)/android/imcodes-(?:with-fcm|without-fcm)-[^/]+\\.apk$",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern TRUSTED_SAME_ORIGIN_RELEASE_PATH = Pattern.compile(
            "^/releases/(?:master|dev)/android/imcodes-(?:with-fcm|without-fcm)-[^/]+\\.apk$",
            Pattern.CASE_INSENSITIVE
    );
    private static final int HASH_BUFFER_BYTES = 32 * 1024;

    private ApkUpdateVerifier() {}

    static final class FlavorMismatchException extends IOException {
        FlavorMismatchException(String message) {
            super(message);
        }
    }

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

    interface CancelCheck {
        boolean isCancelled();
    }

    interface ConnectionRegistrar {
        void register(HttpURLConnection connection) throws IOException;
    }

    static boolean isSupportedFlavor(String flavor) {
        return FLAVOR_WITH_FCM.equals(flavor) || FLAVOR_WITHOUT_FCM.equals(flavor);
    }

    static boolean isSafeDownloadUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            URL parsed = new URL(rawUrl.trim());
            String protocol = parsed.getProtocol();
            if (!"https".equalsIgnoreCase(protocol) && !"http".equalsIgnoreCase(protocol)) {
                return false;
            }
            if (parsed.getUserInfo() != null && !parsed.getUserInfo().isEmpty()) {
                return false;
            }
            return parsed.getHost() != null && !parsed.getHost().isEmpty();
        } catch (Exception ignored) {
            return false;
        }
    }

    static boolean isUrlCompatibleWithFlavor(String rawUrl, String expectedFlavor) {
        if (!isSupportedFlavor(expectedFlavor) || !isSafeDownloadUrl(rawUrl)) {
            return false;
        }
        try {
            URL parsed = new URL(rawUrl.trim());
            String lowerFull = rawUrl.trim().toLowerCase(Locale.US);
            String path = parsed.getPath() == null ? "" : parsed.getPath().toLowerCase(Locale.US);
            if (FLAVOR_WITH_FCM.equals(expectedFlavor)) {
                if (lowerFull.contains("android-without-fcm") || lowerFull.contains("imcodes-without-fcm")) {
                    return false;
                }
                if (path.startsWith("/api/downloads/latest/") && !EXPECTED_PATH_WITH_FCM.equals(path)) {
                    return false;
                }
                return true;
            }
            if (lowerFull.contains("android-with-fcm") || lowerFull.contains("imcodes-with-fcm")) {
                return false;
            }
            if (path.startsWith("/api/downloads/latest/") && !EXPECTED_PATH_WITHOUT_FCM.equals(path)) {
                return false;
            }
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static final class TrackingSSLSocketFactory extends SSLSocketFactory {
        private final SSLSocketFactory delegate;
        private final AtomicReference<Socket> activeSocketRef;

        TrackingSSLSocketFactory(SSLSocketFactory delegate, AtomicReference<Socket> activeSocketRef) {
            this.delegate = delegate;
            this.activeSocketRef = activeSocketRef;
        }

        private Socket track(Socket s) {
            if (activeSocketRef != null && s != null) {
                activeSocketRef.set(s);
            }
            return s;
        }

        @Override public String[] getDefaultCipherSuites() { return delegate.getDefaultCipherSuites(); }
        @Override public String[] getSupportedCipherSuites() { return delegate.getSupportedCipherSuites(); }
        @Override public Socket createSocket() throws IOException { return track(delegate.createSocket()); }
        @Override public Socket createSocket(Socket s, String host, int port, boolean autoClose) throws IOException { return track(delegate.createSocket(s, host, port, autoClose)); }
        @Override public Socket createSocket(String host, int port) throws IOException { return track(delegate.createSocket(host, port)); }
        @Override public Socket createSocket(String host, int port, InetAddress localHost, int localPort) throws IOException { return track(delegate.createSocket(host, port, localHost, localPort)); }
        @Override public Socket createSocket(InetAddress host, int port) throws IOException { return track(delegate.createSocket(host, port)); }
        @Override public Socket createSocket(InetAddress address, int port, InetAddress localAddress, int localPort) throws IOException { return track(delegate.createSocket(address, port, localAddress, localPort)); }
    }

    static HttpURLConnection openSafeHttpConnection(
            String initialUrl,
            String expectedFlavor,
            String expectedServerOrigin,
            int maxRedirects,
            int connectTimeoutMs,
            int readTimeoutMs,
            CancelCheck cancelCheck,
            ConnectionRegistrar registrar
    ) throws IOException {
        return openSafeHttpConnection(
                initialUrl,
                expectedFlavor,
                expectedServerOrigin,
                maxRedirects,
                connectTimeoutMs,
                readTimeoutMs,
                cancelCheck,
                registrar,
                null
        );
    }

    static HttpURLConnection openSafeHttpConnection(
            String initialUrl,
            String expectedFlavor,
            String expectedServerOrigin,
            int maxRedirects,
            int connectTimeoutMs,
            int readTimeoutMs,
            CancelCheck cancelCheck,
            ConnectionRegistrar registrar,
            AtomicReference<Socket> activeSocketRef
    ) throws IOException {
        String currentUrl = initialUrl;
        for (int hops = 0; hops <= maxRedirects; hops++) {
            if (cancelCheck.isCancelled()) {
                throw new IOException("Cancelled");
            }
            if (!isSafeDownloadUrl(currentUrl)) {
                throw new IOException("Unsafe download URL");
            }
            if (!isUrlCompatibleWithFlavor(currentUrl, expectedFlavor)) {
                throw new FlavorMismatchException("Download URL does not match installed flavor " + expectedFlavor);
            }
            if (!isTrustedDownloadHost(currentUrl, expectedServerOrigin, expectedFlavor)) {
                throw new IOException("Untrusted APK download source");
            }

            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            if (activeSocketRef != null && conn instanceof HttpsURLConnection) {
                HttpsURLConnection https = (HttpsURLConnection) conn;
                SSLSocketFactory baseFactory = https.getSSLSocketFactory();
                if (baseFactory != null) {
                    https.setSSLSocketFactory(new TrackingSSLSocketFactory(baseFactory, activeSocketRef));
                }
            }
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream, */*");

            registrar.register(conn);

            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new IOException("Redirect missing Location header");
                }
                URL resolved = new URL(url, location);
                String nextUrl = resolved.toString();
                if (!isSafeDownloadUrl(nextUrl)) {
                    throw new IOException("Unsafe redirect URL");
                }
                if ("https".equalsIgnoreCase(url.getProtocol()) && !"https".equalsIgnoreCase(resolved.getProtocol())) {
                    throw new IOException("Refused HTTPS to HTTP downgrade redirect");
                }
                if (!isUrlCompatibleWithFlavor(nextUrl, expectedFlavor)) {
                    throw new FlavorMismatchException("Redirect target does not match installed flavor " + expectedFlavor);
                }
                if (!isTrustedDownloadHost(nextUrl, expectedServerOrigin, expectedFlavor)) {
                    throw new IOException("Untrusted APK redirect target");
                }
                currentUrl = nextUrl;
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects");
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

    private static int effectivePort(URL url) {
        int port = url.getPort();
        if (port > 0) return port;
        return "https".equalsIgnoreCase(url.getProtocol()) ? 443 : 80;
    }

    private static boolean hasValidSameOriginDownloadQuery(String rawQuery) {
        if (rawQuery == null || rawQuery.isEmpty()) return true;
        String[] pairs = rawQuery.split("&");
        for (String pair : pairs) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String key = eq >= 0 ? pair.substring(0, eq) : pair;
            String val = eq >= 0 ? pair.substring(eq + 1) : "";
            if (!"channel".equals(key)) return false;
            if (!"master".equals(val) && !"dev".equals(val)) return false;
        }
        return true;
    }

    static boolean isTrustedDownloadHost(String rawUrl, String expectedServerOrigin) {
        return isTrustedDownloadHost(rawUrl, expectedServerOrigin, null);
    }

    static boolean isTrustedDownloadHost(String rawUrl, String expectedServerOrigin, String expectedFlavor) {
        if (!isSafeDownloadUrl(rawUrl)) return false;
        try {
            URL parsed = new URL(rawUrl.trim());
            String protocol = parsed.getProtocol() == null ? "" : parsed.getProtocol().trim().toLowerCase(Locale.US);
            String host = parsed.getHost() == null ? "" : parsed.getHost().trim().toLowerCase(Locale.US);
            String path = parsed.getPath() == null ? "" : parsed.getPath();
            if (host.isEmpty()) return false;
            int port = effectivePort(parsed);

            if (expectedFlavor != null && !isUrlCompatibleWithFlavor(rawUrl, expectedFlavor)) {
                return false;
            }

            // Explicit project CDN host: HTTPS on default port 443 and project APK artifact path only.
            if ("dl.im.codes".equals(host)) {
                return "https".equals(protocol)
                        && port == 443
                        && TRUSTED_CDN_APK_PATH.matcher(path).matches();
            }

            // Same-origin configured server download API / self-hosted release artifact only.
            if (expectedServerOrigin != null && !expectedServerOrigin.trim().isEmpty()) {
                URL expectedUrl = new URL(expectedServerOrigin.trim());
                String expectedProtocol = expectedUrl.getProtocol() == null
                        ? ""
                        : expectedUrl.getProtocol().trim().toLowerCase(Locale.US);
                String expectedHost = expectedUrl.getHost() == null
                        ? ""
                        : expectedUrl.getHost().trim().toLowerCase(Locale.US);
                int expectedPort = effectivePort(expectedUrl);
                if (!expectedHost.isEmpty()
                        && expectedProtocol.equals(protocol)
                        && expectedHost.equals(host)
                        && expectedPort == port) {
                    boolean schemeSafe = "https".equals(protocol)
                            || ("http".equals(protocol) && ("127.0.0.1".equals(host) || "localhost".equals(host)));
                    if (!schemeSafe) return false;
                    String lowerPath = path.toLowerCase(Locale.US);
                    if (EXPECTED_PATH_WITH_FCM.equals(lowerPath) || EXPECTED_PATH_WITHOUT_FCM.equals(lowerPath)) {
                        return hasValidSameOriginDownloadQuery(parsed.getQuery());
                    }
                    return TRUSTED_SAME_ORIGIN_RELEASE_PATH.matcher(path).matches();
                }
            }
            return false;
        } catch (Exception ignored) {
            return false;
        }
    }

    static VerificationResult verifyVersionCodeAdvance(long installedVersionCode, long archiveVersionCode) {
        if (archiveVersionCode <= 0L) {
            return VerificationResult.fail("invalid_version_code", "APK archive versionCode is missing or non-positive");
        }
        if (installedVersionCode > 0L && archiveVersionCode <= installedVersionCode) {
            return VerificationResult.fail(
                    "version_downgrade",
                    "APK versionCode (" + archiveVersionCode + ") is not newer than installed (" + installedVersionCode + ")"
            );
        }
        return VerificationResult.success();
    }

    static VerificationResult verifySigningCertDigests(
            Set<String> installedCertDigests,
            Set<String> archiveCertDigests
    ) {
        if (installedCertDigests == null || installedCertDigests.isEmpty()
                || archiveCertDigests == null || archiveCertDigests.isEmpty()) {
            return VerificationResult.fail("signature_unavailable", "APK signing certificate metadata unavailable");
        }
        for (String digest : archiveCertDigests) {
            if (digest != null && installedCertDigests.contains(digest.trim().toLowerCase(Locale.US))) {
                return VerificationResult.success();
            }
        }
        return VerificationResult.fail("signature_mismatch", "APK signing certificate does not match installed app");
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

    static void abortActiveConnection(HttpURLConnection conn, InputStream in) {
        abortActiveConnection(conn, in, null);
    }

    static void abortActiveConnection(HttpURLConnection conn, InputStream in, Socket socket) {
        // Close the underlying raw Socket FIRST to unblock OS recv immediately without Monitor deadlocks.
        if (socket != null) {
            try {
                socket.close();
            } catch (Exception ignored) {
            }
        }
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
            return;
        }
        if (in != null) {
            try {
                in.close();
            } catch (Exception ignored) {
            }
        }
    }

    static boolean isSymbolicLink(File file) {
        if (file == null) return false;
        try {
            StructStat stat = Os.lstat(file.getAbsolutePath());
            return OsConstants.S_ISLNK(stat.st_mode);
        } catch (ErrnoException e) {
            return e.errno != OsConstants.ENOENT;
        } catch (Throwable ignored) {
            // Fallback for pure JVM JUnit tests where android.system.Os is an unimplemented stub.
            try {
                File parent = file.getParentFile();
                File canonParent = parent == null ? null : parent.getCanonicalFile();
                File resolved = canonParent == null ? file.getAbsoluteFile() : new File(canonParent, file.getName());
                return !resolved.getCanonicalFile().equals(resolved.getAbsoluteFile());
            } catch (IOException io) {
                return false;
            }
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
