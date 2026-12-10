import XCTest
@testable import StreamingSpeechPlugin

final class TtsBackgroundLifecycleTests: XCTestCase {
    func testWillResignActiveAndDidEnterBackgroundPreserveActiveTtsWithoutDeactivatingOrWarmHold() {
        for event in [TtsLifecycleEvent.willResignActive, .didEnterBackground] {
            let ttsOnly = TtsBackgroundLifecyclePolicy.decide(
                event: event,
                isTtsActive: true,
                hasActiveCapture: false
            )
            XCTAssertEqual(
                ttsOnly,
                TtsLifecycleDecision(
                    shouldStopCapture: false,
                    shouldStopTts: false,
                    shouldDeactivateAudioSession: false,
                    shouldScheduleWarmHold: false
                )
            )

            let ttsWithSttRace = TtsBackgroundLifecyclePolicy.decide(
                event: event,
                isTtsActive: true,
                hasActiveCapture: true
            )
            XCTAssertEqual(
                ttsWithSttRace,
                TtsLifecycleDecision(
                    shouldStopCapture: true,
                    shouldStopTts: false,
                    shouldDeactivateAudioSession: false,
                    shouldScheduleWarmHold: false
                )
            )
        }
    }

    func testWillResignActiveAndDidEnterBackgroundStopCaptureAndDeactivateWhenTtsInactive() {
        for event in [TtsLifecycleEvent.willResignActive, .didEnterBackground] {
            for hasCapture in [false, true] {
                let decision = TtsBackgroundLifecyclePolicy.decide(
                    event: event,
                    isTtsActive: false,
                    hasActiveCapture: hasCapture
                )
                XCTAssertEqual(
                    decision,
                    TtsLifecycleDecision(
                        shouldStopCapture: true,
                        shouldStopTts: false,
                        shouldDeactivateAudioSession: true,
                        shouldScheduleWarmHold: false
                    )
                )
            }
        }
    }

    func testAudioSessionInterruptionBeganStopsCaptureAndTtsAndDeactivatesSession() {
        let withTts = TtsBackgroundLifecyclePolicy.decide(
            event: .audioSessionInterruptionBegan,
            isTtsActive: true,
            hasActiveCapture: false
        )
        XCTAssertEqual(
            withTts,
            TtsLifecycleDecision(
                shouldStopCapture: true,
                shouldStopTts: true,
                shouldDeactivateAudioSession: true,
                shouldScheduleWarmHold: false
            )
        )

        let ended = TtsBackgroundLifecyclePolicy.decide(
            event: .audioSessionInterruptionEnded,
            isTtsActive: true,
            hasActiveCapture: false
        )
        XCTAssertEqual(
            ended,
            TtsLifecycleDecision(
                shouldStopCapture: false,
                shouldStopTts: false,
                shouldDeactivateAudioSession: false,
                shouldScheduleWarmHold: false
            )
        )
    }

    func testRouteChangeOldDeviceUnavailableStopsActiveTtsOnly() {
        XCTAssertTrue(TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(reasonRawValue: 2, isTtsActive: true))
        XCTAssertFalse(TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(reasonRawValue: 2, isTtsActive: false))
        XCTAssertFalse(TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(reasonRawValue: 1, isTtsActive: true))
    }

    func testAudioSessionReleasePolicyDefersOnlyOnNaturalFinishAndReleasesImmediatelyOtherwise() {
        XCTAssertEqual(
            TtsAudioSessionReleasePolicy.decide(reason: .naturalFinish),
            .deferRelease(delaySeconds: TtsAudioSessionReleasePolicy.interSegmentGraceSeconds)
        )
        XCTAssertGreaterThan(TtsAudioSessionReleasePolicy.interSegmentGraceSeconds, 0)
        XCTAssertLessThanOrEqual(TtsAudioSessionReleasePolicy.interSegmentGraceSeconds, 2.0)

        let immediateReasons: [TtsPlaybackStopReason] = [
            .explicitStop,
            .cancelled,
            .audioSessionInterruption,
            .playbackError,
            .capturePreempted,
        ]
        for reason in immediateReasons {
            XCTAssertEqual(
                TtsAudioSessionReleasePolicy.decide(reason: reason),
                .releaseImmediately,
                "Expected immediate release for \(reason)"
            )
        }
    }

    func testAudioPayloadValidatorRejectsEmptyInvalidAndOversizedBase64AndAcceptsValidBytes() {
        XCTAssertEqual(TtsAudioPayloadValidator.decodeBase64Audio(nil), .failure(.empty))
        XCTAssertEqual(TtsAudioPayloadValidator.decodeBase64Audio("   \n "), .failure(.empty))
        XCTAssertEqual(TtsAudioPayloadValidator.decodeBase64Audio("not!valid!base64"), .failure(.invalidBase64))

        let oversizedEncodedCount = ((TtsAudioPayloadValidator.maxDecodedBytes + 2) / 3) * 4 + 1028
        let oversized = String(repeating: "A", count: oversizedEncodedCount)
        XCTAssertEqual(
            TtsAudioPayloadValidator.decodeBase64Audio(oversized),
            .failure(.tooLarge(maxBytes: TtsAudioPayloadValidator.maxDecodedBytes))
        )

        let sample = Data([0x49, 0x44, 0x33, 0x03]) // ID3 header bytes
        XCTAssertEqual(
            TtsAudioPayloadValidator.decodeBase64Audio(sample.base64EncodedString()),
            .success(sample)
        )
    }

    func testInterSegmentGraceWindowPreservesAudioSessionOnBackgroundAndExpiresOrCancelsCleanly() {
        var tracker = TtsInterSegmentGraceTracker()
        let start = Date(timeIntervalSince1970: 1_000)

        // Sequence A: finish -> background/lock -> next segment arrives before 1.5s deadline
        let tokenA = tracker.arm(at: start, externalUtteranceId: "tts-1-1")
        let originalDeadline = tracker.deadline
        XCTAssertNotNil(originalDeadline)
        XCTAssertEqual(tracker.externalUtteranceId, "tts-1-1")

        let duringBg = start.addingTimeInterval(0.4)
        XCTAssertTrue(tracker.isActive(at: duringBg))
        let bgDecision = TtsBackgroundLifecyclePolicy.decide(
            event: .didEnterBackground,
            isTtsActive: false,
            hasActiveCapture: false,
            hasPendingInterSegmentGrace: tracker.isActive(at: duringBg)
        )
        XCTAssertEqual(
            bgDecision,
            TtsLifecycleDecision(
                shouldStopCapture: false,
                shouldStopTts: false,
                shouldDeactivateAudioSession: false,
                shouldScheduleWarmHold: false
            )
        )
        XCTAssertEqual(tracker.deadline, originalDeadline, "Backgrounding must not reset or clear original grace deadline")

        // Next segment arrives within 1.5s -> clears grace and invalidates prior timer token
        tracker.clear()
        XCTAssertNil(tracker.externalUtteranceId)
        XCTAssertFalse(tracker.isActive(at: duringBg.addingTimeInterval(0.05)))
        XCTAssertFalse(tracker.expireIfMatching(token: tokenA))

        // Sequence B: finish -> background/lock -> no next segment -> expires at original deadline
        let tokenB = tracker.arm(at: start, externalUtteranceId: "tts-1-2")
        XCTAssertTrue(tracker.isActive(at: start.addingTimeInterval(1.49)))
        XCTAssertFalse(tracker.isActive(at: start.addingTimeInterval(1.5)))
        XCTAssertNil(tracker.externalUtteranceId)
        let tokenB2 = tracker.arm(at: start, externalUtteranceId: "tts-1-3")
        XCTAssertTrue(tracker.expireIfMatching(token: tokenB2))
        XCTAssertNil(tracker.deadline)
        XCTAssertNil(tracker.externalUtteranceId)
        XCTAssertNotEqual(tokenB, tokenB2)

        // Sequence C: interruption OR headphone unplug during inter-segment grace stops/notifies and releases immediately
        _ = tracker.arm(at: start, externalUtteranceId: "tts-2-1")
        let interruptInGrace = TtsBackgroundLifecyclePolicy.decide(
            event: .audioSessionInterruptionBegan,
            isTtsActive: false,
            hasActiveCapture: false,
            hasPendingInterSegmentGrace: true
        )
        XCTAssertTrue(interruptInGrace.shouldStopTts)
        XCTAssertTrue(interruptInGrace.shouldDeactivateAudioSession)
        XCTAssertTrue(
            TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(
                reasonRawValue: 2,
                isTtsActive: false,
                hasPendingInterSegmentGrace: true
            )
        )
    }

    func testCaptureStartErrorDeactivatesAudioSessionOnlyWhenIdleAndNoCaptureRemains() {
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldDeactivateAudioSessionOnStartError(
                activeMainOwner: 0,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false,
                isTtsActive: false,
                hasPendingTtsGrace: false
            )
        )
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldDeactivateAudioSessionOnStartError(
                activeMainOwner: 1,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false,
                isTtsActive: false,
                hasPendingTtsGrace: false
            )
        )
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldDeactivateAudioSessionOnStartError(
                activeMainOwner: 0,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false,
                isTtsActive: true,
                hasPendingTtsGrace: false
            )
        )
    }

    func testPlaybackInterruptionGuardRejectsReplayedInterruptedMessageAndAdmitsNewPlaybackId() {
        var tracker = TtsInterSegmentGraceTracker()
        let t0 = Date(timeIntervalSince1970: 3_000)
        _ = tracker.arm(at: t0, externalPlaybackId: "tts-msg-1", externalUtteranceId: "tts-1-1")
        XCTAssertEqual(tracker.externalPlaybackId, "tts-msg-1")
        XCTAssertEqual(tracker.externalUtteranceId, "tts-1-1")

        var guardState = TtsPlaybackInterruptionGuard()
        XCTAssertTrue(guardState.admitStart(playbackId: "tts-msg-1"))

        guardState.markInterrupted(playbackId: tracker.externalPlaybackId)
        tracker.clear()
        XCTAssertNil(tracker.externalPlaybackId)

        // Subsequent segments of the already-interrupted playbackId must be rejected on admission.
        XCTAssertFalse(guardState.admitStart(playbackId: "tts-msg-1"))
        XCTAssertFalse(guardState.admitStart(playbackId: "tts-msg-1"))

        // A genuinely new message playbackId must be admitted and clears the old block.
        XCTAssertTrue(guardState.admitStart(playbackId: "tts-msg-2"))
        XCTAssertTrue(guardState.admitStart(playbackId: "tts-msg-1"))

        // Legacy calls without playbackId clear any prior block without deadlocking.
        guardState.markInterrupted(playbackId: "tts-msg-2")
        XCTAssertTrue(guardState.admitStart(playbackId: nil))
        XCTAssertTrue(guardState.admitStart(playbackId: "tts-msg-2"))
    }

    func testCaptureStopWithDeactivateSessionAlwaysForcesEngineInvalidation() {
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldInvalidateEngineOnCaptureStop(
                deactivateSession: true,
                forceTeardown: false
            )
        )
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldInvalidateEngineOnCaptureStop(
                deactivateSession: false,
                forceTeardown: true
            )
        )
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldInvalidateEngineOnCaptureStop(
                deactivateSession: false,
                forceTeardown: false
            )
        )
    }

    func testAudioSessionDeactivationRetryPolicyRetriesOnlyBusyUpToBudget() {
        let busyCode = 560_030_580 // AVAudioSession.ErrorCode.isBusy ('!act')
        XCTAssertTrue(
            AudioSessionDeactivationRetryPolicy.shouldRetry(
                errorCode: busyCode,
                isBusyCode: busyCode,
                attemptIndex: 0
            )
        )
        XCTAssertEqual(AudioSessionDeactivationRetryPolicy.retryDelaySeconds(attemptIndex: 0), 0.04)
        XCTAssertTrue(
            AudioSessionDeactivationRetryPolicy.shouldRetry(
                errorCode: busyCode,
                isBusyCode: busyCode,
                attemptIndex: 2
            )
        )
        XCTAssertFalse(
            AudioSessionDeactivationRetryPolicy.shouldRetry(
                errorCode: busyCode,
                isBusyCode: busyCode,
                attemptIndex: 3
            )
        )
        XCTAssertFalse(
            AudioSessionDeactivationRetryPolicy.shouldRetry(
                errorCode: -50,
                isBusyCode: busyCode,
                attemptIndex: 0
            )
        )
    }
}
