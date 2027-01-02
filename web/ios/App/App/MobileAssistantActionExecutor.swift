import Foundation
#if canImport(UIKit) && !STANDALONE_SMS_FORWARDER_TESTS
import UIKit
import UserNotifications
#endif

enum ImcodesMapProvider: String, Sendable, Equatable {
    case apple
    case amap
    case baidu
}

enum ImcodesActionExecutionPlan: Sendable, Equatable {
    case openURL(URL)
    case copyClipboard(String)
    case rejected(String)
}

/// Pure URL builder, scheme sanitizer, and foreground push-tap executor for
/// reverse mobile-assistant actions (`mobile_assistant.action`).
enum MobileAssistantActionExecutor {
    static let pushType = "mobile_assistant.action"
    static let maxUrlChars = 2_048
    static let maxPhoneChars = 32
    static let maxDestinationChars = 300
    static let maxEmailChars = 320
    static let maxEmailSubjectChars = 200
    static let maxEmailBodyChars = 4_000
    static let maxSmsBodyChars = 2_000
    static let maxClipboardChars = 4_096
    static let maxShortcutNameChars = 120
    static let maxShortcutInputBytes = 4_096

    // RFC 3986 unreserved characters so CJK, emoji, spaces, '&', '?', '#', '+', '=', '/' are strictly encoded.
    private static let strictQueryValueAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )
    private static let safeEmailAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@._+-"
    )
    private static let safePhoneRegex = try! NSRegularExpression(
        pattern: #"^[0-9+*#() \-]{1,32}$"#
    )
    static let defaultNotificationActionId = "com.apple.UNNotificationDefaultActionIdentifier"
    private static let allowedExternalSchemes: Set<String> = ["https", "http", "imcodes"]
    static let tapCoordinator = MobileAssistantActionTapCoordinator()

    static func encodeQueryValue(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: strictQueryValueAllowed) ?? ""
    }

    private static func containsControlChars(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    private static func containsWhitespaceOrControl(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value <= 0x20 || $0.value == 0x7F }
    }

    /// Strictly allow ONLY `https://`, `http://`, and `imcodes://` URLs with no
    /// whitespace, control chars, or embedded credentials.
    static func sanitizeExternalActionURL(_ raw: String) -> URL? {
        guard !raw.isEmpty,
              raw.utf16.count <= maxUrlChars,
              !containsWhitespaceOrControl(raw) else {
            return nil
        }
        let lower = raw.lowercased()
        guard lower.hasPrefix("https://") || lower.hasPrefix("http://") || lower.hasPrefix("imcodes://") else {
            return nil
        }
        guard let components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              allowedExternalSchemes.contains(scheme),
              components.user == nil,
              components.password == nil else {
            return nil
        }
        if scheme == "https" || scheme == "http" {
            guard let host = components.host, !host.isEmpty else { return nil }
        } else {
            let hasHost = !(components.host ?? "").isEmpty
            let hasPath = !components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).isEmpty
            guard hasHost || hasPath else { return nil }
        }
        return components.url
    }

    /// Strictly validate phone numbers against dial-string injection (`;`, `,`, `?`, `&`, `#`, etc.).
    static func sanitizePhoneNumber(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf16.count <= maxPhoneChars,
              !containsControlChars(trimmed) else {
            return nil
        }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        guard safePhoneRegex.firstMatch(in: trimmed, range: range) != nil,
              trimmed.unicodeScalars.contains(where: { $0.value >= 48 && $0.value <= 57 }) else {
            return nil
        }
        let dialable = String(trimmed.unicodeScalars.filter { scalar in
            (scalar.value >= 48 && scalar.value <= 57)
                || scalar == "+"
                || scalar == "*"
                || scalar == "#"
        })
        return dialable.isEmpty ? nil : dialable
    }

    static func sanitizeEmailAddress(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf16.count <= maxEmailChars,
              !containsWhitespaceOrControl(trimmed),
              trimmed.contains("@") else {
            return nil
        }
        for scalar in trimmed.unicodeScalars {
            if !safeEmailAllowed.contains(scalar) {
                return nil
            }
        }
        return trimmed
    }

    static func buildShortcutRunURL(name rawName: String, input: String?) -> URL? {
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty,
              name.utf16.count <= maxShortcutNameChars,
              !containsControlChars(name) else {
            return nil
        }
        var urlString = "shortcuts://run-shortcut?name=\(encodeQueryValue(name))"
        if let input, !input.isEmpty {
            guard input.utf8.count <= maxShortcutInputBytes else { return nil }
            urlString += "&input=text&text=\(encodeQueryValue(input))"
        }
        return URL(string: urlString)
    }

    static func buildNavigationURL(
        destination rawDestination: String?,
        latitude: Double?,
        longitude: Double?,
        mode: String?,
        provider: ImcodesMapProvider = .apple
    ) -> URL? {
        let destination = rawDestination?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDest = !(destination ?? "").isEmpty
        if let destination, hasDest {
            guard destination.utf16.count <= maxDestinationChars, !containsControlChars(destination) else {
                return nil
            }
        }

        let hasCoords: Bool
        if let lat = latitude, let lng = longitude {
            guard lat.isFinite, lng.isFinite, lat >= -90, lat <= 90, lng >= -180, lng <= 180 else {
                return nil
            }
            hasCoords = true
        } else if latitude != nil || longitude != nil {
            return nil
        } else {
            hasCoords = false
        }

        guard hasDest || hasCoords else { return nil }
        let normalizedMode = mode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        switch provider {
        case .apple:
            let dirflg: String
            switch normalizedMode {
            case "walking": dirflg = "w"
            case "transit": dirflg = "r"
            default: dirflg = "d"
            }
            var parts: [String] = []
            if hasCoords, let lat = latitude, let lng = longitude {
                parts.append("daddr=\(encodeQueryValue("\(lat),\(lng)"))")
                if let destination, hasDest {
                    parts.append("q=\(encodeQueryValue(destination))")
                }
            } else if let destination, hasDest {
                parts.append("daddr=\(encodeQueryValue(destination))")
            }
            parts.append("dirflg=\(dirflg)")
            return URL(string: "maps://?\(parts.joined(separator: "&"))")

        case .amap:
            let tFlag: String
            switch normalizedMode {
            case "walking": tFlag = "2"
            case "transit": tFlag = "1"
            case "bicycling": tFlag = "3"
            default: tFlag = "0"
            }
            var parts = ["sourceApplication=IM.codes"]
            if hasCoords, let lat = latitude, let lng = longitude {
                parts.append("dlat=\(lat)")
                parts.append("dlon=\(lng)")
            }
            if let destination, hasDest {
                parts.append("dname=\(encodeQueryValue(destination))")
            }
            parts.append("dev=0")
            parts.append("t=\(tFlag)")
            return URL(string: "iosamap://path?\(parts.joined(separator: "&"))")

        case .baidu:
            let bMode: String
            switch normalizedMode {
            case "walking": bMode = "walking"
            case "transit": bMode = "transit"
            case "bicycling": bMode = "riding"
            default: bMode = "driving"
            }
            let destValue: String
            if hasCoords, let lat = latitude, let lng = longitude {
                let label = (destination?.isEmpty == false) ? destination! : "\(lat),\(lng)"
                destValue = "latlng:\(lat),\(lng)|name:\(label)"
            } else {
                destValue = destination ?? ""
            }
            return URL(string: "baidumap://map/direction?destination=\(encodeQueryValue(destValue))&mode=\(bMode)&src=ios.im.codes")
        }
    }

    static func extractSmsRecipients(from payload: [String: ImcodesJSONValue]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        if let single = payload["recipient"]?.stringValue, let clean = sanitizePhoneNumber(single) {
            if seen.insert(clean).inserted { out.append(clean) }
        }
        if let list = payload["recipients"]?.stringArrayValue {
            for item in list {
                if let clean = sanitizePhoneNumber(item), seen.insert(clean).inserted {
                    out.append(clean)
                }
            }
        }
        return out
    }

    static func buildSmsURL(recipients: [String], body: String?) -> URL? {
        var cleanRecipients: [String] = []
        var seen = Set<String>()
        for raw in recipients {
            guard let clean = sanitizePhoneNumber(raw) else { return nil }
            if seen.insert(clean).inserted {
                cleanRecipients.append(clean)
            }
        }
        let normalizedBody = body?.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if let normalizedBody, normalizedBody.utf16.count > maxSmsBodyChars {
            return nil
        }
        let hasBody = !(normalizedBody ?? "").isEmpty
        if cleanRecipients.isEmpty && !hasBody {
            return nil
        }

        if cleanRecipients.count == 1 {
            let phone = encodeQueryValue(cleanRecipients[0])
            if let normalizedBody, hasBody {
                return URL(string: "sms:\(phone)&body=\(encodeQueryValue(normalizedBody))")
            }
            return URL(string: "sms:\(phone)")
        }
        if cleanRecipients.count > 1 {
            let joined = cleanRecipients.map { encodeQueryValue($0) }.joined(separator: ",")
            var urlString = "sms:/open?addresses=\(joined)"
            if let normalizedBody, hasBody {
                urlString += "&body=\(encodeQueryValue(normalizedBody))"
            }
            return URL(string: urlString)
        }
        return URL(string: "sms:?&body=\(encodeQueryValue(normalizedBody ?? ""))")
    }

    static func extractEmailRecipients(from payload: [String: ImcodesJSONValue]) -> [String] {
        var out: [String] = []
        var seen = Set<String>()
        let rawList: [String]
        if let arr = payload["to"]?.stringArrayValue {
            rawList = arr
        } else if let single = payload["to"]?.stringValue {
            rawList = [single]
        } else {
            rawList = []
        }
        for item in rawList {
            if let clean = sanitizeEmailAddress(item), seen.insert(clean.lowercased()).inserted {
                out.append(clean)
            }
        }
        return out
    }

    static func buildEmailURL(to rawTo: [String], subject: String?, body: String?) -> URL? {
        var cleanTo: [String] = []
        var seen = Set<String>()
        for entry in rawTo {
            guard let clean = sanitizeEmailAddress(entry) else { return nil }
            if seen.insert(clean.lowercased()).inserted {
                cleanTo.append(clean)
            }
        }
        let cleanSubject = subject?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let cleanSubject, !cleanSubject.isEmpty {
            guard cleanSubject.utf16.count <= maxEmailSubjectChars, !containsControlChars(cleanSubject) else {
                return nil
            }
        }
        let cleanBody = body?.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if let cleanBody, cleanBody.utf16.count > maxEmailBodyChars {
            return nil
        }

        let hasTo = !cleanTo.isEmpty
        let hasSubject = !(cleanSubject ?? "").isEmpty
        let hasBody = !(cleanBody ?? "").isEmpty
        guard hasTo || hasSubject || hasBody else { return nil }

        let recipientPath = cleanTo.joined(separator: ",")
        var queryParts: [String] = []
        if let cleanSubject, hasSubject {
            queryParts.append("subject=\(encodeQueryValue(cleanSubject))")
        }
        if let cleanBody, hasBody {
            queryParts.append("body=\(encodeQueryValue(cleanBody))")
        }
        let query = queryParts.isEmpty ? "" : "?\(queryParts.joined(separator: "&"))"
        return URL(string: "mailto:\(recipientPath)\(query)")
    }

    /// Ordered navigation URL candidates for normalized backend payloads (Apple Maps first,
    /// then Amap and Baidu Maps as fallbacks if the earlier handler cannot open).
    static func buildNavigationURLCandidates(
        for action: ImcodesMobileActionRecord,
        defaultMapProvider: ImcodesMapProvider = .apple
    ) -> [URL] {
        guard action.actionType == "open_navigation" else { return [] }
        let payload = action.payload
        let destination = payload["destination"]?.stringValue
        let lat = payload["latitude"]?.doubleValue
        let lng = payload["longitude"]?.doubleValue
        let mode = payload["mode"]?.stringValue
        let primary: ImcodesMapProvider
        if let rawProvider = payload["mapProvider"]?.stringValue?.lowercased(),
           let parsed = ImcodesMapProvider(rawValue: rawProvider) {
            primary = parsed
        } else {
            primary = defaultMapProvider
        }
        var order: [ImcodesMapProvider] = [primary]
        for fallback in [ImcodesMapProvider.apple, .amap, .baidu] where fallback != primary {
            order.append(fallback)
        }
        var seen = Set<String>()
        var urls: [URL] = []
        for provider in order {
            if let url = buildNavigationURL(
                destination: destination,
                latitude: lat,
                longitude: lng,
                mode: mode,
                provider: provider
            ), seen.insert(url.absoluteString).inserted {
                urls.append(url)
            }
        }
        return urls
    }

    static func buildExecutionPlan(
        for action: ImcodesMobileActionRecord,
        defaultMapProvider: ImcodesMapProvider = .apple
    ) -> ImcodesActionExecutionPlan {
        let payload = action.payload
        switch action.actionType {
        case "run_shortcut":
            guard let name = payload["shortcutName"]?.stringValue else {
                return .rejected("missing_shortcut_name")
            }
            let inputStr = payload["input"]?.textOrJsonString
            guard let url = buildShortcutRunURL(name: name, input: inputStr) else {
                return .rejected("invalid_shortcut_url")
            }
            return .openURL(url)

        case "open_navigation":
            let destination = payload["destination"]?.stringValue
            let lat = payload["latitude"]?.doubleValue
            let lng = payload["longitude"]?.doubleValue
            let mode = payload["mode"]?.stringValue
            let provider: ImcodesMapProvider
            if let rawProvider = payload["mapProvider"]?.stringValue?.lowercased(),
               let parsed = ImcodesMapProvider(rawValue: rawProvider) {
                provider = parsed
            } else {
                provider = defaultMapProvider
            }
            guard let url = buildNavigationURL(
                destination: destination,
                latitude: lat,
                longitude: lng,
                mode: mode,
                provider: provider
            ) else {
                return .rejected("invalid_navigation_target")
            }
            return .openURL(url)

        case "dial_phone":
            guard let rawPhone = payload["phoneNumber"]?.stringValue ?? payload["phone"]?.stringValue,
                  let phone = sanitizePhoneNumber(rawPhone),
                  let url = URL(string: "tel://\(encodeQueryValue(phone))") else {
                return .rejected("invalid_phone_number")
            }
            return .openURL(url)

        case "compose_sms":
            var rawRecipients: [String] = []
            if let single = payload["recipient"]?.stringValue, !single.isEmpty {
                rawRecipients.append(single)
            }
            if let list = payload["recipients"]?.stringArrayValue {
                rawRecipients.append(contentsOf: list)
            }
            let smsBody = payload["body"]?.stringValue
            guard let url = buildSmsURL(recipients: rawRecipients, body: smsBody) else {
                return .rejected("invalid_sms_payload")
            }
            return .openURL(url)

        case "compose_email":
            let rawTo: [String]
            if let list = payload["to"]?.stringArrayValue {
                rawTo = list
            } else if let single = payload["to"]?.stringValue {
                rawTo = [single]
            } else {
                rawTo = []
            }
            let subject = payload["subject"]?.stringValue
            let emailBody = payload["body"]?.stringValue
            guard let url = buildEmailURL(to: rawTo, subject: subject, body: emailBody) else {
                return .rejected("invalid_email_payload")
            }
            return .openURL(url)

        case "open_url":
            guard let rawUrl = payload["url"]?.stringValue,
                  let url = sanitizeExternalActionURL(rawUrl) else {
                return .rejected("blocked_or_invalid_url")
            }
            return .openURL(url)

        case "copy_clipboard":
            guard let text = payload["text"]?.stringValue,
                  !text.isEmpty,
                  text.utf16.count <= maxClipboardChars else {
                return .rejected("invalid_clipboard_text")
            }
            return .copyClipboard(text)

        default:
            return .rejected("unsupported_action_type")
        }
    }

    static func normalizedOrigin(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        if let port = components.port {
            let isDefault = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            return isDefault ? "\(scheme)://\(host)" : "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    /// Extract and origin-validate a `mobile_assistant.action` push payload.
    /// Rejects non-tap action identifiers (e.g. dismiss) when provided.
    static func extractNotificationActionId(
        userInfo: [AnyHashable: Any],
        storedServerUrl: String?,
        actionIdentifier: String? = nil
    ) -> String? {
        if let actionIdentifier, actionIdentifier != defaultNotificationActionId {
            return nil
        }
        guard let rawType = userInfo["type"] as? String,
              rawType.trimmingCharacters(in: .whitespacesAndNewlines) == pushType,
              let rawActionId = userInfo["actionId"] as? String,
              let actionId = ImcodesShortcutClient.normalizeActionId(rawActionId) else {
            return nil
        }
        if let rawOrigin = userInfo["serverOrigin"] as? String {
            let trimmedOrigin = rawOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedOrigin.isEmpty {
                guard let payloadOrigin = normalizedOrigin(trimmedOrigin),
                      let localOrigin = normalizedOrigin(storedServerUrl),
                      payloadOrigin == localOrigin else {
                    return nil
                }
            }
        }
        return actionId
    }

    #if canImport(UIKit) && !STANDALONE_SMS_FORWARDER_TESTS
    /// Thin `AppDelegate` / `SceneDelegate` entry point for notification taps.
    /// Returns `true` when the response belongs to `mobile_assistant.action`.
    static func handleNotificationResponse(
        _ response: UNNotificationResponse,
        completionHandler: @escaping () -> Void
    ) -> Bool {
        let userInfo = response.notification.request.content.userInfo
        guard let rawType = userInfo["type"] as? String,
              rawType.trimmingCharacters(in: .whitespacesAndNewlines) == pushType else {
            return false
        }
        let creds = AppDelegate.currentBackgroundAuthCredentials()
        guard let actionId = extractNotificationActionId(
            userInfo: userInfo,
            storedServerUrl: creds?.serverUrl,
            actionIdentifier: response.actionIdentifier
        ) else {
            completionHandler()
            return true
        }
        // Enqueue synchronously BEFORE crossing any async hop so rapid scene activation
        // can never interleave and drop the tapped action.
        _ = tapCoordinator.enqueue(actionId: actionId)
        Task {
            await drainPendingActionsIfActive()
            completionHandler()
        }
        return true
    }

    /// Drain any queued push-tap actions once the scene is active.
    static func flushPendingActionIfActive() {
        Task {
            await drainPendingActionsIfActive()
        }
    }

    static func drainPendingActionsIfActive() async {
        let loadCreds: ImcodesShortcutClient.CredentialsLoader = {
            guard let c = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
            return ImcodesSmsCredentials(serverUrl: c.serverUrl, apiKey: c.apiKey, userId: c.userId)
        }
        await tapCoordinator.drainIfActive(
            isActive: {
                if Thread.isMainThread {
                    return UIApplication.shared.applicationState == .active
                }
                return DispatchQueue.main.sync {
                    UIApplication.shared.applicationState == .active
                }
            },
            fetchAction: { actionId in
                await ImcodesShortcutClient.fetchAction(actionId: actionId, loadCredentials: loadCreds)
            },
            executeIfActive: { action in
                await executeActionOnMainActorIfActive(action)
            },
            ackAction: { action, ok, errorCode, resultDict in
                _ = await ImcodesShortcutClient.ackAction(
                    actionId: action.id,
                    ok: ok,
                    deviceId: action.deviceId,
                    result: resultDict,
                    error: errorCode,
                    loadCredentials: loadCreds
                )
            }
        )
    }

    private static func openURLCandidatesAtomically(
        _ urls: [URL],
        index: Int,
        actionType: String,
        continuation: CheckedContinuation<MobileAssistantForegroundExecOutcome, Never>
    ) {
        guard UIApplication.shared.applicationState == .active else {
            continuation.resume(returning: .deferred)
            return
        }
        guard index < urls.count else {
            continuation.resume(returning: .executed(ok: false, errorCode: "open_url_failed", result: nil))
            return
        }
        let candidate = urls[index]
        UIApplication.shared.open(candidate, options: [:]) { success in
            if success {
                var result: [String: ImcodesJSONValue] = ["actionType": .string(actionType)]
                if let scheme = candidate.scheme {
                    result["scheme"] = .string(scheme)
                }
                continuation.resume(returning: .executed(ok: true, errorCode: nil, result: result))
            } else {
                DispatchQueue.main.async {
                    openURLCandidatesAtomically(urls, index: index + 1, actionType: actionType, continuation: continuation)
                }
            }
        }
    }

    private static func executeActionOnMainActorIfActive(
        _ action: ImcodesMobileActionRecord
    ) async -> MobileAssistantForegroundExecOutcome {
        let plan = buildExecutionPlan(for: action)
        switch plan {
        case .rejected(let reason):
            return .executed(ok: false, errorCode: reason, result: nil)

        case .copyClipboard(let text):
            return await withCheckedContinuation { continuation in
                DispatchQueue.main.async {
                    guard UIApplication.shared.applicationState == .active else {
                        continuation.resume(returning: .deferred)
                        return
                    }
                    UIPasteboard.general.string = text
                    continuation.resume(returning: .executed(
                        ok: true,
                        errorCode: nil,
                        result: ["copiedBytes": .number(Double(text.utf8.count))]
                    ))
                }
            }

        case .openURL(let primaryUrl):
            let candidates = action.actionType == "open_navigation"
                ? buildNavigationURLCandidates(for: action)
                : [primaryUrl]
            let ordered = candidates.isEmpty ? [primaryUrl] : candidates
            return await withCheckedContinuation { continuation in
                DispatchQueue.main.async {
                    openURLCandidatesAtomically(ordered, index: 0, actionType: action.actionType, continuation: continuation)
                }
            }
        }
    }
    #endif
}

enum MobileAssistantForegroundExecOutcome: Sendable, Equatable {
    case deferred
    case executed(ok: Bool, errorCode: String?, result: [String: ImcodesJSONValue]?)
}

/// Thread-safe FIFO deduplicated coordinator for notification tap execution.
/// Shared between iOS runtime and standalone macOS unit tests.
final class MobileAssistantActionTapCoordinator: @unchecked Sendable {
    private struct TransientEntry {
        let id: String
        let failedAtGen: UInt64
    }

    private enum PopStep {
        case item(id: String, fetchGen: UInt64)
        case retryDue(remaining: [TransientEntry])
        case finished
    }

    private let lock = NSLock()
    private var pendingQueue: [String] = []
    private var pendingSet = Set<String>()
    private var inFlightIds = Set<String>()
    private var completedOrder: [String] = []
    private var completedSet = Set<String>()
    private var draining = false
    private var enqueueWakeup = false
    private var activationGeneration: UInt64 = 0
    private let maxCompleted = 256

    @discardableResult
    func enqueue(actionId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if completedSet.contains(actionId) || inFlightIds.contains(actionId) || pendingSet.contains(actionId) {
            return false
        }
        pendingSet.insert(actionId)
        pendingQueue.append(actionId)
        if draining {
            enqueueWakeup = true
        }
        return true
    }

    var pendingCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return pendingQueue.count
    }

    private func beginDrainOrRecordWakeup() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        activationGeneration &+= 1
        if draining {
            return false
        }
        draining = true
        enqueueWakeup = false
        return true
    }

    private func currentActivationGeneration() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return activationGeneration
    }

    private func requeueFrontLocked(_ ids: [String]) {
        for id in ids.reversed() {
            inFlightIds.remove(id)
            if !completedSet.contains(id) && !pendingSet.contains(id) {
                pendingSet.insert(id)
                pendingQueue.insert(id, at: 0)
            }
        }
    }

    private func finishDrainOnDeferred(
        deferredActionId: String,
        preExecGen: UInt64,
        transientEntries: [TransientEntry]
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let hasDueTransient = transientEntries.contains { $0.failedAtGen < activationGeneration }
        let shouldContinue = (activationGeneration > preExecGen) || enqueueWakeup || hasDueTransient
        var toRequeue = transientEntries.map(\.id)
        toRequeue.append(deferredActionId)
        requeueFrontLocked(toRequeue)
        enqueueWakeup = false
        if shouldContinue {
            return true
        }
        draining = false
        return false
    }

    private func popNextOrFinishDrain(transientEntries: [TransientEntry]) -> PopStep {
        lock.lock()
        defer { lock.unlock() }
        if let next = pendingQueue.first {
            pendingQueue.removeFirst()
            pendingSet.remove(next)
            inFlightIds.insert(next)
            enqueueWakeup = false
            return .item(id: next, fetchGen: activationGeneration)
        }
        let due = transientEntries.filter { $0.failedAtGen < activationGeneration }
        let waiting = transientEntries.filter { $0.failedAtGen >= activationGeneration }
        if !due.isEmpty {
            // Requeue only entries that failed before a newer active wakeup arrived,
            // preserving drain ownership so the caller re-verifies isActive() and retries once.
            requeueFrontLocked(due.map(\.id))
            enqueueWakeup = false
            return .retryDue(remaining: waiting)
        }
        if !waiting.isEmpty {
            requeueFrontLocked(waiting.map(\.id))
        }
        enqueueWakeup = false
        draining = false
        return .finished
    }

    private func finishDrainOnInactive(
        observedGen: UInt64,
        transientEntries: [TransientEntry]
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if activationGeneration > observedGen || enqueueWakeup {
            enqueueWakeup = false
            return true
        }
        if !transientEntries.isEmpty {
            requeueFrontLocked(transientEntries.map(\.id))
        }
        draining = false
        return false
    }

    private func releaseDrainIfStillHeld(transientEntries: [TransientEntry]) {
        lock.lock()
        defer { lock.unlock() }
        if !transientEntries.isEmpty {
            requeueFrontLocked(transientEntries.map(\.id))
        }
        draining = false
        enqueueWakeup = false
    }

    private func markCompleted(_ actionId: String) {
        lock.lock()
        defer { lock.unlock() }
        inFlightIds.remove(actionId)
        if completedSet.insert(actionId).inserted {
            completedOrder.append(actionId)
            while completedOrder.count > maxCompleted {
                let evicted = completedOrder.removeFirst()
                completedSet.remove(evicted)
            }
        }
    }

    func drainIfActive(
        isActive: @Sendable () -> Bool,
        fetchAction: @Sendable (String) async -> ImcodesShortcutActionResult<ImcodesMobileActionRecord>,
        executeIfActive: @Sendable (ImcodesMobileActionRecord) async -> MobileAssistantForegroundExecOutcome,
        ackAction: @Sendable (ImcodesMobileActionRecord, Bool, String?, [String: ImcodesJSONValue]?) async -> Void
    ) async {
        guard isActive() else { return }
        guard beginDrainOrRecordWakeup() else { return }
        var holdsDrain = true
        var transientEntries: [TransientEntry] = []
        defer {
            if holdsDrain {
                releaseDrainIfStillHeld(transientEntries: transientEntries)
            }
        }

        while true {
            let observedGen = currentActivationGeneration()
            guard isActive() else {
                if finishDrainOnInactive(observedGen: observedGen, transientEntries: transientEntries) {
                    continue
                }
                holdsDrain = false
                return
            }

            let step = popNextOrFinishDrain(transientEntries: transientEntries)
            switch step {
            case .finished:
                holdsDrain = false
                return
            case .retryDue(let remaining):
                transientEntries = remaining
                continue
            case .item(let actionId, let fetchGen):
                let fetchResult = await fetchAction(actionId)
                guard fetchResult.ok, let action = fetchResult.value else {
                    if ImcodesShortcutClient.isTransientFetchError(fetchResult.errorCode) {
                        // Keep ID in `inFlightIds` during this pass with its pre-fetch generation
                        // so a new active wakeup grants exactly one retry without tight looping.
                        transientEntries.append(TransientEntry(id: actionId, failedAtGen: fetchGen))
                    } else {
                        markCompleted(actionId)
                    }
                    continue
                }
                guard action.status == "pending" || action.status == "claimed" else {
                    markCompleted(actionId)
                    continue
                }
                let preExecGen = currentActivationGeneration()
                let outcome = await executeIfActive(action)
                switch outcome {
                case .deferred:
                    if finishDrainOnDeferred(
                        deferredActionId: actionId,
                        preExecGen: preExecGen,
                        transientEntries: transientEntries
                    ) {
                        transientEntries.removeAll()
                        continue
                    }
                    holdsDrain = false
                    return
                case .executed(let ok, let errorCode, let resultDict):
                    await ackAction(action, ok, errorCode, resultDict)
                    markCompleted(actionId)
                }
            }
        }
    }
}
