package com.im.codes;

import org.junit.Test;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class FileTransferKeepAlivePluginTest {

    @Test
    public void stopInterleavedDuringStartSettlement_cannotRestoreKeepAliveActiveOrResumeTimers() throws Exception {
        FileTransferKeepAlivePlugin.KeepAliveCoordinator coordinator =
                new FileTransferKeepAlivePlugin.KeepAliveCoordinator();

        CountDownLatch enteredStart = new CountDownLatch(1);
        CountDownLatch releaseStart = new CountDownLatch(1);
        AtomicInteger startCalls = new AtomicInteger(0);
        AtomicInteger stopCalls = new AtomicInteger(0);
        AtomicInteger timerResumes = new AtomicInteger(0);
        AtomicBoolean uiResult = new AtomicBoolean(false);

        FileTransferKeepAlivePlugin.ForegroundServiceOps ops =
                new FileTransferKeepAlivePlugin.ForegroundServiceOps() {
                    @Override
                    public boolean start(String title, String text) {
                        startCalls.incrementAndGet();
                        enteredStart.countDown();
                        try {
                            releaseStart.await(2, TimeUnit.SECONDS);
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                        }
                        return true;
                    }

                    @Override
                    public void stop() {
                        stopCalls.incrementAndGet();
                    }
                };

        int gen = coordinator.beginStart();

        Thread uiThread = new Thread(() -> {
            boolean started = coordinator.completeStartOnUiThread(
                    gen,
                    "Uploading",
                    "Transferring",
                    ops,
                    () -> {
                        assertTrue("Timers may resume only while active lock is held", coordinator.isActive());
                        timerResumes.incrementAndGet();
                    });
            uiResult.set(started);
        }, "test-ui-thread");

        Thread pluginStopThread = new Thread(() -> coordinator.stop(ops), "test-plugin-stop-thread");

        uiThread.start();
        assertTrue("UI thread should enter ops.start()", enteredStart.await(2, TimeUnit.SECONDS));

        // Launch stop() on Capacitor plugin thread while start() is inside the critical section.
        pluginStopThread.start();
        long deadlineNs = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        while (pluginStopThread.getState() != Thread.State.BLOCKED && System.nanoTime() < deadlineNs) {
            Thread.sleep(5);
        }
        assertEquals("stop() must wait on shared lock rather than racing", Thread.State.BLOCKED, pluginStopThread.getState());

        releaseStart.countDown();
        uiThread.join(2_000);
        pluginStopThread.join(2_000);

        assertEquals(1, startCalls.get());
        assertEquals(1, stopCalls.get());
        assertFalse("keepAliveActive must remain false after interleaved stop()", coordinator.isActive());
        assertEquals(1, timerResumes.get());
        assertTrue(uiResult.get());
    }

    @Test
    public void stopBeforeUiTaskRuns_skipsForegroundServiceStartAndReturnsFalse() {
        FileTransferKeepAlivePlugin.KeepAliveCoordinator coordinator =
                new FileTransferKeepAlivePlugin.KeepAliveCoordinator();
        AtomicInteger startCalls = new AtomicInteger(0);
        AtomicInteger stopCalls = new AtomicInteger(0);
        AtomicInteger timerResumes = new AtomicInteger(0);

        FileTransferKeepAlivePlugin.ForegroundServiceOps ops =
                new FileTransferKeepAlivePlugin.ForegroundServiceOps() {
                    @Override
                    public boolean start(String title, String text) {
                        startCalls.incrementAndGet();
                        return true;
                    }

                    @Override
                    public void stop() {
                        stopCalls.incrementAndGet();
                    }
                };

        int gen = coordinator.beginStart();
        coordinator.stop(ops);

        boolean started = coordinator.completeStartOnUiThread(
                gen,
                "Uploading",
                "Transferring",
                ops,
                timerResumes::incrementAndGet);

        assertFalse(started);
        assertFalse(coordinator.isActive());
        assertEquals(0, startCalls.get());
        assertEquals(1, stopCalls.get());
        assertEquals(0, timerResumes.get());
    }

    @Test
    public void failedForegroundServiceStart_leavesActiveFalseAndDoesNotResumeTimers() {
        FileTransferKeepAlivePlugin.KeepAliveCoordinator coordinator =
                new FileTransferKeepAlivePlugin.KeepAliveCoordinator();
        AtomicInteger timerResumes = new AtomicInteger(0);

        FileTransferKeepAlivePlugin.ForegroundServiceOps failingOps =
                new FileTransferKeepAlivePlugin.ForegroundServiceOps() {
                    @Override
                    public boolean start(String title, String text) {
                        return false;
                    }

                    @Override
                    public void stop() {}
                };

        int gen = coordinator.beginStart();
        boolean started = coordinator.completeStartOnUiThread(
                gen,
                "Uploading",
                "Transferring",
                failingOps,
                timerResumes::incrementAndGet);

        assertFalse(started);
        assertFalse(coordinator.isActive());
        assertEquals(0, timerResumes.get());
    }
}
