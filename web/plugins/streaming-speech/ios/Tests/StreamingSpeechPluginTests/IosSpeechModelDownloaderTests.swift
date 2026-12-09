import CryptoKit
import XCTest
@testable import StreamingSpeechPlugin

final class MockSpeechRequestControl: @unchecked Sendable {
    private let condition = NSCondition()
    private var cancelled = false

    func cancel() {
        condition.lock()
        cancelled = true
        condition.broadcast()
        condition.unlock()
    }

    var isCancelled: Bool {
        condition.lock()
        defer { condition.unlock() }
        return cancelled
    }

    @discardableResult
    func waitUntilCancelled(timeout: TimeInterval) -> Bool {
        condition.lock()
        defer { condition.unlock() }
        let deadline = Date().addingTimeInterval(timeout)
        while !cancelled {
            if !condition.wait(until: deadline) {
                return cancelled
            }
        }
        return true
    }
}

final class MockSpeechAssetURLProtocol: URLProtocol, @unchecked Sendable {
    typealias RequestHandler = (URLRequest, MockSpeechRequestControl) -> (Int, Data?, Error?)

    private static let handlerHeaderName = "X-Mock-Speech-Handler-ID"
    private static let handlerLock = NSLock()
    private static var handlers: [String: RequestHandler] = [:]
    private static let deliveryQueue = DispatchQueue(
        label: "com.im.codes.speech-model-downloader-tests.mock-url-protocol",
        qos: .userInitiated,
        attributes: .concurrent
    )

    private let stateLock = NSRecursiveLock()
    private let requestControl = MockSpeechRequestControl()
    private var stopped = false

    static func registerHandler(_ handler: @escaping RequestHandler) -> String {
        let id = UUID().uuidString
        handlerLock.withLock {
            handlers[id] = handler
        }
        return id
    }

    static func unregisterHandler(_ id: String) {
        handlerLock.withLock {
            handlers.removeValue(forKey: id)
        }
    }

    static func makeSessionConfiguration(
        timeoutForRequest: TimeInterval = 5,
        timeoutForResource: TimeInterval = 10,
        handler: @escaping RequestHandler
    ) -> (config: URLSessionConfiguration, handlerID: String) {
        let handlerID = registerHandler(handler)
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeoutForRequest
        config.timeoutIntervalForResource = timeoutForResource
        config.protocolClasses = [MockSpeechAssetURLProtocol.self]
        config.httpAdditionalHeaders = [handlerHeaderName: handlerID]
        return (config, handlerID)
    }

    private static func handler(for request: URLRequest) -> RequestHandler? {
        guard let id = request.value(forHTTPHeaderField: handlerHeaderName) else {
            return nil
        }
        return handlerLock.withLock { handlers[id] }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler(for: request) else {
            deliverErrorIfNotStopped(URLError(.badURL))
            return
        }
        let capturedRequest = request
        let control = requestControl
        Self.deliveryQueue.async { [weak self] in
            guard let self else { return }
            let (statusCode, data, error) = handler(capturedRequest, control)
            if control.isCancelled || self.isStopped {
                return
            }
            if let error {
                self.deliverErrorIfNotStopped(error)
                return
            }
            self.deliverResponseIfNotStopped(for: capturedRequest, statusCode: statusCode, data: data)
        }
    }

    override func stopLoading() {
        stateLock.lock()
        stopped = true
        stateLock.unlock()
        requestControl.cancel()
    }

    private var isStopped: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return stopped
    }

    private func deliverErrorIfNotStopped(_ error: Error) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !stopped else { return }
        stopped = true
        client?.urlProtocol(self, didFailWithError: error)
    }

    private func deliverResponseIfNotStopped(for request: URLRequest, statusCode: Int, data: Data?) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !stopped else { return }
        stopped = true
        let url = request.url ?? URL(string: "https://example.com")!
        let response = HTTPURLResponse(url: url, statusCode: statusCode, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let data {
            client?.urlProtocol(self, didLoad: data)
        }
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class IosSpeechModelDownloaderTests: XCTestCase {
    private func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ios-speech-dl-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func makeFailOnNetworkConfig() -> (config: URLSessionConfiguration, handlerID: String) {
        MockSpeechAssetURLProtocol.makeSessionConfiguration { request, _ in
            XCTFail("Unexpected network call to \(request.url?.absoluteString ?? "unknown")")
            return (503, nil, URLError(.cannotConnectToHost))
        }
    }

    private static let wifiNetwork = IosSpeechNetworkStatus(networkType: .wifi)

    func testRequiredAssetManifestMatchesChecksumPinnedQwen3Asr06B4Bit() {
        XCTAssertEqual(IosSpeechModelDownloader.backgroundSessionIdentifier, "com.im.codes.qwen3asr-model-download")
        XCTAssertEqual(IosSpeechModelDownloader.defaultMirrorOrigins, ["https://huggingface.co", "https://hf-mirror.com"])
        let byName = Dictionary(uniqueKeysWithValues: IosSpeechModelDownloader.requiredAssets.map { ($0.filename, $0) })
        XCTAssertEqual(byName["config.json"]?.expectedSize, 7187)
        XCTAssertEqual(byName["config.json"]?.expectedSha256, "923618cf5ca452fda0253a6be5c1a17f94a2e4851d3b98beb45848565587bd72")
        XCTAssertEqual(byName["merges.txt"]?.expectedSize, 1_671_853)
        XCTAssertEqual(byName["model.safetensors"]?.expectedSize, 708_236_945)
        XCTAssertEqual(byName["model.safetensors"]?.expectedSha256, "70c7e67e588062adce4f10796e47ad42ead51c6671eda61a0987eae38ca95ddf")
        XCTAssertEqual(byName["model.safetensors.index.json"]?.expectedSize, 71814)
        XCTAssertEqual(byName["tokenizer_config.json"]?.expectedSize, 12487)
        XCTAssertEqual(byName["vocab.json"]?.expectedSize, 2_776_833)
        XCTAssertEqual(byName["hotwords.txt"]?.downloadable, false)
        XCTAssertEqual(byName["hotwords.txt"]?.expectedSize, 0)
    }

    func testDownloadsVerifiesSha256ExcludesFromBackupAndFallsBackToMirror() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("imcodes-speech-models/Qwen3-ASR-0.6B-MLX-4bit", isDirectory: true)

        let payloadA = Data("{\"ok\":true}".utf8)
        let payloadB = Data("weights-bytes".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payloadA.count), expectedSha256: sha256(payloadA)),
            IosSpeechModelAsset(filename: "model.safetensors", expectedSize: Int64(payloadB.count), expectedSha256: sha256(payloadB)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        // Pre-seed a corrupt truncated config.json and a stray .part file to verify cleanup + re-download.
        try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)
        try Data("bad".utf8).write(to: modelsDir.appendingPathComponent("config.json"))
        try Data("partial".utf8).write(to: modelsDir.appendingPathComponent("model.safetensors.part.stale"))

        let hostsLock = NSLock()
        var requestedHosts: [String] = []
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { request, _ in
            let url = request.url!
            hostsLock.withLock { requestedHosts.append(url.host ?? "") }
            if url.host == "huggingface.co" {
                return (503, nil, URLError(.timedOut))
            }
            if url.lastPathComponent == "config.json" { return (200, payloadA, nil) }
            if url.lastPathComponent == "model.safetensors" { return (200, payloadB, nil) }
            return (404, nil, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co", "https://hf-mirror.com"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        XCTAssertFalse(downloader.hasVerifiedLocalModels)

        let exp = expectation(description: "download completes via mirror fallback")
        var resultSuccess = false
        downloader.ensureDownloadedIfNeeded { ok in
            resultSuccess = ok
            exp.fulfill()
        }
        wait(for: [exp], timeout: 15)

        XCTAssertTrue(resultSuccess)
        XCTAssertTrue(downloader.hasVerifiedLocalModels)
        XCTAssertEqual(downloader.status, .ready)
        XCTAssertEqual(try Data(contentsOf: modelsDir.appendingPathComponent("config.json")), payloadA)
        XCTAssertEqual(try Data(contentsOf: modelsDir.appendingPathComponent("model.safetensors")), payloadB)
        XCTAssertTrue(FileManager.default.isReadableFile(atPath: modelsDir.appendingPathComponent("hotwords.txt").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: modelsDir.appendingPathComponent("model.safetensors.part.stale").path))
        let recordedHosts = hostsLock.withLock { requestedHosts }
        XCTAssertTrue(recordedHosts.contains("huggingface.co"))
        XCTAssertTrue(recordedHosts.contains("hf-mirror.com"))
        let resourceValues = try modelsDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(resourceValues.isExcludedFromBackup, true)
    }

    func testSharedSpeechRecognizerStorePrefersDownloadedModelsOverBundleFallback() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let downloadedDir = root.appendingPathComponent("downloaded", isDirectory: true)
        let bundleRoot = root.appendingPathComponent("bundle", isDirectory: true)
        let bundleModels = bundleRoot.appendingPathComponent("ios-models", isDirectory: true)
        try FileManager.default.createDirectory(at: downloadedDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: bundleModels, withIntermediateDirectories: true)

        let required = ["config.json", "model.safetensors", "vocab.json", "merges.txt", "tokenizer_config.json", "hotwords.txt"]
        let stubBytes = Data("ok".utf8)
        let stubSha = sha256(stubBytes)
        let testAssets = required.map {
            IosSpeechModelAsset(
                filename: $0,
                expectedSize: $0 == "hotwords.txt" ? 0 : Int64(stubBytes.count),
                expectedSha256: $0 == "hotwords.txt" ? IosSpeechModelDownloader.emptyFileSha256 : stubSha,
                downloadable: $0 != "hotwords.txt"
            )
        }

        let (config, handlerID) = makeFailOnNetworkConfig()
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: downloadedDir,
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }
        let store = SharedSpeechRecognizerStore(downloader: downloader, bundleResourceURL: bundleRoot)

        XCTAssertNil(store.modelRoot)
        XCTAssertFalse(store.hasRequiredModelFiles)

        for name in required {
            try (name == "hotwords.txt" ? Data() : stubBytes).write(to: bundleModels.appendingPathComponent(name))
        }
        XCTAssertEqual(store.modelRoot, bundleModels)
        XCTAssertTrue(store.hasRequiredModelFiles)

        for name in required {
            try (name == "hotwords.txt" ? Data() : stubBytes).write(to: downloadedDir.appendingPathComponent(name))
        }
        try Data("v1".utf8).write(to: downloadedDir.appendingPathComponent(IosSpeechModelDownloader.verifiedMarkerFilename))

        let exp = expectation(description: "async verification marks downloaded store ready")
        downloader.ensureDownloadedIfNeeded { ok in
            XCTAssertTrue(ok)
            exp.fulfill()
        }
        wait(for: [exp], timeout: 15)

        XCTAssertEqual(store.modelRoot, downloadedDir)
        XCTAssertTrue(store.hasRequiredModelFiles)
    }

    func testEnsureDownloadedReturnsImmediatelyBeforeWorkerVerificationCompletes() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)
        try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)

        let payload = Data("warm-model-payload".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]
        try payload.write(to: modelsDir.appendingPathComponent("config.json"))
        try Data().write(to: modelsDir.appendingPathComponent("hotwords.txt"))
        try Data("v1".utf8).write(to: modelsDir.appendingPathComponent(IosSpeechModelDownloader.verifiedMarkerFilename))

        final class VerifierGateState: @unchecked Sendable {
            let lock = NSLock()
            let startedExp: XCTestExpectation
            let allowFinish = DispatchSemaphore(value: 0)
            var startedSignaled = false
            var ranOffMainThread = false

            init(startedExp: XCTestExpectation) {
                self.startedExp = startedExp
            }
        }
        let startedExp = expectation(description: "async verification enters worker")
        let gateState = VerifierGateState(startedExp: startedExp)
        defer { gateState.allowFinish.signal() }

        let (config, handlerID) = makeFailOnNetworkConfig()
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            fileVerifier: { url, asset in
                let isMain = Thread.isMainThread
                gateState.lock.lock()
                gateState.ranOffMainThread = !isMain
                let shouldSignal = !gateState.startedSignaled && asset.downloadable
                if shouldSignal { gateState.startedSignaled = true }
                gateState.lock.unlock()
                if shouldSignal {
                    gateState.startedExp.fulfill()
                    _ = gateState.allowFinish.wait(timeout: .now() + 10)
                }
                return IosSpeechModelDownloader.verifyFile(at: url, asset: asset)
            },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }
        let store = SharedSpeechRecognizerStore(downloader: downloader, bundleResourceURL: root.appendingPathComponent("no-bundle"))

        var callbackResult: Bool?
        let readyExp = expectation(description: "async verification completes off main thread")
        store.ensureBackgroundModelDownloadIfNeeded { ok in
            callbackResult = ok
            readyExp.fulfill()
        }

        // Wait until worker starts hashing without blocking main thread on lower-QoS semaphore.
        wait(for: [startedExp], timeout: 15)
        XCTAssertNil(callbackResult)
        XCTAssertTrue(downloader.status.isDownloading)
        XCTAssertFalse(downloader.hasVerifiedLocalModels)
        XCTAssertFalse(store.hasRequiredModelFiles)

        gateState.allowFinish.signal()
        wait(for: [readyExp], timeout: 15)

        XCTAssertEqual(callbackResult, true)
        gateState.lock.lock()
        let ranOffMain = gateState.ranOffMainThread
        gateState.lock.unlock()
        XCTAssertTrue(ranOffMain)
        XCTAssertEqual(downloader.status, .ready)
        XCTAssertTrue(downloader.hasVerifiedLocalModels)
        XCTAssertEqual(store.modelRoot, modelsDir)
    }

    func testSameSizeCorruptFileFailsVerifyAllAssetsAndTriggersCleanRedownload() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)
        try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)

        let goodData = Data("good-data-12".utf8)
        let badSameSizeData = Data("xxxx-data-12".utf8)
        XCTAssertEqual(goodData.count, badSameSizeData.count)

        let asset = IosSpeechModelAsset(
            filename: "config.json",
            expectedSize: Int64(goodData.count),
            expectedSha256: sha256(goodData)
        )
        let hotwords = IosSpeechModelAsset(
            filename: "hotwords.txt",
            expectedSize: 0,
            expectedSha256: IosSpeechModelDownloader.emptyFileSha256,
            downloadable: false
        )

        try badSameSizeData.write(to: modelsDir.appendingPathComponent("config.json"))
        try Data().write(to: modelsDir.appendingPathComponent("hotwords.txt"))
        try Data("v1".utf8).write(to: modelsDir.appendingPathComponent(IosSpeechModelDownloader.verifiedMarkerFilename))

        let fetchLock = NSLock()
        var fetchCount = 0
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            fetchLock.withLock { fetchCount += 1 }
            return (200, goodData, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            assets: [asset, hotwords],
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        // Even with the verified marker on disk, same-size byte corruption must fail `hasVerifiedLocalModels` immediately.
        XCTAssertFalse(downloader.hasVerifiedLocalModels)
        XCTAssertFalse(downloader.verifyAllAssetsOnDisk())
        XCTAssertFalse(downloader.hasVerifiedLocalModels)

        let exp = expectation(description: "re-downloads corrupted file")
        var ok = false
        downloader.ensureDownloadedIfNeeded { result in
            ok = result
            exp.fulfill()
        }
        wait(for: [exp], timeout: 15)

        XCTAssertTrue(ok)
        XCTAssertEqual(fetchLock.withLock { fetchCount }, 1)
        XCTAssertTrue(downloader.verifyAllAssetsOnDisk())
        XCTAssertTrue(downloader.hasVerifiedLocalModels)
        XCTAssertEqual(try Data(contentsOf: modelsDir.appendingPathComponent("config.json")), goodData)

        // Post-ready same-size tampering must also invalidate the fingerprint snapshot immediately.
        let configURL = modelsDir.appendingPathComponent("config.json")
        try badSameSizeData.write(to: configURL, options: .atomic)
        try FileManager.default.setAttributes(
            [.modificationDate: Date().addingTimeInterval(10)],
            ofItemAtPath: configURL.path
        )
        XCTAssertFalse(downloader.hasVerifiedLocalModels)

        let exp2 = expectation(description: "re-downloads post-ready corrupted file")
        var ok2 = false
        downloader.ensureDownloadedIfNeeded { result in
            ok2 = result
            exp2.fulfill()
        }
        wait(for: [exp2], timeout: 15)

        XCTAssertTrue(ok2)
        XCTAssertEqual(fetchLock.withLock { fetchCount }, 2)
        XCTAssertTrue(downloader.hasVerifiedLocalModels)
        XCTAssertEqual(try Data(contentsOf: configURL), goodData)
    }

    func testResolvedDefaultMirrorOriginsRoutesByRegionAndSanitizesCustomOverrides() {
        let suiteName = "IosSpeechModelDownloaderTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        // CN locale -> hf-mirror first
        XCTAssertEqual(
            IosSpeechModelDownloader.resolvedDefaultMirrorOrigins(
                locale: Locale(identifier: "zh_CN"),
                timeZone: TimeZone(identifier: "America/New_York")!,
                environment: [:],
                userDefaults: defaults
            ),
            ["https://hf-mirror.com", "https://huggingface.co"]
        )

        // China timezone even with en_US locale -> hf-mirror first
        XCTAssertEqual(
            IosSpeechModelDownloader.resolvedDefaultMirrorOrigins(
                locale: Locale(identifier: "en_US"),
                timeZone: TimeZone(identifier: "Asia/Shanghai")!,
                environment: [:],
                userDefaults: defaults
            ),
            ["https://hf-mirror.com", "https://huggingface.co"]
        )

        // Global locale + non-CN timezone -> huggingface first
        XCTAssertEqual(
            IosSpeechModelDownloader.resolvedDefaultMirrorOrigins(
                locale: Locale(identifier: "en_US"),
                timeZone: TimeZone(identifier: "America/Los_Angeles")!,
                environment: [:],
                userDefaults: defaults
            ),
            ["https://huggingface.co", "https://hf-mirror.com"]
        )

        // Env + UserDefaults custom mirrors prepended; invalid/empty entries ignored safely; duplicates deduplicated
        defaults.set(["https://r2.example.com/", "not-a-url", ""], forKey: IosSpeechModelDownloader.customMirrorDefaultsKey)
        XCTAssertEqual(
            IosSpeechModelDownloader.resolvedDefaultMirrorOrigins(
                locale: Locale(identifier: "en_US"),
                timeZone: TimeZone(identifier: "America/Los_Angeles")!,
                environment: [
                    IosSpeechModelDownloader.customMirrorEnvKey: " , ftp://bad.example, https://cdn.example.com/ , javascript:alert(1) "
                ],
                userDefaults: defaults
            ),
            [
                "https://cdn.example.com",
                "https://r2.example.com",
                "https://huggingface.co",
                "https://hf-mirror.com",
            ]
        )

        // Only invalid custom entries -> falls back cleanly to region defaults
        defaults.set(" , invalid-host , file:///etc/passwd", forKey: IosSpeechModelDownloader.customMirrorDefaultsKey)
        XCTAssertEqual(
            IosSpeechModelDownloader.resolvedDefaultMirrorOrigins(
                locale: Locale(identifier: "zh_CN"),
                timeZone: TimeZone(identifier: "Asia/Shanghai")!,
                environment: [IosSpeechModelDownloader.customMirrorEnvKey: "   , http://"],
                userDefaults: defaults
            ),
            ["https://hf-mirror.com", "https://huggingface.co"]
        )
    }

    func testStickyMirrorPromotesWorkingMirrorAcrossRemainingAssets() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)

        let payloadA = Data("{\"a\":1}".utf8)
        let payloadB = Data("merges-data".utf8)
        let payloadC = Data("vocab-data".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payloadA.count), expectedSha256: sha256(payloadA)),
            IosSpeechModelAsset(filename: "merges.txt", expectedSize: Int64(payloadB.count), expectedSha256: sha256(payloadB)),
            IosSpeechModelAsset(filename: "vocab.json", expectedSize: Int64(payloadC.count), expectedSha256: sha256(payloadC)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        let hostsLock = NSLock()
        var requestedHosts: [String] = []
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { request, _ in
            let url = request.url!
            let host = url.host ?? ""
            hostsLock.withLock { requestedHosts.append(host) }
            if host == "blocked.mirror.test" || host == "huggingface.co" {
                return (503, nil, URLError(.timedOut))
            }
            if url.lastPathComponent == "config.json" { return (200, payloadA, nil) }
            if url.lastPathComponent == "merges.txt" { return (200, payloadB, nil) }
            if url.lastPathComponent == "vocab.json" { return (200, payloadC, nil) }
            return (404, nil, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://blocked.mirror.test", "https://huggingface.co", "https://hf-mirror.com"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        XCTAssertEqual(downloader.mirrorOrigins, ["https://blocked.mirror.test", "https://huggingface.co", "https://hf-mirror.com"])

        let exp = expectation(description: "sticky mirror avoids retrying blocked mirrors on subsequent files")
        var ok = false
        downloader.ensureDownloadedIfNeeded { result in
            ok = result
            exp.fulfill()
        }
        wait(for: [exp], timeout: 15)

        XCTAssertTrue(ok)
        // Asset 1 fails blocked.mirror.test -> huggingface.co -> succeeds on hf-mirror.com;
        // Assets 2 and 3 go straight to hf-mirror.com without touching failed mirrors again.
        XCTAssertEqual(hostsLock.withLock { requestedHosts }, [
            "blocked.mirror.test",
            "huggingface.co",
            "hf-mirror.com",
            "hf-mirror.com",
            "hf-mirror.com",
        ])
        XCTAssertEqual(downloader.currentMirrorOrder, [
            "https://hf-mirror.com",
            "https://blocked.mirror.test",
            "https://huggingface.co",
        ])
    }

    func testSessionConfigurationDefaultsToWifiOnlyUnlessAllowCellularConfirmed() {
        let wifiConfig = IosSpeechModelDownloader.makeSessionConfiguration(
            sessionIdentifier: IosSpeechModelDownloader.backgroundSessionIdentifier,
            allowCellular: false
        )
        XCTAssertEqual(wifiConfig.identifier, IosSpeechModelDownloader.backgroundSessionIdentifier)
        XCTAssertFalse(wifiConfig.isDiscretionary)
        XCTAssertFalse(wifiConfig.allowsCellularAccess)
        XCTAssertFalse(wifiConfig.allowsExpensiveNetworkAccess)
        XCTAssertFalse(wifiConfig.allowsConstrainedNetworkAccess)

        let cellularConfig = IosSpeechModelDownloader.makeSessionConfiguration(
            sessionIdentifier: IosSpeechModelDownloader.cellularBackgroundSessionIdentifier,
            allowCellular: true
        )
        XCTAssertEqual(cellularConfig.identifier, IosSpeechModelDownloader.cellularBackgroundSessionIdentifier)
        XCTAssertFalse(cellularConfig.isDiscretionary)
        XCTAssertTrue(cellularConfig.allowsCellularAccess)
        XCTAssertTrue(cellularConfig.allowsExpensiveNetworkAccess)
        XCTAssertTrue(cellularConfig.allowsConstrainedNetworkAccess)
    }

    func testVerifyExistingLocalModelsIfPresentNeverTouchesNetworkWhenAbsentAndMarksReadyWhenValid() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)
        try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)

        let payload = Data("offline-weights".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        let fetchLock = NSLock()
        var fetchCount = 0
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            fetchLock.withLock { fetchCount += 1 }
            return (200, payload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co", "https://hf-mirror.com"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        // Fresh install: absent local files -> stays .idle, zero HTTP traffic.
        let freshExp = expectation(description: "fresh install stays idle without network")
        var freshReady = true
        downloader.verifyExistingLocalModelsIfPresent { ok in
            freshReady = ok
            freshExp.fulfill()
        }
        wait(for: [freshExp], timeout: 15)
        XCTAssertFalse(freshReady)
        XCTAssertEqual(fetchLock.withLock { fetchCount }, 0)
        XCTAssertEqual(downloader.status, .idle)
        XCTAssertFalse(downloader.hasVerifiedLocalModels)

        // Returning user with valid local files + marker -> marks .ready with zero HTTP traffic.
        try payload.write(to: modelsDir.appendingPathComponent("config.json"))
        try Data().write(to: modelsDir.appendingPathComponent("hotwords.txt"))
        try Data(IosSpeechModelDownloader.revision.utf8).write(
            to: modelsDir.appendingPathComponent(IosSpeechModelDownloader.verifiedMarkerFilename)
        )

        let warmExp = expectation(description: "returning install verifies locally without network")
        var warmReady = false
        downloader.verifyExistingLocalModelsIfPresent { ok in
            warmReady = ok
            warmExp.fulfill()
        }
        wait(for: [warmExp], timeout: 15)
        XCTAssertTrue(warmReady)
        XCTAssertEqual(fetchLock.withLock { fetchCount }, 0)
        XCTAssertEqual(downloader.status, .ready)
        XCTAssertTrue(downloader.hasVerifiedLocalModels)
    }

    func testCellularNetworkRequiresExplicitConfirmationBeforeDownloading() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)

        let payload = Data("cellular-ok".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        let fetchLock = NSLock()
        var fetchCount = 0
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            fetchLock.withLock { fetchCount += 1 }
            return (200, payload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { IosSpeechNetworkStatus(networkType: .cellular, isExpensive: true) },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        let deniedExp = expectation(description: "default allowCellular=false requires confirmation")
        var startResult: IosSpeechStartDownloadResult?
        downloader.startDownload(allowCellular: false) { result in
            startResult = result
            deniedExp.fulfill()
        }
        wait(for: [deniedExp], timeout: 15)
        XCTAssertEqual(startResult?.started, false)
        XCTAssertEqual(startResult?.requiresCellularConfirmation, true)
        XCTAssertEqual(fetchLock.withLock { fetchCount }, 0)
        XCTAssertEqual(downloader.status, .idle)

        let confirmedExp = expectation(description: "confirmed allowCellular=true proceeds")
        var finishedOk = false
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: true) { ok in
            finishedOk = ok
            confirmedExp.fulfill()
        }
        wait(for: [confirmedExp], timeout: 15)
        XCTAssertTrue(finishedOk)
        XCTAssertEqual(fetchLock.withLock { fetchCount }, 1)
        XCTAssertEqual(downloader.status, .ready)
        XCTAssertTrue(downloader.hasVerifiedLocalModels)
    }

    func testCancelAndDeleteCleanlyAbortAndRemoveWeights() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)

        let payload = Data("model-bytes-for-delete".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        final class CancelTestState: @unchecked Sendable {
            enum Mode {
                case blockUntilCancelled
                case succeed
            }
            let lock = NSLock()
            let requestStartedExp: XCTestExpectation
            var mode: Mode = .blockUntilCancelled
            var signalledStart = false

            init(requestStartedExp: XCTestExpectation) {
                self.requestStartedExp = requestStartedExp
            }
        }

        let requestStartedExp = expectation(description: "in-flight download hits mock protocol")
        let state = CancelTestState(requestStartedExp: requestStartedExp)
        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, control in
            let currentMode: CancelTestState.Mode
            var shouldFulfillStart = false
            state.lock.lock()
            currentMode = state.mode
            if currentMode == .blockUntilCancelled && !state.signalledStart {
                state.signalledStart = true
                shouldFulfillStart = true
            }
            state.lock.unlock()
            if shouldFulfillStart {
                state.requestStartedExp.fulfill()
            }
            switch currentMode {
            case .blockUntilCancelled:
                _ = control.waitUntilCancelled(timeout: 10)
                return (0, nil, URLError(.cancelled))
            case .succeed:
                return (200, payload, nil)
            }
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co", "https://hf-mirror.com"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        let cancelExp = expectation(description: "cancel finishes pending completion with false")
        var cancelResult = true
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            cancelResult = ok
            cancelExp.fulfill()
        }
        wait(for: [requestStartedExp], timeout: 15)
        XCTAssertTrue(downloader.cancelDownload())
        wait(for: [cancelExp], timeout: 15)
        XCTAssertFalse(cancelResult)
        XCTAssertEqual(downloader.status, .idle)

        // Now complete a download and verify deleteDownloadedModels removes weights and marker.
        state.lock.withLock { state.mode = .succeed }
        let dlExp = expectation(description: "download completes before delete")
        var dlOk = false
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            dlOk = ok
            dlExp.fulfill()
        }
        wait(for: [dlExp], timeout: 15)
        XCTAssertTrue(dlOk)
        XCTAssertTrue(downloader.hasVerifiedLocalModels)

        let delExp = expectation(description: "delete clears weights and state")
        downloader.deleteDownloadedModels {
            delExp.fulfill()
        }
        wait(for: [delExp], timeout: 15)
        XCTAssertFalse(downloader.hasVerifiedLocalModels)
        XCTAssertEqual(downloader.status, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: modelsDir.appendingPathComponent("config.json").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: modelsDir.appendingPathComponent(IosSpeechModelDownloader.verifiedMarkerFilename).path))
    }

    func testCancelDuringStalledTransportDoesNotBlockOrClobberImmediateRestart() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)

        let stalePayload = Data("generation-1-payload".utf8)
        let freshPayload = Data("generation-2-payload".utf8)
        XCTAssertEqual(stalePayload.count, freshPayload.count)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(freshPayload.count), expectedSha256: sha256(freshPayload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        final class RestartRaceState: @unchecked Sendable {
            let lock = NSLock()
            let gen1EnteredExp: XCTestExpectation
            let gen1Release = DispatchSemaphore(value: 0)
            var requestIndex = 0
            init(gen1EnteredExp: XCTestExpectation) {
                self.gen1EnteredExp = gen1EnteredExp
            }
        }

        let gen1EnteredExp = expectation(description: "generation 1 transport starts")
        let raceState = RestartRaceState(gen1EnteredExp: gen1EnteredExp)
        defer { raceState.gen1Release.signal() }

        let (config, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration(
            timeoutForRequest: 10,
            timeoutForResource: 15
        ) { _, _ in
            let idx = raceState.lock.withLock { () -> Int in
                raceState.requestIndex += 1
                return raceState.requestIndex
            }
            if idx == 1 {
                raceState.gen1EnteredExp.fulfill()
                // Simulate a transport that lags slightly beyond cancelDownload() before unwinding.
                _ = raceState.gen1Release.wait(timeout: .now() + 10)
                return (200, stalePayload, nil)
            }
            return (200, freshPayload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: config,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        let gen1Exp = expectation(description: "gen1 finishes cancelled")
        var gen1Ok = true
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            gen1Ok = ok
            gen1Exp.fulfill()
        }
        wait(for: [gen1EnteredExp], timeout: 15)

        // Cancel generation 1 and immediately start generation 2 BEFORE releasing generation 1's handler.
        XCTAssertTrue(downloader.cancelDownload())
        wait(for: [gen1Exp], timeout: 15)
        XCTAssertFalse(gen1Ok)

        let gen2Exp = expectation(description: "gen2 succeeds immediately without waiting on stalled gen1")
        var gen2Ok = false
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            gen2Ok = ok
            gen2Exp.fulfill()
        }
        wait(for: [gen2Exp], timeout: 15)
        XCTAssertTrue(gen2Ok)
        XCTAssertEqual(downloader.status, .ready)
        XCTAssertEqual(try Data(contentsOf: modelsDir.appendingPathComponent("config.json")), freshPayload)

        // Now release generation 1's stalled transport and verify generation 2 remains untouched.
        raceState.gen1Release.signal()
        let drainExp = expectation(description: "local verification confirms gen2 remains ready")
        var drainOk = false
        downloader.verifyExistingLocalModelsIfPresent { ok in
            drainOk = ok
            drainExp.fulfill()
        }
        wait(for: [drainExp], timeout: 15)
        XCTAssertTrue(drainOk)
        XCTAssertEqual(downloader.status, .ready)
        XCTAssertEqual(try Data(contentsOf: modelsDir.appendingPathComponent("config.json")), freshPayload)
    }

    func testAppleHostedPrimarySuccessCellularGateFallbackAndCancel() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)
        let packDir = root.appendingPathComponent("apple-pack/ios-models", isDirectory: true)
        try FileManager.default.createDirectory(at: packDir, withIntermediateDirectories: true)

        let payload = Data("apple-hosted-or-https-bytes".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        // Case 1: Cellular confirmation gates Apple-hosted download BEFORE calling backend.downloadAssetPack.
        let mockBackend = MockAppleHostedBackend()
        let cellularNet = IosSpeechNetworkStatus(networkType: .cellular, isExpensive: true, isConstrained: false)
        let (noNetCfg, noNetHandlerID) = makeFailOnNetworkConfig()
        defer { MockSpeechAssetURLProtocol.unregisterHandler(noNetHandlerID) }
        let gatedDownloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: noNetCfg,
            networkStatusProvider: { cellularNet },
            assetPackBackend: mockBackend
        )
        defer { gatedDownloader.invalidateSession() }

        let gateExp = expectation(description: "cellular gate stops before apple-hosted backend")
        var gatedStart: IosSpeechStartDownloadResult?
        gatedDownloader.startDownload(allowCellular: false) { result in
            gatedStart = result
            gateExp.fulfill()
        }
        wait(for: [gateExp], timeout: 15)
        XCTAssertEqual(gatedStart?.started, false)
        XCTAssertEqual(gatedStart?.requiresCellularConfirmation, true)
        XCTAssertEqual(mockBackend.downloadCalls, 0)

        // Case 2: Apple-hosted download succeeds on Wi-Fi, updates progress, and resolves verifiedModelRoot to packDir.
        try payload.write(to: packDir.appendingPathComponent("config.json"))
        try Data().write(to: packDir.appendingPathComponent("hotwords.txt"))
        mockBackend.downloadHandler = { onProgress, completion in
            onProgress(0.5)
            completion(.success(packDir))
            return {}
        }

        let wifiNet = IosSpeechNetworkStatus(networkType: .wifi)
        let primaryDownloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: noNetCfg,
            networkStatusProvider: { wifiNet },
            assetPackBackend: mockBackend
        )
        defer { primaryDownloader.invalidateSession() }

        let readyExp = expectation(description: "apple-hosted download reaches ready")
        primaryDownloader.addReadyObserver {
            readyExp.fulfill()
        }
        primaryDownloader.startDownload(allowCellular: false)
        wait(for: [readyExp], timeout: 15)
        XCTAssertEqual(primaryDownloader.status, .ready)
        XCTAssertEqual(primaryDownloader.verifiedModelRoot?.standardizedFileURL, packDir.standardizedFileURL)

        // Delete invokes backend.removeAssetPack and clears local ready state.
        let delExp = expectation(description: "delete calls removeAssetPack")
        primaryDownloader.deleteDownloadedModels {
            delExp.fulfill()
        }
        wait(for: [delExp], timeout: 15)
        XCTAssertEqual(mockBackend.removeCalls, 1)
        XCTAssertFalse(primaryDownloader.hasVerifiedLocalModels)

        // Case 3: AssetPack unavailable seamlessly falls back to Phase 1 HTTPS downloader.
        let unavailableBackend = MockAppleHostedBackend()
        unavailableBackend.downloadHandler = { _, completion in
            completion(.failure(IosSpeechAssetPackBackendError.unavailable))
            return {}
        }
        let httpsRequestsLock = NSLock()
        var httpsRequests = 0
        let (cfg, fallbackHandlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            httpsRequestsLock.withLock { httpsRequests += 1 }
            return (200, payload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(fallbackHandlerID) }

        let fallbackDownloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: cfg,
            networkStatusProvider: { wifiNet },
            assetPackBackend: unavailableBackend
        )
        defer { fallbackDownloader.invalidateSession() }

        let fallbackExp = expectation(description: "fallback to HTTPS completes")
        fallbackDownloader.addReadyObserver {
            fallbackExp.fulfill()
        }
        fallbackDownloader.startDownload(allowCellular: false)
        wait(for: [fallbackExp], timeout: 15)
        XCTAssertEqual(httpsRequestsLock.withLock { httpsRequests }, 1)
        XCTAssertEqual(fallbackDownloader.verifiedModelRoot?.standardizedFileURL, modelsDir.standardizedFileURL)

        // Case 4: Cancel during Apple-hosted download, both before and after
        // downloadAssetPack returns its cancellation hook.
        for cancelBeforeRegistration in [true, false] {
            let cancelBackend = MockAppleHostedBackend()
            let startedExp = expectation(description: "cancelBackend downloadHandler starts")
            let allowHookRegistration = DispatchSemaphore(value: 0)
            let hookInvokedExp = expectation(description: "cancel hook invoked")
            defer { allowHookRegistration.signal() }

            cancelBackend.downloadHandler = { _, completion in
                startedExp.fulfill()
                if cancelBeforeRegistration {
                    // Reproduce the original race deterministically: the worker
                    // has started but has not yet handed its hook to the downloader.
                    XCTAssertEqual(allowHookRegistration.wait(timeout: .now() + 10), .success)
                }
                return {
                    // Even a late failure that would normally trigger HTTPS
                    // fallback must be ignored once the generation is cancelled.
                    completion(.failure(IosSpeechAssetPackBackendError.unavailable))
                    hookInvokedExp.fulfill()
                }
            }
            let cancelRequestsLock = NSLock()
            var cancelHttpsRequests = 0
            let (cancelCfg, cancelHandlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
                cancelRequestsLock.withLock { cancelHttpsRequests += 1 }
                return (503, nil, URLError(.cannotConnectToHost))
            }
            defer { MockSpeechAssetURLProtocol.unregisterHandler(cancelHandlerID) }

            let cancelDownloader = IosSpeechModelDownloader(
                modelsDirectory: modelsDir.appendingPathComponent("cancel-case-\(cancelBeforeRegistration)", isDirectory: true),
                mirrorOrigins: ["https://huggingface.co"],
                assets: testAssets,
                sessionIdentifier: nil,
                urlSessionConfiguration: cancelCfg,
                networkStatusProvider: { wifiNet },
                assetPackBackend: cancelBackend
            )
            defer { cancelDownloader.invalidateSession() }

            cancelDownloader.startDownload(allowCellular: false)
            wait(for: [startedExp], timeout: 15)

            if !cancelBeforeRegistration {
                // Local verification queues behind the backend registration on
                // the same serial workQueue and does not cancel the download.
                let registrationExp = expectation(description: "registration queued verification finishes")
                cancelDownloader.verifyExistingLocalModelsIfPresent { ok in
                    XCTAssertFalse(ok)
                    registrationExp.fulfill()
                }
                wait(for: [registrationExp], timeout: 15)
            }

            XCTAssertTrue(cancelDownloader.cancelDownload())
            allowHookRegistration.signal()
            wait(for: [hookInvokedExp], timeout: 15)
            XCTAssertEqual(cancelDownloader.status, .idle)

            // Drain work queued by the late backend completion before asserting
            // no fallback. Verification is local-only and doesn't change generation.
            let drainExp = expectation(description: "worker drained after late backend completion")
            cancelDownloader.verifyExistingLocalModelsIfPresent { ok in
                XCTAssertFalse(ok)
                drainExp.fulfill()
            }
            wait(for: [drainExp], timeout: 15)
            XCTAssertEqual(cancelRequestsLock.withLock { cancelHttpsRequests }, 0)
            XCTAssertEqual(cancelDownloader.status, .idle)
        }
    }

    func testAppleHostedRejectsWrongContentWrongSizeAndTamperedHotwordsAndFallsBackToHttps() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }

        let validPayload = Data("valid-apple-hosted-model-bytes".utf8)
        let sameSizeWrongPayload = Data("WRONG-apple-hosted-model-bytes".utf8)
        XCTAssertEqual(validPayload.count, sameSizeWrongPayload.count)
        let wrongSizePayload = Data("short".utf8)

        let testAssets = [
            IosSpeechModelAsset(
                filename: "config.json",
                expectedSize: Int64(validPayload.count),
                expectedSha256: sha256(validPayload)
            ),
            IosSpeechModelAsset(
                filename: "hotwords.txt",
                expectedSize: 0,
                expectedSha256: IosSpeechModelDownloader.emptyFileSha256,
                downloadable: false
            ),
        ]

        // 1) Wrong content with identical byte length: localModelRoot & verifyExistingLocalModelsIfPresent reject it.
        let wrongContentDir = root.appendingPathComponent("wrong-content", isDirectory: true)
        try FileManager.default.createDirectory(at: wrongContentDir, withIntermediateDirectories: true)
        try sameSizeWrongPayload.write(to: wrongContentDir.appendingPathComponent("config.json"))
        try Data().write(to: wrongContentDir.appendingPathComponent("hotwords.txt"))

        let verifyingBackend = MockAppleHostedBackend()
        verifyingBackend.localRoot = wrongContentDir
        let wifiNet = IosSpeechNetworkStatus(networkType: .wifi)
        let (noNetCfg, noNetHandlerID) = makeFailOnNetworkConfig()
        defer { MockSpeechAssetURLProtocol.unregisterHandler(noNetHandlerID) }
        let wrongContentDownloader = IosSpeechModelDownloader(
            modelsDirectory: root.appendingPathComponent("dl-wrong-content", isDirectory: true),
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: noNetCfg,
            networkStatusProvider: { wifiNet },
            assetPackBackend: verifyingBackend
        )
        defer { wrongContentDownloader.invalidateSession() }

        XCTAssertNil(verifyingBackend.localModelRoot(
            assetPackID: IosSpeechModelDownloader.appleAssetPackID,
            requiredAssets: testAssets,
            fileVerifier: { url, asset in IosSpeechModelDownloader.verifyFile(at: url, asset: asset) },
            fileManager: .default
        ))
        let exp1 = expectation(description: "wrong content verifyExistingLocalModelsIfPresent returns false")
        var ok1 = true
        wrongContentDownloader.verifyExistingLocalModelsIfPresent { ok in
            ok1 = ok
            exp1.fulfill()
        }
        wait(for: [exp1], timeout: 15)
        XCTAssertFalse(ok1)
        XCTAssertEqual(wrongContentDownloader.status, .idle)
        XCTAssertFalse(wrongContentDownloader.hasVerifiedLocalModels)
        XCTAssertNil(wrongContentDownloader.verifiedModelRoot)

        // 2) Wrong size: rejected cleanly as well.
        let wrongSizeDir = root.appendingPathComponent("wrong-size", isDirectory: true)
        try FileManager.default.createDirectory(at: wrongSizeDir, withIntermediateDirectories: true)
        try wrongSizePayload.write(to: wrongSizeDir.appendingPathComponent("config.json"))
        try Data().write(to: wrongSizeDir.appendingPathComponent("hotwords.txt"))
        verifyingBackend.localRoot = wrongSizeDir

        let exp2 = expectation(description: "wrong size verifyExistingLocalModelsIfPresent returns false")
        var ok2 = true
        wrongContentDownloader.verifyExistingLocalModelsIfPresent { ok in
            ok2 = ok
            exp2.fulfill()
        }
        wait(for: [exp2], timeout: 15)
        XCTAssertFalse(ok2)
        XCTAssertEqual(wrongContentDownloader.status, .idle)
        XCTAssertNil(wrongContentDownloader.verifiedModelRoot)

        // 3) Tampered non-downloadable hotwords.txt (must remain empty): rejected even when downloadable files match.
        let badHotwordsDir = root.appendingPathComponent("bad-hotwords", isDirectory: true)
        try FileManager.default.createDirectory(at: badHotwordsDir, withIntermediateDirectories: true)
        try validPayload.write(to: badHotwordsDir.appendingPathComponent("config.json"))
        try Data("tampered".utf8).write(to: badHotwordsDir.appendingPathComponent("hotwords.txt"))
        verifyingBackend.localRoot = badHotwordsDir
        XCTAssertNil(wrongContentDownloader.verifiedModelRoot)
        XCTAssertEqual(wrongContentDownloader.status, .idle)

        // 4) Even if a backend bypasses its own check and supplies a tampered/wrong-size root on download,
        // IosSpeechModelDownloader rejects it and falls back cleanly to HTTPS.
        let rawTamperedBackend = MockAppleHostedBackend()
        rawTamperedBackend.enforceIntegrityInMock = false
        rawTamperedBackend.localRoot = nil
        rawTamperedBackend.downloadHandler = { _, completion in
            completion(.success(wrongContentDir))
            return {}
        }

        let httpsRequestsLock = NSLock()
        var httpsRequests = 0
        let (cfg, fallbackHandlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            httpsRequestsLock.withLock { httpsRequests += 1 }
            return (200, validPayload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(fallbackHandlerID) }

        let fallbackModelsDir = root.appendingPathComponent("dl-fallback", isDirectory: true)
        let fallbackDownloader = IosSpeechModelDownloader(
            modelsDirectory: fallbackModelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: cfg,
            networkStatusProvider: { wifiNet },
            assetPackBackend: rawTamperedBackend
        )
        defer { fallbackDownloader.invalidateSession() }

        let fallbackExp = expectation(description: "tampered apple-hosted pack falls back to valid HTTPS download")
        fallbackDownloader.addReadyObserver {
            fallbackExp.fulfill()
        }
        fallbackDownloader.startDownload(allowCellular: false)
        wait(for: [fallbackExp], timeout: 15)
        XCTAssertEqual(httpsRequestsLock.withLock { httpsRequests }, 1)
        XCTAssertEqual(fallbackDownloader.status, .ready)
        XCTAssertEqual(fallbackDownloader.verifiedModelRoot?.standardizedFileURL, fallbackModelsDir.standardizedFileURL)
    }
}

private final class MockAppleHostedBackend: IosSpeechAssetPackBackend {
    var localRoot: URL?
    var enforceIntegrityInMock = true
    var downloadCalls = 0
    var removeCalls = 0
    var downloadHandler: ((@escaping (Double) -> Void, @escaping (Result<URL, Error>) -> Void) -> (() -> Void))?

    func localModelRoot(
        assetPackID: String,
        requiredAssets: [IosSpeechModelAsset],
        fileVerifier: @escaping IosSpeechModelDownloader.FileVerifier,
        fileManager: FileManager
    ) -> URL? {
        guard let candidate = localRoot else { return nil }
        if enforceIntegrityInMock {
            guard IosSpeechModelDownloader.verifyAssets(
                at: candidate,
                assets: requiredAssets,
                fileVerifier: fileVerifier,
                fileManager: fileManager
            ) else {
                return nil
            }
        }
        return candidate
    }

    func downloadAssetPack(
        assetPackID: String,
        requiredAssets: [IosSpeechModelAsset],
        fileVerifier: @escaping IosSpeechModelDownloader.FileVerifier,
        fileManager: FileManager,
        onProgress: @escaping (Double) -> Void,
        completion: @escaping (Result<URL, Error>) -> Void
    ) -> (() -> Void) {
        downloadCalls += 1
        if let handler = downloadHandler {
            return handler(onProgress, completion)
        }
        completion(.failure(IosSpeechAssetPackBackendError.unavailable))
        return {}
    }

    func removeAssetPack(assetPackID: String, completion: @escaping () -> Void) {
        removeCalls += 1
        localRoot = nil
        completion()
    }
}
