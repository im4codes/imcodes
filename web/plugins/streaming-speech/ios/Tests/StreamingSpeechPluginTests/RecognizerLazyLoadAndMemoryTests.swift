import XCTest
@testable import StreamingSpeechPlugin

final class RecognizerLazyLoadAndMemoryTests: XCTestCase {
    func testHandleMemoryWarningReleasesPluginAndCachedRecognizerWhenIdleInForeground() {
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { true },
            runMetalClear: { metalClearCount += 1 }
        )
        let store = SharedSpeechRecognizerStore(
            bundleResourceURL: nil,
            metalCacheClearGate: gate
        )

        var clearedPluginRecognizer = false
        let released = store.handleMemoryWarning(
            hasActiveCapture: false,
            hasActiveExternalStream: false,
            clearPluginRecognizer: { clearedPluginRecognizer = true },
            canRunMetal: { true }
        )

        XCTAssertTrue(released)
        XCTAssertTrue(clearedPluginRecognizer)
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testHandleMemoryWarningReleasesPluginRecognizerInBackgroundWhileDeferringMetalClearUntilForeground() {
        var isForeground = false
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { isForeground },
            runMetalClear: { metalClearCount += 1 }
        )
        let store = SharedSpeechRecognizerStore(
            bundleResourceURL: nil,
            metalCacheClearGate: gate
        )

        var clearedPluginRecognizer = false
        let released = store.handleMemoryWarning(
            hasActiveCapture: false,
            hasActiveExternalStream: false,
            clearPluginRecognizer: { clearedPluginRecognizer = true },
            canRunMetal: { isForeground }
        )

        XCTAssertTrue(released)
        XCTAssertTrue(clearedPluginRecognizer)
        XCTAssertEqual(metalClearCount, 0)
        XCTAssertTrue(gate.hasPendingClear)

        isForeground = true
        XCTAssertTrue(gate.flushPendingIfPossible { true })
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertFalse(gate.hasPendingClear)
    }

    func testHandleMemoryWarningPreservesRecognizerDuringActiveCaptureOrWatchExternalStream() {
        var metalClearCount = 0
        let gate = MetalCacheClearGate(
            canExecuteMetalNow: { true },
            runMetalClear: { metalClearCount += 1 }
        )
        let store = SharedSpeechRecognizerStore(
            bundleResourceURL: nil,
            metalCacheClearGate: gate
        )

        var clearedDuringPhoneCapture = false
        let releasedOnPhoneCapture = store.handleMemoryWarning(
            hasActiveCapture: true,
            hasActiveExternalStream: false,
            clearPluginRecognizer: { clearedDuringPhoneCapture = true },
            canRunMetal: { true }
        )
        XCTAssertFalse(releasedOnPhoneCapture)
        XCTAssertFalse(clearedDuringPhoneCapture)
        XCTAssertEqual(metalClearCount, 1)

        var clearedDuringWatchStream = false
        let releasedOnWatchStream = store.handleMemoryWarning(
            hasActiveCapture: false,
            hasActiveExternalStream: true,
            clearPluginRecognizer: { clearedDuringWatchStream = true },
            canRunMetal: { false }
        )
        XCTAssertFalse(releasedOnWatchStream)
        XCTAssertFalse(clearedDuringWatchStream)
        XCTAssertEqual(metalClearCount, 1)
        XCTAssertTrue(gate.hasPendingClear)
    }

    func testWatchAsrBridgeHasActiveExternalStreamIsFalseWhenIdle() {
        WatchAsrBridge.shared.cancelExternalStream()
        XCTAssertFalse(WatchAsrBridge.shared.hasActiveExternalStream)
    }

    func testStreamingSpeechPluginAvoidsEagerWarmupInLoadDidBecomeActiveAndDownload() throws {
        let pluginUrl = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/StreamingSpeechPlugin/StreamingSpeechPlugin.swift")
        let source = try String(contentsOf: pluginUrl, encoding: .utf8)

        let loadBody = try sliceMethodBody(in: source, signature: "public override func load()")
        XCTAssertTrue(loadBody.contains("SharedSpeechRecognizerStore.shared.verifyLocalModelsIfPresent()"))
        XCTAssertFalse(loadBody.contains("warmUpRecognizerOnWorkerIfIdle"))

        let activeBody = try sliceMethodBody(in: source, signature: "@objc private func didBecomeActive(_ notification: Notification)")
        XCTAssertTrue(activeBody.contains("SharedSpeechRecognizerStore.shared.verifyLocalModelsIfPresent()"))
        XCTAssertTrue(activeBody.contains("flushPendingIfPossible"))
        XCTAssertFalse(activeBody.contains("warmUpRecognizerOnWorkerIfIdle"))

        let downloadBody = try sliceMethodBody(in: source, signature: "@objc public func downloadOfflineModel(_ call: CAPPluginCall)")
        XCTAssertFalse(downloadBody.contains("warmUpRecognizerOnWorkerIfIdle"))

        let prewarmBody = try sliceMethodBody(in: source, signature: "@objc public func prewarm(_ call: CAPPluginCall)")
        XCTAssertTrue(prewarmBody.contains("warmUpRecognizerOnWorkerIfIdle()"))

        let memWarnBody = try sliceMethodBody(in: source, signature: "@objc private func didReceiveMemoryWarning(_ notification: Notification)")
        XCTAssertTrue(memWarnBody.contains("hasActiveExternalStream"))
        XCTAssertTrue(memWarnBody.contains("handleMemoryWarning"))
    }

    private func sliceMethodBody(in source: String, signature: String) throws -> String {
        guard let sigRange = source.range(of: signature) else {
            throw NSError(domain: "RecognizerLazyLoadAndMemoryTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "Missing signature: \(signature)"])
        }
        guard let openBrace = source[sigRange.upperBound...].firstIndex(of: "{") else {
            throw NSError(domain: "RecognizerLazyLoadAndMemoryTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing opening brace: \(signature)"])
        }
        var depth = 0
        var idx = openBrace
        while idx < source.endIndex {
            let ch = source[idx]
            if ch == "{" { depth += 1 }
            else if ch == "}" {
                depth -= 1
                if depth == 0 {
                    return String(source[sigRange.lowerBound...idx])
                }
            }
            idx = source.index(after: idx)
        }
        throw NSError(domain: "RecognizerLazyLoadAndMemoryTests", code: 3, userInfo: [NSLocalizedDescriptionKey: "Unclosed brace: \(signature)"])
    }
}
