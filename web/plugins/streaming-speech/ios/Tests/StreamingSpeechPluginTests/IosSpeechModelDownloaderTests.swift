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
        qos: .default,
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
        _ = handlerLock.withLock {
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
    private final class DeferredAssetPackRemoveGate: @unchecked Sendable {
        private let lock = NSLock()
        private let queue = DispatchQueue(
            label: "com.im.codes.speech-model-downloader-tests.async-remove",
            qos: .default
        )
        private let beforeFinish: (() -> Void)?
        private var pendingFinish: (() -> Void)?
        private var released = false

        init(beforeFinish: (() -> Void)? = nil) {
            self.beforeFinish = beforeFinish
        }

        func capture(_ finishRemove: @escaping () -> Void) {
            let shouldDispatchImmediately = lock.withLock { () -> Bool in
                if released {
                    return true
                }
                pendingFinish = finishRemove
                return false
            }
            if shouldDispatchImmediately {
                let hook = beforeFinish
                queue.async {
                    hook?()
                    finishRemove()
                }
            }
        }

        func release() {
            let pending = lock.withLock { () -> (() -> Void)? in
                released = true
                let cb = pendingFinish
                pendingFinish = nil
                return cb
            }
            if let pending {
                let hook = beforeFinish
                queue.async {
                    hook?()
                    pending()
                }
            }
        }
    }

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

    func testCancelWithEqualTaskIdentifiersAcrossWifiAndCellularSessionsIsolatesNewTask() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models", isDirectory: true)

        let wifiPayload = Data("wifi-gen1-bytes".utf8)
        let cellularPayload = Data("cell-gen2-bytes".utf8)
        XCTAssertEqual(wifiPayload.count, cellularPayload.count)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(cellularPayload.count), expectedSha256: sha256(cellularPayload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        final class DualSessionState: @unchecked Sendable {
            let lock = NSLock()
            let wifiStartedExp: XCTestExpectation
            let cellEnteredExp: XCTestExpectation
            let allowCellFinish = DispatchSemaphore(value: 0)
            var wifiSession: URLSession?
            var wifiTask: URLSessionDownloadTask?
            var cellSession: URLSession?
            var cellTask: URLSessionDownloadTask?
            init(wifiStartedExp: XCTestExpectation, cellEnteredExp: XCTestExpectation) {
                self.wifiStartedExp = wifiStartedExp
                self.cellEnteredExp = cellEnteredExp
            }
        }

        let wifiStartedExp = expectation(description: "wifi task starts")
        let cellEnteredExp = expectation(description: "cellular task registered and in handler")
        let state = DualSessionState(wifiStartedExp: wifiStartedExp, cellEnteredExp: cellEnteredExp)
        defer { state.allowCellFinish.signal() }

        let (wifiCfg, wifiHandlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, control in
            state.wifiStartedExp.fulfill()
            _ = control.waitUntilCancelled(timeout: 10)
            return (0, nil, URLError(.cancelled))
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(wifiHandlerID) }

        let (cellCfg, cellHandlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            state.cellEnteredExp.fulfill()
            _ = state.allowCellFinish.wait(timeout: .now() + 10)
            return (200, cellularPayload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(cellHandlerID) }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: wifiCfg,
            cellularSessionConfiguration: cellCfg,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        downloader.onTaskRegisteredForTesting = { session, task in
            state.lock.withLock {
                if state.wifiTask == nil {
                    state.wifiSession = session
                    state.wifiTask = task
                } else if state.cellTask == nil {
                    state.cellSession = session
                    state.cellTask = task
                }
            }
        }

        let gen1CancelExp = expectation(description: "gen1 canceled")
        var gen1Ok = true
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            gen1Ok = ok
            gen1CancelExp.fulfill()
        }
        wait(for: [wifiStartedExp], timeout: 15)
        XCTAssertTrue(downloader.cancelDownload())
        wait(for: [gen1CancelExp], timeout: 15)
        XCTAssertFalse(gen1Ok)

        let gen2Lock = NSLock()
        var gen2CallbackCount = 0
        var gen2Ok = false
        let gen2Exp = expectation(description: "gen2 cellular completes cleanly")
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: true) { ok in
            gen2Lock.withLock {
                gen2CallbackCount += 1
                gen2Ok = ok
            }
            gen2Exp.fulfill()
        }
        wait(for: [cellEnteredExp], timeout: 15)

        let captured = state.lock.withLock { (state.wifiSession, state.wifiTask, state.cellSession, state.cellTask) }
        let oldWifiSession = try XCTUnwrap(captured.0)
        let oldWifiTask = try XCTUnwrap(captured.1)
        let newCellSession = try XCTUnwrap(captured.2)
        let newCellTask = try XCTUnwrap(captured.3)
        XCTAssertTrue(oldWifiSession !== newCellSession)
        XCTAssertEqual(oldWifiTask.taskIdentifier, newCellTask.taskIdentifier)

        // Inject delayed delegate callbacks for the old cancelled Wi-Fi task while cellular task #1 is live.
        downloader.urlSession(
            oldWifiSession,
            downloadTask: oldWifiTask,
            didWriteData: 500,
            totalBytesWritten: 500,
            totalBytesExpectedToWrite: 500
        )
        XCTAssertEqual(downloader.status, .downloading(progress: 0))

        downloader.urlSession(oldWifiSession, task: oldWifiTask, didCompleteWithError: URLError(.cancelled))
        XCTAssertEqual(gen2Lock.withLock { gen2CallbackCount }, 0)
        XCTAssertTrue(downloader.status.isDownloading)

        state.allowCellFinish.signal()
        wait(for: [gen2Exp], timeout: 15)
        XCTAssertEqual(gen2Lock.withLock { gen2CallbackCount }, 1)
        XCTAssertTrue(gen2Ok)
        XCTAssertEqual(downloader.status, .ready)
        XCTAssertTrue(downloader.hasVerifiedLocalModels)
        XCTAssertEqual(try Data(contentsOf: modelsDir.appendingPathComponent("config.json")), cellularPayload)
    }

    func testDeleteDownloadedModelsDefersCallbackRestartAndAsyncAssetPackRemoveBeforeNewDownload() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }

        let gen2Payload = Data("restarted-after-delete-payload".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(gen2Payload.count), expectedSha256: sha256(gen2Payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        // Part A: Re-entrant restart invoked from the cancelled ensure completion inside deleteDownloadedModels.
        let modelsDirA = root.appendingPathComponent("models-a", isDirectory: true)
        final class ReentrantDeleteState: @unchecked Sendable {
            let lock = NSLock()
            let gen1StartedExp: XCTestExpectation
            var allowGen2Success = false
            var gen1RequestSeen = false
            var httpsCount = 0
            init(gen1StartedExp: XCTestExpectation) {
                self.gen1StartedExp = gen1StartedExp
            }
        }
        let gen1StartedExp = expectation(description: "reentrant test gen1 enters handler")
        let stateA = ReentrantDeleteState(gen1StartedExp: gen1StartedExp)
        let (cfgA, handlerIDA) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, control in
            let succeed = stateA.lock.withLock { () -> Bool in
                stateA.httpsCount += 1
                if !stateA.gen1RequestSeen {
                    stateA.gen1RequestSeen = true
                    return false
                }
                return stateA.allowGen2Success
            }
            if !succeed {
                stateA.gen1StartedExp.fulfill()
                _ = control.waitUntilCancelled(timeout: 10)
                return (0, nil, URLError(.cancelled))
            }
            return (200, gen2Payload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerIDA) }

        let downloaderA = IosSpeechModelDownloader(
            modelsDirectory: modelsDirA,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: cfgA,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: nil
        )
        defer { downloaderA.invalidateSession() }

        let gen1Exp = expectation(description: "gen1 cancelled by delete")
        let gen2Exp = expectation(description: "gen2 restarted inside delete callback succeeds")
        var gen1Ok = true
        var gen2Ok = false
        downloaderA.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            gen1Ok = ok
            gen1Exp.fulfill()
            if !ok {
                downloaderA.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok2 in
                    gen2Ok = ok2
                    gen2Exp.fulfill()
                }
            }
        }
        wait(for: [gen1StartedExp], timeout: 15)

        stateA.lock.withLock { stateA.allowGen2Success = true }
        let delAExp = expectation(description: "deleteA completes before gen2 cleanup hazard")
        downloaderA.deleteDownloadedModels {
            delAExp.fulfill()
        }
        wait(for: [gen1Exp, delAExp, gen2Exp], timeout: 15)

        XCTAssertFalse(gen1Ok)
        XCTAssertTrue(gen2Ok)
        XCTAssertEqual(downloaderA.status, .ready)
        XCTAssertTrue(downloaderA.hasVerifiedLocalModels)
        XCTAssertEqual(try Data(contentsOf: modelsDirA.appendingPathComponent("config.json")), gen2Payload)
        XCTAssertTrue(FileManager.default.isReadableFile(atPath: modelsDirA.appendingPathComponent(IosSpeechModelDownloader.verifiedMarkerFilename).path))

        // Part B: Delayed async AssetPack removal blocks restart until removeAssetPack finishes.
        let modelsDirB = root.appendingPathComponent("models-b", isDirectory: true)
        let packDirB = root.appendingPathComponent("pack-b", isDirectory: true)
        try FileManager.default.createDirectory(at: packDirB, withIntermediateDirectories: true)
        try gen2Payload.write(to: packDirB.appendingPathComponent("config.json"))
        try Data().write(to: packDirB.appendingPathComponent("hotwords.txt"))

        let backendB = MockAppleHostedBackend()
        backendB.localRoot = packDirB
        backendB.downloadHandler = { _, completion in
            completion(.failure(IosSpeechAssetPackBackendError.unavailable))
            return {}
        }

        let httpsLockB = NSLock()
        var httpsCountB = 0
        let (cfgB, handlerIDB) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            httpsLockB.withLock { httpsCountB += 1 }
            return (200, gen2Payload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerIDB) }

        let removeStartedExp = expectation(description: "async removeAssetPack started")
        let removeGate = DeferredAssetPackRemoveGate {
            backendB.localRoot = nil
        }
        defer { removeGate.release() }
        backendB.removeHandler = { finishRemove in
            removeGate.capture(finishRemove)
            removeStartedExp.fulfill()
        }

        let downloaderB = IosSpeechModelDownloader(
            modelsDirectory: modelsDirB,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: cfgB,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: backendB
        )
        defer { downloaderB.invalidateSession() }
        XCTAssertTrue(downloaderB.hasVerifiedLocalModels)

        let delBExp = expectation(description: "async delete completes")
        downloaderB.deleteDownloadedModels {
            delBExp.fulfill()
        }
        wait(for: [removeStartedExp], timeout: 15)

        // While async removeAssetPack is still running, request restart.
        let postDeleteGen2Exp = expectation(description: "gen2 runs after async AssetPack remove completes")
        var postDeleteGen2Ok = false
        downloaderB.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            postDeleteGen2Ok = ok
            postDeleteGen2Exp.fulfill()
        }
        XCTAssertFalse(downloaderB.hasVerifiedLocalModels)
        XCTAssertEqual(httpsLockB.withLock { httpsCountB }, 0)
        XCTAssertEqual(downloaderB.status, .idle)

        removeGate.release()
        wait(for: [delBExp, postDeleteGen2Exp], timeout: 15)
        XCTAssertTrue(postDeleteGen2Ok)
        XCTAssertEqual(httpsLockB.withLock { httpsCountB }, 1)
        XCTAssertEqual(downloaderB.status, .ready)
        XCTAssertTrue(downloaderB.hasVerifiedLocalModels)
        XCTAssertEqual(try Data(contentsOf: modelsDirB.appendingPathComponent("config.json")), gen2Payload)
        XCTAssertTrue(FileManager.default.isReadableFile(atPath: modelsDirB.appendingPathComponent(IosSpeechModelDownloader.verifiedMarkerFilename).path))
    }

    func testCancelInsideDeleteCompletionAndReplayOnStartCancelsPendingRestartsWithoutTransport() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }

        let payload = Data("deferred-cancel-payload".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        // Case 1: cancelDownload() called synchronously inside deleteDownloadedModels's completion callback
        // sees queued deferred restarts, reports true, fail-completes them exactly once, and starts 0 transport.
        let backend1 = MockAppleHostedBackend()
        let removeStarted1 = expectation(description: "case1 removeAssetPack started")
        let removeGate1 = DeferredAssetPackRemoveGate()
        defer { removeGate1.release() }
        backend1.removeHandler = { finishRemove in
            removeGate1.capture(finishRemove)
            removeStarted1.fulfill()
        }
        let httpsLock1 = NSLock()
        var httpsCount1 = 0
        let (cfg1, handlerID1) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, _ in
            httpsLock1.withLock { httpsCount1 += 1 }
            return (200, payload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID1) }

        let downloader1 = IosSpeechModelDownloader(
            modelsDirectory: root.appendingPathComponent("models-cancel-del-cb", isDirectory: true),
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: cfg1,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: backend1
        )
        defer { downloader1.invalidateSession() }

        var cancelReportedPending = false
        let del1Exp = expectation(description: "delete1 completion runs cancelDownload")
        downloader1.deleteDownloadedModels {
            cancelReportedPending = downloader1.cancelDownload()
            del1Exp.fulfill()
        }
        wait(for: [removeStarted1], timeout: 15)

        let ensureLock1 = NSLock()
        var ensureCalls1 = 0
        var ensureOk1 = true
        let ensure1Exp = expectation(description: "deferred ensure fail-completes once")
        downloader1.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            ensureLock1.withLock {
                ensureCalls1 += 1
                ensureOk1 = ok
            }
            ensure1Exp.fulfill()
        }

        removeGate1.release()
        wait(for: [del1Exp, ensure1Exp], timeout: 15)
        XCTAssertTrue(cancelReportedPending)
        XCTAssertEqual(ensureLock1.withLock { ensureCalls1 }, 1)
        XCTAssertFalse(ensureLock1.withLock { ensureOk1 })
        XCTAssertEqual(httpsLock1.withLock { httpsCount1 }, 0)
        XCTAssertEqual(downloader1.status, .idle)

        // Case 2: Multiple deferred restarts queued while delete runs; first replayed onStart cancelsDownload(),
        // immediately cancelling remaining deferred starts with started=false / ok=false once.
        let backend2 = MockAppleHostedBackend()
        let removeStarted2 = expectation(description: "case2 removeAssetPack started")
        let removeGate2 = DeferredAssetPackRemoveGate()
        defer { removeGate2.release() }
        backend2.removeHandler = { finishRemove in
            removeGate2.capture(finishRemove)
            removeStarted2.fulfill()
        }
        let httpsLock2 = NSLock()
        var httpsCount2 = 0
        let (cfg2, handlerID2) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, control in
            httpsLock2.withLock { httpsCount2 += 1 }
            _ = control.waitUntilCancelled(timeout: 10)
            return (0, nil, URLError(.cancelled))
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID2) }

        let downloader2 = IosSpeechModelDownloader(
            modelsDirectory: root.appendingPathComponent("models-cancel-onstart", isDirectory: true),
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: cfg2,
            networkStatusProvider: { Self.wifiNetwork },
            assetPackBackend: backend2
        )
        defer { downloader2.invalidateSession() }

        let del2Exp = expectation(description: "delete2 finishes")
        downloader2.deleteDownloadedModels {
            del2Exp.fulfill()
        }
        wait(for: [removeStarted2], timeout: 15)

        let req2Lock = NSLock()
        var secondOnStartCount = 0
        var secondStartedFlag = true
        var cancelDuringFirstOnStart = false
        let req1OnStartExp = expectation(description: "first deferred startDownload runs onStart")
        let req2OnStartExp = expectation(description: "second deferred startDownload receives started=false")
        downloader2.startDownload(allowCellular: false) { res in
            if res.started {
                cancelDuringFirstOnStart = downloader2.cancelDownload()
            }
            req1OnStartExp.fulfill()
        }
        downloader2.startDownload(allowCellular: false) { res in
            req2Lock.withLock {
                secondOnStartCount += 1
                secondStartedFlag = res.started
            }
            req2OnStartExp.fulfill()
        }

        removeGate2.release()
        wait(for: [del2Exp, req1OnStartExp, req2OnStartExp], timeout: 15)
        XCTAssertTrue(cancelDuringFirstOnStart)
        XCTAssertEqual(req2Lock.withLock { secondOnStartCount }, 1)
        XCTAssertFalse(req2Lock.withLock { secondStartedFlag })
        XCTAssertEqual(downloader2.status, .idle)
    }

    func testCancelAndDeleteWithSynchronousEnsureRestartPreserveDownloadingSnapshot() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }

        let payload = Data("observer-sync-restart-payload".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        final class SyncRestartState: @unchecked Sendable {
            let lock = NSLock()
            let gen1StartedExp: XCTestExpectation
            let gen2EnteredExp: XCTestExpectation
            let gen3EnteredExp: XCTestExpectation
            let allowGen2Finish = DispatchSemaphore(value: 0)
            let allowGen3Finish = DispatchSemaphore(value: 0)
            var requestIndex = 0
            init(
                gen1StartedExp: XCTestExpectation,
                gen2EnteredExp: XCTestExpectation,
                gen3EnteredExp: XCTestExpectation
            ) {
                self.gen1StartedExp = gen1StartedExp
                self.gen2EnteredExp = gen2EnteredExp
                self.gen3EnteredExp = gen3EnteredExp
            }
        }

        let gen1StartedExp = expectation(description: "gen1 enters handler")
        let gen2EnteredExp = expectation(description: "gen2 enters handler and stalls")
        let gen3EnteredExp = expectation(description: "gen3 enters handler and stalls")
        let state = SyncRestartState(
            gen1StartedExp: gen1StartedExp,
            gen2EnteredExp: gen2EnteredExp,
            gen3EnteredExp: gen3EnteredExp
        )
        defer {
            state.allowGen2Finish.signal()
            state.allowGen3Finish.signal()
        }

        let (cfg, handlerID) = MockSpeechAssetURLProtocol.makeSessionConfiguration { _, control in
            let idx = state.lock.withLock { () -> Int in
                state.requestIndex += 1
                return state.requestIndex
            }
            if idx == 1 {
                state.gen1StartedExp.fulfill()
                _ = control.waitUntilCancelled(timeout: 10)
                return (0, nil, URLError(.cancelled))
            }
            if idx == 2 {
                state.gen2EnteredExp.fulfill()
                _ = state.allowGen2Finish.wait(timeout: .now() + 10)
                return (200, payload, nil)
            }
            state.gen3EnteredExp.fulfill()
            _ = state.allowGen3Finish.wait(timeout: .now() + 10)
            return (200, payload, nil)
        }
        defer { MockSpeechAssetURLProtocol.unregisterHandler(handlerID) }

        let expectedWifi = IosSpeechNetworkStatus(networkType: .wifi, isExpensive: false, isConstrained: false)
        let modelsDir = root.appendingPathComponent("models-observer", isDirectory: true)
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: cfg,
            networkStatusProvider: { expectedWifi },
            assetPackBackend: nil
        )
        defer { downloader.invalidateSession() }

        let obsLock = NSLock()
        var snapshots: [IosSpeechModelStatusSnapshot] = []
        downloader.addStatusObserver { snapshot in
            obsLock.withLock { snapshots.append(snapshot) }
        }

        let gen1Exp = expectation(description: "gen1 canceled")
        let gen2Exp = expectation(description: "gen2 completes after observer check")
        var gen1Ok = true
        var gen2Ok = false
        downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok in
            gen1Ok = ok
            gen1Exp.fulfill()
            if !ok {
                downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok2 in
                    gen2Ok = ok2
                    gen2Exp.fulfill()
                }
            }
        }
        wait(for: [gen1StartedExp], timeout: 15)
        XCTAssertTrue(downloader.cancelDownload())
        wait(for: [gen1Exp, gen2EnteredExp], timeout: 15)

        // While gen2 is actively downloading inside its handler, the last observed snapshot
        // must be .downloading with deterministic wifi network status (never overwritten by stale .idle).
        XCTAssertFalse(gen1Ok)
        XCTAssertTrue(downloader.status.isDownloading)
        let midSnapshots = obsLock.withLock { snapshots }
        let lastMid = try XCTUnwrap(midSnapshots.last)
        XCTAssertTrue(lastMid.status.isDownloading)
        XCTAssertEqual(lastMid.networkStatus, expectedWifi)

        state.allowGen2Finish.signal()
        wait(for: [gen2Exp], timeout: 15)
        XCTAssertTrue(gen2Ok)
        let finalSnapshots = obsLock.withLock { snapshots }
        XCTAssertEqual(finalSnapshots.last?.status, .ready)
        XCTAssertEqual(finalSnapshots.last?.networkStatus, expectedWifi)

        // Delete completion firing synchronous ensure restart must also publish .idle before .downloading,
        // leaving .downloading + expectedWifi as the last observed snapshot while gen3 is in flight.
        obsLock.withLock { snapshots.removeAll() }
        let delExp = expectation(description: "delete completes")
        let gen3Exp = expectation(description: "gen3 completes after delete restart")
        var gen3Ok = false
        downloader.deleteDownloadedModels {
            delExp.fulfill()
            downloader.ensureDownloadedIfNeeded(forceRetry: true, allowCellular: false) { ok3 in
                gen3Ok = ok3
                gen3Exp.fulfill()
            }
        }
        wait(for: [delExp, gen3EnteredExp], timeout: 15)
        XCTAssertTrue(downloader.status.isDownloading)
        let delMidSnapshots = obsLock.withLock { snapshots }
        XCTAssertTrue(delMidSnapshots.last?.status.isDownloading == true)
        XCTAssertEqual(delMidSnapshots.last?.networkStatus, expectedWifi)

        state.allowGen3Finish.signal()
        wait(for: [gen3Exp], timeout: 15)
        XCTAssertTrue(gen3Ok)
        XCTAssertEqual(obsLock.withLock { snapshots.last?.status }, .ready)
        XCTAssertEqual(obsLock.withLock { snapshots.last?.networkStatus }, expectedWifi)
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

    func testColdStartHighQoSDownloadProbesNetworkAndRequiresCellularConfirmationWithoutStartingBackend() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models-cold-start-cell", isDirectory: true)
        let payload = Data("cold-start-cell".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        let backend = MockAppleHostedBackend()
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: nil,
            networkStatusProvider: nil,
            assetPackBackend: backend
        )
        defer { downloader.invalidateSession() }

        let probeQueue = DispatchQueue(label: "test.cold-start-probe.default", qos: .default)
        let probeStartedExp = expectation(description: "cold-start probe invoked")
        downloader.coldStartNetworkProbeForTesting = { resolve in
            probeStartedExp.fulfill()
            probeQueue.asyncAfter(deadline: .now() + 0.01) {
                resolve(IosSpeechNetworkStatus(networkType: .cellular, isExpensive: true))
            }
            return {}
        }

        // High-QoS status query must stay non-blocking on cold start.
        let statusDownloader = IosSpeechModelDownloader(
            modelsDirectory: root.appendingPathComponent("models-cold-start-status", isDirectory: true),
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: nil,
            networkStatusProvider: nil,
            assetPackBackend: nil
        )
        defer { statusDownloader.invalidateSession() }
        let highQosExp = expectation(description: "high-QoS status snapshot returns immediately without blocking")
        var highQosSnap: IosSpeechModelStatusSnapshot?
        DispatchQueue.global(qos: .userInitiated).async {
            highQosSnap = statusDownloader.statusSnapshot()
            highQosExp.fulfill()
        }
        wait(for: [highQosExp], timeout: 15)
        XCTAssertEqual(highQosSnap?.networkStatus.networkType, .unknown)

        // Real download admission on .userInitiated must still await cold-start probe and gate cellular.
        let startExp = expectation(description: "cold-start download resolves cellular confirmation")
        var startResult: IosSpeechStartDownloadResult?
        DispatchQueue.global(qos: .userInitiated).async {
            downloader.startDownload(allowCellular: false) { result in
                startResult = result
                startExp.fulfill()
            }
        }
        wait(for: [probeStartedExp, startExp], timeout: 15)

        XCTAssertEqual(startResult?.started, false)
        XCTAssertEqual(startResult?.requiresCellularConfirmation, true)
        XCTAssertEqual(startResult?.snapshot.networkStatus.networkType, .cellular)
        XCTAssertEqual(backend.downloadCalls, 0)
        XCTAssertEqual(downloader.status, .idle)
    }

    func testCancelDuringColdStartNetworkProbePreventsLateWifiStart() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models-cold-start-cancel", isDirectory: true)
        let payload = Data("cold-start-cancel".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        let backend = MockAppleHostedBackend()
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: nil,
            networkStatusProvider: nil,
            assetPackBackend: backend
        )
        defer { downloader.invalidateSession() }

        let lock = NSLock()
        var pendingResolve: ((IosSpeechNetworkStatus?) -> Void)?
        var probeCancelled = false
        let probeStartedExp = expectation(description: "cold-start probe held")
        downloader.coldStartNetworkProbeTimeoutSeconds = 5.0
        downloader.coldStartNetworkProbeForTesting = { resolve in
            lock.withLock { pendingResolve = resolve }
            probeStartedExp.fulfill()
            return {
                lock.withLock { probeCancelled = true }
            }
        }

        let startExp = expectation(description: "startDownload cancelled during cold-start probe")
        var startResult: IosSpeechStartDownloadResult?
        DispatchQueue.global(qos: .userInitiated).async {
            downloader.startDownload(allowCellular: false) { result in
                startResult = result
                startExp.fulfill()
            }
        }
        wait(for: [probeStartedExp], timeout: 15)

        XCTAssertTrue(downloader.cancelDownload())
        wait(for: [startExp], timeout: 15)
        XCTAssertEqual(startResult?.started, false)
        XCTAssertEqual(startResult?.requiresCellularConfirmation, false)
        XCTAssertTrue(lock.withLock { probeCancelled })

        // Deliver late Wi-Fi response from probe and verify backend still never runs.
        let resolve = lock.withLock { pendingResolve }
        resolve?(IosSpeechNetworkStatus(networkType: .wifi, isExpensive: false))
        XCTAssertEqual(backend.downloadCalls, 0)
        XCTAssertEqual(downloader.status, .idle)
    }

    func testColdStartProbeTimeoutDefersAdmissionWhenUnknownAndCanRetryOnceObserved() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models-cold-timeout-unknown", isDirectory: true)
        let packRoot = root.appendingPathComponent("apple-pack-unknown", isDirectory: true)
        try FileManager.default.createDirectory(at: packRoot, withIntermediateDirectories: true)
        let payload = Data("cold-timeout-unknown".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]
        try payload.write(to: packRoot.appendingPathComponent("config.json"))
        try Data().write(to: packRoot.appendingPathComponent("hotwords.txt"))

        let backend = MockAppleHostedBackend()
        let backendQueue = DispatchQueue(label: "test.cold-timeout.backend", qos: .default)
        backend.downloadHandler = { onProgress, completion in
            backendQueue.async {
                onProgress(1.0)
                completion(.success(packRoot))
            }
            return {}
        }
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: nil,
            networkStatusProvider: nil,
            assetPackBackend: backend
        )
        defer { downloader.invalidateSession() }

        let probeLock = NSLock()
        var probeCancelled = false
        let probeStartedExp = expectation(description: "cold-start timeout probe started")
        downloader.coldStartNetworkProbeTimeoutSeconds = 0.02
        downloader.coldStartNetworkProbeForTesting = { _ in
            probeStartedExp.fulfill()
            return {
                probeLock.withLock { probeCancelled = true }
            }
        }

        let startExp = expectation(description: "cold-start timeout defers admission when network still unknown")
        var timeoutResult: IosSpeechStartDownloadResult?
        DispatchQueue.global(qos: .userInitiated).async {
            downloader.startDownload(allowCellular: false) { result in
                timeoutResult = result
                startExp.fulfill()
            }
        }
        wait(for: [probeStartedExp, startExp], timeout: 15)

        XCTAssertEqual(timeoutResult?.started, false)
        XCTAssertEqual(timeoutResult?.requiresCellularConfirmation, false)
        XCTAssertEqual(timeoutResult?.snapshot.networkStatus.networkType, .unknown)
        XCTAssertTrue(probeLock.withLock { probeCancelled })
        XCTAssertEqual(backend.downloadCalls, 0)
        XCTAssertEqual(downloader.status, .idle)

        // Once persistent path monitor observes Wi-Fi, an immediate retry proceeds cleanly without cooldown.
        downloader.recordObservedNetworkStatusForTesting(IosSpeechNetworkStatus(networkType: .wifi, isExpensive: false))
        let retryExp = expectation(description: "retry succeeds once Wi-Fi path is observed")
        var retryOk = false
        downloader.ensureDownloadedIfNeeded(allowCellular: false) { ok in
            retryOk = ok
            retryExp.fulfill()
        }
        wait(for: [retryExp], timeout: 15)
        XCTAssertTrue(retryOk)
        XCTAssertEqual(backend.downloadCalls, 1)
        XCTAssertEqual(downloader.status, .ready)
    }

    func testColdStartProbeTimeoutReChecksObservedCellularStatusBeforeAdmitting() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let modelsDir = root.appendingPathComponent("models-cold-timeout-cell", isDirectory: true)
        let payload = Data("cold-timeout-cell".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]

        let backend = MockAppleHostedBackend()
        let downloader = IosSpeechModelDownloader(
            modelsDirectory: modelsDir,
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: nil,
            networkStatusProvider: nil,
            assetPackBackend: backend
        )
        defer { downloader.invalidateSession() }

        let probeStartedExp = expectation(description: "cold-start probe started before persistent monitor updates")
        downloader.coldStartNetworkProbeTimeoutSeconds = 0.03
        downloader.coldStartNetworkProbeForTesting = { _ in
            // Persistent monitor reports cellular before the 30ms one-shot probe timeout fires.
            downloader.recordObservedNetworkStatusForTesting(IosSpeechNetworkStatus(networkType: .cellular, isExpensive: true))
            probeStartedExp.fulfill()
            return {}
        }

        let startExp = expectation(description: "timeout re-checks observed cellular status")
        var result: IosSpeechStartDownloadResult?
        DispatchQueue.global(qos: .userInitiated).async {
            downloader.startDownload(allowCellular: false) { res in
                result = res
                startExp.fulfill()
            }
        }
        wait(for: [probeStartedExp, startExp], timeout: 15)

        XCTAssertEqual(result?.started, false)
        XCTAssertEqual(result?.requiresCellularConfirmation, true)
        XCTAssertEqual(result?.snapshot.networkStatus.networkType, .cellular)
        XCTAssertEqual(backend.downloadCalls, 0)
        XCTAssertEqual(downloader.status, .idle)
    }

    func testConcurrentColdStartDownloadsShareSingleProbeAndJoinSingleBackendDownload() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let packRoot = root.appendingPathComponent("apple-pack-concurrent", isDirectory: true)
        try FileManager.default.createDirectory(at: packRoot, withIntermediateDirectories: true)
        let payload = Data("cold-concurrent".utf8)
        let testAssets = [
            IosSpeechModelAsset(filename: "config.json", expectedSize: Int64(payload.count), expectedSha256: sha256(payload)),
            IosSpeechModelAsset(filename: "hotwords.txt", expectedSize: 0, expectedSha256: IosSpeechModelDownloader.emptyFileSha256, downloadable: false),
        ]
        try payload.write(to: packRoot.appendingPathComponent("config.json"))
        try Data().write(to: packRoot.appendingPathComponent("hotwords.txt"))

        let backend = MockAppleHostedBackend()
        let backendQueue = DispatchQueue(label: "test.cold-concurrent.backend", qos: .default)
        let backendStartedExp = expectation(description: "single backend download started")
        let finishLock = NSLock()
        var pendingCompletion: ((Result<URL, Error>) -> Void)?
        backend.downloadHandler = { onProgress, completion in
            finishLock.withLock { pendingCompletion = completion }
            backendQueue.async {
                onProgress(0.5)
                backendStartedExp.fulfill()
            }
            return {}
        }

        let downloader = IosSpeechModelDownloader(
            modelsDirectory: root.appendingPathComponent("models-cold-concurrent", isDirectory: true),
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: nil,
            networkStatusProvider: nil,
            assetPackBackend: backend
        )
        defer { downloader.invalidateSession() }

        let probeLock = NSLock()
        var probeInvocations = 0
        var resolveProbe: ((IosSpeechNetworkStatus?) -> Void)?
        let probeStartedExp = expectation(description: "shared cold-start probe started")
        downloader.coldStartNetworkProbeTimeoutSeconds = 5.0
        downloader.coldStartNetworkProbeForTesting = { resolve in
            probeLock.withLock {
                probeInvocations += 1
                resolveProbe = resolve
            }
            probeStartedExp.fulfill()
            return {}
        }

        let finishAExp = expectation(description: "caller A finished")
        let finishBExp = expectation(description: "caller B finished")
        var finishA = false
        var finishB = false

        DispatchQueue.global(qos: .userInitiated).async {
            downloader.ensureDownloadedIfNeeded(allowCellular: false) {
                finishA = $0
                finishAExp.fulfill()
            }
        }
        wait(for: [probeStartedExp], timeout: 15)

        // Second concurrent cold-start caller joins while the first probe is still unresolved.
        downloader.ensureDownloadedIfNeeded(allowCellular: false) {
            finishB = $0
            finishBExp.fulfill()
        }

        let resolve = probeLock.withLock { resolveProbe }
        resolve?(IosSpeechNetworkStatus(networkType: .wifi, isExpensive: false))

        wait(for: [backendStartedExp], timeout: 15)
        XCTAssertEqual(probeLock.withLock { probeInvocations }, 1)
        XCTAssertEqual(backend.downloadCalls, 1)

        let completeBackend = finishLock.withLock { pendingCompletion }
        completeBackend?(.success(packRoot))

        wait(for: [finishAExp, finishBExp], timeout: 15)
        XCTAssertTrue(finishA)
        XCTAssertTrue(finishB)
        XCTAssertEqual(backend.downloadCalls, 1)
        XCTAssertEqual(downloader.status, .ready)

        // Also verify startDownload callers share a single probe and both receive started=true.
        let backend2 = MockAppleHostedBackend()
        let backend2StartedExp = expectation(description: "second instance backend started")
        var pendingCompletion2: ((Result<URL, Error>) -> Void)?
        backend2.downloadHandler = { onProgress, completion in
            finishLock.withLock { pendingCompletion2 = completion }
            backendQueue.async {
                onProgress(0.5)
                backend2StartedExp.fulfill()
            }
            return {}
        }
        let downloader2 = IosSpeechModelDownloader(
            modelsDirectory: root.appendingPathComponent("models-cold-concurrent-start", isDirectory: true),
            mirrorOrigins: ["https://huggingface.co"],
            assets: testAssets,
            sessionIdentifier: nil,
            urlSessionConfiguration: nil,
            networkStatusProvider: nil,
            assetPackBackend: backend2
        )
        defer { downloader2.invalidateSession() }

        var probeInvocations2 = 0
        var resolveProbe2: ((IosSpeechNetworkStatus?) -> Void)?
        let probe2StartedExp = expectation(description: "shared cold-start probe2 started")
        downloader2.coldStartNetworkProbeTimeoutSeconds = 5.0
        downloader2.coldStartNetworkProbeForTesting = { resolve in
            probeLock.withLock {
                probeInvocations2 += 1
                resolveProbe2 = resolve
            }
            probe2StartedExp.fulfill()
            return {}
        }

        let start1Exp = expectation(description: "start1 started")
        let start2Exp = expectation(description: "start2 started")
        var start1: IosSpeechStartDownloadResult?
        var start2: IosSpeechStartDownloadResult?
        DispatchQueue.global(qos: .userInitiated).async {
            downloader2.startDownload(allowCellular: false) {
                start1 = $0
                start1Exp.fulfill()
            }
        }
        wait(for: [probe2StartedExp], timeout: 15)

        downloader2.startDownload(allowCellular: false) {
            start2 = $0
            start2Exp.fulfill()
        }
        let resolve2 = probeLock.withLock { resolveProbe2 }
        resolve2?(IosSpeechNetworkStatus(networkType: .wifi, isExpensive: false))

        wait(for: [start1Exp, start2Exp, backend2StartedExp], timeout: 15)
        XCTAssertEqual(probeLock.withLock { probeInvocations2 }, 1)
        XCTAssertEqual(backend2.downloadCalls, 1)
        XCTAssertEqual(start1?.started, true)
        XCTAssertEqual(start2?.started, true)

        let ready2Exp = expectation(description: "downloader2 ready")
        downloader2.addReadyObserver {
            ready2Exp.fulfill()
        }
        let completeBackend2 = finishLock.withLock { pendingCompletion2 }
        completeBackend2?(.success(packRoot))
        wait(for: [ready2Exp], timeout: 15)
        XCTAssertEqual(downloader2.status, .ready)
    }
}

private final class MockAppleHostedBackend: IosSpeechAssetPackBackend {
    var localRoot: URL?
    var enforceIntegrityInMock = true
    var downloadCalls = 0
    var removeCalls = 0
    var downloadHandler: ((@escaping (Double) -> Void, @escaping (Result<URL, Error>) -> Void) -> (() -> Void))?
    var removeHandler: ((@escaping () -> Void) -> Void)?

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
        if let removeHandler {
            removeHandler(completion)
            return
        }
        localRoot = nil
        completion()
    }
}
