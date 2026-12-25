import Capacitor
import AuthenticationServices
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// Capacitor plugin wrapping ASWebAuthenticationSession.
/// Unlike SFSafariViewController (@capacitor/browser), this shows a compact
/// authentication sheet that auto-closes on redirect — ideal for passkey flows.
@objc(AuthSessionPlugin)
public class AuthSessionPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AuthSessionPlugin"
    public let jsName = "AuthSession"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise)
    ]

    private var session: ASWebAuthenticationSession?

    @objc func start(_ call: CAPPluginCall) {
        guard let urlString = call.getString("url"),
              let url = URL(string: urlString),
              let callbackScheme = call.getString("callbackScheme") else {
            call.reject("Missing url or callbackScheme")
            return
        }

        let prefersEphemeral = call.getBool("prefersEphemeral") ?? false

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("AuthSessionPlugin deallocated")
                return
            }
            let session = ASWebAuthenticationSession(
                url: url,
                callbackURLScheme: callbackScheme
            ) { [weak self] callbackURL, error in
                self?.session = nil
                if let error = error {
                    let nsError = error as NSError
                    if nsError.code == ASWebAuthenticationSessionError.canceledLogin.rawValue {
                        call.reject("cancelled")
                    } else {
                        call.reject(error.localizedDescription)
                    }
                    return
                }

                guard let callbackURL = callbackURL else {
                    call.reject("No callback URL")
                    return
                }

                call.resolve(["url": callbackURL.absoluteString])
            }

            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = prefersEphemeral
            self.session = session
            if !session.start() {
                self.session = nil
                call.reject("Failed to start authentication session")
            }
        }
    }
}

extension AuthSessionPlugin: ASWebAuthenticationPresentationContextProviding {
    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        if let webViewWindow = self.bridge?.webView?.window {
            return webViewWindow
        }
        let activeScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first
        if let sceneWindow = activeScene?.windows.first(where: { $0.isKeyWindow }) ?? activeScene?.windows.first {
            return sceneWindow
        }
        return UIWindow()
    }
}

/// Capacitor plugin that receives files opened/shared from external iOS apps
/// (`application(_:open:options:)`) and forwards them to the web frontend.
@objc(ShareReceiverPlugin)
public class ShareReceiverPlugin: CAPPlugin, CAPBridgedPlugin {
    public static let shared = ShareReceiverPlugin()
    public static let maxShareBytes: Int64 = Int64(2) * 1024 * 1024 * 1024
    public static let maxShareChunkBytes: Int = 4 * 1024 * 1024
    public static let maxPendingShares = 20
    private static let stagingRetentionInterval: TimeInterval = 24 * 60 * 60
    private static let stagingSweepInterval: TimeInterval = 300
    private static let duplicatePathDebounceInterval: TimeInterval = 2.0

    public let identifier = "ShareReceiverPlugin"
    public let jsName = "ShareReceiver"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "consumePendingShares", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readSharedFileChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "releaseSharedFiles", returnType: CAPPluginReturnPromise),
    ]

    private struct StagedSharedFile {
        let fileId: String
        let url: URL
        let stagingDir: URL
        let size: Int64
    }

    private enum StageError: Error {
        case tooLarge
        case readFailed
    }

    private let lock = NSLock()
    private var pendingShares: [[String: Any]] = []
    private var recentHandledPaths: [String: TimeInterval] = [:]
    private var stagedFiles: [String: StagedSharedFile] = [:]
    private var lastStagingSweepAt: TimeInterval = 0
    // Reservations and pending paths share the same lock/capacity protocol for
    // direct URL callbacks and the disk scanner. Accepted payloads never evict.
    private var inFlightPaths = Set<String>()
    private var pendingPaths = Set<String>()
    private var failedInboxPaths = Set<String>()
    private let inboxWorker = DispatchQueue(label: "com.imcodes.share-inbox", qos: .userInitiated)
    private let stagingIOQueue = DispatchQueue(label: "com.imcodes.share-staging-io", qos: .userInitiated, attributes: .concurrent)
    private var inboxScanScheduled = false
    private var inboxRescanRequested = false

    private var stagingRootURL: URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return caches.appendingPathComponent("ShareStaging", isDirectory: true)
    }

    private static func withAutoreleasePool<T>(_ body: () throws -> T) rethrows -> T {
        #if canImport(ObjectiveC)
        return try autoreleasepool(invoking: body)
        #else
        return try body()
        #endif
    }

    private static func isValidSharedFileId(_ raw: String) -> Bool {
        guard UUID(uuidString: raw) != nil else { return false }
        return raw.range(of: "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$", options: .regularExpression) != nil
    }

    private static func sanitizeStagedFileName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let leaf = (trimmed as NSString).lastPathComponent
        let cleaned = leaf
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .replacingOccurrences(of: "\0", with: "")
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return "shared-file"
        }
        return cleaned
    }

    private static func readFileSize(_ url: URL) -> Int64? {
        if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
           let fileSize = values.fileSize {
            return Int64(fileSize)
        }
        if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
           let sizeNumber = attrs[.size] as? NSNumber {
            return sizeNumber.int64Value
        }
        return nil
    }

    private static func stageSourceFile(
        from sourceURL: URL,
        to destinationURL: URL,
        isManagedInbox: Bool,
        maxBytes: Int64
    ) throws -> Int64 {
        if let knownSize = readFileSize(sourceURL), knownSize > maxBytes {
            throw StageError.tooLarge
        }
        let fm = FileManager.default
        let stagingDir = destinationURL.deletingLastPathComponent()
        try fm.createDirectory(at: stagingDir, withIntermediateDirectories: true)

        if isManagedInbox {
            do {
                try fm.moveItem(at: sourceURL, to: destinationURL)
                let movedSize = readFileSize(destinationURL) ?? 0
                if movedSize > maxBytes {
                    try? fm.removeItem(at: stagingDir)
                    throw StageError.tooLarge
                }
                return movedSize
            } catch let error as StageError {
                throw error
            } catch {
                // Fall back to bounded stream copy if move across volumes fails.
            }
        }

        guard let reader = try? FileHandle(forReadingFrom: sourceURL) else {
            throw StageError.readFailed
        }
        defer { try? reader.close() }
        guard fm.createFile(atPath: destinationURL.path, contents: nil),
              let writer = try? FileHandle(forWritingTo: destinationURL) else {
            throw StageError.readFailed
        }
        defer { try? writer.close() }

        let bufferSize = 256 * 1024
        var totalBytes: Int64 = 0
        while true {
            var finished = false
            try withAutoreleasePool {
                let chunk: Data
                if #available(iOS 13.4, *) {
                    chunk = (try reader.read(upToCount: bufferSize)) ?? Data()
                } else {
                    chunk = reader.readData(ofLength: bufferSize)
                }
                if chunk.isEmpty {
                    finished = true
                    return
                }
                totalBytes += Int64(chunk.count)
                if totalBytes > maxBytes {
                    throw StageError.tooLarge
                }
                if #available(iOS 13.4, *) {
                    try writer.write(contentsOf: chunk)
                } else {
                    writer.write(chunk)
                }
            }
            if finished { break }
        }
        return totalBytes
    }

    private func stageFileEntry(from sourceURL: URL, fileName: String, mimeType: String, isManagedInbox: Bool) -> Result<(entry: [String: Any], fileId: String), StageError> {
        let fileId = UUID().uuidString.lowercased()
        let stagingDir = stagingRootURL.appendingPathComponent(fileId, isDirectory: true)
        let stagedURL = stagingDir.appendingPathComponent(Self.sanitizeStagedFileName(fileName), isDirectory: false)
        do {
            let fileSize = try Self.stageSourceFile(
                from: sourceURL,
                to: stagedURL,
                isManagedInbox: isManagedInbox,
                maxBytes: Self.maxShareBytes
            )
            let staged = StagedSharedFile(fileId: fileId, url: stagedURL, stagingDir: stagingDir, size: fileSize)
            lock.lock()
            stagedFiles[fileId] = staged
            lock.unlock()
            return .success((
                entry: [
                    "fileId": fileId,
                    "name": fileName,
                    "mimeType": mimeType,
                    "size": NSNumber(value: fileSize),
                ],
                fileId: fileId
            ))
        } catch StageError.tooLarge {
            try? FileManager.default.removeItem(at: stagingDir)
            return .failure(.tooLarge)
        } catch {
            try? FileManager.default.removeItem(at: stagingDir)
            return .failure(.readFailed)
        }
    }

    private func discardStagedFileIds(_ fileIds: [String]) {
        guard !fileIds.isEmpty else { return }
        var dirsToRemove: [URL] = []
        lock.lock()
        for rawId in fileIds {
            let key = rawId.lowercased()
            if let staged = stagedFiles.removeValue(forKey: key) {
                dirsToRemove.append(staged.stagingDir)
            }
        }
        lock.unlock()
        for dir in dirsToRemove {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    private func sweepOrphanedStagingFilesIfNeeded(now: TimeInterval = Date().timeIntervalSince1970) {
        lock.lock()
        guard now - lastStagingSweepAt >= Self.stagingSweepInterval else {
            lock.unlock()
            return
        }
        lastStagingSweepAt = now
        let activeKeys = Set(stagedFiles.keys)
        lock.unlock()

        let fm = FileManager.default
        let root = stagingRootURL
        guard let entries = try? fm.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey, .creationDateKey],
            options: []
        ) else {
            return
        }
        for entry in entries {
            let key = entry.lastPathComponent.lowercased()
            guard Self.isValidSharedFileId(key) else { continue }
            if activeKeys.contains(key) { continue }
            guard let values = try? entry.resourceValues(forKeys: [.contentModificationDateKey, .creationDateKey]) else {
                continue
            }
            let ts = (values.contentModificationDate ?? values.creationDate)?.timeIntervalSince1970 ?? 0
            if now - ts >= Self.stagingRetentionInterval {
                try? fm.removeItem(at: entry)
            }
        }
    }

    private var inboxRoots: [URL] {
        var roots = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).map { $0.appendingPathComponent("Inbox", isDirectory: true) }
        if let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.im.codes") {
            roots.append(group.appendingPathComponent("SharedInbox", isDirectory: true))
        }
        return roots
    }

    private func isManagedInboxFile(_ url: URL) -> Bool {
        let path = url.resolvingSymlinksInPath().standardizedFileURL.path
        return inboxRoots.contains { path.hasPrefix($0.resolvingSymlinksInPath().standardizedFileURL.path + "/") }
    }

    public func drainInboxFilesIfNeeded(retryFailures: Bool = true) {
        lock.lock()
        // A real activation/open may retry a retained read failure. Automatic
        // capacity refills skip it so it cannot starve later files or spin.
        if retryFailures { failedInboxPaths.formIntersection(pendingPaths) }
        guard !inboxScanScheduled else { inboxRescanRequested = true; lock.unlock(); return }
        inboxScanScheduled = true
        lock.unlock()
        inboxWorker.async {
            defer {
                self.lock.lock()
                self.inboxScanScheduled = false
                let rescan = self.inboxRescanRequested
                self.inboxRescanRequested = false
                self.lock.unlock()
                if rescan { self.drainInboxFilesIfNeeded(retryFailures: false) }
            }
            self.sweepOrphanedStagingFilesIfNeeded()
            for root in self.inboxRoots {
                guard let files = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey, .isDirectoryKey], options: []) else { continue }
                let isSharedInboxRoot = root.lastPathComponent == "SharedInbox"
                let standardizedRoot = root.standardizedFileURL
                for case let file as URL in files {
                    self.lock.lock(); let full = self.pendingShares.count + self.inFlightPaths.count >= Self.maxPendingShares; self.lock.unlock()
                    if full { return } // Leave overflow on disk for consumePendingShares' next pass.
                    guard let info = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .isDirectoryKey]) else { continue }
                    if isSharedInboxRoot, info.isDirectory == true,
                       file.deletingLastPathComponent().standardizedFileURL == standardizedRoot {
                        // Unpublished extension batches stay ignored until moved into place.
                        if file.lastPathComponent.hasPrefix(".pending-") {
                            files.skipDescendants()
                            continue
                        }
                        let manifestURL = file.appendingPathComponent("manifest.json", isDirectory: false)
                        if let manifestInfo = try? manifestURL.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
                           manifestInfo.isRegularFile == true,
                           manifestInfo.isSymbolicLink != true {
                            files.skipDescendants()
                            _ = self.handleIncomingBatchDirectory(file, retryFailures: false)
                            continue
                        }
                    }
                    guard self.isManagedInboxFile(file), info.isRegularFile == true,
                          info.isSymbolicLink != true else { continue }
                    _ = self.handleIncomingFileURL(file, retryFailures: false)
                }
            }
        }
    }

    private struct ShareBatchManifest: Decodable {
        let version: Int?
        let text: String?
        let files: [String]?
    }

    private static func resolveSafeBatchFile(_ relPath: String, in batchDir: URL) -> URL? {
        let trimmed = relPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.hasPrefix("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("\0") else { return nil }
        let components = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        guard !components.isEmpty,
              !components.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) else {
            return nil
        }
        let resolvedBatch = batchDir.resolvingSymlinksInPath().standardizedFileURL
        var cursor = batchDir
        for component in components {
            cursor.appendPathComponent(String(component), isDirectory: false)
            guard let values = try? cursor.resourceValues(forKeys: [.isSymbolicLinkKey]),
                  values.isSymbolicLink != true else {
                return nil
            }
        }
        guard let fileValues = try? cursor.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
              fileValues.isRegularFile == true,
              fileValues.isSymbolicLink != true else {
            return nil
        }
        let resolvedTarget = cursor.resolvingSymlinksInPath().standardizedFileURL
        guard resolvedTarget.path.hasPrefix(resolvedBatch.path + "/") else {
            return nil
        }
        return cursor
    }

    @discardableResult
    public func handleIncomingBatchDirectory(_ batchDir: URL, retryFailures: Bool = true) -> Bool {
        guard batchDir.isFileURL, isManagedInboxFile(batchDir) else { return false }

        let normalizedPath = batchDir.standardizedFileURL.path
        let now = Date().timeIntervalSince1970
        lock.lock()
        if inFlightPaths.contains(normalizedPath) || pendingPaths.contains(normalizedPath) {
            lock.unlock()
            return true
        }
        if retryFailures { failedInboxPaths.remove(normalizedPath) }
        if failedInboxPaths.contains(normalizedPath) {
            lock.unlock()
            return true
        }
        recentHandledPaths = recentHandledPaths.filter { (_, timestamp) in
            (now - timestamp) < Self.duplicatePathDebounceInterval
        }
        if let lastHandledAt = recentHandledPaths[normalizedPath],
           (now - lastHandledAt) < Self.duplicatePathDebounceInterval {
            lock.unlock()
            return true
        }
        guard pendingShares.count + inFlightPaths.count < Self.maxPendingShares else {
            lock.unlock()
            return false
        }
        inFlightPaths.insert(normalizedPath)
        lock.unlock()

        var consumed = false
        defer {
            if consumed && batchDir.path.contains("/SharedInbox/") && isManagedInboxFile(batchDir) {
                try? FileManager.default.removeItem(at: batchDir)
            }
        }

        let payloadId = UUID().uuidString
        let manifestURL = batchDir.appendingPathComponent("manifest.json", isDirectory: false)
        guard let manifestData = try? Data(contentsOf: manifestURL, options: [.mappedIfSafe]) else {
            dispatchOrEnqueue([
                "id": payloadId,
                "files": [],
                "error": "read_failed"
            ], path: normalizedPath, readFailed: true)
            return true
        }

        guard let manifest = try? JSONDecoder().decode(ShareBatchManifest.self, from: manifestData) else {
            consumed = true
            dispatchOrEnqueue([
                "id": payloadId,
                "files": [],
                "error": "read_failed"
            ], path: normalizedPath)
            return true
        }

        let trimmedText = manifest.text?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyText = (trimmedText?.isEmpty == false) ? trimmedText : nil
        let relativePaths = manifest.files ?? []

        var fileEntries: [[String: Any]] = []
        var stagedIds: [String] = []
        var errorCode: String?
        var ioReadFailed = false

        for relPath in relativePaths {
            guard let fileURL = Self.resolveSafeBatchFile(relPath, in: batchDir) else {
                errorCode = errorCode ?? "read_failed"
                continue
            }
            let rawName = fileURL.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
            let fileName = rawName.isEmpty ? "shared-file" : rawName
            let mimeType = Self.inferMimeType(for: fileURL)
            switch stageFileEntry(from: fileURL, fileName: fileName, mimeType: mimeType, isManagedInbox: true) {
            case .success(let staged):
                fileEntries.append(staged.entry)
                stagedIds.append(staged.fileId)
            case .failure(.tooLarge):
                errorCode = "file_too_large"
            case .failure(.readFailed):
                errorCode = errorCode ?? "read_failed"
                ioReadFailed = true
            }
            if errorCode == "file_too_large" {
                break
            }
        }

        if errorCode == "file_too_large" {
            discardStagedFileIds(stagedIds)
            consumed = true
            var payload: [String: Any] = [
                "id": payloadId,
                "files": [],
                "error": "file_too_large"
            ]
            if let nonEmptyText { payload["text"] = nonEmptyText }
            dispatchOrEnqueue(payload, path: normalizedPath)
            return true
        }

        if fileEntries.isEmpty && nonEmptyText == nil && errorCode == nil {
            consumed = true
            lock.lock()
            inFlightPaths.remove(normalizedPath)
            lock.unlock()
            return true
        }

        if !fileEntries.isEmpty && errorCode == "read_failed" {
            errorCode = "partial_files_skipped"
        }

        consumed = !ioReadFailed
        var payload: [String: Any] = [
            "id": payloadId,
            "files": fileEntries
        ]
        if let nonEmptyText {
            payload["text"] = nonEmptyText
        }
        if let errorCode {
            payload["error"] = errorCode
        }
        dispatchOrEnqueue(payload, path: normalizedPath, readFailed: ioReadFailed)
        return true
    }

    @discardableResult
    public func handleIncomingFileURL(_ url: URL, retryFailures: Bool = true) -> Bool {
        guard url.isFileURL else { return false }

        let normalizedPath = url.standardizedFileURL.path
        let now = Date().timeIntervalSince1970
        lock.lock()
        if inFlightPaths.contains(normalizedPath) || pendingPaths.contains(normalizedPath) {
            lock.unlock()
            return true
        }
        if retryFailures { failedInboxPaths.remove(normalizedPath) }
        if failedInboxPaths.contains(normalizedPath) {
            lock.unlock()
            return true
        }
        recentHandledPaths = recentHandledPaths.filter { (_, timestamp) in
            (now - timestamp) < Self.duplicatePathDebounceInterval
        }
        if let lastHandledAt = recentHandledPaths[normalizedPath],
           (now - lastHandledAt) < Self.duplicatePathDebounceInterval {
            lock.unlock()
            return true
        }
        guard pendingShares.count + inFlightPaths.count < Self.maxPendingShares else {
            lock.unlock()
            // Managed files remain on disk for the next consume/scan. A direct
            // external temporary URL is explicitly refused, never falsely accepted.
            return false
        }
        inFlightPaths.insert(normalizedPath)
        lock.unlock()
        let accessed = url.startAccessingSecurityScopedResource()
        let isManagedInbox = (url.path.contains("/Documents/Inbox/") || url.path.contains("-Inbox/") || url.path.contains("/SharedInbox/")) && isManagedInboxFile(url)
        var consumed = false
        defer {
            if accessed {
                url.stopAccessingSecurityScopedResource()
            }
            if consumed && isManagedInbox {
                try? FileManager.default.removeItem(at: url)
            }
        }

        let payloadId = UUID().uuidString
        let fileName = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "shared-file"
            : url.lastPathComponent
        let mimeType = Self.inferMimeType(for: url)

        let fileEntry: [String: Any]
        switch stageFileEntry(from: url, fileName: fileName, mimeType: mimeType, isManagedInbox: isManagedInbox) {
        case .success(let staged):
            fileEntry = staged.entry
        case .failure(.tooLarge):
            consumed = true
            dispatchOrEnqueue([
                "id": payloadId,
                "files": [],
                "error": "file_too_large"
            ], path: normalizedPath)
            return true
        case .failure(.readFailed):
            dispatchOrEnqueue([
                "id": payloadId,
                "files": [],
                "error": "read_failed"
            ], path: normalizedPath, readFailed: true)
            return true
        }

        consumed = true
        dispatchOrEnqueue([
            "id": payloadId,
            "files": [fileEntry]
        ], path: normalizedPath)
        return true
    }

    private func dispatchOrEnqueue(_ payload: [String: Any], path normalizedPath: String, readFailed: Bool = false) {
        let now = Date().timeIntervalSince1970
        self.lock.lock()
        // The reservation already owns this slot; release+publish is atomic.
        self.inFlightPaths.remove(normalizedPath)
        self.pendingPaths.insert(normalizedPath)
        self.pendingShares.append(payload)
        if readFailed { self.failedInboxPaths.insert(normalizedPath) }
        else { self.recentHandledPaths[normalizedPath] = now }
        self.lock.unlock()

        let deliverAction = { [weak self] in
            guard let self = self, self.bridge != nil else { return }
            self.notifyListeners("sharedPayload", data: payload)
            self.bridge?.webView?.evaluateJavaScript("window.__imcodesConsumePendingShares?.()", completionHandler: nil)
        }
        if Thread.isMainThread {
            deliverAction()
        } else {
            DispatchQueue.main.async(execute: deliverAction)
        }
    }

    public func flushToWebView() {
        let flushAction = { [weak self] in
            guard let self = self else { return }
            self.bridge?.webView?.evaluateJavaScript("window.__imcodesConsumePendingShares?.()", completionHandler: nil)
        }
        if Thread.isMainThread {
            flushAction()
        } else {
            DispatchQueue.main.async(execute: flushAction)
        }
    }

    @objc func consumePendingShares(_ call: CAPPluginCall) {
        lock.lock()
        let items = pendingShares
        pendingShares.removeAll()
        pendingPaths.removeAll()
        lock.unlock()
        call.resolve(["items": items])
        // Errors can also represent real disk progress (oversize was consumed).
        // Retry the remaining disk backlog whenever slots are released; retained
        // read failures are skipped until an explicit activation/open retries them.
        if !items.isEmpty { drainInboxFilesIfNeeded(retryFailures: false) }
    }

    @objc func readSharedFileChunk(_ call: CAPPluginCall) {
        guard let rawFileId = call.getString("fileId"),
              Self.isValidSharedFileId(rawFileId) else {
            call.reject("Invalid fileId")
            return
        }
        let fileId = rawFileId.lowercased()
        let offsetDouble = call.getDouble("offset") ?? 0
        guard offsetDouble.isFinite,
              offsetDouble >= 0,
              offsetDouble.rounded(.towardZero) == offsetDouble,
              offsetDouble <= Double(Self.maxShareBytes) else {
            call.reject("Invalid offset")
            return
        }
        let offset = Int64(offsetDouble)
        let requestedLength = call.getInt("length") ?? Self.maxShareChunkBytes
        guard requestedLength > 0 else {
            call.reject("Invalid chunk length")
            return
        }
        let boundedLength = min(requestedLength, Self.maxShareChunkBytes)

        lock.lock()
        let staged = stagedFiles[fileId]
        lock.unlock()
        guard let staged = staged else {
            call.reject("Shared file not found")
            return
        }
        let resolvedRoot = stagingRootURL.resolvingSymlinksInPath().standardizedFileURL
        let resolvedTarget = staged.url.resolvingSymlinksInPath().standardizedFileURL
        guard resolvedTarget.path.hasPrefix(resolvedRoot.path + "/") else {
            call.reject("Invalid staged file path")
            return
        }

        stagingIOQueue.async {
            if offset >= staged.size {
                call.resolve([
                    "base64": "",
                    "bytesRead": 0,
                    "eof": true,
                ])
                return
            }
            let remaining = staged.size - offset
            let readCount = Int(min(Int64(boundedLength), remaining))
            do {
                let handle = try FileHandle(forReadingFrom: staged.url)
                defer { try? handle.close() }
                if #available(iOS 13.4, *) {
                    try handle.seek(toOffset: UInt64(offset))
                } else {
                    handle.seek(toFileOffset: UInt64(offset))
                }
                let result: [String: Any] = try Self.withAutoreleasePool {
                    let data: Data
                    if #available(iOS 13.4, *) {
                        data = (try handle.read(upToCount: readCount)) ?? Data()
                    } else {
                        data = handle.readData(ofLength: readCount)
                    }
                    let eof = (offset + Int64(data.count)) >= staged.size || data.isEmpty
                    return [
                        "base64": data.base64EncodedString(),
                        "bytesRead": data.count,
                        "eof": eof,
                    ]
                }
                call.resolve(result)
            } catch {
                call.reject("Failed to read shared file chunk")
            }
        }
    }

    @objc func releaseSharedFiles(_ call: CAPPluginCall) {
        let rawIds = (call.getArray("fileIds") ?? []).compactMap { $0 as? String }
        var validIds: [String] = []
        var dirsToRemove: [URL] = []

        lock.lock()
        for rawId in rawIds where Self.isValidSharedFileId(rawId) {
            let key = rawId.lowercased()
            validIds.append(key)
            if let staged = stagedFiles.removeValue(forKey: key) {
                dirsToRemove.append(staged.stagingDir)
            }
        }
        lock.unlock()

        for dir in dirsToRemove {
            try? FileManager.default.removeItem(at: dir)
        }
        call.resolve(["released": validIds.count])
    }

    private static func inferMimeType(for url: URL) -> String {
        let ext = url.pathExtension.lowercased()
        if !ext.isEmpty, #available(iOS 14.0, *) {
            if let utType = UTType(filenameExtension: ext),
               let mime = utType.preferredMIMEType {
                return mime
            }
        }
        return "application/octet-stream"
    }
}

// MARK: - NativePasteBoundedReader (Foundation-only)

protocol NativePasteMediaSource {
    func loadPasteFileRepresentation(
        forTypeIdentifier typeIdentifier: String,
        completion: @escaping (URL?, Error?) -> Void
    )
}

enum NativePasteBoundedFileResult: Equatable {
    case data(Data)
    case oversize
    case failed
}

enum NativePasteMediaDecision: Equatable {
    case loadedFile(rawByteCount: Int, data: Data)
    case transcodeImageFile(url: URL, knownFileSize: Int?, preloadedData: Data?)
    case oversize
    case failed
}

enum NativePasteBoundedReader {
    static let maxReadChunkBytes = 65_536

    static func resolveKnownFileSize(at url: URL) -> Int? {
        if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
           let fileSize = values.fileSize,
           fileSize > 0 {
            return fileSize
        }
        return nil
    }

    static func readBoundedFile(
        at url: URL,
        knownFileSize: Int? = nil,
        maxBytes: Int
    ) -> NativePasteBoundedFileResult {
        guard maxBytes > 0 else { return .oversize }
        if let size = knownFileSize ?? resolveKnownFileSize(at: url), size > maxBytes {
            return .oversize
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return .failed
        }
        defer { try? handle.close() }

        var buffer = Data()
        let limitPlusOne = maxBytes + 1
        while buffer.count < limitPlusOne {
            let toRead = min(Self.maxReadChunkBytes, limitPlusOne - buffer.count)
            let chunk: Data?
            do {
                chunk = try handle.read(upToCount: toRead)
            } catch {
                return .failed
            }
            guard let chunk, !chunk.isEmpty else {
                break
            }
            buffer.append(chunk)
            if buffer.count > maxBytes {
                return .oversize
            }
        }
        return buffer.isEmpty ? .failed : .data(buffer)
    }

    static func loadBoundedFilePayload(
        from source: NativePasteMediaSource,
        typeId: String,
        requiresImageTranscode: Bool,
        knownSizeOverride: Int? = nil,
        maxBytes: Int,
        completion: @escaping (NativePasteMediaDecision) -> Void
    ) {
        guard maxBytes > 0 else {
            completion(.oversize)
            return
        }
        source.loadPasteFileRepresentation(forTypeIdentifier: typeId) { fileUrl, _ in
            guard let fileUrl else {
                completion(.failed)
                return
            }
            let knownSize = knownSizeOverride ?? Self.resolveKnownFileSize(at: fileUrl)
            if let knownSize, knownSize > maxBytes {
                completion(.oversize)
                return
            }
            if requiresImageTranscode {
                if let knownSize {
                    completion(.transcodeImageFile(url: fileUrl, knownFileSize: knownSize, preloadedData: nil))
                    return
                }
                switch Self.readBoundedFile(at: fileUrl, knownFileSize: nil, maxBytes: maxBytes) {
                case .oversize:
                    completion(.oversize)
                case .failed:
                    completion(.failed)
                case .data(let boundedData):
                    completion(.transcodeImageFile(url: fileUrl, knownFileSize: boundedData.count, preloadedData: boundedData))
                }
                return
            }
            switch Self.readBoundedFile(at: fileUrl, knownFileSize: knownSize, maxBytes: maxBytes) {
            case .oversize:
                completion(.oversize)
            case .failed:
                completion(.failed)
            case .data(let boundedData):
                completion(.loadedFile(rawByteCount: boundedData.count, data: boundedData))
            }
        }
    }
}

// MARK: - NativePasteControlPlugin

extension NSItemProvider: NativePasteMediaSource {
    func loadPasteFileRepresentation(
        forTypeIdentifier typeIdentifier: String,
        completion: @escaping (URL?, Error?) -> Void
    ) {
        loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, err in
            completion(url, err)
        }
    }
}

/// Capacitor plugin exposing a native iOS 16+ `UIPasteControl` overlay positioned over
/// the web composer's paste button so users can paste text/media in a single tap without
/// triggering WKWebView's secondary system "Allow Paste" prompt.
@objc(NativePasteControlPlugin)
public class NativePasteControlPlugin: CAPPlugin, CAPBridgedPlugin {
    public static let maxPasteBytes = 50 * 1024 * 1024
    public let identifier = "NativePasteControlPlugin"
    public let jsName = "NativePasteControl"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncOverlay", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hideOverlay", returnType: CAPPluginReturnPromise),
    ]

    private var overlayView: UIView?
    private var currentOwnerId: String?
    private var stateVersion: Int = 0
    private var isAppSuspended: Bool = false
    private var lifecycleTokens: [NSObjectProtocol] = []

    override public init() {
        super.init()
        if Thread.isMainThread {
            isAppSuspended = UIApplication.shared.applicationState != .active
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.isAppSuspended = UIApplication.shared.applicationState != .active
            }
        }
        let center = NotificationCenter.default
        let resignToken = center.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.isAppSuspended = true
            self?.hideOverlayOnMain(ownerId: nil, preserveInFlight: true, emitReason: "willResignActive")
        }
        let bgToken = center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.isAppSuspended = true
            self?.hideOverlayOnMain(ownerId: nil, preserveInFlight: false, emitReason: "didEnterBackground")
        }
        let activeToken = center.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.handleDidBecomeActiveOnMain()
        }
        lifecycleTokens = [resignToken, bgToken, activeToken]
    }

    deinit {
        for token in lifecycleTokens {
            NotificationCenter.default.removeObserver(token)
        }
        let existingOverlay = overlayView
        if let existingOverlay {
            if Thread.isMainThread {
                existingOverlay.removeFromSuperview()
            } else {
                DispatchQueue.main.async {
                    existingOverlay.removeFromSuperview()
                }
            }
        }
    }

    @objc func isSupported(_ call: CAPPluginCall) {
        if #available(iOS 16.0, *) {
            call.resolve(["supported": true])
        } else {
            call.resolve(["supported": false])
        }
    }

    @objc func syncOverlay(_ call: CAPPluginCall) {
        guard #available(iOS 16.0, *) else {
            call.resolve(["ok": false, "supported": false])
            return
        }
        let ownerId = call.getString("ownerId")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !ownerId.isEmpty else {
            call.reject("Missing ownerId")
            return
        }
        let scopeEpoch = Int(call.getDouble("scopeEpoch") ?? 0)
        let pasteSeq = Int(call.getDouble("pasteSeq") ?? 0)
        let visible = call.getBool("visible") ?? false
        let disabled = call.getBool("disabled") ?? false
        let x = call.getDouble("x") ?? 0
        let y = call.getDouble("y") ?? 0
        let width = call.getDouble("width") ?? 0
        let height = call.getDouble("height") ?? 0
        let cornerRadius = call.getDouble("cornerRadius") ?? 0
        let backgroundColor = call.getString("backgroundColor")
        let foregroundColor = call.getString("foregroundColor")

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard visible,
                  !disabled,
                  x.isFinite, y.isFinite, width.isFinite, height.isFinite,
                  width > 1, height > 1,
                  let webView = self.bridge?.webView,
                  webView.window != nil else {
                self.hideOverlayOnMain(ownerId: ownerId)
                self.resolveOverlayState(call, extra: ["ok": true, "visible": false])
                return
            }

            if self.isAppSuspended || UIApplication.shared.applicationState != .active {
                self.resolveOverlayState(call, extra: ["ok": true, "visible": false, "suspended": true])
                return
            }

            let rectInWebView = CGRect(x: x, y: y, width: width, height: height)
            guard !rectInWebView.isNull, !rectInWebView.isEmpty, webView.bounds.intersects(rectInWebView) else {
                self.hideOverlayOnMain(ownerId: ownerId)
                self.resolveOverlayState(call, extra: ["ok": true, "visible": false])
                return
            }

            let hostView = webView.superview ?? webView
            let frameInHost = webView.convert(rectInWebView, to: hostView)
            let overlay = self.ensureOverlayView()
            if overlay.superview !== hostView {
                overlay.removeFromSuperview()
                hostView.addSubview(overlay)
            }

            self.currentOwnerId = ownerId
            if overlay.ownerId != ownerId || overlay.scopeEpoch != scopeEpoch || overlay.pasteSeq != pasteSeq {
                overlay.invalidatePendingTaps()
            }
            overlay.clearResignPreservation()
            overlay.ownerId = ownerId
            overlay.scopeEpoch = scopeEpoch
            overlay.pasteSeq = pasteSeq
            overlay.jsDisabled = disabled
            overlay.onPastePayload = { [weak self] payload in
                guard let self, self.bridge != nil else { return }
                DispatchQueue.main.async {
                    self.notifyListeners("nativePaste", data: payload)
                }
            }
            if !overlay.frame.equalTo(frameInHost) {
                overlay.frame = frameInHost
            }
            overlay.updateAppearance(
                cornerRadius: CGFloat(cornerRadius.isFinite ? max(0, cornerRadius) : 0),
                size: frameInHost.size,
                backgroundColor: Self.parseCssColor(backgroundColor),
                foregroundColor: Self.parseCssColor(foregroundColor)
            )
            overlay.isHidden = false
            hostView.bringSubviewToFront(overlay)
            overlay.setNeedsLayout()
            overlay.layoutIfNeeded()
            self.resolveOverlayState(call, extra: [
                "ok": true,
                "visible": true,
                "ownerId": ownerId,
                "scopeEpoch": scopeEpoch,
                "pasteSeq": pasteSeq,
            ])
        }
    }

    @objc func hideOverlay(_ call: CAPPluginCall) {
        let ownerId = call.getString("ownerId")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let scopedOwner = (ownerId?.isEmpty == false) ? ownerId : nil
        let preserveInFlight = call.getBool("preserveInFlight") ?? false
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.hideOverlayOnMain(ownerId: scopedOwner, preserveInFlight: preserveInFlight, emitReason: nil)
            self.resolveOverlayState(call, extra: ["ok": true])
        }
    }

    private func resolveOverlayState(_ call: CAPPluginCall, extra: [String: Any]) {
        stateVersion += 1
        var payload = extra
        payload["stateVersion"] = stateVersion
        payload["currentOwnerId"] = currentOwnerId ?? NSNull()
        call.resolve(payload)
    }

    private func emitOverlayStateChanged(reason: String) {
        guard bridge != nil else { return }
        notifyListeners("overlayStateChanged", data: [
            "currentOwnerId": currentOwnerId ?? NSNull(),
            "stateVersion": stateVersion,
            "reason": reason,
        ])
    }

    private func handleDidBecomeActiveOnMain() {
        isAppSuspended = false
        stateVersion += 1
        emitOverlayStateChanged(reason: "didBecomeActive")
    }

    private func hideOverlayOnMain(ownerId: String?, preserveInFlight: Bool = false, emitReason: String? = nil) {
        if let ownerId {
            if let currentOwnerId, currentOwnerId != ownerId {
                return
            }
            if #available(iOS 16.0, *),
               currentOwnerId == nil,
               let existingOverlay = overlayView as? NativePasteOverlayView,
               !existingOverlay.ownerId.isEmpty,
               existingOverlay.ownerId != ownerId {
                return
            }
        }
        stateVersion += 1
        currentOwnerId = nil
        overlayView?.isHidden = true
        if #available(iOS 16.0, *) {
            if let overlay = overlayView as? NativePasteOverlayView {
                if preserveInFlight && overlay.hasInFlightTap {
                    overlay.markHiddenForResignActive()
                } else {
                    overlay.invalidatePendingTaps()
                }
            }
        }
        if let emitReason {
            emitOverlayStateChanged(reason: emitReason)
        }
    }

    @available(iOS 16.0, *)
    private func ensureOverlayView() -> NativePasteOverlayView {
        if let existing = overlayView as? NativePasteOverlayView {
            return existing
        }
        let created = NativePasteOverlayView(frame: .zero)
        overlayView = created
        return created
    }

    private static func parseCssColor(_ raw: String?) -> UIColor? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        if raw.hasPrefix("#") {
            let hex = String(raw.dropFirst())
            var value: UInt64 = 0
            guard Scanner(string: hex).scanHexInt64(&value) else { return nil }
            switch hex.count {
            case 3:
                let r = CGFloat((value >> 8) & 0xF) / 15.0
                let g = CGFloat((value >> 4) & 0xF) / 15.0
                let b = CGFloat(value & 0xF) / 15.0
                return UIColor(red: r, green: g, blue: b, alpha: 1.0)
            case 6:
                let r = CGFloat((value >> 16) & 0xFF) / 255.0
                let g = CGFloat((value >> 8) & 0xFF) / 255.0
                let b = CGFloat(value & 0xFF) / 255.0
                return UIColor(red: r, green: g, blue: b, alpha: 1.0)
            case 8:
                let r = CGFloat((value >> 24) & 0xFF) / 255.0
                let g = CGFloat((value >> 16) & 0xFF) / 255.0
                let b = CGFloat((value >> 8) & 0xFF) / 255.0
                let a = CGFloat(value & 0xFF) / 255.0
                return UIColor(red: r, green: g, blue: b, alpha: a)
            default:
                return nil
            }
        }
        let lower = raw.lowercased()
        if (lower.hasPrefix("rgba(") || lower.hasPrefix("rgb(")) && lower.hasSuffix(")"),
           let openIdx = lower.firstIndex(of: "("),
           let closeIdx = lower.lastIndex(of: ")") {
            let inner = lower[lower.index(after: openIdx)..<closeIdx]
            let parts = inner
                .replacingOccurrences(of: "/", with: ",")
                .split(whereSeparator: { $0 == "," || $0 == " " })
                .compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            guard parts.count >= 3 else { return nil }
            let r = min(max(parts[0] / 255.0, 0), 1)
            let g = min(max(parts[1] / 255.0, 0), 1)
            let b = min(max(parts[2] / 255.0, 0), 1)
            let a = parts.count >= 4 ? min(max(parts[3], 0), 1) : 1.0
            return UIColor(red: CGFloat(r), green: CGFloat(g), blue: CGFloat(b), alpha: CGFloat(a))
        }
        return nil
    }
}

@available(iOS 16.0, *)
private final class NativePasteOverlayView: UIView, UIGestureRecognizerDelegate {
    private static let supportedTypeIdentifiers: [String] = [
        UTType.utf8PlainText.identifier,
        UTType.plainText.identifier,
        UTType.text.identifier,
        UTType.url.identifier,
        UTType.image.identifier,
        UTType.pdf.identifier,
        UTType.movie.identifier,
        UTType.audio.identifier,
    ]
    private static let directImageTypes: [UTType] = [.png, .jpeg, .gif, .webP]
    private static let maxImagePixels = 24_000_000
    private static let maxImageSide: CGFloat = 4096
    private static let pasteWorkQueue = DispatchQueue(label: "com.imcodes.native-paste-read", qos: .userInitiated)

    private static let minRenderableSide: CGFloat = 36.0

    var ownerId: String = ""
    var scopeEpoch: Int = 0
    var pasteSeq: Int = 0
    var jsDisabled: Bool = false
    var onPastePayload: (([String: Any]) -> Void)?

    private var pasteControl: UIPasteControl?
    private var styleSignature: String = ""
    private var desiredCornerRadius: CGFloat = 0
    private var desiredUseCapsule: Bool = true
    private var emptyTapRecognizer: UITapGestureRecognizer?
    private var latestTapGeneration: Int = 0
    private var inFlightTapGeneration: Int?
    private var hiddenForResignActive: Bool = false

    var hasInFlightTap: Bool {
        inFlightTapGeneration != nil
    }

    func markHiddenForResignActive() {
        hiddenForResignActive = true
    }

    func clearResignPreservation() {
        hiddenForResignActive = false
    }

    func invalidatePendingTaps() {
        latestTapGeneration &+= 1
        inFlightTapGeneration = nil
        hiddenForResignActive = false
        ownerId = ""
        scopeEpoch = 0
        pasteSeq = 0
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        clipsToBounds = true
        pasteConfiguration = UIPasteConfiguration(acceptableTypeIdentifiers: Self.supportedTypeIdentifiers)

        let tap = UITapGestureRecognizer(target: self, action: #selector(handleEmptyFallbackTap))
        tap.cancelsTouchesInView = false
        tap.delegate = self
        addGestureRecognizer(tap)
        emptyTapRecognizer = tap
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func updateAppearance(
        cornerRadius: CGFloat,
        size: CGSize,
        backgroundColor: UIColor?,
        foregroundColor: UIColor?
    ) {
        let effectiveSize = (bounds.width > 0 && bounds.height > 0) ? bounds.size : size
        let minDim = max(1, min(effectiveSize.width, effectiveSize.height))
        let clampedRadius = cornerRadius.isFinite ? max(0, cornerRadius) : 0
        let useCapsule = clampedRadius >= (minDim * 0.45)
        desiredCornerRadius = clampedRadius
        desiredUseCapsule = useCapsule

        let resolvedBg = backgroundColor ?? UIColor(red: 30.0 / 255.0, green: 41.0 / 255.0, blue: 59.0 / 255.0, alpha: 1.0)
        let resolvedFg = foregroundColor ?? UIColor(red: 203.0 / 255.0, green: 213.0 / 255.0, blue: 225.0 / 255.0, alpha: 1.0)
        let nextSig = "\(useCapsule ? "capsule" : "fixed")|\(Self.colorSignature(resolvedBg))|\(Self.colorSignature(resolvedFg))"

        if pasteControl == nil || styleSignature != nextSig {
            pasteControl?.removeFromSuperview()
            let config = UIPasteControl.Configuration()
            config.displayMode = .iconOnly
            config.cornerStyle = useCapsule ? .capsule : .medium
            config.baseBackgroundColor = resolvedBg
            config.baseForegroundColor = resolvedFg

            let control = UIPasteControl(configuration: config)
            control.target = self
            addSubview(control)
            pasteControl = control
            styleSignature = nextSig
        }
        applyCornerMask()
        layoutPasteControl()
    }

    private func applyCornerMask() {
        let minDim = max(0, min(bounds.width, bounds.height))
        clipsToBounds = true
        layer.cornerRadius = desiredUseCapsule ? (minDim * 0.5) : min(desiredCornerRadius, minDim * 0.5)
        layer.cornerCurve = desiredUseCapsule ? .circular : .continuous
    }

    private func layoutPasteControl() {
        guard let control = pasteControl else { return }
        let w = bounds.width
        let h = bounds.height
        guard w >= 4, h >= 4 else {
            control.transform = .identity
            control.frame = bounds
            return
        }
        if w >= Self.minRenderableSide && h >= Self.minRenderableSide {
            control.transform = .identity
            if !control.frame.equalTo(bounds) {
                control.frame = bounds
            }
            return
        }
        // UIPasteControl .iconOnly on iOS 26.5 requires >= 34pt unscaled bounds (34.33pt intrinsic height);
        // below that threshold pasteboardd skips icon slot rendering and paints a blank blue box.
        let scale = min(w / Self.minRenderableSide, h / Self.minRenderableSide)
        let ctrlW = max(Self.minRenderableSide, w / scale)
        let ctrlH = max(Self.minRenderableSide, h / scale)
        control.transform = .identity
        control.bounds = CGRect(x: 0, y: 0, width: ctrlW, height: ctrlH)
        control.center = CGPoint(x: bounds.midX, y: bounds.midY)
        control.transform = CGAffineTransform(scaleX: scale, y: scale)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        applyCornerMask()
        layoutPasteControl()
    }

    private static func hasSupportedPasteboardContent() -> Bool {
        let pb = UIPasteboard.general
        guard pb.numberOfItems > 0 else { return false }
        return pb.hasStrings
            || pb.hasImages
            || pb.hasURLs
            || pb.contains(pasteboardTypes: supportedTypeIdentifiers)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard gestureRecognizer === emptyTapRecognizer else { return true }
        // Only intercept taps when the clipboard has no pasteable items (so WKWebView underneath
        // does not trigger navigator.clipboard.read() and pop the system Paste confirmation dialog).
        // On iOS 26.5 UIPasteControl.isEnabled may stay true on an empty clipboard, so verify via
        // non-prompting pasteboard metadata APIs (numberOfItems / has* / contains(pasteboardTypes:)).
        return !jsDisabled && ((pasteControl?.isEnabled == false) || !Self.hasSupportedPasteboardContent())
    }

    @objc private func handleEmptyFallbackTap() {
        guard !jsDisabled, !isHidden, !ownerId.isEmpty else { return }
        onPastePayload?([
            "ownerId": ownerId,
            "scopeEpoch": scopeEpoch,
            "pasteSeq": pasteSeq,
            "kind": "empty",
        ])
    }

    override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
        itemProviders.contains { provider in
            Self.supportedTypeIdentifiers.contains { provider.hasItemConformingToTypeIdentifier($0) }
        }
    }

    override func paste(itemProviders: [NSItemProvider]) {
        let capturedOwnerId = ownerId
        let capturedScopeEpoch = scopeEpoch
        let capturedPasteSeq = pasteSeq
        guard !capturedOwnerId.isEmpty, !jsDisabled, !isHidden else { return }
        latestTapGeneration &+= 1
        let capturedTapGen = latestTapGeneration
        inFlightTapGeneration = capturedTapGen
        hiddenForResignActive = false

        let isTapValidOnMain: () -> Bool = { [weak self] in
            guard let self else { return false }
            let visibleOrPreserved = !self.isHidden
                || (self.hiddenForResignActive && self.inFlightTapGeneration == capturedTapGen)
            return !self.jsDisabled
                && visibleOrPreserved
                && self.latestTapGeneration == capturedTapGen
                && self.ownerId == capturedOwnerId
                && self.scopeEpoch == capturedScopeEpoch
                && self.pasteSeq == capturedPasteSeq
        }

        let emitIfValid: ([String: Any]) -> Void = { [weak self] payload in
            DispatchQueue.main.async {
                guard let self, isTapValidOnMain() else { return }
                if self.inFlightTapGeneration == capturedTapGen {
                    self.inFlightTapGeneration = nil
                    self.hiddenForResignActive = false
                }
                var enriched = payload
                enriched["ownerId"] = capturedOwnerId
                enriched["scopeEpoch"] = capturedScopeEpoch
                enriched["pasteSeq"] = capturedPasteSeq
                self.onPastePayload?(enriched)
            }
        }

        guard !itemProviders.isEmpty else {
            emitIfValid(["kind": "empty"])
            return
        }

        // Phase 1: check higher-priority plain text sequentially before loading any media bytes.
        func scanTextAt(_ idx: Int) {
            DispatchQueue.main.async {
                guard isTapValidOnMain() else { return }
                if idx >= itemProviders.count {
                    scanMediaAt(0, remainingBudget: NativePasteControlPlugin.maxPasteBytes, encodedFiles: [], urlFallback: nil, hadOversize: false, hadReadFailure: false)
                    return
                }
                let provider = itemProviders[idx]
                if let textTypeId = Self.preferredPlainTextType(for: provider) {
                    Self.loadPlainText(provider: provider, typeId: textTypeId) { text in
                        if let text, !text.isEmpty {
                            emitIfValid(["kind": "text", "text": text])
                        } else {
                            scanTextAt(idx + 1)
                        }
                    }
                } else {
                    scanTextAt(idx + 1)
                }
            }
        }

        // Phase 2: sequentially load media within the shared remaining byte budget (never retain >50 MiB).
        func scanMediaAt(
            _ idx: Int,
            remainingBudget: Int,
            encodedFiles: [[String: Any]],
            urlFallback: String?,
            hadOversize: Bool,
            hadReadFailure: Bool
        ) {
            DispatchQueue.main.async {
                guard isTapValidOnMain() else { return }
                if idx >= itemProviders.count {
                    if !encodedFiles.isEmpty {
                        emitIfValid(["kind": "files", "files": encodedFiles])
                    } else if let urlFallback, !urlFallback.isEmpty {
                        emitIfValid(["kind": "text", "text": urlFallback])
                    } else if hadOversize {
                        emitIfValid(["kind": "empty", "error": "file_too_large"])
                    } else if hadReadFailure {
                        emitIfValid(["kind": "empty", "error": "read_failed"])
                    } else {
                        emitIfValid(["kind": "empty"])
                    }
                    return
                }

                let provider = itemProviders[idx]
                if let mediaInfo = Self.preferredMediaType(for: provider) {
                    guard remainingBudget > 0 else {
                        scanMediaAt(itemProviders.count, remainingBudget: 0, encodedFiles: encodedFiles, urlFallback: urlFallback, hadOversize: true, hadReadFailure: hadReadFailure)
                        return
                    }
                    Self.loadBoundedMediaItem(
                        provider: provider,
                        type: mediaInfo.utType,
                        typeId: mediaInfo.identifier,
                        index: idx,
                        maxBytes: remainingBudget
                    ) { result in
                        switch result {
                        case .success(let entry, let rawByteCount):
                            var nextFiles = encodedFiles
                            nextFiles.append(entry)
                            let nextBudget = max(0, remainingBudget - rawByteCount)
                            scanMediaAt(idx + 1, remainingBudget: nextBudget, encodedFiles: nextFiles, urlFallback: urlFallback, hadOversize: hadOversize, hadReadFailure: hadReadFailure)
                        case .oversize:
                            scanMediaAt(idx + 1, remainingBudget: remainingBudget, encodedFiles: encodedFiles, urlFallback: urlFallback, hadOversize: true, hadReadFailure: hadReadFailure)
                        case .failed:
                            scanMediaAt(idx + 1, remainingBudget: remainingBudget, encodedFiles: encodedFiles, urlFallback: urlFallback, hadOversize: hadOversize, hadReadFailure: true)
                        }
                    }
                } else if urlFallback == nil && provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    Self.loadUrlText(provider: provider) { urlStr in
                        let nextUrl = (urlStr?.isEmpty == false) ? urlStr : nil
                        scanMediaAt(idx + 1, remainingBudget: remainingBudget, encodedFiles: encodedFiles, urlFallback: nextUrl, hadOversize: hadOversize, hadReadFailure: hadReadFailure)
                    }
                } else {
                    scanMediaAt(idx + 1, remainingBudget: remainingBudget, encodedFiles: encodedFiles, urlFallback: urlFallback, hadOversize: hadOversize, hadReadFailure: hadReadFailure)
                }
            }
        }

        scanTextAt(0)
    }

    private enum MediaLoadResult {
        case success([String: Any], Int)
        case oversize
        case failed
    }

    private static func preferredPlainTextType(for provider: NSItemProvider) -> String? {
        if provider.hasItemConformingToTypeIdentifier(UTType.utf8PlainText.identifier) {
            return UTType.utf8PlainText.identifier
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            return UTType.plainText.identifier
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.text.identifier) {
            return UTType.text.identifier
        }
        return nil
    }

    private static func preferredMediaType(for provider: NSItemProvider) -> (utType: UTType, identifier: String)? {
        for rawId in provider.registeredTypeIdentifiers {
            if let ut = UTType(rawId), ut.conforms(to: .image) {
                return (ut, rawId)
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            return (.image, UTType.image.identifier)
        }
        for category in [UTType.pdf, UTType.movie, UTType.audio] {
            for rawId in provider.registeredTypeIdentifiers {
                if let ut = UTType(rawId), ut.conforms(to: category) {
                    return (ut, rawId)
                }
            }
            if provider.hasItemConformingToTypeIdentifier(category.identifier) {
                return (category, category.identifier)
            }
        }
        return nil
    }

    private static func loadPlainText(provider: NSItemProvider, typeId: String, completion: @escaping (String?) -> Void) {
        if provider.canLoadObject(ofClass: NSString.self) {
            provider.loadObject(ofClass: NSString.self) { obj, _ in
                if let str = obj as? String, !str.isEmpty {
                    completion(str)
                    return
                }
                provider.loadDataRepresentation(forTypeIdentifier: typeId) { data, _ in
                    guard let data, let decoded = String(data: data, encoding: .utf8), !decoded.isEmpty else {
                        completion(nil)
                        return
                    }
                    completion(decoded)
                }
            }
            return
        }
        provider.loadDataRepresentation(forTypeIdentifier: typeId) { data, _ in
            guard let data, let decoded = String(data: data, encoding: .utf8), !decoded.isEmpty else {
                completion(nil)
                return
            }
            completion(decoded)
        }
    }

    private static func loadUrlText(provider: NSItemProvider, completion: @escaping (String?) -> Void) {
        if provider.canLoadObject(ofClass: NSURL.self) {
            provider.loadObject(ofClass: NSURL.self) { obj, _ in
                if let url = obj as? URL, !url.isFileURL {
                    completion(url.absoluteString)
                    return
                }
                completion(nil)
            }
            return
        }
        provider.loadDataRepresentation(forTypeIdentifier: UTType.url.identifier) { data, _ in
            guard let data,
                  let url = URL(dataRepresentation: data, relativeTo: nil) ?? String(data: data, encoding: .utf8).flatMap({ URL(string: $0) }),
                  !url.isFileURL else {
                completion(nil)
                return
            }
            completion(url.absoluteString)
        }
    }

    private static func loadBoundedMediaItem(
        provider: NSItemProvider,
        type: UTType,
        typeId: String,
        index: Int,
        maxBytes: Int,
        completion: @escaping (MediaLoadResult) -> Void
    ) {
        let isDirectImage = Self.directImageTypes.contains(where: { type.conforms(to: $0) })
        let requiresImageTranscode = type.conforms(to: .image) && !isDirectImage
        NativePasteBoundedReader.loadBoundedFilePayload(
            from: provider,
            typeId: typeId,
            requiresImageTranscode: requiresImageTranscode,
            maxBytes: maxBytes
        ) { decision in
            switch decision {
            case .oversize:
                completion(.oversize)
            case .failed:
                completion(.failed)
            case .transcodeImageFile(let fileUrl, _, let preloadedData):
                let result = autoreleasepool { () -> MediaLoadResult in
                    if let preloadedData {
                        guard let source = CGImageSourceCreateWithData(preloadedData as CFData, nil) else {
                            return .failed
                        }
                        return Self.transcodeBoundedImageSource(
                            source,
                            suggestedName: provider.suggestedName,
                            index: index,
                            maxBytes: maxBytes
                        )
                    }
                    guard let source = CGImageSourceCreateWithURL(fileUrl as CFURL, nil) else {
                        return .failed
                    }
                    return Self.transcodeBoundedImageSource(
                        source,
                        suggestedName: provider.suggestedName,
                        index: index,
                        maxBytes: maxBytes
                    )
                }
                completion(result)
            case .loadedFile(let rawByteCount, let boundedData):
                let result = autoreleasepool { () -> MediaLoadResult in
                    let mime = type.preferredMIMEType ?? (type.conforms(to: .image) ? "image/png" : "application/octet-stream")
                    let ext = type.preferredFilenameExtension ?? (mime == "image/jpeg" ? "jpg" : (mime == "image/png" ? "png" : "bin"))
                    let name = Self.buildFileName(suggested: provider.suggestedName, ext: ext, index: index)
                    let entry: [String: Any] = [
                        "name": name,
                        "mimeType": mime,
                        "size": rawByteCount,
                        "base64": boundedData.base64EncodedString(),
                    ]
                    return .success(entry, rawByteCount)
                }
                completion(result)
            }
        }
    }

    private static func transcodeBoundedImageSource(
        _ source: CGImageSource,
        suggestedName: String?,
        index: Int,
        maxBytes: Int
    ) -> MediaLoadResult {
        var pixelWidth = 0
        var pixelHeight = 0
        if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] {
            pixelWidth = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
            pixelHeight = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        }
        let hasValidDims = pixelWidth > 0 && pixelHeight > 0
        let totalPixels = hasValidDims ? Int64(pixelWidth) * Int64(pixelHeight) : Int64.max
        let maxDim = max(pixelWidth, pixelHeight)
        let cgImage: CGImage?
        if !hasValidDims || totalPixels > Int64(Self.maxImagePixels) || maxDim > Int(Self.maxImageSide) {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceThumbnailMaxPixelSize: Int(Self.maxImageSide),
                kCGImageSourceCreateThumbnailWithTransform: true,
            ]
            cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        } else {
            cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil)
        }
        guard let cgImage else { return .failed }
        return Self.encodeBoundedUIImage(UIImage(cgImage: cgImage), suggestedName: suggestedName, index: index, maxBytes: maxBytes)
    }

    private static func encodeBoundedUIImage(
        _ image: UIImage,
        suggestedName: String?,
        index: Int,
        maxBytes: Int
    ) -> MediaLoadResult {
        let pxW = image.size.width * image.scale
        let pxH = image.size.height * image.scale
        var targetImage = image
        if (pxW * pxH) > CGFloat(Self.maxImagePixels) || max(pxW, pxH) > Self.maxImageSide {
            let scaleFactor = min(Self.maxImageSide / max(pxW, 1), Self.maxImageSide / max(pxH, 1))
            let targetSize = CGSize(width: max(1, floor(pxW * scaleFactor)), height: max(1, floor(pxH * scaleFactor)))
            let format = UIGraphicsImageRendererFormat.default()
            format.scale = 1.0
            let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
            targetImage = renderer.image { _ in
                image.draw(in: CGRect(origin: .zero, size: targetSize))
            }
        }
        if let png = targetImage.pngData(), png.count <= maxBytes {
            let name = Self.buildFileName(suggested: suggestedName, ext: "png", index: index)
            let entry: [String: Any] = [
                "name": name,
                "mimeType": "image/png",
                "size": png.count,
                "base64": png.base64EncodedString(),
            ]
            return .success(entry, png.count)
        }
        if let jpg = targetImage.jpegData(compressionQuality: 0.9), jpg.count <= maxBytes {
            let name = Self.buildFileName(suggested: suggestedName, ext: "jpg", index: index)
            let entry: [String: Any] = [
                "name": name,
                "mimeType": "image/jpeg",
                "size": jpg.count,
                "base64": jpg.base64EncodedString(),
            ]
            return .success(entry, jpg.count)
        }
        return .oversize
    }

    private static func buildFileName(suggested: String?, ext: String, index: Int) -> String {
        let cleanExt = ext.trimmingCharacters(in: CharacterSet(charactersIn: ". ")).lowercased()
        let fallbackExt = cleanExt.isEmpty ? "bin" : cleanExt
        if let raw = suggested?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let sanitized = raw
                .replacingOccurrences(of: "/", with: "-")
                .replacingOccurrences(of: "\\", with: "-")
                .replacingOccurrences(of: "\0", with: "")
            if !sanitized.isEmpty {
                let ns = sanitized as NSString
                if ns.pathExtension.isEmpty {
                    return "\(sanitized).\(fallbackExt)"
                }
                return sanitized
            }
        }
        return "clipboard-\(Int(Date().timeIntervalSince1970 * 1000))-\(index + 1).\(fallbackExt)"
    }

    private static func colorSignature(_ color: UIColor) -> String {
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 0
        if color.getRed(&r, green: &g, blue: &b, alpha: &a) {
            return String(format: "%.3f,%.3f,%.3f,%.3f", r, g, b, a)
        }
        return color.description
    }
}
