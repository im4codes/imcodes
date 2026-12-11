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

    func testAudioSessionDeactivationPolicyClassifiesBusyAsDeactivatedAndOtherErrorsAsUncertain() {
        let busyCode = 560_030_580 // AVAudioSession.ErrorCode.isBusy ('!act')
        XCTAssertEqual(
            AudioSessionDeactivationPolicy.classify(
                error: NSError(domain: "AVAudioSessionErrorDomain", code: busyCode, userInfo: nil),
                isBusyCode: busyCode
            ),
            .deactivatedByBusy
        )
        XCTAssertEqual(
            AudioSessionDeactivationPolicy.classify(
                error: NSError(domain: NSOSStatusErrorDomain, code: busyCode, userInfo: nil),
                isBusyCode: busyCode
            ),
            .deactivatedByBusy
        )
        XCTAssertEqual(
            AudioSessionDeactivationPolicy.classify(
                error: NSError(domain: NSOSStatusErrorDomain, code: -50, userInfo: nil),
                isBusyCode: busyCode
            ),
            .uncertainNeedsConfirm
        )
    }

    func testAudioSessionDeactivationCoordinatorTreatsIsBusyAsInactiveSettlesImmediatelyWithoutRetriesOrWarmHoldAndRequiresNextActivation() {
        let queue = DispatchQueue(label: "test.streaming-speech.audio.busy-inactive")
        let busyCode = 560_030_580
        var hardwareActive = true
        var setActiveCalls: [Bool] = []
        var invalidateCalls = 0
        var settledCount = 0

        let coordinator = AudioSessionDeactivationCoordinator(
            queue: queue,
            warmHoldTimeout: 12.0,
            isBusyErrorCode: busyCode,
            deactivateSystemSession: {
                setActiveCalls.append(false)
                // Simulate Apple AVAudioSession IsBusy contract: throws isBusy while hardware session is actually deactivated.
                hardwareActive = false
                throw NSError(domain: "AVAudioSessionErrorDomain", code: busyCode, userInfo: nil)
            },
            onInvalidateEngine: {
                invalidateCalls += 1
            },
            hasInstalledTap: { false }
        )

        queue.sync {
            coordinator.markActivated()
            XCTAssertTrue(coordinator.audioSessionActive)

            // 1. Forced stop hits IsBusy after engine reset -> treated immediately as deactivated
            coordinator.stopCaptureAudio(
                deactivateSession: true,
                forceTeardown: true,
                allowWarmHold: false,
                removeTapIfNeeded: {},
                stopRunningEngine: {}
            )
            XCTAssertEqual(setActiveCalls, [false])
            XCTAssertFalse(hardwareActive)
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertFalse(coordinator.deactivationNeedsConfirm)
            XCTAssertFalse(coordinator.hasPendingWarmHold)
            XCTAssertFalse(coordinator.warmHoldScheduledForTesting)

            // Waiter / background lease settles immediately without waiting on delayed timers
            coordinator.onDeactivationSettled {
                settledCount += 1
            }
            XCTAssertEqual(settledCount, 1)

            // 2. Duplicate normal stop does not schedule 12s warm hold or repeat setActive(false)
            coordinator.stopCaptureAudio(
                deactivateSession: false,
                forceTeardown: false,
                allowWarmHold: true,
                removeTapIfNeeded: {},
                stopRunningEngine: {}
            )
            XCTAssertEqual(invalidateCalls, 1)
            XCTAssertEqual(setActiveCalls, [false])
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertFalse(coordinator.hasPendingWarmHold)
            XCTAssertFalse(coordinator.warmHoldScheduledForTesting)

            // 3. Next hold checks audioSessionActive -> false, so it must genuinely reactivate hardware before markActivated()
            XCTAssertFalse(coordinator.audioSessionActive)
            setActiveCalls.append(true)
            hardwareActive = true
            coordinator.markActivated()
            XCTAssertTrue(coordinator.audioSessionActive)
        }

        // Verify zero delayed setActive(false) retries fire after the new owner activated
        let afterWindow = expectation(description: "No delayed setActive(false) fires after new activation")
        queue.asyncAfter(deadline: .now() + 0.08) {
            afterWindow.fulfill()
        }
        wait(for: [afterWindow], timeout: 1.0)

        queue.sync {
            XCTAssertEqual(setActiveCalls, [false, true])
            XCTAssertTrue(hardwareActive)
            XCTAssertTrue(coordinator.audioSessionActive)
        }
    }

    func testAudioSessionDeactivationCoordinatorUncertainDeactivationErrorClearsActiveFlagAndReattemptsOnExplicitRelease() {
        let queue = DispatchQueue(label: "test.streaming-speech.audio.uncertain")
        let busyCode = 560_030_580
        var deactivateAttempts = 0

        let coordinator = AudioSessionDeactivationCoordinator(
            queue: queue,
            warmHoldTimeout: 12.0,
            isBusyErrorCode: busyCode,
            deactivateSystemSession: {
                deactivateAttempts += 1
                if deactivateAttempts == 1 {
                    throw NSError(domain: NSOSStatusErrorDomain, code: -50, userInfo: nil)
                }
            },
            onInvalidateEngine: {},
            hasInstalledTap: { false }
        )

        queue.sync {
            coordinator.markActivated()
            coordinator.stopCaptureAudio(
                deactivateSession: true,
                forceTeardown: true,
                allowWarmHold: false,
                removeTapIfNeeded: {},
                stopRunningEngine: {}
            )
            XCTAssertEqual(deactivateAttempts, 1)
            // Next owner cannot skip setActive(true), and uncertain state requires confirmation without warmHold
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertTrue(coordinator.deactivationNeedsConfirm)
            XCTAssertFalse(coordinator.hasPendingWarmHold)

            // Subsequent stop/release re-attempts deactivation and clears needsConfirm when it succeeds
            coordinator.stopCaptureAudio(
                deactivateSession: false,
                forceTeardown: false,
                allowWarmHold: true,
                removeTapIfNeeded: {},
                stopRunningEngine: {}
            )
            XCTAssertEqual(deactivateAttempts, 2)
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertFalse(coordinator.deactivationNeedsConfirm)
            XCTAssertFalse(coordinator.hasPendingWarmHold)
        }
    }

    func testStaleEngineInvalidationPolicyCoversPrewarmStoppedAndRouteChanges() {
        // No engine -> nothing to invalidate.
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldInvalidateExistingEngineOnCaptureStart(
                audioSessionWasActive: false,
                engineExists: false,
                tapInstalled: false,
                engineRunning: false,
                engineMarkedStale: false
            )
        )
        // Engine created while AVAudioSession was inactive (e.g. prewarm or after deactivation) -> must invalidate.
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldInvalidateExistingEngineOnCaptureStart(
                audioSessionWasActive: false,
                engineExists: true,
                tapInstalled: false,
                engineRunning: false,
                engineMarkedStale: false
            )
        )
        // Stopped engine across foreground warm-hold -> must invalidate before next capture.
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldInvalidateExistingEngineOnCaptureStart(
                audioSessionWasActive: true,
                engineExists: true,
                tapInstalled: false,
                engineRunning: false,
                engineMarkedStale: false
            )
        )
        // Engine marked stale by interruption / background notification -> must invalidate.
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldInvalidateExistingEngineOnCaptureStart(
                audioSessionWasActive: true,
                engineExists: true,
                tapInstalled: true,
                engineRunning: true,
                engineMarkedStale: true
            )
        )

        // Idle route change invalidates cached engine even while session is inactive; active healthy built-in tap skips self-echo override.
        XCTAssertTrue(
            BuiltInMicRoutePolicy.shouldInvalidateIdleEngineOnRouteChange(
                hasActiveTap: false,
                reasonRawValue: 3, // categoryChange
                routeChangedFromBuiltIn: false
            )
        )
        XCTAssertFalse(
            BuiltInMicRoutePolicy.shouldRestartActiveTapOnRouteChange(
                hasActiveTap: true,
                reasonRawValue: 4, // override self-echo
                routeChangedFromBuiltIn: false,
                formatChanged: false,
                engineRunning: true
            )
        )
        XCTAssertTrue(
            BuiltInMicRoutePolicy.shouldRestartActiveTapOnRouteChange(
                hasActiveTap: true,
                reasonRawValue: 4,
                routeChangedFromBuiltIn: true,
                formatChanged: false,
                engineRunning: true
            )
        )
        XCTAssertTrue(
            BuiltInMicRoutePolicy.shouldRestartActiveTapOnRouteChange(
                hasActiveTap: true,
                reasonRawValue: 6, // wakeFromSleep
                routeChangedFromBuiltIn: false,
                formatChanged: false,
                engineRunning: false
            )
        )
    }

    func testForegroundCaptureStopDeactivatesImmediatelyWithoutWarmHoldAndSupportsConsecutiveAndDuplicateStops() {
        let queue = DispatchQueue(label: "test.streaming-speech.audio.immediate-release")
        let busyCode = 560_030_580
        var hardwareActive = false
        var setActiveCalls: [Bool] = []
        var invalidateCalls = 0
        var stopEngineCalls = 0

        let coordinator = AudioSessionDeactivationCoordinator(
            queue: queue,
            warmHoldTimeout: 12.0,
            isBusyErrorCode: busyCode,
            deactivateSystemSession: {
                setActiveCalls.append(false)
                hardwareActive = false
            },
            onInvalidateEngine: {
                invalidateCalls += 1
            },
            hasInstalledTap: { false }
        )

        queue.sync {
            // 1. First recording: activate -> stop immediately with allowWarmHold=false -> must deactivate & destroy engine, zero warm hold.
            hardwareActive = true
            setActiveCalls.append(true)
            coordinator.markActivated()
            coordinator.stopCaptureAudio(
                deactivateSession: true,
                forceTeardown: true,
                allowWarmHold: false,
                removeTapIfNeeded: {},
                stopRunningEngine: { stopEngineCalls += 1 }
            )
            XCTAssertFalse(hardwareActive)
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertFalse(coordinator.hasPendingWarmHold)
            XCTAssertFalse(coordinator.warmHoldScheduledForTesting)
            XCTAssertEqual(invalidateCalls, 1)
            XCTAssertEqual(stopEngineCalls, 0)
            XCTAssertEqual(setActiveCalls, [true, false])

            // 2. Duplicate stop when already idle -> no extra deactivation, no warm hold.
            coordinator.stopCaptureAudio(
                deactivateSession: true,
                forceTeardown: true,
                allowWarmHold: false,
                removeTapIfNeeded: {},
                stopRunningEngine: { stopEngineCalls += 1 }
            )
            XCTAssertEqual(setActiveCalls, [true, false])
            XCTAssertFalse(coordinator.warmHoldScheduledForTesting)

            // 3. Second recording after full release -> reactivates cleanly and releases immediately on stop.
            XCTAssertFalse(coordinator.audioSessionActive)
            hardwareActive = true
            setActiveCalls.append(true)
            coordinator.markActivated()
            coordinator.stopCaptureAudio(
                deactivateSession: true,
                forceTeardown: true,
                allowWarmHold: false,
                removeTapIfNeeded: {},
                stopRunningEngine: { stopEngineCalls += 1 }
            )
            XCTAssertFalse(hardwareActive)
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertFalse(coordinator.hasPendingWarmHold)
            XCTAssertFalse(coordinator.warmHoldScheduledForTesting)
            XCTAssertEqual(setActiveCalls, [true, false, true, false])
            XCTAssertEqual(invalidateCalls, 3)
        }
    }

    func testVoiceCaptureStartupMetricsTracksMonotonicFirstAndAfterReleaseExcludingPromptsAndZeroFrames() {
        let metrics = VoiceCaptureStartupMetrics()
        metrics.beginAttempt(now: 10.0)
        metrics.excludePermissionPrompt(durationSeconds: 1.75)

        // All-zero buffers (stale RemoteIO) and empty buffers must NOT count as first valid frame.
        XCTAssertNil(metrics.noteTapSamples([], backend: "raw_pcm", now: 11.76))
        XCTAssertNil(metrics.noteTapSamples([0.0, 0.0, 0.0], backend: "raw_pcm", now: 11.78))

        // First valid non-zero frame computes net latency excluding prompt.
        let first = metrics.noteTapSamples([0.0, 0.004, -0.003], backend: "raw_pcm", now: 11.83)
        XCTAssertEqual(first?.seq, 1)
        XCTAssertEqual(first?.kind, .first)
        XCTAssertEqual(first?.hadPermissionPrompt, true)
        XCTAssertEqual(first?.excludedPromptMs ?? -1, 1750.0, accuracy: 0.01)
        XCTAssertEqual(first?.startupMs ?? -1, 80.0, accuracy: 0.01)
        XCTAssertNil(first?.releaseGapMs)

        // Subsequent tap frames in the same recording short-circuit with zero additional records.
        XCTAssertNil(metrics.noteTapSamples([0.1, -0.1], backend: "raw_pcm", now: 11.90))

        // Release and second recording -> records .afterRelease with exact gap.
        metrics.markCaptureReleased(now: 14.0)
        metrics.beginAttempt(now: 14.2)
        let second = metrics.noteTapSamples([0.02], backend: "asr", now: 14.265)
        XCTAssertEqual(second?.seq, 2)
        XCTAssertEqual(second?.kind, .afterRelease)
        XCTAssertEqual(second?.backend, "asr")
        XCTAssertEqual(second?.hadPermissionPrompt, false)
        XCTAssertEqual(second?.excludedPromptMs ?? -1, 0.0, accuracy: 0.01)
        XCTAssertEqual(second?.startupMs ?? -1, 65.0, accuracy: 0.01)
        XCTAssertEqual(second?.releaseGapMs ?? -1, 200.0, accuracy: 0.01)
        XCTAssertEqual(metrics.snapshotRecords().count, 2)
    }

    func testAudioCaptureTeardownPolicyProtectsTtsDuringAsrDecoderDrainAndIsolatesOwners() {
        // ASR stop() #1 already released hardware (activeMainOwner -> 0 -> sessionOwner = .tts when TTS started),
        // even though coordinator.hasActiveCapture is still true while ASR final decoder worker drains.
        // Repeated stop() passes capturedAsrOwner=0 -> MUST NOT deactivate active TTS.
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
                capturedAsrOwner: 0,
                sessionOwner: .tts,
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false
            )
        )
        // Stale ASR owner 1 cannot tear down newer ASR owner 2 or raw PCM owner 3.
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
                capturedAsrOwner: 1,
                sessionOwner: .asr(2),
                activeAsrTapOwner: 2,
                activeRawPcmTapOwner: nil,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false
            )
        )
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
                capturedAsrOwner: 1,
                sessionOwner: .rawPcm(3),
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: 3,
                isRawPcmCaptureActive: true,
                hasPendingRawPcmStart: false
            )
        )
        // Matching active ASR owner DOES stop & deactivate audio hardware immediately.
        XCTAssertTrue(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
                capturedAsrOwner: 2,
                sessionOwner: .asr(2),
                activeAsrTapOwner: 2,
                activeRawPcmTapOwner: nil,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false
            )
        )
        // Idle RawPCM stop(owner=0) MUST NOT disturb active TTS or ASR, and only stops when sessionOwner == .none & idle.
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .tts,
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: false
            )
        )
        XCTAssertTrue(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 4,
                sessionOwner: .rawPcm(4),
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: 4,
                hasPendingRawPcmStart: false
            )
        )
    }

    func testProvisionalRawPcmActivationInvalidatedDuringStartReleasesSessionWithoutTouchingNewerOwnerOrTts() {
        let controller = RawPcmStartController<NSObject>()
        let stream = RawPcmCaptureStream(dispatchMain: { $0() })
        let token1 = controller.beginStart(NSObject()).token
        let epoch1: UInt64 = 1

        // Stop arrives on main after provisional activate(.rawPcm(0), epoch1) but before beginNextSession.
        _ = controller.invalidateAndTakePending()
        let admittedOwner = stream.beginNextSession(captureToken: "tok-1") {
            controller.isExpected(token: token1)
        }
        XCTAssertNil(admittedOwner)

        // Same-epoch provisional .rawPcm(0) with no pending start/tap MUST deactivate instead of stranding the mic.
        XCTAssertTrue(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .rawPcm(0),
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: controller.hasPendingStart,
                capturedMetricsEpoch: epoch1,
                sessionHardwareEpoch: epoch1
            )
        )

        // Real active owner (.rawPcm(5)), TTS (.tts), pending newer start, or newer epoch MUST remain protected.
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .rawPcm(5),
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: 5,
                hasPendingRawPcmStart: false,
                capturedMetricsEpoch: epoch1,
                sessionHardwareEpoch: 2
            )
        )
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .rawPcm(0),
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: false,
                capturedMetricsEpoch: epoch1,
                sessionHardwareEpoch: 2
            )
        )
        _ = controller.beginStart(NSObject())
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .rawPcm(0),
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: controller.hasPendingStart,
                capturedMetricsEpoch: epoch1,
                sessionHardwareEpoch: epoch1
            )
        )
    }

    func testVoiceCaptureStartupMetricsIsolatesEpochsAgainstStaleReleaseAndCancel() {
        let metrics = VoiceCaptureStartupMetrics()
        metrics.beginAttempt(epoch: 1, now: 10.0)
        metrics.beginAttempt(epoch: 2, now: 20.0)

        // Stale epoch 1 callbacks arriving after epoch 2 started MUST be ignored.
        metrics.excludePermissionPrompt(durationSeconds: 3.0, epoch: 1)
        XCTAssertNil(metrics.noteTapSamples([0.5], backend: "asr", epoch: 1, now: 20.01))
        metrics.markCaptureReleased(epoch: 1, now: 20.02)
        metrics.cancelAttempt(epoch: 1)

        // Epoch 2 remains active and records cleanly with zero contamination from epoch 1.
        let rec = metrics.noteTapSamples([0.2, -0.2], backend: "raw_pcm", epoch: 2, now: 20.05)
        XCTAssertEqual(rec?.seq, 1)
        XCTAssertEqual(rec?.backend, "raw_pcm")
        XCTAssertEqual(rec?.hadPermissionPrompt, false)
        XCTAssertEqual(rec?.excludedPromptMs ?? -1, 0.0, accuracy: 0.01)
        XCTAssertEqual(rec?.startupMs ?? -1, 50.0, accuracy: 0.01)
    }

    func testZeroPcmRebuildCyclePreservesCaptureMetricsAndTokenUntilRealStop() {
        let queue = DispatchQueue(label: "test.zero-pcm-rebuild-metrics")
        var sessionActive = true
        let sessionCoordinator = AudioSessionDeactivationCoordinator(
            queue: queue,
            warmHoldTimeout: 12.0,
            isBusyErrorCode: 560_030_580,
            deactivateSystemSession: {
                sessionActive = false
            },
            onInvalidateEngine: {},
            hasInstalledTap: { false }
        )
        let metrics = VoiceCaptureStartupMetrics()
        let watchdog = ZeroPcmTapWatchdog(zeroSampleThreshold: 1, minimumZeroCallbacks: 1, maxRebuilds: 3)
        let epoch: UInt64 = 7
        var metricsTokenAlive = true
        var audioReleasedEvents = 0

        queue.sync {
            metrics.beginAttempt(epoch: epoch, now: 100.0)
            sessionCoordinator.markActivated()

            // First non-zero tap has NOT arrived yet; zero-PCM buffers trigger attempt 1 (no cycle) and attempt 2 (cycleSessionFirst = true).
            for attempt in 1...2 {
                let outcome = ZeroPcmRebuildCoordinator.executeRebuild(
                    owner: 1,
                    attempt: attempt,
                    watchdog: watchdog,
                    isStillActive: { true },
                    prepareEngineAndSession: { cycleSessionFirst in
                        if cycleSessionFirst {
                            let deactivationOutcome = sessionCoordinator.deactivateAudioSession()
                            // Internal zero-PCM cycle MUST preserve capture metrics & captureToken.
                            if AudioCaptureTeardownPolicy.shouldFinalizeCaptureReleaseOnDeactivation(
                                preserveCaptureAttemptMetrics: true,
                                deactivationOutcome: deactivationOutcome
                            ) {
                                metricsTokenAlive = false
                                metrics.markCaptureReleased(epoch: epoch, now: 100.05)
                                audioReleasedEvents += 1
                            }
                        }
                        sessionActive = true
                        sessionCoordinator.markActivated()
                    },
                    reinstallTap: {},
                    scheduleRetry: { _ in XCTFail("Unexpected retry") },
                    abortStaleCapture: { XCTFail("Unexpected abort") },
                    failActiveCapture: { detail in XCTFail("Unexpected fail: \(detail)") }
                )
                XCTAssertEqual(outcome, .rebuilt)
            }

            XCTAssertTrue(sessionActive)
            XCTAssertTrue(sessionCoordinator.audioSessionActive)
            XCTAssertTrue(metricsTokenAlive)
            XCTAssertEqual(audioReleasedEvents, 0)

            // Post-rebuild first non-zero tap frame MUST still emit .first for epoch 7.
            let rec = metrics.noteTapSamples([0.08, -0.05], backend: "asr", epoch: epoch, now: 100.12)
            XCTAssertEqual(rec?.seq, 1)
            XCTAssertEqual(rec?.kind, .first)
            XCTAssertEqual(rec?.startupMs ?? -1, 120.0, accuracy: 0.01)

            // Only real stop/deactivation (preserveCaptureAttemptMetrics = false) finalizes capture release once.
            let stopOutcome = sessionCoordinator.deactivateAudioSession()
            XCTAssertFalse(
                AudioCaptureTeardownPolicy.shouldFinalizeCaptureReleaseOnDeactivation(
                    preserveCaptureAttemptMetrics: false,
                    deactivationOutcome: .uncertainNeedsConfirm
                )
            )
            XCTAssertTrue(
                AudioCaptureTeardownPolicy.shouldFinalizeCaptureReleaseOnDeactivation(
                    preserveCaptureAttemptMetrics: false,
                    deactivationOutcome: stopOutcome
                )
            )
            metricsTokenAlive = false
            metrics.markCaptureReleased(epoch: epoch, now: 101.0)
            audioReleasedEvents += 1
            XCTAssertFalse(metricsTokenAlive)
            XCTAssertEqual(audioReleasedEvents, 1)
        }
    }
}
