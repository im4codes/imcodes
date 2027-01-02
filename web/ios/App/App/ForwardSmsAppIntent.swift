import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(UniformTypeIdentifiers)
import UniformTypeIdentifiers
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

struct ImcodesSmsAttachmentPayload: Sendable, Equatable {
    let filename: String
    let mimeType: String
    let data: Data
}

struct ImcodesSmsIngestMessage: Encodable, Equatable, Sendable {
    let sender: String
    let body: String
    let receivedAtMs: Int64
    let deviceName: String?
}

struct ImcodesSmsIngestRequest: Encodable, Equatable, Sendable {
    let deviceId: String?
    let source: String
    let messages: [ImcodesSmsIngestMessage]
}

struct ImcodesSmsIngestResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    let accepted: Int?
    let attachmentsAccepted: Int?
    let duplicates: Int?
    let filteredOtp: Int?
    let filteredByFilter: Int?
    let errorCode: String?
    let error: String?
}

enum ImcodesSmsAttachmentReadOutcome {
    case empty
    case tooLarge
    case readFailed
    case data(Data)
}

struct ImcodesSmsRawAttachmentInput {
    let filename: String?
    let mimeType: String?
    /// Runs security-scoped access, size preflight against remaining budget, and data load in one scope.
    let load: (_ maxSingleBytes: Int, _ remainingTotalBytes: Int) -> ImcodesSmsAttachmentReadOutcome
}

enum ImcodesShortcutAttachmentAction: Sendable, Equatable {
    case sendMessage(message: String)
    case forwardEvent(title: String, body: String?)
    case sendMedia(prompt: String?)
}

enum ImcodesSmsForwardOutcome: String, Sendable, Equatable {
    case forwarded
    case duplicate
    case filtered
    case notSignedIn
    case emptyBody
    case tooManyAttachments
    case attachmentEmpty
    case attachmentReadFailed
    case attachmentTooLarge
    case invalidServerUrl
    case unauthorized
    case failed
}

struct ImcodesSmsForwardResult: Sendable, Equatable {
    let ok: Bool
    let outcome: ImcodesSmsForwardOutcome
    let dialog: String
    let accepted: Int
    let attachmentsAccepted: Int
    let duplicates: Int
    let filteredCount: Int

    init(
        ok: Bool,
        outcome: ImcodesSmsForwardOutcome,
        dialog: String,
        accepted: Int,
        attachmentsAccepted: Int = 0,
        duplicates: Int,
        filteredCount: Int
    ) {
        self.ok = ok
        self.outcome = outcome
        self.dialog = dialog
        self.accepted = accepted
        self.attachmentsAccepted = attachmentsAccepted
        self.duplicates = duplicates
        self.filteredCount = filteredCount
    }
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
    static let maxAttachments = 5
    static let maxAttachmentBytes = 15 * 1024 * 1024
    static let maxTotalAttachmentBytes = 25 * 1024 * 1024
    static let maxAttachmentFilenameChars = 180
    static let maxAttachmentMimeChars = 128
    static let requestTimeoutSeconds: TimeInterval = 12
    static let multipartRequestTimeoutSeconds: TimeInterval = 45
    static let deviceIdDefaultsKey = "imcodes_sms_shortcut_device_id"
    static let ingestPath = "/api/mobile-assistant/sms/ingest"
    static let sourceName = "ios_shortcut"
    private static let deviceIdLock = NSLock()
    private static let safeMimeRegex = try! NSRegularExpression(
        pattern: #"^[a-z0-9!#$&^_.+\-]+/[a-z0-9!#$&^_.+\-]+$"#
    )

    typealias CredentialsLoader = @Sendable () -> ImcodesSmsCredentials?
    typealias Transport = @Sendable (URLRequest) async throws -> (Data, Int)

    /// Truncate by UTF-16 code units (matching JavaScript `String.length`) without
    /// splitting surrogate pairs or extended grapheme clusters.
    static func clampUtf16(_ raw: String, maxUnits: Int) -> String {
        guard maxUnits > 0 else { return "" }
        if raw.utf16.count <= maxUnits { return raw }
        var out = ""
        var usedUnits = 0
        for ch in raw {
            let units = ch.utf16.count
            if usedUnits + units > maxUnits { break }
            out.append(ch)
            usedUnits += units
        }
        return out
    }

    static func clamp(_ raw: String, maxChars: Int) -> String {
        return clampUtf16(raw, maxUnits: maxChars)
    }

    static func normalizeSender(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Unknown" }
        return clamp(trimmed, maxChars: maxSenderChars)
    }

    static func normalizeBody(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let normalizedLineEndings = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let trimmed = normalizedLineEndings.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return clamp(trimmed, maxChars: maxBodyChars)
    }

    static func normalizeDeviceName(_ raw: String?, fallback: String = "iPhone") -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = trimmed.isEmpty ? fallback.trimmingCharacters(in: .whitespacesAndNewlines) : trimmed
        let resolved = candidate.isEmpty ? "iPhone" : candidate
        return clamp(resolved, maxChars: maxDeviceNameChars)
    }

    /// Strip path segments, control characters, quotes, and semicolons so multipart
    /// `Content-Disposition` filenames cannot inject headers or exceed server limits.
    static func sanitizeAttachmentFilename(_ raw: String?) -> String {
        let replaced = (raw ?? "")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .replacingOccurrences(of: "\0", with: "")
        let segments = replaced.split(whereSeparator: { $0 == "/" || $0 == "\\" })
        let leaf = segments.last.map(String.init) ?? replaced
        let filteredScalars = leaf.unicodeScalars.filter { scalar in
            if scalar.value < 0x20 || scalar.value == 0x7F { return false }
            if scalar == "\"" || scalar == ";" || scalar == "/" || scalar == "\\" { return false }
            return true
        }
        var cleaned = String(String.UnicodeScalarView(filteredScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return "attachment"
        }
        if cleaned.utf16.count <= maxAttachmentFilenameChars {
            return cleaned
        }
        if let dotIdx = cleaned.lastIndex(of: "."), dotIdx > cleaned.startIndex {
            let ext = String(cleaned[dotIdx...])
            if ext.utf16.count <= 32 && ext.utf16.count < maxAttachmentFilenameChars - 1 {
                let stemLimit = max(1, maxAttachmentFilenameChars - ext.utf16.count)
                return clampUtf16(String(cleaned[..<dotIdx]), maxUnits: stemLimit) + ext
            }
        }
        cleaned = clampUtf16(cleaned, maxUnits: maxAttachmentFilenameChars)
        return cleaned.isEmpty ? "attachment" : cleaned
    }

    /// Sanitize multipart `Content-Type` header values against CRLF/parameter injection.
    static func sanitizeMimeType(_ raw: String?) -> String {
        let stripped = (raw ?? "")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .replacingOccurrences(of: "\0", with: "")
        let bare = (stripped.split(separator: ";", maxSplits: 1).first.map(String.init) ?? stripped)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard !bare.isEmpty else { return "application/octet-stream" }
        let clamped = clamp(bare, maxChars: maxAttachmentMimeChars)
        let range = NSRange(clamped.startIndex..<clamped.endIndex, in: clamped)
        guard safeMimeRegex.firstMatch(in: clamped, range: range) != nil else {
            return "application/octet-stream"
        }
        return clamped
    }

    static let maxRawAttachmentInputs = 20

    private static func tooManyAttachmentsResult() -> ImcodesSmsForwardResult {
        ImcodesSmsForwardResult(
            ok: false,
            outcome: .tooManyAttachments,
            dialog: String(
                format: localized(
                    "sms.intent.too_many_attachments",
                    fallback: "Too many attachments (maximum %d files)."
                ),
                maxAttachments
            ),
            accepted: 0,
            duplicates: 0,
            filteredCount: 0
        )
    }

    private static func attachmentEmptyResult() -> ImcodesSmsForwardResult {
        ImcodesSmsForwardResult(
            ok: false,
            outcome: .attachmentEmpty,
            dialog: localized(
                "sms.intent.attachment_empty",
                fallback: "Empty attachment files cannot be forwarded."
            ),
            accepted: 0,
            duplicates: 0,
            filteredCount: 0
        )
    }

    private static func attachmentReadFailedResult() -> ImcodesSmsForwardResult {
        ImcodesSmsForwardResult(
            ok: false,
            outcome: .attachmentReadFailed,
            dialog: localized(
                "sms.intent.attachment_read_failed",
                fallback: "Failed to read attachment file."
            ),
            accepted: 0,
            duplicates: 0,
            filteredCount: 0
        )
    }

    private static func attachmentTooLargeResult() -> ImcodesSmsForwardResult {
        ImcodesSmsForwardResult(
            ok: false,
            outcome: .attachmentTooLarge,
            dialog: localized(
                "sms.intent.attachment_too_large",
                fallback: "Attachments exceed size limits (max 15 MB per file, 25 MB total)."
            ),
            accepted: 0,
            duplicates: 0,
            filteredCount: 0
        )
    }

    /// Resolve raw attachment inputs before multipart serialization.
    /// Rejects raw counts exceeding `maxRawAttachmentInputs` (or `maxAttachments` when empty
    /// files are disallowed) before touching or loading any item so valid trailing attachments
    /// are never silently truncated.
    static func shouldIgnoreEmptyAttachments(for action: ImcodesShortcutAttachmentAction) -> Bool {
        switch action {
        case .sendMessage(let message):
            return !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .forwardEvent(let title, let body):
            return normalizeBody(body) != nil
                || !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .sendMedia:
            return false
        }
    }

    static func resolveAttachmentInputs(
        _ inputs: [ImcodesSmsRawAttachmentInput],
        for action: ImcodesShortcutAttachmentAction
    ) -> (payloads: [ImcodesSmsAttachmentPayload], error: ImcodesSmsForwardResult?) {
        resolveAttachmentInputs(inputs, ignoreEmptyFiles: shouldIgnoreEmptyAttachments(for: action))
    }

    static func resolveAttachmentInputs(
        _ inputs: [ImcodesSmsRawAttachmentInput],
        ignoreEmptyFiles: Bool
    ) -> (payloads: [ImcodesSmsAttachmentPayload], error: ImcodesSmsForwardResult?) {
        if inputs.isEmpty { return ([], nil) }
        if inputs.count > maxRawAttachmentInputs {
            return ([], tooManyAttachmentsResult())
        }
        if !ignoreEmptyFiles && inputs.count > maxAttachments {
            return ([], tooManyAttachmentsResult())
        }

        var payloads: [ImcodesSmsAttachmentPayload] = []
        payloads.reserveCapacity(min(inputs.count, maxAttachments))
        var totalBytes = 0

        for input in inputs {
            let remainingBytes = max(0, maxTotalAttachmentBytes - totalBytes)
            switch input.load(maxAttachmentBytes, remainingBytes) {
            case .empty:
                if ignoreEmptyFiles { continue }
                return ([], attachmentEmptyResult())
            case .tooLarge:
                return ([], attachmentTooLargeResult())
            case .readFailed:
                return ([], attachmentReadFailedResult())
            case .data(let data):
                if data.isEmpty {
                    if ignoreEmptyFiles { continue }
                    return ([], attachmentEmptyResult())
                }
                if payloads.count >= maxAttachments {
                    return ([], tooManyAttachmentsResult())
                }
                if data.count > maxAttachmentBytes {
                    return ([], attachmentTooLargeResult())
                }
                let (nextTotal, overflow) = totalBytes.addingReportingOverflow(data.count)
                if overflow || nextTotal > maxTotalAttachmentBytes {
                    return ([], attachmentTooLargeResult())
                }
                totalBytes = nextTotal
                payloads.append(ImcodesSmsAttachmentPayload(
                    filename: sanitizeAttachmentFilename(input.filename),
                    mimeType: sanitizeMimeType(input.mimeType),
                    data: data
                ))
            }
        }

        return (payloads, nil)
    }

    static func validateAttachments(_ attachments: [ImcodesSmsAttachmentPayload]) -> ImcodesSmsForwardResult? {
        if attachments.count > maxAttachments {
            return tooManyAttachmentsResult()
        }
        var totalBytes = 0
        for attachment in attachments {
            if attachment.data.isEmpty {
                return attachmentEmptyResult()
            }
            if attachment.data.count > maxAttachmentBytes {
                return attachmentTooLargeResult()
            }
            let (nextTotal, overflow) = totalBytes.addingReportingOverflow(attachment.data.count)
            if overflow || nextTotal > maxTotalAttachmentBytes {
                return attachmentTooLargeResult()
            }
            totalBytes = nextTotal
        }
        return nil
    }

    static func buildMultipartBody(
        boundary: String,
        payloadJSON: Data,
        attachments: [ImcodesSmsAttachmentPayload]
    ) -> Data {
        var body = Data()
        let lineBreak = Data("\r\n".utf8)
        let prefix = Data("--\(boundary)\r\n".utf8)

        body.append(prefix)
        body.append(Data("Content-Disposition: form-data; name=\"payload\"\r\n".utf8))
        body.append(Data("Content-Type: application/json; charset=utf-8\r\n\r\n".utf8))
        body.append(payloadJSON)
        body.append(lineBreak)

        for attachment in attachments {
            let safeName = sanitizeAttachmentFilename(attachment.filename)
            let safeMime = sanitizeMimeType(attachment.mimeType)
            body.append(prefix)
            body.append(Data("Content-Disposition: form-data; name=\"attachments\"; filename=\"\(safeName)\"\r\n".utf8))
            body.append(Data("Content-Type: \(safeMime)\r\n\r\n".utf8))
            body.append(attachment.data)
            body.append(lineBreak)
        }

        body.append(Data("--\(boundary)--\r\n".utf8))
        return body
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
        body: String?,
        attachments: [ImcodesSmsAttachmentPayload] = [],
        deviceId: String? = nil,
        deviceName: String?,
        fallbackDeviceName: String = "iPhone",
        receivedAtMs: Int64,
        boundary: String? = nil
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
        if let attachmentError = validateAttachments(attachments) {
            return .failure(attachmentError)
        }
        let normalizedBody = normalizeBody(body)
        if normalizedBody == nil && attachments.isEmpty {
            return .failure(ImcodesSmsForwardResult(
                ok: false,
                outcome: .emptyBody,
                dialog: localized("sms.intent.empty_body", fallback: "Message and attachments cannot both be empty."),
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

        let trimmedDeviceId = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveDeviceId = (trimmedDeviceId?.isEmpty == false) ? trimmedDeviceId : nil
        let payload = ImcodesSmsIngestRequest(
            deviceId: effectiveDeviceId,
            source: sourceName,
            messages: [
                ImcodesSmsIngestMessage(
                    sender: normalizeSender(sender),
                    body: normalizedBody ?? "",
                    receivedAtMs: receivedAtMs,
                    deviceName: normalizeDeviceName(deviceName, fallback: fallbackDeviceName)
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
            var request = URLRequest(url: url, timeoutInterval: requestTimeoutSeconds)
            request.httpMethod = "POST"
            request.setValue("Bearer \(trimmedKey)", forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = encoded
            return .success(request)
        }

        let resolvedBoundary = boundary ?? "Boundary-\(UUID().uuidString)"
        let multipartBody = buildMultipartBody(
            boundary: resolvedBoundary,
            payloadJSON: encoded,
            attachments: attachments
        )
        // Server enforces MAX_MULTIPART_INGEST_BYTES (25 MiB) across the full framed body.
        if multipartBody.count > maxTotalAttachmentBytes {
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

        var request = URLRequest(url: url, timeoutInterval: multipartRequestTimeoutSeconds)
        request.httpMethod = "POST"
        request.setValue("Bearer \(trimmedKey)", forHTTPHeaderField: "Authorization")
        request.setValue("multipart/form-data; boundary=\(resolvedBoundary)", forHTTPHeaderField: "Content-Type")
        request.httpBody = multipartBody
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
        let attachmentsAccepted = max(0, decoded.attachmentsAccepted ?? 0)
        let duplicates = max(0, decoded.duplicates ?? 0)
        let filteredOtp = max(0, decoded.filteredOtp ?? 0)
        let filteredByFilter = max(0, decoded.filteredByFilter ?? 0)
        let filteredTotal = filteredOtp + filteredByFilter

        if accepted > 0 || (attachmentsAccepted > 0 && filteredTotal == 0 && duplicates == 0) {
            let dialog: String
            if attachmentsAccepted == 1 {
                dialog = localized(
                    "sms.intent.forwarded_with_one_attachment",
                    fallback: "Forwarded to IM.codes (1 attachment)."
                )
            } else if attachmentsAccepted > 1 {
                dialog = String(
                    format: localized(
                        "sms.intent.forwarded_with_attachments",
                        fallback: "Forwarded to IM.codes (%d attachments)."
                    ),
                    attachmentsAccepted
                )
            } else {
                dialog = localized("sms.intent.forwarded", fallback: "Forwarded to IM.codes.")
            }
            return ImcodesSmsForwardResult(
                ok: true,
                outcome: .forwarded,
                dialog: dialog,
                accepted: accepted,
                attachmentsAccepted: attachmentsAccepted,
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
                attachmentsAccepted: attachmentsAccepted,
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
                attachmentsAccepted: attachmentsAccepted,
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
        let timeout = max(requestTimeoutSeconds, request.timeoutInterval)
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        return (data, status)
    }

    static func emptySmsBodyResult() -> ImcodesSmsForwardResult {
        ImcodesSmsForwardResult(
            ok: false,
            outcome: .emptyBody,
            dialog: localized("sms.intent.empty_sms_body", fallback: "SMS message cannot be empty."),
            accepted: 0,
            duplicates: 0,
            filteredCount: 0
        )
    }

    static func validateSmsBodyOnly(_ body: String?) -> ImcodesSmsForwardResult? {
        normalizeBody(body) == nil ? emptySmsBodyResult() : nil
    }

    /// Pure text-only SMS forwarding entrypoint used by `ForwardSmsToImcodesIntent`.
    /// Rejects missing or whitespace-only bodies with `sms.intent.empty_sms_body` before any I/O.
    static func forwardSmsOnly(
        sender: String?,
        body: String?,
        deviceName: String?,
        fallbackDeviceName: String = "iPhone",
        registeredDeviceId: String? = nil,
        loadCredentials: CredentialsLoader,
        transport: Transport = defaultTransport,
        defaults: UserDefaults = .standard,
        nowMs: @Sendable () -> Int64 = { Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) }
    ) async -> ImcodesSmsForwardResult {
        if let error = validateSmsBodyOnly(body) {
            return error
        }
        return await forward(
            sender: sender,
            body: body,
            attachments: [],
            deviceName: deviceName,
            fallbackDeviceName: fallbackDeviceName,
            registeredDeviceId: registeredDeviceId,
            loadCredentials: loadCredentials,
            transport: transport,
            defaults: defaults,
            nowMs: nowMs
        )
    }

    static func forward(
        sender: String?,
        body: String?,
        attachments: [ImcodesSmsAttachmentPayload] = [],
        deviceName: String?,
        fallbackDeviceName: String = "iPhone",
        registeredDeviceId: String? = nil,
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

        // Only send `deviceId` when the caller has a real server-registered mobile-assistant device ID;
        // unregistered local UUIDs cause HTTP 404 on `/api/mobile-assistant/sms/ingest`.
        let requestResult = buildRequest(
            credentials: credentials,
            sender: sender,
            body: body,
            attachments: attachments,
            deviceId: registeredDeviceId,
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
func loadIntentAttachmentPayloads(
    from files: [IntentFile]?,
    for action: ImcodesShortcutAttachmentAction
) throws -> [ImcodesSmsAttachmentPayload] {
    guard let files, !files.isEmpty else { return [] }
    let ignoreEmptyFiles = ImcodesSmsForwarder.shouldIgnoreEmptyAttachments(for: action)

    // Short-circuit BEFORE any map, metadata lookup, or closure allocation.
    if files.count > ImcodesSmsForwarder.maxRawAttachmentInputs
        || (!ignoreEmptyFiles && files.count > ImcodesSmsForwarder.maxAttachments) {
        throw ImcodesSmsIntentError(
            message: String(
                format: ImcodesSmsForwarder.localized(
                    "sms.intent.too_many_attachments",
                    fallback: "Too many attachments (maximum %d files)."
                ),
                ImcodesSmsForwarder.maxAttachments
            )
        )
    }

    let inputs: [ImcodesSmsRawAttachmentInput] = files.map { file in
        ImcodesSmsRawAttachmentInput(
            filename: file.filename,
            mimeType: file.type?.preferredMIMEType,
            load: { maxSingleBytes, remainingTotalBytes in
                if let url = file.fileURL {
                    let accessed = url.startAccessingSecurityScopedResource()
                    defer {
                        if accessed { url.stopAccessingSecurityScopedResource() }
                    }
                    if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
                       let fileSize = values.fileSize {
                        if fileSize <= 0 { return .empty }
                        if fileSize > maxSingleBytes || fileSize > remainingTotalBytes {
                            return .tooLarge
                        }
                    }
                    do {
                        let data = try Data(contentsOf: url, options: .mappedIfSafe)
                        if data.isEmpty { return .empty }
                        if data.count > maxSingleBytes || data.count > remainingTotalBytes {
                            return .tooLarge
                        }
                        return .data(data)
                    } catch {
                        return .readFailed
                    }
                }
                let data = file.data
                if data.isEmpty { return .empty }
                if data.count > maxSingleBytes || data.count > remainingTotalBytes {
                    return .tooLarge
                }
                return .data(data)
            }
        )
    }

    let resolved = ImcodesSmsForwarder.resolveAttachmentInputs(inputs, ignoreEmptyFiles: ignoreEmptyFiles)
    if let err = resolved.error {
        throw ImcodesSmsIntentError(message: err.dialog)
    }
    return resolved.payloads
}

@available(iOS 16.0, *)
struct ForwardSmsToImcodesIntent: AppIntent {
    static var title: LocalizedStringResource = "Forward SMS to IM.codes"
    static var description = IntentDescription("Forward a received SMS message to your IM.codes assistant in the background.")
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Sender", description: "Sender phone number or name")
    var sender: String?

    @Parameter(
        title: "Message",
        description: "SMS text content",
        inputConnectionBehavior: .connectToPreviousIntentResult
    )
    var body: String?

    @Parameter(title: "Device Name", description: "Optional phone label")
    var deviceName: String?

    static var parameterSummary: some ParameterSummary {
        Summary("Forward SMS \(\.$body) from \(\.$sender)") {
            \.$deviceName
        }
    }

    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        #if canImport(UIKit)
        let fallbackDeviceName = await MainActor.run { UIDevice.current.name }
        #else
        let fallbackDeviceName = "iPhone"
        #endif

        let result = await ImcodesSmsForwarder.forwardSmsOnly(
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
        return .result(value: result.dialog)
    }
}

@available(iOS 16.0, *)
struct ImcodesAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        // Keep <= 6 entries so downstream packaging can merge up to 4 more under Apple's 10-shortcut limit.
        AppShortcut(
            intent: ForwardSmsToImcodesIntent(),
            phrases: [
                "Forward SMS to \(.applicationName)",
                "Send SMS to \(.applicationName)",
            ],
            shortTitle: "Forward SMS",
            systemImageName: "message.badge.waveform"
        )
        AppShortcut(
            intent: SendMessageToImcodesIntent(),
            phrases: [
                "Send message to \(.applicationName)",
            ],
            shortTitle: "Send Message",
            systemImageName: "paperplane.fill"
        )
        AppShortcut(
            intent: SendMediaToImcodesIntent(),
            phrases: [
                "Send files to \(.applicationName)",
            ],
            shortTitle: "Send Files",
            systemImageName: "doc.badge.plus"
        )
        AppShortcut(
            intent: StartImcodesVoiceIntent(),
            phrases: [
                "Start voice chat in \(.applicationName)",
            ],
            shortTitle: "Voice Chat",
            systemImageName: "waveform.circle.fill"
        )
        AppShortcut(
            intent: ForwardEventToImcodesIntent(),
            phrases: [
                "Forward event to \(.applicationName)",
            ],
            shortTitle: "Forward Event",
            systemImageName: "tray.and.arrow.down.fill"
        )
        AppShortcut(
            intent: CheckChairmanBriefIntent(),
            phrases: [
                "Check brief in \(.applicationName)",
            ],
            shortTitle: "Daily Brief",
            systemImageName: "checklist"
        )
    }
}
#endif
