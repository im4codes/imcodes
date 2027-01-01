import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(AppIntents) && !STANDALONE_SMS_FORWARDER_TESTS
import AppIntents
#endif

/// Credentials returned by `AppDelegate.currentBackgroundAuthCredentials()`.
struct ImcodesSmsCredentials: Sendable, Equatable {
    let serverUrl: String
    let apiKey: String
    let userId: String
}

struct ImcodesSmsIngestMessage: Encodable, Equatable, Sendable {
    let sender: String
    let body: String
    let receivedAtMs: Int64
}

struct ImcodesSmsIngestRequest: Encodable, Equatable, Sendable {
    let deviceId: String
    let deviceName: String
    let source: String
    let messages: [ImcodesSmsIngestMessage]
}

struct ImcodesSmsIngestResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    let accepted: Int?
    let duplicates: Int?
    let filteredOtp: Int?
    let filteredByFilter: Int?
    let errorCode: String?
    let error: String?
}

enum ImcodesSmsForwardOutcome: String, Sendable, Equatable {
    case forwarded
    case duplicate
    case filtered
    case notSignedIn
    case emptyBody
    case invalidServerUrl
    case unauthorized
    case failed
}

struct ImcodesSmsForwardResult: Sendable, Equatable {
    let ok: Bool
    let outcome: ImcodesSmsForwardOutcome
    let dialog: String
    let accepted: Int
    let duplicates: Int
    let filteredCount: Int
}

enum ImcodesSmsBuildRequestResult {
    case success(URLRequest)
    case failure(ImcodesSmsForwardResult)
}

/// Pure Foundation SMS forwarding core shared between the `AppIntent` and standalone Swift unit tests.
enum ImcodesSmsForwarder {
    static let maxBodyChars = 2_000
    static let maxSenderChars = 128
    static let maxDeviceNameChars = 80
    static let maxErrorChars = 160
    static let requestTimeoutSeconds: TimeInterval = 12
    static let deviceIdDefaultsKey = "imcodes_sms_shortcut_device_id"
    static let ingestPath = "/api/mobile-assistant/sms/ingest"
    static let sourceName = "ios_shortcut"
    private static let deviceIdLock = NSLock()

    typealias CredentialsLoader = @Sendable () -> ImcodesSmsCredentials?
    typealias Transport = @Sendable (URLRequest) async throws -> (Data, Int)

    static func clamp(_ raw: String, maxChars: Int) -> String {
        guard maxChars > 0 else { return "" }
        if raw.count <= maxChars { return raw }
        return String(raw.prefix(maxChars))
    }

    static func normalizeSender(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Unknown" }
        return clamp(trimmed, maxChars: maxSenderChars)
    }

    static func normalizeBody(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return clamp(trimmed, maxChars: maxBodyChars)
    }

    static func normalizeDeviceName(_ raw: String?, fallback: String = "iPhone") -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = trimmed.isEmpty ? fallback.trimmingCharacters(in: .whitespacesAndNewlines) : trimmed
        let resolved = candidate.isEmpty ? "iPhone" : candidate
        return clamp(resolved, maxChars: maxDeviceNameChars)
    }

    static func resolveIngestURL(serverUrl raw: String) -> URL? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host,
              !host.isEmpty,
              components.user == nil,
              components.password == nil else {
            return nil
        }
        var urlComponents = components
        let basePath = urlComponents.path.hasSuffix("/") ? String(urlComponents.path.dropLast()) : urlComponents.path
        urlComponents.path = basePath + ingestPath
        urlComponents.query = nil
        urlComponents.fragment = nil
        return urlComponents.url
    }

    static func stableDeviceId(defaults: UserDefaults = .standard) -> String {
        deviceIdLock.lock()
        defer { deviceIdLock.unlock() }
        if let existing = defaults.string(forKey: deviceIdDefaultsKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !existing.isEmpty {
            return existing
        }
        let generated = "ios_\(UUID().uuidString.lowercased())"
        defaults.set(generated, forKey: deviceIdDefaultsKey)
        return generated
    }

    static func sanitizeErrorText(_ raw: String?, secretApiKey: String) -> String {
        var text = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedKey = secretApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedKey.isEmpty {
            text = text.replacingOccurrences(of: trimmedKey, with: "[redacted]")
        }
        text = text.replacingOccurrences(
            of: #"(?i)bearer\s+[A-Za-z0-9._\-]+"#,
            with: "Bearer [redacted]",
            options: .regularExpression
        )
        text = text.replacingOccurrences(of: "\n", with: " ")
        return clamp(text, maxChars: maxErrorChars)
    }

    static func localized(_ key: String, fallback: String) -> String {
        let value = NSLocalizedString(key, tableName: "Localizable", bundle: .main, value: fallback, comment: "")
        return value.isEmpty ? fallback : value
    }

    static func buildRequest(
        credentials: ImcodesSmsCredentials,
        sender: String?,
        body: String,
        deviceId: String,
        deviceName: String?,
        fallbackDeviceName: String = "iPhone",
        receivedAtMs: Int64
    ) -> ImcodesSmsBuildRequestResult {
        let trimmedKey = credentials.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty else {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .notSignedIn,
                dialog: localized("sms.intent.not_signed_in", fallback: "Please open IM.codes and sign in first."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }
        guard let normalizedBody = normalizeBody(body) else {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .emptyBody,
                dialog: localized("sms.intent.empty_body", fallback: "SMS message body cannot be empty."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }
        guard let url = resolveIngestURL(serverUrl: credentials.serverUrl) else {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .invalidServerUrl,
                dialog: localized("sms.intent.invalid_server", fallback: "Invalid IM.codes server URL. Please sign in again."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            ))
        }

        let payload = ImcodesSmsIngestRequest(
            deviceId: deviceId,
            deviceName: normalizeDeviceName(deviceName, fallback: fallbackDeviceName),
            source: sourceName,
            messages: [
                ImcodesSmsIngestMessage(
                    sender: normalizeSender(sender),
                    body: normalizedBody,
                    receivedAtMs: receivedAtMs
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

        var request = URLRequest(url: url, timeoutInterval: requestTimeoutSeconds)
        request.httpMethod = "POST"
        request.setValue("Bearer \(trimmedKey)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = encoded
        return .success(request)
    }

    static func interpretResponse(
        statusCode: Int,
        data: Data,
        secretApiKey: String
    ) -> ImcodesSmsForwardResult {
        let decoded = try? JSONDecoder().decode(ImcodesSmsIngestResponse.self, from: data)

        if statusCode == 401 || statusCode == 403 {
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .unauthorized,
                dialog: localized("sms.intent.unauthorized", fallback: "IM.codes session expired. Please open the app and sign in again."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }

        guard (200...299).contains(statusCode) else {
            let safeDetail = sanitizeErrorText(decoded?.error, secretApiKey: secretApiKey)
            let base = localized("sms.intent.server_error", fallback: "Failed to forward SMS to IM.codes")
            let dialog = safeDetail.isEmpty ? "\(base) (HTTP \(statusCode))." : "\(base) (HTTP \(statusCode)): \(safeDetail)"
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .failed,
                dialog: dialog,
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }

        guard let decoded else {
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .failed,
                dialog: localized("sms.intent.invalid_response", fallback: "IM.codes returned an unexpected response."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }

        if decoded.ok == false {
            let safeDetail = sanitizeErrorText(decoded.error, secretApiKey: secretApiKey)
            let base = localized("sms.intent.rejected", fallback: "IM.codes could not accept this SMS")
            let dialog = safeDetail.isEmpty ? "\(base)." : "\(base): \(safeDetail)"
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .failed,
                dialog: dialog,
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }

        guard decoded.ok == true else {
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .failed,
                dialog: localized("sms.intent.invalid_response", fallback: "IM.codes returned an unexpected response."),
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }

        let accepted = max(0, decoded.accepted ?? 0)
        let duplicates = max(0, decoded.duplicates ?? 0)
        let filteredOtp = max(0, decoded.filteredOtp ?? 0)
        let filteredByFilter = max(0, decoded.filteredByFilter ?? 0)
        let filteredTotal = filteredOtp + filteredByFilter

        if accepted > 0 {
            return ImcodesSmsForwardResult(
                ok: true,
                outcome: .forwarded,
                dialog: localized("sms.intent.forwarded", fallback: "Forwarded to IM.codes."),
                accepted: accepted,
                duplicates: duplicates,
                filteredCount: filteredTotal
            )
        }
        if filteredTotal > 0 {
            return ImcodesSmsForwardResult(
                ok: true,
                outcome: .filtered,
                dialog: localized("sms.intent.filtered", fallback: "Filtered by SMS rules."),
                accepted: 0,
                duplicates: duplicates,
                filteredCount: filteredTotal
            )
        }
        if duplicates > 0 {
            return ImcodesSmsForwardResult(
                ok: true,
                outcome: .duplicate,
                dialog: localized("sms.intent.duplicate", fallback: "Already recorded by IM.codes."),
                accepted: 0,
                duplicates: duplicates,
                filteredCount: 0
            )
        }
        return ImcodesSmsForwardResult(
            ok: false,
            outcome: .failed,
            dialog: localized("sms.intent.invalid_response", fallback: "IM.codes returned an unexpected response."),
            accepted: 0,
            duplicates: 0,
            filteredCount: 0
        )
    }

    static let defaultTransport: Transport = { request in
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = requestTimeoutSeconds
        config.timeoutIntervalForResource = requestTimeoutSeconds
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        return (data, status)
    }

    static func forward(
        sender: String?,
        body: String,
        deviceName: String?,
        fallbackDeviceName: String = "iPhone",
        loadCredentials: CredentialsLoader,
        transport: Transport = defaultTransport,
        defaults: UserDefaults = .standard,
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

        let deviceId = stableDeviceId(defaults: defaults)
        let requestResult = buildRequest(
            credentials: credentials,
            sender: sender,
            body: body,
            deviceId: deviceId,
            deviceName: deviceName,
            fallbackDeviceName: fallbackDeviceName,
            receivedAtMs: nowMs()
        )

        let request: URLRequest
        switch requestResult {
        case .success(let built):
            request = built
        case .failure(let errorResult):
            return errorResult
        }

        do {
            let (data, statusCode) = try await transport(request)
            return interpretResponse(statusCode: statusCode, data: data, secretApiKey: credentials.apiKey)
        } catch {
            let safeDetail = sanitizeErrorText(error.localizedDescription, secretApiKey: credentials.apiKey)
            let base = localized("sms.intent.network_error", fallback: "Unable to reach IM.codes")
            let dialog = safeDetail.isEmpty ? "\(base)." : "\(base): \(safeDetail)"
            return ImcodesSmsForwardResult(
                ok: false,
                outcome: .failed,
                dialog: dialog,
                accepted: 0,
                duplicates: 0,
                filteredCount: 0
            )
        }
    }
}

#if canImport(AppIntents) && !STANDALONE_SMS_FORWARDER_TESTS
@available(iOS 16.0, *)
struct ImcodesSmsIntentError: Error, CustomLocalizedStringResourceConvertible {
    let message: String

    var localizedStringResource: LocalizedStringResource {
        LocalizedStringResource(stringLiteral: message)
    }
}

@available(iOS 16.0, *)
struct ForwardSmsToImcodesIntent: AppIntent {
    static var title: LocalizedStringResource = "Forward SMS to IM.codes"
    static var description = IntentDescription("Forward a received SMS message to your IM.codes assistant in the background.")
    static var openAppWhenRun: Bool = false

    @Parameter(title: "Sender", description: "Sender phone number or name")
    var sender: String?

    @Parameter(title: "Message", description: "SMS message text")
    var body: String

    @Parameter(title: "Device Name", description: "Optional phone label")
    var deviceName: String?

    static var parameterSummary: some ParameterSummary {
        Summary("Forward SMS \(\.$body) from \(\.$sender)") {
            \.$deviceName
        }
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        #if canImport(UIKit)
        let fallbackDeviceName = await MainActor.run { UIDevice.current.name }
        #else
        let fallbackDeviceName = "iPhone"
        #endif

        let result = await ImcodesSmsForwarder.forward(
            sender: sender,
            body: body,
            deviceName: deviceName,
            fallbackDeviceName: fallbackDeviceName,
            loadCredentials: {
                guard let creds = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
                return ImcodesSmsCredentials(
                    serverUrl: creds.serverUrl,
                    apiKey: creds.apiKey,
                    userId: creds.userId
                )
            }
        )

        guard result.ok else {
            throw ImcodesSmsIntentError(message: result.dialog)
        }
        return .result(dialog: IntentDialog(stringLiteral: result.dialog))
    }
}

@available(iOS 16.0, *)
struct ImcodesAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: ForwardSmsToImcodesIntent(),
            phrases: [
                "Forward SMS to \(.applicationName)",
                "Send SMS to \(.applicationName)",
            ],
            shortTitle: "Forward SMS",
            systemImageName: "message.badge.waveform"
        )
    }
}
#endif
