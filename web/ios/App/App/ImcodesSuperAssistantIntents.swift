import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(AppIntents) && !STANDALONE_SMS_FORWARDER_TESTS
import AppIntents

@available(iOS 16.0, *)
private func currentShortcutCredentials() -> ImcodesSmsCredentials? {
    guard let creds = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
    return ImcodesSmsCredentials(serverUrl: creds.serverUrl, apiKey: creds.apiKey, userId: creds.userId)
}

@available(iOS 16.0, *)
struct SendMessageToImcodesIntent: AppIntent {
    static var title: LocalizedStringResource = "Send Message to IM.codes"
    static var description = IntentDescription("Send a message or files directly to an IM.codes session or department.")
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Message", description: "Message text to send")
    var message: String

    @Parameter(title: "Session", description: "Optional target session or department")
    var targetSession: ImcodesSessionEntity?

    @Parameter(
        title: "Attachments",
        description: "Optional photos, PDFs, or files",
        supportedTypeIdentifiers: ["public.item"]
    )
    var attachments: [IntentFile]?

    @Parameter(title: "Open App", description: "Open IM.codes after sending", default: false)
    var openApp: Bool

    static var parameterSummary: some ParameterSummary {
        Summary("Send \(\.$message) to \(\.$targetSession)") {
            \.$attachments
            \.$openApp
        }
    }

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let hasText = !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let attachmentPayloads = try loadIntentAttachmentPayloads(
            from: attachments,
            ignoreEmptyFiles: hasText
        )
        let result = await ImcodesShortcutClient.sendMessage(
            text: message,
            serverId: targetSession?.serverId,
            sessionName: targetSession?.sessionName,
            attachments: attachmentPayloads,
            loadCredentials: currentShortcutCredentials
        )
        guard result.ok else {
            throw ImcodesSmsIntentError(message: result.dialog)
        }
        if openApp,
           let serverId = result.value?.targetServerId ?? targetSession?.serverId,
           let sessionName = result.value?.targetSessionName ?? targetSession?.sessionName,
           let deepLink = ImcodesShortcutClient.buildSessionDeepLink(serverId: serverId, sessionName: sessionName) {
            #if canImport(UIKit)
            await MainActor.run {
                UIApplication.shared.open(deepLink, options: [:], completionHandler: nil)
            }
            #endif
        }
        return .result(value: result.dialog, dialog: IntentDialog(stringLiteral: result.dialog))
    }
}

@available(iOS 16.0, *)
struct SendMediaToImcodesIntent: AppIntent {
    static var title: LocalizedStringResource = "Send Media or Files to IM.codes"
    static var description = IntentDescription("Send photos, screenshots, PDFs, or files to an IM.codes session.")
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(
        title: "Files",
        description: "Photos, PDFs, or files to send",
        supportedTypeIdentifiers: ["public.item"]
    )
    var files: [IntentFile]

    @Parameter(title: "Prompt", description: "Optional instruction or caption")
    var prompt: String?

    @Parameter(title: "Session", description: "Optional target session or department")
    var targetSession: ImcodesSessionEntity?

    @Parameter(title: "Open After Send", description: "Open IM.codes after uploading", default: false)
    var openAfterSend: Bool

    static var parameterSummary: some ParameterSummary {
        Summary("Send \(\.$files) to \(\.$targetSession)") {
            \.$prompt
            \.$openAfterSend
        }
    }

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let attachmentPayloads = try loadIntentAttachmentPayloads(from: files, ignoreEmptyFiles: false)
        let result = await ImcodesShortcutClient.sendMessage(
            text: prompt,
            serverId: targetSession?.serverId,
            sessionName: targetSession?.sessionName,
            attachments: attachmentPayloads,
            loadCredentials: currentShortcutCredentials
        )
        guard result.ok else {
            throw ImcodesSmsIntentError(message: result.dialog)
        }
        if openAfterSend,
           let serverId = result.value?.targetServerId ?? targetSession?.serverId,
           let sessionName = result.value?.targetSessionName ?? targetSession?.sessionName,
           let deepLink = ImcodesShortcutClient.buildSessionDeepLink(serverId: serverId, sessionName: sessionName) {
            #if canImport(UIKit)
            await MainActor.run {
                UIApplication.shared.open(deepLink, options: [:], completionHandler: nil)
            }
            #endif
        }
        return .result(value: result.dialog, dialog: IntentDialog(stringLiteral: result.dialog))
    }
}

@available(iOS 16.0, *)
@MainActor
private func openImcodesDeepLink(_ url: URL) {
    if let appDelegate = AppDelegate.shared, appDelegate.handleOpenURL(url) {
        return
    }
    #if canImport(UIKit)
    UIApplication.shared.open(url, options: [:], completionHandler: nil)
    #endif
}

@available(iOS 16.0, *)
struct StartImcodesVoiceIntent: AppIntent {
    static var title: LocalizedStringResource = "Start IM.codes Voice Chat"
    static var description = IntentDescription("Open IM.codes directly into a voice conversation.")
    static var openAppWhenRun: Bool = true

    @Parameter(title: "Session", description: "Optional target session")
    var targetSession: ImcodesSessionEntity?

    static var parameterSummary: some ParameterSummary {
        Summary("Start voice chat in \(\.$targetSession)")
    }

    func perform() async throws -> some IntentResult {
        guard let url = ImcodesShortcutClient.buildVoiceDeepLink(
            serverId: targetSession?.serverId,
            sessionName: targetSession?.sessionName
        ) else {
            throw ImcodesSmsIntentError(
                message: ImcodesShortcutClient.localized(
                    "shortcut.intent.invalid_target",
                    fallback: "Target session information is incomplete."
                )
            )
        }
        await openImcodesDeepLink(url)
        return .result()
    }
}

@available(iOS 16.0, *)
struct ForwardEventToImcodesIntent: AppIntent {
    static var title: LocalizedStringResource = "Forward Event to IM.codes"
    static var description = IntentDescription("Forward an email, payment transaction, clipboard item, NFC event, or SMS to IM.codes in the background.")
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Category", description: "Source event category")
    var category: ImcodesEventCategoryAppEnum

    @Parameter(title: "Source", description: "Sender, merchant, app, or trigger source")
    var sender: String

    @Parameter(title: "Title", description: "Event title or email subject")
    var title: String

    @Parameter(title: "Details", description: "Optional event body or note")
    var body: String?

    @Parameter(
        title: "Attachments",
        description: "Optional photos, PDFs, or files",
        supportedTypeIdentifiers: ["public.item"]
    )
    var attachments: [IntentFile]?

    @Parameter(title: "Tag", description: "Optional automation tag")
    var tag: String?

    static var parameterSummary: some ParameterSummary {
        Summary("Forward \(\.$category) event \(\.$title) from \(\.$sender)") {
            \.$body
            \.$attachments
            \.$tag
        }
    }

    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        #if canImport(UIKit)
        let fallbackDeviceName = await MainActor.run { UIDevice.current.name }
        #else
        let fallbackDeviceName = "iPhone"
        #endif
        let hasText = ImcodesSmsForwarder.normalizeBody(body) != nil
            || ImcodesShortcutClient.sanitizeTitle(title) != nil
        let attachmentPayloads = try loadIntentAttachmentPayloads(
            from: attachments,
            ignoreEmptyFiles: hasText
        )
        let result = await ImcodesShortcutClient.forwardEvent(
            category: category.clientCategory,
            sender: sender,
            title: title,
            body: body,
            tag: tag,
            attachments: attachmentPayloads,
            fallbackDeviceName: fallbackDeviceName,
            loadCredentials: currentShortcutCredentials
        )
        guard result.ok else {
            throw ImcodesSmsIntentError(message: result.dialog)
        }
        return .result(value: result.dialog)
    }
}

@available(iOS 16.0, *)
struct CheckChairmanBriefIntent: AppIntent {
    static var title: LocalizedStringResource = "Check Today's IM.codes Brief"
    static var description = IntentDescription("Fetch active tasks, pending approvals, and unread reports for voice readback.")
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    static var parameterSummary: some ParameterSummary {
        Summary("Check today's IM.codes brief")
    }

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let langCode = Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true ? "zh" : "en"
        let result = await ImcodesShortcutClient.fetchBrief(
            lang: langCode,
            loadCredentials: currentShortcutCredentials
        )
        guard result.ok else {
            throw ImcodesSmsIntentError(message: result.dialog)
        }
        return .result(value: result.dialog, dialog: IntentDialog(stringLiteral: result.dialog))
    }
}

@available(iOS 16.0, *)
struct OpenImcodesWorkspaceIntent: AppIntent {
    static var title: LocalizedStringResource = "Open IM.codes Session or Remote Desktop"
    static var description = IntentDescription("Open a chosen IM.codes session or remote desktop host.")
    static var openAppWhenRun: Bool = true

    @Parameter(title: "Session", description: "Optional session to open")
    var targetSession: ImcodesSessionEntity?

    @Parameter(title: "Remote Desktop", description: "Optional remote desktop host to open")
    var remoteDesktop: ImcodesRemoteDesktopEntity?

    static var parameterSummary: some ParameterSummary {
        Summary("Open \(\.$targetSession) or \(\.$remoteDesktop)")
    }

    func perform() async throws -> some IntentResult {
        let url: URL?
        if let rd = remoteDesktop {
            url = ImcodesShortcutClient.buildRemoteDesktopDeepLink(nodeId: rd.nodeId)
        } else if let session = targetSession {
            url = ImcodesShortcutClient.buildSessionDeepLink(
                serverId: session.serverId,
                sessionName: session.sessionName
            )
        } else {
            url = URL(string: "imcodes://open")
        }
        guard let targetUrl = url else {
            throw ImcodesSmsIntentError(
                message: ImcodesShortcutClient.localized(
                    "shortcut.intent.invalid_target",
                    fallback: "Target session information is incomplete."
                )
            )
        }
        await openImcodesDeepLink(targetUrl)
        return .result()
    }
}

@available(iOS 16.0, *)
struct FetchPendingMobileActionIntent: AppIntent {
    static var title: LocalizedStringResource = "Fetch Pending Mobile Action"
    static var description = IntentDescription("Claim one queued IM.codes automation instruction silently for Shortcuts branching.")
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Tag", description: "Optional queue tag filter")
    var tag: String?

    @Parameter(title: "Device ID", description: "Optional registered mobile-assistant device ID")
    var deviceId: String?

    @Parameter(title: "Auto Acknowledge", description: "Mark claimed action executed automatically", default: true)
    var autoAck: Bool

    static var parameterSummary: some ParameterSummary {
        Summary("Fetch pending action tagged \(\.$tag)") {
            \.$deviceId
            \.$autoAck
        }
    }

    func perform() async throws -> some IntentResult & ReturnsValue<ImcodesPendingActionEntity> {
        let result = await ImcodesShortcutClient.claimPendingAction(
            tag: tag,
            deviceId: deviceId,
            autoAck: autoAck,
            loadCredentials: currentShortcutCredentials
        )
        guard result.ok else {
            throw ImcodesSmsIntentError(message: result.dialog)
        }
        let action = result.value ?? nil
        let fields = ImcodesShortcutClient.extractStructuredActionFields(from: action)
        return .result(value: ImcodesPendingActionEntity(fields: fields))
    }
}

@available(iOS 16.0, *)
struct AckMobileActionIntent: AppIntent {
    static var title: LocalizedStringResource = "Acknowledge Mobile Action"
    static var description = IntentDescription("Report completion or failure for a claimed IM.codes mobile action.")
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Action ID", description: "ID of the claimed mobile action")
    var actionId: String

    @Parameter(title: "Succeeded", description: "Whether execution succeeded", default: true)
    var ok: Bool

    @Parameter(title: "Device ID", description: "Matching device ID for bound actions")
    var deviceId: String?

    @Parameter(title: "Error Message", description: "Optional error description when failed")
    var errorMessage: String?

    static var parameterSummary: some ParameterSummary {
        Summary("Acknowledge action \(\.$actionId) succeeded \(\.$ok)") {
            \.$deviceId
            \.$errorMessage
        }
    }

    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        let result = await ImcodesShortcutClient.ackAction(
            actionId: actionId,
            ok: ok,
            deviceId: deviceId,
            error: errorMessage,
            loadCredentials: currentShortcutCredentials
        )
        guard result.ok else {
            throw ImcodesSmsIntentError(message: result.dialog)
        }
        return .result(value: result.dialog)
    }
}
#endif
