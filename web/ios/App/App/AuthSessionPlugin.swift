import Capacitor
import AuthenticationServices
import Foundation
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
    public static let maxShareBytes = 50 * 1024 * 1024
    public static let maxPendingShares = 20
    private static let duplicatePathDebounceInterval: TimeInterval = 2.0

    public let identifier = "ShareReceiverPlugin"
    public let jsName = "ShareReceiver"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "consumePendingShares", returnType: CAPPluginReturnPromise)
    ]

    private let lock = NSLock()
    private var pendingShares: [[String: Any]] = []
    private var recentHandledPaths: [String: TimeInterval] = [:]
    // Reservations and pending paths share the same lock/capacity protocol for
    // direct URL callbacks and the disk scanner. Accepted payloads never evict.
    private var inFlightPaths = Set<String>()
    private var pendingPaths = Set<String>()
    private var failedInboxPaths = Set<String>()
    private let inboxWorker = DispatchQueue(label: "com.imcodes.share-inbox", qos: .userInitiated)
    private var inboxScanScheduled = false
    private var inboxRescanRequested = false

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
        var errorCode: String?
        var ioReadFailed = false

        for relPath in relativePaths {
            guard let fileURL = Self.resolveSafeBatchFile(relPath, in: batchDir) else {
                errorCode = errorCode ?? "read_failed"
                continue
            }
            if let resourceValues = try? fileURL.resourceValues(forKeys: [.fileSizeKey]),
               let fileSize = resourceValues.fileSize,
               fileSize > Self.maxShareBytes {
                errorCode = "file_too_large"
                break
            }
            guard let data = try? Data(contentsOf: fileURL, options: [.mappedIfSafe]) else {
                errorCode = errorCode ?? "read_failed"
                ioReadFailed = true
                continue
            }
            if data.count > Self.maxShareBytes {
                errorCode = "file_too_large"
                break
            }
            let rawName = fileURL.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
            let fileName = rawName.isEmpty ? "shared-file" : rawName
            fileEntries.append([
                "name": fileName,
                "mimeType": Self.inferMimeType(for: fileURL),
                "size": data.count,
                "base64": data.base64EncodedString()
            ])
        }

        if errorCode == "file_too_large" {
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
        var consumed = false
        defer {
            if accessed {
                url.stopAccessingSecurityScopedResource()
            }
            if consumed && (url.path.contains("/Documents/Inbox/") || url.path.contains("-Inbox/") || url.path.contains("/SharedInbox/")) && isManagedInboxFile(url) {
                try? FileManager.default.removeItem(at: url)
            }
        }

        let payloadId = UUID().uuidString
        let fileName = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "shared-file"
            : url.lastPathComponent
        let mimeType = Self.inferMimeType(for: url)

        if let resourceValues = try? url.resourceValues(forKeys: [.fileSizeKey]),
           let fileSize = resourceValues.fileSize,
           fileSize > Self.maxShareBytes {
            consumed = true
            dispatchOrEnqueue([
                "id": payloadId,
                "files": [],
                "error": "file_too_large"
            ], path: normalizedPath)
            return true
        }

        guard let data = try? Data(contentsOf: url, options: [.mappedIfSafe]) else {
            dispatchOrEnqueue([
                "id": payloadId,
                "files": [],
                "error": "read_failed"
            ], path: normalizedPath, readFailed: true)
            return true
        }

        if data.count > Self.maxShareBytes {
            consumed = true
            dispatchOrEnqueue([
                "id": payloadId,
                "files": [],
                "error": "file_too_large"
            ], path: normalizedPath)
            return true
        }

        let fileEntry: [String: Any] = [
            "name": fileName,
            "mimeType": mimeType,
            "size": data.count,
            "base64": data.base64EncodedString()
        ]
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
    private var lifecycleTokens: [NSObjectProtocol] = []

    override public init() {
        super.init()
        let center = NotificationCenter.default
        let resignToken = center.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.hideOverlayOnMain(ownerId: nil)
        }
        let bgToken = center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.hideOverlayOnMain(ownerId: nil)
        }
        lifecycleTokens = [resignToken, bgToken]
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
                call.resolve(["ok": true, "visible": false])
                return
            }

            let rectInWebView = CGRect(x: x, y: y, width: width, height: height)
            guard !rectInWebView.isNull, !rectInWebView.isEmpty, webView.bounds.intersects(rectInWebView) else {
                self.hideOverlayOnMain(ownerId: ownerId)
                call.resolve(["ok": true, "visible": false])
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
            overlay.ownerId = ownerId
            overlay.jsDisabled = disabled
            overlay.onPastePayload = { [weak self] payload in
                guard let self, self.bridge != nil else { return }
                DispatchQueue.main.async {
                    self.notifyListeners("nativePaste", data: payload)
                }
            }
            overlay.updateAppearance(
                cornerRadius: CGFloat(cornerRadius.isFinite ? max(0, cornerRadius) : 0),
                size: frameInHost.size,
                backgroundColor: Self.parseCssColor(backgroundColor),
                foregroundColor: Self.parseCssColor(foregroundColor)
            )
            if !overlay.frame.equalTo(frameInHost) {
                overlay.frame = frameInHost
            }
            overlay.isHidden = false
            hostView.bringSubviewToFront(overlay)
            call.resolve(["ok": true, "visible": true])
        }
    }

    @objc func hideOverlay(_ call: CAPPluginCall) {
        let ownerId = call.getString("ownerId")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let scopedOwner = (ownerId?.isEmpty == false) ? ownerId : nil
        DispatchQueue.main.async { [weak self] in
            self?.hideOverlayOnMain(ownerId: scopedOwner)
            call.resolve(["ok": true])
        }
    }

    private func hideOverlayOnMain(ownerId: String?) {
        if let ownerId, let currentOwnerId, currentOwnerId != ownerId {
            return
        }
        currentOwnerId = nil
        overlayView?.isHidden = true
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
    private static let pasteWorkQueue = DispatchQueue(label: "com.imcodes.native-paste-read", qos: .userInitiated)

    var ownerId: String = ""
    var jsDisabled: Bool = false
    var onPastePayload: (([String: Any]) -> Void)?

    private var pasteControl: UIPasteControl?
    private var styleSignature: String = ""
    private var emptyTapRecognizer: UITapGestureRecognizer?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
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
        let minDim = max(1, min(size.width, size.height))
        let useCapsule = cornerRadius >= (minDim * 0.45)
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
            control.frame = bounds
            control.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            addSubview(control)
            pasteControl = control
            styleSignature = nextSig
        } else if let control = pasteControl, !control.frame.equalTo(bounds) {
            control.frame = bounds
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        pasteControl?.frame = bounds
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard gestureRecognizer === emptyTapRecognizer else { return true }
        // Only intercept taps when the clipboard has no pasteable items (iOS dims UIPasteControl
        // and disables it, so absorbing the tap prevents WKWebView underneath from triggering
        // navigator.clipboard.read() and popping the system Paste confirmation dialog).
        return !jsDisabled && (pasteControl?.isEnabled == false)
    }

    @objc private func handleEmptyFallbackTap() {
        guard !jsDisabled, !ownerId.isEmpty else { return }
        onPastePayload?([
            "ownerId": ownerId,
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
        guard !capturedOwnerId.isEmpty else { return }
        guard !itemProviders.isEmpty else {
            onPastePayload?([
                "ownerId": capturedOwnerId,
                "kind": "empty",
            ])
            return
        }

        struct ProviderExtraction {
            var plainText: String?
            var urlText: String?
            var fileName: String?
            var mimeType: String?
            var fileData: Data?
            var oversize = false
            var readFailed = false
        }

        final class PasteExtractionAccumulator: @unchecked Sendable {
            private let lock = NSLock()
            private var slots: [ProviderExtraction]

            init(count: Int) {
                self.slots = Array(repeating: ProviderExtraction(), count: count)
            }

            func update(_ index: Int, _ body: (inout ProviderExtraction) -> Void) {
                lock.lock()
                body(&slots[index])
                lock.unlock()
            }

            func snapshot() -> [ProviderExtraction] {
                lock.lock()
                let copy = slots
                lock.unlock()
                return copy
            }
        }

        let accumulator = PasteExtractionAccumulator(count: itemProviders.count)
        let group = DispatchGroup()

        for (idx, provider) in itemProviders.enumerated() {
            let wantsMedia = Self.preferredMediaType(for: provider)
            let wantsPlain = Self.preferredPlainTextType(for: provider)
            let wantsUrl = wantsMedia == nil && provider.hasItemConformingToTypeIdentifier(UTType.url.identifier)

            if let mediaInfo = wantsMedia {
                group.enter()
                Self.loadMediaItem(provider: provider, type: mediaInfo.utType, typeId: mediaInfo.identifier, index: idx) { result in
                    accumulator.update(idx) { slot in
                        switch result {
                        case .success(let file):
                            slot.fileName = file.name
                            slot.mimeType = file.mimeType
                            slot.fileData = file.data
                        case .oversize:
                            slot.oversize = true
                        case .failed:
                            slot.readFailed = true
                        }
                    }
                    group.leave()
                }
            }

            if let textTypeId = wantsPlain {
                group.enter()
                Self.loadPlainText(provider: provider, typeId: textTypeId) { text in
                    if let text, !text.isEmpty {
                        accumulator.update(idx) { $0.plainText = text }
                    }
                    group.leave()
                }
            } else if wantsUrl {
                group.enter()
                Self.loadUrlText(provider: provider) { urlStr in
                    if let urlStr, !urlStr.isEmpty {
                        accumulator.update(idx) { $0.urlText = urlStr }
                    }
                    group.leave()
                }
            }
        }

        group.notify(queue: .main) { [weak self] in
            guard let self else { return }
            let slots = accumulator.snapshot()
            var plainText = ""
            var urlText = ""
            var files: [[String: Any]] = []
            var totalBytes = 0
            var hadOversize = false
            var hadReadFailure = false

            for slot in slots {
                if plainText.isEmpty, let t = slot.plainText, !t.isEmpty {
                    plainText = t
                }
                if urlText.isEmpty, let u = slot.urlText, !u.isEmpty {
                    urlText = u
                }
                if slot.oversize { hadOversize = true }
                if slot.readFailed { hadReadFailure = true }
                if let data = slot.fileData, let name = slot.fileName, let mime = slot.mimeType, !data.isEmpty {
                    if totalBytes + data.count <= NativePasteControlPlugin.maxPasteBytes {
                        totalBytes += data.count
                        files.append([
                            "name": name,
                            "mimeType": mime,
                            "size": data.count,
                            "base64": data.base64EncodedString(),
                        ])
                    } else {
                        hadOversize = true
                    }
                }
            }

            // Preserve `readClipboardContent()` priority:
            // files-only -> files; non-empty plainText -> text; else files -> files; else URL -> text; else empty.
            if !files.isEmpty && plainText.isEmpty {
                self.onPastePayload?([
                    "ownerId": capturedOwnerId,
                    "kind": "files",
                    "files": files,
                ])
            } else if !plainText.isEmpty {
                self.onPastePayload?([
                    "ownerId": capturedOwnerId,
                    "kind": "text",
                    "text": plainText,
                ])
            } else if !files.isEmpty {
                self.onPastePayload?([
                    "ownerId": capturedOwnerId,
                    "kind": "files",
                    "files": files,
                ])
            } else if !urlText.isEmpty {
                self.onPastePayload?([
                    "ownerId": capturedOwnerId,
                    "kind": "text",
                    "text": urlText,
                ])
            } else if hadOversize {
                self.onPastePayload?([
                    "ownerId": capturedOwnerId,
                    "kind": "empty",
                    "error": "file_too_large",
                ])
            } else if hadReadFailure {
                self.onPastePayload?([
                    "ownerId": capturedOwnerId,
                    "kind": "empty",
                    "error": "read_failed",
                ])
            } else {
                self.onPastePayload?([
                    "ownerId": capturedOwnerId,
                    "kind": "empty",
                ])
            }
        }
    }

    private enum MediaLoadResult {
        case success((name: String, mimeType: String, data: Data))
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

    private static func loadMediaItem(
        provider: NSItemProvider,
        type: UTType,
        typeId: String,
        index: Int,
        completion: @escaping (MediaLoadResult) -> Void
    ) {
        provider.loadFileRepresentation(forTypeIdentifier: typeId) { fileUrl, _ in
            if let fileUrl {
                if let values = try? fileUrl.resourceValues(forKeys: [.fileSizeKey]),
                   let fileSize = values.fileSize,
                   fileSize > NativePasteControlPlugin.maxPasteBytes {
                    completion(.oversize)
                    return
                }
                if let rawData = try? Data(contentsOf: fileUrl, options: [.mappedIfSafe]), !rawData.isEmpty {
                    if rawData.count > NativePasteControlPlugin.maxPasteBytes {
                        completion(.oversize)
                        return
                    }
                    pasteWorkQueue.async {
                        completion(Self.normalizeMediaData(rawData, type: type, suggestedName: provider.suggestedName, index: index))
                    }
                    return
                }
            }

            if type.conforms(to: .image), provider.canLoadObject(ofClass: UIImage.self) {
                provider.loadObject(ofClass: UIImage.self) { obj, _ in
                    guard let image = obj as? UIImage else {
                        completion(.failed)
                        return
                    }
                    pasteWorkQueue.async {
                        if let png = image.pngData(), png.count <= NativePasteControlPlugin.maxPasteBytes {
                            let name = Self.buildFileName(suggested: provider.suggestedName, ext: "png", index: index)
                            completion(.success((name, "image/png", png)))
                        } else if let jpg = image.jpegData(compressionQuality: 0.9), jpg.count <= NativePasteControlPlugin.maxPasteBytes {
                            let name = Self.buildFileName(suggested: provider.suggestedName, ext: "jpg", index: index)
                            completion(.success((name, "image/jpeg", jpg)))
                        } else {
                            completion(.oversize)
                        }
                    }
                }
                return
            }

            provider.loadDataRepresentation(forTypeIdentifier: typeId) { data, _ in
                guard let data, !data.isEmpty else {
                    completion(.failed)
                    return
                }
                if data.count > NativePasteControlPlugin.maxPasteBytes {
                    completion(.oversize)
                    return
                }
                pasteWorkQueue.async {
                    completion(Self.normalizeMediaData(data, type: type, suggestedName: provider.suggestedName, index: index))
                }
            }
        }
    }

    private static func normalizeMediaData(
        _ rawData: Data,
        type: UTType,
        suggestedName: String?,
        index: Int
    ) -> MediaLoadResult {
        if type.conforms(to: .image) && !Self.directImageTypes.contains(where: { type.conforms(to: $0) }) {
            if let image = UIImage(data: rawData) {
                if let png = image.pngData(), png.count <= NativePasteControlPlugin.maxPasteBytes {
                    let name = Self.buildFileName(suggested: suggestedName, ext: "png", index: index)
                    return .success((name, "image/png", png))
                }
                if let jpg = image.jpegData(compressionQuality: 0.9), jpg.count <= NativePasteControlPlugin.maxPasteBytes {
                    let name = Self.buildFileName(suggested: suggestedName, ext: "jpg", index: index)
                    return .success((name, "image/jpeg", jpg))
                }
                return .oversize
            }
        }
        let mime = type.preferredMIMEType ?? (type.conforms(to: .image) ? "image/png" : "application/octet-stream")
        let ext = type.preferredFilenameExtension ?? (mime == "image/jpeg" ? "jpg" : (mime == "image/png" ? "png" : "bin"))
        let name = Self.buildFileName(suggested: suggestedName, ext: ext, index: index)
        return .success((name, mime, rawData))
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
