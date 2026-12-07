import XCTest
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
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            sessionIdentifier: nil,
            urlSessionConfiguration: .ephemeral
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
}
