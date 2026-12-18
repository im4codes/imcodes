package com.imcodes.speech;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public final class AndroidSpeechModelDownloaderTest {
    @Rule
    public final TemporaryFolder tempFolder = new TemporaryFolder();

    private static String sha256Hex(byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(data);
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(Character.forDigit((b >>> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    private static byte[] readBytes(File f) throws IOException {
        byte[] out = new byte[(int) f.length()];
        try (FileInputStream in = new FileInputStream(f)) {
            int off = 0;
            while (off < out.length) {
                int n = in.read(out, off, out.length - off);
                if (n < 0) break;
                off += n;
            }
            assertEquals(out.length, off);
        }
        return out;
    }

    private static AndroidSpeechModelManifest buildManifest(
        String r2Base,
        String hfBase,
        String hfMirrorBase,
        Map<String, byte[]> payloads
    ) throws Exception {
        List<AndroidSpeechModelManifest.ModelFile> files = new ArrayList<>();
        long total = 0L;
        for (Map.Entry<String, byte[]> entry : payloads.entrySet()) {
            String path = entry.getKey();
            byte[] bytes = entry.getValue();
            boolean bundled = "hotwords.txt".equals(path);
            files.add(new AndroidSpeechModelManifest.ModelFile(path, sha256Hex(bytes), bytes.length, bundled));
            total += bytes.length;
        }
        return new AndroidSpeechModelManifest(
            1,
            "test-rev-9012f07",
            "qwen3-asr-test-rev-9012f07",
            "goodpixelltd/qwen3-asr-0.6b-int4-sherpa-onnx",
            total,
            r2Base,
            hfBase,
            hfMirrorBase,
            files
        );
    }

    private static AndroidSpeechModelDownloader.StatusSnapshot waitForTerminal(
        AndroidSpeechModelDownloader downloader,
        long timeoutMs
    ) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            AndroidSpeechModelDownloader.StatusSnapshot snap = downloader.getStatus();
            if (!downloader.isDownloading()
                && snap.status != AndroidSpeechModelDownloader.LifecycleStatus.DOWNLOADING) {
                return snap;
            }
            Thread.sleep(20L);
        }
        return downloader.getStatus();
    }

    private static final class MockMirrorServer implements AutoCloseable {
        final ServerSocket server;
        final ExecutorService httpExecutor;
        final Thread acceptThread;
        final String baseUrl;
        final AtomicBoolean closed = new AtomicBoolean(false);
        final AtomicInteger requestCount = new AtomicInteger();
        final List<String> requestedPaths = Collections.synchronizedList(new ArrayList<>());
        final Map<String, byte[]> files = new ConcurrentHashMap<>();
        final AtomicInteger overrideStatus = new AtomicInteger(0);
        final AtomicBoolean ignoreRangeHeader = new AtomicBoolean(false);
        final AtomicReference<String> redirectTarget = new AtomicReference<>(null);
        volatile CountDownLatch pauseAfterFirstChunkLatch;
        volatile CountDownLatch firstChunkSentLatch;

        MockMirrorServer(Map<String, byte[]> payloads) throws IOException {
            this.files.putAll(payloads);
            this.server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            this.baseUrl = "http://127.0.0.1:" + server.getLocalPort();
            this.httpExecutor = Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r, "mock-mirror-worker");
                t.setDaemon(true);
                return t;
            });
            this.acceptThread = new Thread(this::acceptLoop, "mock-mirror-accept");
            this.acceptThread.setDaemon(true);
            this.acceptThread.start();
        }

        private void acceptLoop() {
            while (!closed.get() && !server.isClosed()) {
                try {
                    final Socket sock = server.accept();
                    httpExecutor.submit(() -> handleSocket(sock));
                } catch (IOException ignored) {
                    if (closed.get() || server.isClosed()) break;
                }
            }
        }

        private void handleSocket(Socket sock) {
            try (Socket s = sock) {
                BufferedReader reader = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII));
                String requestLine = reader.readLine();
                if (requestLine == null || requestLine.isEmpty()) return;
                String[] reqParts = requestLine.split(" ");
                String rawTarget = reqParts.length >= 2 ? reqParts[1] : "/";
                String range = null;
                String hdr;
                while ((hdr = reader.readLine()) != null && !hdr.isEmpty()) {
                    int colon = hdr.indexOf(':');
                    if (colon > 0 && "range".equalsIgnoreCase(hdr.substring(0, colon).trim())) {
                        range = hdr.substring(colon + 1).trim();
                    }
                }

                requestCount.incrementAndGet();
                String path = URI.create(rawTarget).getPath();
                if (path == null) path = "/";
                if (path.startsWith("/")) path = path.substring(1);
                requestedPaths.add(path);

                OutputStream out = s.getOutputStream();
                String redir = redirectTarget.get();
                if (redir != null) {
                    writeHeaders(out, 302, "Found", 0L, "Location: " + redir + "/" + path + "\r\n");
                    return;
                }

                int forced = overrideStatus.get();
                if (forced > 0) {
                    byte[] msg = ("forced-" + forced).getBytes(StandardCharsets.UTF_8);
                    writeHeaders(out, forced, "Forced", msg.length, "");
                    out.write(msg);
                    out.flush();
                    return;
                }

                byte[] data = files.get(path);
                if (data == null) {
                    writeHeaders(out, 404, "Not Found", 0L, "");
                    return;
                }

                long offset = 0L;
                boolean partial = false;
                if (!ignoreRangeHeader.get() && range != null && range.startsWith("bytes=")) {
                    String spec = range.substring("bytes=".length());
                    int dash = spec.indexOf('-');
                    if (dash > 0) {
                        offset = Long.parseLong(spec.substring(0, dash));
                        if (offset >= data.length) {
                            writeHeaders(out, 416, "Range Not Satisfiable", 0L, "");
                            return;
                        }
                        partial = offset > 0L;
                    }
                }

                int start = (int) offset;
                int len = data.length - start;
                if (partial) {
                    writeHeaders(
                        out, 206, "Partial Content", len,
                        "Content-Range: bytes " + start + "-" + (data.length - 1) + "/" + data.length + "\r\n"
                    );
                } else {
                    writeHeaders(out, 200, "OK", len, "");
                }

                if (pauseAfterFirstChunkLatch != null && len > 8) {
                    int half = len / 2;
                    out.write(data, start, half);
                    out.flush();
                    if (firstChunkSentLatch != null) {
                        firstChunkSentLatch.countDown();
                    }
                    try {
                        pauseAfterFirstChunkLatch.await(10, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    out.write(data, start + half, len - half);
                } else {
                    out.write(data, start, len);
                }
                out.flush();
            } catch (IOException ignored) {
                // Socket closed early by client cancellation or test shutdown.
            }
        }

        private static void writeHeaders(
            OutputStream out,
            int code,
            String reason,
            long contentLength,
            String extraHeaders
        ) throws IOException {
            String headerBlock = "HTTP/1.1 " + code + " " + reason + "\r\n"
                + "Content-Length: " + contentLength + "\r\n"
                + "Connection: close\r\n"
                + extraHeaders
                + "\r\n";
            out.write(headerBlock.getBytes(StandardCharsets.US_ASCII));
            out.flush();
        }

        @Override
        public void close() {
            closed.set(true);
            try {
                server.close();
            } catch (IOException ignored) {
                // best effort
            }
            httpExecutor.shutdownNow();
        }
    }

    @Test
    public void manifestValidationAndMirrorOrdering() throws Exception {
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("conv_frontend.onnx", "abc".getBytes(StandardCharsets.UTF_8));
        payloads.put("hotwords.txt", new byte[0]);
        AndroidSpeechModelManifest m = buildManifest("https://dl.im.codes/r2", "https://hf.co/repo", "https://hf-mirror.com/repo", payloads);
        assertEquals(Arrays.asList("https://hf.co/repo", "https://hf-mirror.com/repo", "https://dl.im.codes/r2"), m.orderedBaseUrls(false));
        assertEquals(Arrays.asList("https://hf-mirror.com/repo", "https://hf.co/repo", "https://dl.im.codes/r2"), m.orderedBaseUrls(true));

        String badPathJson = "{\"revision\":\"r1\",\"cacheDir\":\"c1\",\"files\":[{\"path\":\"../evil.onnx\",\"sha256\":\""
            + sha256Hex(new byte[0]) + "\",\"size\":0}]}";
        boolean threw = false;
        try {
            AndroidSpeechModelManifest.parseJson(badPathJson);
        } catch (IOException expected) {
            threw = true;
        }
        assertTrue(threw);
    }

    @Test
    public void resumesRangeAndHandlesServerIgnoringRangeWith200() throws Exception {
        byte[] weights = new byte[16 * 1024];
        for (int i = 0; i < weights.length; i++) weights[i] = (byte) (i * 31 + 7);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("decoder.int4.weights", weights);
        payloads.put("hotwords.txt", new byte[0]);

        // 1. Range 206 resume appends only remaining bytes cleanly
        File root1 = tempFolder.newFolder("range-206");
        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            File part = new File(root1, "decoder.int4.weights.part");
            try (FileOutputStream out = new FileOutputStream(part)) {
                out.write(weights, 0, 5000);
            }
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                root1,
                manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 100_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null,
                null,
                true,
                false,
                0L
            );
            AndroidSpeechModelDownloader.DownloadResult res = dl.startDownload(false);
            assertTrue(res.started);
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);
            assertTrue(dl.isModelReadyFast());
            assertArrayEquals(weights, readBytes(new File(root1, "decoder.int4.weights")));
            assertFalse(part.exists());
            dl.shutdown();
        }

        // 2. Server ignores Range and returns 200 full body -> overwrites instead of appending
        File root2 = tempFolder.newFolder("range-200");
        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            srv.ignoreRangeHeader.set(true);
            File part = new File(root2, "decoder.int4.weights.part");
            try (FileOutputStream out = new FileOutputStream(part)) {
                out.write(weights, 0, 4096);
            }
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                root2,
                manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 100_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null,
                null,
                true,
                false,
                0L
            );
            dl.startDownload(false);
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);
            assertArrayEquals(weights, readBytes(new File(root2, "decoder.int4.weights")));
            dl.shutdown();
        }
    }

    @Test
    public void discardsCorruptShaOrSizeAndFallsBackToMirror() throws Exception {
        byte[] valid = "valid-onnx-bytes-0123456789".getBytes(StandardCharsets.UTF_8);
        byte[] corruptSameLen = "badxx-onnx-bytes-0123456789".getBytes(StandardCharsets.UTF_8);
        byte[] wrongSize = "short".getBytes(StandardCharsets.UTF_8);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("conv_frontend.onnx", valid);
        payloads.put("hotwords.txt", new byte[0]);

        // HF primary & mirror serve corrupt sha256; R2 final fallback serves valid payload -> corrupt .part discarded, R2 fallback succeeds!
        File root = tempFolder.newFolder("fallback-sha");
        try (MockMirrorServer hfBad = new MockMirrorServer(Collections.singletonMap("conv_frontend.onnx", corruptSameLen));
             MockMirrorServer r2Fallback = new MockMirrorServer(payloads)) {
            AndroidSpeechModelManifest manifest = buildManifest(r2Fallback.baseUrl, hfBad.baseUrl, hfBad.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                root,
                manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null,
                null,
                true,
                false,
                0L
            );
            dl.startDownload(false);
            AndroidSpeechModelDownloader.StatusSnapshot snap = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, snap.status);
            assertArrayEquals(valid, readBytes(new File(root, "conv_frontend.onnx")));
            assertTrue(hfBad.requestCount.get() >= 1);
            assertTrue(r2Fallback.requestCount.get() >= 1);
            dl.shutdown();
        }

        // All mirrors serve wrong size -> fails, no target and no .part left behind
        File rootFail = tempFolder.newFolder("size-mismatch");
        try (MockMirrorServer bad = new MockMirrorServer(Collections.singletonMap("conv_frontend.onnx", wrongSize))) {
            AndroidSpeechModelManifest manifest = buildManifest(bad.baseUrl, bad.baseUrl, bad.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                rootFail,
                manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null,
                null,
                true,
                false,
                0L
            );
            dl.startDownload(false);
            AndroidSpeechModelDownloader.StatusSnapshot snap = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.FAILED, snap.status);
            assertFalse(new File(rootFail, "conv_frontend.onnx").exists());
            assertFalse(new File(rootFail, "conv_frontend.onnx.part").exists());
            assertFalse(dl.isModelReadyFast());
            dl.shutdown();
        }
    }

    @Test
    public void cancelNeverTreatsPartAsReadyAndAllowsResumeAndDelete() throws Exception {
        byte[] payload = new byte[4096];
        Arrays.fill(payload, (byte) 42);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("encoder.int4.weights", payload);
        payloads.put("hotwords.txt", new byte[0]);

        File root = tempFolder.newFolder("cancel-resume");
        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            srv.firstChunkSentLatch = new CountDownLatch(1);
            srv.pauseAfterFirstChunkLatch = new CountDownLatch(1);
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                root,
                manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null,
                null,
                true,
                false,
                0L
            );
            dl.startDownload(false);
            assertTrue(srv.firstChunkSentLatch.await(5, TimeUnit.SECONDS));
            AndroidSpeechModelDownloader.CancelResult cancelled = dl.cancelDownload();
            srv.pauseAfterFirstChunkLatch.countDown();
            assertTrue(cancelled.cancelled);
            assertFalse(dl.isModelReadyFast());
            assertFalse(new File(root, "encoder.int4.weights").exists());
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.IDLE, dl.getStatus().status);

            // Resume completes cleanly
            srv.pauseAfterFirstChunkLatch = null;
            dl.startDownload(false);
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);
            assertTrue(dl.isModelReadyFast());

            // Delete removes targets and markers
            AndroidSpeechModelDownloader.DeleteResult deleted = dl.deleteDownloadedModels();
            assertTrue(deleted.deleted);
            assertFalse(dl.isModelReadyFast());
            assertFalse(new File(root, "encoder.int4.weights").exists());
            assertFalse(new File(root, manifest.verifiedMarkerFilename()).exists());
            assertFalse(new File(root, SpeechModelExtractor.CACHE_COMPLETE_MARKER).exists());
            dl.shutdown();
        }
    }

    @Test
    public void lowStorageCellularGatingAndSingleFlightWork() throws Exception {
        byte[] payload = new byte[2048];
        Arrays.fill(payload, (byte) 19);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("conv_frontend.onnx", payload);
        payloads.put("hotwords.txt", new byte[0]);

        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);

            // Low disk space fails with zero HTTP requests
            File lowDir = tempFolder.newFolder("low-disk");
            AndroidSpeechModelDownloader lowDl = new AndroidSpeechModelDownloader(
                lowDir, manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 100L,
                p -> new ByteArrayInputStream(new byte[0]),
                null, null, true, false, 1024L
            );
            AndroidSpeechModelDownloader.DownloadResult lowRes = lowDl.startDownload(false);
            assertFalse(lowRes.started);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.FAILED, lowRes.status.status);
            assertTrue(lowRes.status.error.contains("storage"));
            assertEquals(0, srv.requestCount.get());
            lowDl.shutdown();

            // Cellular gating blocks unless allowCellular=true
            File cellDir = tempFolder.newFolder("cellular");
            AndroidSpeechModelDownloader cellDl = new AndroidSpeechModelDownloader(
                cellDir, manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.CELLULAR,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null, null, true, false, 0L
            );
            AndroidSpeechModelDownloader.DownloadResult gated = cellDl.startDownload(false);
            assertFalse(gated.started);
            assertTrue(gated.requiresCellularConfirmation);
            assertEquals(0, srv.requestCount.get());

            // Concurrent allowCellular=true calls coalesce single-flight
            ExecutorService pool = Executors.newFixedThreadPool(2);
            Future<AndroidSpeechModelDownloader.DownloadResult> f1 = pool.submit(() -> cellDl.startDownload(true));
            Future<AndroidSpeechModelDownloader.DownloadResult> f2 = pool.submit(() -> cellDl.startDownload(true));
            assertTrue(f1.get(5, TimeUnit.SECONDS).started);
            assertTrue(f2.get(5, TimeUnit.SECONDS).started);
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(cellDl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);
            assertEquals(1, srv.requestCount.get());
            pool.shutdownNow();
            cellDl.shutdown();
        }
    }

    @Test
    public void upgradeFromLegacyCacheZeroNetworkAndPartialRepair() throws Exception {
        byte[] f1 = "file-one-bytes".getBytes(StandardCharsets.UTF_8);
        byte[] f2 = "file-two-bytes-different".getBytes(StandardCharsets.UTF_8);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("conv_frontend.onnx", f1);
        payloads.put("tokenizer/vocab.json", f2);
        payloads.put("hotwords.txt", new byte[0]);

        // 1. Existing legacy .cache-complete without .verified-* marker -> zero HTTP calls!
        File legacyDir = tempFolder.newFolder("legacy-upgrade");
        new File(legacyDir, "tokenizer").mkdirs();
        try (FileOutputStream o1 = new FileOutputStream(new File(legacyDir, "conv_frontend.onnx"));
             FileOutputStream o2 = new FileOutputStream(new File(legacyDir, "tokenizer/vocab.json"));
             FileOutputStream o3 = new FileOutputStream(new File(legacyDir, "hotwords.txt"));
             FileOutputStream om = new FileOutputStream(new File(legacyDir, SpeechModelExtractor.CACHE_COMPLETE_MARKER))) {
            o1.write(f1);
            o2.write(f2);
            om.write("done".getBytes(StandardCharsets.UTF_8));
        }

        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                legacyDir, manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null, null, true, false, 0L
            );
            AndroidSpeechModelDownloader.StatusSnapshot status = dl.getStatus();
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, status.status);
            assertTrue(dl.isModelReadyFast());
            AndroidSpeechModelDownloader.DownloadResult res = dl.startDownload(false);
            assertFalse(res.started);
            assertEquals(0, srv.requestCount.get());
            dl.shutdown();
        }

        // 2. Partial corrupt cache: conv_frontend valid, vocab corrupt (same length!) -> ONLY vocab downloaded!
        File partialDir = tempFolder.newFolder("partial-repair");
        new File(partialDir, "tokenizer").mkdirs();
        byte[] corruptSameLen = new byte[f2.length];
        Arrays.fill(corruptSameLen, (byte) 'X');
        try (FileOutputStream o1 = new FileOutputStream(new File(partialDir, "conv_frontend.onnx"));
             FileOutputStream o2 = new FileOutputStream(new File(partialDir, "tokenizer/vocab.json"));
             FileOutputStream o3 = new FileOutputStream(new File(partialDir, "hotwords.txt"))) {
            o1.write(f1);
            o2.write(corruptSameLen);
        }

        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                partialDir, manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null, null, true, false, 0L
            );
            dl.startDownload(false);
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);
            assertEquals(Collections.singletonList("tokenizer/vocab.json"), srv.requestedPaths);
            assertArrayEquals(f2, readBytes(new File(partialDir, "tokenizer/vocab.json")));
            dl.shutdown();
        }
    }

    @Test
    public void enforcesHttpsOnlyInProductionAndBlocksHttpRedirects() throws Exception {
        byte[] f1 = "abc".getBytes(StandardCharsets.UTF_8);
        Map<String, byte[]> payloads = Collections.singletonMap("conv_frontend.onnx", f1);

        // Cleartext URL rejected when allowLoopbackHttpForTesting == false
        File dir1 = tempFolder.newFolder("https-only");
        AndroidSpeechModelManifest httpManifest = buildManifest(
            "http://127.0.0.1:9999",
            "http://example.com",
            "http://example.org",
            payloads
        );
        AndroidSpeechModelDownloader dl1 = new AndroidSpeechModelDownloader(
            dir1, httpManifest,
            () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
            d -> 10_000_000L,
            p -> new ByteArrayInputStream(new byte[0]),
            null, null, false, false, 0L
        );
        dl1.startDownload(false);
        AndroidSpeechModelDownloader.StatusSnapshot s1 = waitForTerminal(dl1, 10_000L);
        assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.FAILED, s1.status);
        assertTrue(s1.error != null && s1.error.contains("HTTPS"));
        dl1.shutdown();

        // Non-loopback HTTP redirect rejected even when allowLoopbackHttpForTesting == true
        File dir2 = tempFolder.newFolder("redirect-http");
        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            srv.redirectTarget.set("http://insecure.example.invalid/model");
            AndroidSpeechModelManifest m2 = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl2 = new AndroidSpeechModelDownloader(
                dir2, m2,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null, null, true, false, 0L
            );
            dl2.startDownload(false);
            AndroidSpeechModelDownloader.StatusSnapshot s2 = waitForTerminal(dl2, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.FAILED, s2.status);
            assertTrue(s2.error != null && s2.error.contains("HTTPS"));
            dl2.shutdown();
        }
    }

    @Test
    public void sameLengthTamperInvalidatesVerifiedCacheAndRepairsOnlyTamperedFile() throws Exception {
        byte[] f1 = "conv-frontend-intact".getBytes(StandardCharsets.UTF_8);
        byte[] f2 = "{\"hello\":1,\"world\":2}".getBytes(StandardCharsets.UTF_8);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("conv_frontend.onnx", f1);
        payloads.put("tokenizer/vocab.json", f2);
        payloads.put("hotwords.txt", new byte[0]);

        File root = tempFolder.newFolder("same-len-tamper");
        new File(root, "tokenizer").mkdirs();
        try (FileOutputStream o1 = new FileOutputStream(new File(root, "conv_frontend.onnx"));
             FileOutputStream o2 = new FileOutputStream(new File(root, "tokenizer/vocab.json"));
             FileOutputStream o3 = new FileOutputStream(new File(root, "hotwords.txt"))) {
            o1.write(f1);
            o2.write(f2);
        }

        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                root, manifest,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null, null, true, false, 0L
            );
            assertTrue(dl.ensureExistingCacheVerified());
            assertTrue(dl.isModelReadyFast());
            assertEquals(0, srv.requestCount.get());

            // Flip 1 byte in vocab.json keeping exact same byte length; fast readiness must immediately fail.
            byte[] flipped = Arrays.copyOf(f2, f2.length);
            flipped[2] = (byte) (flipped[2] ^ 0x01);
            File vocabFile = new File(root, "tokenizer/vocab.json");
            long oldMod = vocabFile.lastModified();
            try (FileOutputStream o2 = new FileOutputStream(vocabFile, false)) {
                o2.write(flipped);
            }
            if (vocabFile.lastModified() == oldMod) {
                vocabFile.setLastModified(oldMod + 2000L);
            }
            assertFalse(dl.isModelReadyFast());
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.IDLE, dl.getStatus().status);
            assertFalse(new File(root, manifest.verifiedMarkerFilename()).exists());

            // Re-download repairs ONLY vocab.json and leaves intact conv_frontend.onnx untouched.
            dl.startDownload(false);
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);
            assertEquals(Collections.singletonList("tokenizer/vocab.json"), srv.requestedPaths);
            assertArrayEquals(f2, readBytes(vocabFile));
            dl.shutdown();
        }
    }

    @Test
    public void midTransferSwitchToCellularOrUnknownPausesAndResumesOnlyWithPermission() throws Exception {
        byte[] payload = new byte[16 * 1024];
        for (int i = 0; i < payload.length; i++) payload[i] = (byte) (i * 17 + 3);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("decoder.int4.weights", payload);
        payloads.put("hotwords.txt", new byte[0]);

        File root = tempFolder.newFolder("mid-transfer-metered");
        AtomicReference<AndroidSpeechModelDownloader.NetworkType> netState =
            new AtomicReference<>(AndroidSpeechModelDownloader.NetworkType.WIFI);

        try (MockMirrorServer srv = new MockMirrorServer(payloads)) {
            srv.firstChunkSentLatch = new CountDownLatch(1);
            srv.pauseAfterFirstChunkLatch = new CountDownLatch(1);
            AndroidSpeechModelManifest manifest = buildManifest(srv.baseUrl, srv.baseUrl, srv.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                root, manifest,
                netState::get,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                null, null, true, false, 0L
            );

            // UNKNOWN network must be rejected when allowCellular=false
            netState.set(AndroidSpeechModelDownloader.NetworkType.UNKNOWN);
            AndroidSpeechModelDownloader.DownloadResult unknownGated = dl.startDownload(false);
            assertFalse(unknownGated.started);
            assertTrue(unknownGated.requiresCellularConfirmation);
            assertEquals(0, srv.requestCount.get());

            // Start on Wi-Fi, switch to CELLULAR mid-transfer -> pauses safely leaving .part
            CountDownLatch firstChunkWritten = new CountDownLatch(1);
            dl.addStatusListener(snap -> {
                if (snap.downloadedBytes > 0L) {
                    firstChunkWritten.countDown();
                }
            });
            netState.set(AndroidSpeechModelDownloader.NetworkType.WIFI);
            assertTrue(dl.startDownload(false).started);
            assertTrue(srv.firstChunkSentLatch.await(5, TimeUnit.SECONDS));
            assertTrue(firstChunkWritten.await(5, TimeUnit.SECONDS));
            netState.set(AndroidSpeechModelDownloader.NetworkType.CELLULAR);
            srv.pauseAfterFirstChunkLatch.countDown();
            AndroidSpeechModelDownloader.StatusSnapshot paused = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.IDLE, paused.status);
            assertTrue(paused.requiresCellularConfirmation);
            assertFalse(dl.isModelReadyFast());
            File part = new File(root, "decoder.int4.weights.part");
            assertTrue(part.isFile() && part.length() > 0 && part.length() < payload.length);

            // Without cellular confirmation, retry stays blocked
            AndroidSpeechModelDownloader.DownloadResult blocked = dl.startDownload(false);
            assertFalse(blocked.started);
            assertTrue(blocked.requiresCellularConfirmation);

            // With explicit allowCellular=true, resumes from .part and completes
            srv.pauseAfterFirstChunkLatch = null;
            AndroidSpeechModelDownloader.DownloadResult resumed = dl.startDownload(true);
            assertTrue(resumed.started);
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(dl, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);
            assertArrayEquals(payload, readBytes(new File(root, "decoder.int4.weights")));
            dl.shutdown();
        }
    }

    @Test
    public void staleWorkerExitAfterCancelAndRetryDoesNotStopNewGenerationKeepAlive() throws Exception {
        byte[] payload = new byte[4096];
        Arrays.fill(payload, (byte) 73);
        Map<String, byte[]> payloads = new java.util.LinkedHashMap<>();
        payloads.put("conv_frontend.onnx", payload);
        payloads.put("hotwords.txt", new byte[0]);

        File root = tempFolder.newFolder("keepalive-gen-isolation");
        List<String> keepAliveEvents = Collections.synchronizedList(new ArrayList<>());
        AtomicLong activeKeepAliveGen = new AtomicLong(0L);
        AndroidSpeechModelDownloader.ForegroundKeepAlive keepAlive = new AndroidSpeechModelDownloader.ForegroundKeepAlive() {
            @Override
            public void start(long gen, int pct) {
                keepAliveEvents.add("start:" + gen);
                activeKeepAliveGen.set(gen);
            }

            @Override
            public void stop(long gen) {
                keepAliveEvents.add("stop:" + gen);
                activeKeepAliveGen.compareAndSet(gen, 0L);
            }
        };

        try (MockMirrorServer srv1 = new MockMirrorServer(payloads);
             MockMirrorServer srv2 = new MockMirrorServer(payloads)) {
            srv1.firstChunkSentLatch = new CountDownLatch(1);
            srv1.pauseAfterFirstChunkLatch = new CountDownLatch(1);
            AndroidSpeechModelManifest m1 = buildManifest(srv1.baseUrl, srv1.baseUrl, srv1.baseUrl, payloads);
            AndroidSpeechModelDownloader dl = new AndroidSpeechModelDownloader(
                root, m1,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                keepAlive,
                Collections.singletonList(srv2.baseUrl),
                true, false, 0L
            );

            // Wait: use srv1 for gen 1 first via non-override manifest, pause srv1 mid-stream
            AndroidSpeechModelDownloader dl1 = new AndroidSpeechModelDownloader(
                root, m1,
                () -> AndroidSpeechModelDownloader.NetworkType.WIFI,
                d -> 10_000_000L,
                p -> new ByteArrayInputStream(new byte[0]),
                keepAlive,
                null,
                true, false, 0L
            );
            dl.shutdown();

            srv2.firstChunkSentLatch = new CountDownLatch(1);
            srv2.pauseAfterFirstChunkLatch = new CountDownLatch(1);
            // Alternate server requests cleanly: first request blocks on srv1, second runs on srv1 after release!
            assertTrue(dl1.startDownload(false).started);
            assertTrue(srv1.firstChunkSentLatch.await(5, TimeUnit.SECONDS));

            // Cancel gen 1 while srv1 worker thread is still blocked in chunk read, then immediately retry gen 2!
            assertTrue(dl1.cancelDownload().cancelled);
            srv1.firstChunkSentLatch = null;
            CountDownLatch gen1Hold = srv1.pauseAfterFirstChunkLatch;
            srv1.pauseAfterFirstChunkLatch = null;
            // Hold gen 2 slightly too so both workers overlap in flight before gen 1 releases
            assertTrue(dl1.startDownload(false).started);
            long gen2Active = activeKeepAliveGen.get();
            assertTrue(gen2Active >= 2L);

            // Release blocked gen 1 HTTP thread now that gen 2 is active
            gen1Hold.countDown();
            AndroidSpeechModelDownloader.StatusSnapshot done = waitForTerminal(dl1, 10_000L);
            assertEquals(AndroidSpeechModelDownloader.LifecycleStatus.READY, done.status);

            // Verify gen 1 never stopped gen 2 (only one stop after gen 2 completed, matching gen 2!)
            int gen2StartIdx = keepAliveEvents.indexOf("start:" + gen2Active);
            assertTrue(gen2StartIdx >= 0);
            for (int i = gen2StartIdx + 1; i < keepAliveEvents.size(); i++) {
                String ev = keepAliveEvents.get(i);
                assertFalse("stale gen 1 keepalive event after gen 2 start: " + keepAliveEvents, ev.endsWith(":1"));
            }
            dl1.shutdown();
        }
    }
}
