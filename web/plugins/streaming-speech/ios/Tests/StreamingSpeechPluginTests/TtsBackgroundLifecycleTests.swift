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
}
