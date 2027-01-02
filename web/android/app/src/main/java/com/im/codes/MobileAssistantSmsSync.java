package com.im.codes;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Coordinates best-effort CAS SMS filter refresh, atomic first-enable watermark
 * seeding, incremental {@code _id}-cursor sync with bounded continuation, and
 * incoming PDU-to-inbox reconciliation with direct fallback.
 */
final class MobileAssistantSmsSync {
    private static final String TAG = "MobileAssistantSms";
    private static final Object SYNC_LOCK = new Object();
    private static final ExecutorService SYNC_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-sms");
        t.setDaemon(true);
        return t;
    });

    private MobileAssistantSmsSync() {}
    // ── Best-Effort CAS Filter Pull From Server ──────────────────────────────

    @Nullable
    static JSONObject extractFilterConfigObject(@Nullable JSONObject root) {
        if (root == null) return null;
        JSONObject effective = root.optJSONObject("effectiveConfig");
        if (effective != null) return effective;
        return root.optJSONObject("filter");
    }

    /**
     * Pulls the latest SMS/notification filter policy from
     * {@code GET /api/mobile-assistant/sms/filter?deviceId=...} (supports server
     * {@code effectiveConfig} envelope and legacy {@code filter} fallback) using
     * compare-and-swap on {@link MobileAssistantStore#currentSmsFilterVersion()}.
     */
    public static boolean refreshFilterFromServerIfPossible(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) return false;
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null || expectedScope == null || !expectedScope.equals(auth.scopeKey())) {
            return false;
        }
        long startVersion = store.currentSmsFilterVersion();
        try {
            String encodedDeviceId = URLEncoder.encode(store.getDeviceId(), StandardCharsets.UTF_8.name());
            String url = auth.serverUrl + "/api/mobile-assistant/sms/filter?deviceId=" + encodedDeviceId;
            MobileAssistantBackgroundRunner.HttpResponse resp = transport.get(url, auth.apiKey);
            if (resp == null || resp.statusCode < 200 || resp.statusCode >= 300) {
                return false;
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return false;
            }
            JSONObject root = new JSONObject(resp.body);
            if (!root.optBoolean("ok", false)) return false;
            JSONObject filterObj = extractFilterConfigObject(root);
            if (filterObj == null) return false;
            MobileAssistantSmsHelper.SmsFilterConfig pulled = MobileAssistantSmsHelper.SmsFilterConfig.fromJson(filterObj);
            return store.setSmsFilterIfUnchanged(pulled, expectedScope, expectedGen, startVersion);
        } catch (Throwable t) {
            logDebug("SMS filter refresh skipped", t);
            return false;
        }
    }

    // ── Atomic First-Enable Watermark Seeding ────────────────────────────────

    /**
     * Queries the current max inbox {@code _id} (when watermark is unset) and atomically
     * persists the watermark and enables {@code CAP_SMS} in a single locked write.
     * Leaves {@code CAP_SMS} disabled when the inbox is unavailable, permissions are
     * missing, or the active account changed during the query.
     */
    public static long enableSmsAfterSeeding(
            Context context,
            MobileAssistantStore store,
            @Nullable String expectedScope,
            long expectedGen) {
        return enableSmsAfterSeeding(
                store,
                new MobileAssistantSmsHelper.ContentResolverSmsInboxSource(context),
                expectedScope,
                expectedGen,
                () -> MobileAssistantSmsHelper.hasSmsPermission(context)
        );
    }

    public static long enableSmsAfterSeeding(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsInboxSource source,
            @Nullable String expectedScope,
            long expectedGen,
            MobileAssistantSmsHelper.SmsPermissionChecker permissionChecker) {
        if (!permissionChecker.isGranted()) return -1L;
        if (!store.isAccountMatching(expectedScope, expectedGen)) return -1L;
        long existing = store.getLastSyncedSmsId(expectedScope, expectedGen);
        if (existing >= 0L) {
            return store.enableSmsWithSeededWatermark(existing, expectedScope, expectedGen);
        }
        long maxId;
        try {
            maxId = source.getMaxInboxId();
        } catch (Throwable t) {
            logDebug("SMS inbox max id unavailable during enable", t);
            return -1L;
        }
        if (maxId < 0L) return -1L;
        if (!permissionChecker.isGranted()) return -1L;
        return store.enableSmsWithSeededWatermark(maxId, expectedScope, expectedGen);
    }

    public static long seedInitialWatermarkIfUnset(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsInboxSource source,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) return -1L;
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) return -1L;
        long existing = store.getLastSyncedSmsId(expectedScope, expectedGen);
        if (existing >= 0L) return existing;
        long maxId;
        try {
            maxId = source.getMaxInboxId();
        } catch (Throwable ignored) {
            return -1L;
        }
        if (maxId < 0L) return -1L;
        return store.seedLastSyncedSmsIdIfUnset(maxId, expectedScope, expectedGen);
    }

    // ── Incremental Sync & Bounded Continuation ──────────────────────────────

    /** Captures the caller's active account binding synchronously before queuing async sync. */
    public static void syncIncrementalToServerAsync(Context context, String sourceTag) {
        if (context == null) return;
        final Context appCtx = context.getApplicationContext();
        MobileAssistantStore store = new MobileAssistantStore(appCtx);
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        long capturedGen = store.currentAccountGeneration();
        if (auth == null) return;
        syncIncrementalToServerAsync(appCtx, sourceTag, auth.scopeKey(), capturedGen);
    }

    public static void syncIncrementalToServerAsync(
            Context context,
            String sourceTag,
            @Nullable String expectedScope,
            long expectedGen) {
        if (context == null || expectedScope == null || expectedScope.isEmpty()) return;
        final Context appCtx = context.getApplicationContext();
        scheduleSyncContinuation(appCtx, sourceTag, expectedScope, expectedGen, -1L, MobileAssistantSmsHelper.MAX_SYNC_CONTINUATIONS);
    }

    private static void scheduleSyncContinuation(
            Context appCtx,
            String sourceTag,
            String expectedScope,
            long expectedGen,
            long prevLastId,
            int remainingContinuations) {
        SYNC_EXECUTOR.execute(() -> {
            MobileAssistantStore store = new MobileAssistantStore(appCtx);
            if (!store.isAccountMatching(expectedScope, expectedGen)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)
                    || !MobileAssistantSmsHelper.hasSmsPermission(appCtx)) {
                return;
            }
            MobileAssistantSmsHelper.SmsSyncResult res = syncIncrementalToServer(
                    store,
                    new MobileAssistantSmsHelper.ContentResolverSmsInboxSource(appCtx),
                    new DefaultSmsIngestTransport(),
                    sourceTag,
                    resolveEffectiveDeviceName(store),
                    expectedScope,
                    expectedGen,
                    () -> MobileAssistantSmsHelper.hasSmsPermission(appCtx)
            );
            if (res.ok && res.hasMore && remainingContinuations > 0 && res.lastSyncedSmsId > prevLastId) {
                scheduleSyncContinuation(
                        appCtx, sourceTag, expectedScope, expectedGen, res.lastSyncedSmsId, remainingContinuations - 1
                );
            }
        });
    }

    public static MobileAssistantSmsHelper.SmsSyncResult syncIncrementalToServer(
            Context context,
            MobileAssistantStore store,
            String sourceTag) {
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        long gen = store.currentAccountGeneration();
        if (auth == null) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "No active account.", -1L);
        }
        return syncIncrementalToServer(context, store, sourceTag, auth.scopeKey(), gen);
    }

    public static MobileAssistantSmsHelper.SmsSyncResult syncIncrementalToServer(
            Context context,
            MobileAssistantStore store,
            String sourceTag,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!MobileAssistantSmsHelper.hasSmsPermission(context)) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "SMS permissions not granted.",
                    store.getLastSyncedSmsId(expectedScope, expectedGen)
            );
        }
        return syncIncrementalWithContinuation(
                store,
                new MobileAssistantSmsHelper.ContentResolverSmsInboxSource(context),
                new DefaultSmsIngestTransport(),
                sourceTag,
                resolveEffectiveDeviceName(store),
                expectedScope,
                expectedGen,
                () -> MobileAssistantSmsHelper.hasSmsPermission(context),
                MobileAssistantSmsHelper.MAX_SYNC_CONTINUATIONS
        );
    }

    public static MobileAssistantSmsHelper.SmsSyncResult syncIncrementalToServer(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsInboxSource source,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String sourceTag,
            String deviceName,
            @Nullable String expectedScope,
            long expectedGen) {
        return syncIncrementalToServer(
                store, source, transport, sourceTag, deviceName, expectedScope, expectedGen, () -> true
        );
    }

    public static MobileAssistantSmsHelper.SmsSyncResult syncIncrementalWithContinuation(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsInboxSource source,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String sourceTag,
            String deviceName,
            @Nullable String expectedScope,
            long expectedGen,
            MobileAssistantSmsHelper.SmsPermissionChecker permissionChecker,
            int maxContinuations) {
        int totalAccepted = 0;
        int totalDuplicates = 0;
        int totalFilteredOtp = 0;
        int totalFilteredByFilter = 0;
        boolean seeded = false;
        long lastId = store.getLastSyncedSmsId(expectedScope, expectedGen);
        List<MobileAssistantSmsHelper.SmsMessageRecord> syncedAll = new ArrayList<>();
        List<MobileAssistantSmsHelper.SmsMessageRecord> filteredAll = new ArrayList<>();

        int maxChunks = Math.max(1, maxContinuations + 1);
        for (int chunkIdx = 0; chunkIdx < maxChunks; chunkIdx++) {
            long beforeChunkId = lastId;
            MobileAssistantSmsHelper.SmsSyncResult chunk = syncIncrementalToServer(
                    store, source, transport, sourceTag, deviceName, expectedScope, expectedGen, permissionChecker
            );
            if (!chunk.ok) {
                return chunk;
            }
            seeded = seeded || chunk.seededInitialWatermark;
            totalAccepted += chunk.accepted;
            totalDuplicates += chunk.duplicates;
            totalFilteredOtp += chunk.filteredOtp;
            totalFilteredByFilter += chunk.filteredByFilter;
            syncedAll.addAll(chunk.syncedMessages);
            filteredAll.addAll(chunk.filteredMessages);
            lastId = chunk.lastSyncedSmsId;

            if (!chunk.hasMore || lastId <= beforeChunkId) {
                return MobileAssistantSmsHelper.SmsSyncResult.ok(
                        seeded, false, totalAccepted, totalDuplicates, totalFilteredOtp, totalFilteredByFilter,
                        lastId, syncedAll, filteredAll
                );
            }
        }
        return MobileAssistantSmsHelper.SmsSyncResult.ok(
                seeded, true, totalAccepted, totalDuplicates, totalFilteredOtp, totalFilteredByFilter,
                lastId, syncedAll, filteredAll
        );
    }

    public static MobileAssistantSmsHelper.SmsSyncResult syncIncrementalToServer(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsInboxSource source,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String sourceTag,
            String deviceName,
            @Nullable String expectedScope,
            long expectedGen,
            MobileAssistantSmsHelper.SmsPermissionChecker permissionChecker) {
        synchronized (SYNC_LOCK) {
            if (!permissionChecker.isGranted()) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(
                        MobileAssistantStore.ERROR_PERMISSION_DENIED,
                        "SMS permissions not granted.",
                        store.getLastSyncedSmsId(expectedScope, expectedGen)
                );
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.", -1L);
            }
            if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(
                        MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                        "SMS capability is turned off.",
                        store.getLastSyncedSmsId(expectedScope, expectedGen)
                );
            }
            MobileAssistantStore.AuthCredentials auth = store.loadAuth();
            if (auth == null || expectedScope == null || !expectedScope.equals(auth.scopeKey())) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.", -1L);
            }

            // Best-effort CAS refresh from server so Web/desktop filter edits take effect before syncing.
            refreshFilterFromServerIfPossible(store, transport, expectedScope, expectedGen);

            if (!permissionChecker.isGranted()) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(
                        MobileAssistantStore.ERROR_PERMISSION_DENIED,
                        "SMS permissions revoked.",
                        store.getLastSyncedSmsId(expectedScope, expectedGen)
                );
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account or capability changed.", -1L);
            }

            long lastId = store.getLastSyncedSmsId(expectedScope, expectedGen);
            if (lastId < 0L) {
                long maxId;
                try {
                    maxId = source.getMaxInboxId();
                } catch (Throwable t) {
                    return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_EXECUTION_FAILED, "SMS provider unavailable.", -1L);
                }
                if (maxId < 0L) {
                    return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_EXECUTION_FAILED, "SMS provider unavailable.", -1L);
                }
                if (!permissionChecker.isGranted()) {
                    return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions revoked.", -1L);
                }
                long seeded = store.seedLastSyncedSmsIdIfUnset(maxId, expectedScope, expectedGen);
                if (seeded < 0L) {
                    return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed during seeding.", -1L);
                }
                return MobileAssistantSmsHelper.SmsSyncResult.ok(true, false, 0, 0, 0, 0, seeded, null, null);
            }

            int totalAccepted = 0;
            int totalDuplicates = 0;
            int totalFilteredOtp = 0;
            int totalFilteredByFilter = 0;
            boolean hasMore = false;
            List<MobileAssistantSmsHelper.SmsMessageRecord> syncedMessages = new ArrayList<>();
            List<MobileAssistantSmsHelper.SmsMessageRecord> filteredMessages = new ArrayList<>();
            String safeSource = MobileAssistantSmsHelper.SOURCE_ANDROID_PUSH.equals(sourceTag) ? MobileAssistantSmsHelper.SOURCE_ANDROID_PUSH : MobileAssistantSmsHelper.SOURCE_ANDROID_PULL;

            for (int batchIdx = 0; batchIdx < MobileAssistantSmsHelper.MAX_SYNC_BATCHES_PER_WAKE; batchIdx++) {
                if (!permissionChecker.isGranted()) {
                    return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions revoked.", lastId);
                }
                if (!store.isAccountMatching(expectedScope, expectedGen)
                        || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                    return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account or capability changed.", lastId);
                }
                List<MobileAssistantSmsHelper.SmsMessageRecord> batch;
                try {
                    batch = source.queryInbox(lastId, null, null, null, null, MobileAssistantSmsHelper.MAX_BATCH_LIMIT, true);
                } catch (Throwable t) {
                    return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_EXECUTION_FAILED, "Unable to query SMS inbox.", lastId);
                }
                if (batch == null || batch.isEmpty()) {
                    break;
                }

                long nowMs = System.currentTimeMillis();
                List<MobileAssistantStore.AckedPushFingerprint> ackedEntries =
                        store.loadAckedPushFingerprints(expectedScope, expectedGen, nowMs);
                boolean[] consumedAcked = new boolean[ackedEntries.size()];
                boolean dedupModified = false;

                MobileAssistantStore.SmsFilterSnapshot snapshot = store.getSmsFilterSnapshot(expectedScope, expectedGen);
                List<MobileAssistantSmsHelper.SmsMessageRecord> toUpload = new ArrayList<>();
                List<MobileAssistantSmsHelper.SmsMessageRecord> batchDeduped = new ArrayList<>();
                List<MobileAssistantSmsHelper.SmsMessageRecord> batchFiltered = new ArrayList<>();
                int batchFilteredOtp = 0;
                int batchFilteredByFilter = 0;
                int batchAckedPushDuplicates = 0;
                long batchMaxId = lastId;
                for (MobileAssistantSmsHelper.SmsMessageRecord msg : batch) {
                    if (msg == null || msg.id <= lastId) continue;
                    if (msg.id > batchMaxId) batchMaxId = msg.id;
                    // Consume any matching fallback fingerprint BEFORE filtering so a filtered
                    // late inbox row still retires its own credit once the watermark advances past it.
                    int matchedIdx = findBestAckedPushMatch(msg, ackedEntries, consumedAcked);
                    if (matchedIdx >= 0) {
                        consumedAcked[matchedIdx] = true;
                        dedupModified = true;
                    }
                    MobileAssistantSmsHelper.FilterDecision decision = MobileAssistantSmsHelper.evaluateSmsFilter(msg.sender, msg.body, snapshot.config);
                    if (decision == MobileAssistantSmsHelper.FilterDecision.DROP_OTP) {
                        batchFilteredOtp++;
                        batchFiltered.add(msg);
                        continue;
                    }
                    if (decision != MobileAssistantSmsHelper.FilterDecision.ALLOW) {
                        batchFilteredByFilter++;
                        batchFiltered.add(msg);
                        continue;
                    }
                    if (matchedIdx >= 0) {
                        batchAckedPushDuplicates++;
                        batchDeduped.add(msg);
                        continue;
                    }
                    toUpload.add(msg);
                }

                if (!toUpload.isEmpty()) {
                    BatchPostOutcome post = postIngestBatch(
                            store, transport, safeSource, deviceName, snapshot, toUpload,
                            expectedScope, expectedGen, permissionChecker
                    );
                    if (!post.ok) {
                        return MobileAssistantSmsHelper.SmsSyncResult.error(post.errorCode, post.errorMessage, lastId);
                    }
                    totalAccepted += post.accepted;
                    totalDuplicates += post.duplicates;
                    batchFilteredOtp += post.droppedOtp;
                    batchFilteredByFilter += post.droppedByFilter;
                    syncedMessages.addAll(post.uploadedRecords);
                    batchFiltered.addAll(post.filteredRecords);
                } else {
                    if (!permissionChecker.isGranted()) {
                        return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions revoked.", lastId);
                    }
                    if (!store.isAccountMatching(expectedScope, expectedGen)
                            || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                        return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed during sync.", lastId);
                    }
                }

                totalDuplicates += batchAckedPushDuplicates;
                totalFilteredOtp += batchFilteredOtp;
                totalFilteredByFilter += batchFilteredByFilter;
                syncedMessages.addAll(batchDeduped);
                filteredMessages.addAll(batchFiltered);

                long startBatchLastId = lastId;
                if (batchMaxId > lastId) {
                    if (!store.advanceLastSyncedSmsId(batchMaxId, expectedScope, expectedGen)) {
                        return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed before watermark advance.", lastId);
                    }
                    lastId = batchMaxId;
                }
                if (dedupModified) {
                    List<MobileAssistantStore.AckedPushFingerprint> remaining = new ArrayList<>();
                    for (int i = 0; i < ackedEntries.size(); i++) {
                        if (!consumedAcked[i]) {
                            remaining.add(ackedEntries.get(i));
                        }
                    }
                    store.saveRemainingAckedPushFingerprints(remaining, expectedScope, expectedGen, nowMs);
                }
                if (batch.size() < MobileAssistantSmsHelper.MAX_BATCH_LIMIT) {
                    break;
                }
                if (batchIdx == MobileAssistantSmsHelper.MAX_SYNC_BATCHES_PER_WAKE - 1 && batchMaxId > startBatchLastId) {
                    hasMore = true;
                }
            }

            return MobileAssistantSmsHelper.SmsSyncResult.ok(
                    false, hasMore, totalAccepted, totalDuplicates, totalFilteredOtp, totalFilteredByFilter,
                    lastId, syncedMessages, filteredMessages
            );
        }
    }

    // ── Push Receiver Reconciliation & Direct Fallback ───────────────────────

    public static MobileAssistantSmsHelper.SmsSyncResult handleIncomingPushWithRetry(
            Context context,
            MobileAssistantStore store,
            List<MobileAssistantSmsHelper.SmsMessageRecord> reassembledPdus,
            @Nullable String expectedScope,
            long expectedGen,
            long[] retryDelaysMs) {
        return handleIncomingPushWithRetry(
                store,
                new MobileAssistantSmsHelper.ContentResolverSmsInboxSource(context),
                new DefaultSmsIngestTransport(),
                resolveEffectiveDeviceName(store),
                reassembledPdus,
                expectedScope,
                expectedGen,
                () -> MobileAssistantSmsHelper.hasSmsPermission(context),
                retryDelaysMs,
                Thread::sleep
        );
    }

    /**
     * Reconciles incoming {@code SMS_RECEIVED} PDUs against the inbox watermark sync:
     * removes only PDUs actually matched by synced/filtered inbox records (or already
     * persisted at {@code id <= watermark}), retries on bounded delays while waiting
     * for provider insertion, and falls back to direct {@code android_push} upload
     * only for still-pending PDUs that remain allowed under the latest filter.
     */
    public static MobileAssistantSmsHelper.SmsSyncResult handleIncomingPushWithRetry(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsInboxSource source,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String deviceName,
            @Nullable List<MobileAssistantSmsHelper.SmsMessageRecord> reassembledPdus,
            @Nullable String expectedScope,
            long expectedGen,
            MobileAssistantSmsHelper.SmsPermissionChecker permissionChecker,
            long[] retryDelaysMs,
            MobileAssistantSmsHelper.Sleeper sleeper) {
        if (!permissionChecker.isGranted()) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions not granted.", -1L);
        }
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.", -1L);
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "SMS capability is turned off.",
                    store.getLastSyncedSmsId(expectedScope, expectedGen)
            );
        }

        List<MobileAssistantSmsHelper.SmsMessageRecord> pending = filterAllowedMessages(
                reassembledPdus, store.getSmsFilterSnapshot(expectedScope, expectedGen).config
        );
        if (pending.isEmpty()) {
            return MobileAssistantSmsHelper.SmsSyncResult.ok(false, false, 0, 0, 0, 0, store.getLastSyncedSmsId(expectedScope, expectedGen), null, null);
        }

        int totalAccepted = 0;
        int totalDuplicates = 0;
        int totalFilteredOtp = 0;
        int totalFilteredByFilter = 0;
        long[] delays = retryDelaysMs != null ? retryDelaysMs : new long[0];

        for (int attempt = 0; attempt < delays.length && !pending.isEmpty(); attempt++) {
            long delayMs = delays[attempt];
            if (delayMs > 0L) {
                try {
                    sleeper.sleep(delayMs);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
            if (!permissionChecker.isGranted()) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions revoked.", -1L);
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account or capability changed.", -1L);
            }

            pending = filterAllowedMessages(pending, store.getSmsFilterSnapshot(expectedScope, expectedGen).config);
            if (pending.isEmpty()) {
                return MobileAssistantSmsHelper.SmsSyncResult.ok(
                        false, false, totalAccepted, totalDuplicates, totalFilteredOtp, totalFilteredByFilter,
                        store.getLastSyncedSmsId(expectedScope, expectedGen), null, null
                );
            }

            MobileAssistantSmsHelper.SmsSyncResult syncRes = syncIncrementalWithContinuation(
                    store, source, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PUSH, deviceName,
                    expectedScope, expectedGen, permissionChecker, MobileAssistantSmsHelper.MAX_SYNC_CONTINUATIONS
            );
            if (syncRes.ok) {
                totalAccepted += syncRes.accepted;
                totalDuplicates += syncRes.duplicates;
                totalFilteredOtp += syncRes.filteredOtp;
                totalFilteredByFilter += syncRes.filteredByFilter;
                removeMatchedPdus(pending, syncRes.syncedMessages);
                removeMatchedPdus(pending, syncRes.filteredMessages);
                if (!pending.isEmpty()) {
                    long watermark = store.getLastSyncedSmsId(expectedScope, expectedGen);
                    if (watermark >= 0L) {
                        removePdusAlreadyBehindWatermark(source, pending, watermark);
                    }
                }
            }
        }

        if (pending.isEmpty()) {
            return MobileAssistantSmsHelper.SmsSyncResult.ok(
                    false, false, totalAccepted, totalDuplicates, totalFilteredOtp, totalFilteredByFilter,
                    store.getLastSyncedSmsId(expectedScope, expectedGen), null, null
            );
        }

        MobileAssistantSmsHelper.SmsSyncResult fallback;
        synchronized (SYNC_LOCK) {
            if (!permissionChecker.isGranted()) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions revoked.", -1L);
            }
            if (!store.isAccountMatching(expectedScope, expectedGen)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
                return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account or capability changed.", -1L);
            }
            long watermark = store.getLastSyncedSmsId(expectedScope, expectedGen);
            if (watermark >= 0L) {
                removePdusAlreadyBehindWatermark(source, pending, watermark);
            }
            if (pending.isEmpty()) {
                return MobileAssistantSmsHelper.SmsSyncResult.ok(
                        false, false, totalAccepted, totalDuplicates, totalFilteredOtp, totalFilteredByFilter,
                        watermark, null, null
                );
            }
            fallback = ingestPushMessagesLocked(
                    store, transport, deviceName, pending, expectedScope, expectedGen, permissionChecker
            );
        }
        if (!fallback.ok) {
            return fallback;
        }
        return MobileAssistantSmsHelper.SmsSyncResult.ok(
                false, false,
                totalAccepted + fallback.accepted,
                totalDuplicates + fallback.duplicates,
                totalFilteredOtp + fallback.filteredOtp,
                totalFilteredByFilter + fallback.filteredByFilter,
                fallback.lastSyncedSmsId,
                fallback.syncedMessages,
                fallback.filteredMessages
        );
    }

    private static List<MobileAssistantSmsHelper.SmsMessageRecord> filterAllowedMessages(
            @Nullable List<MobileAssistantSmsHelper.SmsMessageRecord> records,
            MobileAssistantSmsHelper.SmsFilterConfig filterConfig) {
        List<MobileAssistantSmsHelper.SmsMessageRecord> allowed = new ArrayList<>();
        if (records == null || records.isEmpty()) return allowed;
        for (MobileAssistantSmsHelper.SmsMessageRecord rec : records) {
            if (rec == null) continue;
            if (MobileAssistantSmsHelper.evaluateSmsFilter(rec.sender, rec.body, filterConfig) == MobileAssistantSmsHelper.FilterDecision.ALLOW) {
                allowed.add(rec);
            }
        }
        return allowed;
    }

    private static void removeMatchedPdus(List<MobileAssistantSmsHelper.SmsMessageRecord> pending, List<MobileAssistantSmsHelper.SmsMessageRecord> candidates) {
        if (pending.isEmpty() || candidates.isEmpty()) return;
        Iterator<MobileAssistantSmsHelper.SmsMessageRecord> it = pending.iterator();
        while (it.hasNext()) {
            MobileAssistantSmsHelper.SmsMessageRecord pdu = it.next();
            for (MobileAssistantSmsHelper.SmsMessageRecord row : candidates) {
                if (MobileAssistantSmsHelper.recordMatchesPdu(row, pdu)) {
                    it.remove();
                    break;
                }
            }
        }
    }

    private static void removePdusAlreadyBehindWatermark(
            MobileAssistantSmsHelper.SmsInboxSource source,
            List<MobileAssistantSmsHelper.SmsMessageRecord> pending,
            long watermark) {
        if (pending.isEmpty() || watermark < 0L) return;
        long minTs = Long.MAX_VALUE;
        long maxTs = Long.MIN_VALUE;
        for (MobileAssistantSmsHelper.SmsMessageRecord pdu : pending) {
            if (pdu.receivedAtMs > 0L) {
                if (pdu.receivedAtMs < minTs) minTs = pdu.receivedAtMs;
                if (pdu.receivedAtMs > maxTs) maxTs = pdu.receivedAtMs;
            }
        }
        Long sinceMs = minTs != Long.MAX_VALUE ? Math.max(0L, minTs - MobileAssistantSmsHelper.PDU_INBOX_MATCH_WINDOW_MS) : null;
        Long untilMs = maxTs != Long.MIN_VALUE ? (maxTs + MobileAssistantSmsHelper.PDU_INBOX_MATCH_WINDOW_MS) : null;
        List<MobileAssistantSmsHelper.SmsMessageRecord> recent;
        try {
            recent = source.queryInbox(null, sinceMs, untilMs, null, null, MobileAssistantSmsHelper.MAX_SCAN_WINDOW, false);
        } catch (Throwable ignored) {
            return;
        }
        if (recent == null || recent.isEmpty()) return;
        Iterator<MobileAssistantSmsHelper.SmsMessageRecord> it = pending.iterator();
        while (it.hasNext()) {
            MobileAssistantSmsHelper.SmsMessageRecord pdu = it.next();
            for (MobileAssistantSmsHelper.SmsMessageRecord row : recent) {
                if (row != null && row.id <= watermark && MobileAssistantSmsHelper.recordMatchesPdu(row, pdu)) {
                    it.remove();
                    break;
                }
            }
        }
    }

    /**
     * Uploads directly reassembled PDU messages from {@link MobileAssistantSmsReceiver}
     * without modifying the inbox {@code _id} watermark.
     */
    public static MobileAssistantSmsHelper.SmsSyncResult ingestPushMessages(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String deviceName,
            @Nullable List<MobileAssistantSmsHelper.SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen) {
        return ingestPushMessages(store, transport, deviceName, messages, expectedScope, expectedGen, () -> true);
    }

    public static MobileAssistantSmsHelper.SmsSyncResult ingestPushMessages(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String deviceName,
            @Nullable List<MobileAssistantSmsHelper.SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen,
            MobileAssistantSmsHelper.SmsPermissionChecker permissionChecker) {
        synchronized (SYNC_LOCK) {
            return ingestPushMessagesLocked(
                    store, transport, deviceName, messages, expectedScope, expectedGen, permissionChecker
            );
        }
    }

    private static MobileAssistantSmsHelper.SmsSyncResult ingestPushMessagesLocked(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String deviceName,
            @Nullable List<MobileAssistantSmsHelper.SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen,
            MobileAssistantSmsHelper.SmsPermissionChecker permissionChecker) {
        if (!permissionChecker.isGranted()) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions not granted.", -1L);
        }
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.", -1L);
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "SMS capability is turned off.",
                    store.getLastSyncedSmsId(expectedScope, expectedGen)
            );
        }
        long currentWatermark = store.getLastSyncedSmsId(expectedScope, expectedGen);
        if (messages == null || messages.isEmpty()) {
            return MobileAssistantSmsHelper.SmsSyncResult.ok(false, false, 0, 0, 0, 0, currentWatermark, null, null);
        }
        MobileAssistantStore.SmsFilterSnapshot snapshot = store.getSmsFilterSnapshot(expectedScope, expectedGen);
        List<MobileAssistantSmsHelper.SmsMessageRecord> toUpload = new ArrayList<>();
        List<MobileAssistantSmsHelper.SmsMessageRecord> filtered = new ArrayList<>();
        int filteredOtp = 0;
        int filteredByFilter = 0;
        for (MobileAssistantSmsHelper.SmsMessageRecord msg : messages) {
            if (msg == null) continue;
            MobileAssistantSmsHelper.FilterDecision decision = MobileAssistantSmsHelper.evaluateSmsFilter(msg.sender, msg.body, snapshot.config);
            if (decision == MobileAssistantSmsHelper.FilterDecision.DROP_OTP) {
                filteredOtp++;
                filtered.add(msg);
                continue;
            }
            if (decision != MobileAssistantSmsHelper.FilterDecision.ALLOW) {
                filteredByFilter++;
                filtered.add(msg);
                continue;
            }
            toUpload.add(msg);
        }
        if (toUpload.isEmpty()) {
            return MobileAssistantSmsHelper.SmsSyncResult.ok(false, false, 0, 0, filteredOtp, filteredByFilter, currentWatermark, null, filtered);
        }
        BatchPostOutcome post = postIngestBatch(
                store, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PUSH, deviceName, snapshot, toUpload,
                expectedScope, expectedGen, permissionChecker
        );
        if (!post.ok) {
            return MobileAssistantSmsHelper.SmsSyncResult.error(post.errorCode, post.errorMessage, currentWatermark);
        }
        if (!post.uploadedRecords.isEmpty()) {
            // Persist non-plaintext fingerprints for ACKed fallback uploads only so a late
            // inbox row for the same SMS is consumed once instead of duplicated on the server.
            long nowMs = System.currentTimeMillis();
            List<MobileAssistantStore.AckedPushFingerprint> additions = new ArrayList<>(post.uploadedRecords.size());
            for (MobileAssistantSmsHelper.SmsMessageRecord rec : post.uploadedRecords) {
                String fp = MobileAssistantSmsFilter.pushDedupFingerprint(rec.sender, rec.body);
                if (!fp.isEmpty()) {
                    additions.add(new MobileAssistantStore.AckedPushFingerprint(fp, rec.receivedAtMs, nowMs, rec.sourceMsgId));
                }
            }
            store.recordAckedPushFingerprints(additions, expectedScope, expectedGen, nowMs);
        }
        filtered.addAll(post.filteredRecords);
        return MobileAssistantSmsHelper.SmsSyncResult.ok(
                false, false, post.accepted, post.duplicates,
                filteredOtp + post.droppedOtp, filteredByFilter + post.droppedByFilter,
                currentWatermark, post.uploadedRecords, filtered
        );
    }

    private static int findBestAckedPushMatch(
            MobileAssistantSmsHelper.SmsMessageRecord inboxRow,
            List<MobileAssistantStore.AckedPushFingerprint> entries,
            boolean[] consumed) {
        if (entries.isEmpty()) return -1;
        String fp = MobileAssistantSmsFilter.pushDedupFingerprint(inboxRow.sender, inboxRow.body);
        if (fp.isEmpty()) return -1;
        int bestIdx = -1;
        long bestDelta = Long.MAX_VALUE;
        for (int i = 0; i < entries.size(); i++) {
            if (consumed[i]) continue;
            MobileAssistantStore.AckedPushFingerprint entry = entries.get(i);
            if (!fp.equals(entry.fingerprint)) continue;
            if (!MobileAssistantSmsFilter.timestampsWithinMatchWindow(inboxRow.receivedAtMs, entry.messageTimestampMs)) {
                continue;
            }
            long delta = (inboxRow.receivedAtMs > 0L && entry.messageTimestampMs > 0L)
                    ? Math.abs(inboxRow.receivedAtMs - entry.messageTimestampMs)
                    : 0L;
            if (delta < bestDelta) {
                bestDelta = delta;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    public static MobileAssistantSmsHelper.SmsSyncResult ingestPushMessages(
            Context context,
            MobileAssistantStore store,
            List<MobileAssistantSmsHelper.SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen) {
        return ingestPushMessages(
                store,
                new DefaultSmsIngestTransport(),
                resolveEffectiveDeviceName(store),
                messages,
                expectedScope,
                expectedGen,
                () -> MobileAssistantSmsHelper.hasSmsPermission(context)
        );
    }

    private static final class BatchPostOutcome {
        final boolean ok;
        final int accepted;
        final int duplicates;
        final int droppedOtp;
        final int droppedByFilter;
        final List<MobileAssistantSmsHelper.SmsMessageRecord> uploadedRecords;
        final List<MobileAssistantSmsHelper.SmsMessageRecord> filteredRecords;
        @Nullable final String errorCode;
        @Nullable final String errorMessage;

        BatchPostOutcome(
                boolean ok,
                int accepted,
                int duplicates,
                int droppedOtp,
                int droppedByFilter,
                List<MobileAssistantSmsHelper.SmsMessageRecord> uploadedRecords,
                List<MobileAssistantSmsHelper.SmsMessageRecord> filteredRecords,
                @Nullable String errorCode,
                @Nullable String errorMessage) {
            this.ok = ok;
            this.accepted = accepted;
            this.duplicates = duplicates;
            this.droppedOtp = droppedOtp;
            this.droppedByFilter = droppedByFilter;
            this.uploadedRecords = uploadedRecords;
            this.filteredRecords = filteredRecords;
            this.errorCode = errorCode;
            this.errorMessage = errorMessage;
        }

        static BatchPostOutcome fail(String code, @Nullable String msg) {
            return new BatchPostOutcome(
                    false, 0, 0, 0, 0, Collections.emptyList(), Collections.emptyList(), code, msg
            );
        }
    }

    private static BatchPostOutcome postIngestBatch(
            MobileAssistantStore store,
            MobileAssistantSmsHelper.SmsIngestTransport transport,
            String source,
            String deviceName,
            MobileAssistantStore.SmsFilterSnapshot snapshot,
            List<MobileAssistantSmsHelper.SmsMessageRecord> messages,
            @Nullable String expectedScope,
            long expectedGen,
            MobileAssistantSmsHelper.SmsPermissionChecker permissionChecker) {
        if (!permissionChecker.isGranted()) {
            return BatchPostOutcome.fail(MobileAssistantStore.ERROR_PERMISSION_DENIED, "SMS permissions revoked before upload.");
        }
        if (!store.isAccountMatching(expectedScope, expectedGen)
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, expectedScope, expectedGen)) {
            return BatchPostOutcome.fail(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account or capability changed before upload.");
        }
        MobileAssistantStore.AuthCredentials liveAuth = store.loadAuth();
        if (liveAuth == null || expectedScope == null || !expectedScope.equals(liveAuth.scopeKey())) {
            return BatchPostOutcome.fail(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account mismatch.");
        }

        // Re-evaluate against the latest filter version immediately before network egress.
        MobileAssistantSmsHelper.SmsFilterConfig activeFilter = snapshot.config;
        List<MobileAssistantSmsHelper.SmsMessageRecord> ready = messages;
        int droppedOtp = 0;
        int droppedByFilter = 0;
        List<MobileAssistantSmsHelper.SmsMessageRecord> newlyFiltered = Collections.emptyList();
        if (store.currentSmsFilterVersion() != snapshot.version) {
            activeFilter = store.getSmsFilterSnapshot(expectedScope, expectedGen).config;
            ready = new ArrayList<>();
            newlyFiltered = new ArrayList<>();
            for (MobileAssistantSmsHelper.SmsMessageRecord m : messages) {
                MobileAssistantSmsHelper.FilterDecision decision = MobileAssistantSmsHelper.evaluateSmsFilter(m.sender, m.body, activeFilter);
                if (decision == MobileAssistantSmsHelper.FilterDecision.DROP_OTP) {
                    droppedOtp++;
                    newlyFiltered.add(m);
                } else if (decision != MobileAssistantSmsHelper.FilterDecision.ALLOW) {
                    droppedByFilter++;
                    newlyFiltered.add(m);
                } else {
                    ready.add(m);
                }
            }
            if (ready.isEmpty()) {
                return new BatchPostOutcome(
                        true, 0, 0, droppedOtp, droppedByFilter, Collections.emptyList(), newlyFiltered, null, null
                );
            }
        }

        JSONObject body = new JSONObject();
        JSONArray arr = new JSONArray();
        for (MobileAssistantSmsHelper.SmsMessageRecord m : ready) {
            arr.put(m.toJson());
        }
        try {
            body.put("deviceId", store.getDeviceId());
            body.put("deviceName", deviceName);
            body.put("source", source);
            body.put("blockOtp", activeFilter.blockOtp);
            body.put("messages", arr);
        } catch (JSONException e) {
            return BatchPostOutcome.fail(MobileAssistantStore.ERROR_EXECUTION_FAILED, e.getMessage());
        }

        String url = liveAuth.serverUrl + "/api/mobile-assistant/sms/ingest";
        MobileAssistantBackgroundRunner.HttpResponse resp;
        try {
            resp = transport.post(url, liveAuth.apiKey, body.toString());
        } catch (Throwable t) {
            logWarn("SMS ingest upload failed", t);
            return BatchPostOutcome.fail(MobileAssistantStore.ERROR_EXECUTION_FAILED, t.getMessage());
        }

        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return BatchPostOutcome.fail(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, "Account changed during upload.");
        }
        if (resp == null || resp.statusCode < 200 || resp.statusCode >= 300) {
            int code = resp != null ? resp.statusCode : 0;
            return BatchPostOutcome.fail(MobileAssistantStore.ERROR_EXECUTION_FAILED, "HTTP " + code);
        }

        int accepted = ready.size();
        int duplicates = 0;
        if (resp.body != null && !resp.body.trim().isEmpty()) {
            try {
                JSONObject json = new JSONObject(resp.body);
                if (json.has("accepted")) accepted = Math.max(0, json.optInt("accepted", accepted));
                if (json.has("duplicates")) duplicates = Math.max(0, json.optInt("duplicates", 0));
            } catch (JSONException ignored) {
            }
        }
        return new BatchPostOutcome(true, accepted, duplicates, droppedOtp, droppedByFilter, ready, newlyFiltered, null, null);
    }

    static String resolveEffectiveDeviceName(MobileAssistantStore store) {
        String custom = store.getCustomDeviceName();
        if (custom != null) return custom;
        return MobileAssistantPlugin.resolveDefaultDeviceName(Build.MANUFACTURER, Build.MODEL);
    }

    static void logDebug(String msg, @Nullable Throwable t) {
        try {
            Log.d(TAG, msg, t);
        } catch (Throwable ignored) {
            // Safe no-op in pure JVM unit tests where android.util.Log is unmocked.
        }
    }

    static void logWarn(String msg, @Nullable Throwable t) {
        try {
            Log.w(TAG, msg, t);
        } catch (Throwable ignored) {
            // Safe no-op in pure JVM unit tests where android.util.Log is unmocked.
        }
    }


    private static final class DefaultSmsIngestTransport implements MobileAssistantSmsHelper.SmsIngestTransport {
        @Override
        public MobileAssistantBackgroundRunner.HttpResponse get(String urlStr, String apiKey) throws Exception {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("GET");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(MobileAssistantSmsHelper.HTTP_TIMEOUT_MS);
                conn.setReadTimeout(MobileAssistantSmsHelper.HTTP_TIMEOUT_MS);
                conn.setRequestProperty("Authorization", "Bearer " + apiKey);
                int code = conn.getResponseCode();
                String body = readBounded(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
                return new MobileAssistantBackgroundRunner.HttpResponse(code, body);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        @Override
        public MobileAssistantBackgroundRunner.HttpResponse post(String urlStr, String apiKey, String jsonBody) throws Exception {
            HttpURLConnection conn = null;
            try {
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("POST");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(MobileAssistantSmsHelper.HTTP_TIMEOUT_MS);
                conn.setReadTimeout(MobileAssistantSmsHelper.HTTP_TIMEOUT_MS);
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + apiKey);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                }
                int code = conn.getResponseCode();
                String body = readBounded(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
                return new MobileAssistantBackgroundRunner.HttpResponse(code, body);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        private static String readBounded(@Nullable InputStream in) throws Exception {
            if (in == null) return "";
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                StringBuilder sb = new StringBuilder();
                char[] buf = new char[1024];
                int n;
                while ((n = reader.read(buf)) >= 0) {
                    if (sb.length() + n > MobileAssistantSmsHelper.MAX_HTTP_RESPONSE_BYTES) {
                        sb.append(buf, 0, Math.max(0, MobileAssistantSmsHelper.MAX_HTTP_RESPONSE_BYTES - sb.length()));
                        break;
                    }
                    sb.append(buf, 0, n);
                }
                return sb.toString();
            }
        }
    }
}
