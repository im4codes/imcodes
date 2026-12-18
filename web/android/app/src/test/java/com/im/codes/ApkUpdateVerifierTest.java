package com.im.codes;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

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
    public void cacheCheckDeletesSameNameWrongLengthAndInstallRejectsUnverifiedAndSymlinkFiles() throws Exception {
        File cacheDir = tmp.newFolder("apk-updates");
        byte[] payload = "valid-apk-payload-bytes".getBytes(StandardCharsets.UTF_8);
        File targetApk = new File(cacheDir, "imcodes-1.2.apk");
        try (FileOutputStream out = new FileOutputStream(targetApk)) {
            out.write("short".getBytes(StandardCharsets.UTF_8));
        }

        String expectedHash = sha256Of(payload);
        boolean hit = ApkUpdateVerifier.prepareCacheAndCheckHit(
                cacheDir,
                targetApk,
                payload.length,
                expectedHash,
                file -> ApkUpdateVerifier.VerificationResult.success()
        );
        assertFalse(hit);
        assertFalse(targetApk.exists());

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

        // Symlink inside cacheDir must be rejected
        File linkFile = new File(cacheDir, "symlink-update.apk");
        Files.createSymbolicLink(linkFile.toPath(), targetApk.toPath());
        assertTrue(ApkUpdateVerifier.isSymbolicLink(linkFile));
        ApkUpdateVerifier.VerificationResult symRes = ApkUpdateVerifier.verifyFileForInstall(
                cacheDir,
                linkFile,
                record,
                file -> ApkUpdateVerifier.VerificationResult.success()
        );
        assertFalse(symRes.ok);
        assertEquals("invalid_file_path", symRes.errorCode);
    }

    @Test
    public void openSafeHttpConnectionAllowsSameFlavorRedirectAndBlocksOppositeFlavorRedirectBeforeTransfer() throws Exception {
        AtomicInteger validTargetHits = new AtomicInteger(0);
        AtomicInteger wrongTargetHits = new AtomicInteger(0);
        AtomicInteger redirectScenario = new AtomicInteger(0);
        ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        Thread serverThread = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket client = server.accept()) {
                    BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII));
                    String requestLine = reader.readLine();
                    while (true) {
                        String headerLine = reader.readLine();
                        if (headerLine == null || headerLine.isEmpty()) break;
                    }
                    String target = "/";
                    if (requestLine != null) {
                        String[] parts = requestLine.split(" ");
                        if (parts.length >= 2) target = parts[1];
                    }
                    OutputStream out = client.getOutputStream();
                    if (target.startsWith("/api/downloads/latest/android-without-fcm")) {
                        int scenario = redirectScenario.get();
                        final String loc;
                        if (scenario == 1) {
                            loc = "/releases/master/android/imcodes-with-fcm-latest.apk";
                        } else if (scenario == 2) {
                            loc = "https://other-tenant.r2.cloudflarestorage.com/app.apk";
                        } else if (scenario == 3) {
                            loc = "http://127.0.0.1:" + (server.getLocalPort() + 1) + "/api/downloads/latest/android-without-fcm";
                        } else if (scenario == 4) {
                            loc = "/evil/imcodes-without-fcm-latest.apk";
                        } else {
                            loc = "/releases/master/android/imcodes-without-fcm-latest.apk";
                        }
                        byte[] resp = ("HTTP/1.1 302 Found\r\nLocation: " + loc + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                                .getBytes(StandardCharsets.US_ASCII);
                        out.write(resp);
                    } else if ("/releases/master/android/imcodes-without-fcm-latest.apk".equals(target)) {
                        validTargetHits.incrementAndGet();
                        byte[] body = "ok-without-fcm".getBytes(StandardCharsets.UTF_8);
                        byte[] hdr = ("HTTP/1.1 200 OK\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n")
                                .getBytes(StandardCharsets.US_ASCII);
                        out.write(hdr);
                        out.write(body);
                    } else if ("/releases/master/android/imcodes-with-fcm-latest.apk".equals(target)) {
                        wrongTargetHits.incrementAndGet();
                        byte[] body = "wrong-with-fcm".getBytes(StandardCharsets.UTF_8);
                        byte[] hdr = ("HTTP/1.1 200 OK\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n")
                                .getBytes(StandardCharsets.US_ASCII);
                        out.write(hdr);
                        out.write(body);
                    } else {
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                    }
                    out.flush();
                } catch (Exception ignored) {
                }
            }
        });
        serverThread.setDaemon(true);
        serverThread.start();
        try {
            int port = server.getLocalPort();
            String base = "http://127.0.0.1:" + port;

            // Positive case: same-flavor fallback + redirect succeeds
            HttpURLConnection okConn = ApkUpdateVerifier.openSafeHttpConnection(
                    base + "/api/downloads/latest/android-without-fcm",
                    ApkUpdateVerifier.FLAVOR_WITHOUT_FCM,
                    base,
                    5,
                    5000,
                    5000,
                    () -> false,
                    conn -> {}
            );
            assertEquals(200, okConn.getResponseCode());
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            try (InputStream in = okConn.getInputStream()) {
                byte[] buf = new byte[128];
                int n;
                while ((n = in.read(buf)) != -1) {
                    baos.write(buf, 0, n);
                }
            }
            okConn.disconnect();
            assertEquals("ok-without-fcm", new String(baos.toByteArray(), StandardCharsets.UTF_8));
            assertEquals(1, validTargetHits.get());

            // Negative case 1: initial URL targets opposite flavor -> fails before any HTTP request
            try {
                ApkUpdateVerifier.openSafeHttpConnection(
                        base + "/api/downloads/latest/android-with-fcm",
                        ApkUpdateVerifier.FLAVOR_WITHOUT_FCM,
                        base,
                        5,
                        5000,
                        5000,
                        () -> false,
                        conn -> {}
                );
                fail("Expected FlavorMismatchException for initial opposite-flavor endpoint");
            } catch (ApkUpdateVerifier.FlavorMismatchException expected) {
                assertTrue(expected.getMessage().contains("withoutFcm"));
            }

            // Negative case 2: redirect Location points to opposite flavor APK -> fails with 0 bytes fetched
            redirectScenario.set(1);
            try {
                ApkUpdateVerifier.openSafeHttpConnection(
                        base + "/api/downloads/latest/android-without-fcm",
                        ApkUpdateVerifier.FLAVOR_WITHOUT_FCM,
                        base,
                        5,
                        5000,
                        5000,
                        () -> false,
                        conn -> {}
                );
                fail("Expected FlavorMismatchException for redirect to opposite flavor APK");
            } catch (ApkUpdateVerifier.FlavorMismatchException expected) {
                assertTrue(expected.getMessage().contains("withoutFcm"));
            }

            // Negative case 3: redirect Location to wildcard R2 tenant, wrong port, or untrusted same-origin path -> fails before connecting
            for (int scenario : new int[] { 2, 3, 4 }) {
                redirectScenario.set(scenario);
                try {
                    ApkUpdateVerifier.openSafeHttpConnection(
                            base + "/api/downloads/latest/android-without-fcm",
                            ApkUpdateVerifier.FLAVOR_WITHOUT_FCM,
                            base,
                            5,
                            5000,
                            5000,
                            () -> false,
                            conn -> {}
                    );
                    fail("Expected untrusted redirect rejection for scenario " + scenario);
                } catch (IOException expected) {
                    assertTrue(expected.getMessage().contains("Untrusted"));
                }
            }
            assertEquals(0, wrongTargetHits.get());
        } finally {
            server.close();
        }
    }

    @Test
    public void verifyVersionCodeAdvanceSigningDigestsAndTrustedDownloadHostEnforceSecurityBoundaries() {
        assertTrue(ApkUpdateVerifier.verifyVersionCodeAdvance(2L, 3L).ok);
        ApkUpdateVerifier.VerificationResult sameVer = ApkUpdateVerifier.verifyVersionCodeAdvance(3L, 3L);
        assertFalse(sameVer.ok);
        assertEquals("version_downgrade", sameVer.errorCode);
        ApkUpdateVerifier.VerificationResult downgrade = ApkUpdateVerifier.verifyVersionCodeAdvance(5L, 4L);
        assertFalse(downgrade.ok);
        assertEquals("version_downgrade", downgrade.errorCode);

        java.util.Set<String> installedSigs = new java.util.HashSet<>(Arrays.asList("aabbcc", "112233"));
        assertTrue(ApkUpdateVerifier.verifySigningCertDigests(installedSigs, Collections.singleton("aabbcc")).ok);
        ApkUpdateVerifier.VerificationResult mismatch = ApkUpdateVerifier.verifySigningCertDigests(
                installedSigs,
                Collections.singleton("deadbeef")
        );
        assertFalse(mismatch.ok);
        assertEquals("signature_mismatch", mismatch.errorCode);
        ApkUpdateVerifier.VerificationResult emptySig = ApkUpdateVerifier.verifySigningCertDigests(
                installedSigs,
                Collections.emptySet()
        );
        assertFalse(emptySig.ok);
        assertEquals("signature_unavailable", emptySig.errorCode);

        assertTrue(ApkUpdateVerifier.isTrustedDownloadHost("https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk", "https://srv.imcodes.example", ApkUpdateVerifier.FLAVOR_WITH_FCM));
        assertTrue(ApkUpdateVerifier.isTrustedDownloadHost("https://srv.imcodes.example/api/downloads/latest/android-with-fcm", "https://srv.imcodes.example", ApkUpdateVerifier.FLAVOR_WITH_FCM));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("https://bucket.r2.cloudflarestorage.com/app.apk", "https://srv.imcodes.example"));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("https://other.r2.dev/master/android/imcodes-with-fcm-latest.apk", "https://srv.imcodes.example"));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("https://dl.im.codes:8443/master/android/imcodes-with-fcm-latest.apk", "https://srv.imcodes.example"));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("https://srv.imcodes.example:8443/api/downloads/latest/android-with-fcm", "https://srv.imcodes.example"));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("https://srv.imcodes.example/untrusted.apk", "https://srv.imcodes.example"));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("https://srv.imcodes.example/api/downloads/latest/android-without-fcm", "https://srv.imcodes.example", ApkUpdateVerifier.FLAVOR_WITH_FCM));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("http://dl.im.codes/master/android/imcodes-with-fcm-latest.apk", "https://srv.imcodes.example"));
        assertFalse(ApkUpdateVerifier.isTrustedDownloadHost("https://evil.example/imcodes-with-fcm-latest.apk", "https://srv.imcodes.example"));
    }

    @Test
    public void abortActiveConnectionImmediatelyInterruptsBlockedStreamRead() throws Exception {
        ServerSocket server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
        java.util.concurrent.CountDownLatch serverReady = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch releaseServer = new java.util.concurrent.CountDownLatch(1);
        Thread t = new Thread(() -> {
            try (Socket client = server.accept()) {
                OutputStream out = client.getOutputStream();
                out.write("hello".getBytes(StandardCharsets.US_ASCII));
                out.flush();
                serverReady.countDown();
                releaseServer.await();
            } catch (Exception ignored) {
            }
        });
        t.setDaemon(true);
        t.start();

        try {
            try (Socket clientSocket = new Socket("127.0.0.1", server.getLocalPort())) {
                clientSocket.setSoTimeout(30_000);
                InputStream in = new java.io.BufferedInputStream(clientSocket.getInputStream());
                byte[] buf = new byte[64];
                int firstRead = in.read(buf);
                assertTrue(firstRead > 0);
                serverReady.await();

                long startedAt = System.currentTimeMillis();
                Thread abortThread = new Thread(() -> {
                    try {
                        Thread.sleep(60);
                    } catch (InterruptedException ignored) {
                    }
                    ApkUpdateVerifier.abortActiveConnection(null, in, clientSocket);
                });
                abortThread.start();

                boolean aborted = false;
                try {
                    while (in.read(buf) != -1) {
                        // blocked until abortActiveConnection closes the underlying Socket
                    }
                } catch (IOException expected) {
                    aborted = true;
                }
                long elapsedMs = System.currentTimeMillis() - startedAt;
                assertTrue("Expected IOException when socket is aborted mid-read", aborted);
                assertTrue("Expected immediate abort (< 3000ms), took " + elapsedMs + "ms", elapsedMs < 3000);
            }
        } finally {
            releaseServer.countDown();
            server.close();
        }
    }

    private static String sha256Of(byte[] data) throws Exception {
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
        return ApkUpdateVerifier.toHex(md.digest(data));
    }
}
