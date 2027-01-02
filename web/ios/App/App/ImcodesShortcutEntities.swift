import Foundation
#if canImport(AppIntents) && !STANDALONE_SMS_FORWARDER_TESTS
import AppIntents

@available(iOS 16.0, *)
struct ImcodesSessionEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "IM.codes Session"
    static var defaultQuery = ImcodesSessionEntityQuery()

    let id: String
    @Property(title: "Server ID")
    var serverId: String

    @Property(title: "Session Name")
    var sessionName: String

    @Property(title: "Label")
    var label: String

    @Property(title: "Project")
    var projectName: String

    @Property(title: "Role")
    var role: String

    @Property(title: "Department")
    var orgUnitName: String?

    @Property(title: "Online")
    var online: Bool

    @Property(title: "Default")
    var isDefault: Bool

    init(target: ImcodesShortcutSessionTarget) {
        self.id = target.compositeId
        self.serverId = target.serverId
        self.sessionName = target.sessionName
        self.label = target.label
        self.projectName = target.projectName
        self.role = target.role
        self.orgUnitName = target.orgUnitName
        self.online = target.online
        self.isDefault = target.isDefault
    }

    var displayRepresentation: DisplayRepresentation {
        let offlineLabel = ImcodesShortcutClient.localized("shortcut.entity.offline", fallback: "Offline")
        let subtitleText = ImcodesShortcutClient.formatTargetSubtitle(
            orgUnitName: orgUnitName,
            projectName: projectName,
            online: online,
            offlineLabel: offlineLabel
        )
        let subtitle = subtitleText.map { LocalizedStringResource(stringLiteral: $0) }
        return DisplayRepresentation(
            title: LocalizedStringResource(stringLiteral: label),
            subtitle: subtitle
        )
    }
}

@available(iOS 16.0, *)
struct ImcodesSessionEntityQuery: EntityQuery {
    func entities(for identifiers: [String]) async throws -> [ImcodesSessionEntity] {
        let res = await ImcodesShortcutClient.fetchTargets(loadCredentials: {
            guard let c = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
            return ImcodesSmsCredentials(serverUrl: c.serverUrl, apiKey: c.apiKey, userId: c.userId)
        })
        guard res.ok, let sessions = res.value?.sessions else { return [] }
        let idSet = Set(identifiers)
        return sessions.filter { idSet.contains($0.compositeId) }.map(ImcodesSessionEntity.init)
    }

    func suggestedEntities() async throws -> [ImcodesSessionEntity] {
        let res = await ImcodesShortcutClient.fetchTargets(loadCredentials: {
            guard let c = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
            return ImcodesSmsCredentials(serverUrl: c.serverUrl, apiKey: c.apiKey, userId: c.userId)
        })
        guard res.ok, let sessions = res.value?.sessions else { return [] }
        return sessions.map(ImcodesSessionEntity.init)
    }

    func defaultResult() async -> ImcodesSessionEntity? {
        let res = await ImcodesShortcutClient.fetchTargets(loadCredentials: {
            guard let c = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
            return ImcodesSmsCredentials(serverUrl: c.serverUrl, apiKey: c.apiKey, userId: c.userId)
        })
        guard res.ok, let sessions = res.value?.sessions else { return nil }
        return (sessions.first(where: { $0.isDefault }) ?? sessions.first).map(ImcodesSessionEntity.init)
    }
}

@available(iOS 16.0, *)
struct ImcodesRemoteDesktopEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "IM.codes Remote Desktop"
    static var defaultQuery = ImcodesRemoteDesktopEntityQuery()

    let id: String
    @Property(title: "Node ID")
    var nodeId: String

    @Property(title: "Display Name")
    var displayName: String

    @Property(title: "Online")
    var online: Bool

    init(target: ImcodesShortcutRemoteDesktopTarget) {
        self.id = target.nodeId
        self.nodeId = target.nodeId
        self.displayName = target.displayName
        self.online = target.online
    }

    var displayRepresentation: DisplayRepresentation {
        let offlineLabel = ImcodesShortcutClient.localized("shortcut.entity.offline", fallback: "Offline")
        let subtitle: LocalizedStringResource? = online ? nil : LocalizedStringResource(stringLiteral: offlineLabel)
        return DisplayRepresentation(
            title: LocalizedStringResource(stringLiteral: displayName),
            subtitle: subtitle
        )
    }
}

@available(iOS 16.0, *)
struct ImcodesRemoteDesktopEntityQuery: EntityQuery {
    func entities(for identifiers: [String]) async throws -> [ImcodesRemoteDesktopEntity] {
        let res = await ImcodesShortcutClient.fetchTargets(loadCredentials: {
            guard let c = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
            return ImcodesSmsCredentials(serverUrl: c.serverUrl, apiKey: c.apiKey, userId: c.userId)
        })
        guard res.ok, let hosts = res.value?.remoteDesktops else { return [] }
        let idSet = Set(identifiers)
        return hosts.filter { idSet.contains($0.nodeId) }.map(ImcodesRemoteDesktopEntity.init)
    }

    func suggestedEntities() async throws -> [ImcodesRemoteDesktopEntity] {
        let res = await ImcodesShortcutClient.fetchTargets(loadCredentials: {
            guard let c = AppDelegate.currentBackgroundAuthCredentials() else { return nil }
            return ImcodesSmsCredentials(serverUrl: c.serverUrl, apiKey: c.apiKey, userId: c.userId)
        })
        guard res.ok, let hosts = res.value?.remoteDesktops else { return [] }
        return hosts.map(ImcodesRemoteDesktopEntity.init)
    }
}

@available(iOS 16.0, *)
enum ImcodesEventCategoryAppEnum: String, AppEnum {
    case email
    case transaction
    case clipboardShare = "shortcut_event"
    case nfcDevice = "app_notification"
    case sms

    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Event Category"

    static var caseDisplayRepresentations: [ImcodesEventCategoryAppEnum: DisplayRepresentation] = [
        .email: "Email",
        .transaction: "Apple Pay Transaction",
        .clipboardShare: "Clipboard & Share",
        .nfcDevice: "NFC & Device Event",
        .sms: "SMS",
    ]

    var clientCategory: ImcodesEventCategory {
        switch self {
        case .email: return .email
        case .transaction: return .transaction
        case .clipboardShare: return .shortcutEvent
        case .nfcDevice: return .appNotification
        case .sms: return .sms
        }
    }
}

@available(iOS 16.0, *)
struct ImcodesPendingActionEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Pending Mobile Action"
    static var defaultQuery = ImcodesPendingActionEntityQuery()

    let id: String

    @Property(title: "Has Action")
    var hasAction: Bool

    @Property(title: "Action ID")
    var actionId: String

    @Property(title: "Action Type")
    var actionType: String

    @Property(title: "Device ID")
    var deviceId: String

    @Property(title: "Title")
    var title: String

    @Property(title: "Text")
    var text: String

    @Property(title: "URL")
    var url: String

    @Property(title: "Shortcut Name")
    var shortcutName: String

    @Property(title: "Destination")
    var destination: String

    @Property(title: "Phone Number")
    var phoneNumber: String

    @Property(title: "Recipient")
    var recipient: String

    @Property(title: "Body")
    var body: String

    init(fields: ImcodesExtractedActionFields) {
        self.id = fields.hasAction ? fields.actionId : "none"
        self.hasAction = fields.hasAction
        self.actionId = fields.actionId
        self.actionType = fields.actionType
        self.deviceId = fields.deviceId
        self.title = fields.title
        self.text = fields.text
        self.url = fields.url
        self.shortcutName = fields.shortcutName
        self.destination = fields.destination
        self.phoneNumber = fields.phoneNumber
        self.recipient = fields.recipient
        self.body = fields.body
    }

    var displayRepresentation: DisplayRepresentation {
        if hasAction {
            return DisplayRepresentation(
                title: LocalizedStringResource(stringLiteral: title.isEmpty ? actionType : title),
                subtitle: LocalizedStringResource(stringLiteral: actionType)
            )
        }
        return DisplayRepresentation(title: "No Pending Action")
    }
}

@available(iOS 16.0, *)
struct ImcodesPendingActionEntityQuery: EntityQuery {
    func entities(for identifiers: [String]) async throws -> [ImcodesPendingActionEntity] {
        []
    }

    func suggestedEntities() async throws -> [ImcodesPendingActionEntity] {
        []
    }
}
#endif
