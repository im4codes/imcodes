package com.imcodes.speech;

import androidx.lifecycle.Lifecycle;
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

        Assert.assertEquals(0L, gate.consumePermissionCallback(staleCall));
        Assert.assertFalse(gate.isAttemptValid(token2));

        long consumed = gate.consumePermissionCallback(activeCall);
        Assert.assertEquals(token3, consumed);
        Assert.assertTrue(gate.isAttemptValid(consumed));

        // Re-cleaning previous attempts keeps the active attempt valid, while a later stop invalidates it too.
        gate.invalidateExcept(consumed);
        Assert.assertTrue(gate.isAttemptValid(consumed));
        gate.invalidateAll();
        Assert.assertFalse(gate.isAttemptValid(consumed));
    }
}
