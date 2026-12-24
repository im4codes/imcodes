package com.im.codes;

import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.OkHttpClient;
import okio.ByteString;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

public class LocalTcpTunnelTest {

    @Test
    public void packAndParseFrameMatchesSharedBinaryWireFormat() {
        ByteString open = LocalTcpTunnelSession.packFrame(1L, LocalTcpTunnelSession.OP_OPEN);
        assertArrayEquals(new byte[] { 0x01, 0x00, 0x00, 0x00, 0x01 }, open.toByteArray());
        LocalTcpTunnelSession.ParsedFrame parsedOpen = LocalTcpTunnelSession.parseFrame(open.toByteArray());
        assertNotNull(parsedOpen);
        assertEquals(LocalTcpTunnelSession.OP_OPEN, parsedOpen.op);
        assertEquals(1L, parsedOpen.connId);
        assertEquals(0, parsedOpen.payload.length);

        long largeUnsignedId = 0x8000_0005L;
        byte[] payload = new byte[] { 10, 20, 30, 40 };
        ByteString data = LocalTcpTunnelSession.packFrame(largeUnsignedId, LocalTcpTunnelSession.OP_DATA, payload, 0, payload.length);
        LocalTcpTunnelSession.ParsedFrame parsedData = LocalTcpTunnelSession.parseFrame(data.toByteArray());
        assertNotNull(parsedData);
        assertEquals(LocalTcpTunnelSession.OP_DATA, parsedData.op);
        assertEquals(largeUnsignedId, parsedData.connId);
        assertArrayEquals(payload, parsedData.payload);

        ByteString closeFin = LocalTcpTunnelSession.packFrame(42L, LocalTcpTunnelSession.OP_CLOSE);
        LocalTcpTunnelSession.ParsedFrame parsedCloseFin = LocalTcpTunnelSession.parseFrame(closeFin.toByteArray());
        assertNotNull(parsedCloseFin);
        assertEquals(LocalTcpTunnelSession.OP_CLOSE, parsedCloseFin.op);
        assertEquals(0, parsedCloseFin.payload.length);

        ByteString closeAbort = LocalTcpTunnelSession.packCloseAbortFrame(42L);
        LocalTcpTunnelSession.ParsedFrame parsedCloseAbort = LocalTcpTunnelSession.parseFrame(closeAbort.toByteArray());
        assertNotNull(parsedCloseAbort);
        assertEquals(1, parsedCloseAbort.payload.length);
        assertEquals(LocalTcpTunnelSession.CLOSE_ABORT, parsedCloseAbort.payload[0] & 0xFF);

        ByteString closeDrained = LocalTcpTunnelSession.packFrame(42L, LocalTcpTunnelSession.OP_CLOSE, new byte[] { LocalTcpTunnelSession.CLOSE_DRAINED }, 0, 1);
        LocalTcpTunnelSession.ParsedFrame parsedCloseDrained = LocalTcpTunnelSession.parseFrame(closeDrained.toByteArray());
        assertNotNull(parsedCloseDrained);
        assertEquals(LocalTcpTunnelSession.CLOSE_DRAINED, parsedCloseDrained.payload[0] & 0xFF);

        ByteString ping = LocalTcpTunnelSession.packFrame(0L, LocalTcpTunnelSession.OP_PING);
        LocalTcpTunnelSession.ParsedFrame parsedPing = LocalTcpTunnelSession.parseFrame(ping.toByteArray());
        assertNotNull(parsedPing);
        assertEquals(LocalTcpTunnelSession.OP_PING, parsedPing.op);
        assertEquals(0L, parsedPing.connId);

        ByteString pong = LocalTcpTunnelSession.packFrame(0L, LocalTcpTunnelSession.OP_PONG);
        LocalTcpTunnelSession.ParsedFrame parsedPong = LocalTcpTunnelSession.parseFrame(pong.toByteArray());
        assertNotNull(parsedPong);
        assertEquals(LocalTcpTunnelSession.OP_PONG, parsedPong.op);
        assertEquals(0L, parsedPong.connId);

        // Malformed frames must return null
        assertNull(LocalTcpTunnelSession.parseFrame(null));
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[4]));
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[] { 0x00, 0, 0, 0, 1 }));
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[] { 0x07, 0, 0, 0, 1 }));
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[] { 0x01, 0, 0, 0, 0 })); // OPEN with connId=0
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[] { 0x05, 0, 0, 0, 1 })); // PING with connId!=0
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[] { 0x03, 0, 0, 0, 1 })); // empty DATA
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[] { 0x02, 0, 0, 0, 1, 99 })); // non-empty OPENED
        assertNull(LocalTcpTunnelSession.parseFrame(new byte[] { 0x04, 0, 0, 0, 1, 0x03 })); // invalid CLOSE marker
        byte[] oversized = new byte[LocalTcpTunnelSession.MAX_CLIENT_FRAME_BYTES + 1];
        oversized[0] = LocalTcpTunnelSession.OP_DATA;
        oversized[4] = 1;
        assertNull(LocalTcpTunnelSession.parseFrame(oversized));
    }

    @Test
    public void validateWsUrlAllowsOnlyWsAndWssWithoutUserInfo() {
        assertNotNull(LocalTcpTunnelSession.validateWsUrl("ws://127.0.0.1:8080/api/server/s1/tcp-tunnel?ticket=abc"));
        assertNotNull(LocalTcpTunnelSession.validateWsUrl("wss://im.codes/api/server/s1/tcp-tunnel?ticket=xyz"));
        assertNotNull(LocalTcpTunnelSession.validateWsUrl("  WSS://example.com:443/path  "));

        assertNull(LocalTcpTunnelSession.validateWsUrl(null));
        assertNull(LocalTcpTunnelSession.validateWsUrl(""));
        assertNull(LocalTcpTunnelSession.validateWsUrl("   "));
        assertNull(LocalTcpTunnelSession.validateWsUrl("http://127.0.0.1:8080/tcp"));
        assertNull(LocalTcpTunnelSession.validateWsUrl("https://im.codes/tcp"));
        assertNull(LocalTcpTunnelSession.validateWsUrl("ftp://im.codes/tcp"));
        assertNull(LocalTcpTunnelSession.validateWsUrl("ws:///no-host"));
        assertNull(LocalTcpTunnelSession.validateWsUrl("ws://user:pass@127.0.0.1:8080/tcp"));
        assertNull(LocalTcpTunnelSession.validateWsUrl("ws://127.0.0.1:0/tcp"));
    }

    @Test
    public void sanitizeAndBindPreferredPortsFallBackCleanlyToNextCandidateAndEphemeral() throws Exception {
        assertArrayEquals(new int[0], LocalTcpTunnelSession.sanitizePreferredPorts(null));
        assertArrayEquals(
                new int[] { 18101, 18102, 18103, 18104, 18105, 18106, 18107, 18108, 18109, 18110, 18111, 18112, 18113, 18114, 18115, 18116 },
                LocalTcpTunnelSession.sanitizePreferredPorts(new int[] {
                        0, -1, 80, 1023, 65536,
                        18101, 18102, 18101, 18103, 18104, 18105, 18106, 18107, 18108,
                        18109, 18110, 18111, 18112, 18113, 18114, 18115, 18116, 18117, 18118
                })
        );

        OkHttpClient client = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
        int free1 = pickFreeLoopbackPort();
        int free2 = pickFreeLoopbackPort();
        while (free2 == free1) {
            free2 = pickFreeLoopbackPort();
        }

        try (EmbeddedWsTunnelServer ws1 = new EmbeddedWsTunnelServer();
             EmbeddedWsTunnelServer ws2 = new EmbeddedWsTunnelServer();
             EmbeddedWsTunnelServer ws3 = new EmbeddedWsTunnelServer()) {
            ws1.start();
            ws2.start();
            ws3.start();
            LocalTcpTunnelSession s1 = new LocalTcpTunnelSession(
                    "tun-pref-1",
                    ws1.getWsUrl(),
                    client,
                    (id, reason) -> {},
                    new int[] { 0, 80, free1, free2 }
            );
            LocalTcpTunnelSession s2 = new LocalTcpTunnelSession(
                    "tun-pref-2",
                    ws2.getWsUrl(),
                    client,
                    (id, reason) -> {},
                    new int[] { free1, free2 }
            );
            LocalTcpTunnelSession s3 = new LocalTcpTunnelSession(
                    "tun-pref-3",
                    ws3.getWsUrl(),
                    client,
                    (id, reason) -> {},
                    new int[] { free1, free2 }
            );
            try {
                int p1 = s1.open(5000);
                assertEquals(free1, p1);
                int p2 = s2.open(5000);
                assertEquals(free2, p2);
                int p3 = s3.open(5000);
                assertTrue(p3 > 0);
                assertTrue(p3 != free1 && p3 != free2);
            } finally {
                s1.close("test_done", false);
                s2.close("test_done", false);
                s3.close("test_done", false);
            }
        }
    }

    private static int pickFreeLoopbackPort() throws IOException {
        try (ServerSocket ss = new ServerSocket()) {
            ss.bind(new InetSocketAddress(InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 }), 0), 1);
            return ss.getLocalPort();
        }
    }

    @Test
    public void loopbackTunnelMultiplexesStreamsHandlesLargePayloadsPingPongAndCleanClose() throws Exception {
        OkHttpClient client = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
        AtomicInteger closedNotifications = new AtomicInteger(0);
        try (EmbeddedWsTunnelServer wsServer = new EmbeddedWsTunnelServer()) {
            wsServer.start();
            LocalTcpTunnelSession session = new LocalTcpTunnelSession(
                    "tun-1",
                    wsServer.getWsUrl(),
                    client,
                    (id, reason) -> closedNotifications.incrementAndGet()
            );

            int localPort = session.open(5000);
            assertTrue(localPort > 0);
            assertEquals("http://127.0.0.1:" + localPort, session.getLocalUrl());

            wsServer.awaitClientConnected(5, TimeUnit.SECONDS);

            // 1. Server sends OP_PING -> client replies OP_PONG
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(0L, LocalTcpTunnelSession.OP_PING).toByteArray());
            LocalTcpTunnelSession.ParsedFrame pongFrame = wsServer.awaitFrame(LocalTcpTunnelSession.OP_PONG, 5, TimeUnit.SECONDS);
            assertNotNull(pongFrame);
            assertEquals(0L, pongFrame.connId);

            // 2. Open two concurrent loopback TCP streams; client must hold writes until OP_OPENED arrives
            Socket s1 = new Socket();
            s1.connect(new InetSocketAddress(InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 }), localPort), 3000);
            OutputStream out1 = s1.getOutputStream();
            out1.write("GET /before-opened HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".getBytes(StandardCharsets.UTF_8));
            out1.flush();

            LocalTcpTunnelSession.ParsedFrame open1 = wsServer.awaitFrame(LocalTcpTunnelSession.OP_OPEN, 5, TimeUnit.SECONDS);
            assertNotNull(open1);
            long connId1 = open1.connId;
            // Ensure NO OP_DATA arrives before OP_OPENED
            assertNull(wsServer.pollDataFrame(connId1, 150, TimeUnit.MILLISECONDS));

            // Now server sends OP_OPENED for connId1 -> held TCP bytes flush over WS!
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId1, LocalTcpTunnelSession.OP_OPENED).toByteArray());
            LocalTcpTunnelSession.ParsedFrame data1 = wsServer.awaitDataForConn(connId1, 5, TimeUnit.SECONDS);
            assertNotNull(data1);
            assertEquals("GET /before-opened HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", new String(data1.payload, StandardCharsets.UTF_8));

            // Concurrent second stream with > 64 KiB upload + > 64 KiB download
            Socket s2 = new Socket();
            s2.connect(new InetSocketAddress(InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 }), localPort), 3000);
            LocalTcpTunnelSession.ParsedFrame open2 = wsServer.awaitFrame(LocalTcpTunnelSession.OP_OPEN, 5, TimeUnit.SECONDS);
            assertNotNull(open2);
            long connId2 = open2.connId;
            assertTrue(connId2 != connId1);
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId2, LocalTcpTunnelSession.OP_OPENED).toByteArray());

            byte[] largeUpload = new byte[150 * 1024];
            for (int i = 0; i < largeUpload.length; i++) {
                largeUpload[i] = (byte) ((i * 31) & 0xFF);
            }
            OutputStream out2 = s2.getOutputStream();
            out2.write(largeUpload);
            out2.flush();
            s2.shutdownOutput();

            ByteArrayOutputStream serverReceived2 = new ByteArrayOutputStream();
            boolean sawClose2 = false;
            long deadline = System.currentTimeMillis() + 5000;
            while (System.currentTimeMillis() < deadline && !sawClose2) {
                LocalTcpTunnelSession.ParsedFrame f = wsServer.pollFrameForConn(connId2, 200, TimeUnit.MILLISECONDS);
                if (f == null) continue;
                if (f.op == LocalTcpTunnelSession.OP_DATA) {
                    assertTrue(f.payload.length <= LocalTcpTunnelSession.MAX_CHUNK_BYTES);
                    serverReceived2.write(f.payload);
                } else if (f.op == LocalTcpTunnelSession.OP_CLOSE) {
                    sawClose2 = true;
                }
            }
            assertTrue("Expected orderly FIN OP_CLOSE on connId2", sawClose2);
            assertArrayEquals(largeUpload, serverReceived2.toByteArray());

            // Server streams > 64 KiB back across multiple frames + orderly OP_CLOSE -> client reads exact bytes + EOF
            byte[] largeDownload = new byte[140 * 1024];
            for (int i = 0; i < largeDownload.length; i++) {
                largeDownload[i] = (byte) ((i * 17 + 3) & 0xFF);
            }
            for (int offset = 0; offset < largeDownload.length; offset += LocalTcpTunnelSession.MAX_CHUNK_BYTES) {
                int len = Math.min(LocalTcpTunnelSession.MAX_CHUNK_BYTES, largeDownload.length - offset);
                wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId2, LocalTcpTunnelSession.OP_DATA, largeDownload, offset, len).toByteArray());
            }
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId2, LocalTcpTunnelSession.OP_CLOSE).toByteArray());

            byte[] readBack2 = readAllWithTimeout(s2.getInputStream(), 5000);
            assertArrayEquals(largeDownload, readBack2);
            s2.close();

            // 3. Server aborts connId1 with CLOSE_ABORT -> s1 closes
            wsServer.sendFrame(LocalTcpTunnelSession.packCloseAbortFrame(connId1).toByteArray());
            s1.setSoTimeout(3000);
            assertEquals(-1, s1.getInputStream().read());
            s1.close();

            // 4. Explicit close must NOT emit unexpected tunnelClosed event
            session.close("client_closed", false);
            assertTrue(session.isClosed());
            assertEquals(0, closedNotifications.get());
        } finally {
            client.dispatcher().executorService().shutdownNow();
        }
    }

    @Test
    public void enforcesMaxStreamsAndNotifiesOnceOnUnexpectedWsDrop() throws Exception {
        OkHttpClient client = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
        AtomicInteger closedCount = new AtomicInteger(0);
        AtomicReference<String> closedReason = new AtomicReference<>();
        CountDownLatch closedLatch = new CountDownLatch(1);

        try (EmbeddedWsTunnelServer wsServer = new EmbeddedWsTunnelServer()) {
            wsServer.start();
            LocalTcpTunnelSession session = new LocalTcpTunnelSession(
                    "tun-cap",
                    wsServer.getWsUrl(),
                    client,
                    (id, reason) -> {
                        closedCount.incrementAndGet();
                        closedReason.set(reason);
                        closedLatch.countDown();
                    },
                    2 // maxStreams = 2
            );

            int localPort = session.open(5000);
            wsServer.awaitClientConnected(5, TimeUnit.SECONDS);

            InetSocketAddress addr = new InetSocketAddress(InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 }), localPort);
            Socket s1 = new Socket();
            s1.connect(addr, 3000);
            assertNotNull(wsServer.awaitFrame(LocalTcpTunnelSession.OP_OPEN, 5, TimeUnit.SECONDS));

            Socket s2 = new Socket();
            s2.connect(addr, 3000);
            assertNotNull(wsServer.awaitFrame(LocalTcpTunnelSession.OP_OPEN, 5, TimeUnit.SECONDS));

            assertEquals(2, session.getActiveStreamCount());

            // 3rd connection exceeds maxStreams=2 -> closed without sending OP_OPEN
            Socket s3 = new Socket();
            s3.connect(addr, 3000);
            s3.setSoTimeout(2000);
            assertEquals(-1, s3.getInputStream().read());
            s3.close();
            assertNull(wsServer.pollFrame(LocalTcpTunnelSession.OP_OPEN, 150, TimeUnit.MILLISECONDS));

            // Simulate unexpected WS drop from server
            wsServer.dropClientSocket();
            assertTrue("Expected tunnelClosed notification on unexpected WS drop", closedLatch.await(5, TimeUnit.SECONDS));
            assertEquals(1, closedCount.get());
            assertNotNull(closedReason.get());

            s1.close();
            s2.close();
            assertTrue(session.isClosed());
            // After unexpected drop, ServerSocket stops accepting new connections (may take a moment for accept thread to release FD)
            boolean rejected = false;
            long dropDeadline = System.currentTimeMillis() + 2000;
            while (System.currentTimeMillis() < dropDeadline) {
                try (Socket after = new Socket()) {
                    after.connect(addr, 200);
                    after.setSoTimeout(200);
                    if (after.getInputStream().read() == -1) {
                        // Accepted right before NioSocketImpl released FD and immediately closed by acceptLoop
                        Thread.sleep(20);
                        continue;
                    }
                } catch (IOException expected) {
                    rejected = true;
                    break;
                }
            }
            assertTrue("ServerSocket should stop accepting after tunnel drop", rejected);
        } finally {
            client.dispatcher().executorService().shutdownNow();
        }
    }

    @Test
    public void closeConcurrentlyWithOpenCleansBoundServerSocketAndWebSocket() throws Exception {
        OkHttpClient client = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
        try (EmbeddedWsTunnelServer wsServer = new EmbeddedWsTunnelServer()) {
            wsServer.start();

            // Interleaving 1: close() runs after ServerSocket.bind() and before lifecycleLock publication
            AtomicReference<ServerSocket> capturedSs = new AtomicReference<>();
            LocalTcpTunnelSession session1 = new LocalTcpTunnelSession(
                    "tun-race-ss",
                    wsServer.getWsUrl(),
                    client,
                    (id, reason) -> {}
            );
            session1.setTestHooks(new LocalTcpTunnelSession.TestHooks() {
                @Override
                public void beforePublishServerSocket(ServerSocket ss) {
                    capturedSs.set(ss);
                    session1.close("plugin_destroyed", false);
                }
            });
            try {
                session1.open(5000);
                fail("Expected open() to fail when closed concurrently before ServerSocket publication");
            } catch (IOException expected) {
            }
            assertNotNull(capturedSs.get());
            assertTrue("Bound ServerSocket must be closed on concurrent close()", capturedSs.get().isClosed());
            assertTrue(session1.isClosed());

            // Interleaving 2: close() runs after ServerSocket & WebSocket created, before WebSocket publication
            AtomicReference<ServerSocket> capturedSs2 = new AtomicReference<>();
            LocalTcpTunnelSession session2 = new LocalTcpTunnelSession(
                    "tun-race-ws",
                    wsServer.getWsUrl(),
                    client,
                    (id, reason) -> {}
            );
            session2.setTestHooks(new LocalTcpTunnelSession.TestHooks() {
                @Override
                public void beforePublishServerSocket(ServerSocket ss) {
                    capturedSs2.set(ss);
                }

                @Override
                public void beforePublishWebSocket(okhttp3.WebSocket ws) {
                    session2.close("plugin_destroyed", false);
                }
            });
            try {
                session2.open(5000);
                fail("Expected open() to fail when closed concurrently before WebSocket publication");
            } catch (IOException expected) {
            }
            assertNotNull(capturedSs2.get());
            assertTrue("Published ServerSocket must be closed on concurrent close()", capturedSs2.get().isClosed());
            assertTrue(session2.isClosed());
        } finally {
            client.dispatcher().executorService().shutdownNow();
        }
    }

    @Test
    public void writerHandoffPreservesStrictOrderUnderConcurrentEnqueue() throws Exception {
        OkHttpClient client = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
        try (EmbeddedWsTunnelServer wsServer = new EmbeddedWsTunnelServer()) {
            wsServer.start();
            LocalTcpTunnelSession session = new LocalTcpTunnelSession(
                    "tun-writer-race",
                    wsServer.getWsUrl(),
                    client,
                    (id, reason) -> {}
            );

            CountDownLatch worker1ReachedFinally = new CountDownLatch(1);
            CountDownLatch allowWorker1FinallyToProceed = new CountDownLatch(1);
            CountDownLatch worker2StartedWrite = new CountDownLatch(1);
            CountDownLatch allowWorker2ToFinish = new CountDownLatch(1);
            AtomicInteger hookTriggers = new AtomicInteger(0);
            AtomicInteger activeWriters = new AtomicInteger(0);
            AtomicInteger maxConcurrentWriters = new AtomicInteger(0);
            session.setTestHooks(new LocalTcpTunnelSession.TestHooks() {
                @Override
                public void onWriterStart(long connId, long workerGen) {
                    int curr = activeWriters.incrementAndGet();
                    maxConcurrentWriters.accumulateAndGet(curr, Math::max);
                }

                @Override
                public void onBeforeSocketWrite(long connId, long workerGen) {
                    if (workerGen == 2L) {
                        worker2StartedWrite.countDown();
                        try {
                            allowWorker2ToFinish.await(5, TimeUnit.SECONDS);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                    }
                }

                @Override
                public void beforeWriterFinally(long connId, long workerGen) {
                    if (workerGen == 1L && hookTriggers.compareAndSet(0, 1)) {
                        worker1ReachedFinally.countDown();
                        try {
                            allowWorker1FinallyToProceed.await(5, TimeUnit.SECONDS);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                    }
                }

                @Override
                public void onWriterEnd(long connId, long workerGen) {
                    activeWriters.decrementAndGet();
                }
            });

            int localPort = session.open(5000);
            wsServer.awaitClientConnected(5, TimeUnit.SECONDS);

            Socket s1 = new Socket();
            s1.connect(new InetSocketAddress(InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 }), localPort), 3000);
            LocalTcpTunnelSession.ParsedFrame open1 = wsServer.awaitFrame(LocalTcpTunnelSession.OP_OPEN, 5, TimeUnit.SECONDS);
            long connId = open1.connId;
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId, LocalTcpTunnelSession.OP_OPENED).toByteArray());

            byte[] chunk1 = "CHUNK-ONE-".getBytes(StandardCharsets.UTF_8);
            byte[] chunk2 = "CHUNK-TWO-".getBytes(StandardCharsets.UTF_8);
            byte[] chunk3 = "CHUNK-THREE".getBytes(StandardCharsets.UTF_8);

            // Worker 1 writes chunk1, drains queue, clears writerRunning=false, then pauses in finally BEFORE gen check
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId, LocalTcpTunnelSession.OP_DATA, chunk1, 0, chunk1.length).toByteArray());
            assertTrue("Worker 1 should reach finally hook", worker1ReachedFinally.await(5, TimeUnit.SECONDS));

            // While Worker 1 is suspended in finally, enqueue chunk2 -> launches Worker 2 and holds Worker 2 in write
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId, LocalTcpTunnelSession.OP_DATA, chunk2, 0, chunk2.length).toByteArray());
            assertTrue("Worker 2 should start writing chunk2", worker2StartedWrite.await(5, TimeUnit.SECONDS));

            // Release Worker 1 finally while Worker 2 is actively writing; gen guard MUST NOT clobber Worker 2's flag
            allowWorker1FinallyToProceed.countDown();
            Thread.sleep(30);

            // Enqueue chunk3 + orderly FIN while Worker 2 is still running; no Worker 3 may launch concurrently
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId, LocalTcpTunnelSession.OP_DATA, chunk3, 0, chunk3.length).toByteArray());
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId, LocalTcpTunnelSession.OP_CLOSE).toByteArray());
            Thread.sleep(30);
            allowWorker2ToFinish.countDown();

            byte[] received = readAllWithTimeout(s1.getInputStream(), 5000);
            assertEquals("CHUNK-ONE-CHUNK-TWO-CHUNK-THREE", new String(received, StandardCharsets.UTF_8));
            assertEquals("Only one writer may execute at a time", 1, maxConcurrentWriters.get());
            s1.close();
            session.close("client_closed", false);
        } finally {
            client.dispatcher().executorService().shutdownNow();
        }
    }

    @Test
    public void dualFinWithStalledDownstreamWriteTriggersDrainTimeoutAndFreesSlot() throws Exception {
        OkHttpClient client = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
        try (EmbeddedWsTunnelServer wsServer = new EmbeddedWsTunnelServer()) {
            wsServer.start();
            CountDownLatch releaseStalledWrite = new CountDownLatch(1);
            CountDownLatch writeStalled = new CountDownLatch(1);
            LocalTcpTunnelSession session = new LocalTcpTunnelSession(
                    "tun-drain-timeout",
                    wsServer.getWsUrl(),
                    client,
                    (id, reason) -> {},
                    1,     // maxStreams = 1 so any leaked slot blocks stream 2
                    250L   // 250ms half-close drain timeout for deterministic test
            );
            session.setTestHooks(new LocalTcpTunnelSession.TestHooks() {
                @Override
                public void onBeforeSocketWrite(long connId, long workerGen) {
                    if (connId == 1L) {
                        writeStalled.countDown();
                        try {
                            releaseStalledWrite.await(5, TimeUnit.SECONDS);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                    }
                }
            });

            int localPort = session.open(5000);
            wsServer.awaitClientConnected(5, TimeUnit.SECONDS);

            InetSocketAddress addr = new InetSocketAddress(InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 }), localPort);
            Socket s1 = new Socket();
            s1.connect(addr, 3000);
            LocalTcpTunnelSession.ParsedFrame open1 = wsServer.awaitFrame(LocalTcpTunnelSession.OP_OPEN, 5, TimeUnit.SECONDS);
            long connId1 = open1.connId;
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId1, LocalTcpTunnelSession.OP_OPENED).toByteArray());

            // Client sends local FIN (localReadEnded = true) and never reads from s1
            s1.shutdownOutput();
            LocalTcpTunnelSession.ParsedFrame localClose1 = wsServer.awaitFrame(LocalTcpTunnelSession.OP_CLOSE, 5, TimeUnit.SECONDS);
            assertEquals(connId1, localClose1.connId);

            // Server sends DATA (stalls in downstream write) + remote FIN (remoteFinReceived = true)
            byte[] block = new byte[1024];
            Arrays.fill(block, (byte) 0x5A);
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId1, LocalTcpTunnelSession.OP_DATA, block, 0, block.length).toByteArray());
            assertTrue("Downstream write should stall on connId1", writeStalled.await(5, TimeUnit.SECONDS));
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId1, LocalTcpTunnelSession.OP_CLOSE).toByteArray());

            // Wait for 250ms half-close drain deadline to abort the stalled stream & release slot BEFORE write returns
            LocalTcpTunnelSession.ParsedFrame abortFrame = wsServer.awaitFrameForConn(connId1, LocalTcpTunnelSession.OP_CLOSE, 5, TimeUnit.SECONDS);
            assertNotNull(abortFrame);
            assertEquals(1, abortFrame.payload.length);
            assertEquals(LocalTcpTunnelSession.CLOSE_ABORT, abortFrame.payload[0] & 0xFF);
            releaseStalledWrite.countDown();

            long waitDeadline = System.currentTimeMillis() + 2000;
            while (session.getActiveStreamCount() > 0 && System.currentTimeMillis() < waitDeadline) {
                Thread.sleep(20);
            }
            assertEquals(0, session.getActiveStreamCount());
            s1.close();

            // Verify freed slot allows a brand-new stream s2 to open and communicate normally
            Socket s2 = new Socket();
            s2.connect(addr, 3000);
            LocalTcpTunnelSession.ParsedFrame open2 = wsServer.awaitFrame(LocalTcpTunnelSession.OP_OPEN, 5, TimeUnit.SECONDS);
            assertNotNull(open2);
            long connId2 = open2.connId;
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId2, LocalTcpTunnelSession.OP_OPENED).toByteArray());
            byte[] hello = "OK-2".getBytes(StandardCharsets.UTF_8);
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId2, LocalTcpTunnelSession.OP_DATA, hello, 0, hello.length).toByteArray());
            wsServer.sendFrame(LocalTcpTunnelSession.packFrame(connId2, LocalTcpTunnelSession.OP_CLOSE).toByteArray());
            assertEquals("OK-2", new String(readAllWithTimeout(s2.getInputStream(), 5000), StandardCharsets.UTF_8));
            s2.close();
            session.close("client_closed", false);
        } finally {
            client.dispatcher().executorService().shutdownNow();
        }
    }

    private static byte[] readAllWithTimeout(InputStream in, long timeoutMs) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            int n = in.read(buf);
            if (n == -1) {
                return out.toByteArray();
            }
            if (n > 0) {
                out.write(buf, 0, n);
            }
        }
        throw new IOException("Timed out waiting for EOF");
    }

    /** Minimal RFC 6455 binary WebSocket test server on 127.0.0.1:0. */
    private static final class EmbeddedWsTunnelServer implements AutoCloseable {
        private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
        private ServerSocket serverSocket;
        private volatile Socket clientSocket;
        private volatile OutputStream clientOut;
        private final Object writeLock = new Object();
        private final CountDownLatch clientConnected = new CountDownLatch(1);
        private final BlockingQueue<LocalTcpTunnelSession.ParsedFrame> receivedFrames = new LinkedBlockingQueue<>();
        private final List<LocalTcpTunnelSession.ParsedFrame> deferredFrames = Collections.synchronizedList(new ArrayList<>());

        void start() throws IOException {
            serverSocket = new ServerSocket(0, 16, InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 }));
            Thread t = new Thread(this::acceptAndServe, "EmbeddedWsTunnelServer");
            t.setDaemon(true);
            t.start();
        }

        String getWsUrl() {
            return "ws://127.0.0.1:" + serverSocket.getLocalPort() + "/api/server/srv1/tcp-tunnel?ticket=test-ticket";
        }

        void awaitClientConnected(long timeout, TimeUnit unit) throws InterruptedException {
            assertTrue("WebSocket client did not connect in time", clientConnected.await(timeout, unit));
        }

        void sendFrame(byte[] payload) throws IOException {
            OutputStream out = this.clientOut;
            if (out == null) throw new IOException("No WS client");
            synchronized (writeLock) {
                // Server-to-client frames are unmasked, FIN=1, opcode=2 (binary)
                out.write(0x82);
                int len = payload.length;
                if (len <= 125) {
                    out.write(len);
                } else if (len <= 65535) {
                    out.write(126);
                    out.write((len >>> 8) & 0xFF);
                    out.write(len & 0xFF);
                } else {
                    out.write(127);
                    for (int shift = 56; shift >= 0; shift -= 8) {
                        out.write((int) (((long) len >>> shift) & 0xFFL));
                    }
                }
                out.write(payload);
                out.flush();
            }
        }

        void dropClientSocket() {
            Socket s = this.clientSocket;
            if (s != null) {
                try {
                    s.close();
                } catch (IOException ignored) {
                }
            }
        }

        LocalTcpTunnelSession.ParsedFrame awaitFrame(int expectedOp, long timeout, TimeUnit unit) throws InterruptedException {
            LocalTcpTunnelSession.ParsedFrame f = pollFrame(expectedOp, timeout, unit);
            assertNotNull("Expected frame op=" + expectedOp, f);
            return f;
        }

        LocalTcpTunnelSession.ParsedFrame pollFrame(int expectedOp, long timeout, TimeUnit unit) throws InterruptedException {
            long deadlineNs = System.nanoTime() + unit.toNanos(timeout);
            while (System.nanoTime() < deadlineNs) {
                synchronized (deferredFrames) {
                    for (int i = 0; i < deferredFrames.size(); i++) {
                        LocalTcpTunnelSession.ParsedFrame f = deferredFrames.get(i);
                        if (f.op == expectedOp) {
                            deferredFrames.remove(i);
                            return f;
                        }
                    }
                }
                long remMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime()));
                LocalTcpTunnelSession.ParsedFrame next = receivedFrames.poll(Math.min(50L, remMs), TimeUnit.MILLISECONDS);
                if (next != null) {
                    if (next.op == expectedOp) return next;
                    deferredFrames.add(next);
                }
            }
            return null;
        }

        LocalTcpTunnelSession.ParsedFrame awaitDataForConn(long connId, long timeout, TimeUnit unit) throws InterruptedException {
            LocalTcpTunnelSession.ParsedFrame f = pollDataFrame(connId, timeout, unit);
            assertNotNull("Expected DATA for connId=" + connId, f);
            return f;
        }

        LocalTcpTunnelSession.ParsedFrame pollDataFrame(long connId, long timeout, TimeUnit unit) throws InterruptedException {
            long deadlineNs = System.nanoTime() + unit.toNanos(timeout);
            while (System.nanoTime() < deadlineNs) {
                synchronized (deferredFrames) {
                    for (int i = 0; i < deferredFrames.size(); i++) {
                        LocalTcpTunnelSession.ParsedFrame f = deferredFrames.get(i);
                        if (f.connId == connId && f.op == LocalTcpTunnelSession.OP_DATA) {
                            deferredFrames.remove(i);
                            return f;
                        }
                    }
                }
                long remMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime()));
                LocalTcpTunnelSession.ParsedFrame next = receivedFrames.poll(Math.min(25L, remMs), TimeUnit.MILLISECONDS);
                if (next != null) {
                    if (next.connId == connId && next.op == LocalTcpTunnelSession.OP_DATA) return next;
                    deferredFrames.add(next);
                }
            }
            return null;
        }

        LocalTcpTunnelSession.ParsedFrame awaitFrameForConn(long connId, int expectedOp, long timeout, TimeUnit unit) throws InterruptedException {
            long deadlineNs = System.nanoTime() + unit.toNanos(timeout);
            while (System.nanoTime() < deadlineNs) {
                synchronized (deferredFrames) {
                    for (int i = 0; i < deferredFrames.size(); i++) {
                        LocalTcpTunnelSession.ParsedFrame f = deferredFrames.get(i);
                        if (f.connId == connId && f.op == expectedOp) {
                            deferredFrames.remove(i);
                            return f;
                        }
                    }
                }
                long remMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime()));
                LocalTcpTunnelSession.ParsedFrame next = receivedFrames.poll(Math.min(25L, remMs), TimeUnit.MILLISECONDS);
                if (next != null) {
                    if (next.connId == connId && next.op == expectedOp) return next;
                    deferredFrames.add(next);
                }
            }
            fail("Expected frame op=" + expectedOp + " for connId=" + connId);
            return null;
        }

        LocalTcpTunnelSession.ParsedFrame pollFrameForConn(long connId, long timeout, TimeUnit unit) throws InterruptedException {
            long deadlineNs = System.nanoTime() + unit.toNanos(timeout);
            while (System.nanoTime() < deadlineNs) {
                synchronized (deferredFrames) {
                    for (int i = 0; i < deferredFrames.size(); i++) {
                        LocalTcpTunnelSession.ParsedFrame f = deferredFrames.get(i);
                        if (f.connId == connId) {
                            deferredFrames.remove(i);
                            return f;
                        }
                    }
                }
                long remMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime()));
                LocalTcpTunnelSession.ParsedFrame next = receivedFrames.poll(Math.min(25L, remMs), TimeUnit.MILLISECONDS);
                if (next != null) {
                    if (next.connId == connId) return next;
                    deferredFrames.add(next);
                }
            }
            return null;
        }

        private void acceptAndServe() {
            try {
                Socket socket = serverSocket.accept();
                this.clientSocket = socket;
                InputStream in = socket.getInputStream();
                OutputStream out = socket.getOutputStream();
                this.clientOut = out;

                StringBuilder req = new StringBuilder();
                int prev = -1;
                while (true) {
                    int b = in.read();
                    if (b == -1) return;
                    req.append((char) b);
                    int len = req.length();
                    if (len >= 4 && req.substring(len - 4).equals("\r\n\r\n")) {
                        break;
                    }
                    prev = b;
                }

                String key = null;
                for (String line : req.toString().split("\r\n")) {
                    if (line.toLowerCase(java.util.Locale.ROOT).startsWith("sec-websocket-key:")) {
                        key = line.substring("sec-websocket-key:".length()).trim();
                    }
                }
                MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
                byte[] digest = sha1.digest((key + WS_GUID).getBytes(StandardCharsets.US_ASCII));
                String accept = Base64.getEncoder().encodeToString(digest);

                String resp = "HTTP/1.1 101 Switching Protocols\r\n"
                        + "Upgrade: websocket\r\n"
                        + "Connection: Upgrade\r\n"
                        + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.US_ASCII));
                out.flush();
                clientConnected.countDown();

                while (true) {
                    int b0 = in.read();
                    if (b0 == -1) return;
                    int b1 = in.read();
                    if (b1 == -1) return;
                    int opcode = b0 & 0x0F;
                    boolean masked = (b1 & 0x80) != 0;
                    long len = b1 & 0x7F;
                    if (len == 126) {
                        byte[] ext = readExact(in, 2);
                        len = ((ext[0] & 0xFFL) << 8) | (ext[1] & 0xFFL);
                    } else if (len == 127) {
                        byte[] ext = readExact(in, 8);
                        len = 0;
                        for (int i = 0; i < 8; i++) {
                            len = (len << 8) | (ext[i] & 0xFFL);
                        }
                    }
                    byte[] mask = masked ? readExact(in, 4) : null;
                    byte[] payload = readExact(in, (int) len);
                    if (mask != null) {
                        for (int i = 0; i < payload.length; i++) {
                            payload[i] = (byte) (payload[i] ^ mask[i % 4]);
                        }
                    }
                    if (opcode == 0x08) {
                        return;
                    }
                    if (opcode == 0x02) {
                        LocalTcpTunnelSession.ParsedFrame parsed = LocalTcpTunnelSession.parseFrame(payload);
                        if (parsed != null) {
                            receivedFrames.offer(parsed);
                        }
                    }
                }
            } catch (Exception ignored) {
            }
        }

        private static byte[] readExact(InputStream in, int len) throws IOException {
            byte[] buf = new byte[len];
            int offset = 0;
            while (offset < len) {
                int n = in.read(buf, offset, len - offset);
                if (n == -1) throw new EOFException();
                offset += n;
            }
            return buf;
        }

        @Override
        public void close() {
            dropClientSocket();
            if (serverSocket != null) {
                try {
                    serverSocket.close();
                } catch (IOException ignored) {
                }
            }
        }
    }
}
