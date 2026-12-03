package com.imcodes.speech;

import androidx.lifecycle.Lifecycle;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Assert;
import org.junit.Test;

public final class StreamingSpeechPluginLifecycleTest {
    @Test
    public void foregroundCheckAllowsStartedDuringPermissionCallbackAndRejectsBackgroundedStates() {
        Assert.assertTrue(StreamingSpeechPlugin.isActivityForegroundForSpeech(Lifecycle.State.STARTED));
        Assert.assertTrue(StreamingSpeechPlugin.isActivityForegroundForSpeech(Lifecycle.State.RESUMED));
        Assert.assertFalse(StreamingSpeechPlugin.isActivityForegroundForSpeech(Lifecycle.State.CREATED));
        Assert.assertFalse(StreamingSpeechPlugin.isActivityForegroundForSpeech(Lifecycle.State.INITIALIZED));
        Assert.assertFalse(StreamingSpeechPlugin.isActivityForegroundForSpeech(Lifecycle.State.DESTROYED));
        Assert.assertFalse(StreamingSpeechPlugin.isActivityForegroundForSpeech(null));
    }

    @Test
    public void rawPcmStartGateInvalidatesLatePermissionCallbackAfterStopOrSupersede() {
        StreamingSpeechPlugin.RawPcmStartGate gate = new StreamingSpeechPlugin.RawPcmStartGate();
        Object firstCall = new Object();
        long token1 = gate.beginAttempt();
        Assert.assertTrue(gate.registerPendingPermission(firstCall, token1));

        // Stop/timeout invalidates the waiting permission attempt before the OS callback arrives.
        gate.invalidateAll();
        Assert.assertEquals(0L, gate.consumePermissionCallback(firstCall));
        Assert.assertFalse(gate.isAttemptValid(token1));

        // Superseding with a second attempt invalidates the first while keeping the newer one valid.
        Object staleCall = new Object();
        long token2 = gate.beginAttempt();
        Assert.assertTrue(gate.registerPendingPermission(staleCall, token2));
        Object activeCall = new Object();
        long token3 = gate.beginAttempt();
        Assert.assertTrue(gate.registerPendingPermission(activeCall, token3));

        // Passing a stale token to invalidateExcept MUST fail closed without clearing active token3!
        Assert.assertFalse(gate.invalidateExcept(token2));
        Assert.assertFalse(gate.invalidateExcept(0L));
        Assert.assertTrue(gate.isAttemptValid(token3));

        Assert.assertEquals(0L, gate.consumePermissionCallback(staleCall));
        Assert.assertFalse(gate.isAttemptValid(token2));

        long consumed = gate.consumePermissionCallback(activeCall);
        Assert.assertEquals(token3, consumed);
        Assert.assertTrue(gate.isAttemptValid(consumed));

        // Re-cleaning previous attempts keeps the active attempt valid, while a later stop invalidates it too.
        Assert.assertTrue(gate.invalidateExcept(consumed));
        Assert.assertTrue(gate.isAttemptValid(consumed));
        gate.invalidateAll();
        Assert.assertFalse(gate.isAttemptValid(consumed));
    }

    @Test
    public void captureOwnershipControllerSerializesLatePermissionCallbackAgainstConcurrentStopAndNewStarts() throws Exception {
        // Scenario A: stop + local speech start happens before/concurrently with stale raw PCM permission callback -> local speech continues uninterrupted.
        StreamingSpeechPlugin.CaptureOwnershipController controller = new StreamingSpeechPlugin.CaptureOwnershipController();
        Object staleRawCall = new Object();
        Object localCall = new Object();
        AtomicBoolean rawActive = new AtomicBoolean(false);
        AtomicBoolean localActive = new AtomicBoolean(false);
        AtomicInteger staleRawStarts = new AtomicInteger(0);
        AtomicInteger staleCallbacksRejected = new AtomicInteger(0);

        Assert.assertFalse(controller.beginRawPcm(staleRawCall, false, (t) -> {}));

        // Pause triggered by OS permission dialog MUST preserve pending permission token.
        controller.runPause(() -> rawActive.set(false));

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            CountDownLatch startRace = new CountDownLatch(1);
            CountDownLatch stopAndLocalDone = new CountDownLatch(1);

            Future<?> bridgeThread = pool.submit(() -> {
                awaitLatch(startRace);
                controller.stopRawPcm(() -> rawActive.set(false));
                Assert.assertTrue(controller.beginSpeech(localCall, true, (speechToken) -> {
                    Assert.assertTrue(controller.validateAndPreemptForSpeech(speechToken, () -> rawActive.set(false)));
                    localActive.set(true);
                }));
                stopAndLocalDone.countDown();
            });

            Future<?> uiPermissionThread = pool.submit(() -> {
                awaitLatch(startRace);
                awaitLatch(stopAndLocalDone);
                controller.handleRawPcmPermission(
                    staleRawCall,
                    true,
                    (rawToken) -> {
                        if (controller.validateAndPreemptForRawPcm(rawToken, () -> localActive.set(false))) {
                            staleRawStarts.incrementAndGet();
                            rawActive.set(true);
                        }
                    },
                    staleCallbacksRejected::incrementAndGet,
                    () -> {}
                );
            });

            startRace.countDown();
            bridgeThread.get(5, TimeUnit.SECONDS);
            uiPermissionThread.get(5, TimeUnit.SECONDS);

            Assert.assertEquals(0, staleRawStarts.get());
            Assert.assertEquals(1, staleCallbacksRejected.get());
            Assert.assertTrue(localActive.get());
            Assert.assertFalse(rawActive.get());

            // Scenario B: stale raw PCM #1 arrives concurrently while raw PCM #2 started -> #1 is rejected without touching #2!
            Object rawCall1 = new Object();
            Object rawCall2 = new Object();
            rawActive.set(false);
            Assert.assertFalse(controller.beginRawPcm(rawCall1, false, (t) -> {}));
            controller.stopRawPcm(() -> rawActive.set(false));
            Assert.assertTrue(controller.beginRawPcm(rawCall2, true, (token2) -> {
                Assert.assertTrue(controller.validateAndPreemptForRawPcm(token2, () -> localActive.set(false)));
                rawActive.set(true);
            }));
            AtomicBoolean call1Ran = new AtomicBoolean(false);
            AtomicBoolean call1Stale = new AtomicBoolean(false);
            controller.handleRawPcmPermission(
                rawCall1,
                true,
                (t) -> call1Ran.set(true),
                () -> call1Stale.set(true),
                () -> {}
            );
            Assert.assertFalse(call1Ran.get());
            Assert.assertTrue(call1Stale.get());
            Assert.assertTrue(rawActive.get());

            // Scenario C: mirror race — pending local speech permission is invalidated by stop -> stale microphonePermission does not stop active raw PCM #2!
            Object speechPending = new Object();
            Assert.assertFalse(controller.beginSpeech(speechPending, false, (t) -> {}));
            controller.stopAll(() -> {
                localActive.set(false);
                rawActive.set(false);
            });
            Object rawCall3 = new Object();
            Assert.assertTrue(controller.beginRawPcm(rawCall3, true, (token3) -> {
                Assert.assertTrue(controller.validateAndPreemptForRawPcm(token3, () -> localActive.set(false)));
                rawActive.set(true);
            }));
            AtomicBoolean staleSpeechRan = new AtomicBoolean(false);
            AtomicBoolean staleSpeechRejected = new AtomicBoolean(false);
            controller.handleSpeechPermission(
                speechPending,
                true,
                (t) -> staleSpeechRan.set(true),
                () -> staleSpeechRejected.set(true),
                () -> {}
            );
            Assert.assertFalse(staleSpeechRan.get());
            Assert.assertTrue(staleSpeechRejected.get());
            Assert.assertTrue(rawActive.get());
        } finally {
            pool.shutdownNow();
        }
    }

    private static void awaitLatch(CountDownLatch latch) {
        try {
            Assert.assertTrue(latch.await(5, TimeUnit.SECONDS));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new AssertionError(e);
        }
    }
}
