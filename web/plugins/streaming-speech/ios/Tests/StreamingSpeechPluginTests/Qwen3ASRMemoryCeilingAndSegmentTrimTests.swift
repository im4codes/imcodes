import XCTest
@testable import MLXCommon
@testable import Qwen3ASR
@testable import StreamingSpeechPlugin

final class Qwen3ASRMemoryCeilingAndSegmentTrimTests: XCTestCase {
    private let mb = 1024 * 1024
    private let gb = 1024 * 1024 * 1024

    func testDefaultCeilingBoundsIosAndPreservesMacOS() {
        // iOS: tight Jetsam-safe freed-buffer ceiling (<= 64 MB, floor 16 MB at >= 2 GB RAM, 0 at 0/negative).
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 0, isIos: true), 0)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: -1024, isIos: true), 0)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 512 * mb, isIos: true), 8 * mb)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 1 * gb, isIos: true), 16 * mb)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 2 * gb, isIos: true), 32 * mb)
        for ramGB in [4, 6, 8, 12, 16] {
            let ceiling = MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: ramGB * gb, isIos: true)
            XCTAssertEqual(ceiling, 64 * mb, "iOS \(ramGB) GB device must cap default MLX cache at 64 MB")
        }

        // macOS: preserve existing min(2 GB, RAM / 4) policy unchanged.
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 0, isIos: false), 0)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: -1024, isIos: false), 0)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 4 * gb, isIos: false), 1 * gb)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 8 * gb, isIos: false), 2 * gb)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 16 * gb, isIos: false), 2 * gb)
        XCTAssertEqual(MLXCacheLimitPolicy.defaultCeiling(physicalMemoryBytes: 32 * gb, isIos: false), 2 * gb)
    }

    func testQwen3ASRCacheLimitsBoundIosAndPreserveMacOS() {
        // Zero / negative RAM guards.
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: 0, isIos: true), 0)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: -512, isIos: true), 0)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: 0, isIos: true), 0)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: -512, isIos: true), 0)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: 0, isIos: false), 0)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: 0, isIos: false), 0)

        // iOS: 0.6B small <= 64 MB, 1.7B large <= 128 MB across iPhone RAM tiers.
        for ramGB in [4, 6, 8, 12] {
            let small = Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: ramGB * gb, isIos: true)
            let large = Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: ramGB * gb, isIos: true)
            XCTAssertEqual(small, 64 * mb, "iOS \(ramGB) GB small model cache ceiling must be 64 MB")
            XCTAssertEqual(large, 128 * mb, "iOS \(ramGB) GB large model cache ceiling must be 128 MB")
        }
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: 2 * gb, isIos: true), 64 * mb)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: 1 * gb, isIos: true), 32 * mb)

        // macOS: preserve existing min(1 GB, RAM / 8) and min(4 GB, RAM / 4) ceilings.
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: 6 * gb, isIos: false), 768 * mb)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: 8 * gb, isIos: false), 1 * gb)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: 16 * gb, isIos: false), 1 * gb)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: 8 * gb, isIos: false), 2 * gb)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: 16 * gb, isIos: false), 4 * gb)
        XCTAssertEqual(Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: 32 * gb, isIos: false), 4 * gb)
    }

    func testShouldTrimMetalCacheOnSegmentCommit() {
        XCTAssertTrue(SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(cacheMemoryBytes: 0, isIos: true))
        XCTAssertTrue(SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(cacheMemoryBytes: 8 * mb, isIos: true))
        XCTAssertFalse(SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(cacheMemoryBytes: 0, isIos: false))
        XCTAssertFalse(SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(cacheMemoryBytes: 63 * mb, isIos: false))
        XCTAssertTrue(SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(cacheMemoryBytes: 64 * mb, isIos: false))
        XCTAssertTrue(SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(cacheMemoryBytes: 256 * mb, isIos: false))
    }

    func testSpeechWindowOnSegmentCommitFiresOnVadPauseAndCapacitySplitOnly() throws {
        var window = SpeechWindow()
        var commitCount = 0
        var decodeCalls = 0
        let voicedChunk = [Float](repeating: 0.2, count: SpeechWindow.stride)

        // Mid-segment 2s partial stride must NOT trigger onSegmentCommit (keep cachedAudioKV warm).
        try window.append(
            voicedChunk,
            speech: true,
            trailingSilence: 0,
            activeSamples: voicedChunk.count,
            decode: { _, _ in
                decodeCalls += 1
                return ("hello", [1, 2])
            },
            onSegmentCommit: { commitCount += 1 },
            emit: { _ in }
        )
        XCTAssertEqual(decodeCalls, 1)
        XCTAssertEqual(commitCount, 0)

        // VAD pause endpoint triggers exactly one segment commit callback.
        let pauseChunk = [Float](repeating: 0.0, count: SpeechWindow.vadPause)
        try window.append(
            pauseChunk,
            speech: false,
            trailingSilence: pauseChunk.count,
            activeSamples: 0,
            decode: { _, _ in
                decodeCalls += 1
                return ("hello world", [1, 2, 3])
            },
            onSegmentCommit: { commitCount += 1 },
            emit: { _ in }
        )
        XCTAssertEqual(commitCount, 1)

        // Continuous speech exceeding 13.5s segmentCapacity triggers split commit exactly once.
        let continuousSpeech = [Float](repeating: 0.2, count: SpeechWindow.segmentCapacity + SpeechWindow.stride)
        try window.append(
            continuousSpeech,
            speech: true,
            trailingSilence: 0,
            activeSamples: continuousSpeech.count,
            decode: { _, _ in
                decodeCalls += 1
                return ("long utterance", [4, 5])
            },
            onSegmentCommit: { commitCount += 1 },
            emit: { _ in }
        )
        XCTAssertEqual(commitCount, 2)

        // finish() does not invoke onSegmentCommit (endCapture owns final cache teardown).
        _ = try window.finish(decode: { _, _ in ("tail", [6]) })
        XCTAssertEqual(commitCount, 2)
    }

    func testLoadLocalAcquiresCeilingBeforeConversionAndClearsCacheAfterEval() throws {
        let qwenURL = packageRootURL().appendingPathComponent("Sources/Qwen3ASR/Qwen3ASR.swift")
        let source = try String(contentsOf: qwenURL, encoding: .utf8)
        guard let loadStart = source.range(of: "static func loadLocal(") else {
            return XCTFail("Missing loadLocal")
        }
        let body = String(source[loadStart.lowerBound...])
        guard let acquireRange = body.range(of: "model.mlxCacheLimitLease = Qwen3ASRCacheLimitCoordinator.shared.acquire("),
              let loadWeightsRange = body.range(of: "try WeightLoader.loadWeights("),
              let textEvalRange = body.range(of: "MLX.eval(textDecoder.parameters())"),
              let clearCacheRange = body.range(of: "Memory.clearCache()") else {
            return XCTFail("Missing expected cache ceiling / weight load / post-eval clear statements in loadLocal")
        }
        XCTAssertLessThan(acquireRange.lowerBound, loadWeightsRange.lowerBound)
        XCTAssertLessThan(textEvalRange.upperBound, clearCacheRange.lowerBound)
        XCTAssertTrue(body.contains("if canClearMetalCache()"))
    }

    func testWebContentProcessTerminationNotificationWiringAndClearAudioSegmentCache() throws {
        let pluginURL = packageRootURL().appendingPathComponent("Sources/StreamingSpeechPlugin/StreamingSpeechPlugin.swift")
        let pluginSource = try String(contentsOf: pluginURL, encoding: .utf8)
        XCTAssertTrue(pluginSource.contains("public static let webContentProcessDidTerminateNotification = Notification.Name(\"imcodes.webContentProcessDidTerminate\")"))
        XCTAssertTrue(pluginSource.contains("selector: #selector(handleWebContentProcessDidTerminate(_:))"))
        XCTAssertTrue(pluginSource.contains("name: Self.webContentProcessDidTerminateNotification"))
        XCTAssertTrue(pluginSource.contains("func tearDownOrphanedCaptureOnWebContentTerminated()"))
        XCTAssertTrue(pluginSource.contains("coordinator.abortCapture("))
        XCTAssertTrue(pluginSource.contains("stopRawPcmCaptureOnMain(nil, deactivateSession: true, flush: false, forceTeardown: true, allowWarmHold: false)"))
        XCTAssertTrue(pluginSource.contains("recognizer?.model.clearAudioSegmentCache()"))
        XCTAssertTrue(pluginSource.contains("decoder.onSegmentCommit()"))

        let appDelegateURL = packageRootURL()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("ios/App/App/AppDelegate.swift")
        let appDelegateSource = try String(contentsOf: appDelegateURL, encoding: .utf8)
        XCTAssertTrue(appDelegateSource.contains("StreamingSpeechPlugin.webContentProcessDidTerminateNotification"))
        XCTAssertTrue(appDelegateSource.contains("if Thread.isMainThread"))
        XCTAssertTrue(appDelegateSource.contains("phys_footprint="))
        XCTAssertTrue(appDelegateSource.contains("task_vm_info_data_t()"))
    }

    func testDefaultPrewarmRespectsRemoteRawPcmOwnershipAndReChecksOnWorker() {
        // Default prewarm (audioOnly omitted/false) MUST NOT load local MLX when raw PCM is active/pending.
        XCTAssertFalse(SpeechCoordinator.LocalRecognizerOwnershipPolicy.shouldPrewarmLocalRecognizer(
            audioOnly: false,
            isBackgrounded: false,
            modelAvailable: true,
            hasActiveLocalCapture: false,
            isRawPcmActiveOrPending: true
        ))
        // audioOnly: true skips MLX warmup even when completely idle.
        XCTAssertFalse(SpeechCoordinator.LocalRecognizerOwnershipPolicy.shouldPrewarmLocalRecognizer(
            audioOnly: true,
            isBackgrounded: false,
            modelAvailable: true,
            hasActiveLocalCapture: false,
            isRawPcmActiveOrPending: false
        ))
        // Normal idle foreground local voice still allows default prewarm.
        XCTAssertTrue(SpeechCoordinator.LocalRecognizerOwnershipPolicy.shouldPrewarmLocalRecognizer(
            audioOnly: false,
            isBackgrounded: false,
            modelAvailable: true,
            hasActiveLocalCapture: false,
            isRawPcmActiveOrPending: false
        ))

        // Worker re-check prevents loading if raw PCM started between enqueue and worker execution.
        var rawPcmNowActive = true
        var modelLoadCount = 0
        let ranWhenBusy = SpeechCoordinator.LocalRecognizerOwnershipPolicy.runPrewarmIfEligible(
            canWarmup: { !rawPcmNowActive },
            loadRecognizer: { modelLoadCount += 1 }
        )
        XCTAssertFalse(ranWhenBusy)
        XCTAssertEqual(modelLoadCount, 0)

        rawPcmNowActive = false
        let ranWhenIdle = SpeechCoordinator.LocalRecognizerOwnershipPolicy.runPrewarmIfEligible(
            canWarmup: { !rawPcmNowActive },
            loadRecognizer: { modelLoadCount += 1 }
        )
        XCTAssertTrue(ranWhenIdle)
        XCTAssertEqual(modelLoadCount, 1)
    }

    func testSwitchingFromLocalAsrToRemoteRawPcmReleasesModelAfterStopCompletes() {
        let worker = DispatchQueue(label: "test.speech.switch.worker")
        let emitQueue = DispatchQueue(label: "test.speech.switch.emit")
        let coordinator = SpeechCoordinator(worker: worker, emitQueue: emitQueue) { _ in }

        var metalClearCount = 0
        let gate = MetalCacheClearGate(canExecuteMetalNow: { true }, runMetalClear: { metalClearCount += 1 })
        let store = SharedSpeechRecognizerStore(bundleResourceURL: nil, metalCacheClearGate: gate)
        var releaseCount = 0

        let readyExp = expectation(description: "local ASR started")
        _ = coordinator.beginStart(
            warmupSamples: 0,
            makeDecode: {
                SpeechCoordinator.Decoder(decode: { _, _, _ in ("local", [1]) })
            },
            onStartReady: { readyExp.fulfill() },
            onSetupFailureTeardown: {}
        )
        worker.sync {}
        XCTAssertTrue(coordinator.hasActiveCapture)

        // While local ASR is still active, unload is deferred (does not rip out model mid-stop).
        XCTAssertFalse(store.releaseIdleRecognizerIfPossible(
            hasActiveCapture: coordinator.hasActiveCapture,
            hasActiveExternalStream: false,
            clearPluginRecognizer: { releaseCount += 1 },
            canRunMetal: { true }
        ))
        XCTAssertEqual(releaseCount, 0)
        XCTAssertEqual(metalClearCount, 0)

        // Sequencing release onto endCapture's completion guarantees release runs once stoppedEmittedOwner is set.
        let stopExp = expectation(description: "local ASR stopped and unloaded")
        coordinator.endCapture(
            stopCompletion: { _ in
                let unloaded = store.releaseIdleRecognizerIfPossible(
                    hasActiveCapture: coordinator.hasActiveCapture,
                    hasActiveExternalStream: false,
                    clearPluginRecognizer: { releaseCount += 1 },
                    canRunMetal: { true }
                )
                XCTAssertTrue(unloaded)
                stopExp.fulfill()
            },
            stopAudio: {}
        )
        wait(for: [readyExp, stopExp], timeout: 5.0)
        XCTAssertFalse(coordinator.hasActiveCapture)
        XCTAssertEqual(releaseCount, 1)
        XCTAssertEqual(metalClearCount, 1)
    }

    func testAbortCaptureOnWebContentTerminationDiscardsTailAndAllowsNextCapture() {
        let worker = DispatchQueue(label: "test.speech.abort.worker")
        let emitQueue = DispatchQueue(label: "test.speech.abort.emit")
        let eventsLock = NSLock()
        var events: [SpeechCoordinator.Event] = []
        let coordinator = SpeechCoordinator(worker: worker, emitQueue: emitQueue) { event in
            eventsLock.lock()
            events.append(event)
            eventsLock.unlock()
        }

        let decodeLock = NSLock()
        var decodeCalls = 0
        var stopAudioCount = 0
        var cleanupCount = 0

        // 1. Active capture with buffered speech + tail audio: abortCapture must skip final decode and stale events.
        let owner1 = coordinator.beginStart(
            warmupSamples: 0,
            makeDecode: {
                SpeechCoordinator.Decoder(decode: { _, _, _ in
                    decodeLock.lock()
                    decodeCalls += 1
                    decodeLock.unlock()
                    return ("stale text", [1, 2])
                })
            },
            onStartReady: {},
            onSetupFailureTeardown: {}
        )
        worker.sync {}
        let tailSamples = [Float](repeating: 0.25, count: SpeechWindow.stride)
        let acceptedBeforeAbort = coordinator.admitAndOffer(
            owner: owner1,
            onOverloadTeardown: {},
            produce: { .samples(tailSamples) }
        )
        XCTAssertTrue(acceptedBeforeAbort)
        coordinator.abortCapture(
            stopAudio: { stopAudioCount += 1 },
            onAbortCleanup: { cleanupCount += 1 }
        )

        // Samples arriving after termination must be rejected immediately.
        let acceptedAfterAbort = coordinator.admitAndOffer(
            owner: owner1,
            onOverloadTeardown: {},
            produce: { .samples(tailSamples) }
        )
        XCTAssertFalse(acceptedAfterAbort)
        worker.sync {}
        emitQueue.sync {}

        XCTAssertEqual(stopAudioCount, 1)
        XCTAssertEqual(cleanupCount, 1)
        XCTAssertEqual(decodeCalls, 0)
        XCTAssertFalse(coordinator.hasActiveCapture)
        eventsLock.lock()
        let emittedAfterAbort = events
        eventsLock.unlock()
        XCTAssertTrue(emittedAfterAbort.isEmpty, "Unexpected stale events after abortCapture: \(emittedAfterAbort)")

        // 2. Queued makeDecode setup must abort before running if WebContent terminates while worker is busy.
        let gateSem = DispatchSemaphore(value: 0)
        worker.async { _ = gateSem.wait(timeout: .now() + 5.0) }
        var queuedSetupRan = false
        _ = coordinator.beginStart(
            warmupSamples: 0,
            makeDecode: {
                queuedSetupRan = true
                return SpeechCoordinator.Decoder(decode: { _, _, _ in ("should not run", [3]) })
            },
            onStartReady: {},
            onSetupFailureTeardown: {}
        )
        coordinator.abortCapture(stopAudio: {})
        gateSem.signal()
        worker.sync {}
        emitQueue.sync {}
        XCTAssertFalse(queuedSetupRan)

        // 3. In-flight makeDecode setup interleaved with abortCapture must NOT resurrect the aborted decoder.
        let inFlightSetupEntered = DispatchSemaphore(value: 0)
        let allowInFlightSetupReturn = DispatchSemaphore(value: 0)
        var inFlightStaleDecoderCalls = 0
        let ownerInFlight = coordinator.beginStart(
            warmupSamples: 0,
            makeDecode: {
                inFlightSetupEntered.signal()
                _ = allowInFlightSetupReturn.wait(timeout: .now() + 5.0)
                return SpeechCoordinator.Decoder(decode: { _, _, _ in
                    inFlightStaleDecoderCalls += 1
                    return ("revived", [9])
                })
            },
            onStartReady: {},
            onSetupFailureTeardown: {}
        )
        XCTAssertEqual(inFlightSetupEntered.wait(timeout: .now() + 5.0), .success)
        coordinator.abortCapture(stopAudio: {})
        allowInFlightSetupReturn.signal()
        // Offer/endCapture cannot resurrect the aborted owner.
        XCTAssertFalse(coordinator.admitAndOffer(owner: ownerInFlight, onOverloadTeardown: {}, produce: { .samples(tailSamples) }))
        worker.sync {}
        emitQueue.sync {}
        XCTAssertEqual(inFlightStaleDecoderCalls, 0)
        XCTAssertFalse(coordinator.hasActiveCapture)

        // 4. Reloaded page can immediately start a new capture cleanly.
        var nextSetupRan = false
        _ = coordinator.beginStart(
            warmupSamples: 0,
            makeDecode: {
                nextSetupRan = true
                return SpeechCoordinator.Decoder(decode: { _, _, _ in ("fresh", [4]) })
            },
            onStartReady: {},
            onSetupFailureTeardown: {}
        )
        worker.sync {}
        XCTAssertTrue(nextSetupRan)
        XCTAssertTrue(coordinator.hasActiveCapture)
        coordinator.abortCapture(stopAudio: {})
    }

    func testWebContentTerminationTeardownReclaimsOrphanedAsrTapDuringRawPcmHandoff() {
        // Exact handoff state: ASR tap 1 still installed (epoch 1), raw PCM start was pending (epoch 2),
        // then raw pending is cancelled by WebContent termination.
        XCTAssertFalse(AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
            capturedAsrOwner: 0,
            sessionOwner: .asr(1),
            activeAsrTapOwner: 1,
            activeRawPcmTapOwner: nil,
            isRawPcmCaptureActive: false,
            hasPendingRawPcmStart: false
        ))
        XCTAssertFalse(AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
            capturedRawPcmOwner: 0,
            sessionOwner: .asr(1),
            activeAsrTapOwner: 1,
            activeRawPcmTapOwner: nil,
            hasPendingRawPcmStart: false
        ))

        // Dedicated WebContent termination policy reclaims the orphaned ASR tap exactly once.
        XCTAssertTrue(AudioCaptureTeardownPolicy.shouldStopCaptureAudioOnWebContentTermination(
            sessionOwner: .asr(1),
            activeAsrTapOwner: 1,
            activeRawPcmTapOwner: nil,
            isRawPcmCaptureActive: false,
            hasPendingRawPcmStart: false,
            capturedMetricsEpoch: 2,
            sessionHardwareEpoch: 1
        ))
        // After tap teardown sets sessionOwner = .none and clears activeAsrTapOwner, it does NOT double-stop.
        XCTAssertFalse(AudioCaptureTeardownPolicy.shouldStopCaptureAudioOnWebContentTermination(
            sessionOwner: .none,
            activeAsrTapOwner: nil,
            activeRawPcmTapOwner: nil,
            isRawPcmCaptureActive: false,
            hasPendingRawPcmStart: false,
            capturedMetricsEpoch: 2,
            sessionHardwareEpoch: 1
        ))
        // Must NOT kill a newer post-reload session or active TTS.
        XCTAssertFalse(AudioCaptureTeardownPolicy.shouldStopCaptureAudioOnWebContentTermination(
            sessionOwner: .asr(2),
            activeAsrTapOwner: 2,
            activeRawPcmTapOwner: nil,
            isRawPcmCaptureActive: false,
            hasPendingRawPcmStart: false,
            capturedMetricsEpoch: 2,
            sessionHardwareEpoch: 3
        ))
        XCTAssertFalse(AudioCaptureTeardownPolicy.shouldStopCaptureAudioOnWebContentTermination(
            sessionOwner: .tts,
            activeAsrTapOwner: nil,
            activeRawPcmTapOwner: nil,
            isRawPcmCaptureActive: false,
            hasPendingRawPcmStart: false,
            capturedMetricsEpoch: 2,
            sessionHardwareEpoch: 1
        ))
    }

    func testRemoteVoicePrewarmAudioOnlyAndIdleRecognizerReleaseGuards() throws {
        var isForeground = true
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { isForeground },
            runMetalClear: { metalClearCount += 1 }
        )
        let store = SharedSpeechRecognizerStore(bundleResourceURL: nil, metalCacheClearGate: gate)

        // Must NOT unload while local capture or Watch external stream is active.
        var clearedPlugin = false
        XCTAssertFalse(store.releaseIdleRecognizerIfPossible(
            hasActiveCapture: true,
            hasActiveExternalStream: false,
            clearPluginRecognizer: { clearedPlugin = true },
            canRunMetal: { isForeground }
        ))
        XCTAssertFalse(store.releaseIdleRecognizerIfPossible(
            hasActiveCapture: false,
            hasActiveExternalStream: true,
            clearPluginRecognizer: { clearedPlugin = true },
            canRunMetal: { isForeground }
        ))
        XCTAssertFalse(clearedPlugin)
        XCTAssertEqual(metalClearCount, 0)

        // When idle in foreground, unloads plugin recognizer and clears Metal cache immediately.
        XCTAssertTrue(store.releaseIdleRecognizerIfPossible(
            hasActiveCapture: false,
            hasActiveExternalStream: false,
            clearPluginRecognizer: { clearedPlugin = true },
            canRunMetal: { isForeground }
        ))
        XCTAssertTrue(clearedPlugin)
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)

        // When idle in background, unloads Swift reference but defers Metal clear until foreground.
        isForeground = false
        clearedPlugin = false
        XCTAssertTrue(store.releaseIdleRecognizerIfPossible(
            hasActiveCapture: false,
            hasActiveExternalStream: false,
            clearPluginRecognizer: { clearedPlugin = true },
            canRunMetal: { isForeground }
        ))
        XCTAssertTrue(clearedPlugin)
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertTrue(gate.hasPendingClear)

        let pluginURL = packageRootURL().appendingPathComponent("Sources/StreamingSpeechPlugin/StreamingSpeechPlugin.swift")
        let pluginSource = try String(contentsOf: pluginURL, encoding: .utf8)
        XCTAssertTrue(pluginSource.contains("let audioOnly = call.getBool(\"audioOnly\") ?? false"))
        XCTAssertTrue(pluginSource.contains("SpeechCoordinator.LocalRecognizerOwnershipPolicy.shouldPrewarmLocalRecognizer("))
        XCTAssertTrue(pluginSource.contains("self.releaseIdleLocalRecognizerForRemoteVoice(forAttemptId: attemptId)"))
        XCTAssertFalse(pluginSource.contains("self.releaseIdleLocalRecognizerForRemoteVoice()"))
        XCTAssertTrue(pluginSource.contains("onFinished: { [weak self] in"))
    }

    func testColdStartInitNormalStopFlushesFinalTextWhileAbortDiscardsTail() {
        let speechSamples = [Float](repeating: 0.25, count: SpeechWindow.stride)

        // Case A: normal endCapture while makeDecode is blocked MUST wait for init and emit final text.
        do {
            let worker = DispatchQueue(label: "test.speech.coldstart.normal.worker")
            let emitQueue = DispatchQueue(label: "test.speech.coldstart.normal.emit")
            let eventsLock = NSLock()
            var finals: [String] = []
            var stopError: String?
            let stopExp = expectation(description: "normal cold-start stop completes")
            let setupEntered = DispatchSemaphore(value: 0)
            let releaseSetup = DispatchSemaphore(value: 0)

            let coordinator = SpeechCoordinator(worker: worker, emitQueue: emitQueue) { event in
                if case .final(let text) = event {
                    eventsLock.lock()
                    finals.append(text)
                    eventsLock.unlock()
                }
            }
            let owner = coordinator.beginStart(
                warmupSamples: 0,
                makeDecode: {
                    setupEntered.signal()
                    _ = releaseSetup.wait(timeout: .now() + 5.0)
                    return SpeechCoordinator.Decoder(decode: { _, _, _ in ("buffered words", [1, 2]) })
                },
                onStartReady: {},
                onSetupFailureTeardown: {}
            )
            XCTAssertEqual(setupEntered.wait(timeout: .now() + 5.0), .success)
            XCTAssertTrue(coordinator.admitAndOffer(owner: owner, onOverloadTeardown: {}, produce: { .samples(speechSamples) }))
            coordinator.endCapture(
                stopCompletion: { err in
                    stopError = err
                    stopExp.fulfill()
                },
                stopAudio: {}
            )
            releaseSetup.signal()
            wait(for: [stopExp], timeout: 5.0)
            XCTAssertNil(stopError)
            eventsLock.lock()
            let recordedFinals = finals
            eventsLock.unlock()
            XCTAssertEqual(recordedFinals, ["buffered words"])
        }

        // Case B: abortCapture (WebContent termination) under the same blocked init MUST discard tail with zero decode.
        do {
            let worker = DispatchQueue(label: "test.speech.coldstart.abort.worker")
            let emitQueue = DispatchQueue(label: "test.speech.coldstart.abort.emit")
            let eventsLock = NSLock()
            var emittedEvents: [SpeechCoordinator.Event] = []
            var decodeCalls = 0
            let setupEntered = DispatchSemaphore(value: 0)
            let releaseSetup = DispatchSemaphore(value: 0)

            let coordinator = SpeechCoordinator(worker: worker, emitQueue: emitQueue) { event in
                eventsLock.lock()
                emittedEvents.append(event)
                eventsLock.unlock()
            }
            let owner = coordinator.beginStart(
                warmupSamples: 0,
                makeDecode: {
                    setupEntered.signal()
                    _ = releaseSetup.wait(timeout: .now() + 5.0)
                    return SpeechCoordinator.Decoder(decode: { _, _, _ in
                        decodeCalls += 1
                        return ("must not emit", [3, 4])
                    })
                },
                onStartReady: {},
                onSetupFailureTeardown: {}
            )
            XCTAssertEqual(setupEntered.wait(timeout: .now() + 5.0), .success)
            XCTAssertTrue(coordinator.admitAndOffer(owner: owner, onOverloadTeardown: {}, produce: { .samples(speechSamples) }))
            coordinator.abortCapture(stopAudio: {})
            releaseSetup.signal()
            worker.sync {}
            emitQueue.sync {}
            XCTAssertEqual(decodeCalls, 0)
            eventsLock.lock()
            let recordedEvents = emittedEvents
            eventsLock.unlock()
            XCTAssertTrue(recordedEvents.isEmpty, "Expected zero stale events after abort, got: \(recordedEvents)")
        }
    }

    private func packageRootURL() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
