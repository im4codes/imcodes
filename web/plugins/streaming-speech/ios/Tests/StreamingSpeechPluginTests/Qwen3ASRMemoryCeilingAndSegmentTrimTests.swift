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
        XCTAssertTrue(pluginSource.contains("endCapture(nil, deactivateSession: true, forceTeardown: true, allowWarmHold: false)"))
        XCTAssertTrue(pluginSource.contains("stopRawPcmCaptureOnMain(nil, deactivateSession: true, flush: false, forceTeardown: true, allowWarmHold: false)"))
        XCTAssertTrue(pluginSource.contains("recognizer?.model.clearAudioSegmentCache()"))
        XCTAssertTrue(pluginSource.contains("onSegmentCommit: {\n                        decoder.onSegmentCommit()\n                    }") || pluginSource.contains("decoder.onSegmentCommit()"))

        let appDelegateURL = packageRootURL()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("ios/App/App/AppDelegate.swift")
        let appDelegateSource = try String(contentsOf: appDelegateURL, encoding: .utf8)
        XCTAssertTrue(appDelegateSource.contains("StreamingSpeechPlugin.webContentProcessDidTerminateNotification"))
        XCTAssertTrue(appDelegateSource.contains("phys_footprint="))
        XCTAssertTrue(appDelegateSource.contains("task_vm_info_data_t()"))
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
        XCTAssertTrue(pluginSource.contains("if !audioOnly && !backgrounded && self.modelAvailable"))
        XCTAssertTrue(pluginSource.contains("self.releaseIdleLocalRecognizerForRemoteVoice()"))
    }

    private func packageRootURL() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
