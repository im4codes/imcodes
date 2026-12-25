package com.im.codes;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * Pure L4 TCP-over-WebSocket loopback tunnel matching {@code shared/local-tcp-tunnel.ts}.
 * Binds strictly to 127.0.0.1:<ephemeralPort> and multiplexes raw TCP streams over binary
 * WebSocket frames: [u8 op][u32be connId][payload].
 */
public final class LocalTcpTunnelSession {

    public static final int OP_OPEN = 0x01;
    public static final int OP_OPENED = 0x02;
    public static final int OP_DATA = 0x03;
    public static final int OP_CLOSE = 0x04;
    public static final int OP_PING = 0x05;
    public static final int OP_PONG = 0x06;

    public static final int CLOSE_ABORT = 0x01;
    public static final int CLOSE_DRAINED = 0x02;

    public static final int HEADER_BYTES = 5;
    public static final int STICKY_MIN_PORT = 1024;
    public static final int MAX_PORT = 65535;
    public static final int MAX_PREFERRED_PORTS = 16;
    public static final int MAX_CHUNK_BYTES = 64 * 1024;
    public static final int MAX_CLIENT_FRAME_BYTES = HEADER_BYTES + MAX_CHUNK_BYTES;
    public static final int MAX_STREAMS_PER_SESSION = 64;
    public static final int MAX_SOCKET_WRITE_QUEUE_BYTES = 4 * 1024 * 1024;
    public static final long WS_BACKPRESSURE_HIGH_WATER_BYTES = 2L * 1024L * 1024L;
    public static final long WS_BACKPRESSURE_LOW_WATER_BYTES = 512L * 1024L;
    public static final long WS_BACKPRESSURE_HARD_CAP_BYTES = 4L * 1024L * 1024L;
    public static final long CONNECT_TIMEOUT_MS = 10_000L;
    public static final long HALF_CLOSE_DRAIN_TIMEOUT_MS = 30_000L;
    private static final long WS_BACKPRESSURE_STALL_TIMEOUT_MS = 30_000L;

    private static final byte[] EOF_SENTINEL = new byte[0];

    public interface ClosedListener {
        void onTunnelClosed(String tunnelId, String reason);
    }

    public static final class ParsedFrame {
        public final int op;
        public final long connId;
        public final byte[] payload;

        ParsedFrame(int op, long connId, byte[] payload) {
            this.op = op;
            this.connId = connId;
            this.payload = payload;
        }
    }

    public interface TestHooks {
        default void beforePublishServerSocket(ServerSocket ss) {}
        default void beforePublishWebSocket(okhttp3.WebSocket ws) {}
        default void onWriterStart(long connId, long workerGen) {}
        default void onBeforeSocketWrite(long connId, long workerGen) {}
        default void beforeWriterFinally(long connId, long workerGen) {}
        default void onWriterEnd(long connId, long workerGen) {}
    }

    private static final class StreamEntry {
        final long connId;
        final Socket socket;
        final Object writeLock = new Object();
        final Object drainTimerLock = new Object();
        final ArrayDeque<byte[]> writeQueue = new ArrayDeque<>();
        int writeQueueBytes = 0;
        boolean writerRunning = false;
        long activeWriterGen = 0L;
        boolean remoteEofQueued = false;
        volatile boolean opened = false;
        volatile boolean localReadEnded = false;
        volatile boolean remoteFinReceived = false;
        volatile boolean remoteWriteEnded = false;
        final AtomicBoolean closed = new AtomicBoolean(false);
        volatile ScheduledFuture<?> connectTimer;
        volatile ScheduledFuture<?> drainDeadlineTimer;

        StreamEntry(long connId, Socket socket) {
            this.connId = connId;
            this.socket = socket;
        }
    }

    private final String tunnelId;
    private final String wsUrl;
    private final OkHttpClient httpClient;
    private final ClosedListener closedListener;
    private final int maxStreams;
    private final long halfCloseDrainTimeoutMs;
    private final int[] preferredPorts;
    private final Object lifecycleLock = new Object();

    private final ConcurrentHashMap<Long, StreamEntry> streams = new ConcurrentHashMap<>();
    private final AtomicLong nextConnId = new AtomicLong(1L);
    private final AtomicBoolean openedSuccessfully = new AtomicBoolean(false);
    private final AtomicBoolean wsReady = new AtomicBoolean(false);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicBoolean unexpectedNotified = new AtomicBoolean(false);
    private volatile TestHooks testHooks = null;

    private final CountDownLatch openLatch = new CountDownLatch(1);
    private final AtomicReference<Throwable> openFailure = new AtomicReference<>(null);

    private final ExecutorService ioExecutor;
    private final ScheduledExecutorService timerExecutor;

    private volatile ServerSocket serverSocket;
    private volatile WebSocket webSocket;
    private volatile int localPort;

    public static int[] sanitizePreferredPorts(int[] raw) {
        if (raw == null || raw.length == 0) {
            return new int[0];
        }
        int[] tmp = new int[Math.min(raw.length, MAX_PREFERRED_PORTS)];
        int count = 0;
        for (int port : raw) {
            if (port < STICKY_MIN_PORT || port > MAX_PORT) {
                continue;
            }
            boolean duplicate = false;
            for (int i = 0; i < count; i++) {
                if (tmp[i] == port) {
                    duplicate = true;
                    break;
                }
            }
            if (duplicate) {
                continue;
            }
            tmp[count++] = port;
            if (count >= MAX_PREFERRED_PORTS) {
                break;
            }
        }
        return count == tmp.length ? tmp : Arrays.copyOf(tmp, count);
    }

    public LocalTcpTunnelSession(
            String tunnelId,
            String wsUrl,
            OkHttpClient httpClient,
            ClosedListener closedListener) {
        this(tunnelId, wsUrl, httpClient, closedListener, MAX_STREAMS_PER_SESSION, HALF_CLOSE_DRAIN_TIMEOUT_MS, null);
    }

    public LocalTcpTunnelSession(
            String tunnelId,
            String wsUrl,
            OkHttpClient httpClient,
            ClosedListener closedListener,
            int[] preferredPorts) {
        this(tunnelId, wsUrl, httpClient, closedListener, MAX_STREAMS_PER_SESSION, HALF_CLOSE_DRAIN_TIMEOUT_MS, preferredPorts);
    }

    LocalTcpTunnelSession(
            String tunnelId,
            String wsUrl,
            OkHttpClient httpClient,
            ClosedListener closedListener,
            int maxStreams) {
        this(tunnelId, wsUrl, httpClient, closedListener, maxStreams, HALF_CLOSE_DRAIN_TIMEOUT_MS, null);
    }

    LocalTcpTunnelSession(
            String tunnelId,
            String wsUrl,
            OkHttpClient httpClient,
            ClosedListener closedListener,
            int maxStreams,
            long halfCloseDrainTimeoutMs) {
        this(tunnelId, wsUrl, httpClient, closedListener, maxStreams, halfCloseDrainTimeoutMs, null);
    }

    LocalTcpTunnelSession(
            String tunnelId,
            String wsUrl,
            OkHttpClient httpClient,
            ClosedListener closedListener,
            int maxStreams,
            long halfCloseDrainTimeoutMs,
            int[] preferredPorts) {
        this.tunnelId = tunnelId;
        this.wsUrl = wsUrl;
        this.httpClient = httpClient;
        this.closedListener = closedListener;
        this.maxStreams = Math.max(1, maxStreams);
        this.halfCloseDrainTimeoutMs = Math.max(10L, halfCloseDrainTimeoutMs);
        this.preferredPorts = sanitizePreferredPorts(preferredPorts);
        this.ioExecutor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "LocalTcpTunnel-" + tunnelId);
            t.setDaemon(true);
            return t;
        });
        this.timerExecutor = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "LocalTcpTunnelTimer-" + tunnelId);
            t.setDaemon(true);
            return t;
        });
    }

    /**
     * Validates that {@code rawWsUrl} uses {@code ws:} or {@code wss:}, has a non-empty host,
     * has no embedded userinfo credentials, and has a valid port if specified.
     */
    public static URI validateWsUrl(String rawWsUrl) {
        if (rawWsUrl == null) {
            return null;
        }
        String trimmed = rawWsUrl.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        try {
            URI uri = URI.create(trimmed);
            String scheme = uri.getScheme();
            if (scheme == null) {
                return null;
            }
            String lowerScheme = scheme.toLowerCase(java.util.Locale.ROOT);
            if (!"ws".equals(lowerScheme) && !"wss".equals(lowerScheme)) {
                return null;
            }
            String host = uri.getHost();
            if (host == null || host.trim().isEmpty()) {
                return null;
            }
            String userInfo = uri.getRawUserInfo();
            if (userInfo != null && !userInfo.isEmpty()) {
                return null;
            }
            int port = uri.getPort();
            if (port < -1 || port == 0 || port > 65535) {
                return null;
            }
            return uri;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    public static boolean isValidOp(int op) {
        return op >= OP_OPEN && op <= OP_PONG;
    }

    public static boolean isControlOp(int op) {
        return op == OP_PING || op == OP_PONG;
    }

    /** Encodes `[u8 op][u32be connId][payload]`. */
    public static ByteString packFrame(long connId, int op, byte[] payload, int offset, int length) {
        if (!isValidOp(op)) {
            throw new IllegalArgumentException("Invalid tcp tunnel op: " + op);
        }
        if (connId < 0 || connId > 0xFFFF_FFFFL) {
            throw new IllegalArgumentException("Invalid tcp tunnel connId: " + connId);
        }
        if (isControlOp(op) ? connId != 0L : connId == 0L) {
            throw new IllegalArgumentException("Invalid tcp tunnel connId " + connId + " for op " + op);
        }
        if (length < 0 || offset < 0 || (payload != null && offset + length > payload.length)) {
            throw new IllegalArgumentException("Invalid payload range");
        }
        if (op == OP_OPEN || op == OP_OPENED || op == OP_PING || op == OP_PONG) {
            if (length != 0) {
                throw new IllegalArgumentException("Op " + op + " requires empty payload");
            }
        } else if (op == OP_CLOSE) {
            if (!(length == 0 || (length == 1 && payload != null && (payload[offset] == CLOSE_ABORT || payload[offset] == CLOSE_DRAINED)))) {
                throw new IllegalArgumentException("Invalid CLOSE payload");
            }
        } else {
            if (length == 0 || length > MAX_CHUNK_BYTES || payload == null) {
                throw new IllegalArgumentException("Invalid DATA payload length: " + length);
            }
        }

        byte[] frame = new byte[HEADER_BYTES + length];
        frame[0] = (byte) (op & 0xFF);
        frame[1] = (byte) ((connId >>> 24) & 0xFF);
        frame[2] = (byte) ((connId >>> 16) & 0xFF);
        frame[3] = (byte) ((connId >>> 8) & 0xFF);
        frame[4] = (byte) (connId & 0xFF);
        if (length > 0) {
            System.arraycopy(payload, offset, frame, HEADER_BYTES, length);
        }
        return ByteString.of(frame);
    }

    public static ByteString packFrame(long connId, int op) {
        return packFrame(connId, op, null, 0, 0);
    }

    public static ByteString packCloseAbortFrame(long connId) {
        return packFrame(connId, OP_CLOSE, new byte[] { (byte) CLOSE_ABORT }, 0, 1);
    }

    /** Decodes `[u8 op][u32be connId][payload]`; returns null if malformed. */
    public static ParsedFrame parseFrame(byte[] raw) {
        if (raw == null || raw.length < HEADER_BYTES || raw.length > MAX_CLIENT_FRAME_BYTES) {
            return null;
        }
        int op = raw[0] & 0xFF;
        if (!isValidOp(op)) {
            return null;
        }
        long connId = ((raw[1] & 0xFFL) << 24)
                | ((raw[2] & 0xFFL) << 16)
                | ((raw[3] & 0xFFL) << 8)
                | (raw[4] & 0xFFL);
        if (isControlOp(op) ? connId != 0L : connId == 0L) {
            return null;
        }
        int payloadLen = raw.length - HEADER_BYTES;
        if (op == OP_OPEN || op == OP_OPENED || op == OP_PING || op == OP_PONG) {
            if (payloadLen != 0) {
                return null;
            }
            return new ParsedFrame(op, connId, EOF_SENTINEL);
        }
        if (op == OP_CLOSE) {
            if (payloadLen == 0) {
                return new ParsedFrame(op, connId, EOF_SENTINEL);
            }
            if (payloadLen == 1) {
                int marker = raw[HEADER_BYTES] & 0xFF;
                if (marker == CLOSE_ABORT || marker == CLOSE_DRAINED) {
                    return new ParsedFrame(op, connId, new byte[] { (byte) marker });
                }
            }
            return null;
        }
        if (payloadLen == 0 || payloadLen > MAX_CHUNK_BYTES) {
            return null;
        }
        return new ParsedFrame(op, connId, Arrays.copyOfRange(raw, HEADER_BYTES, raw.length));
    }

    public String getTunnelId() {
        return tunnelId;
    }

    public int getLocalPort() {
        return localPort;
    }

    public String getLocalUrl() {
        return "http://127.0.0.1:" + localPort;
    }

    public int getActiveStreamCount() {
        return streams.size();
    }

    public boolean isClosed() {
        return closed.get();
    }

    void setTestHooks(TestHooks hooks) {
        this.testHooks = hooks;
    }

    /**
     * Binds strictly to 127.0.0.1:0, connects the tunnel WebSocket, and waits up to
     * {@code timeoutMs} for WebSocket handshake completion.
     */
    public int open(long timeoutMs) throws IOException {
        URI validated = validateWsUrl(wsUrl);
        if (validated == null) {
            throw new IllegalArgumentException("invalid_tunnel_ws_url");
        }
        if (closed.get()) {
            throw new IOException("tunnel_closed");
        }

        InetAddress ipv4Loopback = InetAddress.getByAddress("127.0.0.1", new byte[] { 127, 0, 0, 1 });
        int[] candidates = new int[preferredPorts.length + 1];
        System.arraycopy(preferredPorts, 0, candidates, 0, preferredPorts.length);
        candidates[preferredPorts.length] = 0;

        ServerSocket ss = null;
        IOException lastBindError = null;
        for (int candidate : candidates) {
            if (closed.get()) {
                throw new IOException("tunnel_closed");
            }
            ServerSocket attempt = new ServerSocket();
            try {
                attempt.setReuseAddress(true);
                attempt.bind(new InetSocketAddress(ipv4Loopback, candidate), 50);
                ss = attempt;
                break;
            } catch (IOException e) {
                closeQuietly(attempt);
                lastBindError = e;
                if (candidate == 0) {
                    break;
                }
            }
        }
        if (ss == null) {
            close("loopback_bind_failed", false);
            throw lastBindError != null ? lastBindError : new IOException("loopback_bind_failed");
        }

        TestHooks hooks = this.testHooks;
        if (hooks != null) {
            hooks.beforePublishServerSocket(ss);
        }

        synchronized (lifecycleLock) {
            if (closed.get()) {
                closeQuietly(ss);
                throw new IOException("tunnel_closed");
            }
            this.serverSocket = ss;
            this.localPort = ss.getLocalPort();
        }

        Request request = new Request.Builder()
                .url(validated.toString())
                .build();

        WebSocket ws = httpClient.newWebSocket(request, new WebSocketListener() {
            @Override
            public void onOpen(WebSocket ws, Response response) {
                if (closed.get()) {
                    closeWebSocketQuietly(ws, "tunnel_closed");
                    return;
                }
                wsReady.set(true);
                openedSuccessfully.set(true);
                openLatch.countDown();
            }

            @Override
            public void onMessage(WebSocket ws, ByteString bytes) {
                if (closed.get()) {
                    return;
                }
                ParsedFrame parsed = parseFrame(bytes.toByteArray());
                if (parsed == null) {
                    close("invalid_tunnel_frame", true);
                    return;
                }
                handleIncomingFrame(parsed);
            }

            @Override
            public void onMessage(WebSocket ws, String text) {
                if (!closed.get()) {
                    close("invalid_tunnel_frame", true);
                }
            }

            @Override
            public void onClosing(WebSocket ws, int code, String reason) {
                if (openedSuccessfully.get()) {
                    close("tunnel_ws_closed", true);
                } else {
                    failPendingOpen(new IOException("tunnel_ws_closed"));
                }
            }

            @Override
            public void onClosed(WebSocket ws, int code, String reason) {
                if (openedSuccessfully.get()) {
                    close("tunnel_ws_closed", true);
                } else {
                    failPendingOpen(new IOException("tunnel_ws_closed"));
                }
            }

            @Override
            public void onFailure(WebSocket ws, Throwable t, Response response) {
                if (openedSuccessfully.get()) {
                    close("tunnel_ws_error", true);
                } else {
                    failPendingOpen(t != null ? t : new IOException("tunnel_ws_error"));
                }
            }
        });

        if (hooks != null) {
            hooks.beforePublishWebSocket(ws);
        }

        synchronized (lifecycleLock) {
            if (closed.get()) {
                closeWebSocketQuietly(ws, "tunnel_closed");
                closeQuietly(ss);
                throw new IOException("tunnel_closed");
            }
            this.webSocket = ws;
            final ServerSocket boundServer = ss;
            try {
                ioExecutor.execute(() -> acceptLoop(boundServer));
            } catch (Throwable rejected) {
                close("tunnel_open_rejected", false);
                throw new IOException("tunnel_open_rejected", rejected);
            }
        }

        boolean signaled;
        try {
            signaled = openLatch.await(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            close("tunnel_open_interrupted", false);
            throw new IOException("tunnel_open_interrupted", e);
        }

        if (!signaled) {
            close("tunnel_connect_timeout", false);
            throw new IOException("tunnel_connect_timeout");
        }

        Throwable failure = openFailure.get();
        if (failure != null || closed.get()) {
            close("tunnel_open_failed", false);
            if (failure instanceof IOException) {
                throw (IOException) failure;
            }
            throw new IOException(failure != null ? failure.getMessage() : "tunnel_open_failed", failure);
        }

        return this.localPort;
    }

    private void failPendingOpen(Throwable err) {
        openFailure.compareAndSet(null, err);
        openLatch.countDown();
    }

    private void acceptLoop(ServerSocket ss) {
        while (!closed.get() && !ss.isClosed()) {
            Socket socket;
            try {
                socket = ss.accept();
            } catch (IOException e) {
                if (!closed.get()) {
                    close("loopback_server_error", openedSuccessfully.get());
                }
                return;
            }

            if (closed.get() || !wsReady.get() || streams.size() >= maxStreams) {
                closeQuietly(socket);
                continue;
            }

            long connId = allocateConnId();
            if (connId == 0L) {
                closeQuietly(socket);
                continue;
            }

            try {
                socket.setTcpNoDelay(true);
            } catch (IOException ignored) {
            }

            StreamEntry entry = new StreamEntry(connId, socket);
            if (streams.putIfAbsent(connId, entry) != null) {
                closeQuietly(socket);
                continue;
            }

            try {
                entry.connectTimer = timerExecutor.schedule(() -> {
                    if (!entry.closed.get() && !entry.opened) {
                        abortStream(entry, true);
                    }
                }, CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            } catch (Throwable ignored) {
            }

            WebSocket ws = this.webSocket;
            if (ws == null || closed.get() || !ws.send(packFrame(connId, OP_OPEN))) {
                abortStream(entry, false);
            }
        }
    }

    private long allocateConnId() {
        for (int i = 0; i < 1024; i++) {
            long id = nextConnId.getAndUpdate(curr -> curr >= 0xFFFF_FFFFL ? 1L : curr + 1L);
            if (id != 0L && !streams.containsKey(id)) {
                return id;
            }
        }
        return 0L;
    }

    private void handleIncomingFrame(ParsedFrame parsed) {
        if (parsed.op == OP_PING) {
            WebSocket ws = this.webSocket;
            if (ws != null && !closed.get()) {
                try {
                    ws.send(packFrame(0L, OP_PONG));
                } catch (Throwable ignored) {
                }
            }
            return;
        }
        if (parsed.op == OP_PONG) {
            return;
        }
        if (parsed.op == OP_OPEN) {
            close("invalid_tunnel_op", true);
            return;
        }

        StreamEntry entry = streams.get(parsed.connId);
        if (entry == null || entry.closed.get()) {
            return;
        }

        if (parsed.op == OP_OPENED) {
            if (!entry.opened) {
                entry.opened = true;
                cancelFuture(entry.connectTimer);
                entry.connectTimer = null;
                try {
                    ioExecutor.execute(() -> readLoop(entry));
                } catch (Throwable ignored) {
                    abortStream(entry, true);
                }
            }
            return;
        }

        if (parsed.op == OP_DATA) {
            boolean needStartWriter = false;
            boolean overflow = false;
            long workerGen = 0L;
            synchronized (entry.writeLock) {
                if (entry.closed.get() || entry.remoteFinReceived || entry.remoteWriteEnded || entry.remoteEofQueued) {
                    return;
                }
                if (entry.writeQueueBytes + parsed.payload.length > MAX_SOCKET_WRITE_QUEUE_BYTES) {
                    overflow = true;
                } else {
                    entry.writeQueue.addLast(parsed.payload);
                    entry.writeQueueBytes += parsed.payload.length;
                    if (!entry.writerRunning) {
                        entry.writerRunning = true;
                        entry.activeWriterGen++;
                        workerGen = entry.activeWriterGen;
                        needStartWriter = true;
                    }
                }
            }
            if (overflow) {
                abortStream(entry, true);
                return;
            }
            if (needStartWriter) {
                startWriter(entry, workerGen, true);
            }
            return;
        }

        if (parsed.op == OP_CLOSE) {
            if (parsed.payload.length == 1 && (parsed.payload[0] & 0xFF) == CLOSE_ABORT) {
                abortStream(entry, false);
                return;
            }
            boolean needStartWriter = false;
            long workerGen = 0L;
            synchronized (entry.writeLock) {
                if (entry.closed.get() || entry.remoteFinReceived || entry.remoteWriteEnded || entry.remoteEofQueued) {
                    return;
                }
                entry.remoteFinReceived = true;
                entry.remoteEofQueued = true;
                entry.writeQueue.addLast(EOF_SENTINEL);
                if (!entry.writerRunning) {
                    entry.writerRunning = true;
                    entry.activeWriterGen++;
                    workerGen = entry.activeWriterGen;
                    needStartWriter = true;
                }
            }
            enterDrainingStateIfHalfClosed(entry);
            if (needStartWriter && !entry.closed.get()) {
                startWriter(entry, workerGen, false);
            }
        }
    }

    private void startWriter(StreamEntry entry, long workerGen, boolean sendRemoteAbortOnReject) {
        try {
            ioExecutor.execute(() -> writeLoop(entry, workerGen));
        } catch (Throwable ignored) {
            synchronized (entry.writeLock) {
                if (entry.activeWriterGen == workerGen) {
                    entry.writerRunning = false;
                }
            }
            abortStream(entry, sendRemoteAbortOnReject);
        }
    }

    private void readLoop(StreamEntry entry) {
        byte[] buf = new byte[MAX_CHUNK_BYTES];
        try {
            InputStream in = entry.socket.getInputStream();
            while (!closed.get() && !entry.closed.get()) {
                int read = in.read(buf);
                if (read == -1) {
                    entry.localReadEnded = true;
                    WebSocket ws = this.webSocket;
                    if (ws != null && !closed.get()) {
                        try {
                            ws.send(packFrame(entry.connId, OP_CLOSE));
                        } catch (Throwable ignored) {
                        }
                    }
                    enterDrainingStateIfHalfClosed(entry);
                    return;
                }
                if (read <= 0) {
                    continue;
                }

                WebSocket ws = this.webSocket;
                if (ws == null || closed.get()) {
                    abortStream(entry, false);
                    return;
                }

                long queued = ws.queueSize();
                if (queued > WS_BACKPRESSURE_HARD_CAP_BYTES) {
                    abortStream(entry, true);
                    return;
                }
                if (queued >= WS_BACKPRESSURE_HIGH_WATER_BYTES) {
                    long deadline = System.currentTimeMillis() + WS_BACKPRESSURE_STALL_TIMEOUT_MS;
                    while (queued >= WS_BACKPRESSURE_LOW_WATER_BYTES && !closed.get() && !entry.closed.get()) {
                        if (queued > WS_BACKPRESSURE_HARD_CAP_BYTES || System.currentTimeMillis() >= deadline) {
                            abortStream(entry, true);
                            return;
                        }
                        try {
                            Thread.sleep(10L);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            return;
                        }
                        queued = ws.queueSize();
                    }
                }

                if (closed.get() || entry.closed.get()) {
                    return;
                }
                if (!ws.send(packFrame(entry.connId, OP_DATA, buf, 0, read))) {
                    abortStream(entry, false);
                    return;
                }
            }
        } catch (IOException e) {
            if (!entry.closed.get() && !entry.localReadEnded) {
                abortStream(entry, true);
            }
        }
    }

    private void writeLoop(StreamEntry entry, long workerGen) {
        TestHooks hooks = this.testHooks;
        if (hooks != null) {
            hooks.onWriterStart(entry.connId, workerGen);
        }
        boolean activeEndedNotified = false;
        try {
            OutputStream out = entry.socket.getOutputStream();
            while (!closed.get() && !entry.closed.get()) {
                byte[] next;
                synchronized (entry.writeLock) {
                    if (entry.activeWriterGen != workerGen) {
                        return;
                    }
                    next = entry.writeQueue.pollFirst();
                    if (next == null) {
                        entry.writerRunning = false;
                        if (hooks != null && !activeEndedNotified) {
                            activeEndedNotified = true;
                            hooks.onWriterEnd(entry.connId, workerGen);
                        }
                        return;
                    }
                    if (next != EOF_SENTINEL) {
                        entry.writeQueueBytes = Math.max(0, entry.writeQueueBytes - next.length);
                    }
                }

                if (next == EOF_SENTINEL) {
                    out.flush();
                    try {
                        entry.socket.shutdownOutput();
                    } catch (IOException ignored) {
                    }
                    entry.remoteWriteEnded = true;
                    synchronized (entry.writeLock) {
                        if (entry.activeWriterGen == workerGen) {
                            entry.writerRunning = false;
                        }
                    }
                    if (hooks != null && !activeEndedNotified) {
                        activeEndedNotified = true;
                        hooks.onWriterEnd(entry.connId, workerGen);
                    }
                    enterDrainingStateIfHalfClosed(entry);
                    return;
                }

                if (hooks != null) {
                    hooks.onBeforeSocketWrite(entry.connId, workerGen);
                }
                out.write(next);
                boolean queueNowEmpty;
                synchronized (entry.writeLock) {
                    queueNowEmpty = entry.writeQueue.isEmpty();
                }
                if (queueNowEmpty) {
                    out.flush();
                }
            }
        } catch (IOException e) {
            if (!entry.closed.get()) {
                abortStream(entry, true);
            }
        } finally {
            if (hooks != null && !activeEndedNotified) {
                activeEndedNotified = true;
                hooks.onWriterEnd(entry.connId, workerGen);
            }
            if (hooks != null) {
                hooks.beforeWriterFinally(entry.connId, workerGen);
            }
            synchronized (entry.writeLock) {
                if (entry.activeWriterGen == workerGen) {
                    entry.writerRunning = false;
                }
            }
        }
    }

    private void enterDrainingStateIfHalfClosed(StreamEntry entry) {
        if (entry.closed.get() || !entry.localReadEnded || !entry.remoteFinReceived) {
            return;
        }
        boolean writeQueueEmpty;
        synchronized (entry.writeLock) {
            writeQueueEmpty = entry.writeQueue.isEmpty();
        }
        if (entry.remoteWriteEnded && writeQueueEmpty) {
            completeCleanStreamClose(entry);
            return;
        }
        synchronized (entry.drainTimerLock) {
            if (!entry.closed.get() && entry.drainDeadlineTimer == null) {
                try {
                    entry.drainDeadlineTimer = timerExecutor.schedule(() -> {
                        if (!entry.closed.get()) {
                            abortStream(entry, true);
                        }
                    }, halfCloseDrainTimeoutMs, TimeUnit.MILLISECONDS);
                } catch (Throwable ignored) {
                }
            }
        }
    }

    private void completeCleanStreamClose(StreamEntry entry) {
        if (!entry.closed.compareAndSet(false, true)) {
            return;
        }
        cancelFuture(entry.connectTimer);
        cancelFuture(entry.drainDeadlineTimer);
        entry.connectTimer = null;
        entry.drainDeadlineTimer = null;
        streams.remove(entry.connId, entry);
        closeQuietly(entry.socket);
    }

    private void abortStream(StreamEntry entry, boolean sendRemoteAbort) {
        if (!entry.closed.compareAndSet(false, true)) {
            return;
        }
        cancelFuture(entry.connectTimer);
        cancelFuture(entry.drainDeadlineTimer);
        entry.connectTimer = null;
        entry.drainDeadlineTimer = null;
        streams.remove(entry.connId, entry);
        synchronized (entry.writeLock) {
            entry.writeQueue.clear();
            entry.writeQueueBytes = 0;
        }
        if (sendRemoteAbort && !closed.get()) {
            WebSocket ws = this.webSocket;
            if (ws != null) {
                try {
                    ws.send(packCloseAbortFrame(entry.connId));
                } catch (Throwable ignored) {
                }
            }
        }
        closeQuietly(entry.socket);
    }

    public void close(String reason, boolean notifyUnexpected) {
        ServerSocket ss;
        WebSocket ws;
        synchronized (lifecycleLock) {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            ss = this.serverSocket;
            this.serverSocket = null;
            ws = this.webSocket;
            this.webSocket = null;
            timerExecutor.shutdownNow();
            ioExecutor.shutdownNow();
        }

        failPendingOpen(new IOException(reason != null ? reason : "tunnel_closed"));

        for (StreamEntry entry : streams.values()) {
            abortStream(entry, false);
        }
        streams.clear();

        closeQuietly(ss);
        closeWebSocketQuietly(ws, reason != null ? reason : "tunnel_closed");

        if (notifyUnexpected && openedSuccessfully.get() && closedListener != null
                && unexpectedNotified.compareAndSet(false, true)) {
            try {
                closedListener.onTunnelClosed(tunnelId, reason != null ? reason : "tunnel_closed");
            } catch (Throwable ignored) {
            }
        }
    }

    private static void closeWebSocketQuietly(WebSocket ws, String reason) {
        if (ws != null) {
            try {
                if (!ws.close(1000, reason != null ? reason : "tunnel_closed")) {
                    ws.cancel();
                }
            } catch (Throwable ignored) {
                try {
                    ws.cancel();
                } catch (Throwable ignored2) {
                }
            }
        }
    }

    private static void cancelFuture(ScheduledFuture<?> future) {
        if (future != null) {
            future.cancel(false);
        }
    }

    private static void closeQuietly(Socket socket) {
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static void closeQuietly(ServerSocket ss) {
        if (ss != null) {
            try {
                ss.close();
            } catch (IOException ignored) {
            }
        }
    }
}
