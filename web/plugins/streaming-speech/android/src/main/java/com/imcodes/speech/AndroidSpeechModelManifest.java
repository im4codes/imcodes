package com.imcodes.speech;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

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

    @SuppressWarnings("unchecked")
    public static AndroidSpeechModelManifest parseJson(String json) throws IOException {
        if (json == null) {
            throw new IOException("Empty speech model manifest JSON");
        }
        Object parsed = new SimpleJsonParser(json).parseRoot();
        if (!(parsed instanceof Map)) {
            throw new IOException("Speech model manifest root must be a JSON object");
        }
        Map<String, Object> obj = (Map<String, Object>) parsed;
        int schemaVersion = optInt(obj, "schemaVersion", 1);
        String revision = optString(obj, "revision").trim();
        String cacheDir = optString(obj, "cacheDir").trim();
        String hfRepo = optString(obj, "hfRepo").trim();
        long totalBytes = optLong(obj, "totalBytes", -1L);
        String r2BaseUrl = optString(obj, "r2BaseUrl").trim();
        String hfBaseUrl = optString(obj, "hfBaseUrl").trim();
        String hfMirrorBaseUrl = optString(obj, "hfMirrorBaseUrl").trim();
        Object filesRaw = obj.get("files");
        List<Object> filesArr = filesRaw instanceof List ? (List<Object>) filesRaw : null;

        if (isEmpty(revision) || isEmpty(cacheDir) || filesArr == null || filesArr.isEmpty()) {
            throw new IOException("Invalid speech model manifest metadata");
        }
        if (!isSafeRelativeSegment(cacheDir)) {
            throw new IOException("Unsafe cacheDir in speech model manifest: " + cacheDir);
        }

        List<ModelFile> parsedFiles = new ArrayList<>(filesArr.size());
        long computedTotal = 0L;
        for (int i = 0; i < filesArr.size(); i++) {
            Object rawItem = filesArr.get(i);
            if (!(rawItem instanceof Map)) {
                throw new IOException("Manifest file entry must be an object at index " + i);
            }
            Map<String, Object> item = (Map<String, Object>) rawItem;
            String path = optString(item, "path").trim();
            String sha256 = optString(item, "sha256").trim().toLowerCase(Locale.US);
            long size = optLong(item, "size", -1L);
            boolean bundledInApk = optBoolean(item, "bundledInApk", false);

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
    }

    private static String optString(Map<String, Object> obj, String key) {
        Object v = obj.get(key);
        return v instanceof String ? (String) v : "";
    }

    private static int optInt(Map<String, Object> obj, String key, int def) {
        Object v = obj.get(key);
        return v instanceof Number ? ((Number) v).intValue() : def;
    }

    private static long optLong(Map<String, Object> obj, String key, long def) {
        Object v = obj.get(key);
        return v instanceof Number ? ((Number) v).longValue() : def;
    }

    private static boolean optBoolean(Map<String, Object> obj, String key, boolean def) {
        Object v = obj.get(key);
        return v instanceof Boolean ? ((Boolean) v).booleanValue() : def;
    }

    private static final class SimpleJsonParser {
        private final String src;
        private int pos = 0;

        SimpleJsonParser(String src) {
            this.src = src;
        }

        Object parseRoot() throws IOException {
            Object val = parseValue();
            skipWs();
            if (pos != src.length()) {
                throw new IOException("Unexpected trailing JSON content at index " + pos);
            }
            return val;
        }

        private void skipWs() {
            while (pos < src.length()) {
                char c = src.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
                    pos++;
                } else {
                    break;
                }
            }
        }

        private Object parseValue() throws IOException {
            skipWs();
            if (pos >= src.length()) throw new IOException("Unexpected end of JSON");
            char c = src.charAt(pos);
            if (c == '{') return parseObject();
            if (c == '[') return parseArray();
            if (c == '"') return parseString();
            if (c == 't' && src.startsWith("true", pos)) { pos += 4; return Boolean.TRUE; }
            if (c == 'f' && src.startsWith("false", pos)) { pos += 5; return Boolean.FALSE; }
            if (c == 'n' && src.startsWith("null", pos)) { pos += 4; return null; }
            if (c == '-' || (c >= '0' && c <= '9')) return parseNumber();
            throw new IOException("Unexpected JSON char '" + c + "' at index " + pos);
        }

        private Map<String, Object> parseObject() throws IOException {
            pos++; // '{'
            Map<String, Object> map = new LinkedHashMap<>();
            skipWs();
            if (pos < src.length() && src.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (true) {
                skipWs();
                if (pos >= src.length() || src.charAt(pos) != '"') {
                    throw new IOException("Expected object key string at index " + pos);
                }
                String key = parseString();
                skipWs();
                if (pos >= src.length() || src.charAt(pos) != ':') {
                    throw new IOException("Expected ':' after key at index " + pos);
                }
                pos++;
                Object val = parseValue();
                map.put(key, val);
                skipWs();
                if (pos >= src.length()) throw new IOException("Unterminated JSON object");
                char sep = src.charAt(pos++);
                if (sep == '}') return map;
                if (sep != ',') throw new IOException("Expected ',' or '}' at index " + (pos - 1));
            }
        }

        private List<Object> parseArray() throws IOException {
            pos++; // '['
            List<Object> list = new ArrayList<>();
            skipWs();
            if (pos < src.length() && src.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (true) {
                list.add(parseValue());
                skipWs();
                if (pos >= src.length()) throw new IOException("Unterminated JSON array");
                char sep = src.charAt(pos++);
                if (sep == ']') return list;
                if (sep != ',') throw new IOException("Expected ',' or ']' at index " + (pos - 1));
            }
        }

        private String parseString() throws IOException {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < src.length()) {
                char c = src.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (pos >= src.length()) throw new IOException("Unterminated escape");
                    char e = src.charAt(pos++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > src.length()) throw new IOException("Invalid unicode escape");
                            try {
                                sb.append((char) Integer.parseInt(src.substring(pos, pos + 4), 16));
                            } catch (NumberFormatException nfe) {
                                throw new IOException("Invalid unicode escape", nfe);
                            }
                            pos += 4;
                            break;
                        default:
                            throw new IOException("Invalid escape '\\" + e + "'");
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IOException("Unterminated JSON string");
        }

        private Number parseNumber() throws IOException {
            int start = pos;
            if (src.charAt(pos) == '-') pos++;
            boolean hasDigits = false;
            boolean isFloat = false;
            while (pos < src.length()) {
                char c = src.charAt(pos);
                if (c >= '0' && c <= '9') {
                    hasDigits = true;
                    pos++;
                } else if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') {
                    if (c == '-' || c == '+') {
                        if (pos == start || (src.charAt(pos - 1) != 'e' && src.charAt(pos - 1) != 'E')) break;
                    }
                    isFloat = true;
                    pos++;
                } else {
                    break;
                }
            }
            if (!hasDigits) throw new IOException("Invalid JSON number at index " + start);
            String num = src.substring(start, pos);
            try {
                return isFloat ? (Number) Double.valueOf(num) : (Number) Long.valueOf(num);
            } catch (NumberFormatException nfe) {
                throw new IOException("Invalid JSON number: " + num, nfe);
            }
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
