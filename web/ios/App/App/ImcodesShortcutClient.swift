import Foundation

/// Event categories accepted by `POST /api/mobile-assistant/sms/ingest`.
enum ImcodesEventCategory: String, Codable, Sendable, Equatable, CaseIterable {
    case email
    case transaction
    case shortcutEvent = "shortcut_event"
    case appNotification = "app_notification"
    case sms
}

/// Lightweight recursive JSON value for decoding action payloads safely.
enum ImcodesJSONValue: Sendable, Equatable, Codable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: ImcodesJSONValue])
    case array([ImcodesJSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let number = try? container.decode(Double.self) {
            self = .number(number)
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let array = try? container.decode([ImcodesJSONValue].self) {
            self = .array(array)
        } else if let object = try? container.decode([String: ImcodesJSONValue].self) {
            self = .object(object)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value in mobile assistant payload"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        case .bool(let b): try container.encode(b)
        case .object(let o): try container.encode(o)
        case .array(let a): try container.encode(a)
        case .null: try container.encodeNil()
        }
    }

    var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    var doubleValue: Double? {
        if case .number(let n) = self { return n.isFinite ? n : nil }
        return nil
    }

    var stringArrayValue: [String]? {
        if case .array(let arr) = self {
            return arr.compactMap { $0.stringValue }
        }
        return nil
    }

    /// Returns a string directly for `.string`, or compact sorted JSON for objects/arrays.
    var textOrJsonString: String? {
        switch self {
        case .string(let s):
            return s
        case .object, .array:
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            guard let data = try? encoder.encode(self) else { return nil }
            return String(data: data, encoding: .utf8)
        case .number(let n):
            guard n.isFinite else { return nil }
            return n.rounded(.towardZero) == n ? String(Int64(n)) : String(n)
        case .bool(let b):
            return b ? "true" : "false"
        case .null:
            return nil
        }
    }
}

struct ImcodesShortcutServerTarget: Decodable, Sendable, Equatable {
    let serverId: String
    let serverName: String
    let online: Bool
}

struct ImcodesShortcutSessionTarget: Codable, Sendable, Equatable {
    let serverId: String
    let serverName: String
    let sessionName: String
    let label: String
    let projectName: String
    let role: String
    let orgUnitName: String?
    let online: Bool
    let state: String
    let isDefault: Bool

    var compositeId: String {
        "\(serverId)|\(sessionName)"
    }

    var displayTitle: String {
        if let dept = orgUnitName?.trimmingCharacters(in: .whitespacesAndNewlines), !dept.isEmpty {
            return "\(label) (\(dept))"
        }
        return label
    }
}

struct ImcodesShortcutRemoteDesktopTarget: Codable, Sendable, Equatable {
    let nodeId: String
    let displayName: String
    let online: Bool
    let role: String
}

struct ImcodesShortcutTargetsResponse: Decodable, Sendable, Equatable {
    let ok: Bool
    let servers: [ImcodesShortcutServerTarget]?
    let sessions: [ImcodesShortcutSessionTarget]?
    let remoteDesktops: [ImcodesShortcutRemoteDesktopTarget]?
    let error: String?
}

struct ImcodesShortcutSendResponse: Decodable, Sendable, Equatable {
    let ok: Bool
    let dispatched: Bool?
    let commandId: String?
    let targetServerId: String?
    let targetSessionName: String?
    let attachmentsAccepted: Int?
    let error: String?
}

struct ImcodesShortcutBriefReport: Decodable, Sendable, Equatable {
    let id: String
    let title: String
    let summary: String
    let category: String
    let outcome: String
    let reportedAt: Int64
}

struct ImcodesShortcutBriefResponse: Decodable, Sendable, Equatable {
    let ok: Bool
    let summary: String?
    let activeTasksCount: Int?
    let pendingApprovalsCount: Int?
    let unreadReportsCount: Int?
    let recentReports: [ImcodesShortcutBriefReport]?
    let error: String?
}

struct ImcodesMobileActionRecord: Codable, Sendable, Equatable {
    let id: String
    let deviceId: String?
    let delivery: String
    let status: String
    let actionType: String
    let title: String
    let body: String
    let payload: [String: ImcodesJSONValue]
    let tag: String?
    let originServerId: String?
    let originSessionName: String?
    let createdAt: Int64
    let expiresAt: Int64
    let claimedAt: Int64?
    let completedAt: Int64?
}

struct ImcodesMobileActionListResponse: Decodable, Sendable, Equatable {
    let ok: Bool
    let actions: [ImcodesMobileActionRecord]?
    let error: String?
}

struct ImcodesMobileActionSingleResponse: Decodable, Sendable, Equatable {
    let ok: Bool
    let action: ImcodesMobileActionRecord?
    let error: String?
}

struct ImcodesShortcutActionResult<Value: Sendable>: Error, Sendable {
    let ok: Bool
    let value: Value?
    let dialog: String
    let errorCode: String?
}

struct ImcodesEventIngestMessage: Encodable, Equatable, Sendable {
    let sender: String
    let body: String
    let receivedAtMs: Int64
    let deviceName: String?
    let category: String
    let title: String?
    let metadata: [String: String]?
}

struct ImcodesEventIngestRequest: Encodable, Equatable, Sendable {
    let deviceId: String?
    let source: String
    let messages: [ImcodesEventIngestMessage]
}

struct ImcodesShortcutSendPayload: Encodable, Equatable, Sendable {
    let text: String
    let title: String?
    let serverId: String?
    let sessionName: String?
}

struct ImcodesClaimActionPayload: Encodable, Equatable, Sendable {
    let limit: Int
    let tag: String?
    let deviceId: String?
}

struct ImcodesAckActionPayload: Encodable, Equatable, Sendable {
    let ok: Bool
    let deviceId: String?
    let result: [String: ImcodesJSONValue]?
    let error: String?
}

struct ImcodesExtractedActionFields: Sendable, Equatable {
    let hasAction: Bool
    let actionId: String
    let actionType: String
    let deviceId: String
    let title: String
    let text: String
    let url: String
    let shortcutName: String
    let destination: String
    let phoneNumber: String
    let recipient: String
    let body: String

    static let empty = ImcodesExtractedActionFields(
        hasAction: false,
        actionId: "",
        actionType: "",
        deviceId: "",
        title: "",
        text: "",
        url: "",
        shortcutName: "",
        destination: "",
        phoneNumber: "",
        recipient: "",
        body: ""
    )
}

/// Pure Foundation client for the Phase 1 bidirectional mobile-assistant API.
/// Reuses `ImcodesSmsForwarder` clamping, header sanitization, URL validation,
/// multipart framing, token redaction, and transport primitives.
enum ImcodesShortcutClient {
    static let targetsPath = "/api/mobile-assistant/shortcuts/targets"
    static let sendPath = "/api/mobile-assistant/shortcuts/send"
    static let briefPath = "/api/mobile-assistant/shortcuts/brief"
    static let claimActionPath = "/api/mobile-assistant/actions/claim"
    static let actionByIdPrefix = "/api/mobile-assistant/actions/"
    static let maxPromptChars = 8_000
    static let maxTitleChars = 200
    static let maxTagChars = 64
    static let maxMetadataBytes = 2_048
    static let targetsCacheTTLSeconds: TimeInterval = 60
    static let targetsCacheDefaultsKey = "imcodes_shortcuts_targets_cache_v1"

    private static let safeActionIdRegex = try! NSRegularExpression(
        pattern: #"^[A-Za-z0-9._:-]{1,128}$"#
    )
    private static let cacheLock = NSLock()
    private static var memoryTargetsCache: (
        userId: String,
        serverUrl: String,
        fetchedAt: Date,
        sessions: [ImcodesShortcutSessionTarget],
        remoteDesktops: [ImcodesShortcutRemoteDesktopTarget]
    )?

    typealias CredentialsLoader = ImcodesSmsForwarder.CredentialsLoader
    typealias Transport = ImcodesSmsForwarder.Transport

    private struct PersistedTargetsCache: Codable {
        let userId: String
        let serverUrl: String
        let fetchedAtMs: Int64
        let sessions: [ImcodesShortcutSessionTarget]
        let remoteDesktops: [ImcodesShortcutRemoteDesktopTarget]
    }

    static func isValidActionId(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf16.count <= 128 else { return false }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        return safeActionIdRegex.firstMatch(in: trimmed, range: range) != nil
    }

    static func normalizeActionId(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return isValidActionId(trimmed) ? trimmed : nil
    }

    static func resolveURL(
        serverUrl raw: String,
        path: String,
        queryItems: [URLQueryItem]? = nil
    ) -> URL? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty,
              var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host,
              !host.isEmpty,
              components.user == nil,
              components.password == nil else {
            return nil
        }
        let basePath = components.path.hasSuffix("/") ? String(components.path.dropLast()) : components.path
        let normalizedPath = path.hasPrefix("/") ? path : "/\(path)"
        components.path = basePath + normalizedPath
        components.queryItems = (queryItems?.isEmpty == false) ? queryItems : nil
        components.fragment = nil
        return components.url
    }

    static func buildAuthorizedRequest(
        url: URL,
        method: String,
        apiKey: String,
        jsonBody: Data? = nil,
        timeout: TimeInterval = ImcodesSmsForwarder.requestTimeoutSeconds
    ) -> URLRequest {
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        if let jsonBody {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = jsonBody
        }
        return request
    }

    static func localized(_ key: String, fallback: String) -> String {
        ImcodesSmsForwarder.localized(key, fallback: fallback)
    }

    enum ClaimTagValidation: Equatable {
        case valid(String?)
        case invalid
    }

    static func validateClaimTag(_ raw: String?) -> ClaimTagValidation {
        guard let raw else { return .valid(nil) }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .valid(nil) }
        if trimmed.utf16.count > maxTagChars
            || trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) {
            return .invalid
        }
        return .valid(trimmed)
    }

    static func formatTargetSubtitle(
        orgUnitName: String?,
        projectName: String?,
        online: Bool,
        offlineLabel: String
    ) -> String? {
        let dept = orgUnitName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let project = projectName?.trimmingCharacters(in: .whitespacesAndNewlines)
        var parts: [String] = []
        if let dept, !dept.isEmpty { parts.append(dept) }
        if let project, !project.isEmpty { parts.append(project) }
        if !online { parts.append(offlineLabel) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    static func sanitizeTag(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let cleaned = raw
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .replacingOccurrences(of: "\0", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        return ImcodesSmsForwarder.clampUtf16(cleaned, maxUnits: maxTagChars)
    }

    static func sanitizeTitle(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let cleaned = raw
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        return ImcodesSmsForwarder.clampUtf16(cleaned, maxUnits: maxTitleChars)
    }

    static func buildVoiceDeepLink(serverId: String?, sessionName: String?) -> URL? {
        var components = URLComponents()
        components.scheme = "imcodes"
        components.host = "voice"
        var items: [URLQueryItem] = []
        if let s = serverId?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
            items.append(URLQueryItem(name: "serverId", value: s))
        }
        if let n = sessionName?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty {
            items.append(URLQueryItem(name: "sessionName", value: n))
        }
        if !items.isEmpty {
            components.queryItems = items
        }
        return components.url
    }

    static func buildSessionDeepLink(serverId: String, sessionName: String) -> URL? {
        let trimmedServer = serverId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSession = sessionName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedServer.isEmpty, !trimmedSession.isEmpty else { return nil }
        var components = URLComponents()
        components.scheme = "imcodes"
        components.host = "session"
        components.path = "/\(trimmedSession)"
        components.queryItems = [URLQueryItem(name: "serverId", value: trimmedServer)]
        return components.url
    }

    static func buildRemoteDesktopDeepLink(nodeId: String) -> URL? {
        let trimmedNode = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedNode.isEmpty else { return nil }
        var components = URLComponents()
        components.scheme = "imcodes"
        components.host = "remote-desktop"
        components.path = "/\(trimmedNode)"
        return components.url
    }

    static func clearTargetsCache(defaults: UserDefaults = .standard) {
        cacheLock.lock()
        memoryTargetsCache = nil
        cacheLock.unlock()
        defaults.removeObject(forKey: targetsCacheDefaultsKey)
    }

    private static func loadCachedTargets(
        userId: String,
        serverUrl: String,
        now: Date,
        defaults: UserDefaults
    ) -> (sessions: [ImcodesShortcutSessionTarget], remoteDesktops: [ImcodesShortcutRemoteDesktopTarget])? {
        cacheLock.lock()
        if let mem = memoryTargetsCache,
           mem.userId == userId,
           mem.serverUrl == serverUrl,
           now.timeIntervalSince(mem.fetchedAt) <= targetsCacheTTLSeconds {
            let hit = (mem.sessions, mem.remoteDesktops)
            cacheLock.unlock()
            return hit
        }
        cacheLock.unlock()

        guard let data = defaults.data(forKey: targetsCacheDefaultsKey),
              let persisted = try? JSONDecoder().decode(PersistedTargetsCache.self, from: data),
              persisted.userId == userId,
              persisted.serverUrl == serverUrl else {
            return nil
        }
        let age = now.timeIntervalSince1970 - (Double(persisted.fetchedAtMs) / 1000.0)
        guard age >= 0, age <= targetsCacheTTLSeconds else {
            return nil
        }
        cacheLock.lock()
        memoryTargetsCache = (
            userId: userId,
            serverUrl: serverUrl,
            fetchedAt: Date(timeIntervalSince1970: Double(persisted.fetchedAtMs) / 1000.0),
            sessions: persisted.sessions,
            remoteDesktops: persisted.remoteDesktops
        )
        cacheLock.unlock()
        return (persisted.sessions, persisted.remoteDesktops)
    }

    private static func storeCachedTargets(
        userId: String,
        serverUrl: String,
        now: Date,
        sessions: [ImcodesShortcutSessionTarget],
        remoteDesktops: [ImcodesShortcutRemoteDesktopTarget],
        defaults: UserDefaults
    ) {
        cacheLock.lock()
        memoryTargetsCache = (
            userId: userId,
            serverUrl: serverUrl,
            fetchedAt: now,
            sessions: sessions,
            remoteDesktops: remoteDesktops
        )
        cacheLock.unlock()

        let persisted = PersistedTargetsCache(
            userId: userId,
            serverUrl: serverUrl,
            fetchedAtMs: Int64((now.timeIntervalSince1970 * 1000.0).rounded()),
            sessions: sessions,
            remoteDesktops: remoteDesktops
        )
        if let encoded = try? JSONEncoder().encode(persisted) {
            defaults.set(encoded, forKey: targetsCacheDefaultsKey)
        }
    }

    static func fetchTargets(
        forceRefresh: Bool = false,
        loadCredentials: CredentialsLoader,
        transport: Transport = ImcodesSmsForwarder.defaultTransport,
        defaults: UserDefaults = .standard,
        now: @Sendable () -> Date = { Date() }
    ) async -> ImcodesShortcutActionResult<(sessions: [ImcodesShortcutSessionTarget], remoteDesktops: [ImcodesShortcutRemoteDesktopTarget])> {
        guard let credentials = loadCredentials() else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            )
        }
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            )
        }

        let currentDate = now()
        if !forceRefresh,
           let cached = loadCachedTargets(
            userId: credentials.userId,
            serverUrl: credentials.serverUrl,
            now: currentDate,
            defaults: defaults
           ) {
            return ImcodesShortcutActionResult(ok: true, value: cached, dialog: "", errorCode: nil)
        }

        guard let url = resolveURL(serverUrl: credentials.serverUrl, path: targetsPath) else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."),
                errorCode: "invalid_server"
            )
        }

        let request = buildAuthorizedRequest(url: url, method: "GET", apiKey: apiKey)
        do {
            let (data, status) = try await transport(request)
            if status == 401 || status == 403 {
                return ImcodesShortcutActionResult(
                    ok: false,
                    value: nil,
                    dialog: localized("sms.intent.unauthorized", fallback: "IM.codes session expired. Please open the app and sign in again."),
                    errorCode: "unauthorized"
                )
            }
            guard (200...299).contains(status),
                  let decoded = try? JSONDecoder().decode(ImcodesShortcutTargetsResponse.self, from: data),
                  decoded.ok else {
                return ImcodesShortcutActionResult(
                    ok: false,
                    value: nil,
                    dialog: localized("shortcut.intent.targets_failed", fallback: "Failed to load IM.codes sessions and remote desktops."),
                    errorCode: "targets_failed"
                )
            }
            let sessions = decoded.sessions ?? []
            let remoteDesktops = decoded.remoteDesktops ?? []
            storeCachedTargets(
                userId: credentials.userId,
                serverUrl: credentials.serverUrl,
                now: currentDate,
                sessions: sessions,
                remoteDesktops: remoteDesktops,
                defaults: defaults
            )
            return ImcodesShortcutActionResult(
                ok: true,
                value: (sessions: sessions, remoteDesktops: remoteDesktops),
                dialog: "",
                errorCode: nil
            )
        } catch {
            let detail = ImcodesSmsForwarder.sanitizeErrorText(error.localizedDescription, secretApiKey: apiKey)
            let base = localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: detail.isEmpty ? "\(base)." : "\(base): \(detail)",
                errorCode: "network_error"
            )
        }
    }

    static func buildSendRequest(
        credentials: ImcodesSmsCredentials,
        text: String?,
        title: String? = nil,
        serverId: String? = nil,
        sessionName: String? = nil,
        attachments: [ImcodesSmsAttachmentPayload] = [],
        boundary: String? = nil
    ) -> Result<URLRequest, ImcodesShortcutActionResult<ImcodesShortcutSendResponse>> {
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            ))
        }
        if let attachmentErr = ImcodesSmsForwarder.validateAttachments(attachments) {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: attachmentErr.dialog,
                errorCode: attachmentErr.outcome.rawValue
            ))
        }

        let normalizedText = (text ?? "")
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if normalizedText.isEmpty && attachments.isEmpty {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("shortcut.intent.empty_message", fallback: "Message and attachments cannot both be empty."),
                errorCode: "empty_message"
            ))
        }

        let cleanServer = serverId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanSession = sessionName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasServer = !(cleanServer ?? "").isEmpty
        let hasSession = !(cleanSession ?? "").isEmpty
        if hasServer != hasSession {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("shortcut.intent.invalid_target", fallback: "Target session information is incomplete."),
                errorCode: "invalid_target"
            ))
        }

        guard let url = resolveURL(serverUrl: credentials.serverUrl, path: sendPath) else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."),
                errorCode: "invalid_server"
            ))
        }

        let payload = ImcodesShortcutSendPayload(
            text: ImcodesSmsForwarder.clampUtf16(normalizedText, maxUnits: maxPromptChars),
            title: sanitizeTitle(title),
            serverId: hasServer ? cleanServer : nil,
            sessionName: hasSession ? cleanSession : nil
        )
        guard let encoded = try? JSONEncoder().encode(payload) else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("shortcut.intent.encode_failed", fallback: "Failed to encode shortcut payload."),
                errorCode: "encode_failed"
            ))
        }

        if attachments.isEmpty {
            return .success(buildAuthorizedRequest(url: url, method: "POST", apiKey: apiKey, jsonBody: encoded))
        }

        let resolvedBoundary = boundary ?? "Boundary-\(UUID().uuidString)"
        let multipartBody = ImcodesSmsForwarder.buildMultipartBody(
            boundary: resolvedBoundary,
            payloadJSON: encoded,
            attachments: attachments
        )
        if multipartBody.count > ImcodesSmsForwarder.maxTotalAttachmentBytes {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized(
                    "sms.intent.attachment_too_large",
                    fallback: "Attachments exceed size limits (max 15 MB per file, 25 MB total)."
                ),
                errorCode: "attachment_too_large"
            ))
        }

        var request = URLRequest(url: url, timeoutInterval: ImcodesSmsForwarder.multipartRequestTimeoutSeconds)
        request.httpMethod = "POST"
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.setValue("multipart/form-data; boundary=\(resolvedBoundary)", forHTTPHeaderField: "Content-Type")
        request.httpBody = multipartBody
        return .success(request)
    }

    static func sendMessage(
        text: String?,
        title: String? = nil,
        serverId: String? = nil,
        sessionName: String? = nil,
        attachments: [ImcodesSmsAttachmentPayload] = [],
        loadCredentials: CredentialsLoader,
        transport: Transport = ImcodesSmsForwarder.defaultTransport
    ) async -> ImcodesShortcutActionResult<ImcodesShortcutSendResponse> {
        guard let credentials = loadCredentials() else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            )
        }
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestResult = buildSendRequest(
            credentials: credentials,
            text: text,
            title: title,
            serverId: serverId,
            sessionName: sessionName,
            attachments: attachments
        )
        let request: URLRequest
        switch requestResult {
        case .success(let built): request = built
        case .failure(let err): return err
        }

        do {
            let (data, status) = try await transport(request)
            if status == 401 || status == 403 {
                return ImcodesShortcutActionResult(
                    ok: false,
                    value: nil,
                    dialog: localized("sms.intent.unauthorized", fallback: "IM.codes session expired. Please open the app and sign in again."),
                    errorCode: "unauthorized"
                )
            }
            let decoded = try? JSONDecoder().decode(ImcodesShortcutSendResponse.self, from: data)
            guard (200...299).contains(status), let decoded, decoded.ok else {
                let detail = ImcodesSmsForwarder.sanitizeErrorText(decoded?.error, secretApiKey: apiKey)
                let base = localized("shortcut.intent.send_failed", fallback: "Failed to send to IM.codes")
                let dialog = detail.isEmpty ? "\(base) (HTTP \(status))." : "\(base) (HTTP \(status)): \(detail)"
                return ImcodesShortcutActionResult(ok: false, value: nil, dialog: dialog, errorCode: "send_failed")
            }
            let count = decoded.attachmentsAccepted ?? 0
            if decoded.dispatched != true {
                let dialog: String
                if count == 1 {
                    dialog = localized("shortcut.intent.dispatch_unconfirmed_one_attachment", fallback: "Delivery not confirmed (1 attachment uploaded). Avoid resending blindly.")
                } else if count > 1 {
                    dialog = String(format: localized("shortcut.intent.dispatch_unconfirmed_with_attachments", fallback: "Delivery not confirmed (%d attachments uploaded). Avoid resending blindly."), count)
                } else {
                    dialog = localized("shortcut.intent.dispatch_unconfirmed", fallback: "Delivery not confirmed. Target session may be offline or timed out.")
                }
                return ImcodesShortcutActionResult(ok: false, value: decoded, dialog: dialog, errorCode: "dispatch_unconfirmed")
            }
            let dialog: String
            if count == 1 {
                dialog = localized("shortcut.intent.sent_with_one_attachment", fallback: "Sent to IM.codes (1 attachment).")
            } else if count > 1 {
                dialog = String(format: localized("shortcut.intent.sent_with_attachments", fallback: "Sent to IM.codes (%d attachments)."), count)
            } else {
                dialog = localized("shortcut.intent.sent", fallback: "Sent to IM.codes.")
            }
            return ImcodesShortcutActionResult(ok: true, value: decoded, dialog: dialog, errorCode: nil)
        } catch {
            let detail = ImcodesSmsForwarder.sanitizeErrorText(error.localizedDescription, secretApiKey: apiKey)
            let base = localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: detail.isEmpty ? "\(base)." : "\(base): \(detail)",
                errorCode: "network_error"
            )
        }
    }

    static func buildEventIngestRequest(
        credentials: ImcodesSmsCredentials,
        category: ImcodesEventCategory,
        sender: String?,
        title: String?,
        body: String?,
        tag: String? = nil,
        metadata: [String: String] = [:],
        attachments: [ImcodesSmsAttachmentPayload] = [],
        deviceName: String? = nil,
        fallbackDeviceName: String = "iPhone",
        registeredDeviceId: String? = nil,
        receivedAtMs: Int64,
        boundary: String? = nil
    ) -> ImcodesSmsBuildRequestResult {
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .notSignedIn,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }
        if let attachmentError = ImcodesSmsForwarder.validateAttachments(attachments) {
            return .failure(attachmentError)
        }
        let cleanTitle = sanitizeTitle(title)
        let normalizedBody = ImcodesSmsForwarder.normalizeBody(body) ?? cleanTitle
        if normalizedBody == nil && attachments.isEmpty {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .emptyBody,
                dialog: localized("shortcut.intent.event_empty", fallback: "Event title, body, and attachments cannot all be empty."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }
        guard let url = ImcodesSmsForwarder.resolveIngestURL(serverUrl: credentials.serverUrl) else {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .invalidServerUrl,
                dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }

        var mergedMeta = metadata
        if let cleanTag = sanitizeTag(tag) {
            mergedMeta["tag"] = cleanTag
        }
        // Keep metadata bounded below the server's 2 KiB limit.
        let finalMeta: [String: String]?
        if !mergedMeta.isEmpty,
           let metaData = try? JSONEncoder().encode(mergedMeta),
           metaData.count <= maxMetadataBytes {
            finalMeta = mergedMeta
        } else {
            finalMeta = nil
        }

        let cleanDeviceId = registeredDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = ImcodesEventIngestRequest(
            deviceId: (cleanDeviceId?.isEmpty == false) ? cleanDeviceId : nil,
            source: ImcodesSmsForwarder.sourceName,
            messages: [
                ImcodesEventIngestMessage(
                    sender: ImcodesSmsForwarder.normalizeSender(sender),
                    body: normalizedBody ?? "",
                    receivedAtMs: receivedAtMs,
                    deviceName: ImcodesSmsForwarder.normalizeDeviceName(deviceName, fallback: fallbackDeviceName),
                    category: category.rawValue,
                    title: cleanTitle,
                    metadata: finalMeta
                ),
            ]
        )

        guard let encoded = try? JSONEncoder().encode(payload) else {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .failed,
                dialog: localized("sms.intent.encode_failed", fallback: "Failed to encode SMS payload."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }

        if attachments.isEmpty {
            return .success(buildAuthorizedRequest(url: url, method: "POST", apiKey: apiKey, jsonBody: encoded))
        }

        let resolvedBoundary = boundary ?? "Boundary-\(UUID().uuidString)"
        let multipartBody = ImcodesSmsForwarder.buildMultipartBody(
            boundary: resolvedBoundary,
            payloadJSON: encoded,
            attachments: attachments
        )
        if multipartBody.count > ImcodesSmsForwarder.maxTotalAttachmentBytes {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .attachmentTooLarge,
                dialog: localized(
                    "sms.intent.attachment_too_large",
                    fallback: "Attachments exceed size limits (max 15 MB per file, 25 MB total)."
                ),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }

        var request = URLRequest(url: url, timeoutInterval: ImcodesSmsForwarder.multipartRequestTimeoutSeconds)
        request.httpMethod = "POST"
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.setValue("multipart/form-data; boundary=\(resolvedBoundary)", forHTTPHeaderField: "Content-Type")
        request.httpBody = multipartBody
        return .success(request)
    }

    static func forwardEvent(
        category: ImcodesEventCategory,
        sender: String?,
        title: String?,
        body: String?,
        tag: String? = nil,
        metadata: [String: String] = [:],
        attachments: [ImcodesSmsAttachmentPayload] = [],
        deviceName: String? = nil,
        fallbackDeviceName: String = "iPhone",
        registeredDeviceId: String? = nil,
        loadCredentials: CredentialsLoader,
        transport: Transport = ImcodesSmsForwarder.defaultTransport,
        nowMs: @Sendable () -> Int64 = { Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) }
    ) async -> ImcodesSmsForwardResult {
        guard let credentials = loadCredentials() else {
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .notSignedIn,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }
        let builtResult = buildEventIngestRequest(
            credentials: credentials,
            category: category,
            sender: sender,
            title: title,
            body: body,
            tag: tag,
            metadata: metadata,
            attachments: attachments,
            deviceName: deviceName,
            fallbackDeviceName: fallbackDeviceName,
            registeredDeviceId: registeredDeviceId,
            receivedAtMs: nowMs()
        )
        let request: URLRequest
        switch builtResult {
        case .success(let built): request = built
        case .failure(let err): return err
        }

        do {
            let (data, status) = try await transport(request)
            return ImcodesSmsForwarder.interpretResponse(
                statusCode: status,
                data: data,
                secretApiKey: credentials.apiKey
            )
        } catch {
            let safeDetail = ImcodesSmsForwarder.sanitizeErrorText(error.localizedDescription, secretApiKey: credentials.apiKey)
            let base = localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .failed,
                dialog: safeDetail.isEmpty ? "\(base)." : "\(base): \(safeDetail)",
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }
    }

    static func fetchBrief(
        lang: String? = nil,
        loadCredentials: CredentialsLoader,
        transport: Transport = ImcodesSmsForwarder.defaultTransport
    ) async -> ImcodesShortcutActionResult<ImcodesShortcutBriefResponse> {
        guard let credentials = loadCredentials() else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            )
        }
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            )
        }
        var queryItems: [URLQueryItem] = []
        if let lang = lang?.trimmingCharacters(in: .whitespacesAndNewlines), !lang.isEmpty {
            queryItems.append(URLQueryItem(name: "lang", value: lang))
        }
        guard let url = resolveURL(serverUrl: credentials.serverUrl, path: briefPath, queryItems: queryItems) else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."),
                errorCode: "invalid_server"
            )
        }
        let request = buildAuthorizedRequest(url: url, method: "GET", apiKey: apiKey)
        do {
            let (data, status) = try await transport(request)
            if status == 401 || status == 403 {
                return ImcodesShortcutActionResult(
                    ok: false,
                    value: nil,
                    dialog: localized("sms.intent.unauthorized", fallback: "IM.codes session expired. Please open the app and sign in again."),
                    errorCode: "unauthorized"
                )
            }
            guard (200...299).contains(status),
                  let decoded = try? JSONDecoder().decode(ImcodesShortcutBriefResponse.self, from: data),
                  decoded.ok else {
                return ImcodesShortcutActionResult(
                    ok: false,
                    value: nil,
                    dialog: localized("shortcut.intent.brief_failed", fallback: "Failed to load today's IM.codes briefing."),
                    errorCode: "brief_failed"
                )
            }
            let summary = (decoded.summary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let dialog = summary.isEmpty
                ? localized("shortcut.intent.brief_empty", fallback: "No updates right now.")
                : summary
            return ImcodesShortcutActionResult(ok: true, value: decoded, dialog: dialog, errorCode: nil)
        } catch {
            let detail = ImcodesSmsForwarder.sanitizeErrorText(error.localizedDescription, secretApiKey: apiKey)
            let base = localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: detail.isEmpty ? "\(base)." : "\(base): \(detail)",
                errorCode: "network_error"
            )
        }
    }

    static func buildClaimActionRequest(
        credentials: ImcodesSmsCredentials,
        tag: String? = nil,
        deviceId: String? = nil
    ) -> Result<URLRequest, ImcodesShortcutActionResult<ImcodesMobileActionRecord?>> {
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            ))
        }
        guard let url = resolveURL(serverUrl: credentials.serverUrl, path: claimActionPath) else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."),
                errorCode: "invalid_server"
            ))
        }
        let validatedTag: String?
        switch validateClaimTag(tag) {
        case .valid(let clean): validatedTag = clean
        case .invalid:
            return .failure(ImcodesShortcutActionResult(
                ok: false, value: nil,
                dialog: localized("shortcut.intent.invalid_tag", fallback: "Invalid tag filter (max 64 characters, no control characters)."),
                errorCode: "invalid_tag"
            ))
        }
        let cleanDevice = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        // Always claim at most 1 action per Shortcuts execution so unconsumed rows are never stranded.
        let payload = ImcodesClaimActionPayload(
            limit: 1, tag: validatedTag,
            deviceId: (cleanDevice?.isEmpty == false) ? cleanDevice : nil
        )
        guard let encoded = try? JSONEncoder().encode(payload) else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("shortcut.intent.encode_failed", fallback: "Failed to encode shortcut payload."),
                errorCode: "encode_failed"
            ))
        }
        return .success(buildAuthorizedRequest(url: url, method: "POST", apiKey: apiKey, jsonBody: encoded))
    }

    static func claimPendingAction(
        tag: String? = nil,
        deviceId: String? = nil,
        autoAck: Bool = true,
        loadCredentials: CredentialsLoader,
        transport: Transport = ImcodesSmsForwarder.defaultTransport
    ) async -> ImcodesShortcutActionResult<ImcodesMobileActionRecord?> {
        guard let credentials = loadCredentials() else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            )
        }
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestResult = buildClaimActionRequest(credentials: credentials, tag: tag, deviceId: deviceId)
        let request: URLRequest
        switch requestResult {
        case .success(let built): request = built
        case .failure(let err): return err
        }

        do {
            let (data, status) = try await transport(request)
            if status == 401 || status == 403 {
                return ImcodesShortcutActionResult(
                    ok: false,
                    value: nil,
                    dialog: localized("sms.intent.unauthorized", fallback: "IM.codes session expired. Please open the app and sign in again."),
                    errorCode: "unauthorized"
                )
            }
            guard (200...299).contains(status),
                  let decoded = try? JSONDecoder().decode(ImcodesMobileActionListResponse.self, from: data),
                  decoded.ok else {
                let detail = ImcodesSmsForwarder.sanitizeErrorText(
                    (try? JSONDecoder().decode(ImcodesMobileActionListResponse.self, from: data))?.error,
                    secretApiKey: apiKey
                )
                let base = localized("shortcut.intent.claim_failed", fallback: "Failed to check pending mobile actions")
                return ImcodesShortcutActionResult(
                    ok: false,
                    value: nil,
                    dialog: detail.isEmpty ? "\(base) (HTTP \(status))." : "\(base) (HTTP \(status)): \(detail)",
                    errorCode: "claim_failed"
                )
            }
            guard let action = decoded.actions?.first else {
                return ImcodesShortcutActionResult(
                    ok: true,
                    value: .some(nil),
                    dialog: localized("shortcut.intent.no_pending_action", fallback: "No pending action."),
                    errorCode: nil
                )
            }

            if autoAck {
                // Match the bound action's deviceId on ack when the server returned one.
                let ackRes = await ackAction(
                    actionId: action.id, ok: true, deviceId: action.deviceId ?? deviceId,
                    result: ["source": .string("ios_shortcut_auto_ack")], error: nil,
                    loadCredentials: { credentials }, transport: transport
                )
                if !ackRes.ok {
                    if ackRes.errorCode == "network_error" {
                        return ImcodesShortcutActionResult(
                            ok: false, value: nil,
                            dialog: localized("shortcut.intent.ack_unconfirmed", fallback: "Action was claimed, but acknowledgement could not be confirmed. Check status before retrying."),
                            errorCode: "ack_unconfirmed"
                        )
                    }
                    return ImcodesShortcutActionResult(ok: false, value: nil, dialog: ackRes.dialog, errorCode: ackRes.errorCode)
                }
            }
            return ImcodesShortcutActionResult(ok: true, value: .some(action), dialog: action.title, errorCode: nil)
        } catch {
            let detail = ImcodesSmsForwarder.sanitizeErrorText(error.localizedDescription, secretApiKey: apiKey)
            let base = localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: detail.isEmpty ? "\(base)." : "\(base): \(detail)",
                errorCode: "network_error"
            )
        }
    }

    static func fetchAction(
        actionId rawId: String,
        loadCredentials: CredentialsLoader,
        transport: Transport = ImcodesSmsForwarder.defaultTransport
    ) async -> ImcodesShortcutActionResult<ImcodesMobileActionRecord> {
        guard let actionId = normalizeActionId(rawId) else {
            return ImcodesShortcutActionResult(ok: false, value: nil, dialog: localized("shortcut.intent.invalid_action_id", fallback: "Invalid action ID."), errorCode: "invalid_action_id")
        }
        guard let credentials = loadCredentials() else {
            return ImcodesShortcutActionResult(ok: false, value: nil, dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."), errorCode: "not_signed_in")
        }
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            return ImcodesShortcutActionResult(ok: false, value: nil, dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."), errorCode: "not_signed_in")
        }
        let encodedId = actionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? actionId
        guard let url = resolveURL(serverUrl: credentials.serverUrl, path: "\(actionByIdPrefix)\(encodedId)") else {
            return ImcodesShortcutActionResult(ok: false, value: nil, dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."), errorCode: "invalid_server")
        }
        let request = buildAuthorizedRequest(url: url, method: "GET", apiKey: apiKey)
        do {
            let (data, status) = try await transport(request)
            guard (200...299).contains(status),
                  let decoded = try? JSONDecoder().decode(ImcodesMobileActionSingleResponse.self, from: data),
                  decoded.ok,
                  let action = decoded.action else {
                if status == 408 || status == 429 || (500...599).contains(status) {
                    return ImcodesShortcutActionResult(
                        ok: false, value: nil,
                        dialog: "\(localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")) (HTTP \(status)).",
                        errorCode: "transient_http_error"
                    )
                }
                let code = status == 404 ? "not_found" : (status == 410 ? "expired" : (status == 409 ? "conflict" : "fetch_failed"))
                return ImcodesShortcutActionResult(
                    ok: false, value: nil,
                    dialog: localized("shortcut.intent.action_not_found", fallback: "Mobile action is unavailable or expired."),
                    errorCode: code
                )
            }
            return ImcodesShortcutActionResult(ok: true, value: action, dialog: action.title, errorCode: nil)
        } catch {
            let detail = ImcodesSmsForwarder.sanitizeErrorText(error.localizedDescription, secretApiKey: apiKey)
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: detail.isEmpty ? "Unable to reach IM.codes." : "Unable to reach IM.codes: \(detail)",
                errorCode: "network_error"
            )
        }
    }

    static func isTransientFetchError(_ errorCode: String?) -> Bool {
        errorCode == "network_error" || errorCode == "transient_http_error"
    }

    static func buildAckActionRequest(
        credentials: ImcodesSmsCredentials,
        actionId rawId: String,
        ok: Bool,
        deviceId: String? = nil,
        result: [String: ImcodesJSONValue]? = nil,
        error: String? = nil
    ) -> Result<URLRequest, ImcodesShortcutActionResult<ImcodesMobileActionRecord>> {
        guard let actionId = normalizeActionId(rawId) else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("shortcut.intent.invalid_action_id", fallback: "Invalid action ID."),
                errorCode: "invalid_action_id"
            ))
        }
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            ))
        }
        let encodedId = actionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? actionId
        guard let url = resolveURL(serverUrl: credentials.serverUrl, path: "\(actionByIdPrefix)\(encodedId)/ack") else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."),
                errorCode: "invalid_server"
            ))
        }
        let cleanDevice = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let safeError: String?
        if ok {
            safeError = nil
        } else {
            let sanitized = ImcodesSmsForwarder.sanitizeErrorText(error, secretApiKey: apiKey)
            safeError = sanitized.isEmpty ? nil : sanitized
        }
        let payload = ImcodesAckActionPayload(
            ok: ok,
            deviceId: (cleanDevice?.isEmpty == false) ? cleanDevice : nil,
            result: result,
            error: safeError
        )
        guard let encoded = try? JSONEncoder().encode(payload) else {
            return .failure(ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("shortcut.intent.encode_failed", fallback: "Failed to encode shortcut payload."),
                errorCode: "encode_failed"
            ))
        }
        return .success(buildAuthorizedRequest(url: url, method: "POST", apiKey: apiKey, jsonBody: encoded))
    }

    static func ackAction(
        actionId rawId: String,
        ok: Bool,
        deviceId: String? = nil,
        result: [String: ImcodesJSONValue]? = nil,
        error: String? = nil,
        loadCredentials: CredentialsLoader,
        transport: Transport = ImcodesSmsForwarder.defaultTransport
    ) async -> ImcodesShortcutActionResult<ImcodesMobileActionRecord> {
        guard let credentials = loadCredentials() else {
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                errorCode: "not_signed_in"
            )
        }
        let apiKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestResult = buildAckActionRequest(
            credentials: credentials,
            actionId: rawId,
            ok: ok,
            deviceId: deviceId,
            result: result,
            error: error
        )
        let request: URLRequest
        switch requestResult {
        case .success(let built): request = built
        case .failure(let err): return err
        }

        do {
            let (data, status) = try await transport(request)
            guard (200...299).contains(status),
                  let decoded = try? JSONDecoder().decode(ImcodesMobileActionSingleResponse.self, from: data),
                  decoded.ok,
                  let action = decoded.action else {
                let detail = ImcodesSmsForwarder.sanitizeErrorText(
                    (try? JSONDecoder().decode(ImcodesMobileActionSingleResponse.self, from: data))?.error,
                    secretApiKey: apiKey
                )
                let base = localized("shortcut.intent.ack_failed", fallback: "Failed to acknowledge action")
                let errCode: String
                switch status {
                case 403: errCode = "ack_forbidden"
                case 404: errCode = "ack_not_found"
                case 409: errCode = "ack_conflict"
                case 410: errCode = "ack_expired"
                default: errCode = "ack_failed"
                }
                return ImcodesShortcutActionResult(
                    ok: false, value: nil,
                    dialog: detail.isEmpty ? "\(base) (HTTP \(status))." : "\(base) (HTTP \(status)): \(detail)",
                    errorCode: errCode
                )
            }
            return ImcodesShortcutActionResult(
                ok: true,
                value: action,
                dialog: localized("shortcut.intent.ack_ok", fallback: "Action status updated."),
                errorCode: nil
            )
        } catch {
            let detail = ImcodesSmsForwarder.sanitizeErrorText(error.localizedDescription, secretApiKey: apiKey)
            let base = localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")
            return ImcodesShortcutActionResult(
                ok: false,
                value: nil,
                dialog: detail.isEmpty ? "\(base)." : "\(base): \(detail)",
                errorCode: "network_error"
            )
        }
    }

    static func extractStructuredActionFields(from action: ImcodesMobileActionRecord?) -> ImcodesExtractedActionFields {
        guard let action else { return .empty }
        let payload = action.payload
        let shortcutName = payload["shortcutName"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let inputText = payload["input"]?.textOrJsonString ?? ""
        let clipboardText = payload["text"]?.stringValue ?? ""
        let bodyText = payload["body"]?.stringValue ?? ""

        let text: String
        if !inputText.isEmpty {
            text = inputText
        } else if !clipboardText.isEmpty {
            text = clipboardText
        } else {
            text = bodyText
        }

        let destination: String
        if let rawDest = payload["destination"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawDest.isEmpty {
            destination = rawDest
        } else if let lat = payload["latitude"]?.doubleValue,
                  let lng = payload["longitude"]?.doubleValue {
            destination = "\(lat),\(lng)"
        } else {
            destination = ""
        }

        let smsRecipients = MobileAssistantActionExecutor.extractSmsRecipients(from: payload)
        let emailRecipients = MobileAssistantActionExecutor.extractEmailRecipients(from: payload)
        let rawPhone = (payload["phoneNumber"]?.stringValue ?? payload["phone"]?.stringValue)
            .flatMap { MobileAssistantActionExecutor.sanitizePhoneNumber($0) }
        let phoneNumber = rawPhone ?? smsRecipients.first ?? ""
        let recipient: String
        if !smsRecipients.isEmpty {
            recipient = smsRecipients.joined(separator: ",")
        } else if !emailRecipients.isEmpty {
            recipient = emailRecipients.joined(separator: ",")
        } else {
            recipient = ""
        }

        let plan = MobileAssistantActionExecutor.buildExecutionPlan(for: action)
        let safeUrl: String
        if case .openURL(let url) = plan {
            safeUrl = url.absoluteString
        } else if let rawUrl = payload["url"]?.stringValue,
                  let validated = MobileAssistantActionExecutor.sanitizeExternalActionURL(rawUrl) {
            safeUrl = validated.absoluteString
        } else {
            safeUrl = ""
        }

        return ImcodesExtractedActionFields(
            hasAction: true,
            actionId: action.id,
            actionType: action.actionType,
            deviceId: action.deviceId ?? "",
            title: action.title,
            text: text,
            url: safeUrl,
            shortcutName: shortcutName,
            destination: destination,
            phoneNumber: phoneNumber,
            recipient: recipient,
            body: bodyText
        )
    }
}
