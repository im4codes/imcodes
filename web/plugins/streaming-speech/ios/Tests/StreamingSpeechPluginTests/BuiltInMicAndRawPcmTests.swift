import AVFoundation
import XCTest
@testable import StreamingSpeechPlugin

final class BuiltInMicAndRawPcmTests: XCTestCase {
    private func assertSingleFinalDecode(
        _ decodedInputs: [[Float]],
        preserves pcm: [Float],
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        XCTAssertEqual(decodedInputs.count, 1, "Expected one final decode", file: file, line: line)
        guard let decoded = decodedInputs.last else { return }

        // A final decode appends 200ms of silence at 16kHz, exactly once.
        // These finite fixtures are below the soft limiter knee, so the
        // unity-gain speech processing must preserve every original sample.
        XCTAssertEqual(decoded.count, pcm.count + 3_200, file: file, line: line)
        XCTAssertEqual(Array(decoded.prefix(pcm.count)), pcm, "PCM prefix must be unchanged and in order", file: file, line: line)
        XCTAssertTrue(decoded.dropFirst(pcm.count).allSatisfy { $0 == 0 }, "Final padding must be entirely silent", file: file, line: line)
    }

    func testBuiltInMicRoutePolicyPrefersBuiltInMicOverHeadsetAndBluetooth() {
        let inputs = [
            AudioInputCandidate(uid: "bt-hfp-airpods", portType: "BluetoothHFP"),
            AudioInputCandidate(uid: "wired-headset", portType: "HeadsetMic"),
            AudioInputCandidate(uid: "iphone-bottom-mic", portType: BuiltInMicRoutePolicy.builtInMicPortType),
        ]

        XCTAssertEqual(
            BuiltInMicRoutePolicy.selectPreferredBuiltInMicUid(inputs: inputs, currentPreferredUid: "bt-hfp-airpods"),
            "iphone-bottom-mic"
        )
        XCTAssertNil(
            BuiltInMicRoutePolicy.selectPreferredBuiltInMicUid(inputs: inputs, currentPreferredUid: "iphone-bottom-mic")
        )
        XCTAssertNil(
            BuiltInMicRoutePolicy.selectPreferredBuiltInMicUid(
                inputs: [AudioInputCandidate(uid: "bt-hfp-airpods", portType: "BluetoothHFP")],
                currentPreferredUid: nil
            )
        )
    }

    func testBuiltInMicRoutePolicyReenforcesOnActiveOrWarmHoldSession() {
        XCTAssertTrue(BuiltInMicRoutePolicy.shouldReenforceOnRouteChange(hasActiveCapture: true, hasActiveRawPcmCapture: false, audioSessionActive: false))
        XCTAssertTrue(BuiltInMicRoutePolicy.shouldReenforceOnRouteChange(hasActiveCapture: false, hasActiveRawPcmCapture: true, audioSessionActive: false))
        XCTAssertTrue(BuiltInMicRoutePolicy.shouldReenforceOnRouteChange(hasActiveCapture: false, hasActiveRawPcmCapture: false, audioSessionActive: true))
        XCTAssertFalse(BuiltInMicRoutePolicy.shouldReenforceOnRouteChange(hasActiveCapture: false, hasActiveRawPcmCapture: false, audioSessionActive: false))

        XCTAssertTrue(BuiltInMicRoutePolicy.shouldInvalidateEngineOnRouteChange(reasonRawValue: 1, routeChangedFromBuiltIn: false))
        XCTAssertTrue(BuiltInMicRoutePolicy.shouldInvalidateEngineOnRouteChange(reasonRawValue: 2, routeChangedFromBuiltIn: false))
        XCTAssertTrue(BuiltInMicRoutePolicy.shouldInvalidateEngineOnRouteChange(reasonRawValue: 0, routeChangedFromBuiltIn: true))
        XCTAssertFalse(BuiltInMicRoutePolicy.shouldInvalidateEngineOnRouteChange(reasonRawValue: 0, routeChangedFromBuiltIn: false))

        // Input port UID switching (including nil -> builtInMic after session activation) must restart tap even when formatChanged == false
        XCTAssertTrue(BuiltInMicRoutePolicy.didInputPortChange(cachedInputUid: nil, currentInputUid: "built-in-mic"))
        XCTAssertTrue(BuiltInMicRoutePolicy.didInputPortChange(cachedInputUid: "bt-hfp", currentInputUid: "built-in-mic"))
        XCTAssertFalse(BuiltInMicRoutePolicy.didInputPortChange(cachedInputUid: "built-in-mic", currentInputUid: "built-in-mic"))
        XCTAssertFalse(BuiltInMicRoutePolicy.didInputPortChange(cachedInputUid: nil, currentInputUid: nil))
        XCTAssertTrue(BuiltInMicRoutePolicy.shouldRestartActiveTapOnRouteChange(
            hasActiveTap: true,
            reasonRawValue: 3, // categoryChange
            routeChangedFromBuiltIn: false,
            formatChanged: false,
            engineRunning: true,
            inputPortChanged: true
        ))
        XCTAssertFalse(BuiltInMicRoutePolicy.shouldRestartActiveTapOnRouteChange(
            hasActiveTap: true,
            reasonRawValue: 3,
            routeChangedFromBuiltIn: false,
            formatChanged: false,
            engineRunning: true,
            inputPortChanged: false
        ))
    }

    func testRawPcmChunkEncoderChunks1600SamplesIntoLittleEndianInt16Base64AndFlushesTail() {
        let encoder = RawPcmChunkEncoder()
        XCTAssertTrue(encoder.append(samples: Array(repeating: 0.25, count: 1000)).isEmpty)

        let emitted = encoder.append(samples: Array(repeating: -0.5, count: 800))
        XCTAssertEqual(emitted.count, 1)
        let chunkData = Data(base64Encoded: emitted[0].pcmBase64)
        XCTAssertEqual(chunkData?.count, RawPcmChunkEncoder.targetChunkSamples * 2)
        if let chunkData = chunkData {
            let firstSample = Int16(bitPattern: UInt16(chunkData[0]) | (UInt16(chunkData[1]) << 8))
            let sample1000 = Int16(bitPattern: UInt16(chunkData[1000 * 2]) | (UInt16(chunkData[1000 * 2 + 1]) << 8))
            XCTAssertEqual(firstSample, 8192)
            XCTAssertEqual(sample1000, -16384)
        }
        XCTAssertGreaterThan(emitted[0].level, 0.5)

        let tail = encoder.flush()
        XCTAssertNotNil(tail)
        XCTAssertEqual(Data(base64Encoded: tail!.pcmBase64)?.count, 200 * 2)
        XCTAssertNil(encoder.flush())
    }

    func testStreamingSpeechPcmCodecDecodesLittleEndianInt16AndRejectsInvalidBase64() {
        let samples: [Int16] = [0, 16384, -16384, Int16.max, Int16.min]
        var data = Data(capacity: samples.count * 2)
        for sample in samples {
            var le = sample.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        let decoded = StreamingSpeechPcmCodec.decodePcm16Base64(data.base64EncodedString())
        XCTAssertNotNil(decoded)
        XCTAssertEqual(decoded!.count, samples.count)
        XCTAssertEqual(decoded![0], 0.0, accuracy: 1e-6)
        XCTAssertEqual(decoded![1], 0.5, accuracy: 1e-5)
        XCTAssertEqual(decoded![2], -0.5, accuracy: 1e-5)
        XCTAssertNil(StreamingSpeechPcmCodec.decodePcm16Base64("not-valid-base64!"))
        XCTAssertNil(StreamingSpeechPcmCodec.decodePcm16Base64(Data([0x01, 0x02, 0x03]).base64EncodedString()))
    }

    func testSpeechCoordinatorPrefillPreservesInitialPcmOrderWithoutWarmupClipping() {
        var events: [SpeechCoordinator.Event] = []
        let coordinator = SpeechCoordinator(
            worker: DispatchQueue(label: "test.worker"),
            emitQueue: DispatchQueue(label: "test.emit")
        ) { events.append($0) }

        let decodedBatchesLock = NSLock()
        var capturedDecodes: [[Float]] = []
        let initial = (0..<1600).map { Float($0 + 1) * 0.0001 }
        let live = (0..<800).map { Float(2000 + $0) * 0.0001 }

        let owner = coordinator.beginStart(
            warmupSamples: 0,
            makeDecode: {
                SpeechCoordinator.Decoder(
                    decode: { samples, prefixTokens, _ in
                        decodedBatchesLock.lock()
                        capturedDecodes.append(samples)
                        decodedBatchesLock.unlock()
                        return ("hello world", prefixTokens)
                    },
                    rollbackPrefix: { prefix, _ in prefix }
                )
            },
            onStartReady: {},
            onSetupFailureTeardown: {}
        )

        coordinator.offerSamples(initial, owner: owner, onOverloadTeardown: {})
        coordinator.offerSamples(live, owner: owner, onOverloadTeardown: {})

        let stopExp = expectation(description: "stop completes")
        coordinator.endCapture(stopCompletion: { error in
            XCTAssertNil(error)
            stopExp.fulfill()
        }, stopAudio: {})
        wait(for: [stopExp], timeout: 5.0)

        decodedBatchesLock.lock()
        let decodedInputs = capturedDecodes
        decodedBatchesLock.unlock()

        // No 320-sample warmup clipping; all initial + live samples are in
        // order before the final decoder-only silence.
        assertSingleFinalDecode(decodedInputs, preserves: initial + live)
        XCTAssertTrue(events.contains(.final("hello world")))
    }

    func testStreamingSpeechPcmCodecTranscribeOfflineSamplesFeedsChunksAndFinalTail() throws {
        var decodedInputs: [[Float]] = []
        let totalSamples = 20_000
        let pcm = (0..<totalSamples).map { Float(sin(Double($0) * 0.05)) * 0.2 }

        let text = try StreamingSpeechPcmCodec.transcribeOfflineSamples(
            pcm,
            rollbackPrefix: { tokens, _ in tokens },
            decode: { samples, prefix in
                decodedInputs.append(samples)
                return ("transcribed prefill", prefix)
            },
            shouldContinue: { true }
        )

        XCTAssertEqual(text, "transcribed prefill")
        assertSingleFinalDecode(decodedInputs, preserves: pcm)
    }

    func testRawPcmStartControllerRetainsCallAcrossOwnershipTakeAndPreventsDoubleSettle() {
        final class FakeCapCall {
            var resolveCount = 0
            var rejectMessages: [String] = []
            func resolve() { resolveCount += 1 }
            func reject(_ msg: String) { rejectMessages.append(msg) }
        }

        let controller = RawPcmStartController<FakeCapCall>()
        var settledCall: FakeCapCall? = {
            var externalCall: FakeCapCall? = FakeCapCall()
            weak var weakRef = externalCall
            let (token, superseded) = controller.beginStart(externalCall!)
            XCTAssertNil(superseded)
            XCTAssertTrue(controller.hasPendingStart)
            XCTAssertTrue(controller.isExpected(token: token))

            // Drop the caller's local ref just like Capacitor returning from @objc startRawPcmCapture.
            externalCall = nil
            XCTAssertNotNil(weakRef)

            // Consuming ownership clears internal state first, yet strong return value keeps call alive.
            let taken = controller.takePendingIfCurrent(token: token)
            XCTAssertFalse(controller.hasPendingStart)
            XCTAssertFalse(controller.isExpected(token: token))
            XCTAssertNotNil(taken)
            XCTAssertNotNil(weakRef)

            // Duplicate settle attempt must return nil.
            XCTAssertNil(controller.takePendingIfCurrent(token: token))
            XCTAssertNil(controller.invalidateAndTakePending())
            taken?.resolve()
            return taken
        }()

        XCTAssertEqual(settledCall?.resolveCount, 1)
        XCTAssertEqual(settledCall?.rejectMessages, [])
        settledCall = nil
    }

    func testRawPcmStartControllerInvalidatesInFlightStartOnConcurrentStopOrSupersede() {
        final class FakeCapCall {
            var resolved = 0
            var rejected: [String] = []
        }

        let controller = RawPcmStartController<FakeCapCall>()
        let call1 = FakeCapCall()
        let (token1, sup1) = controller.beginStart(call1)
        XCTAssertNil(sup1)

        // Concurrent stop invalidates token1 synchronously before audioQueue installs tap.
        let cancelled = controller.invalidateAndTakePending()
        XCTAssertTrue(cancelled === call1)
        cancelled?.rejected.append("Raw PCM capture stopped before ready")
        XCTAssertFalse(controller.isExpected(token: token1))
        XCTAssertNil(controller.takePendingIfCurrent(token: token1))

        // Superseding an active pending start returns prior call once and invalidates its token.
        let call2 = FakeCapCall()
        let (token2, sup2) = controller.beginStart(call2)
        XCTAssertNil(sup2)
        let call3 = FakeCapCall()
        let (token3, sup3) = controller.beginStart(call3)
        XCTAssertTrue(sup3 === call2)
        XCTAssertFalse(controller.isExpected(token: token2))
        XCTAssertTrue(controller.isExpected(token: token3))
        XCTAssertNil(controller.takePendingIfCurrent(token: token2))
        XCTAssertTrue(controller.takePendingIfCurrent(token: token3) === call3)
    }

    func testExpiredRawPcmSuccessOrErrorCannotReleaseNewerTapOrPhoneCaptureOccupancy() {
        final class FakeCapCall {
            var resolved = 0
            var rejected: [String] = []
        }

        let controller = RawPcmStartController<FakeCapCall>()

        // Round-trip race: start(A) installs tap A on audioQueue and queues completion to main.
        // Before A's main completion runs: stop(A) invalidates A, then start(B) begins on main
        // and runs on audioQueue after stop(A), installing tap B (ownerB) with rawPcmActiveOwner = ownerB.
        let callA = FakeCapCall()
        let (tokenA, _) = controller.beginStart(callA)
        let ownerA: UInt64 = 1

        var activeRawPcmTapOwner: UInt64? = ownerA
        var activeAsrTapOwner: UInt64? = nil
        var rawPcmActiveOwner: UInt64 = ownerA
        var phoneCaptureActive = true

        // stop(A) runs on main then audioQueue.
        let cancelledA = controller.invalidateAndTakePending()
        XCTAssertTrue(cancelledA === callA)
        cancelledA?.rejected.append("Raw PCM capture stopped before ready")
        rawPcmActiveOwner = 0
        activeRawPcmTapOwner = nil

        // start(B) runs on main then audioQueue, installing tap B (raw PCM, so activeAsrTapOwner == nil).
        let callB = FakeCapCall()
        let (tokenB, _) = controller.beginStart(callB)
        let ownerB: UInt64 = 2
        rawPcmActiveOwner = ownerB
        activeRawPcmTapOwner = ownerB
        phoneCaptureActive = true

        // 1) Expired main success callback for A runs: takePendingIfCurrent(tokenA) returns nil,
        // so A MUST NOT clear B's rawPcmActiveOwner or enqueue audioQueue teardown against B's tap.
        XCTAssertNil(controller.takePendingIfCurrent(token: tokenA))
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldRollbackTapOnAudioQueue(
                expectedOwner: ownerA,
                activeRawPcmTapOwner: activeRawPcmTapOwner,
                activeAsrTapOwner: activeAsrTapOwner
            )
        )
        XCTAssertEqual(rawPcmActiveOwner, ownerB)
        XCTAssertEqual(activeRawPcmTapOwner, ownerB)
        XCTAssertTrue(phoneCaptureActive)
        XCTAssertTrue(controller.isExpected(token: tokenB))

        // B settles normally on main.
        let settledB = controller.takePendingIfCurrent(token: tokenB)
        settledB?.resolved += 1
        XCTAssertEqual(callB.resolved, 1)

        // 2) Expired error callback for A (e.g., permission/engine error) arriving after stop(A)+start(C)
        // while C is still starting on audioQueue (rawPcmActiveOwner == 0, activeMainOwner == 0):
        // A cannot consume C's pending token, so A MUST NOT release SharedSpeechRecognizerStore phoneCaptureActive.
        let callExpired = FakeCapCall()
        let (tokenExpired, _) = controller.beginStart(callExpired)
        _ = controller.invalidateAndTakePending()
        let callC = FakeCapCall()
        let (tokenC, _) = controller.beginStart(callC)
        rawPcmActiveOwner = 0
        let consumedExpired = controller.takePendingIfCurrent(token: tokenExpired)
        XCTAssertNil(consumedExpired)
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldReleasePhoneCaptureOnError(
                consumedPendingStart: consumedExpired != nil,
                activeMainOwner: 0,
                isRawPcmCaptureActive: rawPcmActiveOwner != 0,
                hasPendingRawPcmStart: controller.hasPendingStart
            )
        )
        // Whereas if C itself fails and consumes tokenC with no other owners active, occupancy releases cleanly.
        let consumedC = controller.takePendingIfCurrent(token: tokenC)
        XCTAssertTrue(consumedC === callC)
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldReleasePhoneCaptureOnError(
                consumedPendingStart: consumedC != nil,
                activeMainOwner: 0,
                isRawPcmCaptureActive: rawPcmActiveOwner != 0,
                hasPendingRawPcmStart: controller.hasPendingStart
            )
        )
        _ = activeAsrTapOwner
    }

    func testRawPcmChunkEncoderFlushPreservesPartialTailWithoutDroppingOnResetOrder() {
        let encoder = RawPcmChunkEncoder()
        let first = encoder.append(samples: Array(repeating: 0.1, count: RawPcmChunkEncoder.targetChunkSamples))
        XCTAssertEqual(first.count, 1)
        let pendingPartial = encoder.append(samples: Array(repeating: 0.2, count: 400))
        XCTAssertTrue(pendingPartial.isEmpty)

        // Tail must flush completely before reset discards encoder buffer
        let tail = encoder.flush()
        XCTAssertNotNil(tail)
        XCTAssertEqual(Data(base64Encoded: tail!.pcmBase64)?.count, 400 * 2)
        encoder.reset()
        XCTAssertNil(encoder.flush())
    }

    func testRawPcmCaptureStreamWaitsForInFlightCallbackBeforeTailFlushAndFiltersAbortAndNewOwner() {
        let mainQueue = DispatchQueue(label: "test.rawpcm.main")
        let callbackQueue = DispatchQueue(label: "test.rawpcm.callback", attributes: .concurrent)
        let stopQueue = DispatchQueue(label: "test.rawpcm.stop")

        var events: [String] = []
        let eventsLock = NSLock()
        let recordEvent: (String) -> Void = { label in
            eventsLock.lock()
            events.append(label)
            eventsLock.unlock()
        }

        let stream = RawPcmCaptureStream { block in
            mainQueue.async(execute: block)
        }
        let owner1 = stream.beginNextSession()!
        XCTAssertTrue(stream.admitCallback(owner: owner1))

        let stopClosedAdmission = DispatchSemaphore(value: 0)
        let stopResolved = DispatchSemaphore(value: 0)
        stopQueue.async {
            _ = stream.beginStopAdmission(owner: owner1, flush: true)
            stopClosedAdmission.signal()
            stream.finishStopAndFlush(owner: owner1, flush: true, waitTimeoutSeconds: 2.0) { tail in
                if tail != nil {
                    recordEvent("tail")
                }
                recordEvent("resolve")
                stopResolved.signal()
            }
        }

        XCTAssertEqual(stopClosedAdmission.wait(timeout: .now() + 1.0), .success)
        // Admission is closed immediately when stop begins.
        XCTAssertFalse(stream.admitCallback(owner: owner1))
        // Stop MUST wait for the already-admitted in-flight callback instead of flushing ahead of it.
        XCTAssertEqual(stopResolved.wait(timeout: .now() + 0.05), .timedOut)

        // Complete the admitted callback with 1 full chunk (1600 samples) + 400 tail samples.
        let oneChunkPlusTail = Array(repeating: Float(0.15), count: RawPcmChunkEncoder.targetChunkSamples + 400)
        callbackQueue.sync {
            stream.finishCallback(owner: owner1, samples: oneChunkPlusTail) { chunks in
                for idx in chunks.indices {
                    recordEvent("chunk:\(idx)")
                }
            }
        }

        XCTAssertEqual(stopResolved.wait(timeout: .now() + 1.0), .success)
        // Drain any remaining main blocks cleanly.
        mainQueue.sync {}
        eventsLock.lock()
        let recorded = events
        eventsLock.unlock()
        XCTAssertEqual(recorded, ["chunk:0", "tail", "resolve"])

        // 2) Abort (flush: false) + immediate new owner MUST filter all stale owner2 chunks without affecting owner3.
        let owner2 = stream.beginNextSession()!
        XCTAssertTrue(stream.admitCallback(owner: owner2))
        _ = stream.beginStopAdmission(owner: owner2, flush: false)
        let owner3 = stream.beginNextSession()!
        var leakedOwner2 = false
        stream.finishCallback(owner: owner2, samples: oneChunkPlusTail) { _ in
            leakedOwner2 = true
        }
        mainQueue.sync {}
        XCTAssertFalse(leakedOwner2)
        XCTAssertEqual(stream.activeOwner, owner3)
    }

    func testStaleAsrEndCaptureAndRawPcmStopNeverTeardownNewerAudioOwner() {
        // 1. Stale ASR startSpeech failure cannot teardown a newer activeMainOwner
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldTeardownStartSpeechFailure(
                activeMainOwner: 2,
                expectedOwner: 1
            )
        )
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldTeardownStartSpeechFailure(
                activeMainOwner: 2,
                expectedOwner: 2
            )
        )

        // 2. Stale ASR endCapture cannot stop audio while raw PCM owns the tap or has pending start
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnAsrEndCapture(
                activeRawPcmTapOwner: 3,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false
            )
        )
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnAsrEndCapture(
                activeRawPcmTapOwner: nil,
                isRawPcmCaptureActive: true,
                hasPendingRawPcmStart: false
            )
        )
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnAsrEndCapture(
                activeRawPcmTapOwner: nil,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: true
            )
        )
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnAsrEndCapture(
                activeRawPcmTapOwner: nil,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false
            )
        )

        // 3. Stale/empty raw PCM stop cannot stop audio when ASR or a newer raw PCM owner holds the tap
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnRawPcmStop(
                activeAsrTapOwner: 4,
                activeRawPcmTapOwner: nil,
                capturedOwner: 0
            )
        )
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnRawPcmStop(
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: 5,
                capturedOwner: 4
            )
        )
        XCTAssertFalse(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnRawPcmStop(
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: 5,
                capturedOwner: 0
            )
        )
        XCTAssertTrue(
            RawPcmCaptureLifecyclePolicy.shouldStopAudioOnRawPcmStop(
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: 5,
                capturedOwner: 5
            )
        )
    }

    func testZeroPcmTapWatchdogTriggersBoundedRebuildOnlyForInitialAllZeroAudio() {
        let watchdog = ZeroPcmTapWatchdog()
        let zero200ms = [Float](repeating: 0.0, count: 3200)
        let negZero200ms = [Float](repeating: -0.0, count: 3200)

        // Mismatched / cleared owner never triggers.
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)

        // Owner 1 begins capture: first 400ms exact zeros -> not yet >= 600ms cold-start headroom.
        watchdog.beginCapture(owner: 1)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)
        XCTAssertEqual(watchdog.observe(samples: negZero200ms, owner: 1), .none)
        // Reaches 600ms (>= 9600 zero samples across >= 2 callbacks) -> attempt 1.
        XCTAssertEqual(watchdog.observe(samples: negZero200ms, owner: 1), .triggerRebuild(attempt: 1))
        // Duplicate callbacks while rebuild is in flight are coalesced.
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)

        // Complete attempt 1 -> next 600ms zeros triggers bounded attempt 2.
        watchdog.finishRebuildAttempt(owner: 1, succeeded: true)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .triggerRebuild(attempt: 2))

        // After maxRebuilds (2), further exact-zero callbacks are bounded and do not loop.
        watchdog.finishRebuildAttempt(owner: 1, succeeded: false)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 1), .none)

        // Owner 2 begins a fresh capture with quiet-room tiny non-zero samples -> never triggers,
        // including during subsequent long post-speech exact-zero silence.
        watchdog.beginCapture(owner: 2)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        let quietMicFloor: [Float] = Array(repeating: 0.0, count: 3199) + [1e-5]
        XCTAssertEqual(watchdog.observe(samples: quietMicFloor, owner: 2), .none)
        for _ in 0..<10 {
            XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        }

        // Active route change re-arms zero-detection for the restarted tap without resetting attempt cap.
        watchdog.noteTapRestarted(owner: 2)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .triggerRebuild(attempt: 1))
        watchdog.finishRebuildAttempt(owner: 2, succeeded: true)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .triggerRebuild(attempt: 2))
        watchdog.finishRebuildAttempt(owner: 2, succeeded: true)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)
        XCTAssertEqual(watchdog.observe(samples: zero200ms, owner: 2), .none)

        // Single huge zero callback (< minimumZeroCallbacks=2) waits for 2nd callback.
        watchdog.beginCapture(owner: 3)
        let single800ms = [Float](repeating: 0.0, count: 12_800)
        XCTAssertEqual(watchdog.observe(samples: single800ms, owner: 3), .none)
        XCTAssertEqual(watchdog.observe(samples: [0.0], owner: 3), .triggerRebuild(attempt: 1))

        // Dead RemoteIO bus emitting sub-floor denormal noise (< 1e-5, e.g. 1e-7 or 5e-6) must NOT latch healthy state and must trigger rebuild.
        watchdog.beginCapture(owner: 4)
        let subFloorNoise200ms: [Float] = Array(repeating: 0.0, count: 3198) + [1e-7, -5e-6]
        XCTAssertEqual(watchdog.observe(samples: subFloorNoise200ms, owner: 4), .none)
        XCTAssertEqual(watchdog.observe(samples: subFloorNoise200ms, owner: 4), .none)
        XCTAssertEqual(watchdog.observe(samples: subFloorNoise200ms, owner: 4), .triggerRebuild(attempt: 1))

        // Raw PCM quantized-Int16 watchdog: single residual 1e-5 sample quantizes to Int16(0) so subsequent zeros STILL trigger bounded rebuilds,
        // while a genuine quantized-non-zero quiet-room sample (1e-4 -> Int16 3) latches healthy and ignores post-speech pauses.
        XCTAssertFalse(RawPcmChunkEncoder.quantizesToNonZeroInt16(1e-5))
        XCTAssertFalse(RawPcmChunkEncoder.quantizesToNonZeroInt16(-1e-5))
        XCTAssertTrue(RawPcmChunkEncoder.quantizesToNonZeroInt16(1e-4))
        let rawWatchdog = ZeroPcmTapWatchdog(requireNonZeroInt16Encoding: true)
        rawWatchdog.beginCapture(owner: 10)
        XCTAssertEqual(rawWatchdog.observe(samples: quietMicFloor, owner: 10), .none)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .none)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .triggerRebuild(attempt: 1))
        rawWatchdog.finishRebuildAttempt(owner: 10, succeeded: true)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .none)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .none)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .triggerRebuild(attempt: 2))
        rawWatchdog.finishRebuildAttempt(owner: 10, succeeded: true)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .none)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .none)
        XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 10), .none)

        rawWatchdog.beginCapture(owner: 11)
        let quietRealSamples: [Float] = Array(repeating: 0.0, count: 3199) + [1e-4]
        XCTAssertEqual(rawWatchdog.observe(samples: quietRealSamples, owner: 11), .none)
        for _ in 0..<10 {
            XCTAssertEqual(rawWatchdog.observe(samples: zero200ms, owner: 11), .none)
        }
    }

    func testRawPcmNoCallbackStallWatchdogTriggersBoundedRebuildAndCancelsAcrossConsecutiveHolds() {
        let queue = DispatchQueue(label: "StreamingSpeechPluginTests.noCallbackWatchdog")
        let zeroWatchdog = ZeroPcmTapWatchdog(requireNonZeroInt16Encoding: true)
        let noCallback = RawPcmNoCallbackWatchdog(queue: queue, timeoutSeconds: 0.03)

        // 1. Complete silence (zero tap callbacks) triggers bounded rebuild attempts 1 -> 2, then marks budget exhausted.
        var stalledOwners: [UInt64] = []
        let stallExp1 = expectation(description: "first no-callback stall")
        let stallExp2 = expectation(description: "second no-callback stall")
        zeroWatchdog.beginCapture(owner: 1)
        noCallback.arm(owner: 1) { stalledOwner in
            stalledOwners.append(stalledOwner)
            if case .triggerRebuild(let attempt) = zeroWatchdog.triggerNoCallbackRebuild(owner: stalledOwner), attempt == 1 {
                zeroWatchdog.finishRebuildAttempt(owner: stalledOwner, succeeded: true)
                noCallback.arm(owner: stalledOwner) { retryOwner in
                    stalledOwners.append(retryOwner)
                    if case .triggerRebuild(let secondAttempt) = zeroWatchdog.triggerNoCallbackRebuild(owner: retryOwner), secondAttempt == 2 {
                        zeroWatchdog.finishRebuildAttempt(owner: retryOwner, succeeded: true)
                    }
                    stallExp2.fulfill()
                }
                stallExp1.fulfill()
            }
        }
        wait(for: [stallExp1, stallExp2], timeout: 2.0)
        XCTAssertEqual(stalledOwners, [1, 1])
        XCTAssertEqual(zeroWatchdog.triggerNoCallbackRebuild(owner: 1), .none)
        XCTAssertTrue(zeroWatchdog.isRebuildBudgetExhausted(owner: 1))

        // 2. Receiving any valid tap callback cancels the timer with zero stall triggers.
        var callbackCancelledFired = false
        zeroWatchdog.beginCapture(owner: 2)
        noCallback.arm(owner: 2) { _ in callbackCancelledFired = true }
        noCallback.noteValidTapCallback(owner: 2)
        let settleExp1 = expectation(description: "valid callback settled cleanly")
        queue.asyncAfter(deadline: .now() + 0.08) { settleExp1.fulfill() }
        wait(for: [settleExp1], timeout: 1.0)
        XCTAssertFalse(callbackCancelledFired)

        // 3. Rapid 6 consecutive hold/release cycles leave zero lingering timers from earlier owners.
        var firedCycleOwners: [UInt64] = []
        let finalCycleExp = expectation(description: "only cycle 6 stalls when left open")
        for cycle in UInt64(10)...UInt64(15) {
            zeroWatchdog.beginCapture(owner: cycle)
            noCallback.arm(owner: cycle) { owner in
                firedCycleOwners.append(owner)
                if owner == 15 {
                    finalCycleExp.fulfill()
                }
            }
            if cycle < 15 {
                noCallback.cancel(owner: cycle)
            }
        }
        wait(for: [finalCycleExp], timeout: 2.0)
        XCTAssertEqual(firedCycleOwners, [15])
        noCallback.cancel()
    }

    func testRawPcmStartupCoordinatorUnifiesZeroEmptyNoCallbackAndExhaustionInProductionOrder() {
        let queue = DispatchQueue(label: "StreamingSpeechPluginTests.unifiedRawPcmStartup")
        let zero200ms = [Float](repeating: 0.0, count: 3200)
        let subLsbResidual200ms: [Float] = Array(repeating: 0.0, count: 3199) + [1e-5]
        let quietHealthy200ms: [Float] = Array(repeating: 0.0, count: 3199) + [1e-4]

        // 1. Single zero or 1e-5 sub-LSB frame followed by NO further callbacks keeps timer armed and fires attempt 1 rebuild;
        //    empty frames and nil conversions also leave timer armed; rebuild re-arms timer on new tap install.
        let coord1 = RawPcmStartupCoordinator(queue: queue, timeoutSeconds: 0.04)
        var stallRebuilds: [Int] = []
        let stallRebuildExp = expectation(description: "single residual frame + stall still triggers attempt 1")
        queue.sync {
            coord1.beginCapture(owner: 101)
            coord1.onTapInstalled(owner: 101) { owner in
                if case .triggerRebuild(let attempt) = coord1.handleNoCallbackStall(owner: owner) {
                    stallRebuilds.append(attempt)
                    // Simulate invalidateEngine + reinstallTap clearing old timer and re-arming
                    coord1.cancelTimerOnly(owner: owner)
                    coord1.onTapInstalled(owner: owner) { _ in }
                    coord1.zeroWatchdog.finishRebuildAttempt(owner: owner, succeeded: true)
                    stallRebuildExp.fulfill()
                }
            }
            XCTAssertEqual(coord1.observeTapSamples(nil, owner: 101), .none)
            XCTAssertTrue(coord1.hasPendingTimerForTesting)
            XCTAssertEqual(coord1.observeTapSamples([], owner: 101), .none)
            XCTAssertTrue(coord1.hasPendingTimerForTesting)
            XCTAssertEqual(coord1.observeTapSamples(subLsbResidual200ms, owner: 101), .none)
            XCTAssertTrue(coord1.hasPendingTimerForTesting)
        }
        wait(for: [stallRebuildExp], timeout: 2.0)
        XCTAssertEqual(stallRebuilds, [1])
        queue.sync {
            XCTAssertTrue(coord1.hasPendingTimerForTesting)
            coord1.clear()
            XCTAssertFalse(coord1.hasPendingTimerForTesting)
        }

        // 2. Continuous zeros in production call order: zero rebuild cancels old timer, ZeroPcmRebuildCoordinator
        //    reinstalls & re-arms for attempt 2, then exhaustion fails via both timer stall AND continuous zeros.
        let coord2 = RawPcmStartupCoordinator(queue: queue, timeoutSeconds: 0.04)
        var exhaustedDetails: [String] = []
        let stallAfterExhaustExp = expectation(description: "post-exhaust single zero + no-callback stall triggers failExhausted")
        queue.sync {
            coord2.beginCapture(owner: 202)
            let armTap: () -> Void = {
                coord2.onTapInstalled(owner: 202) { owner in
                    switch coord2.handleNoCallbackStall(owner: owner) {
                    case .triggerRebuild, .none:
                        break
                    case .failExhausted(let detail):
                        exhaustedDetails.append("stall:\(detail)")
                        stallAfterExhaustExp.fulfill()
                    }
                }
            }
            armTap()
            XCTAssertTrue(coord2.hasPendingTimerForTesting)

            // Attempt 1 triggered by continuous zero callbacks (>= 9600 samples / 600ms across >= 2 callbacks): old timer cancelled immediately
            XCTAssertEqual(coord2.observeTapSamples(zero200ms, owner: 202), .none)
            XCTAssertEqual(coord2.observeTapSamples(zero200ms, owner: 202), .none)
            XCTAssertEqual(coord2.observeTapSamples(subLsbResidual200ms, owner: 202), .triggerRebuild(attempt: 1))
            XCTAssertFalse(coord2.hasPendingTimerForTesting)

            // ZeroPcmRebuildCoordinator runs invalidate + reinstallTap (re-arming timer) + finishRebuildAttempt
            let outcome1 = ZeroPcmRebuildCoordinator.executeRebuild(
                owner: 202,
                attempt: 1,
                watchdog: coord2.zeroWatchdog,
                isStillActive: { true },
                prepareEngineAndSession: { _ in coord2.cancelTimerOnly() },
                reinstallTap: { armTap() },
                scheduleRetry: { _ in },
                abortStaleCapture: {},
                failActiveCapture: { _ in }
            )
            XCTAssertEqual(outcome1, .rebuilt)
            XCTAssertTrue(coord2.hasPendingTimerForTesting)

            // Attempt 2 triggered by continuous zeros on tap 2 -> cancels timer -> reinstall re-arms tap 3 timer
            XCTAssertEqual(coord2.observeTapSamples(zero200ms, owner: 202), .none)
            XCTAssertEqual(coord2.observeTapSamples(zero200ms, owner: 202), .none)
            XCTAssertEqual(coord2.observeTapSamples(zero200ms, owner: 202), .triggerRebuild(attempt: 2))
            XCTAssertFalse(coord2.hasPendingTimerForTesting)
            let outcome2 = ZeroPcmRebuildCoordinator.executeRebuild(
                owner: 202,
                attempt: 2,
                watchdog: coord2.zeroWatchdog,
                isStillActive: { true },
                prepareEngineAndSession: { _ in coord2.cancelTimerOnly() },
                reinstallTap: { armTap() },
                scheduleRetry: { _ in },
                abortStaleCapture: {},
                failActiveCapture: { _ in }
            )
            XCTAssertEqual(outcome2, .rebuilt)
            XCTAssertTrue(coord2.hasPendingTimerForTesting)

            // Tap 3 has budget exhausted: single zero callback keeps timer armed, then stall fires failExhausted
            XCTAssertEqual(coord2.observeTapSamples(subLsbResidual200ms, owner: 202), .none)
            XCTAssertTrue(coord2.hasPendingTimerForTesting)
        }
        wait(for: [stallAfterExhaustExp], timeout: 2.0)
        XCTAssertEqual(exhaustedDetails, ["stall:Microphone produced no audio"])
        queue.sync {
            XCTAssertFalse(coord2.hasPendingTimerForTesting)
            coord2.clear()
        }

        // 2b. Continuous zeros after budget exhaustion also fail deterministically at threshold without leaking timer.
        let coord2b = RawPcmStartupCoordinator(queue: queue, timeoutSeconds: 0.5)
        queue.sync {
            coord2b.beginCapture(owner: 203)
            coord2b.onTapInstalled(owner: 203) { _ in }
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .none)
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .none)
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .triggerRebuild(attempt: 1))
            coord2b.zeroWatchdog.finishRebuildAttempt(owner: 203, succeeded: true)
            coord2b.onTapInstalled(owner: 203) { _ in }
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .none)
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .none)
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .triggerRebuild(attempt: 2))
            coord2b.zeroWatchdog.finishRebuildAttempt(owner: 203, succeeded: true)
            coord2b.onTapInstalled(owner: 203) { _ in }
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .none)
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .none)
            XCTAssertEqual(coord2b.observeTapSamples(zero200ms, owner: 203), .failExhausted(detail: "Microphone produced no audio"))
            XCTAssertFalse(coord2b.hasPendingTimerForTesting)
            coord2b.clear()
        }

        // 3. Normal quiet-room signal (1e-4 -> Int16 3) disarms timer, ignores post-speech zeros,
        //    and switching to a new owner isolates stale stops/timers cleanly.
        let coord3 = RawPcmStartupCoordinator(queue: queue, timeoutSeconds: 0.04)
        var unexpectedStalls: [UInt64] = []
        let settleExp = expectation(description: "healthy quiet room + post-speech silence never triggers stall or rebuild")
        queue.sync {
            coord3.beginCapture(owner: 301)
            coord3.onTapInstalled(owner: 301) { owner in unexpectedStalls.append(owner) }
            XCTAssertEqual(coord3.observeTapSamples(zero200ms, owner: 301), .none)
            XCTAssertEqual(coord3.observeTapSamples(quietHealthy200ms, owner: 301), .healthy)
            XCTAssertFalse(coord3.hasPendingTimerForTesting)
            for _ in 0..<10 {
                XCTAssertEqual(coord3.observeTapSamples(zero200ms, owner: 301), .none)
            }
            // Stopping owner 301 and rapidly cycling owner 302 cancels stale callbacks cleanly
            coord3.clear(owner: 301)
            coord3.beginCapture(owner: 302)
            coord3.onTapInstalled(owner: 302) { owner in unexpectedStalls.append(owner) }
            XCTAssertEqual(coord3.observeTapSamples(zero200ms, owner: 301), .none)
            coord3.clear(owner: 302)
        }
        queue.asyncAfter(deadline: .now() + 0.09) {
            settleExp.fulfill()
        }
        wait(for: [settleExp], timeout: 2.0)
        XCTAssertTrue(unexpectedStalls.isEmpty)
        XCTAssertFalse(coord3.hasPendingTimerForTesting)
    }

    func testRawPcmCaptureStreamIsActiveSessionStopsImmediatelyOnFlushStopAdmission() {
        let stream = RawPcmCaptureStream(dispatchMain: { $0() })
        let owner = stream.beginNextSession()
        XCTAssertNotNil(owner)
        guard let owner else { return }
        XCTAssertTrue(stream.isActiveSession(owner: owner))
        XCTAssertFalse(stream.isActiveSession(owner: owner + 1))

        let stoppedOwner = stream.beginStopAdmission(flush: true)
        XCTAssertEqual(stoppedOwner, owner)
        XCTAssertFalse(stream.isActiveSession(owner: owner))
    }

    func testInternalCycleDeactivationSkipsNotifyOthersAndPreservesExternalDeactivationAndHeadroom() {
        XCTAssertEqual(ZeroPcmTapWatchdog.defaultZeroSampleThreshold, 9_600)
        XCTAssertGreaterThanOrEqual(RawPcmNoCallbackWatchdog.defaultTimeoutSeconds, 1.0)
        XCTAssertGreaterThan(AudioSessionDeactivationCoordinator.defaultInternalCycleSettleSeconds, 0.0)
        XCTAssertLessThanOrEqual(AudioSessionDeactivationCoordinator.defaultInternalCycleSettleSeconds, 0.2)

        let queue = DispatchQueue(label: "StreamingSpeechPluginTests.internalCycleDeactivation")
        var systemDeactivations = 0
        var internalCycleDeactivations = 0
        var shouldThrowBusy = false
        let coordinator = AudioSessionDeactivationCoordinator(
            queue: queue,
            warmHoldTimeout: 12.0,
            isBusyErrorCode: 560_030_580,
            deactivateSystemSession: {
                systemDeactivations += 1
            },
            deactivateInternalCycleSession: {
                internalCycleDeactivations += 1
                if shouldThrowBusy {
                    throw NSError(domain: "AVAudioSessionErrorDomain", code: 560_030_580, userInfo: nil)
                }
            },
            onInvalidateEngine: {},
            hasInstalledTap: { false }
        )

        queue.sync {
            coordinator.markActivated()
            XCTAssertEqual(coordinator.deactivateInternalCycleAudioSession(), .deactivated)
            XCTAssertEqual(internalCycleDeactivations, 1)
            XCTAssertEqual(systemDeactivations, 0)
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertFalse(coordinator.deactivationNeedsConfirm)

            coordinator.markActivated()
            shouldThrowBusy = true
            XCTAssertEqual(coordinator.deactivateInternalCycleAudioSession(), .deactivatedByBusy)
            XCTAssertEqual(internalCycleDeactivations, 2)
            XCTAssertEqual(systemDeactivations, 0)
            XCTAssertFalse(coordinator.audioSessionActive)
            XCTAssertFalse(coordinator.deactivationNeedsConfirm)

            shouldThrowBusy = false
            coordinator.markActivated()
            XCTAssertEqual(coordinator.deactivateAudioSession(), .deactivated)
            XCTAssertEqual(systemDeactivations, 1)
            XCTAssertEqual(internalCycleDeactivations, 2)
            XCTAssertFalse(coordinator.audioSessionActive)
        }
    }

    func testInternalCycleSettleIsNonBlockingCancelsOnStopOrOwnerChangeAndActivatesOnce() {
        let queue = DispatchQueue(label: "StreamingSpeechPluginTests.internalCycleSettle")
        let settle = InternalCycleSettleCoordinator(queue: queue)

        // 1. Normal uninterrupted settle activates exactly once without blocking intervening queue work.
        var timeline: [String] = []
        let settleExp = expectation(description: "normal settle activates once")
        queue.sync {
            settle.schedule(
                owner: .rawPcm(1),
                delaySeconds: 0.08,
                isStillActive: { true },
                onSettle: {
                    timeline.append("activate_1")
                    settleExp.fulfill()
                }
            )
            XCTAssertTrue(settle.hasPendingSettle)
        }
        let immediateStopExp = expectation(description: "intervening queue task runs immediately before settle expires")
        queue.async {
            timeline.append("intervening")
            immediateStopExp.fulfill()
        }
        wait(for: [immediateStopExp], timeout: 0.04)
        wait(for: [settleExp], timeout: 1.0)
        XCTAssertEqual(timeline, ["intervening", "activate_1"])

        // 2. Cancelling (stop/background/new owner) during the settle window suppresses stale reactivation.
        var staleActivations = 0
        let cancelExp = expectation(description: "cancelled settle never activates")
        queue.sync {
            settle.schedule(
                owner: .rawPcm(2),
                delaySeconds: 0.06,
                isStillActive: { true },
                onSettle: { staleActivations += 1 }
            )
            queue.asyncAfter(deadline: .now() + 0.01) {
                settle.cancel()
            }
            queue.asyncAfter(deadline: .now() + 0.12) {
                cancelExp.fulfill()
            }
        }
        wait(for: [cancelExp], timeout: 1.0)
        XCTAssertEqual(staleActivations, 0)

        // 3. Changing owner / isStillActive becoming false right before expiry also suppresses reactivation.
        var ownerChangedActivations = 0
        var active = true
        let ownerExp = expectation(description: "inactive owner never activates")
        queue.sync {
            settle.schedule(
                owner: .rawPcm(3),
                delaySeconds: 0.05,
                isStillActive: { active },
                onSettle: { ownerChangedActivations += 1 }
            )
            active = false
            queue.asyncAfter(deadline: .now() + 0.10) {
                ownerExp.fulfill()
            }
        }
        wait(for: [ownerExp], timeout: 1.0)
        XCTAssertEqual(ownerChangedActivations, 0)

        // 4. Same-owner route change, recover, and prewarm coalesce into the pending settle
        //    without activating early or cancelling restoration; only one activation/tap install occurs.
        var activations = 0
        var tapInstalls = 0
        let coalesceExp = expectation(description: "coalesced settle activates and installs tap exactly once")
        queue.sync {
            settle.schedule(
                owner: .rawPcm(4),
                delaySeconds: 0.08,
                isStillActive: { true },
                onSettle: {
                    activations += 1
                    tapInstalls += 1
                    coalesceExp.fulfill()
                }
            )
            XCTAssertTrue(settle.hasPendingSettle(for: .rawPcm(4)))
            XCTAssertEqual(settle.handleEvent(.prewarm), .coalesceIntoPendingSettle)
            XCTAssertEqual(settle.handleEvent(.routeChange(owner: .rawPcm(4))), .coalesceIntoPendingSettle)
            XCTAssertEqual(settle.handleEvent(.recover(owner: .rawPcm(4))), .coalesceIntoPendingSettle)
            XCTAssertEqual(settle.handleEvent(.routeChange(owner: .none)), .coalesceIntoPendingSettle)
            XCTAssertTrue(settle.hasPendingSettle)
            XCTAssertEqual(activations, 0)
            XCTAssertEqual(tapInstalls, 0)
        }
        wait(for: [coalesceExp], timeout: 1.0)
        XCTAssertEqual(activations, 1)
        XCTAssertEqual(tapInstalls, 1)

        // 5. Stop, background, or a superseding owner DO cancel the pending settle.
        for cancelEvent in [
            InternalCycleSettleEvent.stop,
            .background,
            .newOwner(.rawPcm(6)),
            .routeChange(owner: .rawPcm(6)),
        ] {
            var unexpected = 0
            let evExp = expectation(description: "cancelEvent \(cancelEvent) suppresses stale settle")
            queue.sync {
                settle.schedule(
                    owner: .rawPcm(5),
                    delaySeconds: 0.05,
                    isStillActive: { true },
                    onSettle: { unexpected += 1 }
                )
                XCTAssertEqual(settle.handleEvent(cancelEvent), .cancelAndProceed)
                XCTAssertFalse(settle.hasPendingSettle)
                queue.asyncAfter(deadline: .now() + 0.09) { evExp.fulfill() }
            }
            wait(for: [evExp], timeout: 1.0)
            XCTAssertEqual(unexpected, 0, "event \(cancelEvent) must cancel settle")
        }
    }

    func testTtsHandoffCancelReleasesInheritedSessionWithoutTouchingNewerTts() {
        // TTS active (epoch 5) -> raw PCM start preempts without deactivate (epoch 7) ->
        // user releases before startOnAudioQueue transitions .tts -> .rawPcm(0): must release!
        XCTAssertTrue(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .tts,
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: false,
                capturedMetricsEpoch: 7,
                sessionHardwareEpoch: 5,
                pendingTtsHandoffEpoch: 7
            )
        )
        // Same for ASR start preempting TTS and cancelling before audioQueue runs.
        XCTAssertTrue(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
                capturedAsrOwner: 0,
                sessionOwner: .tts,
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                isRawPcmCaptureActive: false,
                hasPendingRawPcmStart: false,
                pendingTtsHandoffEpoch: 7,
                capturedMetricsEpoch: 7,
                sessionHardwareEpoch: 5
            )
        )
        // If a newer TTS playback started (sessionHardwareEpoch=8 > capturedMetricsEpoch=7), MUST NOT release!
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .tts,
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: false,
                capturedMetricsEpoch: 7,
                sessionHardwareEpoch: 8,
                pendingTtsHandoffEpoch: 0
            )
        )
        // Even if pendingTtsHandoffEpoch were stale, a newer TTS epoch still blocks release.
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .tts,
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: false,
                capturedMetricsEpoch: 7,
                sessionHardwareEpoch: 8,
                pendingTtsHandoffEpoch: 7
            )
        )
        // If there is no pending TTS handoff (ordinary stop while TTS plays), MUST NOT release!
        XCTAssertFalse(
            AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: 0,
                sessionOwner: .tts,
                activeAsrTapOwner: nil,
                activeRawPcmTapOwner: nil,
                hasPendingRawPcmStart: false,
                capturedMetricsEpoch: 7,
                sessionHardwareEpoch: 5,
                pendingTtsHandoffEpoch: 0
            )
        )
    }

    func testZeroPcmRebuildCoordinatorPreservesOwnershipAcrossAttempt1AndAttempt2ForRawPcmAndAsr() {
        for isRawPcm in [true, false] {
            let watchdog = ZeroPcmTapWatchdog(zeroSampleThreshold: 1_600, minimumZeroCallbacks: 2, maxRebuilds: 2)
            let rawStream = isRawPcm ? RawPcmCaptureStream(dispatchMain: { $0() }) : nil
            let owner: UInt64
            if let rawStream, let streamOwner = rawStream.beginNextSession() {
                owner = streamOwner
            } else {
                owner = 202
            }
            var activeTapOwner: UInt64? = owner
            watchdog.beginCapture(owner: owner)

            var cycleFlags: [Bool] = []
            var reinstallCount = 0
            var abortCount = 0

            let isStillActive: () -> Bool = {
                if let rawStream {
                    return rawStream.isActiveSession(owner: owner) && activeTapOwner == owner
                }
                return activeTapOwner == owner
            }

            let zeros = [Float](repeating: 0, count: 900)
            XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
            guard case .triggerRebuild(let attempt1) = watchdog.observe(samples: zeros, owner: owner) else {
                return XCTFail("Expected attempt 1 rebuild trigger (isRawPcm=\(isRawPcm))")
            }
            XCTAssertEqual(attempt1, 1)

            // Attempt 1 prepare preserves tap ownership and watchdog owner (no clear before reinstall).
            let outcome1 = ZeroPcmRebuildCoordinator.executeRebuild(
                owner: owner,
                attempt: attempt1,
                watchdog: watchdog,
                isStillActive: isStillActive,
                prepareEngineAndSession: { cycleSessionFirst in
                    cycleFlags.append(cycleSessionFirst)
                },
                reinstallTap: {
                    XCTAssertEqual(activeTapOwner, owner)
                    reinstallCount += 1
                },
                scheduleRetry: { _ in XCTFail("Unexpected retry after success") },
                abortStaleCapture: { abortCount += 1 },
                failActiveCapture: { detail in XCTFail("Unexpected failure: \(detail)") }
            )
            XCTAssertEqual(outcome1, .rebuilt)
            XCTAssertEqual(cycleFlags, [false])
            XCTAssertEqual(reinstallCount, 1)
            XCTAssertEqual(abortCount, 0)
            XCTAssertTrue(isStillActive())

            // Continuing all-zero buffers after attempt 1 must trigger attempt 2 with cycleSessionFirst=true.
            XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
            guard case .triggerRebuild(let attempt2) = watchdog.observe(samples: zeros, owner: owner) else {
                return XCTFail("Expected attempt 2 rebuild trigger (isRawPcm=\(isRawPcm))")
            }
            XCTAssertEqual(attempt2, 2)

            let outcome2 = ZeroPcmRebuildCoordinator.executeRebuild(
                owner: owner,
                attempt: attempt2,
                watchdog: watchdog,
                isStillActive: isStillActive,
                prepareEngineAndSession: { cycleSessionFirst in
                    cycleFlags.append(cycleSessionFirst)
                },
                reinstallTap: {
                    XCTAssertEqual(activeTapOwner, owner)
                    reinstallCount += 1
                },
                scheduleRetry: { _ in XCTFail("Unexpected retry after success") },
                abortStaleCapture: { abortCount += 1 },
                failActiveCapture: { detail in XCTFail("Unexpected failure: \(detail)") }
            )
            XCTAssertEqual(outcome2, .rebuilt)
            XCTAssertEqual(cycleFlags, [false, true])
            XCTAssertEqual(reinstallCount, 2)
            XCTAssertEqual(abortCount, 0)

            // Watchdog budget is exhausted at maxRebuilds=2 (attempt 3 never triggers).
            XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
            XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
            XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
            activeTapOwner = nil
        }
    }

    func testZeroPcmRebuildCoordinatorAbortsCleanlyWhenStoppedOrBackgroundedMidRebuild() {
        let watchdog = ZeroPcmTapWatchdog(zeroSampleThreshold: 1_000, minimumZeroCallbacks: 2, maxRebuilds: 2)
        let owner: UInt64 = 777
        var active = true
        var reinstallCount = 0
        var abortCount = 0

        watchdog.beginCapture(owner: owner)
        let zeros = [Float](repeating: 0, count: 600)
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
        guard case .triggerRebuild(let attempt) = watchdog.observe(samples: zeros, owner: owner) else {
            return XCTFail("Expected triggerRebuild")
        }

        // Capture stops or backgrounds while preparing engine/session -> must not reinstall tap.
        let outcome = ZeroPcmRebuildCoordinator.executeRebuild(
            owner: owner,
            attempt: attempt,
            watchdog: watchdog,
            isStillActive: { active },
            prepareEngineAndSession: { _ in
                active = false
            },
            reinstallTap: {
                reinstallCount += 1
            },
            scheduleRetry: { _ in XCTFail("Unexpected retry when inactive") },
            abortStaleCapture: {
                abortCount += 1
            },
            failActiveCapture: { detail in XCTFail("Unexpected failure when inactive: \(detail)") }
        )
        XCTAssertEqual(outcome, .abortedInactiveAfterPrepare)
        XCTAssertEqual(reinstallCount, 0)
        XCTAssertEqual(abortCount, 1)

        // Watchdog was cleared for owner; late zero buffers after abort cannot re-trigger.
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
    }

    func testZeroPcmRebuildCoordinatorRecoversOnAttempt2WhenAttempt1PrepareOrReinstallThrows() {
        for throwInPrepare in [true, false] {
            let watchdog = ZeroPcmTapWatchdog(zeroSampleThreshold: 1_000, minimumZeroCallbacks: 2, maxRebuilds: 2)
            let owner: UInt64 = throwInPrepare ? 301 : 302
            watchdog.beginCapture(owner: owner)

            let zeros = [Float](repeating: 0, count: 600)
            XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
            guard case .triggerRebuild(let attempt1) = watchdog.observe(samples: zeros, owner: owner) else {
                return XCTFail("Expected attempt 1 triggerRebuild")
            }

            var scheduledNext: Int?
            var cycleFlags: [Bool] = []
            var reinstallCount = 0
            var failDetails: [String] = []
            var callCount = 0

            let outcome1 = ZeroPcmRebuildCoordinator.executeRebuild(
                owner: owner,
                attempt: attempt1,
                watchdog: watchdog,
                isStillActive: { true },
                prepareEngineAndSession: { cycleSessionFirst in
                    callCount += 1
                    cycleFlags.append(cycleSessionFirst)
                    if throwInPrepare && callCount == 1 {
                        throw NSError(domain: "StreamingSpeech", code: 1, userInfo: [NSLocalizedDescriptionKey: "Microphone format unavailable"])
                    }
                },
                reinstallTap: {
                    reinstallCount += 1
                    if !throwInPrepare && callCount == 1 {
                        throw NSError(domain: "StreamingSpeech", code: 2, userInfo: [NSLocalizedDescriptionKey: "AVAudioEngine start failed"])
                    }
                },
                scheduleRetry: { nextAttempt in
                    scheduledNext = nextAttempt
                },
                abortStaleCapture: { XCTFail("Unexpected stale abort") },
                failActiveCapture: { detail in failDetails.append(detail) }
            )

            // Must automatically schedule attempt 2 without waiting for any PCM callbacks, while emitting no terminal error yet.
            guard case .scheduledRetry(let nextAttempt, _) = outcome1 else {
                return XCTFail("Expected scheduledRetry on attempt 1 throw (throwInPrepare=\(throwInPrepare)), got \(outcome1)")
            }
            XCTAssertEqual(nextAttempt, 2)
            XCTAssertEqual(scheduledNext, 2)
            XCTAssertTrue(failDetails.isEmpty)

            // Execute scheduled attempt 2 -> must cycle session and recover tap cleanly.
            let outcome2 = ZeroPcmRebuildCoordinator.executeRebuild(
                owner: owner,
                attempt: nextAttempt,
                watchdog: watchdog,
                isStillActive: { true },
                prepareEngineAndSession: { cycleSessionFirst in
                    callCount += 1
                    cycleFlags.append(cycleSessionFirst)
                },
                reinstallTap: {
                    reinstallCount += 1
                },
                scheduleRetry: { _ in XCTFail("Unexpected attempt 3") },
                abortStaleCapture: { XCTFail("Unexpected stale abort") },
                failActiveCapture: { detail in failDetails.append(detail) }
            )
            XCTAssertEqual(outcome2, .rebuilt)
            XCTAssertEqual(cycleFlags, [false, true])
            XCTAssertEqual(reinstallCount, throwInPrepare ? 1 : 2)
            XCTAssertTrue(failDetails.isEmpty)
        }
    }

    func testZeroPcmRebuildCoordinatorFailsCleanlyAndTearsDownWhenBothAttemptsThrow() {
        let watchdog = ZeroPcmTapWatchdog(zeroSampleThreshold: 1_000, minimumZeroCallbacks: 2, maxRebuilds: 2)
        let owner: UInt64 = 404
        watchdog.beginCapture(owner: owner)

        let zeros = [Float](repeating: 0, count: 600)
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
        guard case .triggerRebuild(let attempt1) = watchdog.observe(samples: zeros, owner: owner) else {
            return XCTFail("Expected attempt 1 triggerRebuild")
        }

        var active = true
        var scheduled: [Int] = []
        var failDetails: [String] = []
        let expectedError = NSError(domain: "StreamingSpeech", code: 1, userInfo: [NSLocalizedDescriptionKey: "Microphone format unavailable"])

        let outcome1 = ZeroPcmRebuildCoordinator.executeRebuild(
            owner: owner,
            attempt: attempt1,
            watchdog: watchdog,
            isStillActive: { active },
            prepareEngineAndSession: { _ in throw expectedError },
            reinstallTap: { XCTFail("Should not reinstall after prepare throw") },
            scheduleRetry: { scheduled.append($0) },
            abortStaleCapture: { XCTFail("Should not stale-abort while active") },
            failActiveCapture: { failDetails.append($0) }
        )
        XCTAssertEqual(outcome1, .scheduledRetry(nextAttempt: 2, detail: "Microphone format unavailable"))
        XCTAssertEqual(scheduled, [2])
        XCTAssertTrue(failDetails.isEmpty)

        // Attempt 2 also throws -> budget exhausted -> tears down active capture and emits terminal failure cleanly.
        let outcome2 = ZeroPcmRebuildCoordinator.executeRebuild(
            owner: owner,
            attempt: 2,
            watchdog: watchdog,
            isStillActive: { active },
            prepareEngineAndSession: { _ in },
            reinstallTap: { throw NSError(domain: "StreamingSpeech", code: 2, userInfo: [NSLocalizedDescriptionKey: "RemoteIO start error"]) },
            scheduleRetry: { scheduled.append($0) },
            abortStaleCapture: { XCTFail("Should call failActiveCapture when still active") },
            failActiveCapture: { detail in
                failDetails.append(detail)
                active = false
            }
        )
        XCTAssertEqual(outcome2, .exhaustedFailed("RemoteIO start error"))
        XCTAssertEqual(scheduled, [2])
        XCTAssertEqual(failDetails, ["RemoteIO start error"])
        XCTAssertFalse(active)
        // Watchdog cleared; no late retry triggers possible.
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
    }

    func testZeroPcmRebuildCoordinatorStopsRetryingAndEmitsNoErrorWhenCancelledMidFailureOrBeforeRetry() {
        let watchdog = ZeroPcmTapWatchdog(zeroSampleThreshold: 1_000, minimumZeroCallbacks: 2, maxRebuilds: 2)
        let owner: UInt64 = 505
        watchdog.beginCapture(owner: owner)

        let zeros = [Float](repeating: 0, count: 600)
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: owner), .none)
        guard case .triggerRebuild(let attempt1) = watchdog.observe(samples: zeros, owner: owner) else {
            return XCTFail("Expected attempt 1 triggerRebuild")
        }

        // Case A: stopped or replaced by new owner right before prepare throws -> aborts without retry or error.
        var active = true
        var abortCount = 0
        var failCount = 0
        var scheduled: [Int] = []
        let outcomeA = ZeroPcmRebuildCoordinator.executeRebuild(
            owner: owner,
            attempt: attempt1,
            watchdog: watchdog,
            isStillActive: { active },
            prepareEngineAndSession: { _ in
                active = false
                throw NSError(domain: "StreamingSpeech", code: 1, userInfo: [NSLocalizedDescriptionKey: "Interrupted"])
            },
            reinstallTap: {},
            scheduleRetry: { scheduled.append($0) },
            abortStaleCapture: { abortCount += 1 },
            failActiveCapture: { _ in failCount += 1 }
        )
        XCTAssertEqual(outcomeA, .abortedInactiveAfterFailure)
        XCTAssertEqual(abortCount, 1)
        XCTAssertEqual(failCount, 0)
        XCTAssertTrue(scheduled.isEmpty)

        // Case B: attempt 1 schedules attempt 2, then user stops / starts new session before attempt 2 runs -> attempt 2 cancels immediately.
        let ownerB: UInt64 = 506
        watchdog.beginCapture(owner: ownerB)
        XCTAssertEqual(watchdog.observe(samples: zeros, owner: ownerB), .none)
        guard case .triggerRebuild(let attemptB1) = watchdog.observe(samples: zeros, owner: ownerB) else {
            return XCTFail("Expected attempt B1 triggerRebuild")
        }
        var activeB = true
        let outcomeB1 = ZeroPcmRebuildCoordinator.executeRebuild(
            owner: ownerB,
            attempt: attemptB1,
            watchdog: watchdog,
            isStillActive: { activeB },
            prepareEngineAndSession: { _ in
                throw NSError(domain: "StreamingSpeech", code: 1, userInfo: [NSLocalizedDescriptionKey: "Transient busy"])
            },
            reinstallTap: {},
            scheduleRetry: { scheduled.append($0) },
            abortStaleCapture: { abortCount += 1 },
            failActiveCapture: { _ in failCount += 1 }
        )
        XCTAssertEqual(outcomeB1, .scheduledRetry(nextAttempt: 2, detail: "Transient busy"))

        activeB = false
        let outcomeB2 = ZeroPcmRebuildCoordinator.executeRebuild(
            owner: ownerB,
            attempt: 2,
            watchdog: watchdog,
            isStillActive: { activeB },
            prepareEngineAndSession: { _ in XCTFail("Should not prepare cancelled owner") },
            reinstallTap: { XCTFail("Should not reinstall cancelled owner") },
            scheduleRetry: { _ in XCTFail("Should not retry cancelled owner") },
            abortStaleCapture: { abortCount += 1 },
            failActiveCapture: { _ in failCount += 1 }
        )
        XCTAssertEqual(outcomeB2, .abortedInactiveBeforePrepare)
        XCTAssertEqual(failCount, 0)
    }

    func testRawPcmCaptureStreamPreservesPerAttemptCaptureTokenAcrossNormalAndFatalInvalidation() {
        let stream = RawPcmCaptureStream(dispatchMain: { $0() })
        guard let owner1 = stream.beginNextSession(captureToken: "tok_attempt_1") else {
            return XCTFail("Expected owner1")
        }
        XCTAssertEqual(stream.captureToken(for: owner1), "tok_attempt_1")

        // Fatal invalidation clears active admission but retains token lookup so async error delivery still stamps owner1 + tok_attempt_1.
        stream.invalidateIfCurrent(owner: owner1)
        XCTAssertFalse(stream.isActiveSession(owner: owner1))
        XCTAssertEqual(stream.captureToken(for: owner1), "tok_attempt_1")

        guard let owner2 = stream.beginNextSession(captureToken: "tok_attempt_2") else {
            return XCTFail("Expected owner2")
        }
        XCTAssertNotEqual(owner2, owner1)
        XCTAssertEqual(stream.captureToken(for: owner2), "tok_attempt_2")
        XCTAssertEqual(stream.captureToken(for: owner1), "tok_attempt_1")
    }

    func testAudioConfigurationChangePolicyHandlesForegroundRecoveryStaleEngineAndTtsPreservation() {
        XCTAssertEqual(
            AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: false,
                hasActiveCapture: true,
                isBackgrounded: false,
                sessionHardwareOwner: .asr(11)
            ),
            .ignoreStaleEngine
        )
        XCTAssertEqual(
            AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: true,
                hasActiveCapture: false,
                isBackgrounded: false,
                sessionHardwareOwner: .tts
            ),
            .deactivateIdleSession(preserveTts: true)
        )
        XCTAssertEqual(
            AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: true,
                hasActiveCapture: false,
                isBackgrounded: false,
                sessionHardwareOwner: .none
            ),
            .deactivateIdleSession(preserveTts: false)
        )
        XCTAssertEqual(
            AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: true,
                hasActiveCapture: true,
                isBackgrounded: true,
                sessionHardwareOwner: .asr(11)
            ),
            .teardownForBackground
        )
        XCTAssertEqual(
            AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: true,
                hasActiveCapture: true,
                isBackgrounded: false,
                sessionHardwareOwner: .asr(11)
            ),
            .recoverActiveCapture
        )
        XCTAssertEqual(
            AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: true,
                hasActiveCapture: true,
                isBackgrounded: false,
                sessionHardwareOwner: .rawPcm(12)
            ),
            .recoverActiveCapture
        )
    }

    func testAudioConfigurationRecoveryTrackerBoundsAttemptsPerOwnerAndResetsOnNewOwner() {
        let tracker = AudioConfigurationRecoveryTracker(maxAttemptsPerOwner: 3)
        XCTAssertFalse(tracker.recordAttemptAndShouldRecover(for: .none))
        XCTAssertFalse(tracker.recordAttemptAndShouldRecover(for: .tts))

        XCTAssertTrue(tracker.recordAttemptAndShouldRecover(for: .asr(1)))
        XCTAssertTrue(tracker.recordAttemptAndShouldRecover(for: .asr(1)))
        XCTAssertTrue(tracker.recordAttemptAndShouldRecover(for: .asr(1)))
        XCTAssertFalse(tracker.recordAttemptAndShouldRecover(for: .asr(1)))

        // A new capture owner gets a fresh bounded recovery budget.
        XCTAssertTrue(tracker.recordAttemptAndShouldRecover(for: .rawPcm(2)))
        XCTAssertTrue(tracker.recordAttemptAndShouldRecover(for: .rawPcm(2)))
        XCTAssertTrue(tracker.recordAttemptAndShouldRecover(for: .rawPcm(2)))
        XCTAssertFalse(tracker.recordAttemptAndShouldRecover(for: .rawPcm(2)))

        tracker.reset()
        XCTAssertTrue(tracker.recordAttemptAndShouldRecover(for: .asr(1)))
    }

    func testAudioConfigurationRecoveryExecutorResetsBudgetOnHealthyPcmAndIsolatesStaleOwner() {
        let tracker = AudioConfigurationRecoveryTracker(maxAttemptsPerOwner: 3)
        let owner: AudioSessionOwnerKind = .asr(42)

        // 1. Six independent route/format transitions in the same healthy session where non-zero PCM resumes after each:
        // budget resets on valid PCM and NEVER exhausts!
        for cycle in 1...6 {
            let action = AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: true,
                hasActiveCapture: true,
                isBackgrounded: false,
                sessionHardwareOwner: owner
            )
            XCTAssertEqual(action, .recoverActiveCapture)

            var failed = false
            let outcome = AudioConfigurationRecoveryExecutor.execute(
                owner: owner,
                tracker: tracker,
                isTargetStillCurrent: { true },
                recoverFast: {
                    if cycle % 2 == 0 {
                        throw NSError(domain: "StreamingSpeechTest", code: -50)
                    }
                },
                recoverCycled: {},
                onFail: { _ in failed = true }
            )
            XCTAssertFalse(failed)
            XCTAssertEqual(outcome, cycle % 2 == 0 ? .recoveredAfterSessionCycle : .recoveredFast)

            // Silent zero samples must NOT reset budget; healthy non-zero PCM DOES reset budget.
            tracker.noteHealthyPcm(for: owner) { [0, 0, 0].contains { $0 != 0 } }
            tracker.noteHealthyPcm(for: owner) { [0, 0.025, -0.01].contains { $0 != 0 } }
        }

        // 2. Stale/superseded owner during prime -> start handoff must abort without failing or poisoning new owner.
        var staleFailCount = 0
        let staleOutcome = AudioConfigurationRecoveryExecutor.execute(
            owner: .asr(42),
            tracker: tracker,
            isTargetStillCurrent: { false },
            recoverFast: {},
            recoverCycled: {},
            onFail: { _ in staleFailCount += 1 }
        )
        XCTAssertEqual(staleOutcome, .noActiveOwner)
        XCTAssertEqual(staleFailCount, 0)

        // 3. Repeated configuration changes with all-zero PCM (or no PCM between notifications) still exhaust cleanly at 3.
        let newOwner: AudioSessionOwnerKind = .rawPcm(43)
        for _ in 1...3 {
            let outcome = AudioConfigurationRecoveryExecutor.execute(
                owner: newOwner,
                tracker: tracker,
                isTargetStillCurrent: { true },
                recoverFast: {},
                recoverCycled: {},
                onFail: { _ in XCTFail("Should not fail before budget exhausted") }
            )
            XCTAssertEqual(outcome, .recoveredFast)
            tracker.noteHealthyPcm(for: newOwner) { [0, 0, 0].contains { $0 != 0 } }
        }
        var exhaustedFailCount = 0
        let fourth = AudioConfigurationRecoveryExecutor.execute(
            owner: newOwner,
            tracker: tracker,
            isTargetStillCurrent: { true },
            recoverFast: {},
            recoverCycled: {},
            onFail: { _ in exhaustedFailCount += 1 }
        )
        XCTAssertEqual(fourth, .exhausted)
        XCTAssertEqual(exhaustedFailCount, 1)
    }

    func testSpeechLogErrorCategoryClassifiesWithoutExposingDynamicText() {
        XCTAssertEqual(SpeechLogErrorCategory.classify("Microphone permission denied"), .permissionDenied)
        XCTAssertEqual(SpeechLogErrorCategory.classify("Offline speech cancelled during startup"), .cancelledDuringStartup)
        XCTAssertEqual(SpeechLogErrorCategory.classify("Microphone audio configuration recovery exhausted"), .audioConfigRecoveryExhausted)
        XCTAssertEqual(SpeechLogErrorCategory.classify("Offline speech model missing"), .modelError)
        XCTAssertEqual(SpeechLogErrorCategory.classify("arbitrary user detail xyz"), .recognitionError)
    }

    func testSystemPcmResolveLocaleNormalizesZhHansZhHantAndBaseLanguages() {
        let supported: Set<String> = ["zh-CN", "zh-TW", "en-US", "ja-JP"]
        XCTAssertEqual(
            StreamingSpeechSystemPcmHelper.resolveLocale(from: "zh-Hans", supportedIdentifiers: supported).identifier,
            "zh-CN"
        )
        XCTAssertEqual(
            StreamingSpeechSystemPcmHelper.resolveLocale(from: "zh_Hans_CN", supportedIdentifiers: supported).identifier,
            "zh-CN"
        )
        XCTAssertEqual(
            StreamingSpeechSystemPcmHelper.resolveLocale(from: "zh-Hant", supportedIdentifiers: supported).identifier,
            "zh-TW"
        )
        XCTAssertEqual(
            StreamingSpeechSystemPcmHelper.resolveLocale(from: "en_us", supportedIdentifiers: supported).identifier,
            "en-US"
        )
        XCTAssertEqual(
            StreamingSpeechSystemPcmHelper.resolveLocale(from: "ja", supportedIdentifiers: supported).identifier,
            "ja-JP"
        )
        let buffer = StreamingSpeechSystemPcmHelper.makeFloatPcmBuffer(
            from: [Float](repeating: 0.25, count: Int(StreamingSpeechSystemPcmHelper.targetSampleRate * 65))
        )
        XCTAssertEqual(
            buffer?.frameLength,
            AVAudioFrameCount(StreamingSpeechSystemPcmHelper.targetSampleRate * StreamingSpeechSystemPcmHelper.maxDurationSeconds)
        )
    }
}
