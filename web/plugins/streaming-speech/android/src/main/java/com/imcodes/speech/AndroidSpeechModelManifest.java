package com.imcodes.speech;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Bundled manifest descriptor for the Android on-device Qwen3-ASR 0.6B INT4 ONNX model.
 * Loaded strictly from APK assets (`speech-model-manifest.json`), never from network responses,
 * so SHA-256 digests and expected file sizes remain pinned by the signed APK.
 */
public final class AndroidSpeechModelManifest {
    public static final String ASSET_FILENAME = "speech-model-manifest.json";

    public static final class ModelFile {
        public final String path;
        public final String sha256;
        public final long size;
        public final boolean bundledInApk;

        public ModelFile(String path, String sha256, long size, boolean bundledInApk) {
            this.path = path;
            this.sha256 = sha256;
            this.size = size;
            this.bundledInApk = bundledInApk;
        }
    }

    public final int schemaVersion;
    public final String revision;
    public final String cacheDir;
    public final String hfRepo;
    public final long totalBytes;
    public final String r2BaseUrl;
    public final String hfBaseUrl;
    public final String hfMirrorBaseUrl;
    public final List<ModelFile> files;

    public AndroidSpeechModelManifest(
        int schemaVersion,
        String revision,
        String cacheDir,
        String hfRepo,
        long totalBytes,
        String r2BaseUrl,
        String hfBaseUrl,
        String hfMirrorBaseUrl,
        List<ModelFile> files
    ) {
        this.schemaVersion = schemaVersion;
        this.revision = revision;
        this.cacheDir = cacheDir;
        this.hfRepo = hfRepo;
        this.totalBytes = totalBytes;
        this.r2BaseUrl = trimTrailingSlashes(r2BaseUrl);
        this.hfBaseUrl = trimTrailingSlashes(hfBaseUrl);
        this.hfMirrorBaseUrl = trimTrailingSlashes(hfMirrorBaseUrl);
        this.files = Collections.unmodifiableList(new ArrayList<>(files));
    }

    public String verifiedMarkerFilename() {
        return ".verified-" + revision;
    }

    public List<String> orderedBaseUrls(boolean preferChinaMirror) {
        List<String> urls = new ArrayList<>(3);
        String firstHf = preferChinaMirror ? hfMirrorBaseUrl : hfBaseUrl;
        String secondHf = preferChinaMirror ? hfBaseUrl : hfMirrorBaseUrl;
        if (!isEmpty(firstHf) && !urls.contains(firstHf)) {
            urls.add(firstHf);
        }
        if (!isEmpty(secondHf) && !urls.contains(secondHf)) {
            urls.add(secondHf);
        }
        if (!isEmpty(r2BaseUrl) && !urls.contains(r2BaseUrl)) {
            urls.add(r2BaseUrl);
        }
        return urls;
    }

    public static boolean shouldPreferChinaMirror() {
        try {
            String tzId = TimeZone.getDefault().getID();
            if ("Asia/Shanghai".equals(tzId)
                || "Asia/Chongqing".equals(tzId)
                || "Asia/Harbin".equals(tzId)
                || "Asia/Urumqi".equals(tzId)) {
                return true;
            }
            Locale locale = Locale.getDefault();
            return "CN".equalsIgnoreCase(locale.getCountry());
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    public static AndroidSpeechModelManifest loadFromContext(Context context) throws IOException {
        if (context == null || context.getAssets() == null) {
            throw new IOException("Missing Android AssetManager for speech model manifest");
        }
        try (InputStream in = context.getAssets().open(ASSET_FILENAME)) {
            return parse(in);
        }
    }

    public static AndroidSpeechModelManifest parse(InputStream in) throws IOException {
        if (in == null) {
            throw new IOException("Null speech model manifest stream");
        }
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int read;
        while ((read = in.read(buf)) >= 0) {
            if (read > 0) {
                baos.write(buf, 0, read);
            }
        }
        String json = new String(baos.toByteArray(), StandardCharsets.UTF_8);
        return parseJson(json);
    }

    public static AndroidSpeechModelManifest parseJson(String json) throws IOException {
        try {
            JSONObject obj = new JSONObject(json);
            int schemaVersion = obj.optInt("schemaVersion", 1);
            String revision = obj.optString("revision", "").trim();
            String cacheDir = obj.optString("cacheDir", "").trim();
            String hfRepo = obj.optString("hfRepo", "").trim();
            long totalBytes = obj.optLong("totalBytes", -1L);
            String r2BaseUrl = obj.optString("r2BaseUrl", "").trim();
            String hfBaseUrl = obj.optString("hfBaseUrl", "").trim();
            String hfMirrorBaseUrl = obj.optString("hfMirrorBaseUrl", "").trim();
            JSONArray filesArr = obj.optJSONArray("files");

            if (isEmpty(revision) || isEmpty(cacheDir) || filesArr == null || filesArr.length() == 0) {
                throw new IOException("Invalid speech model manifest metadata");
            }
            if (!isSafeRelativeSegment(cacheDir)) {
                throw new IOException("Unsafe cacheDir in speech model manifest: " + cacheDir);
            }

            List<ModelFile> parsedFiles = new ArrayList<>(filesArr.length());
            long computedTotal = 0L;
            for (int i = 0; i < filesArr.length(); i++) {
                JSONObject item = filesArr.getJSONObject(i);
                String path = item.optString("path", "").trim();
                String sha256 = item.optString("sha256", "").trim().toLowerCase(Locale.US);
                long size = item.optLong("size", -1L);
                boolean bundledInApk = item.optBoolean("bundledInApk", false);

                if (!isSafeRelativePath(path)) {
                    throw new IOException("Unsafe file path in speech model manifest: " + path);
                }
                if (!isValidSha256Hex(sha256)) {
                    throw new IOException("Invalid sha256 in speech model manifest for " + path);
                }
                if (size < 0L) {
                    throw new IOException("Negative size in speech model manifest for " + path);
                }
                parsedFiles.add(new ModelFile(path, sha256, size, bundledInApk));
                computedTotal += size;
            }
            long effectiveTotal = totalBytes >= 0L ? totalBytes : computedTotal;
            return new AndroidSpeechModelManifest(
                schemaVersion,
                revision,
                cacheDir,
                hfRepo,
                effectiveTotal,
                r2BaseUrl,
                hfBaseUrl,
                hfMirrorBaseUrl,
                parsedFiles
            );
        } catch (JSONException e) {
            throw new IOException("Failed to parse speech model manifest", e);
        }
    }

    public static File resolveSafeChild(File root, String relativePath) throws IOException {
        if (!isSafeRelativePath(relativePath)) {
            throw new IOException("Unsafe relative path: " + relativePath);
        }
        File target = new File(root, relativePath);
        String rootCanonical = root.getCanonicalPath();
        String targetCanonical = target.getCanonicalPath();
        String prefix = rootCanonical.endsWith(File.separator) ? rootCanonical : rootCanonical + File.separator;
        if (!targetCanonical.startsWith(prefix)) {
            throw new IOException("Path escapes model cache root: " + relativePath);
        }
        return target;
    }

    public static boolean isSafeRelativePath(String path) {
        if (isEmpty(path) || path.startsWith("/") || path.contains("\\")) {
            return false;
        }
        String[] parts = path.split("/", -1);
        for (String part : parts) {
            if (!isSafeRelativeSegment(part)) {
                return false;
            }
        }
        return true;
    }

    private static boolean isSafeRelativeSegment(String segment) {
        return !isEmpty(segment) && !".".equals(segment) && !"..".equals(segment) && !segment.contains("/") && !segment.contains("\\");
    }

    public static boolean isValidSha256Hex(String value) {
        if (value == null || value.length() != 64) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!hex) {
                return false;
            }
        }
        return true;
    }

    private static String trimTrailingSlashes(String value) {
        if (value == null) return "";
        int end = value.length();
        while (end > 0 && value.charAt(end - 1) == '/') {
            end--;
        }
        return value.substring(0, end);
    }

    private static boolean isEmpty(String value) {
        return value == null || value.trim().isEmpty();
    }
}
