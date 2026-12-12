import XCTest
@testable import Qwen3ASR
@testable import StreamingSpeechPlugin

private final class LockedBool {
    private let lock = NSLock()
    private var storage: Bool

    init(_ initialValue: Bool) {
        self.storage = initialValue
    }

    var value: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            return storage
        }
        set {
            lock.lock()
            storage = newValue
            lock.unlock()
        }
    }
}

final class MetalCacheClearGateTests: XCTestCase {
    func testClearOrDeferSkipsMetalClearInBackgroundAndCoalescesUntilForegroundFlush() {
        var isForeground = false
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { isForeground },
            runMetalClear: { metalClearCount += 1 }
        )

        // Multiple background memory warnings coalesce into a single deferred flush with zero Metal syncs.
        XCTAssertFalse(gate.clearOrDefer { true })
        XCTAssertFalse(gate.clearOrDefer { true })
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // Flush still respects background state if foreground has not arrived yet.
        XCTAssertFalse(gate.flushPendingIfPossible { true })
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // Returning to foreground flushes once and clears pending state.
        isForeground = true
        XCTAssertTrue(gate.flushPendingIfPossible { true })
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)

        // Subsequent flush is a no-op until another deferred clear arrives.
        XCTAssertFalse(gate.flushPendingIfPossible { true })
        XCTAssertEqual(metalClearCount, 1)
    }

    func testClearOrDeferAndFlushAbortWhenReBackgroundedBeforeMetalExecution() {
        var checkCount = 0
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { true },
            runMetalClear: { metalClearCount += 1 }
        )

        // App becomes backgrounded right before the final execution barrier inside clearOrDefer.
        let cleared = gate.clearOrDefer {
            checkCount += 1
            return checkCount == 1
        }
        XCTAssertFalse(cleared)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // App briefly returns to foreground then re-backgrounds before flush barrier executes.
        var flushChecks = 0
        let flushed = gate.flushPendingIfPossible {
            flushChecks += 1
            return flushChecks == 1
        }
        XCTAssertFalse(flushed)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // Clean foreground return flushes once.
        XCTAssertTrue(gate.flushPendingIfPossible { true })
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testWorkerBackgroundDeferralAndDidBecomeActiveFlushRespectsActiveCaptureAndBackgroundRace() {
        let worker = DispatchQueue(label: "test.metal-cache-gate.worker")
        let coordinator = SpeechCoordinator(worker: worker, emitQueue: .main) { _ in }
        let foregroundOnMain = LockedBool(false)
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { foregroundOnMain.value },
            runMetalClear: { metalClearCount += 1 }
        )

        // 1. Background memory warning: Swift prefix caches clear while Metal purge is deferred.
        coordinator.setBackgrounded(true)
        var swiftCacheCleared = false
        let bgExp = expectation(description: "background memory warning processed")
        coordinator.worker.async {
            swiftCacheCleared = true
            _ = gate.clearOrDefer { !coordinator.isBackgroundedNow() }
            bgExp.fulfill()
        }
        wait(for: [bgExp], timeout: 2.0)
        XCTAssertTrue(swiftCacheCleared)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // 2. Enqueue Metal clear while foreground, then transition to background before worker executes it.
        let enqueueBarrierEntered = DispatchSemaphore(value: 0)
        let releaseEnqueueBarrier = DispatchSemaphore(value: 0)
        foregroundOnMain.value = true
        coordinator.setBackgrounded(false)
        coordinator.worker.async {
            enqueueBarrierEntered.signal()
            releaseEnqueueBarrier.wait()
        }
        let deferredRaceExp = expectation(description: "foreground clear caught background transition")
        coordinator.worker.async {
            _ = gate.clearOrDefer { !coordinator.isBackgroundedNow() }
            deferredRaceExp.fulfill()
        }
        enqueueBarrierEntered.wait()
        foregroundOnMain.value = false
        coordinator.setBackgrounded(true)
        releaseEnqueueBarrier.signal()
        wait(for: [deferredRaceExp], timeout: 2.0)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // 3. Brief foreground return interrupted by immediate backgrounding before worker flush executes.
        let flushBarrierEntered = DispatchSemaphore(value: 0)
        let releaseFlushBarrier = DispatchSemaphore(value: 0)
        foregroundOnMain.value = true
        coordinator.setBackgrounded(false)
        coordinator.worker.async {
            flushBarrierEntered.signal()
            releaseFlushBarrier.wait()
        }
        let abortedExp = expectation(description: "aborted foreground flush")
        coordinator.worker.async {
            _ = gate.flushPendingIfPossible {
                !coordinator.isBackgroundedNow() && !coordinator.hasActiveCapture
            }
            abortedExp.fulfill()
        }
        flushBarrierEntered.wait()
        foregroundOnMain.value = false
        coordinator.setBackgrounded(true)
        releaseFlushBarrier.signal()
        wait(for: [abortedExp], timeout: 2.0)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // 4. Active capture suppresses flush on foreground activation until capture ends cleanly.
        foregroundOnMain.value = true
        coordinator.setBackgrounded(false)
        _ = coordinator.beginStart(
            makeDecode: { nil },
            onStartReady: {},
            onSetupFailureTeardown: {}
        )
        let activeCaptureExp = expectation(description: "flush skipped during active capture")
        coordinator.worker.async {
            _ = gate.flushPendingIfPossible {
                !coordinator.isBackgroundedNow() && !coordinator.hasActiveCapture
            }
            activeCaptureExp.fulfill()
        }
        wait(for: [activeCaptureExp], timeout: 2.0)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // 5. End capture while still in foreground -> deferred clear drains cleanly on worker.
        let stopExp = expectation(description: "endCapture completes")
        coordinator.endCapture(stopCompletion: { _ in stopExp.fulfill() }, stopAudio: {})
        wait(for: [stopExp], timeout: 2.0)

        let cleanFlushExp = expectation(description: "clean foreground flush")
        coordinator.worker.async {
            _ = gate.flushPendingIfPossible {
                !coordinator.isBackgroundedNow() && !coordinator.hasActiveCapture
            }
            cleanFlushExp.fulfill()
        }
        wait(for: [cleanFlushExp], timeout: 2.0)
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testSharedSpeechRecognizerStoreDelegatesMetalClearThroughGate() throws {
        let modelsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("metal-gate-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: modelsDir) }

        var foreground = false
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { foreground },
            runMetalClear: { metalClearCount += 1 }
        )
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { request, _ in
            XCTFail("Unexpected network call to \(request.url?.absoluteString ?? "unknown")")
            return (503, nil, URLError(.cannotConnectToHost))
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { IosSpeechNetworkStatus(networkType: .wifi) },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        let store = SharedSpeechRecognizerStore(
            downloader: downloader,
            bundleResourceURL: nil,
            metalCacheClearGate: gate
        )

        store.clearInferenceCaches { foreground }
        store.clearRecognizer { foreground }
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        foreground = true
        XCTAssertTrue(gate.flushPendingIfPossible())
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testDeleteDownloadedModelsThreadsCanRunMetalAndDefersUntilForeground() throws {
        let modelsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("metal-delete-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: modelsDir) }

        var isForegroundActive = false
        var coordinatorBackgrounded = false
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { isForegroundActive },
            runMetalClear: { metalClearCount += 1 }
        )
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { request, _ in
            XCTFail("Unexpected network call to \(request.url?.absoluteString ?? "unknown")")
            return (503, nil, URLError(.cannotConnectToHost))
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { IosSpeechNetworkStatus(networkType: .wifi) },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        let store = SharedSpeechRecognizerStore(
            downloader: downloader,
            bundleResourceURL: nil,
            metalCacheClearGate: gate
        )

        // Even when coordinator isn't backgrounded, inactive/background UIKit gate blocks delete Metal clear.
        let inactiveDeleteExp = expectation(description: "delete completes while inactive")
        store.deleteDownloadedModels(canRunMetal: { !coordinatorBackgrounded }) { result in
            XCTAssertEqual(result["deleted"] as? Bool, true)
            inactiveDeleteExp.fulfill()
        }
        wait(for: [inactiveDeleteExp], timeout: 10.0)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // When UIKit becomes active but coordinator is still backgrounded/capturing, delete still defers.
        isForegroundActive = true
        coordinatorBackgrounded = true
        let coordBlockedExp = expectation(description: "delete defers while coordinator backgrounded")
        store.deleteDownloadedModels(canRunMetal: { !coordinatorBackgrounded }) { result in
            XCTAssertEqual(result["deleted"] as? Bool, true)
            coordBlockedExp.fulfill()
        }
        wait(for: [coordBlockedExp], timeout: 10.0)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // Clean foreground active flush runs once.
        coordinatorBackgrounded = false
        XCTAssertTrue(gate.flushPendingIfPossible { !coordinatorBackgrounded })
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testBarrierEvaluatesCanExecuteMetalNowBeforeCoordinatorCheckSoWillResignDuringMainSyncDefers() {
        let worker = DispatchQueue(label: "test.metal-barrier-order.worker")
        let coordinator = SpeechCoordinator(worker: worker, emitQueue: .main) { _ in }
        var simulateWillResignDuringMainSync = true
        var metalClearCount = 0
        var metalSyncCount = 0

        let gate = MetalCacheClearGate(
            canExecuteMetalNow: {
                // Simulates willResignActive running on main while DispatchQueue.main.sync waits,
                // marking the coordinator backgrounded while UIApplication.applicationState still looks active.
                if simulateWillResignDuringMainSync {
                    coordinator.setBackgrounded(true)
                }
                return true
            },
            runMetalClear: { metalClearCount += 1 },
            runMetalSync: { metalSyncCount += 1 }
        )

        coordinator.setBackgrounded(false)
        XCTAssertFalse(gate.clearOrDefer { !coordinator.isBackgroundedNow() })
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // Simulate foreground resume racing with immediate willResignActive inside main.sync.
        coordinator.setBackgrounded(false)
        XCTAssertFalse(gate.flushPendingIfPossible { !coordinator.isBackgroundedNow() && !coordinator.hasActiveCapture })
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // Same ordering guarantee applies to stream synchronization on decode cancel/exit.
        coordinator.setBackgrounded(false)
        var deferredCount = 0
        XCTAssertFalse(
            gate.synchronizeStreamOrDefer(
                canRunMetal: { !coordinator.isBackgroundedNow() },
                onDefer: { deferredCount += 1 }
            )
        )
        XCTAssertEqual(metalSyncCount, 0)
        XCTAssertEqual(deferredCount, 1)
        XCTAssertTrue(gate.hasPendingClear)

        // Once foreground settles without resigning active during main.sync, flush drains cleanly.
        simulateWillResignDuringMainSync = false
        coordinator.setBackgrounded(false)
        XCTAssertTrue(gate.flushPendingIfPossible { !coordinator.isBackgroundedNow() && !coordinator.hasActiveCapture })
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testWithStreamCleanupSkipsMetalSyncWhenBackgroundedOnCancelAndDrainsOnForegroundReturn() {
        let worker = DispatchQueue(label: "test.stream-cleanup.worker")
        let coordinator = SpeechCoordinator(worker: worker, emitQueue: .main) { _ in }
        var isAppActive = true
        var metalSyncCount = 0
        var metalClearCount = 0
        var swiftCacheClearCount = 0

        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { isAppActive },
            runMetalClear: { metalClearCount += 1 },
            runMetalSync: { metalSyncCount += 1 }
        )

        // 1. Foreground decode completion or foreground user-stop runs synchronous stream sync cleanly.
        let fgValue = Qwen3ASRModel.withStreamCleanup(synchronizeStream: {
            _ = gate.synchronizeStreamOrDefer(
                canRunMetal: { !coordinator.isBackgroundedNow() },
                onDefer: { swiftCacheClearCount += 1 }
            )
        }) {
            "ok"
        }
        XCTAssertEqual(fgValue, "ok")
        XCTAssertEqual(metalSyncCount, 1)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertEqual(swiftCacheClearCount, 0)
        XCTAssertFalse(gate.hasPendingClear)

        // 2. Background transition mid-decode triggers CancellationError: defer skips Stream.synchronize(),
        // drops Swift inference caches, and marks MetalCacheClearGate pending.
        XCTAssertThrowsError(
            try Qwen3ASRModel.withStreamCleanup(synchronizeStream: {
                _ = gate.synchronizeStreamOrDefer(
                    canRunMetal: { !coordinator.isBackgroundedNow() },
                    onDefer: { swiftCacheClearCount += 1 }
                )
            }) {
                isAppActive = false
                coordinator.setBackgrounded(true)
                throw CancellationError()
            }
        ) { error in
            XCTAssertTrue(error is CancellationError)
        }
        XCTAssertEqual(metalSyncCount, 1, "Background cancellation must not invoke Stream.synchronize()")
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertEqual(swiftCacheClearCount, 1)
        XCTAssertTrue(gate.hasPendingClear)

        // 3. Flush still stays deferred while backgrounded.
        XCTAssertFalse(gate.flushPendingIfPossible { !coordinator.isBackgroundedNow() })
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        // 4. Returning to active foreground drains the pending GPU work safely once.
        isAppActive = true
        coordinator.setBackgrounded(false)
        XCTAssertTrue(gate.flushPendingIfPossible { !coordinator.isBackgroundedNow() })
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testDefaultUiKitGateRequiresActiveStateAndBlocksNonActiveTransitions() {
        var metalClearCount = 0
        var metalSyncCount = 0
        let gate = MetalCacheClearGate(
            runMetalClear: { metalClearCount += 1 },
            runMetalSync: { metalSyncCount += 1 }
        )

        #if canImport(UIKit)
        let isActive = MetalCacheClearGate.isAppActiveOnMain()
        if !isActive {
            XCTAssertTrue(MetalCacheClearGate.isAppBackgroundedOnMain())
            XCTAssertFalse(gate.clearOrDefer { true })
            XCTAssertFalse(gate.synchronizeStreamOrDefer(canRunMetal: { true }))
            XCTAssertEqual(metalClearCount, 0)
            XCTAssertEqual(metalSyncCount, 0)
            XCTAssertTrue(gate.hasPendingClear)
        }
        #endif
    }
}
