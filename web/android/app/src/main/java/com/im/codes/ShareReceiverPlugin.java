package com.im.codes;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.webkit.MimeTypeMap;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "ShareReceiver")
public class ShareReceiverPlugin extends Plugin {
    private static final String TAG = "ShareReceiverPlugin";
    public static final long MAX_SHARE_BYTES = 2L * 1024L * 1024L * 1024L;
    public static final int MAX_SHARE_CHUNK_BYTES = 4 * 1024 * 1024;
    private static final long STAGING_RETENTION_MS = 24L * 60L * 60L * 1000L;
    private static final String STAGING_DIR_NAME = "share_staging";
    private static final Pattern UUID_PATTERN = Pattern.compile(
            "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");

    private static final class StagedFile {
        final File file;
        final File stagingDir;
        final long size;

        StagedFile(File file, File stagingDir, long size) {
            this.file = file;
            this.stagingDir = stagingDir;
            this.size = size;
        }
    }

    private static final List<JSObject> PENDING_SHARES = new ArrayList<>();
    private static final Map<String, StagedFile> STAGED_FILES = new HashMap<>();
    private static WeakReference<ShareReceiverPlugin> activeInstanceRef = new WeakReference<>(null);
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static final ExecutorService SHARE_EXECUTOR = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "imcodes-share-reader");
        thread.setDaemon(true);
        return thread;
    });
    private static final ExecutorService STAGING_IO_EXECUTOR = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "imcodes-share-staging-io");
        thread.setDaemon(true);
        return thread;
    });

    @Override
    public void load() {
        super.load();
        synchronized (PENDING_SHARES) {
            activeInstanceRef = new WeakReference<>(this);
        }
        Context context = getContext();
        if (context != null) {
            final Context appContext = context.getApplicationContext() != null
                    ? context.getApplicationContext()
                    : context;
            SHARE_EXECUTOR.execute(() -> sweepOrphanedStagingFiles(appContext));
        }
    }

    @PluginMethod
    public void consumePendingShares(PluginCall call) {
        JSArray items = new JSArray();
        synchronized (PENDING_SHARES) {
            for (JSObject item : PENDING_SHARES) {
                items.put(item);
            }
            PENDING_SHARES.clear();
        }
        JSObject ret = new JSObject();
        ret.put("items", items);
        call.resolve(ret);
    }

    @PluginMethod
    public void readSharedFileChunk(PluginCall call) {
        String rawFileId = call.getString("fileId");
        if (rawFileId == null || !UUID_PATTERN.matcher(rawFileId).matches()) {
            call.reject("Invalid fileId");
            return;
        }
        String fileId = rawFileId.toLowerCase(Locale.ROOT);
        Double offsetVal = call.getDouble("offset", 0.0);
        if (offsetVal == null || !Double.isFinite(offsetVal) || offsetVal < 0.0
                || Math.floor(offsetVal) != offsetVal || offsetVal > (double) MAX_SHARE_BYTES) {
            call.reject("Invalid offset");
            return;
        }
        long offset = offsetVal.longValue();
        Integer lengthVal = call.getInt("length", MAX_SHARE_CHUNK_BYTES);
        if (lengthVal == null || lengthVal <= 0) {
            call.reject("Invalid chunk length");
            return;
        }
        int boundedLength = Math.min(lengthVal, MAX_SHARE_CHUNK_BYTES);

        StagedFile staged;
        synchronized (STAGED_FILES) {
            staged = STAGED_FILES.get(fileId);
        }
        if (staged == null) {
            call.reject("Shared file not found");
            return;
        }

        Context ctx = getContext();
        if (ctx != null) {
            try {
                File root = getStagingRoot(ctx).getCanonicalFile();
                File target = staged.file.getCanonicalFile();
                if (!target.getPath().startsWith(root.getPath() + File.separator)) {
                    call.reject("Invalid staged file path");
                    return;
                }
            } catch (Throwable t) {
                call.reject("Invalid staged file path");
                return;
            }
        }

        STAGING_IO_EXECUTOR.execute(() -> {
            if (offset >= staged.size) {
                JSObject ret = new JSObject();
                ret.put("base64", "");
                ret.put("bytesRead", 0);
                ret.put("eof", true);
                call.resolve(ret);
                return;
            }
            int toRead = (int) Math.min((long) boundedLength, staged.size - offset);
            byte[] buf = new byte[toRead];
            int totalRead = 0;
            try (RandomAccessFile raf = new RandomAccessFile(staged.file, "r")) {
                raf.seek(offset);
                while (totalRead < toRead) {
                    int n = raf.read(buf, totalRead, toRead - totalRead);
                    if (n < 0) {
                        break;
                    }
                    totalRead += n;
                }
            } catch (Throwable t) {
                Log.w(TAG, "Failed to read shared chunk for " + fileId, t);
                call.reject("Failed to read shared file chunk");
                return;
            }

            String base64 = totalRead > 0
                    ? Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP)
                    : "";
            boolean eof = (offset + totalRead) >= staged.size || totalRead == 0;
            JSObject ret = new JSObject();
            ret.put("base64", base64);
            ret.put("bytesRead", totalRead);
            ret.put("eof", eof);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void releaseSharedFiles(PluginCall call) {
        JSArray ids = call.getArray("fileIds");
        int released = 0;
        if (ids != null) {
            List<File> dirsToRemove = new ArrayList<>();
            synchronized (STAGED_FILES) {
                for (int i = 0; i < ids.length(); i++) {
                    String rawId = ids.optString(i, null);
                    if (rawId == null || !UUID_PATTERN.matcher(rawId).matches()) {
                        continue;
                    }
                    String key = rawId.toLowerCase(Locale.ROOT);
                    released++;
                    StagedFile staged = STAGED_FILES.remove(key);
                    if (staged != null) {
                        dirsToRemove.add(staged.stagingDir);
                    }
                }
            }
            for (File dir : dirsToRemove) {
                deleteRecursive(dir);
            }
        }
        JSObject ret = new JSObject();
        ret.put("released", released);
        call.resolve(ret);
    }

    private static File getStagingRoot(Context context) {
        return new File(context.getCacheDir(), STAGING_DIR_NAME);
    }

    private static String sanitizeFileName(String rawName) {
        String trimmed = rawName != null ? rawName.trim() : "";
        int slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
        String leaf = slashIdx >= 0 ? trimmed.substring(slashIdx + 1) : trimmed;
        leaf = leaf.replace("\0", "");
        if (leaf.isEmpty() || ".".equals(leaf) || "..".equals(leaf)) {
            return "shared-file";
        }
        return leaf;
    }

    private static void deleteRecursive(File target) {
        if (target == null || !target.exists()) {
            return;
        }
        File[] children = target.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursive(child);
            }
        }
        if (!target.delete()) {
            Log.w(TAG, "Failed to delete staging entry: " + target.getAbsolutePath());
        }
    }

    private static void sweepOrphanedStagingFiles(Context context) {
        File root = getStagingRoot(context);
        File[] entries = root.listFiles();
        if (entries == null) {
            return;
        }
        long now = System.currentTimeMillis();
        Set<String> activeKeys;
        synchronized (STAGED_FILES) {
            activeKeys = new LinkedHashSet<>(STAGED_FILES.keySet());
        }
        for (File entry : entries) {
            String key = entry.getName().toLowerCase(Locale.ROOT);
            if (!UUID_PATTERN.matcher(key).matches()) {
                continue;
            }
            if (activeKeys.contains(key)) {
                continue;
            }
            if (now - entry.lastModified() >= STAGING_RETENTION_MS) {
                deleteRecursive(entry);
            }
        }
    }

    @SuppressWarnings("deprecation")
    public static boolean handleShareIntent(Context context, Intent intent) {
        if (context == null || intent == null) {
            return false;
        }
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return false;
        }

        CharSequence rawText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        String sharedText = rawText != null ? rawText.toString().trim() : null;

        Set<Uri> uris = new LinkedHashSet<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri streamUri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (streamUri != null) {
                uris.add(streamUri);
            }
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> streamUris = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (streamUris != null) {
                for (Uri u : streamUris) {
                    if (u != null) {
                        uris.add(u);
                    }
                }
            }
        }

        ClipData clipData = intent.getClipData();
        if (clipData != null) {
            for (int i = 0; i < clipData.getItemCount(); i++) {
                ClipData.Item item = clipData.getItemAt(i);
                if (item != null && item.getUri() != null) {
                    uris.add(item.getUri());
                }
            }
        }

        // Clear action and extras immediately so configuration changes don't re-trigger
        intent.setAction(null);
        intent.removeExtra(Intent.EXTRA_STREAM);
        intent.removeExtra(Intent.EXTRA_TEXT);
        intent.setClipData(null);

        boolean hasText = sharedText != null && !sharedText.isEmpty();
        if (uris.isEmpty() && !hasText) {
            return false;
        }

        if (uris.isEmpty()) {
            JSObject payload = new JSObject();
            payload.put("id", UUID.randomUUID().toString());
            payload.put("files", new JSArray());
            payload.put("text", sharedText);
            dispatchOrEnqueue(payload);
            return true;
        }

        final Context appContext = context.getApplicationContext() != null
                ? context.getApplicationContext()
                : context;
        final List<Uri> uriSnapshot = new ArrayList<>(uris);
        SHARE_EXECUTOR.execute(() -> processShareUris(appContext, uriSnapshot, sharedText, hasText));
        return true;
    }

    private static void processShareUris(
            Context context,
            List<Uri> uris,
            String sharedText,
            boolean hasText) {
        JSArray filesArray = new JSArray();
        String errorCode = null;
        ContentResolver resolver = context.getContentResolver();
        File stagingRoot = getStagingRoot(context);

        for (Uri uri : uris) {
            FileMeta meta = resolveFileMeta(resolver, uri);
            if (meta.size > MAX_SHARE_BYTES) {
                errorCode = "file_too_large";
                continue;
            }
            String fileId = UUID.randomUUID().toString().toLowerCase(Locale.ROOT);
            File stagingDir = new File(stagingRoot, fileId);
            if (!stagingDir.exists() && !stagingDir.mkdirs()) {
                if (errorCode == null) errorCode = "read_failed";
                continue;
            }
            File stagedFile = new File(stagingDir, sanitizeFileName(meta.name));
            boolean stagedOk = false;
            try (InputStream in = resolver.openInputStream(uri)) {
                if (in == null) {
                    if (errorCode == null) errorCode = "read_failed";
                    continue;
                }
                if (!stagedFile.getCanonicalPath().startsWith(stagingDir.getCanonicalPath() + File.separator)) {
                    if (errorCode == null) errorCode = "read_failed";
                    continue;
                }
                byte[] buffer = new byte[64 * 1024];
                int read;
                long fileBytes = 0L;
                boolean tooLarge = false;
                try (FileOutputStream out = new FileOutputStream(stagedFile)) {
                    while ((read = in.read(buffer)) != -1) {
                        fileBytes += read;
                        if (fileBytes > MAX_SHARE_BYTES) {
                            tooLarge = true;
                            break;
                        }
                        out.write(buffer, 0, read);
                    }
                }
                if (tooLarge) {
                    errorCode = "file_too_large";
                    continue;
                }
                synchronized (STAGED_FILES) {
                    STAGED_FILES.put(fileId, new StagedFile(stagedFile, stagingDir, fileBytes));
                }
                stagedOk = true;
                JSObject fileObj = new JSObject();
                fileObj.put("fileId", fileId);
                fileObj.put("name", meta.name);
                fileObj.put("mimeType", meta.mimeType);
                fileObj.put("size", fileBytes);
                filesArray.put(fileObj);
            } catch (Throwable t) {
                Log.w(TAG, "Failed to stage shared URI: " + uri, t);
                if (errorCode == null) {
                    errorCode = "read_failed";
                }
            } finally {
                if (!stagedOk) {
                    deleteRecursive(stagingDir);
                }
            }
        }

        if (filesArray.length() > 0 && "read_failed".equals(errorCode)) {
            errorCode = "partial_files_skipped";
        }

        if (filesArray.length() == 0 && !hasText && errorCode == null) {
            return;
        }

        JSObject payload = new JSObject();
        payload.put("id", UUID.randomUUID().toString());
        payload.put("files", filesArray);
        if (hasText) {
            payload.put("text", sharedText);
        }
        if (errorCode != null) {
            payload.put("error", errorCode);
        }

        MAIN_HANDLER.post(() -> dispatchOrEnqueue(payload));
    }

    private static void dispatchOrEnqueue(JSObject payload) {
        synchronized (PENDING_SHARES) {
            ShareReceiverPlugin instance = activeInstanceRef.get();
            if (instance != null && instance.getBridge() != null && instance.hasListeners("sharedPayload")) {
                instance.notifyListeners("sharedPayload", payload);
            } else {
                PENDING_SHARES.add(payload);
            }
        }
    }

    private static final class FileMeta {
        final String name;
        final String mimeType;
        final long size;

        FileMeta(String name, String mimeType, long size) {
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
        }
    }

    private static FileMeta resolveFileMeta(ContentResolver resolver, Uri uri) {
        String displayName = null;
        long size = -1L;
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                    displayName = cursor.getString(nameIdx);
                }
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    size = cursor.getLong(sizeIdx);
                }
            }
        } catch (Throwable ignored) {
            // Fall back to URI path segment below
        }

        if (displayName == null || displayName.trim().isEmpty()) {
            String lastSegment = uri.getLastPathSegment();
            if (lastSegment != null && !lastSegment.trim().isEmpty()) {
                int slashIdx = lastSegment.lastIndexOf('/');
                displayName = slashIdx >= 0 ? lastSegment.substring(slashIdx + 1) : lastSegment;
            }
        }
        if (displayName == null || displayName.trim().isEmpty()) {
            displayName = "shared-file";
        }

        String mimeType = null;
        try {
            mimeType = resolver.getType(uri);
        } catch (Throwable ignored) {
            // Ignore
        }
        if (mimeType == null || mimeType.trim().isEmpty()) {
            int dotIdx = displayName.lastIndexOf('.');
            if (dotIdx >= 0 && dotIdx < displayName.length() - 1) {
                String ext = displayName.substring(dotIdx + 1).toLowerCase(Locale.ROOT);
                mimeType = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            }
        }
        if (mimeType == null || mimeType.trim().isEmpty()) {
            mimeType = "application/octet-stream";
        }

        return new FileMeta(displayName, mimeType, size);
    }
}
