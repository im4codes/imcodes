package com.imcodes.speech;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.StatFs;
import com.getcapacitor.JSObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.MalformedURLException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Downloads, resumes, SHA-256 verifies, and manages the on-device Qwen3-ASR ONNX speech model
 * from HuggingFace / hf-mirror multi-source primary mirrors with Cloudflare R2 (`dl.im.codes`)
 * as the final fallback mirror.
 * Matches iOS {@code IosSpeechModelDownloader} status semantics and JS bridge payloads.
 */
public final class AndroidSpeechModelDownloader {
    public enum LifecycleStatus {
        IDLE("idle"),
        DOWNLOADING("downloading"),
        READY("ready"),
        FAILED("failed");

        public final String wireValue;

        LifecycleStatus(String wireValue) {
            this.wireValue = wireValue;
        }
    }

    public enum NetworkType {
        WIFI("wifi"),
        CELLULAR("cellular"),
        OFFLINE("offline"),
        UNKNOWN("unknown");

        public final String wireValue;

        NetworkType(String wireValue) {
            this.wireValue = wireValue;
        }
    }

    public static final class StatusSnapshot {
        public final LifecycleStatus status;
        public final double progress;
        public final long downloadedBytes;
        public final long totalBytes;
        public final boolean allowCellular;
        public final NetworkType networkType;
        public final boolean requiresCellularConfirmation;
        public final String error;
        public final boolean supported;
        public final boolean bundled;

        public StatusSnapshot(
            LifecycleStatus status,
            double progress,
            long downloadedBytes,
            long totalBytes,
            boolean allowCellular,
            NetworkType networkType,
            boolean requiresCellularConfirmation,
            String error,
            boolean supported,
            boolean bundled
        ) {
            this.status = status;
            this.progress = progress;
            this.downloadedBytes = downloadedBytes;
            this.totalBytes = totalBytes;
            this.allowCellular = allowCellular;
            this.networkType = networkType;
            this.requiresCellularConfirmation = requiresCellularConfirmation;
            this.error = error;
            this.supported = supported;
            this.bundled = bundled;
        }

        public JSObject toJSObject() {
            JSObject obj = new JSObject();
            obj.put("status", status.wireValue);
            obj.put("progress", progress);
            obj.put("downloadedBytes", downloadedBytes);
            obj.put("totalBytes", totalBytes);
            obj.put("allowCellular", allowCellular);
            obj.put("networkType", networkType.wireValue);
            obj.put("requiresCellularConfirmation", requiresCellularConfirmation);
            obj.put("supported", supported);
            obj.put("bundled", bundled);
            if (error != null && !error.trim().isEmpty()) {
                obj.put("error", error);
            }
            return obj;
        }
    }

    public static final class DownloadResult {
        public final boolean started;
        public final boolean requiresCellularConfirmation;
        public final StatusSnapshot status;

        public DownloadResult(boolean started, boolean requiresCellularConfirmation, StatusSnapshot status) {
            this.started = started;
            this.requiresCellularConfirmation = requiresCellularConfirmation;
            this.status = status;
        }

        public JSObject toJSObject() {
            JSObject obj = new JSObject();
            obj.put("started", started);
            obj.put("requiresCellularConfirmation", requiresCellularConfirmation);
            obj.put("status", status.toJSObject());
            return obj;
        }
    }

    public static final class CancelResult {
        public final boolean cancelled;
        public final StatusSnapshot status;

        public CancelResult(boolean cancelled, StatusSnapshot status) {
            this.cancelled = cancelled;
            this.status = status;
        }

        public JSObject toJSObject() {
            JSObject obj = new JSObject();
            obj.put("cancelled", cancelled);
            obj.put("status", status.toJSObject());
            return obj;
        }
    }

    public static final class DeleteResult {
        public final boolean deleted;
        public final StatusSnapshot status;

        public DeleteResult(boolean deleted, StatusSnapshot status) {
            this.deleted = deleted;
            this.status = status;
        }

        public JSObject toJSObject() {
            JSObject obj = new JSObject();
            obj.put("deleted", deleted);
            obj.put("status", status.toJSObject());
            return obj;
        }
    }

    public interface NetworkStatusProvider {
        NetworkType currentNetworkType();
    }

    public interface FreeSpaceProvider {
        long availableBytes(File directory);
    }

    public interface BundledAssetOpener {
        InputStream open(String relativePath) throws IOException;
    }

    public interface ForegroundKeepAlive {
        void start(long generation, int progressPct);
        void stop(long generation);
    }

    public interface StatusListener {
        void onStatusChanged(StatusSnapshot snapshot);
    }

    private static final class VerifiedFileEntry {
        final long size;
        final long lastModified;
        final String sha256;

        VerifiedFileEntry(long size, long lastModified, String sha256) {
            this.size = size;
            this.lastModified = lastModified;
            this.sha256 = sha256;
        }
    }

    private static final class VerifiedManifestStamp {
        final long markerLastModified;
        final long markerLength;
        final Map<String, VerifiedFileEntry> entries;

        VerifiedManifestStamp(long markerLastModified, long markerLength, Map<String, VerifiedFileEntry> entries) {
            this.markerLastModified = markerLastModified;
            this.markerLength = markerLength;
            this.entries = entries;
        }
    }

    private static final class ActiveConnectionEntry {
        final long generation;
        final HttpURLConnection connection;

        ActiveConnectionEntry(long generation, HttpURLConnection connection) {
            this.generation = generation;
            this.connection = connection;
        }
    }

    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int MAX_ATTEMPTS_PER_MIRROR = 2;
    private static final long PROGRESS_NOTIFY_INTERVAL_MS = 200L;
    private static final double PROGRESS_NOTIFY_MIN_DELTA = 0.01;
    private static final long DEFAULT_MAX_RESERVE_BYTES = 64L * 1024L * 1024L;

    private static volatile AndroidSpeechModelDownloader sharedInstance;

    private final File cacheRoot;
    private final AndroidSpeechModelManifest manifest;
    private final NetworkStatusProvider networkStatusProvider;
    private final FreeSpaceProvider freeSpaceProvider;
    private final BundledAssetOpener bundledAssetOpener;
    private final ForegroundKeepAlive keepAlive;
    private final List<String> overrideBaseUrls;
    private final boolean allowLoopbackHttpForTesting;
    private final boolean preferChinaMirror;
    private final long storageReserveBytes;
    private final boolean supported;

    private final Object stateLock = new Object();
    private final Object fileOpsLock = new Object();
    private final Object keepAliveLock = new Object();
    private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-speech-model-dl");
        t.setDaemon(true);
        return t;
    });
    private final CopyOnWriteArrayList<StatusListener> listeners = new CopyOnWriteArrayList<>();
    private final AtomicReference<ActiveConnectionEntry> activeConnection = new AtomicReference<>();

    private LifecycleStatus currentLifecycle = LifecycleStatus.IDLE;
    private boolean inFlight = false;
    private boolean activeAllowCellular = false;
    private long downloadGeneration = 0L;
    private long verifiedBytes = 0L;
    private long inProgressPartBytes = 0L;
    private String lastError = null;
    private long lastNotifyTimeMs = 0L;
    private double lastNotifiedProgress = -1.0;
    private long activeKeepAliveGeneration = 0L;
    private long closedKeepAliveGeneration = 0L;
    private volatile VerifiedManifestStamp cachedVerifiedStamp = null;

    public static AndroidSpeechModelDownloader getInstance(Context context) {
        if (context == null) {
            return sharedInstance;
        }
        synchronized (AndroidSpeechModelDownloader.class) {
            Context appCtx = context.getApplicationContext();
            if (appCtx == null) {
                appCtx = context;
            }
            File noBackup = appCtx.getNoBackupFilesDir();
            if (sharedInstance != null && noBackup != null
                && noBackup.equals(sharedInstance.cacheRoot != null ? sharedInstance.cacheRoot.getParentFile() : null)) {
                return sharedInstance;
            }
            if (sharedInstance != null) {
                sharedInstance.shutdown();
                sharedInstance = null;
            }
            AndroidSpeechModelManifest loadedManifest = null;
            try {
                loadedManifest = AndroidSpeechModelManifest.loadFromContext(appCtx);
            } catch (IOException ignored) {
                loadedManifest = null;
            }
            File cacheDir = new File(
                noBackup,
                loadedManifest != null ? loadedManifest.cacheDir : SpeechModelExtractor.MODEL_CACHE_DIR
            );
            final Context ctxRef = appCtx;
            AndroidSpeechModelDownloader created = new AndroidSpeechModelDownloader(
                cacheDir,
                loadedManifest,
                () -> detectNetworkType(ctxRef),
                dir -> queryAvailableSpaceBytes(dir),
                path -> ctxRef.getAssets().open(path),
                new ForegroundKeepAlive() {
                    @Override
                    public void start(long generation, int progressPct) {
                        SpeechModelDownloadService.start(ctxRef, generation, progressPct);
                    }

                    @Override
                    public void stop(long generation) {
                        SpeechModelDownloadService.stop(ctxRef, generation);
                    }
                },
                null,
                false,
                AndroidSpeechModelManifest.shouldPreferChinaMirror(),
                computeDefaultReserveBytes(loadedManifest)
            );
            created.registerDefaultNetworkCallback(ctxRef);
            sharedInstance = created;
            return sharedInstance;
        }
    }

    AndroidSpeechModelDownloader(
        File cacheRoot,
        AndroidSpeechModelManifest manifest,
        NetworkStatusProvider networkStatusProvider,
        FreeSpaceProvider freeSpaceProvider,
        BundledAssetOpener bundledAssetOpener,
        ForegroundKeepAlive keepAlive,
        List<String> overrideBaseUrls,
        boolean allowLoopbackHttpForTesting,
        boolean preferChinaMirror,
        long storageReserveBytes
    ) {
        this.cacheRoot = cacheRoot;
        this.manifest = manifest;
        this.supported = manifest != null;
        this.networkStatusProvider = networkStatusProvider != null ? networkStatusProvider : () -> NetworkType.UNKNOWN;
        this.freeSpaceProvider = freeSpaceProvider != null ? freeSpaceProvider : dir -> Long.MAX_VALUE;
        this.bundledAssetOpener = bundledAssetOpener;
        this.keepAlive = keepAlive != null ? keepAlive : new ForegroundKeepAlive() {
            @Override public void start(long generation, int progressPct) {}
            @Override public void stop(long generation) {}
        };
        this.overrideBaseUrls = overrideBaseUrls != null ? new ArrayList<>(overrideBaseUrls) : null;
        this.allowLoopbackHttpForTesting = allowLoopbackHttpForTesting;
        this.preferChinaMirror = preferChinaMirror;
        this.storageReserveBytes = Math.max(0L, storageReserveBytes);
    }

    public boolean hasLoadedManifest() {
        return supported;
    }

    public File getCacheRoot() {
        return cacheRoot;
    }

    public void addStatusListener(StatusListener listener) {
        if (listener != null) {
            listeners.addIfAbsent(listener);
        }
    }

    public void removeStatusListener(StatusListener listener) {
        if (listener != null) {
            listeners.remove(listener);
        }
    }

    public boolean isDownloading() {
        synchronized (stateLock) {
            return inFlight;
        }
    }

    /** Non-blocking status snapshot read from in-memory state (for fast {@code available()} checks). */
    public StatusSnapshot getQuickStatus() {
        if (!supported) {
            return new StatusSnapshot(
                LifecycleStatus.FAILED,
                0.0,
                0L,
                0L,
                false,
                NetworkType.UNKNOWN,
                false,
                "Speech model manifest unavailable",
                false,
                false
            );
        }
        synchronized (stateLock) {
            return buildSnapshotLocked(NetworkType.UNKNOWN, false);
        }
    }

    /** Fast local-only readiness check verifying revision + every file's length, mtime, and digest binding. */
    public boolean isModelReadyFast() {
        if (!supported || cacheRoot == null) {
            return false;
        }
        synchronized (stateLock) {
            if (inFlight) return false;
        }
        if (hasVerifiedMarkerAndMetadata()) {
            return true;
        }
        synchronized (stateLock) {
            if (!inFlight && currentLifecycle == LifecycleStatus.READY) {
                currentLifecycle = LifecycleStatus.IDLE;
            }
        }
        return false;
    }

    /** Returns true if existing cache (including legacy .cache-complete) passes SHA-256 integrity without network. */
    public boolean ensureExistingCacheVerified() {
        if (!supported) {
            return false;
        }
        synchronized (fileOpsLock) {
            long genBefore;
            synchronized (stateLock) {
                if (inFlight) return false;
                genBefore = downloadGeneration;
            }
            if (hasVerifiedMarkerAndMetadata()) {
                synchronized (stateLock) {
                    if (downloadGeneration == genBefore && !inFlight) {
                        currentLifecycle = LifecycleStatus.READY;
                        verifiedBytes = manifest.totalBytes;
                        inProgressPartBytes = 0L;
                        lastError = null;
                    }
                }
                return true;
            }
            CacheInspection inspection = inspectLocalCacheLocked();
            if (inspection.allVerified) {
                try {
                    writeVerifiedMarkersLocked();
                    synchronized (stateLock) {
                        if (downloadGeneration == genBefore && !inFlight) {
                            currentLifecycle = LifecycleStatus.READY;
                            verifiedBytes = manifest.totalBytes;
                            inProgressPartBytes = 0L;
                            lastError = null;
                        }
                    }
                    return true;
                } catch (IOException ignored) {
                    return false;
                }
            }
            invalidateVerifiedMarkersLocked();
            synchronized (stateLock) {
                if (downloadGeneration == genBefore && !inFlight) {
                    if (currentLifecycle == LifecycleStatus.READY) {
                        currentLifecycle = LifecycleStatus.IDLE;
                    }
                    verifiedBytes = inspection.verifiedBytes;
                    inProgressPartBytes = inspection.partBytes;
                }
            }
            return false;
        }
    }

    public StatusSnapshot getStatus() {
        if (!supported) {
            return new StatusSnapshot(
                LifecycleStatus.FAILED,
                0.0,
                0L,
                0L,
                false,
                safeNetworkType(),
                false,
                "Speech model manifest unavailable",
                false,
                false
            );
        }
        boolean currentlyInFlight;
        synchronized (stateLock) {
            currentlyInFlight = inFlight;
        }
        if (!currentlyInFlight) {
            synchronized (fileOpsLock) {
                long genBefore;
                synchronized (stateLock) {
                    genBefore = downloadGeneration;
                    currentlyInFlight = inFlight;
                }
                if (!currentlyInFlight) {
                    if (hasVerifiedMarkerAndMetadata()) {
                        synchronized (stateLock) {
                            if (downloadGeneration == genBefore && !inFlight) {
                                currentLifecycle = LifecycleStatus.READY;
                                verifiedBytes = manifest.totalBytes;
                                inProgressPartBytes = 0L;
                                lastError = null;
                            }
                        }
                    } else {
                        CacheInspection inspection = inspectLocalCacheLocked();
                        if (inspection.allVerified) {
                            try {
                                writeVerifiedMarkersLocked();
                                synchronized (stateLock) {
                                    if (downloadGeneration == genBefore && !inFlight) {
                                        currentLifecycle = LifecycleStatus.READY;
                                        verifiedBytes = manifest.totalBytes;
                                        inProgressPartBytes = 0L;
                                        lastError = null;
                                    }
                                }
                            } catch (IOException ignored) {
                                // Leave non-ready if marker write failed.
                            }
                        } else {
                            invalidateVerifiedMarkersLocked();
                            synchronized (stateLock) {
                                if (downloadGeneration == genBefore && !inFlight) {
                                    if (currentLifecycle == LifecycleStatus.READY) {
                                        currentLifecycle = LifecycleStatus.IDLE;
                                    }
                                    verifiedBytes = inspection.verifiedBytes;
                                    inProgressPartBytes = inspection.partBytes;
                                }
                            }
                        }
                    }
                }
            }
        }
        NetworkType net = safeNetworkType();
        synchronized (stateLock) {
            boolean needsCellularConfirm = !inFlight
                && currentLifecycle != LifecycleStatus.READY
                && isCellularOrUnknown(net);
            return buildSnapshotLocked(net, needsCellularConfirm);
        }
    }

    public DownloadResult startDownload(boolean allowCellular) {
        if (!supported) {
            StatusSnapshot snap = getStatus();
            return new DownloadResult(false, false, snap);
        }

        // Fast check existing valid cache (including legacy .cache-complete upgrades) with zero HTTP calls.
        boolean readyNow;
        synchronized (stateLock) {
            readyNow = !inFlight && currentLifecycle == LifecycleStatus.READY && hasVerifiedMarkerAndMetadata();
        }
        if (readyNow || ensureExistingCacheVerified()) {
            StatusSnapshot readySnap = buildReadySnapshot(safeNetworkType());
            notifyListeners(readySnap);
            return new DownloadResult(false, false, readySnap);
        }

        NetworkType net = safeNetworkType();
        final long workerGen;
        final List<AndroidSpeechModelManifest.ModelFile> filesToFetch;
        final long initialVerified;
        final long initialPart;

        synchronized (stateLock) {
            if (inFlight) {
                if (allowCellular) {
                    activeAllowCellular = true;
                }
                return new DownloadResult(true, false, buildSnapshotLocked(net, false));
            }
            if (net == NetworkType.OFFLINE) {
                currentLifecycle = LifecycleStatus.FAILED;
                lastError = "Offline: connect to Wi-Fi or allow cellular data to download the speech model";
                StatusSnapshot failSnap = buildSnapshotLocked(net, false);
                notifyListeners(failSnap);
                return new DownloadResult(false, false, failSnap);
            }
            if (!isNetworkAllowedForTransfer(net, allowCellular)) {
                if (currentLifecycle == LifecycleStatus.FAILED) {
                    currentLifecycle = LifecycleStatus.IDLE;
                }
                StatusSnapshot cellularSnap = buildSnapshotLocked(net, true);
                return new DownloadResult(false, true, cellularSnap);
            }
        }

        // Inspect partial cache under fileOpsLock before committing inFlight so already-valid files are skipped.
        synchronized (fileOpsLock) {
            synchronized (stateLock) {
                if (inFlight) {
                    if (allowCellular) activeAllowCellular = true;
                    return new DownloadResult(true, false, buildSnapshotLocked(net, false));
                }
            }
            CacheInspection inspection = inspectLocalCacheLocked();
            if (inspection.allVerified) {
                try {
                    writeVerifiedMarkersLocked();
                } catch (IOException e) {
                    synchronized (stateLock) {
                        currentLifecycle = LifecycleStatus.FAILED;
                        lastError = e.getMessage();
                        return new DownloadResult(false, false, buildSnapshotLocked(net, false));
                    }
                }
                StatusSnapshot readySnap = buildReadySnapshot(net);
                notifyListeners(readySnap);
                return new DownloadResult(false, false, readySnap);
            }
            invalidateVerifiedMarkersLocked();
            filesToFetch = inspection.missingOrCorruptFiles;
            initialVerified = inspection.verifiedBytes;
            initialPart = inspection.partBytes;

            long remainingBytes = manifest.totalBytes - initialVerified - initialPart;
            if (remainingBytes < 0L) remainingBytes = 0L;
            long requiredBytes = remainingBytes + computeEffectiveReserveBytes(filesToFetch);
            long freeBytes = queryFreeBytesSafe();
            if (freeBytes < requiredBytes) {
                synchronized (stateLock) {
                    currentLifecycle = LifecycleStatus.FAILED;
                    verifiedBytes = initialVerified;
                    inProgressPartBytes = initialPart;
                    lastError = "Insufficient free storage space ("
                        + (freeBytes / (1024L * 1024L))
                        + " MB free, need "
                        + ((requiredBytes + 1024L * 1024L - 1L) / (1024L * 1024L))
                        + " MB)";
                    StatusSnapshot failSnap = buildSnapshotLocked(net, false);
                    notifyListeners(failSnap);
                    return new DownloadResult(false, false, failSnap);
                }
            }

            synchronized (stateLock) {
                downloadGeneration++;
                workerGen = downloadGeneration;
                inFlight = true;
                activeAllowCellular = allowCellular;
                currentLifecycle = LifecycleStatus.DOWNLOADING;
                verifiedBytes = initialVerified;
                inProgressPartBytes = initialPart;
                lastError = null;
                lastNotifyTimeMs = 0L;
                lastNotifiedProgress = -1.0;
            }
        }

        StatusSnapshot startSnap;
        synchronized (stateLock) {
            startSnap = buildSnapshotLocked(net, false);
        }
        activateKeepAlive(workerGen, (int) Math.round(startSnap.progress * 100.0));
        notifyListeners(startSnap);

        downloadExecutor.execute(() -> runDownloadWorker(workerGen, filesToFetch, initialVerified));
        return new DownloadResult(true, false, startSnap);
    }

    public CancelResult cancelDownload() {
        boolean wasInFlight;
        long cancelledGen;
        ActiveConnectionEntry connEntry;
        synchronized (stateLock) {
            wasInFlight = inFlight;
            cancelledGen = downloadGeneration;
            downloadGeneration++;
            inFlight = false;
            activeAllowCellular = false;
            if (currentLifecycle != LifecycleStatus.READY) {
                currentLifecycle = LifecycleStatus.IDLE;
            }
            lastError = null;
            connEntry = activeConnection.getAndSet(null);
        }
        if (connEntry != null && connEntry.generation <= cancelledGen) {
            disconnectQuietly(connEntry.connection);
        }
        deactivateKeepAlive(cancelledGen);
        StatusSnapshot snap = getStatus();
        notifyListeners(snap);
        return new CancelResult(wasInFlight, snap);
    }

    public DeleteResult deleteDownloadedModels() {
        long supersededGen;
        ActiveConnectionEntry connEntry;
        synchronized (stateLock) {
            supersededGen = downloadGeneration;
            downloadGeneration++;
            inFlight = false;
            activeAllowCellular = false;
            currentLifecycle = LifecycleStatus.IDLE;
            verifiedBytes = 0L;
            inProgressPartBytes = 0L;
            lastError = null;
            connEntry = activeConnection.getAndSet(null);
        }
        if (connEntry != null && connEntry.generation <= supersededGen) {
            disconnectQuietly(connEntry.connection);
        }
        deactivateKeepAlive(supersededGen);

        boolean deletedAnything = false;
        synchronized (fileOpsLock) {
            cachedVerifiedStamp = null;
            if (cacheRoot != null && cacheRoot.exists()) {
                if (supported) {
                    File verifiedMarker = new File(cacheRoot, manifest.verifiedMarkerFilename());
                    if (verifiedMarker.exists() && verifiedMarker.delete()) deletedAnything = true;
                    File verifiedPart = new File(cacheRoot, manifest.verifiedMarkerFilename() + ".part");
                    if (verifiedPart.exists() && verifiedPart.delete()) deletedAnything = true;
                }
                File completeMarker = new File(cacheRoot, SpeechModelExtractor.CACHE_COMPLETE_MARKER);
                if (completeMarker.exists() && completeMarker.delete()) deletedAnything = true;
                File completePart = new File(cacheRoot, SpeechModelExtractor.CACHE_COMPLETE_MARKER + ".part");
                if (completePart.exists() && completePart.delete()) deletedAnything = true;

                if (deletePartsAndFilesRecursively(cacheRoot)) {
                    deletedAnything = true;
                }
            }
        }
        StatusSnapshot snap = getStatus();
        notifyListeners(snap);
        return new DeleteResult(deletedAnything, snap);
    }

    /** Wait/shutdown helper for tests. */
    public void shutdown() {
        cancelDownload();
        downloadExecutor.shutdownNow();
    }

    private void runDownloadWorker(
        long workerGen,
        List<AndroidSpeechModelManifest.ModelFile> pendingFiles,
        long startingVerifiedBytes
    ) {
        long runningVerified = startingVerifiedBytes;
        try {
            if (!cacheRoot.exists() && !cacheRoot.mkdirs() && !cacheRoot.isDirectory()) {
                throw new IOException("Unable to create speech model cache directory");
            }
            for (AndroidSpeechModelManifest.ModelFile spec : pendingFiles) {
                if (!isGenerationActive(workerGen)) {
                    return;
                }
                if (spec.bundledInApk && spec.size == 0L) {
                    materializeBundledFile(spec, workerGen);
                    runningVerified += spec.size;
                    updateProgressState(workerGen, runningVerified, 0L, true);
                    continue;
                }
                downloadAndVerifySingleFile(spec, workerGen, runningVerified);
                runningVerified += spec.size;
                updateProgressState(workerGen, runningVerified, 0L, true);
            }

            synchronized (fileOpsLock) {
                if (!isGenerationActive(workerGen)) {
                    return;
                }
                CacheInspection postCheck = inspectLocalCacheLocked();
                if (!postCheck.allVerified) {
                    throw new IOException("Downloaded model failed final verification");
                }
                writeVerifiedMarkersLocked();
            }

            StatusSnapshot readySnap = null;
            synchronized (stateLock) {
                if (downloadGeneration == workerGen && inFlight) {
                    inFlight = false;
                    activeAllowCellular = false;
                    currentLifecycle = LifecycleStatus.READY;
                    verifiedBytes = manifest.totalBytes;
                    inProgressPartBytes = 0L;
                    lastError = null;
                    readySnap = buildSnapshotLocked(safeNetworkType(), false);
                }
            }
            deactivateKeepAlive(workerGen);
            if (readySnap != null) {
                notifyListeners(readySnap);
            }
        } catch (CancelledException ignored) {
            deactivateKeepAlive(workerGen);
        } catch (MeteredPauseException paused) {
            StatusSnapshot pauseSnap = null;
            synchronized (fileOpsLock) {
                CacheInspection postPause = inspectLocalCacheLocked();
                synchronized (stateLock) {
                    if (downloadGeneration == workerGen && inFlight) {
                        inFlight = false;
                        activeAllowCellular = false;
                        currentLifecycle = LifecycleStatus.IDLE;
                        verifiedBytes = postPause.verifiedBytes;
                        inProgressPartBytes = postPause.partBytes;
                        lastError = paused.getMessage();
                        pauseSnap = buildSnapshotLocked(paused.networkType, true);
                    }
                }
            }
            deactivateKeepAlive(workerGen);
            if (pauseSnap != null) {
                notifyListeners(pauseSnap);
            }
        } catch (Exception e) {
            StatusSnapshot failSnap = null;
            synchronized (stateLock) {
                if (downloadGeneration == workerGen && inFlight) {
                    inFlight = false;
                    activeAllowCellular = false;
                    currentLifecycle = LifecycleStatus.FAILED;
                    lastError = e.getMessage() != null ? e.getMessage() : "Offline speech model download failed";
                    failSnap = buildSnapshotLocked(safeNetworkType(), false);
                }
            }
            deactivateKeepAlive(workerGen);
            if (failSnap != null) {
                notifyListeners(failSnap);
            }
        }
    }

    private void materializeBundledFile(AndroidSpeechModelManifest.ModelFile spec, long workerGen)
        throws IOException {
        synchronized (fileOpsLock) {
            if (!isGenerationActive(workerGen)) {
                throw new CancelledException();
            }
            File target = AndroidSpeechModelManifest.resolveSafeChild(cacheRoot, spec.path);
            File parent = target.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
                throw new IOException("Failed to create parent directory for " + spec.path);
            }
            File part = new File(target.getPath() + ".part");
            if (bundledAssetOpener != null) {
                try (InputStream in = bundledAssetOpener.open(spec.path);
                     FileOutputStream out = new FileOutputStream(part, false)) {
                    byte[] buf = new byte[4096];
                    int read;
                    while ((read = in.read(buf)) >= 0) {
                        if (read > 0) out.write(buf, 0, read);
                    }
                    out.getFD().sync();
                } catch (IOException assetMissing) {
                    if (spec.size == 0L) {
                        try (FileOutputStream out = new FileOutputStream(part, false)) {
                            out.getFD().sync();
                        }
                    } else {
                        throw assetMissing;
                    }
                }
            } else {
                try (FileOutputStream out = new FileOutputStream(part, false)) {
                    out.getFD().sync();
                }
            }
            if (!matchesSizeAndSha256(part, spec.size, spec.sha256)) {
                part.delete();
                throw new IOException("Bundled asset failed verification: " + spec.path);
            }
            replaceFileAtomically(part, target);
        }
    }

    private void downloadAndVerifySingleFile(
        AndroidSpeechModelManifest.ModelFile spec,
        long workerGen,
        long completedBeforeThisFile
    ) throws IOException {
        File target = AndroidSpeechModelManifest.resolveSafeChild(cacheRoot, spec.path);
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("Failed to create parent directory for " + spec.path);
        }
        File part = new File(target.getPath() + ".part");

        if (part.isFile()) {
            long existingLen = part.length();
            if (existingLen == spec.size && matchesSizeAndSha256(part, spec.size, spec.sha256)) {
                synchronized (fileOpsLock) {
                    if (!isGenerationActive(workerGen)) throw new CancelledException();
                    replaceFileAtomically(part, target);
                }
                return;
            }
            if (existingLen > spec.size) {
                part.delete();
            }
        }

        List<String> sources = resolveOrderedBaseUrls();
        if (sources.isEmpty()) {
            throw new IOException("No download mirrors configured for " + spec.path);
        }

        IOException lastFailure = null;
        for (String baseUrl : sources) {
            for (int attempt = 0; attempt < MAX_ATTEMPTS_PER_MIRROR; attempt++) {
                if (!isGenerationActive(workerGen)) {
                    throw new CancelledException();
                }
                enforceMeteredPolicy(workerGen);
                long existingPartLen = part.isFile() ? part.length() : 0L;
                if (existingPartLen > spec.size) {
                    part.delete();
                    existingPartLen = 0L;
                }
                long neededBytes = (spec.size - existingPartLen) + Math.min(storageReserveBytes, spec.size);
                long freeBytes = queryFreeBytesSafe();
                if (freeBytes < neededBytes) {
                    throw new IOException("Insufficient free storage space for " + spec.path);
                }

                String fileUrl = trimTrailingSlashes(baseUrl) + "/" + spec.path;
                try {
                    streamFromUrl(fileUrl, part, spec, workerGen, completedBeforeThisFile, existingPartLen);
                    if (!isGenerationActive(workerGen)) {
                        throw new CancelledException();
                    }
                    if (!matchesSizeAndSha256(part, spec.size, spec.sha256)) {
                        part.delete();
                        throw new IOException("Checksum or size mismatch for " + spec.path);
                    }
                    synchronized (fileOpsLock) {
                        if (!isGenerationActive(workerGen)) {
                            throw new CancelledException();
                        }
                        replaceFileAtomically(part, target);
                    }
                    return;
                } catch (CancelledException | MeteredPauseException abort) {
                    throw abort;
                } catch (SecurityException insecure) {
                    part.delete();
                    lastFailure = new IOException(insecure.getMessage(), insecure);
                    break;
                } catch (IOException ioErr) {
                    lastFailure = ioErr;
                    if (!isGenerationActive(workerGen)) {
                        throw new CancelledException();
                    }
                }
            }
        }
        throw lastFailure != null ? lastFailure : new IOException("Failed to download " + spec.path);
    }

    private void streamFromUrl(
        String initialUrl,
        File part,
        AndroidSpeechModelManifest.ModelFile spec,
        long workerGen,
        long completedBeforeThisFile,
        long resumeOffset
    ) throws IOException {
        HttpURLConnection conn = openWithSafeRedirects(initialUrl, resumeOffset, workerGen);
        ActiveConnectionEntry connEntry = registerActiveConnectionOrThrow(workerGen, conn);
        try {
            int code = conn.getResponseCode();
            if (code == 416 && resumeOffset > 0L) {
                clearActiveConnection(connEntry);
                disconnectQuietly(conn);
                part.delete();
                conn = openWithSafeRedirects(initialUrl, 0L, workerGen);
                connEntry = registerActiveConnectionOrThrow(workerGen, conn);
                code = conn.getResponseCode();
                resumeOffset = 0L;
            }

            boolean appendMode;
            long writtenForFile;
            if (code == HttpURLConnection.HTTP_PARTIAL && resumeOffset > 0L) {
                String contentRange = conn.getHeaderField("Content-Range");
                if (contentRange != null && !contentRange.trim().startsWith("bytes " + resumeOffset + "-")) {
                    throw new IOException("Unexpected Content-Range header: " + contentRange);
                }
                appendMode = true;
                writtenForFile = resumeOffset;
            } else if (code == HttpURLConnection.HTTP_OK) {
                // Server returned 200 full body (either offset was 0 or server ignored Range);
                // overwrite from byte 0 so full payload is never appended onto a partial file.
                appendMode = false;
                writtenForFile = 0L;
            } else {
                throw new IOException("HTTP " + code + " downloading " + spec.path);
            }

            updateProgressState(workerGen, completedBeforeThisFile, writtenForFile, false);
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(part, appendMode)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while (true) {
                    enforceMeteredPolicy(workerGen);
                    read = in.read(buffer);
                    if (read < 0) {
                        break;
                    }
                    enforceMeteredPolicy(workerGen);
                    if (read > 0) {
                        writtenForFile += read;
                        if (writtenForFile > spec.size) {
                            out.close();
                            part.delete();
                            throw new IOException("Download exceeded expected byte size for " + spec.path);
                        }
                        out.write(buffer, 0, read);
                        updateProgressState(workerGen, completedBeforeThisFile, writtenForFile, false);
                    }
                }
                out.flush();
                out.getFD().sync();
            }
        } finally {
            clearActiveConnection(connEntry);
            disconnectQuietly(conn);
        }
    }

    private ActiveConnectionEntry registerActiveConnectionOrThrow(long workerGen, HttpURLConnection conn)
        throws CancelledException {
        synchronized (stateLock) {
            if (!inFlight || downloadGeneration != workerGen) {
                disconnectQuietly(conn);
                throw new CancelledException();
            }
            ActiveConnectionEntry entry = new ActiveConnectionEntry(workerGen, conn);
            activeConnection.set(entry);
            return entry;
        }
    }

    private void clearActiveConnection(ActiveConnectionEntry entry) {
        if (entry != null) {
            activeConnection.compareAndSet(entry, null);
        }
    }

    private HttpURLConnection openWithSafeRedirects(String urlString, long rangeOffset, long workerGen)
        throws IOException {
        String current = urlString;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            enforceMeteredPolicy(workerGen);
            URL parsed = validateDownloadUrl(current);
            HttpURLConnection conn = (HttpURLConnection) parsed.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            if (rangeOffset > 0L) {
                conn.setRequestProperty("Range", "bytes=" + rangeOffset + "-");
            }
            ActiveConnectionEntry hopEntry = registerActiveConnectionOrThrow(workerGen, conn);
            try {
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                    String location = conn.getHeaderField("Location");
                    clearActiveConnection(hopEntry);
                    conn.disconnect();
                    if (location == null || location.trim().isEmpty()) {
                        throw new IOException("Redirect without Location header");
                    }
                    current = new URL(parsed, location.trim()).toString();
                    continue;
                }
                clearActiveConnection(hopEntry);
                return conn;
            } catch (IOException | RuntimeException e) {
                clearActiveConnection(hopEntry);
                disconnectQuietly(conn);
                throw e;
            }
        }
        throw new IOException("Too many redirects downloading speech model");
    }

    private URL validateDownloadUrl(String rawUrl) throws IOException {
        final URL parsed;
        try {
            parsed = new URL(rawUrl);
        } catch (MalformedURLException e) {
            throw new SecurityException("Malformed download URL: " + rawUrl, e);
        }
        String protocol = parsed.getProtocol() != null ? parsed.getProtocol().toLowerCase(Locale.US) : "";
        if ("https".equals(protocol)) {
            return parsed;
        }
        if (allowLoopbackHttpForTesting && "http".equals(protocol)) {
            String host = parsed.getHost() != null ? parsed.getHost().toLowerCase(Locale.US) : "";
            if ("127.0.0.1".equals(host) || "localhost".equals(host) || "::1".equals(host)) {
                return parsed;
            }
        }
        throw new SecurityException("Blocked non-HTTPS speech model URL: " + rawUrl);
    }

    private void enforceMeteredPolicy(long workerGen) throws IOException {
        boolean allowCell;
        synchronized (stateLock) {
            if (downloadGeneration != workerGen || !inFlight || Thread.currentThread().isInterrupted()) {
                throw new CancelledException();
            }
            allowCell = activeAllowCellular;
        }
        NetworkType net = safeNetworkType();
        if (net == NetworkType.OFFLINE) {
            throw new IOException("Network disconnected during offline speech model download");
        }
        if (!isNetworkAllowedForTransfer(net, allowCell)) {
            throw new MeteredPauseException(
                net,
                "Paused: switched to cellular or metered network; confirm cellular download to resume"
            );
        }
    }

    private void updateProgressState(
        long workerGen,
        long verifiedSoFar,
        long currentPartBytes,
        boolean forceNotify
    ) {
        StatusSnapshot snapshotToNotify = null;
        int pctForService = -1;
        long now = System.currentTimeMillis();
        synchronized (stateLock) {
            if (downloadGeneration != workerGen || !inFlight) {
                return;
            }
            verifiedBytes = verifiedSoFar;
            inProgressPartBytes = currentPartBytes;
            double total = manifest.totalBytes > 0L ? (double) manifest.totalBytes : 1.0;
            double progress = Math.max(0.0, Math.min(1.0, (double) (verifiedSoFar + currentPartBytes) / total));
            boolean shouldNotify = forceNotify
                || lastNotifiedProgress < 0.0
                || Math.abs(progress - lastNotifiedProgress) >= PROGRESS_NOTIFY_MIN_DELTA
                || (now - lastNotifyTimeMs) >= PROGRESS_NOTIFY_INTERVAL_MS;
            if (shouldNotify) {
                lastNotifyTimeMs = now;
                lastNotifiedProgress = progress;
                snapshotToNotify = buildSnapshotLocked(safeNetworkType(), false);
                pctForService = (int) Math.round(progress * 100.0);
            }
        }
        if (snapshotToNotify != null) {
            activateKeepAlive(workerGen, pctForService);
            notifyListeners(snapshotToNotify);
        }
    }

    private void activateKeepAlive(long generation, int progressPct) {
        synchronized (keepAliveLock) {
            if (generation <= closedKeepAliveGeneration || generation < activeKeepAliveGeneration) {
                return;
            }
            synchronized (stateLock) {
                if (!inFlight || downloadGeneration != generation) {
                    return;
                }
            }
            activeKeepAliveGeneration = generation;
            keepAlive.start(generation, progressPct);
        }
    }

    private void deactivateKeepAlive(long generation) {
        synchronized (keepAliveLock) {
            if (generation > closedKeepAliveGeneration) {
                closedKeepAliveGeneration = generation;
            }
            if (activeKeepAliveGeneration == generation) {
                activeKeepAliveGeneration = 0L;
                keepAlive.stop(generation);
            }
        }
    }

    private List<String> resolveOrderedBaseUrls() {
        if (overrideBaseUrls != null && !overrideBaseUrls.isEmpty()) {
            return overrideBaseUrls;
        }
        return manifest.orderedBaseUrls(preferChinaMirror);
    }

    private boolean isGenerationActive(long workerGen) {
        synchronized (stateLock) {
            return inFlight && downloadGeneration == workerGen;
        }
    }

    private boolean hasVerifiedMarkerAndMetadata() {
        if (!supported || cacheRoot == null || !cacheRoot.isDirectory()) {
            return false;
        }
        File verified = new File(cacheRoot, manifest.verifiedMarkerFilename());
        if (!verified.isFile()) {
            cachedVerifiedStamp = null;
            return false;
        }
        long markerMod = verified.lastModified();
        long markerLen = verified.length();
        VerifiedManifestStamp stamp = cachedVerifiedStamp;
        if (stamp == null || stamp.markerLastModified != markerMod || stamp.markerLength != markerLen) {
            stamp = loadVerifiedMarkerStamp(verified, markerMod, markerLen);
            if (stamp == null) {
                cachedVerifiedStamp = null;
                return false;
            }
            cachedVerifiedStamp = stamp;
        }

        for (AndroidSpeechModelManifest.ModelFile spec : manifest.files) {
            VerifiedFileEntry entry = stamp.entries.get(spec.path);
            if (entry == null
                || entry.size != spec.size
                || !spec.sha256.equalsIgnoreCase(entry.sha256)) {
                return false;
            }
            try {
                File f = AndroidSpeechModelManifest.resolveSafeChild(cacheRoot, spec.path);
                if (!f.isFile() || f.length() != spec.size || f.lastModified() != entry.lastModified) {
                    return false;
                }
            } catch (IOException e) {
                return false;
            }
        }
        return true;
    }

    private VerifiedManifestStamp loadVerifiedMarkerStamp(File verifiedFile, long markerMod, long markerLen) {
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            try (FileInputStream in = new FileInputStream(verifiedFile)) {
                int read;
                while ((read = in.read(buf)) >= 0) {
                    if (read > 0) baos.write(buf, 0, read);
                }
            }
            String raw = new String(baos.toByteArray(), StandardCharsets.UTF_8);
            String[] lines = raw.split("\\r?\\n");
            if (lines.length < 1 || !("v1\t" + manifest.revision).equals(lines[0])) {
                return null;
            }
            Map<String, VerifiedFileEntry> entries = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                String line = lines[i];
                if (line.isEmpty()) continue;
                String[] parts = line.split("\\t", -1);
                if (parts.length != 5 || !"file".equals(parts[0])) {
                    return null;
                }
                long size = Long.parseLong(parts[2]);
                long lastModified = Long.parseLong(parts[3]);
                String sha256 = parts[4];
                if (size < 0L || !AndroidSpeechModelManifest.isValidSha256Hex(sha256)) {
                    return null;
                }
                entries.put(parts[1], new VerifiedFileEntry(size, lastModified, sha256.toLowerCase(Locale.US)));
            }
            for (AndroidSpeechModelManifest.ModelFile spec : manifest.files) {
                if (!entries.containsKey(spec.path)) {
                    return null;
                }
            }
            if (entries.size() != manifest.files.size()) {
                return null;
            }
            return new VerifiedManifestStamp(markerMod, markerLen, entries);
        } catch (IOException | NumberFormatException e) {
            return null;
        }
    }

    private CacheInspection inspectLocalCacheLocked() {
        List<AndroidSpeechModelManifest.ModelFile> missingOrCorrupt = new ArrayList<>();
        long okBytes = 0L;
        long partialBytes = 0L;

        if (cacheRoot == null || !cacheRoot.isDirectory()) {
            missingOrCorrupt.addAll(manifest.files);
            return new CacheInspection(false, 0L, 0L, missingOrCorrupt);
        }

        for (AndroidSpeechModelManifest.ModelFile spec : manifest.files) {
            File target;
            try {
                target = AndroidSpeechModelManifest.resolveSafeChild(cacheRoot, spec.path);
            } catch (IOException e) {
                missingOrCorrupt.add(spec);
                continue;
            }
            File part = new File(target.getPath() + ".part");
            if (target.isFile() && matchesSizeAndSha256(target, spec.size, spec.sha256)) {
                if (part.exists()) {
                    part.delete();
                }
                okBytes += spec.size;
                continue;
            }
            if (target.isFile()) {
                // Corrupt file on disk must be removed so inference never sees corrupt weights.
                target.delete();
            }
            if (part.isFile()) {
                long pLen = part.length();
                if (pLen > 0L && pLen <= spec.size) {
                    partialBytes += pLen;
                } else {
                    part.delete();
                }
            }
            missingOrCorrupt.add(spec);
        }

        boolean allVerified = missingOrCorrupt.isEmpty();
        return new CacheInspection(allVerified, okBytes, partialBytes, missingOrCorrupt);
    }

    private void writeVerifiedMarkersLocked() throws IOException {
        if (!cacheRoot.exists() && !cacheRoot.mkdirs() && !cacheRoot.isDirectory()) {
            throw new IOException("Unable to create cache root");
        }
        StringBuilder sb = new StringBuilder();
        sb.append("v1\t").append(manifest.revision).append('\n');
        Map<String, VerifiedFileEntry> stampEntries = new HashMap<>();
        for (AndroidSpeechModelManifest.ModelFile spec : manifest.files) {
            File f = AndroidSpeechModelManifest.resolveSafeChild(cacheRoot, spec.path);
            long mtime = f.lastModified();
            long len = f.length();
            sb.append("file\t")
                .append(spec.path).append('\t')
                .append(len).append('\t')
                .append(mtime).append('\t')
                .append(spec.sha256).append('\n');
            stampEntries.put(spec.path, new VerifiedFileEntry(len, mtime, spec.sha256));
        }

        File verifiedMarker = new File(cacheRoot, manifest.verifiedMarkerFilename());
        writeMarkerAtomically(verifiedMarker, sb.toString());
        cachedVerifiedStamp = new VerifiedManifestStamp(
            verifiedMarker.lastModified(),
            verifiedMarker.length(),
            stampEntries
        );
        writeMarkerAtomically(new File(cacheRoot, SpeechModelExtractor.CACHE_COMPLETE_MARKER), manifest.revision);
    }

    private void invalidateVerifiedMarkersLocked() {
        cachedVerifiedStamp = null;
        if (cacheRoot != null && supported) {
            File verifiedMarker = new File(cacheRoot, manifest.verifiedMarkerFilename());
            if (verifiedMarker.exists()) {
                verifiedMarker.delete();
            }
        }
    }

    private static void writeMarkerAtomically(File marker, String content) throws IOException {
        File part = new File(marker.getPath() + ".part");
        byte[] data = (content + "\n").getBytes(StandardCharsets.UTF_8);
        try (FileOutputStream out = new FileOutputStream(part, false)) {
            out.write(data);
            out.getFD().sync();
        }
        replaceFileAtomically(part, marker);
    }

    private static void replaceFileAtomically(File part, File target) throws IOException {
        if (target.exists() && !target.delete()) {
            throw new IOException("Unable to replace file: " + target.getName());
        }
        if (!part.renameTo(target)) {
            throw new IOException("Unable to finalize file: " + target.getName());
        }
    }

    static boolean matchesSizeAndSha256(File file, long expectedSize, String expectedSha256) {
        if (file == null || !file.isFile() || file.length() != expectedSize) {
            return false;
        }
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[64 * 1024];
            try (FileInputStream in = new FileInputStream(file)) {
                int read;
                while ((read = in.read(buf)) >= 0) {
                    if (read > 0) {
                        md.update(buf, 0, read);
                    }
                }
            }
            byte[] digest = md.digest();
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                hex.append(Character.forDigit((b >>> 4) & 0xF, 16));
                hex.append(Character.forDigit(b & 0xF, 16));
            }
            return hex.toString().equalsIgnoreCase(expectedSha256);
        } catch (IOException | NoSuchAlgorithmException e) {
            return false;
        }
    }

    private boolean deletePartsAndFilesRecursively(File root) {
        boolean deleted = false;
        Set<String> knownRelatives = new HashSet<>();
        if (supported) {
            for (AndroidSpeechModelManifest.ModelFile f : manifest.files) {
                knownRelatives.add(f.path);
            }
        } else {
            for (String f : SpeechModelExtractor.MODEL_FILES) {
                knownRelatives.add(f);
            }
        }
        for (String rel : knownRelatives) {
            File target = new File(root, rel);
            File part = new File(target.getPath() + ".part");
            if (part.exists() && part.delete()) deleted = true;
            if (target.exists() && target.delete()) deleted = true;
        }
        File tokenizerDir = new File(root, "tokenizer");
        if (tokenizerDir.isDirectory()) {
            File[] leftover = tokenizerDir.listFiles();
            if (leftover != null) {
                for (File child : leftover) {
                    if (child.getName().endsWith(".part") && child.delete()) deleted = true;
                }
            }
            if (tokenizerDir.list() != null && tokenizerDir.list().length == 0 && tokenizerDir.delete()) {
                deleted = true;
            }
        }
        File[] top = root.listFiles();
        if (top != null) {
            for (File child : top) {
                if (child.getName().endsWith(".part") && child.delete()) {
                    deleted = true;
                }
            }
        }
        return deleted;
    }

    private StatusSnapshot buildReadySnapshot(NetworkType net) {
        return new StatusSnapshot(
            LifecycleStatus.READY,
            1.0,
            manifest.totalBytes,
            manifest.totalBytes,
            false,
            net,
            false,
            null,
            true,
            false
        );
    }

    private StatusSnapshot buildSnapshotLocked(NetworkType net, boolean requiresCellularConfirm) {
        long total = manifest != null ? manifest.totalBytes : 0L;
        long downloaded;
        double progress;
        if (currentLifecycle == LifecycleStatus.READY) {
            downloaded = total;
            progress = 1.0;
        } else {
            downloaded = Math.max(0L, Math.min(total, verifiedBytes + inProgressPartBytes));
            progress = total > 0L ? Math.max(0.0, Math.min(1.0, (double) downloaded / (double) total)) : 0.0;
        }
        return new StatusSnapshot(
            currentLifecycle,
            progress,
            downloaded,
            total,
            activeAllowCellular,
            net,
            requiresCellularConfirm,
            lastError,
            supported,
            false
        );
    }

    private void notifyListeners(StatusSnapshot snapshot) {
        for (StatusListener listener : listeners) {
            try {
                listener.onStatusChanged(snapshot);
            } catch (RuntimeException ignored) {
                // Keep broadcasting to remaining listeners.
            }
        }
    }

    private NetworkType safeNetworkType() {
        try {
            NetworkType t = networkStatusProvider.currentNetworkType();
            return t != null ? t : NetworkType.UNKNOWN;
        } catch (RuntimeException ignored) {
            return NetworkType.UNKNOWN;
        }
    }

    private long queryFreeBytesSafe() {
        try {
            File dir = cacheRoot != null ? cacheRoot : new File(".");
            if (!dir.exists()) {
                File parent = dir.getParentFile();
                if (parent != null && parent.exists()) {
                    dir = parent;
                }
            }
            return freeSpaceProvider.availableBytes(dir);
        } catch (RuntimeException ignored) {
            return Long.MAX_VALUE;
        }
    }

    private long computeEffectiveReserveBytes(List<AndroidSpeechModelManifest.ModelFile> filesToFetch) {
        long maxFile = 0L;
        for (AndroidSpeechModelManifest.ModelFile f : filesToFetch) {
            if (f.size > maxFile) maxFile = f.size;
        }
        return Math.min(storageReserveBytes, maxFile);
    }

    private static long computeDefaultReserveBytes(AndroidSpeechModelManifest manifest) {
        if (manifest == null || manifest.totalBytes <= 0L) {
            return 0L;
        }
        return Math.min(DEFAULT_MAX_RESERVE_BYTES, Math.max(4096L, manifest.totalBytes / 10L));
    }

    private static boolean isCellularOrUnknown(NetworkType net) {
        return net == NetworkType.CELLULAR || net == NetworkType.UNKNOWN;
    }

    private static boolean isNetworkAllowedForTransfer(NetworkType net, boolean allowCellular) {
        if (net == NetworkType.OFFLINE) {
            return false;
        }
        if (allowCellular) {
            return true;
        }
        return net == NetworkType.WIFI;
    }

    private void registerDefaultNetworkCallback(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            cm.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
                @Override
                public void onCapabilitiesChanged(Network network, NetworkCapabilities networkCapabilities) {
                    abortActiveConnectionIfDisallowed();
                }

                @Override
                public void onLost(Network network) {
                    abortActiveConnectionIfDisallowed();
                }
            });
        } catch (RuntimeException | LinkageError ignored) {
            // Degrade safely in restricted test environments.
        }
    }

    private void abortActiveConnectionIfDisallowed() {
        boolean allowCell;
        long activeGen;
        ActiveConnectionEntry entry;
        synchronized (stateLock) {
            if (!inFlight) return;
            allowCell = activeAllowCellular;
            activeGen = downloadGeneration;
            entry = activeConnection.get();
        }
        NetworkType net = safeNetworkType();
        if (!isNetworkAllowedForTransfer(net, allowCell) && entry != null && entry.generation == activeGen) {
            disconnectQuietly(entry.connection);
        }
    }

    private static void disconnectQuietly(HttpURLConnection conn) {
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (RuntimeException ignored) {
                // Ignore disconnect errors.
            }
        }
    }

    private static String trimTrailingSlashes(String value) {
        if (value == null) return "";
        int end = value.length();
        while (end > 0 && value.charAt(end - 1) == '/') {
            end--;
        }
        return value.substring(0, end);
    }

    private static NetworkType detectNetworkType(Context context) {
        if (context == null) return NetworkType.UNKNOWN;
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return NetworkType.UNKNOWN;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network active = cm.getActiveNetwork();
                if (active == null) return NetworkType.OFFLINE;
                NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                    return NetworkType.OFFLINE;
                }
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                    || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) {
                    return NetworkType.CELLULAR;
                }
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                    return NetworkType.WIFI;
                }
                return NetworkType.UNKNOWN;
            }
            return NetworkType.UNKNOWN;
        } catch (RuntimeException ignored) {
            return NetworkType.UNKNOWN;
        }
    }

    private static long queryAvailableSpaceBytes(File dir) {
        if (dir == null) return Long.MAX_VALUE;
        File probe = dir;
        while (probe != null && !probe.exists()) {
            probe = probe.getParentFile();
        }
        if (probe == null) return Long.MAX_VALUE;
        StatFs stat = new StatFs(probe.getAbsolutePath());
        return stat.getAvailableBytes();
    }

    private static final class CacheInspection {
        final boolean allVerified;
        final long verifiedBytes;
        final long partBytes;
        final List<AndroidSpeechModelManifest.ModelFile> missingOrCorruptFiles;

        CacheInspection(
            boolean allVerified,
            long verifiedBytes,
            long partBytes,
            List<AndroidSpeechModelManifest.ModelFile> missingOrCorruptFiles
        ) {
            this.allVerified = allVerified;
            this.verifiedBytes = verifiedBytes;
            this.partBytes = partBytes;
            this.missingOrCorruptFiles = missingOrCorruptFiles;
        }
    }

    private static final class CancelledException extends IOException {
        private static final long serialVersionUID = 1L;
    }

    private static final class MeteredPauseException extends IOException {
        private static final long serialVersionUID = 1L;
        final NetworkType networkType;

        MeteredPauseException(NetworkType networkType, String message) {
            super(message);
            this.networkType = networkType;
        }
    }
}
