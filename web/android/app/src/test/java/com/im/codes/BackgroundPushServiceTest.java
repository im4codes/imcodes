package com.im.codes;

import android.app.PendingIntent;
import org.junit.Test;

import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class BackgroundPushServiceTest {
    @Test
    public void normalizeServerUrl_enforcesHttpsInReleaseAndAllowsDebugLoopbackOnly() {
        // Release (allowDebugLoopback = false): rejects ALL http:// including loopback
        assertEquals("https://app.im.codes", BackgroundPushService.normalizeServerUrl("https://app.im.codes/", false));
        assertNull(BackgroundPushService.normalizeServerUrl("http://app.im.codes", false));
        assertNull(BackgroundPushService.normalizeServerUrl("http://127.0.0.1:18765", false));
        assertNull(BackgroundPushService.normalizeServerUrl("http://localhost:18765", false));
        assertNull(BackgroundPushService.normalizeServerUrl("https://user:pass@app.im.codes", false));

        // Debug (allowDebugLoopback = true): allows loopback http:// only, rejects remote http://
        assertEquals("http://127.0.0.1:18765", BackgroundPushService.normalizeServerUrl("http://127.0.0.1:18765/", true));
        assertEquals("http://localhost:8080", BackgroundPushService.normalizeServerUrl("http://localhost:8080", true));
        assertNull(BackgroundPushService.normalizeServerUrl("http://192.168.1.25:8080", true));
        assertNull(BackgroundPushService.normalizeServerUrl("http://example.com", true));
    }

    @Test
    public void isSseContentType_validatesEventStreamPrefixOnly() {
        assertTrue(BackgroundPushService.isSseContentType("text/event-stream"));
        assertTrue(BackgroundPushService.isSseContentType("text/event-stream; charset=utf-8"));
        assertFalse(BackgroundPushService.isSseContentType("text/html; charset=utf-8"));
        assertFalse(BackgroundPushService.isSseContentType("application/json"));
        assertFalse(BackgroundPushService.isSseContentType(null));
    }

    @Test
    public void streamSessionTracker_doesNotResetBackoffOnImmediateEofAndResetsOnlyAfterStableDuration() {
        AtomicLong clockMs = new AtomicLong(1_000L);
        BackgroundPushService.StreamSessionTracker immediateEof =
                new BackgroundPushService.StreamSessionTracker(clockMs::get);
        // 200 OK followed by immediate EOF with 0 frames
        assertFalse(immediateEof.hasReceivedValidFrame());
        assertFalse(immediateEof.shouldResetBackoff());

        // 200 OK + : connected line followed by immediate EOF (< STABLE_CONNECTION_MS)
        immediateEof.markFrameReceived();
        clockMs.addAndGet(500L);
        assertFalse(immediateEof.shouldResetBackoff());

        int idx = 0;
        assertEquals(2_000L, BackgroundPushService.computeRetryDelayMs(idx, immediateEof.shouldResetBackoff()));
        idx = BackgroundPushService.nextBackoffIndex(idx, immediateEof.shouldResetBackoff());
        assertEquals(1, idx);
        assertEquals(4_000L, BackgroundPushService.computeRetryDelayMs(idx, immediateEof.shouldResetBackoff()));
        idx = BackgroundPushService.nextBackoffIndex(idx, immediateEof.shouldResetBackoff());
        assertEquals(2, idx);
        assertEquals(8_000L, BackgroundPushService.computeRetryDelayMs(idx, immediateEof.shouldResetBackoff()));

        // Stable SSE stream surviving >= STABLE_CONNECTION_MS resets backoff to 2s
        BackgroundPushService.StreamSessionTracker stable =
                new BackgroundPushService.StreamSessionTracker(clockMs::get);
        stable.markFrameReceived();
        clockMs.addAndGet(BackgroundPushService.STABLE_CONNECTION_MS);
        assertTrue(stable.shouldResetBackoff());
        assertEquals(2_000L, BackgroundPushService.computeRetryDelayMs(idx, stable.shouldResetBackoff()));
        assertEquals(0, BackgroundPushService.nextBackoffIndex(idx, stable.shouldResetBackoff()));
    }

    @Test
    public void notificationActionReceiver_buildsSafeUrlsPayloadsAndApi31MutableReplyFlags() throws Exception {
        assertTrue(NotificationActionReceiver.isInteractiveAskQuestion("ask.question"));
        assertFalse(NotificationActionReceiver.isInteractiveAskQuestion("session.idle"));
        assertFalse(NotificationActionReceiver.isInteractiveAskQuestion(null));

        assertEquals(
                "https://app.im.codes/api/server/srv%2F1%20test/session/ask-answer",
                NotificationActionReceiver.buildAskAnswerUrl("https://app.im.codes/", "srv/1 test"));
        assertNull(NotificationActionReceiver.buildAskAnswerUrl("", "srv-1"));
        assertNull(NotificationActionReceiver.buildAskAnswerUrl("https://app.im.codes", "  "));

        String body = NotificationActionReceiver.buildAskAnswerRequestBody(
                "deck_proj_brain",
                "[Env] Staging (Recommended)",
                "toolu_123",
                "cmd-1",
                "user-1",
                "https://app.im.codes",
                "1700000000000.0123456789abcdef0123456789abcdef");
        assertTrue(body.contains("\"sessionName\":\"deck_proj_brain\""));
        assertTrue(body.contains("\"answer\":\"[Env] Staging (Recommended)\""));
        assertTrue(body.contains("\"toolUseId\":\"toolu_123\""));
        assertTrue(body.contains("\"commandId\":\"cmd-1\""));
        assertTrue(body.contains("\"expectedUserId\":\"user-1\""));
        assertTrue(body.contains("\"expectedServerOrigin\":\"https://app.im.codes\""));
        assertTrue(body.contains("\"replyAuth\":\"1700000000000.0123456789abcdef0123456789abcdef\""));

        PushReplyAuthPlugin.Credentials creds = new PushReplyAuthPlugin.Credentials(
                "https://app.im.codes",
                "api-key-1",
                "user-1");
        final String validReplyAuth = "1700000000000.0123456789abcdef0123456789abcdef";
        assertTrue(NotificationActionReceiver.isNotificationBindingAllowed("user-1", "https://app.im.codes", validReplyAuth, creds));
        assertFalse(NotificationActionReceiver.isNotificationBindingAllowed("user-1", "", validReplyAuth, creds));
        assertFalse(NotificationActionReceiver.isNotificationBindingAllowed("user-1", "https://app.im.codes", "", creds));
        assertFalse(NotificationActionReceiver.isNotificationBindingAllowed("user-1", "https://app.im.codes", null, creds));
        assertFalse(NotificationActionReceiver.isNotificationBindingAllowed("user-2", "https://app.im.codes", validReplyAuth, creds));
        assertFalse(NotificationActionReceiver.isNotificationBindingAllowed("", "https://app.im.codes", validReplyAuth, creds));
        assertFalse(NotificationActionReceiver.isNotificationBindingAllowed("user-1", "https://other.example.com", validReplyAuth, creds));
        assertFalse(NotificationActionReceiver.isNotificationBindingAllowed("user-1", "https://app.im.codes", validReplyAuth, null));

        // Critical section test: invalidation before registration aborts cleanly, and invalidation between
        // registration and first stream/socket I/O permanently blocks getOutputStream/connect from sending.
        long genBefore = NotificationActionReceiver.currentAuthGeneration();
        NotificationActionReceiver.invalidateActiveAccountState(null, false);
        assertNull(NotificationActionReceiver.registerRequestIfCurrent(
                genBefore,
                "user-1",
                "https://app.im.codes",
                validReplyAuth,
                () -> creds));

        long genCurrent = NotificationActionReceiver.currentAuthGeneration();
        NotificationActionReceiver.CancelableRequestHandle handle = NotificationActionReceiver.registerRequestIfCurrent(
                genCurrent,
                "user-1",
                "https://app.im.codes",
                validReplyAuth,
                () -> creds);
        assertTrue(handle != null);
        assertEquals(1, NotificationActionReceiver.activeConnectionCountForTesting());

        // Logout / account switch happens AFTER handle registration and BEFORE executeRegisteredAskAnswer performs I/O
        NotificationActionReceiver.invalidateActiveAccountState(null, false);
        assertEquals(0, NotificationActionReceiver.activeConnectionCountForTesting());

        final AtomicInteger outputStreamCalls = new AtomicInteger(0);
        final AtomicBoolean disconnected = new AtomicBoolean(false);
        NotificationActionReceiver.PostResult blockedResult = NotificationActionReceiver.executeRegisteredAskAnswer(
                handle,
                "https://app.im.codes/api/server/srv-1/session/ask-answer",
                "api-key-1",
                "user-1",
                "{}",
                (u) -> new HttpURLConnection(new URL(u)) {
                    @Override public void disconnect() { disconnected.set(true); }
                    @Override public boolean usingProxy() { return false; }
                    @Override public void connect() { outputStreamCalls.incrementAndGet(); }
                    @Override public java.io.OutputStream getOutputStream() {
                        outputStreamCalls.incrementAndGet();
                        throw new AssertionError("getOutputStream must not run after invalidation");
                    }
                });
        assertNull(blockedResult);
        assertEquals(0, outputStreamCalls.get());
        assertEquals(0, NotificationActionReceiver.activeConnectionCountForTesting());

        assertTrue(NotificationActionReceiver.isConfirmedAcceptedResponse(200, "{\"ok\":true,\"status\":\"accepted\"}"));
        assertFalse(NotificationActionReceiver.isConfirmedAcceptedResponse(200, "{\"ok\":false}"));
        assertFalse(NotificationActionReceiver.isConfirmedAcceptedResponse(503, "{\"error\":\"daemon_offline\"}"));
        assertFalse(NotificationActionReceiver.isConfirmedAcceptedResponse(200, ""));

        int approveFlagsApi33 = NotificationActionReceiver.getApprovePendingIntentFlags(33);
        assertEquals(
                PendingIntent.FLAG_UPDATE_CURRENT | NotificationActionReceiver.FLAG_IMMUTABLE_COMPAT,
                approveFlagsApi33);
        assertEquals(0, approveFlagsApi33 & NotificationActionReceiver.FLAG_MUTABLE_COMPAT);

        int replyFlagsApi31 = NotificationActionReceiver.getDirectReplyPendingIntentFlags(31);
        assertEquals(
                PendingIntent.FLAG_UPDATE_CURRENT | NotificationActionReceiver.FLAG_MUTABLE_COMPAT,
                replyFlagsApi31);
        assertEquals(0, replyFlagsApi31 & NotificationActionReceiver.FLAG_IMMUTABLE_COMPAT);

        int replyFlagsApi29 = NotificationActionReceiver.getDirectReplyPendingIntentFlags(29);
        assertEquals(PendingIntent.FLAG_UPDATE_CURRENT, replyFlagsApi29);
    }
}
