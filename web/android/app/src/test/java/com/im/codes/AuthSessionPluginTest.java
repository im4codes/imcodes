package com.im.codes;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

public class AuthSessionPluginTest {

    private static final class InMemoryAttemptStore implements AuthSessionPlugin.AttemptStore {
        AuthSessionPlugin.SavedAttempt pendingAttempt;
        AuthSessionPlugin.ColdCallbackResult coldCallback;

        @Override
        public void savePendingAttempt(
                String attemptId,
                String callbackScheme,
                String serverOrigin,
                long startedAtMs) {
            pendingAttempt = new AuthSessionPlugin.SavedAttempt(
                    attemptId,
                    callbackScheme,
                    serverOrigin,
                    startedAtMs);
        }

        @Override
        public AuthSessionPlugin.SavedAttempt loadPendingAttempt() {
            return pendingAttempt;
        }

        @Override
        public void clearPendingAttempt() {
            pendingAttempt = null;
        }

        @Override
        public void saveColdCallback(
                String url,
                String host,
                String callbackScheme,
                String serverOrigin,
                String attemptId,
                long receivedAtMs) {
            coldCallback = new AuthSessionPlugin.ColdCallbackResult(
                    url,
                    host,
                    callbackScheme,
                    serverOrigin,
                    attemptId,
                    receivedAtMs);
        }

        @Override
        public AuthSessionPlugin.ColdCallbackResult loadColdCallback() {
            return coldCallback;
        }

        @Override
        public void clearColdCallback() {
            coldCallback = null;
        }
    }

    private static final class RecordingCall implements AuthSessionPlugin.CallHandle {
        final List<String> resolved = new ArrayList<>();
        final List<String> rejectedCodes = new ArrayList<>();

        @Override
        public void resolveUrl(String url) {
            resolved.add(url);
        }

        @Override
        public void rejectError(String message, String code) {
            rejectedCodes.add(code);
        }
    }

    @Test
    public void coldLaunchAuthCallback_retainedAcrossRecreatedStateAndConsumedAtMostOnce() {
        InMemoryAttemptStore sharedPrefs = new InMemoryAttemptStore();
        long t0 = 1_000_000L;

        // Process 1 started auth against server origin
        Object originalOwner = new Object();
        AuthSessionPlugin.AuthSessionState originalProcess = new AuthSessionPlugin.AuthSessionState(sharedPrefs);
        RecordingCall originalCall = new RecordingCall();
        originalProcess.beginStart(
                originalOwner,
                originalCall,
                "https://code.example.com:443/api/auth/passkey/native?callback=imcodes%3A%2F%2Fauth",
                "imcodes",
                "attempt-cold-1",
                t0);

        // Process / Activity recreated with fresh AuthSessionState (pendingCall == null, before JS attaches)
        AuthSessionPlugin.AuthSessionState recreatedProcess = new AuthSessionPlugin.AuthSessionState(sharedPrefs);

        // Normal launcher ACTION_MAIN (null URI) and non-auth deep link must be ignored
        assertEquals(
                AuthSessionPlugin.HandleOutcome.IGNORED,
                recreatedProcess.handleIncomingUri(null, null, null, t0 + 500));
        assertEquals(
                AuthSessionPlugin.HandleOutcome.IGNORED,
                recreatedProcess.handleIncomingUri("imcodes://open/srv-1", "imcodes", "open", t0 + 600));
        assertNull(recreatedProcess.consumeColdCallback("auth", t0 + 700));

        // Initial imcodes://auth URI on recreated onCreate is retained even when pendingCall == null
        String cbUrl = "imcodes://auth?nonce=cold-nonce-xyz";
        assertEquals(
                AuthSessionPlugin.HandleOutcome.RETAINED_COLD,
                recreatedProcess.handleIncomingUri(cbUrl, "imcodes", "auth", t0 + 1_000));

        // Even after another fresh AuthSessionPlugin instance attaches (plugin-not-ready-during-onCreate simulation)
        AuthSessionPlugin.AuthSessionState latePlugin = new AuthSessionPlugin.AuthSessionState(sharedPrefs);
        assertNull(latePlugin.consumeColdCallback("password-setup", t0 + 1_100));

        AuthSessionPlugin.ColdCallbackResult consumed = latePlugin.consumeColdCallback("auth", t0 + 1_200);
        assertNotNull(consumed);
        assertEquals(cbUrl, consumed.url);
        assertEquals("https://code.example.com", consumed.serverOrigin);
        assertEquals("attempt-cold-1", consumed.attemptId);

        // Strictly at-most-once
        assertNull(latePlugin.consumeColdCallback("auth", t0 + 1_300));
    }

    @Test
    public void sameProcessActivityRecreation_detachesOldOwnerWithoutLosingSavedAttemptAndIgnoresDelayedOldTeardownAfterNewStart() {
        InMemoryAttemptStore store = new InMemoryAttemptStore();
        long t0 = 1_500_000L;
        AuthSessionPlugin.AuthSessionState sharedState = new AuthSessionPlugin.AuthSessionState(store);

        Object oldOwner = new Object();
        RecordingCall oldCall = new RecordingCall();
        sharedState.beginStart(
                oldOwner,
                oldCall,
                "https://code.example.com/api/auth/passkey/native",
                "imcodes",
                "att-same-proc-1",
                t0);
        AuthSessionPlugin.AuthSessionState.ResumeToken oldResumeToken = sharedState.captureResumeToken();
        assertNotNull(oldResumeToken);

        // Old Activity destroys while process stays alive: detaches old CallHandle & invalidates resume token
        // while keeping SavedAttempt intact for the recreated Activity.
        sharedState.detachOwner(oldOwner);
        sharedState.rejectIfResumeTokenMatches(
                oldResumeToken,
                "Authentication cancelled",
                AuthSessionPlugin.ERROR_USER_CANCELLED);
        assertEquals(0, oldCall.rejectedCodes.size());

        // Callback arrives on recreated Activity using the same sharedState
        String cbUrl = "imcodes://auth?nonce=same-proc-nonce";
        assertEquals(
                AuthSessionPlugin.HandleOutcome.RETAINED_COLD,
                sharedState.handleIncomingUri(cbUrl, "imcodes", "auth", t0 + 200));
        assertEquals(0, oldCall.resolved.size());

        // New LoginPage consumes retained callback once
        AuthSessionPlugin.ColdCallbackResult consumed = sharedState.consumeColdCallback("auth", t0 + 300);
        assertNotNull(consumed);
        assertEquals(cbUrl, consumed.url);
        assertEquals("https://code.example.com", consumed.serverOrigin);
        assertEquals("att-same-proc-1", consumed.attemptId);
        assertNull(sharedState.consumeColdCallback("auth", t0 + 350));

        // Control: new owner loads and starts call2 BEFORE delayed oldOwner teardown runs
        Object newOwner = new Object();
        sharedState.onOwnerLoaded(newOwner);
        RecordingCall newCall = new RecordingCall();
        sharedState.beginStart(
                newOwner,
                newCall,
                "https://code.example.com/api/auth/passkey/native",
                "imcodes",
                "att-same-proc-2",
                t0 + 400);
        // Delayed old owner teardown must not cancel or detach newOwner's pending call
        sharedState.detachOwner(oldOwner);
        assertEquals(
                AuthSessionPlugin.HandleOutcome.RESOLVED_WARM,
                sharedState.handleIncomingUri("imcodes://auth?nonce=new-warm", "imcodes", "auth", t0 + 500));
        assertEquals(1, newCall.resolved.size());
        assertEquals("imcodes://auth?nonce=new-warm", newCall.resolved.get(0));
    }

    @Test
    public void staleColdOrUnsolicitedCallbacks_neverResolveUnrelatedLaterStart() {
        InMemoryAttemptStore store = new InMemoryAttemptStore();
        long t0 = 2_000_000L;
        AuthSessionPlugin.AuthSessionState state = new AuthSessionPlugin.AuthSessionState(store);

        // Unsolicited imcodes://auth with no saved attempt must be ignored
        assertEquals(
                AuthSessionPlugin.HandleOutcome.IGNORED,
                state.handleIncomingUri("imcodes://auth?nonce=evil", "imcodes", "auth", t0));

        // Start 1 dies, cold callback retained
        Object owner1 = new Object();
        RecordingCall call1 = new RecordingCall();
        state.beginStart(owner1, call1, "https://a.example.com/api/auth/passkey/native", "imcodes", "att-1", t0);
        AuthSessionPlugin.AuthSessionState recreated = new AuthSessionPlugin.AuthSessionState(store);
        assertEquals(
                AuthSessionPlugin.HandleOutcome.RETAINED_COLD,
                recreated.handleIncomingUri("imcodes://auth?nonce=stale-1", "imcodes", "auth", t0 + 100));

        // User starts a new unrelated manual login before consuming old callback:
        // stale cold callback must be cleared and NOT resolve call2
        Object owner2 = new Object();
        RecordingCall call2 = new RecordingCall();
        recreated.beginStart(owner2, call2, "https://b.example.com/api/auth/passkey/native", "imcodes", "att-2", t0 + 200);
        assertEquals(0, call2.resolved.size());
        assertNull(recreated.consumeColdCallback("auth", t0 + 250));

        // Warm callback control resolves call2 cleanly
        assertEquals(
                AuthSessionPlugin.HandleOutcome.RESOLVED_WARM,
                recreated.handleIncomingUri("imcodes://auth?nonce=warm-2", "imcodes", "auth", t0 + 300));
        assertEquals(1, call2.resolved.size());
        assertEquals("imcodes://auth?nonce=warm-2", call2.resolved.get(0));
    }

    @Test
    public void overlappingStartAndPinnedResumeTimer_rejectsStaleCallOnly() {
        InMemoryAttemptStore store = new InMemoryAttemptStore();
        long t0 = 3_000_000L;
        AuthSessionPlugin.AuthSessionState state = new AuthSessionPlugin.AuthSessionState(store);
        Object owner = new Object();

        RecordingCall call1 = new RecordingCall();
        state.beginStart(owner, call1, "https://a.example.com/auth", "imcodes", "att-1", t0);
        AuthSessionPlugin.AuthSessionState.ResumeToken staleToken = state.captureResumeToken();
        assertNotNull(staleToken);

        RecordingCall call2 = new RecordingCall();
        state.beginStart(owner, call2, "https://a.example.com/auth", "imcodes", "att-2", t0 + 50);

        assertEquals(1, call1.rejectedCodes.size());
        assertEquals(AuthSessionPlugin.ERROR_USER_CANCELLED, call1.rejectedCodes.get(0));
        assertEquals(0, call2.rejectedCodes.size());

        // Stale handleOnResume timer firing for call1 must not reject call2
        state.rejectIfResumeTokenMatches(staleToken, "Authentication cancelled", AuthSessionPlugin.ERROR_USER_CANCELLED);
        assertEquals(0, call2.rejectedCodes.size());

        // Current token for call2 does reject call2 on user back press
        AuthSessionPlugin.AuthSessionState.ResumeToken token2 = state.captureResumeToken();
        assertNotNull(token2);
        state.rejectIfResumeTokenMatches(token2, "Authentication cancelled", AuthSessionPlugin.ERROR_USER_CANCELLED);
        assertEquals(1, call2.rejectedCodes.size());
    }
}
