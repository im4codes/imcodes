package com.im.codes;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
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
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;

/**
 * Native Android APK auto-updater bridge:
 * - Exposes installed versionCode/versionName, flavor (withFcm/withoutFcm), and install permission state
 * - Downloads APK updates in the background with progress events, redirect safety, and strict SHA-256 + byte-size verification
 * - Launches the Android system package installer via FileProvider with unknown-sources permission handling
 */
@CapacitorPlugin(name = "AndroidApkUpdater")
public class AndroidApkUpdaterPlugin extends Plugin {

    private static final String APK_CACHE_SUBDIR = "apk-updates";
    private static final String EVENT_PROGRESS = "apkDownloadProgress";
    private static final Pattern SHA256_PATTERN = Pattern.compile("^[0-9a-f]{64}$");
    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int BUFFER_BYTES = 32 * 1024;
    private static final long PROGRESS_EMIT_INTERVAL_MS = 150L;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Object downloadLock = new Object();
    private final AtomicLong downloadSeq = new AtomicLong(0L);
    private volatile long activeDownloadId = 0L;
    private volatile AtomicBoolean activeCancelFlag = null;
    private volatile HttpURLConnection activeConnection = null;

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "context_unavailable");
            return;
        }

        String packageName = context.getPackageName();
        long versionCode = BuildConfig.VERSION_CODE;
        String versionName = BuildConfig.VERSION_NAME;

        try {
            PackageManager pm = context.getPackageManager();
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

        boolean canInstall = canRequestPackageInstalls(context);
        JSObject ret = new JSObject();
        ret.put("versionCode", versionCode);
        ret.put("versionName", versionName);
        ret.put("flavor", BuildConfig.HAS_FCM ? "withFcm" : "withoutFcm");
        ret.put("packageName", packageName);
        ret.put("canRequestPackageInstalls", canInstall);
        call.resolve(ret);
    }

    @PluginMethod
    public void downloadApk(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable", "context_unavailable");
            return;
        }

        String rawUrl = call.getString("url");
        String rawSha256 = call.getString("expectedSha256");
        Long expectedSizeObj = readPositiveLong(call, "expectedSizeBytes");
        String version = call.getString("version", "update");

        if (rawUrl == null || !isSafeDownloadUrl(rawUrl)) {
            call.reject("Invalid APK download URL", "invalid_parameters");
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
        synchronized (downloadLock) {
            if (activeCancelFlag != null) {
                activeCancelFlag.set(true);
            }
            if (activeConnection != null) {
                try {
                    activeConnection.disconnect();
                } catch (Exception ignored) {
                }
            }
            activeDownloadId = taskId;
            activeCancelFlag = cancelFlag;
            activeConnection = null;
        }

        executor.execute(() -> runDownloadTask(
                call,
                cacheDir,
                finalFile,
                rawUrl,
                expectedSha256,
                expectedSizeBytes,
                taskId,
                cancelFlag
        ));
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        boolean hadActive;
        synchronized (downloadLock) {
            hadActive = activeCancelFlag != null;
            if (activeCancelFlag != null) {
                activeCancelFlag.set(true);
            }
            if (activeConnection != null) {
                try {
                    activeConnection.disconnect();
                } catch (Exception ignored) {
                }
            }
        }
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

        String filePath = call.getString("filePath");
        if (filePath == null || filePath.trim().isEmpty()) {
            call.reject("Missing APK filePath", "invalid_file_path");
            return;
        }

        File targetFile;
        try {
            File cacheDir = new File(context.getCacheDir(), APK_CACHE_SUBDIR).getCanonicalFile();
            targetFile = new File(filePath).getCanonicalFile();
            String cachePrefix = cacheDir.getPath().endsWith(File.separator)
                    ? cacheDir.getPath()
                    : cacheDir.getPath() + File.separator;
            if (!targetFile.getPath().startsWith(cachePrefix)
                    || !targetFile.getName().endsWith(".apk")
                    || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && Files.isSymbolicLink(targetFile.toPath()))) {
                call.reject("APK path is outside allowed update cache", "invalid_file_path");
                return;
            }
            if (!targetFile.isFile() || targetFile.length() <= 0L) {
                call.reject("Downloaded APK file not found", "file_not_found");
                return;
            }
        } catch (IOException e) {
            call.reject("Invalid APK file path", "invalid_file_path", e);
            return;
        }

        if (!canRequestPackageInstalls(context)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + context.getPackageName())
                );
                if (!launchIntent(context, settingsIntent)) {
                    call.reject("Cannot open unknown app sources settings", "settings_unavailable");
                    return;
                }
            }
            JSObject ret = new JSObject();
            ret.put("status", "permission_required");
            call.resolve(ret);
            return;
        }

        String authority = context.getPackageName() + ".fileprovider";
        Uri contentUri;
        try {
            contentUri = FileProvider.getUriForFile(context, authority, targetFile);
        } catch (IllegalArgumentException e) {
            call.reject("Failed to share APK via FileProvider", "fileprovider_error", e);
            return;
        }

        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(contentUri, "application/vnd.android.package-archive");
        installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);

        if (!launchIntent(context, installIntent)) {
            call.reject("No package installer activity available", "installer_unavailable");
            return;
        }

        JSObject ret = new JSObject();
        ret.put("status", "installer_launched");
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (downloadLock) {
            if (activeCancelFlag != null) {
                activeCancelFlag.set(true);
            }
            if (activeConnection != null) {
                try {
                    activeConnection.disconnect();
                } catch (Exception ignored) {
                }
            }
        }
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private void runDownloadTask(
            PluginCall call,
            File cacheDir,
            File finalFile,
            String rawUrl,
            String expectedSha256,
            long expectedSizeBytes,
            long taskId,
            AtomicBoolean cancelFlag
    ) {
        File partFile = new File(cacheDir, finalFile.getName() + "." + taskId + ".part");
        HttpURLConnection conn = null;
        try {
            cleanupStaleFiles(cacheDir, finalFile.getName());

            if (finalFile.isFile() && finalFile.length() == expectedSizeBytes) {
                String existingHash = computeFileSha256(finalFile);
                if (expectedSha256.equals(existingHash)) {
                    emitProgress(expectedSizeBytes, expectedSizeBytes, 100);
                    JSObject cachedRet = new JSObject();
                    cachedRet.put("filePath", finalFile.getCanonicalPath());
                    cachedRet.put("sha256", existingHash);
                    cachedRet.put("sizeBytes", expectedSizeBytes);
                    call.resolve(cachedRet);
                    return;
                }
                // Corrupt cached APK — discard before re-downloading.
                //noinspection ResultOfMethodCallIgnored
                finalFile.delete();
            }

            conn = openWithRedirects(rawUrl, taskId, cancelFlag);
            if (cancelFlag.get()) {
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
            int lastPercent = -1;

            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 OutputStream out = new FileOutputStream(partFile, false)) {
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (cancelFlag.get()) {
                        call.reject("APK download cancelled", "cancelled");
                        return;
                    }
                    loadedBytes += read;
                    if (loadedBytes > expectedSizeBytes) {
                        call.reject("Downloaded APK exceeds expected size", "size_mismatch");
                        return;
                    }
                    digest.update(buffer, 0, read);
                    out.write(buffer, 0, read);

                    long now = System.currentTimeMillis();
                    int percent = totalBytes > 0L
                            ? (int) Math.min(100L, (loadedBytes * 100L) / totalBytes)
                            : 0;
                    if (percent != lastPercent && (now - lastEmitAt >= PROGRESS_EMIT_INTERVAL_MS || loadedBytes == totalBytes)) {
                        lastEmitAt = now;
                        lastPercent = percent;
                        emitProgress(loadedBytes, totalBytes, percent);
                    }
                }
                out.flush();
            }

            if (cancelFlag.get()) {
                call.reject("APK download cancelled", "cancelled");
                return;
            }
            if (loadedBytes != expectedSizeBytes) {
                call.reject("Downloaded APK size mismatch", "size_mismatch");
                return;
            }

            String actualSha256 = toHex(digest.digest());
            if (!expectedSha256.equals(actualSha256)) {
                call.reject("Downloaded APK SHA-256 verification failed", "sha256_mismatch");
                return;
            }

            if (finalFile.exists() && !finalFile.delete()) {
                call.reject("Failed to replace cached APK", "file_error");
                return;
            }
            if (!partFile.renameTo(finalFile)) {
                call.reject("Failed to finalize downloaded APK", "file_error");
                return;
            }

            emitProgress(expectedSizeBytes, expectedSizeBytes, 100);
            JSObject ret = new JSObject();
            ret.put("filePath", finalFile.getCanonicalPath());
            ret.put("sha256", actualSha256);
            ret.put("sizeBytes", loadedBytes);
            call.resolve(ret);
        } catch (Exception e) {
            if (cancelFlag.get()) {
                call.reject("APK download cancelled", "cancelled");
            } else {
                call.reject("APK download failed: " + e.getMessage(), "download_failed", e);
            }
        } finally {
            if (partFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
            }
            if (conn != null) {
                conn.disconnect();
            }
            synchronized (downloadLock) {
                if (activeDownloadId == taskId) {
                    activeDownloadId = 0L;
                    activeCancelFlag = null;
                    activeConnection = null;
                }
            }
        }
    }

    private HttpURLConnection openWithRedirects(
            String initialUrl,
            long taskId,
            AtomicBoolean cancelFlag
    ) throws IOException {
        String currentUrl = initialUrl;
        for (int hops = 0; hops <= MAX_REDIRECTS; hops++) {
            if (cancelFlag.get()) {
                throw new IOException("Cancelled");
            }
            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream, */*");

            synchronized (downloadLock) {
                if (activeDownloadId != taskId || cancelFlag.get()) {
                    conn.disconnect();
                    throw new IOException("Cancelled");
                }
                activeConnection = conn;
            }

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
                currentUrl = nextUrl;
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects");
    }

    private void emitProgress(long loadedBytes, long totalBytes, int percent) {
        JSObject data = new JSObject();
        data.put("loadedBytes", loadedBytes);
        data.put("totalBytes", totalBytes);
        data.put("percent", percent);
        notifyListeners(EVENT_PROGRESS, data);
    }

    private static boolean canRequestPackageInstalls(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        return context.getPackageManager().canRequestPackageInstalls();
    }

    private boolean launchIntent(Context context, Intent intent) {
        try {
            Activity activity = getActivity();
            if (activity != null) {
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

    private static void cleanupStaleFiles(File cacheDir, String keepFileName) {
        File[] files = cacheDir.listFiles();
        if (files == null) return;
        for (File child : files) {
            if (child != null && child.isFile() && !child.getName().equals(keepFileName)) {
                //noinspection ResultOfMethodCallIgnored
                child.delete();
            }
        }
    }

    private static String computeFileSha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buf = new byte[BUFFER_BYTES];
        try (InputStream in = new FileInputStream(file)) {
            int n;
            while ((n = in.read(buf)) != -1) {
                digest.update(buf, 0, n);
            }
        }
        return toHex(digest.digest());
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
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

    private static boolean isSafeDownloadUrl(String rawUrl) {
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

    private static String sanitizeVersionToken(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "update";
        String cleaned = raw.trim().replaceAll("[^A-Za-z0-9._-]", "_");
        if (cleaned.length() > 48) {
            cleaned = cleaned.substring(0, 48);
        }
        return cleaned.isEmpty() ? "update" : cleaned;
    }
}
